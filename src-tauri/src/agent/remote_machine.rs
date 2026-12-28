//! Native conversations whose sole writer lives on an SSH machine. The Mac
//! stores placement, never an authoritative copy of the remote transcript.
pub(crate) mod continuity;
mod opencode;
pub(crate) mod general;
use crate::delegate::{session_db,mobility::{store,Store}};
pub(crate) mod requested;
pub(crate) mod peer;
use super::*;
use crate::machine_connection::MachineConnection;
use super::placement;
use crate::pty_wire::{ChatControl, Request, Response};
use std::sync::OnceLock;

pub(crate) const HOST_DATA: &str = "~/.klide/run-host";

// Placement (this Mac or which Machine) is owned by `placement.rs`.
pub(crate) use super::placement::Binding;

pub(crate) fn binding(base: &Path, id: &str) -> Result<Option<Binding>, String> {
    placement::get(base, id)
}

fn transport(binding: &Binding) -> crate::pty_transport::Ssh<'_> {
    crate::pty_transport::Ssh {
        host: &binding.ssh_host,
        binary: binding.os.binary(),
        os: binding.os,
        data_dir: HOST_DATA,
    }
}

fn query(binding: &Binding, request: &Request) -> Result<Response, String> {
    query_on(crate::machine_connection::live(), binding, request)
}

/// One Run host request through `conn`; a host's `Err` reply is an `Err`.
fn query_on(conn: &dyn MachineConnection, binding: &Binding, request: &Request) -> Result<Response, String> {
    run_host_client::request(|r| conn.request(&binding.ssh_host, binding.os, r), request)
}

pub(crate) fn control(binding: &Binding, id: &str, control: ChatControl) -> Result<bool, String> {
    run_host_client::control(|r| query(binding, r), id, control)
}

type Cache = Mutex<HashMap<String, Vec<AgentEvent>>>;
static CACHE: OnceLock<Cache> = OnceLock::new();
fn cache() -> &'static Cache {
    CACHE.get_or_init(Default::default)
}

fn fetch(binding: &Binding, id: &str, from: u64) -> Result<Vec<AgentEvent>, String> {
    fetch_on(crate::machine_connection::live(), binding, id, from)
}

fn fetch_on(conn: &dyn MachineConnection, binding: &Binding, id: &str, from: u64) -> Result<Vec<AgentEvent>, String> {
    fetch_pages(from, |sequence| {
        query_on(
            conn,
            binding,
            &Request::RemoteRead {
                run_id: id.into(),
                from_seq: sequence,
                limit: 256,
            },
        )
    })
}

fn fetch_pages(
    from: u64,
    mut page: impl FnMut(u64) -> Result<Response, String>,
) -> Result<Vec<AgentEvent>, String> {
    let mut events = Vec::new();
    loop {
        match page(from + events.len() as u64)? {
            Response::RemoteEvents {
                events: tail,
                next_seq,
                more,
            } => {
                let count = tail.len();
                if next_seq != from + (events.len() + count) as u64 {
                    return Err("Invalid remote replay sequence".into());
                }
                events.extend(tail);
                // Byte-limited pages can be short while retaining more history.
                // Stop at the captured tail rather than chasing an active stream.
                // Legacy hosts lack `more` and use exactly 256 records per page.
                if !more && count < 256 {
                    return Ok(events);
                }
                if count == 0 {
                    return Err("Remote replay did not advance".into());
                }
            }
            _ => return Err(
                "Remote host does not support transcript replay. Install the matching Run host."
                    .into(),
            ),
        }
    }
}

fn refresh(binding: &Binding, id: &str) -> Result<Vec<AgentEvent>, String> {
    let from = cache()
        .lock()
        .map_err(|_| "Remote replay cache unavailable")?
        .get(id)
        .map_or(0, Vec::len);
    let events = fetch(binding, id, from as u64)?;
    let mut cache = cache()
        .lock()
        .map_err(|_| "Remote replay cache unavailable")?;
    let stored = cache.entry(id.into()).or_default();
    merge_tail(stored, from, events)?;
    Ok(stored.clone())
}

fn merge_tail(
    stored: &mut Vec<AgentEvent>,
    from: usize,
    tail: Vec<AgentEvent>,
) -> Result<(), String> {
    // The stream can advance while this incremental snapshot is in flight.
    // Keep its existing prefix and append only events not received live yet.
    let overlap = stored
        .len()
        .checked_sub(from)
        .ok_or("Remote replay cache was invalidated")?;
    stored.extend(tail.into_iter().skip(overlap));
    Ok(())
}

pub(crate) fn read_all(binding: &Binding, id: &str) -> Result<Vec<AgentEvent>, String> {
    if let Some(events) = cache()
        .lock()
        .map_err(|_| "Remote replay cache unavailable")?
        .get(id)
        .cloned()
    {
        return Ok(events);
    }
    refresh(binding, id)
}

pub(super) async fn start(
    app: tauri::AppHandle,
    mut request: StartRunRequest,
    channel: Channel<AgentEvent>,
    machine_id: Option<String>,
) -> Result<StartRunResponse, String> {
    let id = request
        .run_id
        .as_deref()
        .ok_or("A remote conversation needs a stable id")?;
    validate_run_id(id)?;
    let dispatch = dispatch_cancel::Dispatch::register(id).map_err(|_| run_host::busy(id))?;
    let cancel = dispatch.cancel.clone();
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    // The Mac's own skills, so `/a-skill` works there too. Before any lock:
    // a slow machine delays only this start. A read without the placement
    // lock is only a hint of the host; it never blocks the turn.
    let host = binding(&base, id).ok().flatten().map(|b| b.ssh_host)
        .or_else(|| machine_id.as_deref().and_then(crate::machines::get).map(|m| m.ssh_host));
    if let Some(host) = host {
        crate::blocking::run_infallible(move || crate::machine_skills::sync_before_run(&host)).await;
    }
    let _storage_guard = crate::storage::RUN_STORAGE_GATE.lock().await;
    crate::blocking::run(move || {
        let _storage_lease = crate::process_lock::exclusive(&base.join("run-storage.lock"))?;
        let id = request.run_id.clone().ok_or("A remote conversation needs a stable id")?;
        validate_run_id(&id)?;
        validate_request(&request)?;
        if cancel.is_cancelled() { return Err("Cancelled before remote setup".into()); }
        let _lock = placement::lock(&base, &id)?;
        let binding = match binding(&base, &id)? {
            Some(binding) => {
                if machine_id.as_deref().is_some_and(|m| m != binding.machine_id) { return Err("This conversation already belongs to another machine".into()); }
                binding
            }
            None => {
                ensure_no_local_history(&app_runs_dir(&app)?, &id)?;
                if app.state::<AgentSupervisorState>().runs.lock().map_err(|_| "Agent state unavailable")?.contains_key(&id)
                    || daemon_client::statuses(&app)?.contains_key(&id) { return Err(run_host::busy(&id)); }
                let machine = crate::machines::get(machine_id.as_deref().ok_or("No remote machine selected")?).ok_or("Remote machine is no longer configured")?;
                let root = request.workspace_root.as_deref().ok_or("Open a project before starting a remote task")?;
                let binding = Binding { os: crate::machine_connection::target(&machine.ssh_host)?.os, machine_id: machine.id.clone(), ssh_host: machine.ssh_host.clone(), checkout: machine.remote_checkout(root), inference: None };
                // Persist before sending: a dropped start response must never
                // allow a later retry to silently create a local writer.
                placement::place(&base, &id, &binding)?;
                binding
            }
        };
        // Only a conversation bound under the old machine-wide model keeps it;
        // every other run uses the agent and model its composer chose.
        if let Some(inference) = &binding.inference {
            request.model = inference.selected_model()?;
        }
        if !helper_runs(crate::machine_connection::live(), &binding)? {
            return Err("Install the matching Run host in Settings → Machines before launching this task".into());
        }
        if matches!(query(&binding, &Request::ChatStatus { run_id: id.clone() })?, Response::ChatStatus { status: Some(_), .. }) { return Err(run_host::busy(&id)); }
        let reader = crate::pty_client::subscribe_on(&transport(&binding))?;
        // Optional local helper models and CLI resume ids must not cross
        // machines. The destination uses its own Claude login and transcript.
        super::admission::scrub(super::admission::RunKind::Remote, &mut request);
        if cancel.is_cancelled() { return Err("Cancelled before the remote task started".into()); }
        let kit = !crate::machines::is_remote_agent(&request.provider);
        let vibe = request.provider == "vibe";
        let peer = (request.workspace_root.clone(), request.provider.clone());
        let expected_seq = cache().lock().map_err(|_| "Remote replay cache unavailable")?
            .get(&id).map(|events| events.len() as u64);
        let from = match query(&binding, &Request::RemoteStart {
            request: Box::new(request), checkout: binding.checkout.clone(), expected_seq,
        }) {
            Ok(Response::ChatStarted { from_seq }) => from_seq,
            Ok(_) => return Err("Unexpected remote start response".into()),
            // A host from before `remote-api` refuses anything but Claude Code.
            Err(error) if kit && error.contains("standalone Claude Code conversations only") => return Err("Update the Run host in Settings → Machines to run Kit on this machine".into()),
            Err(error) if vibe && error.contains("Remote tasks support") => return Err("Update the Run host in Settings → Machines to run Vibe on this machine".into()),
            Err(error) => return Err(format!("Could not confirm remote task start: {error}. Reopen this conversation to check before retrying.")),
        };
        if let (Some(root), provider) = peer {
            peer::advertise(&app, &root, &id, &provider);
        }
        ensure_watch(app, id.clone(), binding, Some(channel), Some(reader), from)?;
        Ok(StartRunResponse { run_id: id })
    }).await
}

pub(super) async fn state(
    app: &tauri::AppHandle,
    id: &str,
    binding: Binding,
) -> Result<RunState, String> {
    let app = app.clone();
    let id = id.to_string();
    crate::blocking::run(move || {
        match query(&binding, &Request::ChatStatus { run_id: id.clone() })? {
            Response::ChatStatus { status, from_seq } => {
                if status.is_some() {
                    ensure_watch(app, id, binding, None, None, from_seq)?;
                } else {
                    refresh(&binding, &id)?;
                }
                Ok(RunState {
                    status,
                    from_seq: Some(from_seq),
                })
            }
            _ => Err("Unexpected remote status response".into()),
        }
    })
    .await
}

/// A Remote machine as a `run_host_client::Host`: the same wire over SSH,
/// its transcript read back page by page into the replay cache.
struct Machine {
    app: tauri::AppHandle,
    id: String,
    binding: Binding,
}

impl run_host_client::Host for Machine {
    fn subscribe(&self) -> Result<run_host_client::Reader, String> {
        crate::pty_client::subscribe_on(&transport(&self.binding))
    }
    fn snapshot(&self, id: &str) -> Result<Vec<AgentEvent>, String> {
        refresh(&self.binding, id)
    }
    fn owns(&self, id: &str) -> Result<bool, String> {
        Ok(!matches!(
            query(&self.binding, &Request::ChatStatus { run_id: id.into() })?,
            Response::ChatStatus { status: None, .. }
        ))
    }
    fn reconnect(&self) -> run_host_client::Reconnect {
        run_host_client::Reconnect::Forever(std::time::Duration::from_secs(3))
    }
    fn connection(&self, connected: bool, error: Option<String>) {
        let _ = self.app.emit(
            &format!("remote-run-connection:{}", self.id),
            serde_json::json!({ "connected": connected, "error": error }),
        );
    }
    fn observed(&self, seq: u64, event: &AgentEvent) {
        if let Ok(mut cache) = cache().lock() {
            let stored = cache.entry(self.id.clone()).or_default();
            if stored.len() == seq as usize {
                stored.push(event.clone());
            }
        }
    }
}

fn ensure_watch(
    app: tauri::AppHandle,
    id: String,
    binding: Binding,
    channel: Option<Channel<AgentEvent>>,
    reader: Option<run_host_client::Reader>,
    from: u64,
) -> Result<(), String> {
    let deliver = run_host_client::app_delivery(app.clone(), id.clone(), channel);
    let host = Machine { app, id: id.clone(), binding };
    run_host_client::watch(host, id, deliver, reader, from)
}

fn ensure_no_local_history(runs: &Path, id: &str) -> Result<(), String> {
    if transcript_path(runs, id)
        .try_exists()
        .map_err(|e| e.to_string())?
    {
        return Err("This conversation already has a local transcript. Start a new remote conversation; moving an existing conversation requires an explicit transfer.".into());
    }
    Ok(())
}

/// What a Remote machine runs: a standalone conversation, either a CLI agent
/// (on the machine's login, or routed to an API source) or Kit on a hosted
/// API — `machines::remote_need`, the one rule the picker and Move mirror.
fn validate_request(request: &StartRunRequest) -> Result<crate::machines::RemoteNeed, String> {
    let standalone = request.parent_id.is_none()
        && request.mission_id.is_none()
        && request.mission_task_id.is_none()
        && request.side_question_of.is_none();
    if !standalone {
        return Err("Remote tasks need a standalone conversation with a supported CLI or hosted Kit API".into());
    }
    crate::machines::remote_need(&request.provider, &request.model)
}

/// The hosted API whose key this run reads on the machine: Kit's own
/// Provider, or the source a CLI agent's run is routed to. None for a CLI
/// agent on its login.
#[cfg(test)]
fn remote_api(request: &StartRunRequest) -> Result<Option<String>, String> {
    Ok(crate::machines::remote_need(&request.provider, &request.model)?.api().map(String::from))
}

/// Whether the machine's helper can run a conversation: the readiness check's
/// verdict, read from a Pong (`machines::pong_verdict` says what a Pong can't
/// show and why a start or a move doesn't need it).
fn helper_runs(conn: &dyn MachineConnection, binding: &Binding) -> Result<bool, String> {
    Ok(match query_on(conn, binding, &Request::Ping)? {
        Response::Pong { version, protocol, .. } => crate::machines::pong_verdict(&version, protocol).runs(),
        _ => false,
    })
}

/// How long a new conversation waits for `git fetch` before starting from
/// what the checkout already has. The Mac's `RemoteStart` hears nothing until
/// `start_on_host` returns and gives up after 15 s (`pty_transport.rs`), so
/// fetch + `worktree add` must stay well inside that.
const FRESH_FETCH: std::time::Duration = std::time::Duration::from_secs(5);

/// A new conversation starts from the checkout's upstream as it is now, not as
/// it was when the checkout was last pulled (a machine's checkout is rarely
/// pulled by hand). Local commits the upstream lacks, a detached checkout, no
/// upstream, or a fetch that fails or takes too long all keep HEAD — as does a
/// checkout whose Git the machine's trust rules pause (`git::cmd`), silently.
fn fresh_base(checkout: &Path) -> String {
    if let Ok(mut fetch) = crate::git::cmd::git_in(checkout) {
        fetch
            .args(["fetch", "--quiet", "--no-tags", "origin"])
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        if let Ok(mut child) = fetch.spawn() {
            let deadline = std::time::Instant::now() + FRESH_FETCH;
            while matches!(child.try_wait(), Ok(None)) && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            if matches!(child.try_wait(), Ok(None)) {
                stop_fetch(&mut child);
            }
            let _ = child.wait();
        }
    }
    let git = |args: &[&str]| {
        crate::git::cmd::git_in(checkout)
            .ok()?
            .args(args)
            .output()
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    match git(&["rev-parse", "--verify", "--quiet", "@{upstream}^{commit}"]) {
        Some(upstream) if git(&["merge-base", "--is-ancestor", "HEAD", &upstream]).is_some() => upstream,
        _ => "HEAD".into(),
    }
}

/// SIGTERM first, so git rolls back its ref locks: a SIGKILLed fetch can
/// leave `packed-refs.lock` behind and break every later fetch in that
/// checkout. Windows has no such signal; TerminateProcess can't clean up.
fn stop_fetch(child: &mut std::process::Child) {
    #[cfg(unix)]
    {
        unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
        let grace = std::time::Instant::now() + std::time::Duration::from_secs(1);
        while matches!(child.try_wait(), Ok(None)) && std::time::Instant::now() < grace {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        if !matches!(child.try_wait(), Ok(None)) {
            return;
        }
    }
    let _ = child.kill();
}

/// Host-owned paths: the client cannot supply a transcript directory or make
/// a Mac path look local on Linux. Each conversation owns a reusable worktree.
pub(crate) fn start_on_host(
    host: &Arc<daemon::RunHost>,
    data: &Path,
    request: StartRunRequest,
    checkout: &str,
    expected_seq: Option<u64>,
) -> Result<u64, String> {
    let (request, runs) = place_on_host(data, request, checkout, Some((host, expected_seq)))?;
    host.start_remote(request, runs)
}

/// "Continue on phone" right after a move: the conversation's settings, as
/// its next turn here would run them, so a phone paired with this machine
/// can send that turn before the Mac has. Only for a conversation placed here.
pub(crate) fn keep_on_host(
    host: &Arc<daemon::RunHost>,
    data: &Path,
    request: StartRunRequest,
    checkout: &str,
) -> Result<(), String> {
    let (request, runs) = place_on_host(data, request, checkout, None)?;
    host.keep_remote_for_phone(request, &runs)
}

/// The request rewritten for this host and its transcript folder. `start`:
/// a turn about to run here, checked as the conversation's writer (it may
/// add the conversation's worktree); `None` only reads an existing placement.
fn place_on_host(
    data: &Path,
    mut request: StartRunRequest,
    checkout: &str,
    start: Option<(&Arc<daemon::RunHost>, Option<u64>)>,
) -> Result<(StartRunRequest, PathBuf), String> {
    if let Some(provider) = validate_request(&request)?.api() {
        if !crate::machine_inference::holds(provider)? {
            if crate::machine_endpoints::is_id(provider) { return Err("This machine doesn't have that self-hosted model. Choose it for this machine in Settings → Machines".into()); }
            let label = crate::providers::lookup(provider).map_or(provider, |e| e.label);
            return Err(format!("Authorize a {label} API key for this machine in Settings → Machines"));
        }
    }

    let id = request.run_id.clone().ok_or("Missing remote Run id")?;
    validate_run_id(&id)?;
    let checkout = resolve_checkout(checkout)?;
    let worktrees = data.join("worktrees");
    std::fs::create_dir_all(&worktrees).map_err(|e| e.to_string())?;
    let root = worktrees.join(&id);
    let runs = data.join("runs");
    std::fs::create_dir_all(&runs).map_err(|e| e.to_string())?;
    // The daemon serializes this comparison and admission with other starts,
    // moves and releases. An idle host may still be ahead of this client.
    if let Some((host, expected_seq)) = start {
        continuity::check_writer(&runs, &id, expected_seq, host.status(&id).0.is_some())?;
    }
    let create = start.is_some();
    let placement = runs.join(format!("{id}.checkout.json"));
    if !placement.exists()
        && std::process::Command::new("tmux")
            .args([
                "has-session",
                "-t",
                &crate::machines::tmux_session_name(&id),
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    {
        return Err("This conversation still has a legacy tmux session. Finish it there and start a new native conversation.".into());
    }
    if placement.exists() {
        let original: PathBuf =
            serde_json::from_slice(&std::fs::read(&placement).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        if original != checkout {
            return Err("This remote conversation belongs to a different checkout".into());
        }
        if !root.join(".git").exists() {
            return Err(
                "The conversation worktree is missing; restore it before continuing".into(),
            );
        }
    } else if !create {
        return Err("This conversation is not on this machine.".into());
    } else {
        if root.join(".git").exists() {
            // A prior setup may have created the worktree but failed before
            // publishing placement. Recover only an unstarted worktree from
            // this exact repository; never reinterpret existing Run history.
            if transcript_path(&runs, &id).exists() {
                return Err("Remote placement is missing for an existing transcript; restore it before continuing".into());
            }
            let common = |dir: &Path| -> Result<PathBuf, String> {
                let output = crate::git::cmd::git_in(dir)?
                    .args(["rev-parse", "--path-format=absolute", "--git-common-dir"])
                    .output()
                    .map_err(|e| e.to_string())?;
                if !output.status.success() {
                    return Err("Could not verify the existing remote worktree".into());
                }
                PathBuf::from(String::from_utf8_lossy(&output.stdout).trim())
                    .canonicalize()
                    .map_err(|e| e.to_string())
            };
            if common(&root)? != common(&checkout)? {
                return Err(
                    "The existing worktree belongs to a different remote repository".into(),
                );
            }
        } else {
            let output = crate::git::cmd::git_in(&checkout)?
                .args(["worktree", "add", "--detach"])
                .arg(&root)
                .arg(fresh_base(&checkout))
                .output()
                .map_err(|e| e.to_string())?;
            if !output.status.success() {
                return Err(format!(
                    "Could not create remote worktree: {}",
                    String::from_utf8_lossy(&output.stderr)
                ));
            }
        }
        let base = crate::git::cmd::git_in(&root)?
            .args(["rev-parse", "HEAD"])
            .output()
            .map_err(|e| e.to_string())?;
        if !base.status.success() {
            return Err("Could not record remote worktree base".into());
        }
        crate::durable::write_atomic_private(&runs.join(format!("{id}.base")), &base.stdout)?;
        crate::durable::write_atomic_private(
            &placement,
            &serde_json::to_vec(&checkout).map_err(|e| e.to_string())?,
        )?;
    }
    let remote_root = root.to_string_lossy().into_owned();
    if let (Some(local_root), Some(prompt)) = (&request.workspace_root, &mut request.system_prompt)
    {
        if !local_root.is_empty() {
            *prompt = prompt.replace(local_root, &remote_root);
        }
    }
    request.workspace_root = Some(remote_root);
    if let Some(context) = &mut request.context {
        context.workspace_root = request.workspace_root.clone();
        context.memory = None;
        context.lens_items.clear();
    }
    // Admitted as a `RunKind::Remote` by `start_remote`: machine-local
    // fields, stored attachment paths and renderer trust are dropped there.
    if let Some(history) = request.conversation_history.take() {
        conversation_search::store_history(&runs, &root, &id, history, !request.rewind.is_empty())?;
    }
    Ok((request, runs))
}

/// Sends the Mac's last settings for a conversation on `binding`'s machine,
/// for its phone session (`keep_on_host`).
pub(crate) fn keep_for_phone_on(binding: &Binding, mut request: StartRunRequest) -> Result<(), String> {
    request.naming = None; request.eyes = None; request.preferred_models.clear();
    request.delegate_session = None; request.command_allowlist.clear();
    query(binding, &Request::RemoteKeepForPhone { request: Box::new(request), checkout: binding.checkout.clone() }).map(|_| ())
}

pub(crate) fn changes_on_host(data: &Path, id: &str) -> Result<(String, String, String), String> {
    validate_run_id(id)?;
    let root = data.join("worktrees").join(id);
    let base = std::fs::read_to_string(data.join("runs").join(format!("{id}.base")))
        .map_err(|e| e.to_string())?;
    // Capture new files before tracked diffs: settling can commit them while
    // this request is reading. That ordering keeps such files in at least one
    // side of the snapshot instead of briefly omitting their contents.
    let untracked = crate::git::cmd::git_in(&root)?
        .args(["ls-files", "--others", "--exclude-standard", "-z"])
        .output()
        .map_err(|e| e.to_string())?;
    if !untracked.status.success() {
        return Err("Could not list new remote files".into());
    }
    let diff = crate::git::cmd::git_in(&root)?
        .args(["diff", "--no-ext-diff", "--no-textconv", base.trim(), "--"])
        .output()
        .map_err(|e| e.to_string())?;
    let status = crate::git::cmd::git_in(&root)?
        .args(["status", "--short"])
        .output()
        .map_err(|e| e.to_string())?;
    if !diff.status.success() || !status.status.success() {
        return Err("Could not read remote changes".into());
    }
    let mut text = String::from_utf8_lossy(&diff.stdout).into_owned();
    let paths: Vec<_> = untracked
        .stdout
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
        .collect();
    for path in paths.iter().take(32) {
        #[cfg(unix)]
        let path = { use std::os::unix::ffi::OsStrExt; std::ffi::OsStr::from_bytes(path) };
        #[cfg(windows)]
        let path = std::ffi::OsStr::new(std::str::from_utf8(path).map_err(|_|"Git returned an invalid Windows path")?);
        if std::fs::symlink_metadata(root.join(path))
            .map_err(|e| e.to_string())?
            .len()
            > 256_000
        {
            text.push_str(&format!(
                "\n[New file {} omitted: larger than 256 KB.]\n",
                path.to_string_lossy()
            ));
            continue;
        }
        let added = crate::git::cmd::git_in(&root)?
            .args([
                "diff",
                "--no-index",
                "--no-ext-diff",
                "--no-textconv",
                "--",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            ])
            .arg(path)
            .output()
            .map_err(|e| e.to_string())?;
        if !matches!(added.status.code(), Some(0 | 1)) {
            return Err("Could not read a new remote file diff".into());
        }
        text.push_str(&String::from_utf8_lossy(&added.stdout));
        if text.len() > 1_000_000 {
            break;
        }
    }
    if paths.len() > 32 {
        text.push_str("\n[Only the first 32 new files are shown; inspect the full remote worktree for the rest.]\n");
    }
    if text.len() > 1_000_000 {
        let mut boundary = 1_000_000;
        while !text.is_char_boundary(boundary) {
            boundary -= 1;
        }
        text.truncate(boundary);
        text.push_str("\n[Diff truncated; inspect the full worktree on the remote machine.]\n");
    }
    Ok((
        text,
        String::from_utf8_lossy(&status.stdout).into_owned(),
        root.to_string_lossy().into_owned(),
    ))
}

#[tauri::command]
pub async fn machine_run_changes(
    app: tauri::AppHandle,
    run_id: String,
) -> Result<serde_json::Value, String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::blocking::run(move || {
        let binding = binding(&base, &run_id)?.ok_or("This is not a remote conversation")?;
        match query(&binding, &Request::RemoteChanges { run_id })? {
            Response::RemoteChanges {
                diff,
                status,
                worktree,
            } => Ok(serde_json::json!({ "diff": diff, "status": status, "worktree": worktree })),
            _ => Err("Unexpected remote changes response".into()),
        }
    })
    .await
}

fn resolve_checkout(checkout: &str) -> Result<PathBuf, String> {
    let checkout = if let Some(rest) = checkout.strip_prefix("~/") {
        crate::cli::home_dir_path()
            .ok_or("Home directory unavailable")?
            .join(rest)
    } else {
        PathBuf::from(checkout)
    };
    checkout
        .canonicalize()
        .map_err(|e| format!("Remote checkout is unavailable: {e}"))
}

// ── Moving a conversation here ──────────────────────────────────────────────
//
// A conversation that began on the Mac can continue on a machine. Two things
// cross: its files, as one snapshot commit of the Mac's working tree pushed to
// the machine's checkout under `refs/klide/moves/<id>`, and its Transcript,
// page by page over the Run host wire. The machine then owns the conversation
// exactly as if it had started there: the next turn replays the whole history
// (Kit) or folds it into a cold CLI session (Claude Code), so nothing is
// summarised away. The Mac's own files and Transcript are left as they were.

/// Where a move's pages collect until the last one publishes them.
fn import_staging(runs: &Path) -> PathBuf {
    runs.join(".importing")
}

fn valid_commit(rev: &str) -> Result<(), String> {
    if matches!(rev.len(), 40 | 64) && rev.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err("Invalid commit for a conversation move".into())
    }
}

/// A Mac path inside a recorded event, as the machine's worktree path. Only an
/// absolute root of at least two components is rewritten — never `/`.
fn rewrite_root(event: AgentEvent, from: &str, to: &str) -> Result<AgentEvent, String> {
    let from = from.trim_end_matches('/');
    if !from.starts_with('/') || from.matches('/').count() < 2 {
        return Ok(event);
    }
    let text = serde_json::to_string(&event).map_err(|e| e.to_string())?;
    match rewrite_root_in_json(&text, from, to)? {
        Some(text) => serde_json::from_str(&text).map_err(|e| e.to_string()),
        None => Ok(event),
    }
}

/// `from` → `to` inside one line of JSON text, as each would be escaped in a
/// string there. `None` when the line doesn't mention `from`.
fn rewrite_root_in_json(text: &str, from: &str, to: &str) -> Result<Option<String>, String> {
    let quoted = |path: &str| serde_json::to_string(path).map(|q| q[1..q.len() - 1].to_string());
    let (from, to) = (quoted(from).map_err(|e| e.to_string())?, quoted(to).map_err(|e| e.to_string())?);
    if !text.contains(&from) {
        return Ok(None);
    }
    Ok(Some(replace_whole_path(text, &from, &to)))
}

/// Replace `from` only where it is the whole root, never the front of a longer
/// name: `/Users/me/dev` must leave `/Users/me/dev2` and `/Users/me/dev.old`
/// alone, while `/Users/me/dev/x`, a closing quote or `dev.` at a sentence's
/// end still count as the root.
fn replace_whole_path(text: &str, from: &str, to: &str) -> String {
    let name_char = |c: char| c.is_alphanumeric() || matches!(c, '-' | '_' | '~' | '@' | '+');
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(from) {
        let after = &rest[at + from.len()..];
        let mut next = after.chars();
        let ends_here = match next.next() {
            None => true,
            Some('.') => !next.next().is_some_and(|c| name_char(c) || c == '.'),
            Some(c) => !name_char(c),
        };
        out.push_str(&rest[..at]);
        out.push_str(if ends_here { to } else { from });
        rest = after;
    }
    out.push_str(rest);
    out
}

// ── Carrying the CLI's own session ──────────────────────────────────────────
//
// A Claude Code conversation is better continued from Claude Code's own
// session than from Klide's Transcript folded into a cold prompt: the session
// holds the tool results, the cache and the CLI's compaction. A move copies
// `<claude home>/projects/<encoded root>/<session>.jsonl` to the machine under
// the worktree's encoded root, and records it for the conversation
// (`delegate::run_sessions`), so the first turn there runs `claude --resume`.
// Vibe's session is a folder (`logs/session/unified/<id>/`) whose files
// are checksummed, so it travels byte for byte as a zip, base64 in chunks
// ([`folder_session_lines`]) over the same pages, and never has its paths
// rewritten. Vibe resolves the pinned plugins on the destination. Codex keeps one
// jsonl per thread, `sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`, found
// by its id, with paths rewritten like Claude Code's. Other agents keep the
// folded history.

fn database_session(provider: &str) -> bool {
    store(provider) == Some(Store::Opencode) || session_db::handles(provider)
}

/// A CLI whose session is a folder named by its id, not one jsonl file.
fn folder_session(provider: &str) -> bool {
    store(provider) == Some(Store::Folder)
}

/// The session on this side, in the CLI's own layout.
fn find_session(provider: &str, sessions: &Path, session: &str) -> Option<PathBuf> {
    if !crate::delegate::run_sessions::plain_id(session) {
        return None;
    }
    if store(provider) == Some(Store::Copilot) {
        let path = sessions.join(session).join("events.jsonl");
        return (path.is_file() && !path.is_symlink() && !path.parent()?.is_symlink())
            .then_some(path);
    }
    if store(provider) == Some(Store::Omp) {
        let suffix = format!("_{session}.jsonl");
        let mut found = None;
        for folder in std::fs::read_dir(sessions).ok()?.flatten() {
            if !folder.file_type().ok()?.is_dir() {
                continue;
            }
            for file in std::fs::read_dir(folder.path()).ok()?.flatten() {
                if file.file_type().ok()?.is_file()
                    && file.file_name().to_string_lossy().ends_with(&suffix)
                {
                    if found.replace(file.path()).is_some() {
                        return None;
                    }
                }
            }
        }
        return found;
    }
    if store(provider) == Some(Store::Codex) {
        return find_codex_rollout(sessions, session);
    }
    if !folder_session(provider) {
        return find_session_file(sessions, session);
    }
    let dir = sessions.join(session);
    dir.is_dir().then_some(dir)
}

/// A session as the lines that travel: a file's own lines, or a folder
/// zipped and cut into base64 chunks.
fn session_lines(provider: &str, path: &Path) -> Result<Vec<String>, String> {
    if folder_session(provider) {
        return folder_session_lines(path);
    }
    let text = std::fs::read_to_string(path).map_err(|e| format!("Could not read the agent's session: {e}"))?;
    Ok(text.lines().filter(|l| !l.trim().is_empty()).map(str::to_string).collect())
}

/// `<sessions>/YYYY/MM/DD/rollout-<time>-<id>.jsonl`, by id. The newest
/// match wins should a thread somehow appear twice.
fn find_codex_rollout(sessions: &Path, session: &str) -> Option<PathBuf> {
    if !crate::delegate::run_sessions::plain_id(session) {
        return None;
    }
    let suffix = format!("-{session}.jsonl");
    let mut found: Option<(std::time::SystemTime, PathBuf)> = None;
    let mut stack = vec![(sessions.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        for entry in std::fs::read_dir(&dir).ok()?.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() && depth < 3 {
                stack.push((path, depth + 1));
            } else if kind.is_file() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with("rollout-") && name.ends_with(&suffix) {
                    let modified = entry.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
                    if found.as_ref().is_none_or(|(t, _)| modified > *t) {
                        found = Some((modified, path));
                    }
                }
            }
        }
    }
    found.map(|(_, path)| path)
}

/// Where a carried session file lands. Claude Code reads a session only
/// from its working directory's project folder, so it always goes there.
/// Codex finds a thread anywhere by id: it lands over this side's own copy
/// when there is one (a round trip, so no stale twin is left), else in the
/// day folder of the thread's first timestamp.
fn session_file_target(
    provider: &str,
    sessions: &Path,
    root: &str,
    session: &str,
    text: &str,
) -> Result<PathBuf, String> {
    if !crate::delegate::run_sessions::plain_id(session) {
        return Err("Invalid CLI session".into());
    }
    if matches!(store(provider), Some(Store::Copilot | Store::Omp)) {
        let mut rows = text.lines();
        let header = |v: &str| {
            serde_json::from_str::<serde_json::Value>(v).map_err(|_| "Invalid CLI session header")
        };
        let mut first = header(rows.next().unwrap_or_default())?;
        // OMP 19 reserves its first line for a fixed-size title record.
        if store(provider) == Some(Store::Omp) && first["type"] == "title" {
            first = header(rows.next().unwrap_or_default())?;
        }
        if store(provider) == Some(Store::Copilot) {
            if first["type"] != "session.start" || first["data"]["sessionId"] != session {
                return Err("Copilot session ID changed".into());
            }
            return Ok(sessions.join(session).join("events.jsonl"));
        }
        if first["type"] != "session" || first["id"] != session || first["cwd"] != root {
            return Err("Oh My Pi session or project changed".into());
        }
        if let Some(path) = find_session(provider, sessions, session) {
            return Ok(path);
        }
        let stamp = first["timestamp"]
            .as_str()
            .filter(|v| chrono::DateTime::parse_from_rfc3339(v).is_ok())
            .ok_or("Missing Oh My Pi start time")?
            .replace([':', '.'], "-");
        let encode = |p: &Path| p.to_string_lossy().replace(['/', '\\', ':'], "-");
        let path = Path::new(root);
        let temp = std::env::temp_dir();
        let name = if let Ok(rel) = path.strip_prefix(&temp) {
            format!("-tmp-{}", encode(rel))
        } else if let Some(rel) =
            crate::cli::home_dir_path().and_then(|h| path.strip_prefix(h).ok())
        {
            format!("-{}", encode(rel))
        } else {
            format!("--{}--", encode(path).trim_start_matches('-'))
        };
        return Ok(sessions.join(name).join(format!("{stamp}_{session}.jsonl")));
    }
    if store(provider) == Some(Store::Claude) {
        return Ok(sessions
            .join(claude_project_dir_name(root))
            .join(format!("{session}.jsonl")));
    }
    if let Some(existing) = find_codex_rollout(sessions, session) {
        return Ok(existing);
    }
    let stamp = text
        .lines()
        .next()
        .and_then(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .and_then(|v| {
            v.get("timestamp")
                .and_then(|t| t.as_str())
                .map(str::to_string)
        })
        .filter(|t| {
            t.len() >= 19
                && t.is_char_boundary(19)
                && t[..19]
                    .chars()
                    .all(|c| c.is_ascii_digit() || "-T:".contains(c))
        })
        .ok_or("The Codex session has no start time to file it under")?;
    let (date, time) = (&stamp[..10], stamp[11..19].replace(':', "-"));
    let day: PathBuf = date.split('-').collect();
    Ok(sessions
        .join(day)
        .join(format!("rollout-{date}T{time}-{session}.jsonl")))
}

fn save_native_log(projects: &Path, target: &Path, text: &str) -> Result<(), String> {
    let folder = target.parent().ok_or("Missing session folder")?;
    if target.is_symlink()
        || !folder
            .canonicalize()
            .map_err(|e| e.to_string())?
            .starts_with(projects.canonicalize().map_err(|e| e.to_string())?)
    {
        return Err("Session path leaves the CLI store.".into());
    }
    if !target.exists() {
        return crate::durable::write_atomic_new(target, text.as_bytes());
    }
    // Path rewrites can change whitespace or key order. Only OMP's title
    // record is mutable. Never drop a locally appended or edited event.
    let previous = std::fs::read_to_string(target).map_err(|e| e.to_string())?;
    let mut next = text.lines().filter(|v| !v.trim().is_empty());
    for (index, line) in previous
        .lines()
        .filter(|v| !v.trim().is_empty())
        .enumerate()
    {
        let parse = |s: &str| {
            serde_json::from_str::<serde_json::Value>(s).map_err(|_| "Invalid session event")
        };
        let before = parse(line)?;
        let after = parse(next.next().ok_or("The destination has newer messages.")?)?;
        if before != after && !(index == 0 && before["type"] == "title" && after["type"] == "title")
        {
            return Err(
                "Conversation histories diverged. The destination was left unchanged.".into(),
            );
        }
    }
    crate::durable::write_atomic_private(target, text.as_bytes())
}

/// Base64 chunk size: well under a page, so a page always holds one.
const FOLDER_CHUNK: usize = 512 * 1024;

fn folder_session_lines(dir: &Path) -> Result<Vec<String>, String> {
    use base64::Engine;
    use std::io::Write;
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let mut stack = vec![dir.to_path_buf()];
    while let Some(folder) = stack.pop() {
        let mut entries: Vec<_> = std::fs::read_dir(&folder).map_err(|e| e.to_string())?.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            let kind = entry.file_type().map_err(|e| e.to_string())?;
            if kind.is_dir() {
                stack.push(path);
            } else if kind.is_file() {
                let name = path.strip_prefix(dir).map_err(|e| e.to_string())?.components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/");
                zip.start_file(name, options).map_err(|e| e.to_string())?;
                zip.write_all(&std::fs::read(&path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
            }
        }
    }
    let bytes = zip.finish().map_err(|e| e.to_string())?.into_inner();
    let text = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(text.as_bytes().chunks(FOLDER_CHUNK).map(|c| String::from_utf8_lossy(c).into_owned()).collect())
}

/// Unpack [`folder_session_lines`] into `<sessions>/<session>`, replacing a
/// copy already there only once the new one is complete. Entries that would
/// land outside the folder are refused.
fn unpack_folder_session(lines: &[String], sessions: &Path, session: &str) -> Result<(), String> {
    use base64::Engine;
    if !crate::delegate::run_sessions::plain_id(session) {
        return Err("This agent's session can't be moved".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(lines.concat()).map_err(|e| format!("The agent's session arrived damaged: {e}"))?;
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| format!("The agent's session arrived damaged: {e}"))?;
    std::fs::create_dir_all(sessions).map_err(|e| e.to_string())?;
    let staging = sessions.join(format!(".klide-import-{session}"));
    let _ = std::fs::remove_dir_all(&staging);
    for index in 0..archive.len() {
        let mut file = archive.by_index(index).map_err(|e| e.to_string())?;
        let name = file.enclosed_name().ok_or("The agent's session holds a path outside its folder")?;
        let target = staging.join(name);
        if let Some(dir) = target.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let mut out = std::fs::File::create(&target).map_err(|e| e.to_string())?;
        std::io::copy(&mut file, &mut out).map_err(|e| e.to_string())?;
    }
    let target = sessions.join(session);
    if target.exists() {
        std::fs::remove_dir_all(&target).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&staging, &target).map_err(|e| e.to_string())
}

/// Claude Code's project folder name for a working directory: every
/// character but ASCII letters and digits becomes `-`.
fn claude_project_dir_name(root: &str) -> String {
    root.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

fn cli_sessions_dir(provider: &str) -> Option<PathBuf> {
    crate::delegate::lookup(provider)?.sessions_dir(&crate::delegate::home::ProcessEnv)
}

// The agent emits RunStarted for every turn (including provider switches).
// A nested run's events cannot choose the parent conversation's session.
fn last_turn_provider<'a>(id: &str, events: &'a [AgentEvent]) -> Option<&'a str> {
    events.iter().rev().find_map(|event| match event {
        AgentEvent::RunStarted { run_id, provider, .. } if run_id == id => Some(provider.as_str()),
        _ => None,
    })
}

// A run may have session IDs for several agents. Never substitute an older
// agent when the latest one is unsupported or its session has disappeared.
fn session_for_move(run_id: &str, events: &[AgentEvent]) -> Option<(String, String)> {
    use crate::delegate::run_sessions;
    let (provider, id) = match last_turn_provider(run_id, events) {
        Some(provider) => (provider.to_owned(), run_sessions::get(run_id, provider)?),
        None => run_sessions::sole_session(run_id)?,
    };
    crate::machines::is_remote_agent(&provider).then_some((provider, id))
}

fn carried_session(run_id: &str, events: &[AgentEvent]) -> Option<(String, String)> {
    let (provider, session) = session_for_move(run_id, events)?;
    if !database_session(&provider) {
        find_session(&provider, &cli_sessions_dir(&provider)?, &session)?;
    }
    Some((provider, session))
}

/// `<projects>/<any project>/<session>.jsonl` — found by id rather than by
/// re-deriving the CLI's folder name for a cwd.
fn find_session_file(projects: &Path, session: &str) -> Option<PathBuf> {
    if !crate::delegate::run_sessions::plain_id(session) {
        return None;
    }
    std::fs::read_dir(projects).ok()?.flatten().map(|dir| dir.path().join(format!("{session}.jsonl"))).find(|f| f.is_file())
}

/// Lines of a session file in pages that fit the wire, like `import_pages`.
fn session_pages(lines: Vec<String>) -> Result<Vec<Vec<String>>, String> {
    let budget = crate::pty_wire::MAX_WIRE_LINE.saturating_sub(64 * 1024) / 2;
    let mut pages = vec![Vec::new()];
    let mut bytes = 0;
    for line in lines {
        let size = serde_json::to_string(&line).map_err(|e| e.to_string())?.len() + 1;
        if size > budget {
            return Err("One entry in this conversation's session is too large to move".into());
        }
        if bytes + size > budget && !pages.last().is_some_and(Vec::is_empty) {
            pages.push(Vec::new());
            bytes = 0;
        }
        bytes += size;
        pages.last_mut().expect("one page").push(line);
    }
    Ok(pages)
}

pub(crate) struct SessionPage<'a> {
    pub provider: &'a str,
    pub session: &'a str,
    pub local_root: &'a str,
    pub from_line: u64,
    pub lines: Vec<String>,
    pub last: bool,
}

pub(crate) fn import_session_on_host(host: &Arc<daemon::RunHost>, data: &Path, id: &str, page: SessionPage<'_>) -> Result<(), String> {
    if database_session(page.provider) {
        return import_session_into(host, data, data, id, page);
    }
    let projects = cli_sessions_dir(page.provider).ok_or("This machine has no home for the agent's sessions")?;
    import_session_into(host, data, &projects, id, page)
}

fn record_moved_session(id: &str, provider: &str, session: &str) -> Result<(), String> {
    use crate::delegate::run_sessions;
    run_sessions::record(id, provider, session);
    if run_sessions::get(id, provider).as_deref() != Some(session) {
        return Err("Could not save the moved conversation's session".into());
    }
    // A long-lived host can remember a previous visit, even with the
    // same native id. Refresh the session and its instructions both ways.
    crate::delegate::adopt_session(id, provider, session);
    Ok(())
}

fn import_session_into(host: &Arc<daemon::RunHost>, data: &Path, projects: &Path, id: &str, page: SessionPage<'_>) -> Result<(), String> {
    validate_run_id(id)?;
    if !crate::machines::is_remote_agent(page.provider) || !crate::delegate::run_sessions::plain_id(page.session) {
        return Err("This agent's session can't be moved".into());
    }
    if host.status(id).0.is_some() {
        return Err(run_host::busy(id));
    }
    let runs = data.join("runs");
    // A conversation a turn has already run on here is the machine's own.
    if transcript_path(&runs, id).exists()
        && std::fs::read_to_string(runs.join(format!("{id}.moved"))).ok().and_then(|n| n.trim().parse::<usize>().ok())
            != Some(read_events(&runs, id)?.len())
    {
        return Err("This conversation is already on this machine".into());
    }
    let staging = import_staging(&runs);
    std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let staged = staging.join(format!("{id}.session.jsonl"));
    let ready = staging.join(format!("{id}.opencode.ready"));
    if page.from_line == 0 {
        for path in [&staged, &ready] {
            match std::fs::remove_file(path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.to_string()),
            }
        }
    } else {
        let have = std::fs::read_to_string(&staged).map(|t| t.lines().count() as u64).unwrap_or(0);
        if have != page.from_line {
            return Err("A conversation move lost its place; start the move again".into());
        }
    }
    // The worktree is created by the Transcript's first page, after this;
    // its path is known already. Resolved like the CLI resolves its cwd.
    let worktrees = data.join("worktrees");
    std::fs::create_dir_all(&worktrees).map_err(|e| e.to_string())?;
    let root = std::fs::canonicalize(&worktrees).map_err(|e| e.to_string())?.join(id);
    let remote_root = root.to_string_lossy().into_owned();
    let folder = folder_session(page.provider);
    let mut text = String::new();
    for line in page.lines {
        // A folder's chunks are opaque bytes; only a jsonl names paths.
        let line = if folder || database_session(page.provider) { line } else { rewrite_root_in_json(&line, page.local_root, &remote_root)?.unwrap_or(line) };
        text.push_str(&line);
        text.push('\n');
    }
    use std::io::Write;
    std::fs::OpenOptions::new().create(true).append(true).open(&staged).and_then(|mut f| f.write_all(text.as_bytes())).map_err(|e| e.to_string())?;
    if page.provider == "opencode" {
        // Seal only a complete export. import_on_host creates the worktree
        // and verifies the CLI binding before publishing the transcript.
        if page.last {
            let text = std::fs::read_to_string(&staged).map_err(|e| e.to_string())?;
            opencode::decode(&text, page.session)?;
            std::fs::rename(&staged, ready).map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    if session_db::handles(page.provider) {
        if page.last {
            let text = std::fs::read_to_string(&staged).map_err(|e| e.to_string())?;
            let imported = session_db::install(page.provider, page.session, &text, &root)?;
            record_moved_session(id, page.provider, &imported)?;
            let _ = std::fs::remove_file(staged);
        }
        return Ok(());
    }
    if page.last && folder {
        let staged_text = std::fs::read_to_string(&staged).map_err(|e| e.to_string())?;
        let lines: Vec<String> = staged_text.lines().map(str::to_string).collect();
        unpack_folder_session(&lines, projects, page.session)?;
        let _ = std::fs::remove_file(&staged);
        record_moved_session(id, page.provider, page.session)?;
    } else if page.last {
        let staged_text = std::fs::read_to_string(&staged).map_err(|e| e.to_string())?;
        let target = session_file_target(page.provider, projects, &root.to_string_lossy(), page.session, &staged_text)?;
        if let Some(dir) = target.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        if matches!(store(page.provider), Some(Store::Copilot | Store::Omp)) {
            save_native_log(projects, &target, &staged_text)?;
            let _ = std::fs::remove_file(&staged);
        } else if std::fs::rename(&staged, &target).is_err() {
            std::fs::copy(&staged, &target).map_err(|e| e.to_string())?;
            let _ = std::fs::remove_file(&staged);
        }
        record_moved_session(id, page.provider, page.session)?;
    }
    Ok(())
}

pub(crate) struct ImportPage<'a> {
    pub opencode_session: Option<String>,
    pub checkout: &'a str,
    pub start: &'a str,
    pub base: &'a str,
    pub local_root: &'a str,
    pub from_seq: u64,
    pub events: Vec<AgentEvent>,
    pub last: bool,
}

pub(crate) fn import_on_host(
    host: &Arc<daemon::RunHost>,
    data: &Path,
    id: &str,
    page: ImportPage<'_>,
) -> Result<(), String> {
    validate_run_id(id)?;
    valid_commit(page.start)?;
    valid_commit(page.base)?;
    if host.status(id).0.is_some() {
        return Err(run_host::busy(id));
    }
    let runs = data.join("runs");
    let staging = import_staging(&runs);
    std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let root = data.join("worktrees").join(id);
    let marker = runs.join(format!("{id}.moved"));
    if transcript_path(&runs, id).exists() {
        // The Mac publishes a move only after this reply. If the reply was
        // lost, the Mac retries from page 0 and finds the copy published
        // here: replace it as long as no turn has run on it since.
        let untouched = page.from_seq == 0
            && std::fs::read_to_string(&marker).ok().and_then(|n| n.trim().parse::<usize>().ok())
                == Some(read_events(&runs, id)?.len());
        if !untouched {
            return Err("This conversation is already on this machine".into());
        }
        std::fs::remove_file(transcript_path(&runs, id)).map_err(|e| e.to_string())?;
    }
    if page.from_seq == 0 {
        let checkout = resolve_checkout(page.checkout)?;
        std::fs::create_dir_all(data.join("worktrees")).map_err(|e| e.to_string())?;
        // A retried move starts over: the earlier attempt never published a
        // Transcript, so its worktree holds nothing a Run wrote.
        if root.exists() {
            let _ = crate::git::cmd::git_in(&checkout)?.args(["worktree", "remove", "--force"]).arg(&root).output();
            if root.exists() {
                std::fs::remove_dir_all(&root).map_err(|e| e.to_string())?;
            }
            let _ = crate::git::cmd::git_in(&checkout)?.args(["worktree", "prune"]).output();
        }
        let added = crate::git::cmd::git_in(&checkout)?
            .args(["worktree", "add", "--detach"])
            .arg(&root)
            .arg(page.start)
            .output()
            .map_err(|e| e.to_string())?;
        if !added.status.success() {
            return Err(format!("Could not create the conversation's worktree: {}", String::from_utf8_lossy(&added.stderr).trim()));
        }
        // The worktree holds the snapshot now; the ref only carried it here.
        let _ = crate::git::cmd::git_in(&checkout)?.args(["update-ref", "-d", &format!("refs/klide/moves/{id}")]).output();
        // Back to the Mac's HEAD, files kept: what was uncommitted there is
        // uncommitted here, and Remote changes reads it against that base.
        let reset = crate::git::cmd::git_in(&root)?
            .args(["reset", "-q", page.base])
            .output()
            .map_err(|e| e.to_string())?;
        if !reset.status.success() {
            return Err(format!("Could not restore uncommitted work: {}", String::from_utf8_lossy(&reset.stderr).trim()));
        }
        crate::durable::write_atomic_private(&runs.join(format!("{id}.base")), format!("{}\n", page.base).as_bytes())?;
        crate::durable::write_atomic_private(
            &runs.join(format!("{id}.checkout.json")),
            &serde_json::to_vec(&checkout).map_err(|e| e.to_string())?,
        )?;
        match std::fs::remove_file(transcript_path(&staging, id)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    } else {
        let staged = if transcript_path(&staging, id).exists() { read_events(&staging, id)?.len() as u64 } else { 0 };
        if staged != page.from_seq {
            return Err("A conversation move lost its place; start the move again".into());
        }
    }
    let remote_root = root.to_string_lossy().into_owned();
    for (offset, event) in page.events.into_iter().enumerate() {
        let event = rewrite_root(event, page.local_root, &remote_root)?;
        append_event(&staging, id, page.from_seq + offset as u64, &event)?;
    }
    if page.last {
        let staged = transcript_path(&staging, id);
        let count = if staged.exists() { read_events(&staging, id)?.len() } else { 0 };
        if let Some(session) = page.opencode_session {
            let path = staging.join(format!("{id}.opencode.ready"));
            let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
            let imported = opencode::import(&text, &session, &root, &staging)?;
            record_moved_session(id, "opencode", &imported)?;
            let _ = std::fs::remove_file(path);
        }
        crate::durable::write_atomic_private(&marker, format!("{count}\n").as_bytes())?;
        if staged.exists() {
            std::fs::rename(&staged, transcript_path(&runs, id)).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn git_text(output: std::process::Output, what: &str) -> Result<String, String> {
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        Err(format!("{what}: {}", String::from_utf8_lossy(&output.stderr).trim()))
    }
}

/// One commit holding the folder exactly as it is — tracked edits and new
/// files alike, ignored files left out — built in a private index so the
/// person's staging area and files are never touched. Returns (snapshot, HEAD).
fn snapshot_commit(root: &Path, index: &Path) -> Result<(String, String), String> {
    let head = git_text(crate::git::cmd::git_in(root)?.args(["rev-parse", "--verify", "HEAD"]).output().map_err(|e| e.to_string())?, "This project has no commit to move from")?;
    let _ = std::fs::remove_file(index);
    let in_index = |args: &[&str]| -> Result<std::process::Output, String> {
        crate::git::cmd::git_in(root)?.env("GIT_INDEX_FILE", index).args(args).output().map_err(|e| e.to_string())
    };
    git_text(in_index(&["read-tree", "HEAD"])?, "Could not read the project's files")?;
    git_text(in_index(&["add", "-A"])?, "Could not collect uncommitted work")?;
    let tree = git_text(in_index(&["write-tree"])?, "Could not snapshot the project's files")?;
    let _ = std::fs::remove_file(index);
    let commit = crate::git::cmd::git_in(root)?
        .envs([
            ("GIT_AUTHOR_NAME", "Klide"),
            ("GIT_AUTHOR_EMAIL", "klide@localhost"),
            ("GIT_COMMITTER_NAME", "Klide"),
            ("GIT_COMMITTER_EMAIL", "klide@localhost"),
        ])
        .args(["commit-tree", &tree, "-p", &head, "-m", "Klide: conversation move snapshot"])
        .output()
        .map_err(|e| e.to_string())?;
    Ok((git_text(commit, "Could not snapshot the project's files")?, head))
}

/// Pages of at most half a wire line each, so a long Transcript crosses
/// whatever its size.
fn import_pages(events: Vec<AgentEvent>) -> Result<Vec<Vec<AgentEvent>>, String> {
    let budget = crate::pty_wire::MAX_WIRE_LINE.saturating_sub(64 * 1024) / 2;
    let mut pages = vec![Vec::new()];
    let mut bytes = 0;
    for event in events {
        let size = serde_json::to_vec(&event).map_err(|e| e.to_string())?.len() + 1;
        if size > budget {
            return Err("One message in this conversation is too large to move".into());
        }
        if bytes + size > budget && !pages.last().is_some_and(Vec::is_empty) {
            pages.push(Vec::new());
            bytes = 0;
        }
        bytes += size;
        pages.last_mut().expect("one page").push(event);
    }
    Ok(pages)
}

/// Hold this conversation's dispatch fence once no turn of it runs here,
/// waiting up to three seconds for one that is just settling.
async fn wait_for_idle(app: &tauri::AppHandle, run_id: &str) -> Result<dispatch_cancel::Dispatch, String> {
    for attempt in 0..12 {
        if attempt > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
        let Ok(dispatch) = dispatch_cancel::Dispatch::register(run_id) else { continue };
        let running = app.state::<AgentSupervisorState>().runs.lock().map_err(|_| "Agent state unavailable")?.contains_key(run_id)
            || daemon_client::statuses(app)?.contains_key(run_id);
        if !running {
            return Ok(dispatch);
        }
    }
    Err("Wait for this turn to finish, then move the conversation".into())
}

/// Move a conversation that ran on this Mac to `machine_id`, files and
/// history, between turns. Refused while a turn runs; afterwards the
/// conversation is the machine's (`binding`), and local execution is refused.
#[tauri::command]
pub async fn agent_move_conversation(
    app: tauri::AppHandle,
    run_id: String,
    machine_id: String,
    workspace_root: String,
    reviewed: Option<requested::ReviewedMove>,
) -> Result<(), String> {
    validate_run_id(&run_id)?;
    // The history's paths are rewritten from a Unix root (`rewrite_root`).
    if cfg!(windows) {
        return Err("Moving a conversation from Windows isn't supported yet".into());
    }
    // Fences a start of this conversation for the whole move. A turn reports
    // itself settled a moment before its Run lets go, so a move asked for at
    // that instant waits a little here rather than failing.
    let _dispatch = wait_for_idle(&app, &run_id).await?;
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    // The storage lock covers only reading the Transcript: every Run start
    // takes it, and the push and pages below can take minutes.
    let events = {
        let _storage_guard = crate::storage::RUN_STORAGE_GATE.lock().await;
        let runs = app_runs_dir(&app)?;
        let (base, run_id) = (base.clone(), run_id.clone());
        crate::blocking::run(move || {
            let _storage_lease = crate::process_lock::exclusive(&base.join("run-storage.lock"))?;
            if transcript_path(&runs, &run_id).exists() { read_events(&runs, &run_id) } else { Ok(Vec::new()) }
        })
        .await?
    };
    crate::blocking::run(move || {
        move_to_machine(crate::machine_connection::live(), &base, &machine_id, &|id| crate::machines::get(id), &run_id, &workspace_root, events, reviewed)
    })
    .await
}

/// The Mac side of a move, once no turn runs: everything after the dispatch
/// fence and the Transcript read, through `conn`.
fn move_to_machine(
    conn: &dyn MachineConnection,
    base: &Path,
    machine_id: &str,
    machines: &dyn Fn(&str) -> Option<crate::machines::Machine>,
    run_id: &str,
    workspace_root: &str,
    mut events: Vec<AgentEvent>,
    reviewed: Option<requested::ReviewedMove>,
) -> Result<(), String> {
    let (base, run_id, workspace_root) = (base.to_path_buf(), run_id.to_string(), workspace_root.to_string());
    let query = |binding: &Binding, request: &Request| query_on(conn, binding, request);
    {
        let _lock = placement::lock(&base, &run_id)?;
        if binding(&base, &run_id)?.is_some() {
            return Err("This conversation already runs on a machine".into());
        }
        let machine = machines(machine_id).ok_or("Remote machine is no longer configured")?;
        let general = reviewed.as_ref().and_then(|r| r.general.as_ref());
        let snapshot = if let Some(review) = &reviewed {
            review.check(&machine, &workspace_root)?;
            review.prepare(&run_id, &workspace_root, &mut events)?
        } else { None };
        let os = conn.target(&machine.ssh_host)?.os;
        if os == crate::remote_platform::HostOs::Windows {
            return Err("Moving a conversation to a Windows machine isn't supported yet".into());
        }
        let binding = Binding { os, machine_id: machine.id.clone(), ssh_host: machine.ssh_host.clone(), checkout: machine.remote_checkout(&workspace_root), inference: None };
        if !helper_runs(conn, &binding)? {
            return Err("Install the matching Run host in Settings → Machines before moving this conversation".into());
        }
        if matches!(query(&binding, &Request::ChatStatus { run_id: run_id.clone() })?, Response::ChatStatus { status: Some(_), .. }) {
            return Err(run_host::busy(&run_id));
        }
        settle_pending_release(conn, &base, &run_id, &machine.id)?;

        let root = PathBuf::from(&workspace_root);
        let (start, head) = if let Some(scope) = general {
            let empty = general::empty_head(&root)?;
            if scope.needs_checkout {
                crate::machine_project::prepare_empty(conn, &machine, &workspace_root, &empty)?;
            }
            (empty.clone(), empty)
        } else {
            snapshot_commit(&root, &base.join("remote-runs").join(format!("{run_id}.index")))?
        };
        let remote = conn.git_remote(&binding.ssh_host, &binding.checkout)?;
        let refspec = format!("+{start}:refs/klide/moves/{run_id}");
        let args = ["push", "--no-verify", "--quiet", &remote.url, &refspec];
        let mut push = if general.is_some() {
            let mut cmd = crate::git::cmd::git_in(&root)?;
            cmd.args(args);
            cmd
        } else { crate::git::cmd::git_action(&root, &args)? };
        remote.apply(&mut push);
        let pushed = push.output().map_err(|e| e.to_string())?;
        git_text(pushed, &format!("Could not send this project's files to {}", machine.label()))?;

        // The CLI's own session first: the Transcript's last page publishes
        // the conversation there, so everything it needs is already in place.
        let mut opencode_session = None;
        let native = match snapshot {
            Some(data) => Some((data.provider, data.session, Some(data.lines))),
            None => carried_session(&run_id, &events).map(|(provider, session)| (provider, session, None)),
        };
        if let Some((provider, session, snapshot)) = native {
            if provider == "opencode" {
                opencode_session = Some(session.clone());
            }
            let pages = session_pages(match snapshot { Some(lines) => lines, None => transfer_lines(&provider, &session)? })?;
            let count = pages.len();
            let mut from_line = 0u64;
            for (index, lines) in pages.into_iter().enumerate() {
                let len = lines.len() as u64;
                let request = Request::RemoteImportSession {
                    run_id: run_id.clone(),
                    provider: provider.clone(),
                    session: session.clone(),
                    local_root: workspace_root.clone(),
                    from_line,
                    lines,
                    last: index + 1 == count,
                };
                match query(&binding, &request) {
                    Ok(_) => {}
                    Err(error) if error.contains("unknown variant") => return Err("Update the Run host in Settings → Machines to move conversations there".into()),
                    Err(error) => return Err(error),
                }
                from_line += len;
            }
        }
        // The next turn runs there: tell the agent, so it doesn't doubt the move.
        events.push(if general.is_some() {
            placement_note(&run_id, format!("This conversation moved to {} in General. You have a new, empty working folder. No project files were transferred.", machine.label()))?
        } else { moved_note(&run_id, &machine.label())? });
        let pages = import_pages(events)?;
        let count = pages.len();
        let mut from_seq = 0u64;
        for (index, events) in pages.into_iter().enumerate() {
            let len = events.len() as u64;
            let request = Request::RemoteImport {
                opencode_session: opencode_session.clone(),
                run_id: run_id.clone(),
                checkout: binding.checkout.clone(),
                start: start.clone(),
                base: head.clone(),
                local_root: workspace_root.clone(),
                from_seq,
                events,
                last: index + 1 == count,
            };
            match query(&binding, &request) {
                Ok(_) => {}
                Err(error) if error.contains("unknown variant") => return Err("Update the Run host in Settings → Machines to move conversations there".into()),
                Err(error) => return Err(error),
            }
            from_seq += len;
        }
        // Published only now: a move that failed partway leaves the
        // conversation on this Mac, where it was.
        placement::place(&base, &run_id, &binding)?;
        if let Ok(mut cache) = cache().lock() {
            cache.remove(&run_id);
        }
        Ok(())
    }
}

/// What the moved conversation's next turn reads first, as a fenced
/// delivery after its last answer: a resumed CLI session gets it in front of
/// the operator's next message (`delegate::chat::resumed_turn_text`), and Kit
/// replays it in place.
fn moved_note(run_id: &str, label: &str) -> Result<AgentEvent, String> {
    placement_note(run_id, format!(
        "The operator moved this conversation from their Mac to the machine {label}. \
         The move is complete: from this turn on you run on {label}. The working folder, \
         files and commands are there, a copy of the project including its uncommitted changes."
    ))
}

/// Where the conversation runs now, as a fenced delivery (`DeliveredItem::Moved`).
fn placement_note(run_id: &str, text: String) -> Result<AgentEvent, String> {
    let delivery = super::delivery::Delivery::new(vec![super::delivery::DeliveredItem::Moved { text }])?;
    Ok(AgentEvent::ContextInjected {
        run_id: run_id.to_string(),
        role: "user".into(),
        content: delivery.render(),
        before_user: false,
        ts: transcripts::now_ms(),
    })
}

// ── Bringing a conversation back to the Mac ─────────────────────────────────
//
// The mirror of a move (docs/MACHINE_SWAP.md slice 2). The machine snapshots
// the conversation's worktree into `refs/klide/returns/<id>`; the Mac fetches
// it onto the branch `klide/returned/<id>`, pulls the Transcript and the CLI's
// own session back with the root rewritten, and only then asks the machine to
// archive its copy. The Mac's checkout changes only when nothing there can be
// lost: clean, and still at the commit the machine started from. Otherwise the
// branch waits for the person.

pub(crate) struct Exported {
    pub commit: String,
    pub head: String,
    pub base: String,
    pub worktree: String,
    pub worktree_real: String,
    pub session: Option<(String, String)>,
}

pub(crate) fn export_on_host(host: &Arc<daemon::RunHost>, data: &Path, id: &str) -> Result<Exported, String> {
    validate_run_id(id)?;
    if host.status(id).0.is_some() {
        return Err(run_host::busy(id));
    }
    let runs = data.join("runs");
    if !transcript_path(&runs, id).exists() {
        return Err("This conversation isn't on this machine".into());
    }
    let root = data.join("worktrees").join(id);
    if !root.is_dir() {
        return Err("This conversation's files are no longer on this machine".into());
    }
    let base = std::fs::read_to_string(runs.join(format!("{id}.base"))).map_err(|e| e.to_string())?.trim().to_string();
    valid_commit(&base)?;
    let staging = import_staging(&runs);
    std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let (commit, head) = snapshot_commit(&root, &staging.join(format!("{id}.export-index")))?;
    git_text(
        crate::git::cmd::git_in(&root)?.args(["update-ref", &format!("refs/klide/returns/{id}"), &commit]).output().map_err(|e| e.to_string())?,
        "Could not keep the conversation's files for the trip back",
    )?;
    let session = carried_session(id, &read_events(&runs, id)?);
    let worktree_real = std::fs::canonicalize(&root).map_err(|e| e.to_string())?.to_string_lossy().into_owned();
    Ok(Exported { commit, head, base, worktree: root.to_string_lossy().into_owned(), worktree_real, session })
}

fn transfer_lines(provider: &str, session: &str) -> Result<Vec<String>, String> {
    if session_db::handles(provider) {
        let data = session_db::read(provider, session, &crate::delegate::ProcessEnv, true)?;
        if data.row.status != "done" || data.messages.is_empty() {
            return Err("Finish the turn before moving this session.".into());
        }
        return Ok(data.lines);
    }
    if store(provider) == Some(Store::Opencode) {
        return opencode::export(session);
    }
    let file = cli_sessions_dir(provider)
        .and_then(|dir| find_session(provider, &dir, session))
        .ok_or("The agent's session is no longer on this machine")?;
    session_lines(provider, &file)
}

pub(crate) fn read_session_on_host(id: &str, provider: &str, session: &str, from_line: u64) -> Result<(Vec<String>, u64, bool), String> {
    validate_run_id(id)?;
    if !crate::machines::is_remote_agent(provider) || crate::delegate::run_sessions::get(id, provider).as_deref() != Some(session) {
        return Err("That session isn't this conversation's".into());
    }
    let all = transfer_lines(provider, session)?;
    let start = usize::try_from(from_line).map_err(|_| "Invalid session line")?.min(all.len());
    let budget = crate::pty_wire::MAX_WIRE_LINE.saturating_sub(64 * 1024) / 2;
    let (mut lines, mut bytes) = (Vec::new(), 0);
    for line in &all[start..] {
        let size = serde_json::to_string(line).map_err(|e| e.to_string())?.len() + 1;
        if size > budget {
            return Err("One entry in this conversation's session is too large to bring back".into());
        }
        if !lines.is_empty() && bytes + size > budget {
            break;
        }
        bytes += size;
        lines.push(line.to_string());
    }
    let next = start as u64 + lines.len() as u64;
    Ok((lines, next, (next as usize) < all.len()))
}

/// Archive this machine's copy: its Transcript files move to
/// `runs/.returned/<id>-<ms>/`, the worktree goes (its files are kept in
/// `refs/klide/returns/<id>`).
pub(crate) fn release_on_host(host: &Arc<daemon::RunHost>, data: &Path, id: &str) -> Result<(), String> {
    validate_run_id(id)?;
    if host.status(id).0.is_some() {
        return Err(run_host::busy(id));
    }
    let runs = data.join("runs");
    if !transcript_path(&runs, id).exists() {
        return Err("This conversation isn't on this machine".into());
    }
    let archive = runs.join(".returned").join(format!("{id}-{}", transcripts::now_ms()));
    std::fs::create_dir_all(&archive).map_err(|e| e.to_string())?;
    let checkout: Option<PathBuf> = std::fs::read(runs.join(format!("{id}.checkout.json"))).ok().and_then(|b| serde_json::from_slice(&b).ok());
    let prefix = format!("{id}.");
    for entry in std::fs::read_dir(&runs).map_err(|e| e.to_string())?.flatten() {
        if entry.file_name().to_string_lossy().starts_with(&prefix) {
            std::fs::rename(entry.path(), archive.join(entry.file_name())).map_err(|e| e.to_string())?;
        }
    }
    let root = data.join("worktrees").join(id);
    if root.exists() {
        if let Some(checkout) = &checkout {
            let _ = crate::git::cmd::git_in(checkout)?.args(["worktree", "remove", "--force"]).arg(&root).output();
        }
        if root.exists() {
            std::fs::remove_dir_all(&root).map_err(|e| e.to_string())?;
        }
        if let Some(checkout) = &checkout {
            let _ = crate::git::cmd::git_in(checkout)?.args(["worktree", "prune"]).output();
        }
    }
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BroughtBack {
    /// The machine's work is in this checkout now, as uncommitted changes.
    pub applied: bool,
    /// Where the machine's work also waits, applied or not.
    pub branch: String,
    /// Why it wasn't applied, when it wasn't.
    pub reason: Option<String>,
}

/// Finish a release an earlier bring-back couldn't, before the conversation
/// goes back to that machine.
fn settle_pending_release(conn: &dyn MachineConnection, base: &Path, id: &str, machine_id: &str) -> Result<(), String> {
    let Some(earlier) = placement::pending_release(base, id, machine_id)? else { return Ok(()) };
    match query_on(conn, &earlier, &Request::RemoteRelease { run_id: id.to_string() }) {
        Ok(_) => {}
        // Already archived (or never arrived): nothing left to let go of.
        Err(error) if error.contains("isn't on this machine") => {}
        Err(error) => return Err(format!("The machine still holds an earlier copy of this conversation: {error}")),
    }
    placement::released(base, id)
}

/// Rewrite the machine's worktree paths, as given and as resolved, to the Mac's root.
fn rewrite_back(text_or_event: AgentEvent, exported: &Exported, local: &str) -> Result<AgentEvent, String> {
    let event = rewrite_root(text_or_event, &exported.worktree, local)?;
    if exported.worktree_real != exported.worktree { rewrite_root(event, &exported.worktree_real, local) } else { Ok(event) }
}

fn rewrite_line_back(line: String, exported: &Exported, local: &str) -> Result<String, String> {
    let line = rewrite_root_in_json(&line, &exported.worktree, local)?.unwrap_or(line);
    Ok(rewrite_root_in_json(&line, &exported.worktree_real, local)?.unwrap_or(line))
}

/// Put the machine's work into the Mac's checkout when nothing there can be
/// lost. `Ok(None)` when applied; `Ok(Some(reason))` when it was left alone.
fn apply_returned(root: &Path, exported: &Exported) -> Result<Option<String>, String> {
    // Untracked files are not changes to the project: Klide's own `.klide/`
    // folder is one, and it is in nearly every checkout. Git still refuses a
    // fast-forward that would overwrite one, which is handled below.
    let status = git_text(crate::git::cmd::git_in(root)?.args(["status", "--porcelain", "--untracked-files=no"]).output().map_err(|e| e.to_string())?, "Could not read this project's status")?;
    if !status.is_empty() {
        return Ok(Some("this checkout has changes of its own".into()));
    }
    let here = git_text(crate::git::cmd::git_in(root)?.args(["rev-parse", "HEAD"]).output().map_err(|e| e.to_string())?, "Could not read this project's HEAD")?;
    if here != exported.base {
        return Ok(Some("this checkout moved on while the conversation was away".into()));
    }
    // The snapshot sits on top of the machine's own commits: fast-forward to
    // it, then step back to those commits so its part stays uncommitted.
    // A refused fast-forward changes nothing, so the work simply waits on its
    // branch — the same outcome as a checkout with changes of its own.
    let merged = crate::git::cmd::git_in(root)?.args(["merge", "--ff-only", "--quiet", &exported.commit]).output().map_err(|e| e.to_string())?;
    if !merged.status.success() {
        let why = String::from_utf8_lossy(&merged.stderr);
        return Ok(Some(if why.contains("untracked") {
            "files here that aren't in git have the same names as files it brings".into()
        } else {
            "this checkout couldn't take it as is".into()
        }));
    }
    git_text(crate::git::cmd::git_in(root)?.args(["reset", "--quiet", &exported.head]).output().map_err(|e| e.to_string())?, "Could not restore uncommitted work")?;
    Ok(None)
}

/// Bring a conversation that runs on a machine back to this Mac, files and
/// history. Refused while a turn runs there.
#[tauri::command]
pub async fn agent_bring_back_conversation(app: tauri::AppHandle, run_id: String, workspace_root: String) -> Result<BroughtBack, String> {
    validate_run_id(&run_id)?;
    if cfg!(windows) {
        return Err("Bringing a conversation back to Windows isn't supported yet".into());
    }
    let _dispatch = wait_for_idle(&app, &run_id).await?;
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let runs = app_runs_dir(&app)?;
    crate::blocking::run(move || {
        bring_back_from_machine(crate::machine_connection::live(), &base, &runs, &|id| crate::machines::get(id).map(|m| m.label().to_string()), &run_id, &workspace_root)
    })
    .await
}

/// The Mac side of a bring-back, once no turn runs here, through `conn`.
fn bring_back_from_machine(
    conn: &dyn MachineConnection,
    base: &Path,
    runs: &Path,
    labels: &dyn Fn(&str) -> Option<String>,
    run_id: &str,
    workspace_root: &str,
) -> Result<BroughtBack, String> {
    let (base, runs, run_id, workspace_root) = (base.to_path_buf(), runs.to_path_buf(), run_id.to_string(), workspace_root.to_string());
    let query = |binding: &Binding, request: &Request| query_on(conn, binding, request);
    {
        let _lock = placement::lock(&base, &run_id)?;
        let binding = binding(&base, &run_id)?.ok_or("This conversation already runs on this Mac")?;
        let label = labels(&binding.machine_id).unwrap_or_else(|| binding.ssh_host.clone());
        if matches!(query(&binding, &Request::ChatStatus { run_id: run_id.clone() })?, Response::ChatStatus { status: Some(_), .. }) {
            return Err("Wait for this turn to finish, then bring the conversation back".into());
        }
        let exported = match query(&binding, &Request::RemoteExportPrepare { run_id: run_id.clone() }) {
            Ok(Response::RemoteExported { commit, head, base, worktree, worktree_real, session }) => Exported { commit, head, base, worktree, worktree_real, session },
            Ok(_) => return Err("Unexpected reply from the Run host".into()),
            Err(error) if error.contains("unknown variant") => return Err("Update the Run host in Settings → Machines to bring conversations back".into()),
            Err(error) => return Err(error),
        };
        for rev in [&exported.commit, &exported.head, &exported.base] {
            valid_commit(rev)?;
        }

        // 1. Everything comes here first; nothing local changes yet.
        let root = PathBuf::from(&workspace_root);
        let branch = format!("klide/returned/{run_id}");
        let remote = conn.git_remote(&binding.ssh_host, &binding.checkout)?;
        let mut fetch_files = crate::git::cmd::git_action(&root, &["fetch", "--no-tags", "--quiet", &remote.url, &format!("+refs/klide/returns/{run_id}:refs/heads/{branch}")])?;
        remote.apply(&mut fetch_files);
        let fetched = fetch_files.output().map_err(|e| e.to_string())?;
        git_text(fetched, &format!("Could not fetch this conversation's files from {label}"))?;
        let mut events = fetch_on(conn, &binding, &run_id, 0)?
            .into_iter()
            .map(|event| rewrite_back(event, &exported, &workspace_root))
            .collect::<Result<Vec<_>, _>>()?;
        // Retracts the move's note: the next turn runs on this Mac again.
        events.push(placement_note(&run_id, format!(
            "The operator brought this conversation back from the machine {label} to their Mac. \
             From this turn on you run on their Mac again: the working folder, files and commands are local."
        ))?);
        // Older helpers selected the first known agent in a fixed order.
        // Never adopt a mismatched session from one of those helpers.
        let session = match exported.session.as_ref().filter(|(provider, _)| {
            crate::machines::is_remote_agent(provider)
                && last_turn_provider(&run_id, &events).is_none_or(|last| last == provider)
        }) {
            Some((provider, session)) => {
                let mut text = String::new();
                let mut from_line = 0;
                loop {
                    let request = Request::RemoteSessionRead { run_id: run_id.clone(), provider: provider.clone(), session: session.clone(), from_line };
                    let Response::RemoteSessionLines { lines, next_line, more } = query(&binding, &request)? else {
                        return Err("Unexpected reply from the Run host".into());
                    };
                    for line in lines {
                        // A folder's chunks are opaque bytes; only a jsonl names paths.
                        let line = if database_session(provider) || folder_session(provider) { line } else { rewrite_line_back(line, &exported, &workspace_root)? };
                        text.push_str(&line);
                        text.push('\n');
                    }
                    if !more || next_line == from_line {
                        break;
                    }
                    from_line = next_line;
                }
                Some((provider.clone(), session.clone(), text))
            }
            None => None,
        };
        let staging = import_staging(&runs);
        std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
        let staged = transcript_path(&staging, &run_id);
        match std::fs::remove_file(&staged) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        for (seq, event) in events.iter().enumerate() {
            append_event(&staging, &run_id, seq as u64, event)?;
        }

        // 2. Install and verify the session before publishing local history.
        // Leave placement on the machine if any required CLI store is missing.
        if let Some((provider, session, text)) = session {
            let imported = if session_db::handles(&provider) {
                session_db::install(&provider, &session, &text, Path::new(&workspace_root))?
            } else if provider == "opencode" {
                opencode::import(&text, &session, Path::new(&workspace_root), &staging)?
            } else {
                let projects = cli_sessions_dir(&provider).ok_or("This Mac has no home for the agent's sessions")?;
                if folder_session(&provider) {
                    let lines: Vec<String> = text.lines().map(str::to_string).collect();
                    unpack_folder_session(&lines, &projects, &session)?;
                } else {
                    let target = session_file_target(&provider, &projects, &workspace_root, &session, &text)?;
                    if let Some(dir) = target.parent() {
                        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
                    }
                    if matches!(store(&provider), Some(Store::Copilot | Store::Omp)) {
                        save_native_log(&projects, &target, &text)?;
                    } else {
                        crate::durable::write_atomic_private(&target, text.as_bytes())?;
                    }
                }
                session
            };
            record_moved_session(&run_id, &provider, &imported)?;
        }
        if staged.exists() {
            std::fs::rename(&staged, transcript_path(&runs, &run_id)).map_err(|e| e.to_string())?;
        }
        // The machine still has to let go; remembered until it has.
        placement::bring_back(&base, &run_id, &binding)?;
        if let Ok(mut cache) = cache().lock() {
            cache.remove(&run_id);
        }

        // 3. The machine lets go (archived there, never deleted). A failure
        // only delays it: the next move to that machine sends it first.
        if query(&binding, &Request::RemoteRelease { run_id: run_id.clone() }).is_ok() {
            placement::released(&base, &run_id)?;
        }

        // 4. The files, when nothing here can be lost.
        let reason = match apply_returned(&root, &exported) {
            Ok(reason) => reason,
            Err(error) => Some(error),
        };
        Ok(BroughtBack { applied: reason.is_none(), branch, reason })
    }
}

pub(crate) fn read_on_host(
    data: &Path,
    id: &str,
    from: u64,
    limit: usize,
) -> Result<(Vec<AgentEvent>, u64, bool), String> {
    transcripts::read_event_page(&data.join("runs"), id, from, limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn moves_follow_the_last_turn_even_when_other_sessions_survive() {
        use crate::delegate::run_sessions;
        let dir = directory("move-provider");
        run_sessions::use_test_dir(Some(dir.clone()));
        let start = |name: &str| AgentEvent::RunStarted {
            run_id: "thread".into(), cwd: None, provider: name.into(),
            mode: AgentMode::Goal, model: "default".into(), ts: 1,
        };
        let selected = |events: &[AgentEvent]| session_for_move("thread", events);
        run_sessions::record("thread", "claude-code", "old");
        assert_eq!(selected(&[]), Some(("claude-code".into(), "old".into())));
        assert_eq!(selected(&[start("claude-code"), start("codex")]), None);
        run_sessions::record("thread", "codex", "current");
        assert_eq!(selected(&[]), None);
        assert_eq!(selected(&[start("claude-code"), start("codex")]), Some(("codex".into(), "current".into())));
        assert_eq!(selected(&[start("codex"), start("claude-code")]), Some(("claude-code".into(), "old".into())));
        let mut nested = start("claude-code");
        if let AgentEvent::RunStarted { run_id, .. } = &mut nested {
            *run_id = "child".into();
        }
        assert_eq!(selected(&[start("codex"), nested]), Some(("codex".into(), "current".into())));
        run_sessions::record("thread", "opencode", "other");
        assert_eq!(selected(&[start("codex"), start("opencode")]), Some(("opencode".into(), "other".into())));
        assert_eq!(selected(&[start("codex"), start("openai")]), None);
        run_sessions::use_test_dir(None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_folder_session_travels_byte_for_byte() {
        let base = std::env::temp_dir().join(format!("klide-folder-session-{}", crate::agent::transcripts::run_id()));
        let (mac, machine) = (base.join("mac"), base.join("machine"));
        let session = "b79b0492-697a-cdcb-4d26-9f4d2d987b82";
        let source = mac.join(session);
        std::fs::create_dir_all(source.join("chunks")).unwrap();
        std::fs::create_dir_all(source.join("generations/0050")).unwrap();
        std::fs::write(source.join("meta.json"), "{\"environment\":{\"working_directory\":\"/Users/me/app\"}}").unwrap();
        std::fs::write(source.join("CURRENT"), "{\"manifest_sha256\":\"cb01\"}").unwrap();
        // Incompressible, so the zip needs several chunks.
        let mut x = 0x9e3779b97f4a7c15u64;
        let big: Vec<u8> = (0..3_000_000).map(|_| { x ^= x << 13; x ^= x >> 7; x ^= x << 17; x as u8 }).collect();
        std::fs::write(source.join("chunks/eda9.json"), &big).unwrap();
        std::fs::write(source.join("generations/0050/manifest.json"), "{}").unwrap();

        let lines = session_lines("vibe", &find_session("vibe", &mac, session).unwrap()).unwrap();
        assert!(lines.len() > 1 && lines.iter().all(|l| l.len() <= FOLDER_CHUNK), "cut into chunks");
        let pages = session_pages(lines).unwrap();
        let carried: Vec<String> = pages.into_iter().flatten().collect();
        unpack_folder_session(&carried, &machine, session).unwrap();

        let landed = machine.join(session);
        // Paths untouched: Vibe checksums its files.
        assert_eq!(std::fs::read_to_string(landed.join("meta.json")).unwrap(), std::fs::read_to_string(source.join("meta.json")).unwrap());
        assert_eq!(std::fs::read(landed.join("chunks/eda9.json")).unwrap(), big);
        assert!(landed.join("generations/0050/manifest.json").is_file());
        assert!(!machine.join(format!(".klide-import-{session}")).exists(), "staging is gone");
        // A second arrival replaces the first whole.
        std::fs::write(source.join("CURRENT"), "newer").unwrap();
        unpack_folder_session(&session_lines("vibe", &source).unwrap(), &machine, session).unwrap();
        assert_eq!(std::fs::read_to_string(landed.join("CURRENT")).unwrap(), "newer");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_folder_session_never_writes_outside_its_folder() {
        use base64::Engine;
        use std::io::Write;
        let base = std::env::temp_dir().join(format!("klide-folder-escape-{}", crate::agent::transcripts::run_id()));
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        zip.start_file("../escaped.txt", zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(b"x").unwrap();
        let text = base64::engine::general_purpose::STANDARD.encode(zip.finish().unwrap().into_inner());
        let error = unpack_folder_session(&[text], &base.join("sessions"), "abc-123").unwrap_err();
        assert!(error.contains("outside"), "{error}");
        assert!(!base.join("escaped.txt").exists() && !base.join("sessions/escaped.txt").exists());
        assert!(unpack_folder_session(&[], &base.join("sessions"), "../evil").is_err(), "the id is a plain name");
        let _ = std::fs::remove_dir_all(&base);
    }

    pub(super) fn directory(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "klide-remote-{label}-{}-{}",
            std::process::id(),
            run_id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn delta(text: &str) -> AgentEvent {
        AgentEvent::AssistantDelta {
            run_id: "convo".into(),
            message_id: "message".into(),
            text: text.into(),
            thinking: None,
            ts: 0,
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_new_conversation_starts_from_the_fetched_upstream_but_keeps_local_work() {
        let dir = directory("fresh-base");
        let origin = dir.join("origin");
        std::fs::create_dir_all(&origin).unwrap();
        git(&origin, &["init", "-q", "-b", "main"]);
        git(&origin, &["commit", "-q", "--allow-empty", "-m", "first"]);
        git(&dir, &["clone", "-q", origin.to_str().unwrap(), "checkout"]);
        let checkout = dir.join("checkout");
        let newer = { git(&origin, &["commit", "-q", "--allow-empty", "-m", "pushed later"]); git(&origin, &["rev-parse", "HEAD"]) };
        assert_eq!(fresh_base(&checkout), newer, "the stale checkout starts from origin's newest commit");
        assert_ne!(git(&checkout, &["rev-parse", "HEAD"]), newer, "the checkout itself is left alone");

        git(&checkout, &["commit", "-q", "--allow-empty", "-m", "local only"]);
        assert_eq!(fresh_base(&checkout), "HEAD", "commits the upstream lacks are kept");
        git(&checkout, &["checkout", "-q", "--detach"]);
        assert_eq!(fresh_base(&checkout), "HEAD");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    fn git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .arg("-C").arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    // Moves leave from a Unix app only (`agent_move_conversation`).
    #[cfg(unix)]
    #[test]
    fn a_moved_conversation_arrives_with_its_files_and_its_whole_history() {
        let dir = directory("move");
        let mac = dir.join("mac");
        std::fs::create_dir_all(&mac).unwrap();
        git(&mac, &["init", "-q"]);
        // Windows runners convert line endings on checkout; the assertions are byte-exact.
        git(&mac, &["config", "core.autocrlf", "false"]);
        std::fs::write(mac.join("a.txt"), "one\n").unwrap();
        std::fs::write(mac.join(".gitignore"), ".env\n").unwrap();
        git(&mac, &["add", "-A"]);
        git(&mac, &["commit", "-q", "-m", "first"]);
        // Uncommitted work of every kind, and a secret that must stay home.
        std::fs::write(mac.join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(mac.join("new.txt"), "fresh\n").unwrap();
        std::fs::write(mac.join("staged.txt"), "staged\n").unwrap();
        std::fs::write(mac.join(".env"), "KEY=secret\n").unwrap();
        git(&mac, &["add", "staged.txt"]);
        let status_before = git(&mac, &["status", "--porcelain"]);

        let (start, head) = snapshot_commit(&mac, &dir.join("move.index")).unwrap();
        assert_eq!(head, git(&mac, &["rev-parse", "HEAD"]));
        assert_eq!(git(&mac, &["status", "--porcelain"]), status_before, "the person's index and files are untouched");
        assert!(!git(&mac, &["ls-tree", "-r", "--name-only", &start]).contains(".env"));

        let checkout = dir.join("checkout");
        git(&dir, &["clone", "-q", mac.to_str().unwrap(), checkout.to_str().unwrap()]);
        git(&checkout, &["config", "core.autocrlf", "false"]);
        git(&mac, &["push", "-q", checkout.to_str().unwrap(), &format!("+{start}:refs/klide/moves/convo")]);

        let data = dir.join("host");
        let host = daemon::RunHost::new(data.clone(), Arc::new(|_, _, _| {}));
        let local_root = mac.to_string_lossy().into_owned();
        let page = |from_seq, events, last| ImportPage { opencode_session: None, checkout: checkout.to_str().unwrap(), start: &start, base: &head, local_root: &local_root, from_seq, events, last };
        import_on_host(&host, &data, "convo", page(0, vec![delta(&format!("edited {local_root}/a.txt"))], false)).unwrap();
        assert!(import_on_host(&host, &data, "convo", page(5, vec![delta("lost")], true)).unwrap_err().contains("lost its place"));
        import_on_host(&host, &data, "convo", page(1, vec![delta("done")], true)).unwrap();

        let root = data.join("worktrees").join("convo");
        let status = git(&root, &["status", "--porcelain"]);
        assert!(status.lines().any(|l| l.trim_start() == "M a.txt") && status.contains("?? new.txt") && status.contains("?? staged.txt"), "{status}");
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "one\ntwo\n");
        assert!(!root.join(".env").exists());
        assert_eq!(git(&root, &["rev-parse", "HEAD"]), head);
        assert_eq!(std::fs::read_to_string(data.join("runs").join("convo.base")).unwrap().trim(), head);

        let events = read_events(&data.join("runs"), "convo").unwrap();
        assert_eq!(events.len(), 2);
        let AgentEvent::AssistantDelta { text, .. } = &events[0] else { panic!() };
        assert_eq!(text, &format!("edited {}/a.txt", root.to_string_lossy()));
        assert!(git(&checkout, &["for-each-ref", "refs/klide/moves"]).is_empty(), "the move ref is dropped once the worktree holds it");

        // The reply to the last page was lost: the Mac starts over and the
        // untouched copy is replaced, not refused.
        git(&mac, &["push", "-q", checkout.to_str().unwrap(), &format!("+{start}:refs/klide/moves/convo")]);
        import_on_host(&host, &data, "convo", page(0, vec![delta("again")], true)).unwrap();
        assert_eq!(read_events(&data.join("runs"), "convo").unwrap().len(), 1);
        // Once a turn has run there, the machine's copy is the conversation.
        append_event(&data.join("runs"), "convo", 1, &delta("a turn on the machine")).unwrap();
        assert!(import_on_host(&host, &data, "convo", page(0, vec![], true)).unwrap_err().contains("already on this machine"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_move_rewrites_only_a_real_project_root_and_pages_long_histories() {
        let event = delta("/ and /Users/me/p/x");
        let AgentEvent::AssistantDelta { text, .. } = rewrite_root(event.clone(), "/", "/home/k").unwrap() else { panic!() };
        assert_eq!(text, "/ and /Users/me/p/x");
        let AgentEvent::AssistantDelta { text, .. } = rewrite_root(event, "/Users/me/p/", "/home/k/w").unwrap() else { panic!() };
        assert_eq!(text, "/ and /home/k/w/x");
        let siblings = delta("/Users/me/p2/a, /Users/me/p.old, /Users/me/pnotes.txt; in /Users/me/p. Also \"/Users/me/p\" and /Users/me/p/b");
        let AgentEvent::AssistantDelta { text, .. } = rewrite_root(siblings, "/Users/me/p", "/home/k/w").unwrap() else { panic!() };
        assert_eq!(text, "/Users/me/p2/a, /Users/me/p.old, /Users/me/pnotes.txt; in /home/k/w. Also \"/home/k/w\" and /home/k/w/b");
        let big = "x".repeat(1_000_000);
        let pages = import_pages((0..10).map(|_| delta(&big)).collect()).unwrap();
        assert!(pages.len() > 1 && pages.iter().map(Vec::len).sum::<usize>() == 10);
        assert_eq!(import_pages(Vec::new()).unwrap().len(), 1, "an empty history still sends one page");
        assert!(import_pages(vec![delta(&"x".repeat(5_000_000))]).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_conversation_comes_back_with_the_machines_work() {
        let dir = directory("return");
        let mac = dir.join("mac");
        std::fs::create_dir_all(&mac).unwrap();
        git(&mac, &["init", "-q"]);
        git(&mac, &["config", "core.autocrlf", "false"]);
        std::fs::write(mac.join("a.txt"), "one\n").unwrap();
        std::fs::write(mac.join("gone.txt"), "bye\n").unwrap();
        git(&mac, &["add", "-A"]);
        git(&mac, &["commit", "-q", "-m", "first"]);
        let (start, base) = snapshot_commit(&mac, &dir.join("move.index")).unwrap();
        let checkout = dir.join("checkout");
        git(&dir, &["clone", "-q", mac.to_str().unwrap(), checkout.to_str().unwrap()]);
        git(&checkout, &["config", "core.autocrlf", "false"]);
        git(&mac, &["push", "-q", checkout.to_str().unwrap(), &format!("+{start}:refs/klide/moves/convo")]);
        let data = dir.join("host");
        let host = daemon::RunHost::new(data.clone(), Arc::new(|_, _, _| {}));
        let local_root = mac.to_string_lossy().into_owned();
        let page = ImportPage { opencode_session: None, checkout: checkout.to_str().unwrap(), start: &start, base: &base, local_root: &local_root, from_seq: 0, events: vec![delta("hello")], last: true };
        import_on_host(&host, &data, "convo", page).unwrap();

        // The machine commits one change and leaves others uncommitted.
        let root = data.join("worktrees").join("convo");
        std::fs::write(root.join("b.txt"), "committed\n").unwrap();
        git(&root, &["add", "b.txt"]);
        git(&root, &["commit", "-q", "-m", "machine work"]);
        std::fs::write(root.join("a.txt"), "one\nmachine\n").unwrap();
        std::fs::write(root.join("c.txt"), "new\n").unwrap();
        std::fs::remove_file(root.join("gone.txt")).unwrap();
        let machine_head = git(&root, &["rev-parse", "HEAD"]);

        let exported = export_on_host(&host, &data, "convo").unwrap();
        assert_eq!((exported.head.as_str(), exported.base.as_str()), (machine_head.as_str(), base.as_str()));
        let event = rewrite_back(delta(&format!("edited {}/a.txt", exported.worktree)), &exported, &local_root).unwrap();
        let AgentEvent::AssistantDelta { text, .. } = event else { panic!() };
        assert_eq!(text, format!("edited {local_root}/a.txt"));

        // A Mac with changes of its own keeps them; the work waits on a branch.
        git(&mac, &["fetch", "-q", checkout.to_str().unwrap(), "+refs/klide/returns/convo:refs/heads/klide/returned/convo"]);
        std::fs::write(mac.join("a.txt"), "one\nmine\n").unwrap();
        assert!(apply_returned(&mac, &exported).unwrap().unwrap().contains("changes of its own"));
        assert_eq!(git(&mac, &["rev-parse", "HEAD"]), base);
        git(&mac, &["checkout", "-q", "--", "a.txt"]);

        // An untracked file the machine's work would overwrite: refused before
        // anything moves, and the file is untouched.
        std::fs::write(mac.join("b.txt"), "mine\n").unwrap();
        assert!(apply_returned(&mac, &exported).unwrap().unwrap().contains("same names"));
        assert_eq!(git(&mac, &["rev-parse", "HEAD"]), base);
        assert_eq!(std::fs::read_to_string(mac.join("b.txt")).unwrap(), "mine\n");
        std::fs::remove_file(mac.join("b.txt")).unwrap();

        // Untracked files of its own — Klide's `.klide/` above all — are not
        // changes; they stay as they are.
        std::fs::create_dir_all(mac.join(".klide")).unwrap();
        std::fs::write(mac.join(".klide/state.json"), "{}").unwrap();

        // A clean Mac at the same commit takes it: commits as commits,
        // uncommitted work as uncommitted, deletions included.
        assert_eq!(apply_returned(&mac, &exported).unwrap(), None);
        assert_eq!(git(&mac, &["rev-parse", "HEAD"]), machine_head);
        let status = git(&mac, &["status", "--porcelain"]);
        let lines: Vec<&str> = status.lines().map(str::trim).collect();
        assert!(lines.contains(&"M a.txt") && lines.contains(&"?? c.txt") && lines.contains(&"D gone.txt"), "{status}");
        assert_eq!(std::fs::read_to_string(mac.join("a.txt")).unwrap(), "one\nmachine\n");
        assert_eq!(std::fs::read_to_string(mac.join(".klide/state.json")).unwrap(), "{}");

        // The machine archives its copy and keeps the files' ref.
        release_on_host(&host, &data, "convo").unwrap();
        assert!(!transcript_path(&data.join("runs"), "convo").exists());
        assert!(!root.exists());
        assert!(std::fs::read_dir(data.join("runs").join(".returned")).unwrap().count() == 1);
        assert!(!git(&checkout, &["for-each-ref", "refs/klide/returns"]).is_empty());
        // A release retried after a lost reply finds nothing left to archive,
        // which is how the Mac's pending release settles.
        assert!(release_on_host(&host, &data, "convo").unwrap_err().contains("isn't on this machine"));
        assert!(git(&checkout, &["worktree", "list", "--porcelain"]).lines().filter(|l| l.starts_with("worktree ")).count() == 1, "the machine's worktree list is pruned");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_moved_codex_thread_lands_in_its_day_folder_with_paths_rewritten() {
        let dir = directory("codex-session");
        let data = dir.join("host");
        let sessions = dir.join("codex-sessions");
        crate::delegate::run_sessions::use_test_dir(Some(dir.join("run-sessions")));
        let host = daemon::RunHost::new(data.clone(), Arc::new(|_, _, _| {}));
        let mac = "/Users/me/proj";
        let id = "01a24d4e-2eee-7972-b9fa-c52ffad91e81";
        let lines = vec![
            format!(r#"{{"timestamp":"2026-12-06T21:41:39.288Z","type":"session_meta","payload":{{"id":"{id}","cwd":"{mac}"}}}}"#),
            format!(r#"{{"timestamp":"2026-12-06T21:42:00.000Z","type":"response_item","payload":{{"text":"edited {mac}/a.txt"}}}}"#),
        ];
        let page = SessionPage { provider: "codex", session: id, local_root: mac, from_line: 0, lines, last: true };
        import_session_into(&host, &data, &sessions, "convo", page).unwrap();

        let file = sessions.join(format!("2026/12/06/rollout-2026-12-06T21-41-39-{id}.jsonl"));
        let text = std::fs::read_to_string(&file).unwrap();
        let root = std::fs::canonicalize(data.join("worktrees")).unwrap().join("convo");
        let root = root.to_string_lossy();
        assert!(text.contains(&format!(r#""cwd":"{root}""#)) && text.contains(&format!("edited {root}/a.txt")), "{text}");
        assert_eq!(find_session("codex", &sessions, id), Some(file.clone()));
        assert_eq!(crate::delegate::run_sessions::get("convo", "codex").as_deref(), Some(id));

        // A round trip lands over this side's own copy, wherever it sits, so
        // no stale twin of the thread is left for Codex to find.
        let own = sessions.join(format!("2026/12/07/rollout-2026-12-07T09-00-00-{id}.jsonl"));
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir_all(own.parent().unwrap()).unwrap();
        std::fs::write(&own, "old\n").unwrap();
        assert_eq!(session_file_target("codex", &sessions, "/x", id, "").unwrap(), own);
        // Without a start time there is nowhere honest to file it.
        assert!(session_file_target("codex", &dir.join("empty"), "/x", id, "not json").is_err());
        assert!(find_session("codex", &sessions, "../x").is_none());
        crate::delegate::run_sessions::use_test_dir(None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn only_a_complete_matching_opencode_export_is_ready_for_the_worktree() {
        use base64::Engine;
        let data = directory("opencode-staging");
        let host = daemon::RunHost::new(data.clone(), Arc::new(|_, _, _| {}));
        let send = |from_line, text: &str, last| import_session_into(&host, &data, &data, "oc", SessionPage {
            provider: "opencode", session: "ses_a", local_root: "/project",
            from_line, lines: vec![text.into()], last,
        });
        let ready = import_staging(&data.join("runs")).join("oc.opencode.ready");
        let export = |id| base64::engine::general_purpose::STANDARD.encode(
            serde_json::json!({"info":{"id":id},"messages":[]}).to_string());
        let payload = export("ses_a");
        send(0, &payload[..8], false).unwrap();
        assert!(!ready.exists());
        send(1, &payload[8..], true).unwrap();
        assert!(ready.is_file());
        assert!(send(0, &export("ses_wrong"), true).is_err());
        assert!(!ready.exists());
        let _ = std::fs::remove_dir_all(data);
    }

    // Moves leave from and land on Unix machines only.
    #[cfg(unix)]
    #[test]
    fn a_moved_claude_code_conversation_resumes_its_own_session_there() {
        let dir = directory("session");
        let data = dir.join("host");
        let projects = dir.join("claude-projects");
        crate::delegate::run_sessions::use_test_dir(Some(dir.join("run-sessions")));
        let host = daemon::RunHost::new(data.clone(), Arc::new(|_, _, _| {}));
        let mac = "/Users/me/proj";
        let lines = vec![
            format!(r#"{{"cwd":"{mac}","message":"edited {mac}/a.txt"}}"#),
            format!(r#"{{"cwd":"{mac}2","message":"a sibling stays"}}"#),
        ];
        let page = |from_line, lines: Vec<String>, last| SessionPage { provider: "claude-code", session: "sess-1", local_root: mac, from_line, lines, last };
        import_session_into(&host, &data, &projects, "convo", page(0, lines[..1].to_vec(), false)).unwrap();
        assert!(import_session_into(&host, &data, &projects, "convo", page(5, lines[1..].to_vec(), true)).unwrap_err().contains("lost its place"));
        import_session_into(&host, &data, &projects, "convo", page(1, lines[1..].to_vec(), true)).unwrap();

        let root = std::fs::canonicalize(data.join("worktrees")).unwrap().join("convo");
        let file = session_file_target("claude-code", &projects, &root.to_string_lossy(), "sess-1", "").unwrap();
        assert!(file.parent().unwrap().file_name().unwrap().to_string_lossy().starts_with('-'));
        let text = std::fs::read_to_string(&file).unwrap();
        let root = root.to_string_lossy();
        assert_eq!(text, format!("{{\"cwd\":\"{root}\",\"message\":\"edited {root}/a.txt\"}}\n{{\"cwd\":\"{mac}2\",\"message\":\"a sibling stays\"}}\n"));
        // The first turn there continues it.
        assert_eq!(crate::delegate::run_sessions::get("convo", "claude-code").as_deref(), Some("sess-1"));
        // Never another agent's session, never an id a CLI would read as a flag.
        let bad = |provider, session| SessionPage { provider, session, local_root: mac, from_line: 0, lines: vec![], last: true };
        assert!(import_session_into(&host, &data, &projects, "convo", bad("unsupported", "sess-1")).is_err());
        assert!(import_session_into(&host, &data, &projects, "convo", bad("claude-code", "--x")).is_err());
        assert_eq!(claude_project_dir_name("/Users/a.b/c_d"), "-Users-a-b-c-d");
        crate::delegate::run_sessions::use_test_dir(None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn incremental_replay_keeps_events_received_while_the_request_was_in_flight() {
        let mut stored = vec![delta("old"), delta("live")];
        merge_tail(&mut stored, 1, vec![delta("live"), delta("missed")]).unwrap();
        assert_eq!(stored.len(), 3);
        assert!(matches!(&stored[2], AgentEvent::AssistantDelta { text, .. } if text == "missed"));
        merge_tail(&mut stored, 1, vec![delta("live")]).unwrap();
        assert_eq!(
            stored.len(),
            3,
            "an older reply cannot truncate the live tail"
        );
    }

    #[test]
    fn a_local_conversation_cannot_be_implicitly_placed_on_a_second_host() {
        let runs = directory("local-owner");
        assert!(ensure_no_local_history(&runs, "convo").is_ok());
        std::fs::write(transcript_path(&runs, "convo"), "existing transcript").unwrap();
        assert!(ensure_no_local_history(&runs, "convo").is_err());
        std::fs::remove_dir_all(runs).unwrap();
    }

    #[test]
    fn replay_pages_are_bounded_and_do_not_accept_paths() {
        let data = directory("replay");
        std::fs::create_dir_all(data.join("runs")).unwrap();
        for seq in 0..260 {
            append_event(
                &data.join("runs"),
                "convo",
                seq,
                &AgentEvent::AssistantDelta {
                    run_id: "convo".into(),
                    message_id: "message".into(),
                    text: seq.to_string(),
                    thinking: None,
                    ts: seq as i64,
                },
            )
            .unwrap();
        }
        let (page, next, more) = read_on_host(&data, "convo", 0, usize::MAX).unwrap();
        assert_eq!((page.len(), next, more), (256, 256, true));
        let (page, next, more) = read_on_host(&data, "convo", next, 256).unwrap();
        assert_eq!((page.len(), next, more), (4, 260, false));
        assert!(read_on_host(&data, "convo", 261, 256).is_err());
        assert!(read_on_host(&data, "../private", 0, 256).is_err());
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn byte_bounded_replay_pages_do_not_truncate_the_durable_history() {
        let data = directory("large-replay");
        let runs = data.join("runs");
        std::fs::create_dir_all(&runs).unwrap();
        let text = "x".repeat(crate::pty_wire::MAX_WIRE_LINE / 3);
        for seq in 0..3 {
            append_event(&runs, "convo", seq, &delta(&text)).unwrap();
        }
        let mut calls = 0;
        let events = fetch_pages(0, |from| {
            calls += 1;
            let (events, next_seq, more) = read_on_host(&data, "convo", from, 256)?;
            assert!(events.len() <= 1, "A page must stop at the byte budget");
            let reply = Response::RemoteEvents {
                events,
                next_seq,
                more,
            };
            assert!(serde_json::to_vec(&reply).unwrap().len() < crate::pty_wire::MAX_WIRE_LINE);
            Ok(reply)
        })
        .unwrap();
        assert_eq!(
            (events.len(), calls),
            (3, 3),
            "Short pages are not the end of history"
        );
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn replay_returns_at_the_snapshot_tail_while_a_task_keeps_streaming() {
        let mut calls = 0;
        let events = fetch_pages(0, |from| {
            calls += 1;
            assert_eq!(calls, 1, "Do not chase new output forever");
            Ok(Response::RemoteEvents {
                events: vec![delta("live")],
                next_seq: from + 1,
                more: false,
            })
        })
        .unwrap();
        assert_eq!(events.len(), 1);
    }

    #[test]
    fn remote_admission_accepts_openrouter_without_changing_the_agent() {
        let mut request: StartRunRequest = serde_json::from_value(serde_json::json!({
            "runId": "convo", "workspaceRoot": "/project", "mode": "goal", "provider": "claude-code", "model": "default", "initialText": "work", "context": null, "systemPrompt": null
        })).unwrap();
        request.model = crate::machine_inference::RemoteInference::default().selected_model().unwrap();
        assert!(validate_request(&request).is_ok());
        request.model = r#"harness-source:{"provider":"openai","model":"gpt-4.1"}"#.into();
        assert!(validate_request(&request).is_ok());
        request.model = r#"harness-source:{"provider":"ollama","model":"qwen3"}"#.into();
        assert!(validate_request(&request).is_err());
    }

    #[test]
    fn kit_runs_remotely_on_a_hosted_api_but_not_on_a_local_server() {
        let mut request: StartRunRequest = serde_json::from_value(serde_json::json!({
            "runId": "convo", "workspaceRoot": "/project", "mode": "goal", "provider": "deepseek", "model": "deepseek-chat", "initialText": "work", "context": null, "systemPrompt": null
        })).unwrap();
        assert!(validate_request(&request).is_ok());
        assert_eq!(remote_api(&request).unwrap().as_deref(), Some("deepseek"));
        request.provider = "ollama".into();
        assert!(validate_request(&request).is_err());
        request.provider = "amp".into();
        assert!(validate_request(&request).is_err());
    }

    #[test]
    fn remote_admission_refuses_other_providers_and_nested_runs() {
        let mut request: StartRunRequest = serde_json::from_value(serde_json::json!({
            "runId": "convo", "workspaceRoot": "/project", "mode": "goal", "provider": "claude-code", "model": "default", "initialText": "work", "context": null, "systemPrompt": null
        })).unwrap();
        assert!(validate_request(&request).is_ok());
        request.parent_id = Some("parent".into());
        assert!(validate_request(&request).is_err());
        request.parent_id = None;
        request.provider = "amp".into();
        assert!(validate_request(&request).is_err());
    }

    #[test]
    fn codex_and_opencode_run_remotely_on_their_login_or_a_routed_key() {
        for provider in ["codex", "opencode"] {
            let mut request: StartRunRequest = serde_json::from_value(serde_json::json!({
                "runId": "convo", "workspaceRoot": "/project", "mode": "goal", "provider": provider, "model": "default", "initialText": "work", "context": null, "systemPrompt": null
            })).unwrap();
            assert!(validate_request(&request).is_ok(), "{provider} on its own login");
            assert_eq!(remote_api(&request).unwrap(), None);
            request.model = r#"harness-source:{"provider":"deepseek","model":"deepseek-chat"}"#.into();
            assert_eq!(remote_api(&request).unwrap().as_deref(), Some("deepseek"), "{provider} routed to a synced key");
        }
    }

    #[test]
    fn vibe_runs_remotely_on_the_machine_login() {
        let mut request: StartRunRequest = serde_json::from_value(serde_json::json!({
            "runId": "vibe-convo", "workspaceRoot": "/project", "mode": "goal", "provider": "vibe", "model": "default", "initialText": "work", "context": null, "systemPrompt": null
        })).unwrap();
        assert!(validate_request(&request).is_ok());
        assert_eq!(remote_api(&request).unwrap(), None);
        request.parent_id = Some("parent".into());
        assert!(validate_request(&request).is_err());
    }

    // ── The Mac side of a move and a bring-back, against a fake machine ────
    //
    // `Fake` stands in for SSH: wire requests go through JSON to an
    // in-process Run host (as `pty_daemon` would hand them), git goes to a
    // local checkout. `answer` may take over any request first.

    #[cfg(unix)]
    type Answer = fn(&Request) -> Option<Result<Response, String>>;

    #[cfg(unix)]
    fn on_machine(host: &Arc<daemon::RunHost>, data: &Path, checkout: &Path, answer: Answer) -> crate::machine_connection::Fake {
        let (host, data) = (host.clone(), data.to_path_buf());
        let mut fake = crate::machine_connection::Fake::new(move |request| {
            if let Some(reply) = answer(request) {
                return reply;
            }
            // Cross the wire as JSON, the way the real request does.
            let request: Request = serde_json::from_value(serde_json::to_value(request).unwrap()).unwrap();
            let reply = |result: Result<(), String>| Ok(result.map_or_else(|message| Response::Err { message }, |()| Response::Ok));
            match request {
                Request::Ping => Ok(Response::Pong { version: env!("CARGO_PKG_VERSION").into(), pid: 1, protocol: crate::pty_wire::PROTOCOL_VERSION, build: String::new() }),
                Request::ChatStatus { run_id } => { let (status, from_seq) = host.status(&run_id); Ok(Response::ChatStatus { status, from_seq }) }
                Request::RemoteImport { opencode_session, run_id, checkout, start, base, local_root, from_seq, events, last } => {
                    reply(import_on_host(&host, &data, &run_id, ImportPage { opencode_session, checkout: &checkout, start: &start, base: &base, local_root: &local_root, from_seq, events, last }))
                }
                Request::RemoteExportPrepare { run_id } => Ok(match export_on_host(&host, &data, &run_id) {
                    Ok(e) => Response::RemoteExported { commit: e.commit, head: e.head, base: e.base, worktree: e.worktree, worktree_real: e.worktree_real, session: e.session },
                    Err(message) => Response::Err { message },
                }),
                Request::RemoteRead { run_id, from_seq, limit } => Ok(match read_on_host(&data, &run_id, from_seq, limit) {
                    Ok((events, next_seq, more)) => Response::RemoteEvents { events, next_seq, more },
                    Err(message) => Response::Err { message },
                }),
                Request::RemoteRelease { run_id } => reply(release_on_host(&host, &data, &run_id)),
                other => Err(format!("the fake machine does not answer {other:?}")),
            }
        });
        fake.git_url = Some(checkout.to_string_lossy().into_owned());
        fake
    }

    #[cfg(unix)]
    struct Swap {
        dir: PathBuf,
        mac: PathBuf,
        checkout: PathBuf,
        data: PathBuf,
        base: PathBuf,
        runs: PathBuf,
        host: Arc<daemon::RunHost>,
        id: String,
    }

    #[cfg(unix)]
    impl Swap {
        /// A Mac checkout with one commit, the machine's clone of it, and
        /// empty app data on both sides.
        fn new(label: &str) -> Self {
            let dir = directory(label);
            let mac = dir.join("mac");
            std::fs::create_dir_all(&mac).unwrap();
            git(&mac, &["init", "-q"]);
            git(&mac, &["config", "core.autocrlf", "false"]);
            std::fs::write(mac.join("a.txt"), "one\n").unwrap();
            git(&mac, &["add", "-A"]);
            git(&mac, &["commit", "-q", "-m", "first"]);
            let checkout = dir.join("checkout");
            git(&dir, &["clone", "-q", mac.to_str().unwrap(), checkout.to_str().unwrap()]);
            git(&checkout, &["config", "core.autocrlf", "false"]);
            let data = dir.join("host");
            let host = daemon::RunHost::new(data.clone(), Arc::new(|_, _, _| {}));
            let (base, runs) = (dir.join("app"), dir.join("app").join("runs"));
            std::fs::create_dir_all(&runs).unwrap();
            Swap { mac, checkout, data, base, runs, host, id: run_id(), dir }
        }

        fn root(&self) -> String {
            self.mac.to_string_lossy().into_owned()
        }

        fn machine(&self) -> crate::machines::Machine {
            serde_json::from_value(serde_json::json!({ "id": "box", "sshHost": "klide-box", "checkouts": { self.root(): self.checkout.to_string_lossy() } })).unwrap()
        }

        fn move_with(&self, conn: &dyn MachineConnection, events: Vec<AgentEvent>) -> Result<(), String> {
            self.move_reviewed(conn, events, None)
        }

        fn move_reviewed(&self, conn: &dyn MachineConnection, events: Vec<AgentEvent>, reviewed: Option<requested::ReviewedMove>) -> Result<(), String> {
            let machine = self.machine();
            move_to_machine(conn, &self.base, "box", &move |id| (id == "box").then(|| machine.clone()), &self.id, &self.root(), events, reviewed)
        }

        fn bring_back_with(&self, conn: &dyn MachineConnection) -> Result<BroughtBack, String> {
            bring_back_from_machine(conn, &self.base, &self.runs, &|_| Some("Box".into()), &self.id, &self.root())
        }
    }

    #[cfg(unix)]
    impl Drop for Swap {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_move_sends_the_files_then_the_history_and_only_then_places_the_conversation() {
        let swap = Swap::new("move-fake");
        std::fs::write(swap.mac.join("a.txt"), "one\nuncommitted\n").unwrap();
        let fake = on_machine(&swap.host, &swap.data, &swap.checkout, |_| None);
        swap.move_with(&fake, vec![delta("hello"), delta("there")]).unwrap();

        let placed = binding(&swap.base, &swap.id).unwrap().expect("placed on the machine");
        assert_eq!((placed.machine_id.as_str(), placed.ssh_host.as_str()), ("box", "klide-box"));
        assert_eq!(placed.checkout, swap.checkout.to_string_lossy());
        let worktree = swap.data.join("worktrees").join(&swap.id);
        assert_eq!(std::fs::read_to_string(worktree.join("a.txt")).unwrap(), "one\nuncommitted\n", "uncommitted work travels");
        let arrived = read_events(&swap.data.join("runs"), &swap.id).unwrap();
        assert_eq!(arrived.len(), 3);
        let AgentEvent::ContextInjected { role, content, before_user: false, .. } = &arrived[2] else { panic!("{:?}", arrived[2]) };
        assert_eq!(role, "user");
        assert!(content.starts_with(super::super::delivery::DELIVERED_MARKER) && content.contains("you run on box"), "{content}");

        let calls = fake.calls();
        let at = |prefix: &str| calls.iter().position(|c| c.starts_with(prefix)).unwrap_or_else(|| panic!("{prefix} in {calls:?}"));
        assert!(at("target klide-box") < at("request klide-box ping"));
        assert!(at("request klide-box chat_status") < at("git_remote klide-box"));
        assert!(at("git_remote klide-box") < at("request klide-box remote_import"));
    }

    #[cfg(unix)]
    #[test]
    fn an_approved_move_of_a_kit_conversation_sends_its_transcript() {
        let swap = Swap::new("move-kit");
        let fake = on_machine(&swap.host, &swap.data, &swap.checkout, |_| None);
        let review = |provider: &str| serde_json::from_value::<requested::ReviewedMove>(serde_json::json!({
            "host": "klide-box", "checkout": swap.checkout.to_string_lossy(), "provider": provider, "session": null,
        })).ok();
        let ran = |provider: &str, cwd: &str| AgentEvent::RunStarted {
            run_id: swap.id.clone(), cwd: Some(cwd.into()), provider: provider.into(), mode: AgentMode::Goal, model: "m".into(), ts: 1,
        };
        for events in [vec![], vec![ran("mistral", "/elsewhere")], vec![ran("claude-code", &swap.root())]] {
            assert!(swap.move_reviewed(&fake, events, review("mistral")).unwrap_err().contains("Conversation changed"));
        }
        assert!(swap.move_reviewed(&fake, vec![ran("claude-code", &swap.root())], review("claude-code")).unwrap_err().contains("no transferable"));
        assert!(binding(&swap.base, &swap.id).unwrap().is_none());

        swap.move_reviewed(&fake, vec![ran("mistral", &swap.root()), delta("hello")], review("mistral")).unwrap();
        assert!(binding(&swap.base, &swap.id).unwrap().is_some(), "placed on the machine");
        assert_eq!(read_events(&swap.data.join("runs"), &swap.id).unwrap().len(), 3);
        assert!(!fake.calls().iter().any(|c| c.contains("remote_import_session")), "Kit has no CLI session to send");
    }

    #[cfg(unix)]
    #[test]
    fn a_move_to_an_outdated_host_or_one_that_refuses_the_history_leaves_the_conversation_here() {
        let swap = Swap::new("move-refused");
        let outdated = on_machine(&swap.host, &swap.data, &swap.checkout, |request| {
            matches!(request, Request::Ping).then(|| Ok(Response::Pong { version: "0.0.1".into(), pid: 1, protocol: 0, build: String::new() }))
        });
        assert!(swap.move_with(&outdated, vec![delta("hello")]).unwrap_err().contains("Install the matching Run host"));
        assert!(!outdated.calls().iter().any(|c| c.starts_with("git_remote")), "no files sent to a host that can't take them");
        assert!(binding(&swap.base, &swap.id).unwrap().is_none());

        let refusing = on_machine(&swap.host, &swap.data, &swap.checkout, |request| {
            matches!(request, Request::RemoteImport { .. }).then(|| Err("disk full".into()))
        });
        assert_eq!(swap.move_with(&refusing, vec![delta("hello")]).unwrap_err(), "disk full");
        assert!(binding(&swap.base, &swap.id).unwrap().is_none(), "a failed move keeps the conversation on this Mac");

        let unreachable = on_machine(&swap.host, &swap.data, &swap.checkout, |_| None);
        let unreachable = crate::machine_connection::Fake { target: Err("ssh: Could not resolve hostname klide-box".into()), ..unreachable };
        assert!(swap.move_with(&unreachable, vec![]).unwrap_err().contains("Could not resolve"));
        assert_eq!(unreachable.calls(), ["target klide-box"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_bring_back_takes_the_machines_work_and_history_then_lets_the_machine_go() {
        let swap = Swap::new("return-fake");
        let fake = on_machine(&swap.host, &swap.data, &swap.checkout, |_| None);
        swap.move_with(&fake, vec![delta("hello")]).unwrap();
        // A turn on the machine: a commit, uncommitted work, one more event.
        let worktree = swap.data.join("worktrees").join(&swap.id);
        std::fs::write(worktree.join("b.txt"), "committed\n").unwrap();
        git(&worktree, &["add", "b.txt"]);
        git(&worktree, &["commit", "-q", "-m", "machine work"]);
        std::fs::write(worktree.join("a.txt"), "one\nmachine\n").unwrap();
        append_event(&swap.data.join("runs"), &swap.id, 2, &delta(&format!("edited {}/a.txt", worktree.to_string_lossy()))).unwrap();

        let back = swap.bring_back_with(&fake).unwrap();
        assert!(back.applied, "{:?}", back.reason);
        assert_eq!(back.branch, format!("klide/returned/{}", swap.id));
        assert_eq!(std::fs::read_to_string(swap.mac.join("a.txt")).unwrap(), "one\nmachine\n");
        assert_eq!(std::fs::read_to_string(swap.mac.join("b.txt")).unwrap(), "committed\n");
        let events = read_events(&swap.runs, &swap.id).unwrap();
        assert_eq!(events.len(), 4, "hello, the move note, the machine's turn, the return note");
        let AgentEvent::AssistantDelta { text, .. } = &events[2] else { panic!() };
        assert_eq!(text, &format!("edited {}/a.txt", swap.root()), "paths point at this Mac again");
        let AgentEvent::ContextInjected { content, .. } = &events[3] else { panic!("{:?}", events[3]) };
        assert!(content.contains("you run on their Mac again"), "the move's note is retracted: {content}");
        assert!(binding(&swap.base, &swap.id).unwrap().is_none(), "the conversation is this Mac's");
        assert!(!placement::pending_release_path(&swap.base, &swap.id).unwrap().exists(), "the machine let go");
        assert!(!transcript_path(&swap.data.join("runs"), &swap.id).exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_bring_back_during_a_turn_on_the_machine_changes_nothing() {
        let swap = Swap::new("return-busy");
        let fake = on_machine(&swap.host, &swap.data, &swap.checkout, |_| None);
        swap.move_with(&fake, vec![delta("hello")]).unwrap();
        let busy = on_machine(&swap.host, &swap.data, &swap.checkout, |request| {
            matches!(request, Request::ChatStatus { .. }).then(|| Ok(Response::ChatStatus { status: Some("running".into()), from_seq: 0 }))
        });
        assert!(swap.bring_back_with(&busy).err().unwrap().contains("Wait for this turn to finish"));
        assert!(!busy.calls().iter().any(|c| c.contains("remote_export_prepare") || c.starts_with("git_remote")));
        assert!(binding(&swap.base, &swap.id).unwrap().is_some(), "still the machine's");
        assert!(transcript_path(&swap.data.join("runs"), &swap.id).exists());
    }
}
