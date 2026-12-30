//! Runs owned by ptyd rather than the GUI. The existing Harness remains the
//! sole transcript writer, including while no window is connected.
//!
//! This is the daemon's adapter around `run_host`: admission, the handle,
//! the spawn and the backstop are the app's code, called here with the
//! daemon's map. What is the daemon's own: the coordination bridge it hosts,
//! the Mission operations it queues for the app to execute, and the socket
//! sink every event and journal move goes out on. The app judges the failure
//! budget before it hands a manual Run over. Scheduled occurrences instead
//! use their durable history and explicit retry policy.
use super::*;
use crate::coordination_bridge::{BridgeHooks, BridgeSession, CoordinationBridgeState};
use crate::pty_wire::ChatControl;
use super::admission::{self, Authority, RunKind};

type OperationReply = tokio::sync::oneshot::Sender<Result<serde_json::Value, String>>;
type OperationSink = Arc<dyn Fn(crate::pty_wire::ChatOperation) + Send + Sync>;

/// How many conversations keep their last request for a paired phone.
const MAX_PHONE_CONVERSATIONS: usize = 32;

type EventSink = Arc<dyn Fn(&str, u64, &AgentEvent) + Send + Sync>;
/// `(workspace_root, journal seq)` — a coordination journal move made by a
/// Run this host owns, for the app's panels to hear through the socket.
type ChangeSink = Arc<dyn Fn(&str, u64) + Send + Sync>;

pub(crate) struct RunHost {
    runs: Mutex<HashMap<String, AgentRunHandle>>,
    starts: Mutex<HashMap<String, u64>>,
    remote_runs: Mutex<std::collections::HashSet<String>>,
    store: CoordinationStoreState,
    bridge: CoordinationBridgeState,
    data_dir: PathBuf,
    sink: EventSink,
    change_sink: Mutex<Option<ChangeSink>>,
    operations: Mutex<HashMap<String, (crate::pty_wire::ChatOperation, OperationReply)>>,
    operation_sink: Mutex<Option<OperationSink>>,
}

impl RunHost {
    pub fn new(data_dir: PathBuf, sink: EventSink) -> Arc<Self> {
        Arc::new(Self {
            runs: Mutex::new(HashMap::new()),
            starts: Mutex::new(HashMap::new()),
            remote_runs: Mutex::new(std::collections::HashSet::new()),
            store: CoordinationStoreState::default(),
            bridge: CoordinationBridgeState::default(),
            data_dir,
            sink,
            change_sink: Mutex::new(None),
            operations: Mutex::new(HashMap::new()),
            operation_sink: Mutex::new(None),
        })
    }

    pub fn set_operation_sink(&self, sink: OperationSink) {
        *self.operation_sink.lock().unwrap() = Some(sink);
    }

    pub fn set_change_sink(&self, sink: ChangeSink) {
        *self.change_sink.lock().unwrap() = Some(sink);
    }

    fn announce_change(&self, root: &str, outcome: &CoordinationCommandOutcome) {
        let Some(line) = &outcome.appended else { return };
        if let Some(sink) = self.change_sink.lock().unwrap().as_ref() {
            sink(root, line.seq);
        }
    }

    pub fn operations(&self, id: &str) -> Vec<crate::pty_wire::ChatOperation> {
        self.operations
            .lock()
            .unwrap()
            .values()
            .filter(|(op, _)| op.run_id == id)
            .map(|(op, _)| op.clone())
            .collect()
    }

    pub fn reply(&self, id: &str, result: Result<serde_json::Value, String>) {
        if let Some((_, tx)) = self.operations.lock().unwrap().remove(id) {
            let _ = tx.send(result);
        }
    }

    fn queue_operation(
        &self,
        root: String,
        run_id: String,
        request: crate::missions::orchestration::Request,
    ) -> tokio::sync::oneshot::Receiver<Result<serde_json::Value, String>> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        if self.remote_runs.lock().unwrap().contains(&run_id) {
            let _ = tx.send(Err("Remote conversations cannot dispatch Klide Missions or operations requiring the Mac. Use the CLI's own tools on the remote machine.".into()));
            return rx;
        }
        let op = crate::pty_wire::ChatOperation {
            id: transcripts::run_id(),
            run_id,
            workspace_root: root,
            request,
        };
        self.operations
            .lock()
            .unwrap()
            .insert(op.id.clone(), (op.clone(), tx));
        if let Some(sink) = self.operation_sink.lock().unwrap().as_ref() {
            sink(op);
        }
        rx
    }

    /// Every Run this host holds a handle for, with its wire status. Active
    /// or settling: the app applies the one "active" rule to what it reads.
    pub fn statuses(&self) -> HashMap<String, String> {
        self.runs
            .lock()
            .unwrap()
            .iter()
            .map(|(id, h)| (id.clone(), run_status_wire(&h.status).into()))
            .collect()
    }

    pub fn status(&self, id: &str) -> (Option<String>, u64) {
        let runs = self.runs.lock().unwrap();
        let status = runs.get(id).map(|h| run_status_wire(&h.status).to_string());
        let from = self.starts.lock().unwrap().get(id).copied().unwrap_or(0);
        (status, from)
    }

    pub fn control(&self, id: &str, control: ChatControl) -> Result<bool, String> {
        let runs = self
            .runs
            .lock()
            .map_err(|_| "Agent state is unavailable")?;
        let handle = runs
            .get(id)
            .ok_or_else(|| format!("No known run with id {id}"))?;
        let live = !handle.cancel.is_cancelled();
        match control {
            ChatControl::PreviewAsking { request_id } => Ok(live && super::preview_inspect::asking(id, &request_id)),
            ChatControl::PreviewClaim { request_id } => Ok(live && super::preview_inspect::claim(id, &request_id)),
            ChatControl::PreviewReply { request_id, answer } => Ok(live && super::preview_inspect::deliver(id, &request_id, &answer)),
            control => run_host::answer(handle, control),
        }
    }

    pub fn companion_answer(
        &self,
        id: &str,
        from_seq: u64,
        card_id: &str,
        reply: crate::pty_wire::CompanionReply,
    ) -> Result<bool, String> {
        let runs = self.runs.lock().map_err(|_| "Agent state is unavailable")?;
        let handle = runs.get(id).ok_or("The paired turn has ended.")?;
        if self.starts.lock().map_err(|_| "Agent state is unavailable")?.get(id) != Some(&from_seq) {
            return Err("The paired turn has ended.".into());
        }
        run_host::answer_from_companion(handle, card_id, reply)
    }

    /// A journal cancel request reaching a Run this host executes: trip its
    /// token, as the app does for its own Harness Runs. `false` when this
    /// host holds no such Run — the durable request still stands.
    fn signal_cancel(&self, id: &str) -> bool {
        self.with_handle(id, &mut |handle| handle.cancel.cancel())
    }

    pub fn start(
        self: &Arc<Self>,
        request: StartRunRequest,
        runs_dir: PathBuf,
    ) -> Result<u64, String> {
        let kept = request.run_id.clone().map(|id| (id, request.clone(), runs_dir.clone()));
        let from = self.start_with(request, runs_dir, RealProviderCaller)?;
        if let Some((id, request, runs_dir)) = kept {
            // A phone can only write where the Mac has: never fail the turn over it.
            if let Err(error) = self.keep_for_phone(&id, &request, &runs_dir, false) {
                eprintln!("[ptyd] could not keep {id} for the phone: {error}");
            }
        }
        Ok(from)
    }

    fn phone_dir(&self) -> PathBuf {
        self.data_dir.join("companion-turns")
    }

    /// The last request each conversation started here with, on disk, so a
    /// paired phone can send the next turn after the app or this host quits.
    /// `remote`: a turn the Mac placed on this machine, whose request already
    /// names this machine's worktree.
    fn keep_for_phone(&self, id: &str, request: &StartRunRequest, runs_dir: &Path, remote: bool) -> Result<(), String> {
        let dir = self.phone_dir();
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let kept = serde_json::json!({ "request": request, "runsDir": runs_dir, "remote": remote });
        let bytes = serde_json::to_vec(&kept).map_err(|e| e.to_string())?;
        crate::durable::write_atomic_private(&dir.join(format!("{id}.json")), &bytes)?;
        let mut files: Vec<_> = std::fs::read_dir(&dir)
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
            .filter_map(|entry| Some((entry.metadata().ok()?.modified().ok()?, entry.path())))
            .collect();
        files.sort();
        let excess = files.len().saturating_sub(MAX_PHONE_CONVERSATIONS);
        for (_, path) in files.into_iter().take(excess) {
            let _ = std::fs::remove_file(path);
        }
        Ok(())
    }

    pub(crate) fn keep_remote_for_phone(&self, request: StartRunRequest, runs_dir: &Path) -> Result<(), String> {
        let id = request.run_id.clone().ok_or("Missing conversation id")?;
        validate_run_id(&id)?;
        self.keep_for_phone(&id, &request, runs_dir, true)
    }

    fn kept_for_phone(&self, id: &str) -> Option<(StartRunRequest, PathBuf, bool)> {
        validate_run_id(id).ok()?;
        let bytes = std::fs::read(self.phone_dir().join(format!("{id}.json"))).ok()?;
        let mut kept: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
        let request = serde_json::from_value(kept.get_mut("request")?.take()).ok()?;
        let runs_dir = serde_json::from_value(kept.get_mut("runsDir")?.take()).ok()?;
        let remote = kept.get("remote").and_then(serde_json::Value::as_bool).unwrap_or(false);
        Some((request, runs_dir, remote))
    }

    /// Conversations a paired phone may open: every Run held now, and every
    /// conversation whose last turn started here.
    pub fn companion_runs(&self) -> HashMap<String, String> {
        let mut runs = self.statuses();
        for entry in std::fs::read_dir(self.phone_dir()).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|ext| ext == "json") {
                if let Some(id) = path.file_stem().and_then(|stem| stem.to_str()) {
                    runs.entry(id.to_owned()).or_insert_with(|| "idle".into());
                }
            }
        }
        runs
    }

    /// A paired phone's message, as the next turn: the last turn's request
    /// with the phone's text and nothing else of that turn's own.
    pub fn companion_send(self: &Arc<Self>, id: &str, text: &str) -> Result<u64, String> {
        let text = text.trim();
        if text.is_empty() {
            return Err("Write a message first.".into());
        }
        if self.runs.lock().map_err(|_| "Agent state is unavailable")?.contains_key(id) {
            return Err("Wait for this turn to finish.".into());
        }
        let (mut request, runs_dir, remote) = self
            .kept_for_phone(id)
            .ok_or("Send this conversation's next message from the Mac once, then the phone can write to it.")?;
        phone_turn(&mut request, id, text);
        request.naming = None;
        if remote { self.start_remote(request, runs_dir) } else { self.start(request, runs_dir) }
    }

    /// A paired phone's new conversation `id`: `from`'s last request here
    /// (its project, model and mode), as a first turn of its own. Nothing of
    /// `from`'s thread goes along: no history, no CLI session, no goal.
    pub fn companion_new(self: &Arc<Self>, from: &str, id: &str, text: &str) -> Result<u64, String> {
        let text = text.trim();
        if text.is_empty() {
            return Err("Write a message first.".into());
        }
        validate_run_id(id)?;
        let (mut request, runs_dir, remote) = self
            .kept_for_phone(from)
            .ok_or("Send a message from the Mac once, then the phone can start conversations.")?;
        if self.runs.lock().map_err(|_| "Agent state is unavailable")?.contains_key(id)
            || crate::agent::transcripts::transcript_path(&runs_dir, id).exists()
        {
            return Err("That conversation already exists.".into());
        }
        phone_turn(&mut request, id, text);
        request.naming = Some(Default::default());
        request.delegate_session = None;
        request.goal = None;
        request.parent_id = None;
        request.side_question_of = None;
        request.mission_id = None;
        request.mission_task_id = None;
        request.mission_root = None;
        request.routed = None;
        let started = serde_json::json!({
            "id": id,
            "workspaceRoot": request.workspace_root,
            "provider": request.provider,
            "model": request.model,
        });
        let from = if remote { self.start_remote(request, runs_dir)? } else { self.start(request, runs_dir)? };
        // The app's sidebar is written by the app: leave it a note to list this one.
        let dir = self.data_dir.join(PHONE_STARTED_DIR);
        let noted = std::fs::create_dir_all(&dir).map_err(|e| e.to_string()).and_then(|_| {
            crate::durable::write_atomic_private(&dir.join(format!("{id}.json")), started.to_string().as_bytes())
        });
        if let Err(error) = noted {
            eprintln!("[ptyd] could not note {id} for the app: {error}");
        }
        Ok(from)
    }

    /// A turn the Mac placed here (`remote_machine::start_on_host`), kept so a
    /// phone paired with this machine can send the next one with the Mac away.
    pub(crate) fn start_remote(self: &Arc<Self>, request: StartRunRequest, runs_dir: PathBuf) -> Result<u64, String> {
        let kept = request.run_id.clone().map(|id| (id, request.clone(), runs_dir.clone()));
        let from = self.admit_and_start(RunKind::Remote, request, runs_dir, RealProviderCaller)?;
        if let Some((id, request, runs_dir)) = kept {
            if let Err(error) = self.keep_for_phone(&id, &request, &runs_dir, true) {
                eprintln!("[ptyd] could not keep {id} for the phone: {error}");
            }
        }
        Ok(from)
    }

    fn start_with(
        self: &Arc<Self>,
        request: StartRunRequest,
        runs_dir: PathBuf,
        caller: impl AgentProviderCaller,
    ) -> Result<u64, String> {
        self.admit_and_start(RunKind::Background, request, runs_dir, caller)
    }

    /// A Run nobody started from a window: a Schedule's occurrence, a CI
    /// watch firing, or `klide run`. Each is admitted by its kind
    /// (`admission.rs`) before routing, so `auto` sees what survived.
    pub(crate) async fn start_standalone(self: &Arc<Self>, kind: RunKind, mut request: StartRunRequest, runs_dir: PathBuf) -> Result<u64, String> {
        admission::admit(kind, &mut request)?;
        let id = request.run_id.clone().ok_or("Missing Run id")?;
        // Long-lived hosts must notice credentials the app changed since.
        crate::providers::refresh_background_credentials();
        route_auto(&runs_dir, &id, &mut request).await?;
        crate::local_servers::ensure_for_background(&request.provider, &request.model).await?;
        let host = self.clone();
        crate::blocking::run(move || host.start_admitted(kind, request, runs_dir, RealProviderCaller)).await
    }

    #[cfg(debug_assertions)]
    pub(crate) fn start_design_pilot(self: &Arc<Self>, request: StartRunRequest, runs_dir: PathBuf) -> Result<u64,String> {
        self.admit_and_start(RunKind::Cli, request, runs_dir, RealProviderCaller)
    }

    fn admit_and_start(self: &Arc<Self>, kind: RunKind, mut request: StartRunRequest, runs_dir: PathBuf, caller: impl AgentProviderCaller) -> Result<u64, String> {
        admission::admit(kind, &mut request)?;
        self.start_admitted(kind, request, runs_dir, caller)
    }

    /// Start a request already admitted as `kind`: grant it the command
    /// authority its kind draws on, and spawn its loop. (Manual and side
    /// questions never reach this host; Kit in the terminal does, and gets
    /// the workspace's approvals as the app's composer does.)
    fn start_admitted(self: &Arc<Self>, kind: RunKind, mut request: StartRunRequest, runs_dir: PathBuf, caller: impl AgentProviderCaller) -> Result<u64, String> {
        let id = request.run_id.clone().ok_or("Missing conversation id")?;
        validate_run_id(&id)?;
        std::fs::create_dir_all(&runs_dir).map_err(|e| e.to_string())?;
        request.command_allowlist = match kind.policy().authority {
            Authority::WorkspaceApprovals | Authority::Request => match request.workspace_root.as_deref() { Some(root) => command_allowlist::list(&runs_dir, root)?, None => Vec::new() },
            Authority::DelegateGrants => delegate_allowed_commands(
                &request.provider,
                &runs_dir,
                request.workspace_root.as_deref(),
            ),
        };
        let admitted = run_host::admit(&self.runs, &runs_dir, &id, &request, || Ok(()))?;
        let from = admitted.from_seq();
        self.starts.lock().unwrap().insert(id.clone(), from);
        if kind == RunKind::Remote { self.remote_runs.lock().unwrap().insert(id.clone()); }
        self.ensure_bridge();
        if matches!(kind, RunKind::Schedule | RunKind::CiWatch) { let _ = register_coordination_run(self.as_ref(), &request, &id); }
        // RunLease retires the handle on success, error, and panic; the
        // host's backstop reports a loop that left without settling. Dropping
        // a UI/socket observer never drops this task or its cancellation token.
        run_host::spawn_loop(
            self.clone(),
            runs_dir,
            id,
            request,
            Channel::new(|_| Ok(())),
            admitted,
            caller,
            |_| {},
        );
        Ok(from)
    }

    fn ensure_bridge(self: &Arc<Self>) {
        let live = Arc::downgrade(self);
        let cancels = live.clone();
        let operations = live.clone();
        let changes = live.clone();
        let previews = live.clone();
        let permissions = live.clone();
        let history = live.clone();
        let endpoint = self.data_dir.join("chat-coordination-endpoint.json");
        if let Err(e) = self.bridge.ensure_server(
            &endpoint,
            self.store.clone(),
            BridgeHooks {
                runs_dir: Some(Box::new(move |session| {
                    let host = history.upgrade().ok_or("Background host stopped")?;
                    let handles = host.runs.lock().map_err(|_| "Run state unavailable")?;
                    let handle = handles.get(&session.run_id).ok_or("No active conversation")?;
                    let port = handle.out_of_band.lock().map_err(|_| "Conversation port unavailable")?;
                    Ok(port.as_ref().ok_or("Conversation history port unavailable")?.runs_dir.clone())
                })),
                orchestrate: Some(Box::new(move |session, request| {
                    let host = operations.upgrade().ok_or("Background host stopped")?;
                    host.queue_operation(
                        session.workspace_root.clone(),
                        session.run_id.clone(),
                        request,
                    )
                    .blocking_recv()
                    .map_err(|_| "Mission request was cancelled".to_string())?
                })),
                preview: Some(Box::new(move |session, operation, input| {
                    let host = previews.upgrade().ok_or("Background host stopped")?;
                    super::permission_relay::preview(&*host, session, operation, input, None)
                })),
                permission: Some(Box::new(move |session, ask| {
                    let host = permissions.upgrade().ok_or("Background host stopped")?;
                    super::permission_relay::answer(&*host, &session.run_id, &session.workspace_root, ask)
                })),
                on_change: Box::new(move |root, outcome| {
                    if let Some(host) = changes.upgrade() {
                        host.announce_change(root, outcome);
                    }
                }),
                is_live: Box::new(move |id| live.upgrade().is_some_and(|h| h.is_live(id))),
                cancel: Some(Box::new(move |id| {
                    cancels.upgrade().is_some_and(|h| h.signal_cancel(id))
                })),
                resolve_session: Box::new(|_| None),
            },
        ) {
            eprintln!("chat coordination bridge: {e}");
        }
    }

    fn wire(
        &self,
        id: &str,
        provider: &str,
        root: &str,
    ) -> Result<Option<crate::delegate::McpWiring>, String> {
        let Some(adapter) = crate::delegate::lookup(provider) else {
            return Ok(None);
        };
        let session_id = format!("{id}:{provider}");
        let dir = self.data_dir.join("chat-mcp");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let stem = format!("{id}-{provider}");
        let secret_path = dir.join(format!("{stem}.secret"));
        let secret = crate::coordination_bridge::mint_session_secret()?;
        crate::durable::write_atomic_private(&secret_path, secret.as_bytes())?;
        let wiring = adapter.mcp_wiring(&crate::delegate::McpServerSpec {
            command: std::env::current_exe()
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .into(),
            args: vec!["mcp".into(), "coordination".into()],
            endpoint_path: self
                .data_dir
                .join("chat-coordination-endpoint.json")
                .to_string_lossy()
                .into(),
            session_id: session_id.clone(),
            secret_path: secret_path.to_string_lossy().into(),
            config_dir: dir.to_string_lossy().into(),
            file_stem: stem,
            connectors: crate::connector_relay::any_enabled(),
        });
        if let Some(w) = &wiring {
            for (path, contents) in &w.files {
                crate::durable::write_atomic_private(Path::new(path), contents.as_bytes())?;
            }
            self.bridge.bind_session(
                &session_id,
                BridgeSession {
                    run_id: id.into(),
                    workspace_root: root.into(),
                    terminal: false,
                    secret_sha256: crate::coordination_bridge::secret_sha256(&secret),
                },
            );
        }
        Ok(wiring)
    }
}

impl RunSupervisor for RunHost {
    fn set_status(&self, id: &str, status: AgentRunStatus) {
        let root = {
            let mut runs = self.runs.lock().unwrap();
            let Some(h) = runs.get_mut(id) else { return };
            h.status = status;
            h.coordination_workspace_root.clone()
        };
        if let Some(root) = root {
            // The same words the app writes for the same move.
            let _ = self.coordination_apply(
                &root,
                CoordinationCommand::SetRunState {
                    actor: CoordinationActor::Run { run_id: id.into() },
                    run_id: id.into(),
                    state: coordination_state_for_status(status, false),
                    reason: Some(coordination_reason_for_status(status)),
                },
            );
        }
    }
    fn with_handle(&self, id: &str, f: &mut dyn FnMut(&AgentRunHandle)) -> bool {
        let runs = self.runs.lock().unwrap();
        if let Some(h) = runs.get(id) {
            f(h);
            true
        } else {
            false
        }
    }
    fn persist_stream(&self) -> bool {
        true
    }
    fn observer_support(&self) -> Result<(), String> {
        Err("This conversation runs in the background host, which cannot start a new reply \
             when a command exits. Start the command with background: true and read its \
             output with read_command_output instead of notifyOnExit."
            .into())
    }
    fn broadcast(&self, id: &str, seq: u64, event: &AgentEvent) {
        (self.sink)(id, seq, event);
    }
    /// The handle goes last, as `RunLease::release` says: a reattach landing
    /// in between still finds the Run, and the loop's own backstop has
    /// already written before the lease lets go.
    fn retire_run(&self, id: &str) {
        self.operations
            .lock()
            .unwrap()
            .retain(|_, (op, _)| op.run_id != id);
        self.starts.lock().unwrap().remove(id);
        self.remote_runs.lock().unwrap().remove(id);
        if let Ok(mut runs) = self.runs.lock() {
            runs.remove(id);
        }
    }
    fn orchestrate(
        &self,
        root: String,
        actor: String,
        request: crate::missions::orchestration::Request,
    ) -> tokio::sync::oneshot::Receiver<Result<serde_json::Value, String>> {
        self.queue_operation(root, actor, request)
    }
    fn coordination_apply(
        &self,
        root: &str,
        command: CoordinationCommand,
    ) -> Result<CoordinationCommandOutcome, String> {
        let outcome = off_the_worker(|| {
            crate::coordination::apply_coordination_command(&self.store, root, command)
        })?;
        // Tell the app's panels the journal moved, the way the app's own
        // supervisor does — through the socket, since this host has no window.
        self.announce_change(root, &outcome);
        Ok(outcome)
    }
    fn coordination_snapshot(&self, root: &str) -> Result<CoordinationSnapshot, String> {
        off_the_worker(|| crate::coordination::read_snapshot(&self.store, root))
    }
    fn coordination_changes(&self, root: &str) -> Option<tokio::sync::watch::Receiver<u64>> {
        crate::coordination::subscribe_changes(&self.store, root).ok()
    }
    fn delegate_mcp_wiring(
        &self,
        id: &str,
        provider: &str,
        root: Option<&str>,
    ) -> Option<crate::delegate::McpWiring> {
        self.wire(id, provider, root?).unwrap_or_else(|e| {
            eprintln!("chat MCP: {e}");
            None
        })
    }
    fn release_delegate_session(&self, id: &str, provider: &str) {
        self.bridge.forget_session(&format!("{id}:{provider}"));
    }
}

/// Conversations a phone started on this host, one `<id>.json` each, until
/// the app has listed them (`companion::companion_started`).
pub(crate) const PHONE_STARTED_DIR: &str = "companion-started";

/// `request`, a kept turn, as the phone's turn `id` with `text`: none of the
/// kept turn's own attachments, context items or retry.
fn phone_turn(request: &mut StartRunRequest, id: &str, text: &str) {
    request.run_id = Some(id.to_owned());
    request.initial_text = text.to_owned();
    request.attachments.clear();
    request.retry = false;
    request.conversation_history = None;
    (request.message_id, request.rewind) = (None, vec![]);
    if let Some(context) = &mut request.context {
        context.attachments.clear();
        context.lens_items.clear();
        context.omitted.clear();
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn remote_operations_fail_promptly_instead_of_waiting_for_an_absent_mac() {
        let host = RunHost::new(std::env::temp_dir().join(format!("klide-remote-operation-test-{}", std::process::id())), Arc::new(|_, _, _| {}));
        host.remote_runs.lock().unwrap().insert("remote".into());
        let mut reply = host.queue_operation("/remote".into(), "remote".into(), crate::missions::orchestration::Request::Dispatch { mission_id: "mission".into(), task_id: "task".into() });
        assert!(reply.try_recv().unwrap().unwrap_err().contains("cannot dispatch"));
        assert!(host.operations("remote").is_empty());
    }

    use super::*;
    use tokio::sync::Notify;

    #[derive(Clone)]
    struct HeldProvider {
        started: Arc<Notify>,
        finish: Arc<Notify>,
    }
    impl AgentProviderCaller for HeldProvider {
        fn call<'a>(
            &'a self,
            req: ProviderTurnRequest,
        ) -> Pin<Box<dyn Future<Output = Result<AiChatResponse, String>> + Send + 'a>> {
            Box::pin(async move {
                req.stream
                    .send(StreamChunk {
                        content: "Saved while away".into(),
                        ..Default::default()
                    })
                    .unwrap();
                self.started.notify_one();
                self.finish.notified().await;
                Ok(AiChatResponse {
                    answered_model: None,
                    content: "Saved while away".into(),
                    thinking: None,
                    tool_calls: vec![],
                    usage: None,
                    stop_reason: None,
                })
            })
        }
    }
    fn fixture(label: &str) -> (PathBuf, StartRunRequest, HeldProvider) {
        let dir = std::env::temp_dir().join(format!(
            "klide-background-chat-{label}-{}",
            transcripts::run_id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let request = serde_json::from_value(serde_json::json!({
            "runId": "conversation", "mode": "chat", "provider": "opencode", "model": "default", "initialText": "Keep working"
        })).unwrap();
        (
            dir,
            request,
            HeldProvider {
                started: Arc::new(Notify::new()),
                finish: Arc::new(Notify::new()),
            },
        )
    }
    async fn settled(host: &RunHost) {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while !host.statuses().is_empty() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("run should settle");
    }

    #[tokio::test]
    async fn disconnected_observer_does_not_cancel_and_reopen_reads_completed_answer() {
        let (dir, request, caller) = fixture("reopen");
        let (tx, rx) = std::sync::mpsc::channel();
        let host = RunHost::new(
            dir.clone(),
            Arc::new(move |_, seq, event| {
                let _ = tx.send((seq, event.clone()));
            }),
        );
        let runs = dir.join("runs");
        host.start_with(request.clone(), runs.clone(), caller.clone())
            .unwrap();
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            caller.started.notified(),
        )
        .await
        .unwrap();
        drop(rx); // the GUI and its output channel disappear mid-generation
        assert_eq!(host.statuses()["conversation"], "running");
        // Streamed text lands within the merge window, with the provider
        // still mid-turn and nobody watching.
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while !read_events(&runs, "conversation").unwrap().iter().any(
                |e| matches!(e, AgentEvent::AssistantDelta { text, .. } if text == "Saved while away")
            ) {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("streamed text should reach the transcript mid-turn");
        assert!(host
            .start_with(request, runs.clone(), caller.clone())
            .unwrap_err()
            .contains("already active"));
        caller.finish.notify_one();
        settled(&host).await;
        let replay = read_events(&runs, "conversation").unwrap();
        assert!(matches!(replay.last(), Some(AgentEvent::RunResult { .. })));
        assert_eq!(
            replay
                .iter()
                .filter(|e| matches!(e, AgentEvent::UserMessage { .. }))
                .count(),
            1
        );
        assert_eq!(
            last_assistant_text(&runs, "conversation").as_deref(),
            Some("Saved while away")
        );
        // The durable sequence covers streamed and completed events together.
        for (seq, line) in std::fs::read_to_string(transcript_path(&runs, "conversation"))
            .unwrap()
            .lines()
            .enumerate()
        {
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(line).unwrap()["seq"],
                seq
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A subscription chat runs here, not in the app: its rewind is written by
    /// this host's admission, and whoever follows hears it in its place.
    #[tokio::test]
    async fn a_hosted_turn_records_the_rewind_it_carries_and_replays_without_it() {
        let (dir, mut request, _) = fixture("rewind");
        let (tx, rx) = std::sync::mpsc::channel();
        let host = RunHost::new(dir.clone(), Arc::new(move |_, seq, event| { let _ = tx.send((seq, event.clone())); }));
        let runs = dir.join("runs");
        let script = |text: &str| test_support::ScriptedProviderCaller::new(vec![test_support::scripted_turn(text, vec![])]);
        (request.initial_text, request.message_id) = ("the typo".into(), Some("first".into()));
        host.start_with(request.clone(), runs.clone(), script("about the typo")).unwrap();
        settled(&host).await;
        let length = read_events(&runs, "conversation").unwrap().len() as u64;
        while rx.try_recv().is_ok() {}
        (request.initial_text, request.message_id) = ("fixed".into(), Some("second".into()));
        request.rewind = vec![types::RemovedMessage { message_id: Some("first".into()), text: None, sent_at: None, removed_at: now_ms() }];
        let caller = script("about the fix");
        assert_eq!(host.start_with(request, runs.clone(), caller.clone()).unwrap(), length);
        settled(&host).await;
        let sent = serde_json::to_string(&caller.seen_messages.lock().unwrap()[0]).unwrap();
        assert!(sent.contains("fixed") && !sent.contains("typo"), "{sent}");
        let (seq, event) = rx.try_recv().unwrap();
        assert_eq!(seq, length);
        assert!(matches!(event, AgentEvent::ConversationRewound { .. }));
        assert_eq!(rx.try_recv().unwrap().0, length + 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn explicit_stop_cancels_a_detached_run_and_releases_its_slot() {
        let (dir, request, caller) = fixture("stop");
        let host = RunHost::new(dir.clone(), Arc::new(|_, _, _| {}));
        let runs = dir.join("runs");
        host.start_with(request, runs.clone(), caller.clone())
            .unwrap();
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            caller.started.notified(),
        )
        .await
        .unwrap();
        host.control("conversation", ChatControl::Stop).unwrap();
        settled(&host).await;
        let replay = read_events(&runs, "conversation").unwrap();
        assert!(replay.iter().any(
            |e| matches!(e, AgentEvent::RunError { error, .. } if error.code == error_code::ABORTED)
        ));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_coordination_cancel_stops_a_run_this_host_executes() {
        let (dir, request, caller) = fixture("coordination-cancel");
        let host = RunHost::new(dir.clone(), Arc::new(|_, _, _| {}));
        let runs = dir.join("runs");
        host.start_with(request, runs.clone(), caller.clone())
            .unwrap();
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            caller.started.notified(),
        )
        .await
        .unwrap();
        assert!(!host.signal_cancel("someone-else"), "no handle, nothing signalled");
        assert!(host.signal_cancel("conversation"));
        settled(&host).await;
        let replay = read_events(&runs, "conversation").unwrap();
        assert!(replay.iter().any(
            |e| matches!(e, AgentEvent::RunError { error, .. } if error.code == error_code::ABORTED)
        ));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A "model" that streams a chunk and then panics — the loop's worst way
    /// out, with a stream-log flush still pending on its timer.
    #[derive(Clone)]
    struct StreamThenPanic;
    impl AgentProviderCaller for StreamThenPanic {
        fn call<'a>(
            &'a self,
            req: ProviderTurnRequest,
        ) -> Pin<Box<dyn Future<Output = Result<AiChatResponse, String>> + Send + 'a>> {
            Box::pin(async move {
                req.stream
                    .send(StreamChunk {
                        content: "half an answer".into(),
                        ..Default::default()
                    })
                    .unwrap();
                panic!("provider adapter bug")
            })
        }
    }

    /// The host's backstop used to take its seq from a fresh transcript count
    /// while the loop's stream log could still flush on the old counter, and
    /// the daemon released admission in a place of its own. Now one counter
    /// serves every writer of the Run and the lease releases the handle.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_panicking_loop_ends_on_one_terminal_error_with_contiguous_seqs() {
        let (dir, request, _) = fixture("panic");
        let (tx, rx) = std::sync::mpsc::channel();
        let host = RunHost::new(
            dir.clone(),
            Arc::new(move |_, seq, event| {
                let _ = tx.send((seq, event.clone()));
            }),
        );
        let runs = dir.join("runs");
        host.start_with(request, runs.clone(), StreamThenPanic).unwrap();
        settled(&host).await;
        // The handle is released by the lease during unwinding; the host's
        // backstop lands after the stream log's window has passed.
        tokio::time::sleep(stream_log::WINDOW * 4).await;
        let lines: Vec<serde_json::Value> =
            std::fs::read_to_string(transcript_path(&runs, "conversation"))
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
        for (index, line) in lines.iter().enumerate() {
            assert_eq!(line["seq"], index, "every line carries its own index once");
        }
        let terminal: Vec<&serde_json::Value> = lines
            .iter()
            .filter(|line| line["event"]["type"] == "run_error")
            .collect();
        assert_eq!(terminal.len(), 1, "exactly one terminal event: {lines:?}");
        assert_eq!(terminal[0]["event"]["error"]["code"], error_code::RUN_HOST_FAILED);
        assert_eq!(
            lines.last().map(|l| l["event"]["type"].as_str()),
            Some(Some("run_error")),
            "the Transcript ends on the terminal line, after the streamed tail"
        );
        let broadcast: Vec<u64> = rx.try_iter().map(|(seq, _)| seq).collect();
        assert!(broadcast.contains(&(lines.len() as u64 - 1)), "the backstop was broadcast");
        assert!(host.statuses().is_empty(), "the lease released the handle");
        assert_eq!(
            read_summary(&runs, "conversation").unwrap().status,
            "error"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn panic_recovery_finishes_writing_before_admitting_a_retry() {
        let (dir, request, retry) = fixture("panic-retry");
        let host = RunHost::new(dir.clone(), Arc::new(|_, _, _| {}));
        let runs = dir.join("runs");
        host.start_with(request.clone(), runs.clone(), StreamThenPanic).unwrap();
        settled(&host).await;
        // An idle host is permission to retry immediately. Its previous turn
        // must have no pending stream flush or recovery write left behind.
        let prior = read_events(&runs, "conversation").unwrap();
        assert!(
            matches!(prior.last(), Some(AgentEvent::RunError { error, .. }) if error.code == error_code::RUN_HOST_FAILED),
            "admission was released before the panic's terminal event"
        );
        let from = host.start_with(request, runs.clone(), retry.clone()).unwrap();
        assert_eq!(from, prior.len() as u64);
        tokio::time::timeout(std::time::Duration::from_secs(5), retry.started.notified()).await.unwrap();
        retry.finish.notify_one();
        settled(&host).await;
        let lines: Vec<serde_json::Value> = std::fs::read_to_string(transcript_path(&runs, "conversation"))
            .unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        for (index, line) in lines.iter().enumerate() {
            assert_eq!(line["seq"], index, "retry must not share a sequence with recovery");
        }
        assert_eq!(lines.last().unwrap()["event"]["type"], "run_result");
        assert_eq!(lines.iter().filter(|line| line["event"]["type"] == "run_error").count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn invalid_or_non_subscription_runs_are_rejected_before_spawn() {
        let (dir, mut request, _) = fixture("validation");
        let host = RunHost::new(dir.clone(), Arc::new(|_, _, _| {}));
        request.run_id = Some("../outside".into());
        assert!(host.start(request.clone(), dir.join("runs")).is_err());
        request.run_id = Some("valid".into());
        request.provider = "openai".into();
        assert!(host.start(request, dir.join("runs")).is_err());
        assert!(host.statuses().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_phone_message_needs_text_and_a_turn_this_host_started() {
        let host = RunHost::new(std::env::temp_dir().join(format!("klide-companion-send-test-{}", std::process::id())), Arc::new(|_, _, _| {}));
        assert!(host.companion_send("chat", "  ").unwrap_err().contains("Write a message"));
        assert!(host.companion_send("chat", "go on").unwrap_err().contains("from the Mac"));
        assert!(host.companion_runs().is_empty());
    }

    #[test]
    fn a_phone_conversation_needs_text_a_new_id_and_a_kept_turn() {
        let dir = std::env::temp_dir().join(format!("klide-companion-new-{}", std::process::id()));
        let host = RunHost::new(dir.clone(), Arc::new(|_, _, _| {}));
        assert!(host.companion_new("old", "fresh", " ").unwrap_err().contains("Write a message"));
        assert!(host.companion_new("old", "../x", "hi").unwrap_err().contains("Invalid"));
        assert!(host.companion_new("old", "fresh", "hi").unwrap_err().contains("from the Mac"));
        let mut request = crate::agent::test_support::test_request("/srv/work", &[]);
        request.run_id = Some("old".into());
        host.keep_remote_for_phone(request, &dir).unwrap();
        std::fs::write(crate::agent::transcripts::transcript_path(&dir, "taken"), b"").unwrap();
        assert!(host.companion_new("old", "taken", "hi").unwrap_err().contains("already exists"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_moved_conversation_kept_for_the_phone_is_listed_and_remembered_as_remote() {
        let dir = std::env::temp_dir().join(format!("klide-companion-keep-{}", std::process::id()));
        let host = RunHost::new(dir.clone(), Arc::new(|_, _, _| {}));
        let mut request = crate::agent::test_support::test_request("/srv/work", &[]);
        assert!(host.keep_remote_for_phone(request.clone(), &dir).is_err());
        request.run_id = Some("moved".into());
        host.keep_remote_for_phone(request, &dir).unwrap();
        assert_eq!(host.companion_runs().get("moved").map(String::as_str), Some("idle"));
        assert!(host.kept_for_phone("moved").is_some_and(|(_, _, remote)| remote));
        let _ = std::fs::remove_dir_all(dir);
    }
}

