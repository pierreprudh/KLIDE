//! GUI-side proxy for durable subscription conversations — the `run_host`
//! door's ptyd adapter. Socket disconnects detach observers; only an explicit
//! Stop cancels the daemon's run. Which Run goes here is `run_host`'s call
//! (`placement`), not this module's.
use super::*;
use crate::pty_wire::{ChatControl, Request, Response};

fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

fn query_status(dir: &Path, id: &str) -> Result<(Option<String>, u64), String> {
    match crate::pty_client::request(dir, &Request::ChatStatus { run_id: id.into() }) {
        Ok(Response::ChatStatus { status, from_seq }) => Ok((status, from_seq)),
        // No daemon means no remote owner. Never start one merely to ask.
        Err(e) if e.starts_with("connect:") => Ok((None, 0)),
        Ok(Response::Err { message }) if message.starts_with("bad request:") => Ok((None, 0)),
        Ok(Response::Err { message }) => Err(message),
        Err(e) => Err(e),
        _ => Err("Background host does not support chat runs. Finish existing terminals and restart the background host.".into()),
    }
}

fn owner(data_dir: &Path, id: &str) -> Result<Option<(PathBuf, String, u64)>, String> {
    find_owner(data_dir, |dir| query_status(dir, id))
}

fn find_owner(
    data_dir: &Path,
    query: impl Fn(&Path) -> Result<(Option<String>, u64), String>,
) -> Result<Option<(PathBuf, String, u64)>, String> {
    let mut failure = None;
    for dir in crate::pty_client::chat_host_dirs(data_dir) {
        match query(&dir) {
            Ok((Some(status), from)) => return Ok(Some((dir, status, from))),
            Ok((None, _)) => {}
            Err(error) => {
                failure.get_or_insert(error);
            }
        }
    }
    match failure {
        Some(error) => Err(error),
        None => Ok(None),
    }
}

pub(super) async fn status(app: &tauri::AppHandle, id: &str) -> Result<Option<String>, String> {
    Ok(state(app, id).await?.status)
}

pub(super) async fn state(app: &tauri::AppHandle, id: &str) -> Result<RunState, String> {
    #[cfg(not(unix))]
    {
        let _ = (app, id);
        return Ok(RunState {
            status: None,
            from_seq: None,
        });
    }
    #[cfg(unix)]
    {
        let app = app.clone();
        let id = id.to_string();
        crate::blocking::run(move || match owner(&data_dir(&app)?, &id)? {
            Some((dir, status, from)) => {
                ensure_watch(app, id, dir, None, None, from)?;
                Ok(RunState {
                    status: Some(status),
                    from_seq: Some(from),
                })
            }
            None => Ok(RunState {
                status: None,
                from_seq: None,
            }),
        })
        .await
    }
}

pub(crate) fn statuses(app: &tauri::AppHandle) -> Result<HashMap<String, String>, String> {
    #[cfg(not(unix))]
    {
        let _ = app;
        return Ok(HashMap::new());
    }
    #[cfg(unix)]
    {
        let mut active = HashMap::new();
        for dir in crate::pty_client::chat_host_dirs(&data_dir(app)?) {
            match crate::pty_client::request(&dir, &Request::ChatList) {
                Ok(Response::ChatList { runs }) => active.extend(runs),
                Err(e) if e.starts_with("connect:") => {}
                Ok(Response::Err { message }) if message.starts_with("bad request:") => {}
                Ok(Response::Err { message }) => return Err(message),
                Err(e) => return Err(e),
                _ => return Err("Background host cannot report chat runs".into()),
            }
        }
        Ok(active)
    }
}

pub(super) async fn control(
    app: &tauri::AppHandle,
    id: String,
    control: ChatControl,
) -> Result<bool, String> {
    let base = data_dir(app)?;
    crate::blocking::run(move || {
        let (dir, _, _) = owner(&base, &id)?.ok_or_else(|| format!("No known run with id {id}"))?;
        run_host_client::control(|r| crate::pty_client::request(&dir, r), &id, control)
    })
    .await
}

#[cfg(unix)]
pub(super) async fn start(
    app: tauri::AppHandle,
    request: StartRunRequest,
    runs_dir: PathBuf,
    channel: Channel<AgentEvent>,
) -> Result<StartRunResponse, String> {
    let id = request.run_id.clone().ok_or("Missing conversation id")?;
    crate::blocking::run(move || {
        let base = data_dir(&app)?;
        if owner(&base, &id)?.is_some() {
            return Err(run_host::busy(&id));
        }
        let dir = crate::pty_client::chat_host_dir(&base)?;
        crate::pty_client::ensure_chat_daemon(&dir)?;
        // Subscribe before dispatch: even an immediate CLI failure must reach
        // the request channel. The socket buffers events until the reader starts.
        let reader = crate::pty_client::subscribe(&dir)?;
        let from = match crate::pty_client::request(&dir, &Request::ChatStart { request: Box::new(request), runs_dir }) {
            Ok(Response::ChatStarted { from_seq }) => from_seq,
            Ok(Response::Err { message }) => return Err(message),
            Err(e) => return Err(format!("Could not confirm background run start: {e}. Reopen the conversation to check its state before retrying.")),
            _ => return Err("Background host does not support chat runs".into()),
        };
        ensure_watch(app, id.clone(), dir, Some(channel), Some(reader), from)?;
        Ok(StartRunResponse { run_id: id })
    }).await.map_err(|error| {
        if error == crate::pty_client::UPDATED_WHILE_OPEN { error } else { format!("Background host: {error}") }
    })
}

fn dispatch_operation(
    app: &tauri::AppHandle,
    dir: &Path,
    operation: crate::pty_wire::ChatOperation,
    pending: &Arc<Mutex<std::collections::HashSet<String>>>,
) {
    if !pending.lock().unwrap().insert(operation.id.clone()) {
        return;
    }
    let app = app.clone();
    let dir = dir.to_path_buf();
    let pending = pending.clone();
    tauri::async_runtime::spawn(async move {
        let result = TauriSupervisor::new(app)
            .orchestrate(
                operation.workspace_root,
                operation.run_id,
                operation.request,
            )
            .await
            .unwrap_or_else(|_| Err("Mission supervisor stopped".into()));
        let id = operation.id;
        let receipt = id.clone();
        let _ = crate::blocking::run(move || {
            crate::pty_client::request(
                &dir,
                &Request::ChatOperationReply {
                    operation_id: receipt,
                    result,
                },
            )
            .map(|_| ())
        })
        .await;
        pending.lock().unwrap().remove(&id);
    });
}

/// The local daemon as a `run_host_client::Host`. Its transcript is the
/// app's own runs dir: the daemon writes there, and a finished answer is
/// readable even after it idle-exited.
struct Daemon {
    app: tauri::AppHandle,
    id: String,
    dir: PathBuf,
    runs_dir: PathBuf,
    operations: Arc<Mutex<std::collections::HashSet<String>>>,
}

impl run_host_client::Host for Daemon {
    fn subscribe(&self) -> Result<run_host_client::Reader, String> {
        crate::pty_client::subscribe(&self.dir)
    }
    fn snapshot(&self, id: &str) -> Result<Vec<AgentEvent>, String> {
        // An unreadable transcript replays nothing; the stream still flows.
        Ok(read_events(&self.runs_dir, id).unwrap_or_default())
    }
    fn reconnect(&self) -> run_host_client::Reconnect {
        run_host_client::Reconnect::Once
    }
    /// Each attach collects the Mission operations the daemon still waits on.
    fn connection(&self, connected: bool, _error: Option<String>) {
        if !connected {
            return;
        }
        if let Ok(Response::ChatOperations { operations }) =
            crate::pty_client::request(&self.dir, &Request::ChatOperations { run_id: self.id.clone() })
        {
            for op in operations {
                dispatch_operation(&self.app, &self.dir, op, &self.operations);
            }
        }
    }
    fn wire(&self, event: crate::pty_wire::Event) {
        match event {
            crate::pty_wire::Event::ChatOperation { operation } if operation.run_id == self.id => {
                dispatch_operation(&self.app, &self.dir, operation, &self.operations);
            }
            crate::pty_wire::Event::CoordinationChanged { workspace_root, seq } => {
                crate::coordination::announce_coordination_change(&self.app, &workspace_root, seq);
            }
            _ => {}
        }
    }
    /// A durable terminal event is the Run's outcome; the app's failure
    /// budget learns it here, as `settle_run` tells it about a local Run.
    fn settled(&self, event: &AgentEvent) {
        run_host::record_remote_outcome(&self.app, &self.runs_dir, &self.id, event);
    }
}

fn ensure_watch(
    app: tauri::AppHandle,
    id: String,
    dir: PathBuf,
    channel: Option<Channel<AgentEvent>>,
    started: Option<run_host_client::Reader>,
    from: u64,
) -> Result<(), String> {
    let host = Daemon {
        runs_dir: app_runs_dir(&app)?,
        app: app.clone(),
        id: id.clone(),
        dir,
        operations: Default::default(),
    };
    let deliver = run_host_client::app_delivery(app, id.clone(), channel);
    run_host_client::watch(host, id, deliver, started, from)
}

#[cfg(test)]
mod upgrade_tests {
    use super::*;

    #[test]
    fn reconnect_and_stop_find_the_original_owner_in_either_host() {
        let base = Path::new("/test/klide");
        for hosting_dir in crate::pty_client::chat_host_dirs(base) {
            let found = find_owner(base, |dir| {
                Ok(if dir == hosting_dir {
                    (Some("running".into()), 42)
                } else {
                    (None, 0)
                })
            })
            .unwrap()
            .unwrap();
            assert_eq!(found, (hosting_dir, "running".into(), 42));
        }
    }

    #[test]
    fn an_unreachable_host_is_not_evidence_that_a_turn_can_be_restarted() {
        let base = Path::new("/test/klide");
        assert!(find_owner(base, |dir| if dir == base {
            Err("recv: timeout".into())
        } else {
            Ok((None, 0))
        })
        .is_err());
    }
}
