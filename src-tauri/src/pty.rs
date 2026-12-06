//! Tauri glue for terminals: the native shell PTY (`PtyState`) and the thin
//! command layer over the delegate session host. All delegate session
//! mechanics — scrollback, disk persistence, reader loops — live in
//! [`crate::pty_host`], which is Tauri-free so the same code can run inside
//! the detached `klide ptyd` daemon (Slice 3 of
//! docs/delegate-session-replay.md). This file owns what is genuinely
//! app-side: status hooks, webview event emits, the parent-run mapping, and
//! the two-host choice rules. The provider knowledge a spawn needs — adapter
//! vs custom-CLI command, Mission linkage, cwd rules — is assembled into a
//! [`SpawnSpec`] by the Tauri-free [`crate::pty_spawn`] module.

use crate::delegate::{self, shell_quote};
use crate::pty_client;
use crate::terminal_resume::{self, ResumeRecord};
// From `pty_wire`, not `pty_daemon`: the daemon module is `#![cfg(unix)]`, and
// an inner cfg *empties* a module rather than removing it — so on a non-unix
// target these three names silently stopped resolving and took the whole
// delegate layer's compilation with them.
use crate::pty_wire::{Event as DaemonEvent, Request as DaemonRequest, Response as DaemonResponse};
use crate::pty_host::{
    self, LiveSessionRow, PtyEventSink, PtyExitOutcome, SessionHost, SpawnSpec,
};
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, State};

pub use crate::pty_host::{RecentDelegateSession, SessionSnapshot as DelegatePtySnapshot};

const IDLE_SESSION_MS: i64 = 60_000;

// ── Daemon bridge (Slice 3c) ─────────────────────────────────────────────────
// When "persistent delegate sessions" is enabled, NEW delegate PTYs are
// spawned inside the detached `klide ptyd` daemon instead of this process, so
// they survive an app restart. Both hosts stay first-class: every command
// below answers for in-process sessions first (they may pre-date the toggle),
// then asks the daemon. Events from daemon sessions arrive over a subscribed
// socket and re-enter the exact same path as in-process ones (`TauriSink`).

const PTYD_CONFIG_FILE: &str = "ptyd-config.json";

#[derive(serde::Serialize, serde::Deserialize, Default)]
struct PtydConfig {
    enabled: bool,
}

/// App-side daemon state: the persisted toggle plus a guard so only one
/// subscriber thread ever runs.
#[derive(Default)]
pub struct DaemonBridge {
    enabled: AtomicBool,
    subscriber_running: AtomicBool,
}

fn app_data_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok()
}

fn ptyd_config_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app_data_dir(app).map(|d| d.join(PTYD_CONFIG_FILE))
}

fn daemon_enabled(app: &tauri::AppHandle) -> bool {
    app.state::<DaemonBridge>().enabled.load(Ordering::Relaxed)
}

/// Load the persisted toggle at app start; when on, bring the daemon up and
/// start listening so pre-restart sessions surface immediately. Called from
/// lib.rs setup, off the main thread (daemon startup shouldn't delay boot —
/// see memory: sync commands on the main thread have frozen the UI before).
pub fn init_daemon_bridge(app: tauri::AppHandle) {
    let enabled = ptyd_config_path(&app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|text| serde_json::from_str::<PtydConfig>(&text).ok())
        .map(|c| c.enabled)
        .unwrap_or(false);
    if !enabled {
        return;
    }
    app.state::<DaemonBridge>()
        .enabled
        .store(true, Ordering::Relaxed);
    std::thread::spawn(move || {
        if let Some(dir) = app_data_dir(&app) {
            if let Err(e) = pty_client::ensure_daemon(&dir) {
                eprintln!("ptyd startup: {e}");
                return;
            }
        }
        start_daemon_subscriber(app);
    });
}

/// Forward daemon events into the app exactly as if the sessions were local:
/// the same `TauriSink` the in-process host uses. Reconnects with a small
/// backoff for as long as the toggle stays on.
fn start_daemon_subscriber(app: tauri::AppHandle) {
    if app
        .state::<DaemonBridge>()
        .subscriber_running
        .swap(true, Ordering::SeqCst)
    {
        return;
    }
    std::thread::spawn(move || {
        let sink = TauriSink { app: app.clone() };
        loop {
            if !daemon_enabled(&app) {
                std::thread::sleep(std::time::Duration::from_secs(5));
                continue;
            }
            let Some(dir) = app_data_dir(&app) else {
                break;
            };
            if let Ok(mut reader) = pty_client::subscribe(&dir) {
                loop {
                    let line = match crate::pty_wire::read_line_capped(&mut reader) {
                        Ok(Some(line)) => line,
                        Ok(None) | Err(_) => break,
                    };
                    if line.trim().is_empty() {
                        continue;
                    }
                    match serde_json::from_str::<DaemonEvent>(&line) {
                        Ok(DaemonEvent::Chunk {
                            session_id,
                            data,
                            seq,
                        }) => sink.chunk(&session_id, &data, seq),
                        Ok(DaemonEvent::Exit {
                            session_id,
                            outcome,
                        }) => sink.exit(&session_id, &outcome),
                        Ok(DaemonEvent::ExternalId {
                            session_id,
                            external_id,
                        }) => sink.external_id(&session_id, &external_id),
                        Ok(DaemonEvent::Chat { .. } | DaemonEvent::ChatOperation { .. } | DaemonEvent::CoordinationChanged { .. }) => {},
                        Err(_) => {}
                    }
                }
            }
            // Stream ended (daemon idle-exited or restarted) — retry shortly.
            std::thread::sleep(std::time::Duration::from_secs(3));
        }
    });
}

/// One round-trip to `ptyd`, or `None` when there is no daemon to ask.
///
/// Every command below had its own copy of this preamble — find the app data
/// dir, send, match the response — which is how the account switch guard ended
/// up being the one operation that never asked the daemon at all. One helper
/// means the "is there a daemon?" question is answered in a single place, and it
/// is the single place a `cfg(not(unix))` stub would go.
///
/// **This never consults the persistent-sessions toggle, and that is the rule.**
/// Turning persistence off routes *new spawns* in-process; it does not evict
/// what the daemon is already hosting, because those sessions are the user's
/// work. So every other operation — the listings, the liveness checks, and the
/// lifecycle ops — has to keep asking, or a running session becomes invisible.
///
/// There used to be two helpers here, a toggle-gated `ask_daemon` and an
/// `ask_daemon_regardless`, with each call site picking one by name. The rule
/// then drifted, because it was enforced by nothing but that choice:
/// `ReuseOrCd`, `Write` and `Snapshot` were all on the gated path. With the
/// toggle off and a session still hosted by the daemon, it showed on the Live
/// strip and could be stopped and resized, but **typing into it was silently
/// dropped** (the local write returned `false`, the daemon was never asked, and
/// the command still returned `Ok`), and its snapshot fell through to the disk
/// log with `seq: 0`, so reattach repainted history with no dedup high-water
/// mark. `ReuseOrCd` was worse than cosmetic: skipping the daemon there spawns
/// a *second* CLI for a session id the daemon already runs.
///
/// The toggle has exactly one consumer, `delegate_pty_spawn` — the one place
/// the rule says it belongs. `ask_daemon_gate_is_not_toggled` pins that.
///
/// `None` is deliberately indistinguishable from "the daemon doesn't have it":
/// every caller's fallback is the in-process host, which is also what should
/// happen when the daemon is off, unreachable, or mid-restart.
fn ask_daemon(app: &tauri::AppHandle, request: &DaemonRequest) -> Option<DaemonResponse> {
    let dir = app_data_dir(app)?;
    pty_client::request(&dir, request).ok()
}

/// Live sessions the daemon is hosting (empty when unreachable) — for merged
/// live/recent listings and the account-switch guard.
fn daemon_live_rows(app: &tauri::AppHandle) -> Vec<LiveSessionRow> {
    // Through the interface, so `LiveRows` has one speaker. The merge itself
    // stays asymmetric (in-process wins a collision), which is why this returns
    // the daemon's rows rather than walking both hosts.
    DaemonHost { app }.live_rows()
}

// ── Two-host policies ────────────────────────────────────────────────────────
// A delegate session lives in exactly one of two hosts, and every read has to
// answer for both. These are the merge rules, pulled out of the commands so
// they can be stated once and tested without an `AppHandle` — the commands
// above are Tauri glue and stay untestable until the hosts are a trait, but
// the *rules* don't have to be.

/// Both hosts' live rows, in-process first. On an id collision the in-process
/// row wins: spawn checks both hosts before starting, so a duplicate means the
/// daemon is reporting a stale row for a session we ourselves now hold.
fn merge_live_rows(local: Vec<LiveSessionRow>, daemon: Vec<LiveSessionRow>) -> Vec<LiveSessionRow> {
    let local_ids: HashSet<&str> = local.iter().map(|r| r.session_id.as_str()).collect();
    let extra: Vec<LiveSessionRow> = daemon
        .into_iter()
        .filter(|r| !local_ids.contains(r.session_id.as_str()))
        .collect();
    let mut rows = local;
    rows.extend(extra);
    rows
}

/// Every id live *anywhere*. "Recent" means persisted but not in here — a
/// session still running in the daemon must never be offered as a reopen.
fn all_live_ids(local: HashSet<String>, daemon: &[LiveSessionRow]) -> HashSet<String> {
    let mut live = local;
    live.extend(daemon.iter().map(|r| r.session_id.clone()));
    live
}

/// Is any session for `provider` live, given the in-process answer and the
/// daemon's rows? Either host counts — see `provider_has_live_session`.
fn provider_is_live(local_has: bool, daemon: &[LiveSessionRow], provider: &str) -> bool {
    local_has || daemon.iter().any(|row| row.provider == provider)
}

/// The AI-panel conversation id inside a PTY session id.
///
/// Session ids are `{convoId}:{provider}`. That format is composed in the
/// frontend and taken apart here, with no shared constructor — so this is the
/// one place the decomposition is written, and the fallback is explicit:
/// an id that doesn't carry the expected suffix is returned whole rather than
/// silently truncated.
fn convo_id_for(session_id: &str, provider: &str) -> String {
    session_id
        .strip_suffix(&format!(":{provider}"))
        .unwrap_or(session_id)
        .to_string()
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
    enabled: bool,
    reachable: bool,
    version: Option<String>,
    live_sessions: usize,
}

#[tauri::command]
pub fn delegate_daemon_status(app: tauri::AppHandle) -> DaemonStatus {
    let enabled = daemon_enabled(&app);
    match ask_daemon(&app, &DaemonRequest::Ping) {
        Some(DaemonResponse::Pong { version, .. }) => DaemonStatus {
            enabled,
            reachable: true,
            version: Some(version),
            live_sessions: daemon_live_rows(&app).len(),
        },
        _ => DaemonStatus {
            enabled,
            reachable: false,
            version: None,
            live_sessions: 0,
        },
    }
}

#[tauri::command]
pub fn delegate_daemon_set_enabled(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    app.state::<DaemonBridge>()
        .enabled
        .store(enabled, Ordering::Relaxed);
    if let Some(path) = ptyd_config_path(&app) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let json =
            serde_json::to_string_pretty(&PtydConfig { enabled }).map_err(|e| e.to_string())?;
        crate::durable::write_atomic(&path, json.as_bytes())?;
    }
    if enabled {
        let dir = app_data_dir(&app).ok_or("no app data dir")?;
        pty_client::ensure_daemon(&dir)?;
        start_daemon_subscriber(app);
    }
    // Disabling routes NEW spawns in-process. The daemon keeps hosting what
    // it already has (its sessions are the user's work) and idle-exits once
    // they finish; the subscriber thread keeps draining until then.
    Ok(())
}

/// One native shell.
pub struct Shell {
    /// Queue to the thread that owns the PTY master's writer. `pty_write`
    /// sends into it from an async command, so a child that stops reading
    /// back-pressures the sender instead of blocking the window's main thread.
    writer: ShellWriter,
    /// Kept so the shell can be told the real viewport size. Without it the
    /// PTY stays at its spawn-time geometry forever and every wrap — pagers,
    /// `git log`, any TUI — happens at the wrong column. Delegate sessions
    /// already do this (`delegate_pty_resize`); the native shell didn't,
    /// which only became visible once the terminal could fill a whole view.
    master: Box<dyn portable_pty::MasterPty + Send>,
    cwd: Option<String>,
    resume_token: Option<String>,
    resume_owner: Option<(u32, u64)>,
}

/// The native shells, keyed by the terminal tab that owns each one. The
/// frontend mints the ids and is the authority on which exist; Rust keeps them
/// running across panel remounts and layout changes (the workbench drawer and
/// Focus's dock attach to the same sessions, never to copies).
#[derive(Default)]
pub struct PtyState {
    pub shells: Mutex<HashMap<String, Shell>>,
}

// ── The two hosts, behind one interface ──────────────────────────────────────
// A delegate session lives in exactly one host: this process, or `ptyd`. There
// was no interface between them — `SessionHost` is a struct, the daemon's
// `Request` enum was a second hand-written copy of its method list, and every
// command picked a host by hand. That is how `Recent` ended up served but never
// sent, and how the toggle rule drifted onto `Write` and `Snapshot`.
//
// Spawn is here too, but it walks differently: it is the ONE operation that
// consults the persistence toggle (see `spawn_order`), and a host refusing to
// spawn falls through to the next instead of ending the walk.

/// What both session hosts can answer for a session id.
///
/// Every method must no-op (or report "not mine") for an id the host doesn't
/// hold — that is what makes the ordered walks below safe.
trait SessionHosting {
    /// Launch the CLI described by `spec` in this host. Unlike the id-keyed
    /// operations there is no "not mine": a host either starts the session or
    /// errors. Which hosts are even offered — and in what order — is
    /// [`spawn_order`]'s decision, not this method's.
    fn spawn(&self, spec: &SpawnSpec) -> Result<(), String>;
    /// Reuse a live session, `cd`-ing it if the workspace moved. `Ok(false)`
    /// means "not mine".
    fn reuse_or_cd(&self, id: &str, cwd: Option<&str>) -> Result<bool, String>;
    /// `Ok(false)` means "not mine" — never "dropped it".
    fn write(&self, id: &str, data: &str) -> Result<bool, String>;
    fn resize(&self, id: &str, rows: u16, cols: u16);
    fn stop(&self, id: &str);
    /// A snapshot **only** from the host that has the session live, because its
    /// ring carries the authoritative `seq` for the dedup handshake. `None`
    /// means "not mine"; the caller falls back to the shared disk log.
    fn live_snapshot(&self, id: &str) -> Option<DelegatePtySnapshot>;
    fn live_rows(&self) -> Vec<LiveSessionRow>;
}

struct LocalHost<'a> {
    app: &'a tauri::AppHandle,
    host: &'a SessionHost,
}

impl SessionHosting for LocalHost<'_> {
    fn spawn(&self, spec: &SpawnSpec) -> Result<(), String> {
        self.host.spawn(
            spec.clone(),
            scrollback_dir(self.app),
            Arc::new(TauriSink {
                app: self.app.clone(),
            }),
        )
    }
    fn reuse_or_cd(&self, id: &str, cwd: Option<&str>) -> Result<bool, String> {
        self.host.reuse_or_cd(id, cwd)
    }
    fn write(&self, id: &str, data: &str) -> Result<bool, String> {
        self.host.write(id, data)
    }
    fn resize(&self, id: &str, rows: u16, cols: u16) {
        let _ = self.host.resize(id, rows, cols);
    }
    fn stop(&self, id: &str) {
        self.host.stop(id);
    }
    fn live_snapshot(&self, id: &str) -> Option<DelegatePtySnapshot> {
        // `SessionHost::snapshot` also serves dead sessions from disk, so ask
        // about liveness first rather than reading its result.
        self.host
            .live_ids()
            .contains(id)
            .then(|| self.host.snapshot(id, None))
    }
    fn live_rows(&self) -> Vec<LiveSessionRow> {
        self.host.live_rows()
    }
}

struct DaemonHost<'a> {
    app: &'a tauri::AppHandle,
}

impl SessionHosting for DaemonHost<'_> {
    fn spawn(&self, spec: &SpawnSpec) -> Result<(), String> {
        // A daemon-hosted CLI survives an app restart. `ensure_daemon` rather
        // than `ask_daemon`: spawn is the operation that brings the daemon up
        // on demand — every other operation only asks whoever is already
        // there.
        let dir = app_data_dir(self.app).ok_or_else(|| "no app data dir".to_string())?;
        pty_client::ensure_daemon(&dir)?;
        match pty_client::request(
            &dir,
            &DaemonRequest::Spawn {
                session_id: spec.session_id.clone(),
                provider: spec.provider.clone(),
                cwd: spec.cwd.clone(),
                command: spec.command.clone(),
                env: spec.env.clone(),
                task: spec.task.clone(),
                model: spec.model.clone(),
                resume_session_id: spec.resume_session_id.clone(),
                mission_link: spec.mission_link.clone(),
                detect_session_id: spec.detect_session_id,
                coord_secret_sha256: spec.coord_secret_sha256.clone(),
            },
        )? {
            DaemonResponse::Ok => {
                // Its events must reach the webview like a local session's do.
                start_daemon_subscriber(self.app.clone());
                Ok(())
            }
            DaemonResponse::Err { message } => Err(message),
            _ => Err("unexpected daemon response to spawn".to_string()),
        }
    }
    fn reuse_or_cd(&self, id: &str, cwd: Option<&str>) -> Result<bool, String> {
        match ask_daemon(
            self.app,
            &DaemonRequest::ReuseOrCd {
                session_id: id.to_string(),
                cwd: cwd.map(|c| c.to_string()),
            },
        ) {
            Some(DaemonResponse::Reused { reused }) => Ok(reused),
            _ => Ok(false),
        }
    }
    fn write(&self, id: &str, data: &str) -> Result<bool, String> {
        match ask_daemon(
            self.app,
            &DaemonRequest::Write {
                session_id: id.to_string(),
                data: data.to_string(),
            },
        ) {
            Some(DaemonResponse::Wrote { wrote }) => Ok(wrote),
            _ => Ok(false),
        }
    }
    fn resize(&self, id: &str, rows: u16, cols: u16) {
        ask_daemon(
            self.app,
            &DaemonRequest::Resize {
                session_id: id.to_string(),
                rows,
                cols,
            },
        );
    }
    fn stop(&self, id: &str) {
        ask_daemon(
            self.app,
            &DaemonRequest::Stop {
                session_id: id.to_string(),
            },
        );
    }
    fn live_snapshot(&self, id: &str) -> Option<DelegatePtySnapshot> {
        match ask_daemon(
            self.app,
            &DaemonRequest::Snapshot {
                session_id: id.to_string(),
            },
        ) {
            Some(DaemonResponse::Snapshot(snap)) if snap.live => Some(snap),
            _ => None,
        }
    }
    fn live_rows(&self) -> Vec<LiveSessionRow> {
        match ask_daemon(self.app, &DaemonRequest::LiveRows) {
            Some(DaemonResponse::LiveRows { rows }) => rows,
            _ => Vec::new(),
        }
    }
}

/// Both hosts, in the order every operation must consult them: **in-process
/// first**. It may hold sessions that pre-date the daemon toggle, and a session
/// it holds is definitively not the daemon's.
fn both_hosts<'a>(
    app: &'a tauri::AppHandle,
    local: &'a SessionHost,
) -> [Box<dyn SessionHosting + 'a>; 2] {
    [
        Box::new(LocalHost { app, host: local }),
        Box::new(DaemonHost { app }),
    ]
}

/// Which hosts a FRESH spawn may use, in order. **Spawn is the one
/// toggle-gated operation** (see `ask_daemon` for why everything else must
/// keep asking): with persistent sessions on, the daemon comes first so the
/// CLI survives an app restart; with it off, the daemon is never offered a
/// new session — what it already hosts stays reachable through the ungated
/// operations above.
///
/// Generic so the rule is testable with fakes; production passes the two
/// boxed hosts.
fn spawn_order<H>(daemon_on: bool, local: H, daemon: H) -> Vec<H> {
    if daemon_on {
        vec![daemon, local]
    } else {
        vec![local]
    }
}

/// Spawn on the first host that accepts. A refusal from any host but the last
/// falls through with a note — the user's task always starts; only persistence
/// is lost. Mirrors `first_host_that_claims`, except spawn has no "not mine":
/// only success, or an error worth falling back on.
fn first_host_that_spawns(
    hosts: &[Box<dyn SessionHosting + '_>],
    spec: &SpawnSpec,
) -> Result<(), String> {
    let last = hosts.len().saturating_sub(1);
    for (i, host) in hosts.iter().enumerate() {
        match host.spawn(spec) {
            Ok(()) => return Ok(()),
            Err(e) if i < last => {
                eprintln!("delegate spawn failed, falling back to the next host: {e}")
            }
            Err(e) => return Err(e),
        }
    }
    Err("no session host available to spawn".to_string())
}

/// Hand the operation to each host in order and stop at the first that claims
/// the session. An error from a host is the caller's error — "not mine" is
/// `Ok(false)`, never an `Err`.
fn first_host_that_claims<'a>(
    app: &'a tauri::AppHandle,
    local: &'a SessionHost,
    mut op: impl FnMut(&dyn SessionHosting) -> Result<bool, String>,
) -> Result<bool, String> {
    for host in both_hosts(app, local) {
        if op(host.as_ref())? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// For operations where a host that doesn't hold the id simply does nothing, so
/// there is no ownership question to answer: tell both.
fn tell_every_host<'a>(
    app: &'a tauri::AppHandle,
    local: &'a SessionHost,
    mut op: impl FnMut(&dyn SessionHosting),
) {
    for host in both_hosts(app, local) {
        op(host.as_ref());
    }
}

/// Is a delegate PTY for `provider` live in **either** host?
///
/// Account switching refuses to swap a CLI's credentials while one of its
/// sessions is running, because the CLI refreshes its token and writes back to
/// the store being replaced. That guard used to ask only the in-process
/// `SessionHost`, so a `ptyd`-hosted session — the whole point of which is to
/// outlive the app — sailed straight through it. Every other operation in this
/// file already unions the two hosts; this was the one that didn't.
///
/// Only covers Klide-spawned PTYs either way: a CLI the user started in their
/// own terminal is invisible to us.
pub(crate) fn provider_has_live_session(app: &tauri::AppHandle, provider: &str) -> bool {
    let local = app
        .state::<SessionHost>()
        .has_live_session(provider);
    provider_is_live(local, &daemon_live_rows(app), provider)
}

/// Is this exact session live in **either** host?
pub(crate) fn delegate_session_is_live(app: &tauri::AppHandle, session_id: &str) -> bool {
    app.state::<SessionHost>().live_ids().contains(session_id)
        || daemon_live_rows(app)
            .iter()
            .any(|row| row.session_id == session_id)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DelegateAttemptRecovery {
    Live,
    Settled(PtyExitOutcome),
    Missing,
}

/// Durable recovery evidence for a Mission-linked Delegate attempt. A live
/// session may be hosted in-process or by `ptyd`; a settled outcome comes from
/// the write-through scrollback metadata. Anything else is ambiguous and must
/// become an interrupted attempt rather than being replayed.
pub(crate) fn delegate_attempt_recovery(
    app: &tauri::AppHandle,
    session_id: &str,
) -> DelegateAttemptRecovery {
    if delegate_session_is_live(app, session_id) {
        return DelegateAttemptRecovery::Live;
    }
    scrollback_dir(app)
        .and_then(|dir| pty_host::read_scrollback_meta(&dir, session_id))
        .and_then(|meta| meta.exit_outcome)
        .map(DelegateAttemptRecovery::Settled)
        .unwrap_or(DelegateAttemptRecovery::Missing)
}

/// Translate the hosting vocabulary into the historical board's wire status.
/// A completed live turn remains available in the green Live strip, while its
/// transcript row is settled. Only a real blocked hook becomes board
/// `waiting`, whose established meaning is "cannot proceed without you".
fn historical_board_status(
    live: bool,
    hook: Option<crate::delegate::status::AgentStatus>,
    outcome: Option<&PtyExitOutcome>,
) -> &'static str {
    if live {
        return match hook {
            Some(crate::delegate::status::AgentStatus::Blocked) => "waiting",
            Some(crate::delegate::status::AgentStatus::Waiting) => "done",
            Some(crate::delegate::status::AgentStatus::Working) | None => "running",
        };
    }
    match outcome {
        Some(outcome) if outcome.exit_code != 0 && !outcome.stop_requested => "error",
        _ => "done",
    }
}

/// Provider transcript id → authoritative status for sessions Klide hosted.
///
/// The adapter parsers still cover CLI sessions launched in another terminal.
/// For Klide-owned PTYs this index wins: live hook state distinguishes blocked
/// from working, and durable exit metadata settles the row immediately instead
/// of waiting for a transcript-mtime timeout. Multiple PTYs may have resumed
/// the same CLI thread; the newest spawn is the relevant one.
pub(crate) fn historical_delegate_statuses(
    app: &tauri::AppHandle,
) -> HashMap<(String, String), String> {
    let Some(dir) = scrollback_dir(app) else {
        return HashMap::new();
    };
    let daemon = daemon_live_rows(app);
    let live_ids = all_live_ids(app.state::<SessionHost>().live_ids(), &daemon);
    let hooks = app
        .state::<crate::delegate::status::DelegateStatusState>()
        .statuses
        .lock()
        .unwrap()
        .clone();
    let mut newest: HashMap<(String, String), (i64, String)> = HashMap::new();
    for meta in pty_host::scan_scrollback_metas(&dir) {
        let Some(external_id) = meta
            .resume_session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        let status = historical_board_status(
            live_ids.contains(&meta.session_id),
            hooks.get(&meta.session_id).map(|(status, _)| *status),
            meta.exit_outcome.as_ref(),
        )
        .to_string();
        let key = (meta.provider.clone(), external_id.to_string());
        match newest.get(&key) {
            Some((started_ms, _)) if *started_ms > meta.started_ms => {}
            _ => {
                newest.insert(key, (meta.started_ms, status));
            }
        }
    }
    newest
        .into_iter()
        .map(|(key, (_, status))| (key, status))
        .collect()
}

fn scrollback_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|d| d.join("delegate-scrollback"))
}

/// The app-process event sink: forwards host events to the webview and keeps
/// app-side state (hook statuses, run mappings) in step with session life.
struct TauriSink {
    app: tauri::AppHandle,
}

impl PtyEventSink for TauriSink {
    fn chunk(&self, session_id: &str, data: &str, seq: u64) {
        let _ = self.app.emit(
            "delegate-pty:data",
            DelegatePtyChunk {
                session_id: session_id.to_string(),
                data: data.to_string(),
                seq,
            },
        );
    }

    fn exit(&self, session_id: &str, outcome: &PtyExitOutcome) {
        // Settle the coordination Run (done / failed / cancelled) and drop the
        // session's bridge identity — a dead PTY acts as nobody.
        if let Err(error) = crate::coordination_bridge::settle_delegate(
            self.app.state::<crate::coordination::CoordinationStoreState>().inner(),
            &bridge_hooks(&self.app),
            self.app.state::<crate::coordination_bridge::CoordinationBridgeState>().inner(),
            session_id,
            outcome.exit_code,
            outcome.stop_requested,
        ) {
            eprintln!("coordination could not settle Delegate {session_id}: {error}");
        }
        // Revoke the session's bridge secret with its binding: a child that
        // somehow outlived its PTY has nothing left to present.
        if let Some(path) = session_secret_path(&self.app, session_id) {
            let _ = std::fs::remove_file(path);
        }
        // Forget its hook status and tell the frontend so boards can flip the
        // run from running → done.
        self.app
            .state::<crate::delegate::status::DelegateStatusState>()
            .statuses
            .lock()
            .unwrap()
            .remove(session_id);
        let _ = self.app.emit(
            "delegate-pty:exit",
            DelegatePtyExit {
                session_id: session_id.to_string(),
                outcome: outcome.clone(),
            },
        );
        if let Some(dir) = scrollback_dir(&self.app) {
            if let Some(meta) = pty_host::read_scrollback_meta(&dir, session_id) {
                if let Err(error) =
                    crate::missions::record_linked_delegate_attempt_settlement(&self.app, &meta)
                {
                    eprintln!("mission could not record Delegate settlement: {error}");
                }
            }
        }
    }

    fn external_id(&self, session_id: &str, external_id: &str) {
        let _ = set_delegate_external_id(&self.app, session_id, external_id);
    }
}

/// One chunk of shell output, tagged with the session it came from. Every
/// terminal pane listens to `pty:data` and keeps only its own id.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyChunk {
    id: String,
    chunk: String,
}

/// What a terminal tab should call itself: the foreground process, or the empty
/// string when the shell itself is in the foreground (nothing is running).
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyTitle {
    id: String,
    title: String,
}

/// The command name for a pid, via `ps`. `comm` rather than the full argv on
/// purpose: argv for anything launched through a wrapper is a path salad
/// (`npm run dev` really is `node .../npm-cli.js run dev`), and a tab is one
/// word wide. Login shells report as `-zsh`, hence the leading dash trim.
#[cfg(unix)]
fn process_name(pid: i32) -> Option<String> {
    let out = std::process::Command::new("ps")
        .args(["-o", "comm=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let name = raw
        .rsplit('/')
        .next()
        .unwrap_or(&raw)
        .trim_start_matches('-')
        .to_string();
    if name.is_empty() {
        None
    } else {
        Some(name)
    }
}

/// Watch which process holds the terminal's foreground process group and report
/// it as the tab's title. Polling is the only way to know this — a shell doesn't
/// announce what it launched — but it's cheap here: the pgid is read straight
/// from the tty, and `ps` only runs when that pgid actually changes. The thread
/// retires as soon as its shell leaves the map.
///
/// Unix only: a Windows console has no foreground process group to read, so
/// there the tab keeps its own name.
#[cfg(not(unix))]
fn watch_shell_title(_app: tauri::AppHandle, _id: String, _shell_pid: Option<u32>) {}

#[cfg(unix)]
fn watch_shell_title(app: tauri::AppHandle, id: String, shell_pid: Option<u32>) {
    std::thread::spawn(move || {
        let mut last_pgid: Option<i32> = None;
        let mut last_title: Option<String> = None;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(1200));
            let Some(state) = app.try_state::<PtyState>() else {
                return;
            };
            let pgid = {
                let shells = state.shells.lock().unwrap();
                match shells.get(&id) {
                    Some(shell) => shell.master.process_group_leader(),
                    // Closed — nothing left to title.
                    None => return,
                }
            };
            if pgid == last_pgid {
                continue;
            }
            last_pgid = pgid;
            // The shell in its own foreground means the prompt is idle.
            let title = match pgid {
                Some(pid) if Some(pid as u32) != shell_pid => process_name(pid).unwrap_or_default(),
                _ => String::new(),
            };
            if last_title.as_deref() == Some(title.as_str()) {
                continue;
            }
            last_title = Some(title.clone());
            let _ = app.emit(
                "pty:title",
                PtyTitle {
                    id: id.clone(),
                    title,
                },
            );
        }
    });
}

fn resume_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app).ok_or("App data directory unavailable")?.join("terminal-resume"))
}

#[tauri::command]
pub async fn pty_resume_list(app: tauri::AppHandle) -> Result<Option<Vec<ResumeRecord>>, String> {
    if !terminal_resume::enabled() {
        return Ok(None);
    }
    crate::blocking::run(move || {
        let records = terminal_resume::list(&resume_dir(&app)?);
        let state = app.state::<PtyState>();
        let shells = state.shells.lock().unwrap();
        Ok(Some(records.into_iter()
            .filter(|record| !shells.contains_key(&record.id))
            .collect()))
    }).await
}

/// Only authenticated reports from a live local shell can change its record.
#[tauri::command]
pub async fn pty_resume_report(app: tauri::AppHandle, id: String, body: String) -> Result<(), String> {
    crate::blocking::run(move || apply_resume_report(&app, id, &body)).await
}

fn apply_resume_report(app: &tauri::AppHandle, id: String, body: &str) -> Result<(), String> {
    let state = app.state::<PtyState>();
    let mut shells = state.shells.lock().unwrap();
    let Some(shell) = shells.get_mut(&id) else { return Ok(()) };
    let Some(token) = shell.resume_token.as_deref() else { return Ok(()) };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map_err(|err| err.to_string())?.as_secs();
    let Some(report) = terminal_resume::parse(body, token, now) else { return Ok(()) };
    let same_owner = shell.resume_owner.filter(|(pid, _)| *pid == report.pid);
    if same_owner.is_some_and(|(_, time)| time > report.time) {
        return Ok(());
    }

    let dir = resume_dir(app)?;
    if let Some((session_id, cwd)) = report.session {
        #[cfg(unix)]
        {
            // A foreground-group member can report even when its launcher
            // (for example uv) is the group leader.
            let Ok(pid) = i32::try_from(report.pid) else { return Ok(()) };
            let pgid = unsafe { libc::getpgid(pid) };
            // The program may have exited between emitting and processing the
            // report. A known owner can still update or clear its record.
            if same_owner.is_none() && (pgid <= 0 || Some(pgid) != shell.master.process_group_leader()) {
                return Ok(());
            }
        }
        let cwd = cwd.or_else(|| shell.cwd.as_deref().map(PathBuf::from))
            .or_else(|| std::env::current_dir().ok()).ok_or("Terminal directory unavailable")?;
        terminal_resume::write(&dir, &ResumeRecord { id, session_id, cwd, reported_at: report.time })?;
    } else if same_owner.is_some() {
        terminal_resume::remove(&dir, &id)?;
    } else {
        return Ok(());
    }
    shell.resume_owner = Some((report.pid, report.time));
    Ok(())
}

/// Start or reattach an ordinary shell.
#[tauri::command]
pub fn pty_spawn(
    app: tauri::AppHandle,
    id: String,
    workspace_root: Option<String>,
    rows: Option<u16>,
    cols: Option<u16>,
) -> Result<(), String> {
    spawn_terminal(app, id, workspace_root, rows, cols, None)
}

/// Resume may have to resolve Vibe through the user's login shell. Do that
/// off the UI thread and before taking the shared PTY lock.
#[tauri::command]
pub async fn pty_restore(
    app: tauri::AppHandle,
    id: String,
    rows: Option<u16>,
    cols: Option<u16>,
) -> Result<(), String> {
    crate::blocking::run(move || {
        if !terminal_resume::enabled() {
            return Err("Terminal resume is unavailable for this account".into());
        }
        let state = app.state::<PtyState>();
        if state.shells.lock().unwrap().contains_key(&id) {
            return Ok(());
        }
        let executable = crate::cli::resolve_command("vibe")?;
        spawn_terminal(app, id, None, rows, cols, Some(executable))
    }).await
}

/// A pane remount attaches to the existing PTY. The ordinary shell can
/// follow the workspace while a restored program keeps its saved directory.
fn spawn_terminal(
    app: tauri::AppHandle,
    id: String,
    workspace_root: Option<String>,
    rows: Option<u16>,
    cols: Option<u16>,
    restore_binary: Option<String>,
) -> Result<(), String> {
    let restore = restore_binary.is_some();
    let state = app.state::<PtyState>();
    let cwd = workspace_root
        .filter(|path| !path.trim().is_empty())
        .map(|path| {
            let dir = std::path::Path::new(&path);
            if dir.is_dir() {
                Ok(path)
            } else {
                Err(format!("Terminal cwd is not a directory: {path}"))
            }
        })
        .transpose()?;

    let mut shells = state.shells.lock().unwrap();
    if let Some(shell) = shells.get_mut(&id) {
        if !restore && cwd.is_some() && shell.cwd != cwd {
            let command = format!("cd {}\n", shell_quote(cwd.as_deref().unwrap()));
            // A full queue or a dead writer only means the cd didn't go out:
            // the shell itself is running, so this is never a start failure.
            match shell.writer.try_queue(command.into_bytes()) {
                Ok(()) => shell.cwd = cwd,
                Err(error) => eprintln!("[pty] {id}: couldn't change the terminal's directory: {error}"),
            }
        }
        return Ok(());
    }

    let resume = if restore {
        let dir = resume_dir(&app)?;
        let record = terminal_resume::read(&dir, &id).ok_or("The saved terminal session is no longer available")?;
        if !record.cwd.is_dir() {
            return Err("The saved working directory no longer exists".into());
        }
        Some((dir, record))
    } else {
        None
    };

    let pty_system = native_pty_system();
    let pair = pty_system
        // Spawn at the caller's real viewport when it knows it — the shell reads
        // the geometry once at startup, so guessing 30x100 and correcting after
        // makes the first prompt (and anything printed before the first resize)
        // wrap at the wrong column.
        .openpty(PtySize {
            rows: rows.filter(|r| *r > 0).unwrap_or(30),
            cols: cols.filter(|c| *c > 0).unwrap_or(100),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;

    let mut cmd = if let (Some(executable), Some((_, record))) = (restore_binary, &resume) {
        let mut command = CommandBuilder::new(executable);
        command.arg("--resume");
        command.arg(&record.session_id);
        command.cwd(&record.cwd);
        command
    } else {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let mut command = CommandBuilder::new(shell);
        if let Some(path) = cwd.as_deref() {
            command.cwd(path);
        }
        command
    };
    cmd.env_remove(terminal_resume::TOKEN_ENV);
    let resume_token = terminal_resume::new_token();
    if let Some(token) = resume_token.as_deref() {
        cmd.env(terminal_resume::TOKEN_ENV, token);
    }

    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = ShellWriter::spawn(pair.master.take_writer().map_err(|e| e.to_string())?);
    if let Some((dir, record)) = &resume {
        terminal_resume::remove(dir, &record.id)?;
    }
    let mut child = match pair.slave.spawn_command(cmd) {
        Ok(child) => child,
        Err(err) => {
            if let Some((dir, record)) = &resume {
                terminal_resume::write(dir, record)?;
            }
            return Err(err.to_string());
        }
    };
    drop(pair.slave);
    let shell_pid = child.process_id();

    shells.insert(id.clone(), Shell {
        writer,
        master: pair.master,
        cwd: resume.as_ref().and_then(|(_, record)| record.cwd.to_str().map(str::to_owned)).or(cwd),
        resume_token,
        resume_owner: None,
    });
    drop(shells);

    if !restore {
        watch_shell_title(app.clone(), id.clone(), shell_pid);
    }

    std::thread::spawn(move || {
        // Rate-limit output events: dense output (`cat big.log`, a compiler
        // spew, a TUI redraw storm) would cross the IPC boundary once per
        // read and flood the webview. The reader never sleeps — it hands
        // chunks to a coalescer that emits at most once per frame
        // (`spawn_pty_coalescer`), so throughput is untouched and a lone
        // keystroke echo still goes out at once.
        let mut buf = [0u8; 65536];
        let mut framer = crate::pty_frame::Utf8Framer::new();
        let (tx, emitter) = spawn_pty_coalescer({
            let app = app.clone();
            let id = id.clone();
            move |chunk| {
                let _ = app.emit("pty:data", PtyChunk { id: id.clone(), chunk });
            }
        });
        loop {
            let (chunk, eof) = match reader.read(&mut buf) {
                Ok(0) | Err(_) => (framer.finish(), true),
                Ok(n) => (framer.push(&buf[..n]), false),
            };
            // An empty chunk: either the child is gone, or this read ended
            // inside a character and the whole of it is still pending.
            if !chunk.is_empty() && tx.send(chunk).is_err() {
                break;
            }
            if eof {
                break;
            }
        }
        // Every byte reaches the UI before the exit event does.
        drop(tx);
        let _ = emitter.join();
        let normal_exit = child.wait().is_ok_and(|status| status.signal().is_none());
        // The shell is gone (`exit`, or the user killed it). Drop it so the id
        // is free to spawn again, and tell the UI so the tab can close itself
        // instead of sitting there dead.
        if let Some(state) = app.try_state::<PtyState>() {
            let mut shells = state.shells.lock().unwrap();
            if shells.remove(&id).is_some() && normal_exit {
                if let Ok(dir) = resume_dir(&app) {
                    let _ = terminal_resume::remove(&dir, &id);
                }
            }
        }
        let _ = app.emit("pty:exit", id);
    });

    Ok(())
}

/// One frame: the shortest gap between two `pty:data` emits of one session.
const PTY_EMIT_FRAME: std::time::Duration = std::time::Duration::from_millis(16);
/// A batch this big goes out without waiting for the frame to end.
const PTY_EMIT_MAX: usize = 256 * 1024;

/// Coalesce a PTY reader's chunks into at most one emit per frame without ever
/// slowing the reader. The first chunk after a quiet frame is emitted at once
/// (a keystroke echo never waits); chunks that arrive within a frame of the
/// last emit are gathered and sent together when it ends. The bounded channel
/// is the only backpressure — if the webview falls far behind, the reader
/// blocks on `send`, exactly as the shell would on a full PTY. Dropping the
/// sender flushes what is pending and ends the thread; join it before
/// announcing exit so no output trails the exit event.
fn spawn_pty_coalescer(
    mut emit: impl FnMut(String) + Send + 'static,
) -> (std::sync::mpsc::SyncSender<String>, std::thread::JoinHandle<()>) {
    use std::sync::mpsc::{sync_channel, RecvTimeoutError, TryRecvError};
    use std::time::Instant;
    let (tx, rx) = sync_channel::<String>(256);
    let handle = std::thread::spawn(move || {
        let mut last_emit = Instant::now() - PTY_EMIT_FRAME;
        loop {
            let Ok(mut batch) = rx.recv() else { break };
            let deadline = last_emit + PTY_EMIT_FRAME;
            let mut closed = false;
            while batch.len() < PTY_EMIT_MAX {
                match rx.try_recv() {
                    Ok(more) => batch.push_str(&more),
                    Err(TryRecvError::Disconnected) => { closed = true; break; }
                    Err(TryRecvError::Empty) => {
                        let now = Instant::now();
                        if now >= deadline { break; }
                        match rx.recv_timeout(deadline - now) {
                            Ok(more) => batch.push_str(&more),
                            Err(RecvTimeoutError::Timeout) => break,
                            Err(RecvTimeoutError::Disconnected) => { closed = true; break; }
                        }
                    }
                }
            }
            emit(batch);
            last_emit = Instant::now();
            if closed { break; }
        }
    });
    (tx, handle)
}

/// Tell one shell how big its window actually is. Per session now, so a split
/// no longer has two panes fighting over a single geometry.
#[tauri::command]
pub fn pty_resize(state: State<PtyState>, id: String, rows: u16, cols: u16) -> Result<(), String> {
    if rows == 0 || cols == 0 {
        return Ok(());
    }
    if let Some(shell) = state.shells.lock().unwrap().get(&id) {
        shell
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The sending half of a shell's writer thread. Writes land in order (one
/// FIFO queue per shell); the first write that fails is kept and returned by
/// the next `send`, so a broken PTY still answers with an error rather than
/// reading as delivered forever.
#[derive(Clone)]
struct ShellWriter {
    queue: tokio::sync::mpsc::Sender<Vec<u8>>,
    failed: Arc<Mutex<Option<String>>>,
}

impl ShellWriter {
    /// Room for a burst of keystrokes or one big paste split by the renderer.
    const QUEUE: usize = 256;

    fn spawn(mut writer: Box<dyn Write + Send>) -> Self {
        let (queue, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(Self::QUEUE);
        let failed = Arc::new(Mutex::new(None));
        let record = failed.clone();
        std::thread::spawn(move || {
            while let Some(bytes) = rx.blocking_recv() {
                if let Err(error) = writer.write_all(&bytes).and_then(|()| writer.flush()) {
                    *record.lock().unwrap() = Some(error.to_string());
                    break;
                }
            }
        });
        Self { queue, failed }
    }

    fn failure(&self) -> Option<String> {
        self.failed.lock().unwrap().clone()
    }

    fn closed(&self) -> String {
        self.failure().unwrap_or_else(|| "Terminal is closing".into())
    }

    /// Queue `bytes`, waiting while the queue is full.
    async fn send(&self, bytes: Vec<u8>) -> Result<(), String> {
        if let Some(error) = self.failure() {
            return Err(error);
        }
        self.queue.send(bytes).await.map_err(|_| self.closed())
    }

    /// Queue `bytes` without waiting; refused when the queue is full.
    fn try_queue(&self, bytes: Vec<u8>) -> Result<(), String> {
        if let Some(error) = self.failure() {
            return Err(error);
        }
        self.queue.try_send(bytes).map_err(|error| match error {
            tokio::sync::mpsc::error::TrySendError::Full(_) => "Terminal input is backed up".into(),
            tokio::sync::mpsc::error::TrySendError::Closed(_) => self.closed(),
        })
    }
}

/// Async so a child that stops reading its input can never hold the main
/// thread: the sender is cloned out of the lock and the write itself happens
/// on the shell's writer thread.
#[tauri::command]
pub async fn pty_write(state: State<'_, PtyState>, id: String, data: String) -> Result<(), String> {
    let writer = state.shells.lock().unwrap().get(&id).map(|shell| shell.writer.clone());
    match writer {
        Some(writer) => writer.send(data.into_bytes()).await,
        None => Ok(()),
    }
}

/// Interactive SSH setup uses the native PTY registry, so passwords and host
/// trust prompts stay in the terminal and are never stored by the renderer.
pub(crate) fn spawn_machine_setup(
    app: tauri::AppHandle, state: &PtyState, id: String,
    command: CommandBuilder, rows: u16, cols: u16,
) -> Result<(), String> {
    let mut shells = state.shells.lock().map_err(|_| "Terminal state unavailable")?;
    if shells.contains_key(&id) { return Ok(()); }
    let pair = native_pty_system().openpty(PtySize { rows: rows.max(1), cols: cols.max(1), pixel_width: 0, pixel_height: 0 }).map_err(|e| e.to_string())?;
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = ShellWriter::spawn(pair.master.take_writer().map_err(|e| e.to_string())?);
    let mut child = pair.slave.spawn_command(command).map_err(|e| e.to_string())?;
    crate::machine_setup::track(&id, child.clone_killer());
    drop(pair.slave);
    shells.insert(id.clone(), Shell { writer, master: pair.master, cwd: None, resume_token: None, resume_owner: None });
    drop(shells);
    std::thread::spawn(move || {
        // Same coalescing as the user-shell reader above.
        let mut bytes = [0u8; 65536];
        let mut framer = crate::pty_frame::Utf8Framer::new();
        let (tx, emitter) = spawn_pty_coalescer({
            let app = app.clone();
            let id = id.clone();
            move |chunk| {
                let _ = app.emit("pty:data", PtyChunk { id: id.clone(), chunk });
            }
        });
        loop {
            let (chunk, done) = match reader.read(&mut bytes) {
                Ok(0) | Err(_) => (framer.finish(), true),
                Ok(count) => (framer.push(&bytes[..count]), false),
            };
            if !chunk.is_empty() && tx.send(chunk).is_err() { break; }
            if done { break; }
        }
        drop(tx);
        let _ = emitter.join();
        let success = child.wait().is_ok_and(|status| status.success());
        crate::machine_setup::finished(&id);
        if let Some(state) = app.try_state::<PtyState>() { state.shells.lock().unwrap().remove(&id); }
        let _ = app.emit("machine-setup:exit", serde_json::json!({ "id": id, "success": success }));
        let _ = app.emit("pty:exit", id);
    });
    Ok(())
}

/// Close a terminal tab: drop the shell so its PTY hangs up and the child sees
/// EOF. The reader thread then emits `pty:exit` on its way out.
#[tauri::command]
pub async fn pty_close(app: tauri::AppHandle, id: String) -> Result<(), String> {
    // Serialize the close and record removal with restore so a concurrent
    // restore cannot consume a record for a terminal just closed.
    crate::blocking::run(move || {
        let state = app.state::<PtyState>();
        let mut shells = state.shells.lock().unwrap();
        shells.remove(&id);
        terminal_resume::remove(&resume_dir(&app)?, &id)
    }).await
}

#[tauri::command]
pub fn delegate_pty_spawn(
    app: tauri::AppHandle,
    host: State<SessionHost>,
    status_state: State<crate::delegate::status::DelegateStatusState>,
    session_id: String,
    provider: String,
    workspace_root: Option<String>,
    task: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    resume_session_id: Option<String>,
    parent_run_id: Option<String>,
    mission_id: Option<String>,
    mission_task_id: Option<String>,
    one_shot: Option<bool>,
    mission_root: Option<String>,
    machine_id: Option<String>,
    install: Option<bool>,
) -> Result<(), String> {
    let install = install.unwrap_or(false);
    let cwd = crate::pty_spawn::validated_cwd(workspace_root)?;
    let machine = match machine_id.as_deref().map(str::trim).filter(|id| !id.is_empty()) {
        Some(id) => Some(
            crate::machines::get(id)
                .ok_or_else(|| format!("No machine named {id} in ~/.klide/machines.json"))?,
        ),
        None => None,
    };

    // Record parent → child mapping so Mission Control can build the tree
    if let Some(parent_id) = parent_run_id.as_ref() {
        let _ = record_delegate_parent(&app, &session_id, parent_id, &provider);
    }

    // Spawn is idempotent per session id: a live session is reused (cd'ing it
    // when the workspace changed) instead of spawning a second CLI — wherever
    // it lives. In-process first (it may pre-date the daemon toggle), then
    // the daemon.
    if first_host_that_claims(&app, &host, |h| h.reuse_or_cd(&session_id, cwd.as_deref()))? {
        return Ok(());
    }

    // Status hooks (see delegate/status.rs): refresh the CLI's env-guarded
    // lifecycle hooks and hand this session its private callback URL through
    // the spec's env. Both warn-only — a delegate without status hooks still
    // runs, its status just falls back to the idle-timer heuristic. Custom
    // CLIs (no adapter) have no hook installer but still get the URL, so a
    // user-authored wrapper can post its own status.
    let adapter = delegate::lookup(&provider);
    if let (Some(adapter), None) = (adapter, machine.as_ref()) {
        if let Err(e) = adapter.ensure_status_hooks(&delegate::ProcessEnv) {
            eprintln!("status hooks for {provider}: {e}");
        }
    }
    let hook_url = status_state.hook_url_for(&app, &session_id);

    // Coordination (coordination_bridge.rs): register the Delegate as a Run
    // its peers can address, bind this session to that identity, and hand the
    // CLI Klide's MCP server. Warn-only, like the status hooks — a Delegate
    // that cannot be wired still runs, it just has no `agent_*` tools.
    let mcp = match (adapter, cwd.as_deref()) {
        (Some(adapter), Some(root)) if machine.is_none() && !install => wire_coordination(
            &app,
            adapter,
            &session_id,
            &provider,
            root,
            task.as_deref(),
            parent_run_id.as_deref(),
            mission_id.as_deref(),
            mission_task_id.as_deref(),
        ),
        _ => None,
    };

    // Only a session whose child was actually told about the bridge has a
    // secret worth recording.
    let coord_secret_sha256 = mcp.as_ref().and_then(|_| {
        app.state::<crate::coordination_bridge::CoordinationBridgeState>()
            .session(&session_id)
            .map(|bound| bound.secret_sha256)
    });

    // Everything decidable without an AppHandle — the adapter-vs-custom-CLI
    // command, the one-shot Mission branch, and the Mission-link validation —
    // is `spawn_spec_for`'s job (and tested there, not here).
    let spec = crate::pty_spawn::spawn_spec_for(crate::pty_spawn::SpawnRequest {
        session_id,
        provider: provider.clone(),
        cwd,
        task,
        model,
        effort,
        resume_session_id,
        mission_id,
        mission_task_id,
        mission_root,
        one_shot: one_shot.unwrap_or(false),
        install,
        hook_url,
        custom_cli: if adapter.is_none() {
            crate::custom_cli::get(&provider)
        } else {
            None
        },
        coord_secret_sha256,
        mcp,
        machine,
    })?;

    let hosts = spawn_order(
        daemon_enabled(&app),
        Box::new(LocalHost {
            app: &app,
            host: &host,
        }) as Box<dyn SessionHosting + '_>,
        Box::new(DaemonHost { app: &app }) as _,
    );
    first_host_that_spawns(&hosts, &spec)
}

/// The app-side closures the coordination bridge needs: announce a journal
/// change the way every other writer does, and answer "is this Run around?"
/// for both kinds of worker — a Harness Run holds a live handle, a Delegate
/// holds a bound bridge session.
fn bridge_hooks(app: &tauri::AppHandle) -> crate::coordination_bridge::BridgeHooks {
    let emit_app = app.clone();
    let live_app = app.clone();
    let cancel_app = app.clone();
    let recover_app = app.clone();
    let mission_app = app.clone();
    let permission_app = app.clone();
    let history_app = app.clone();
    crate::coordination_bridge::BridgeHooks {
        history: Some(Box::new(move |session, tool, input| {
            let runs = crate::agent::transcripts::app_runs_dir(&history_app)?;
            crate::coordination_bridge::execute_history(&runs, session, tool, input)
        })),
        // A Delegate's `agent_cancel` reaches a Harness Run's live token the
        // way the Harness's own does; the journal already holds the request.
        // A Delegate target has no token here — its PTY is the operator's to
        // stop — so the durable request is all it gets.
        cancel: Some(Box::new(move |run_id| {
            cancel_app
                .state::<crate::agent::AgentSupervisorState>()
                .runs
                .lock()
                .ok()
                .and_then(|runs| runs.get(run_id).map(|handle| handle.cancel.cancel()))
                .is_some()
                // A worker still queued for a slot has no Run handle yet.
                || crate::agent::worker_slots::api_slots().cancel_queued(run_id)
        })),
        orchestrate: Some(Box::new(move |session, request| {
            tauri::async_runtime::block_on(crate::missions::orchestration::execute(
                mission_app.clone(), session.workspace_root.clone(), session.run_id.clone(), request,
            ))
        })),
        permission: Some(Box::new(move |session, ask| {
            crate::agent::relay_delegate_permission(&permission_app, &session.run_id, &session.workspace_root, ask)
        })),
        on_change: Box::new(move |root, outcome| {
            crate::coordination::emit_coordination_changed(&emit_app, root, outcome);
        }),
        is_live: Box::new(move |run_id| {
            let harness = live_app
                .state::<crate::agent::AgentSupervisorState>()
                .runs
                .lock()
                .map(|runs| runs.contains_key(run_id))
                .unwrap_or(false);
            harness
                || live_app
                    .state::<crate::coordination_bridge::CoordinationBridgeState>()
                    .is_bound_run(run_id)
        }),
        resolve_session: Box::new(move |session_id| {
            recover_bridge_session(&recover_app, session_id)
        }),
    }
}

/// Where this app publishes the bridge's live port and token, for MCP children
/// to read. Beside the delegate scrollback, which is the other state a session
/// needs after the app that started it is gone.
fn endpoint_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|d| d.join("coordination-endpoint.json"))
}

/// Rebuild one session binding this process never made. The ptyd daemon hosts
/// Delegate PTYs, so after an app restart the CLI is still running and still
/// calling while the session map is empty; its spawn record on disk is enough
/// to say who it is. A session that recorded an exit is not recovered — a dead
/// PTY acts as nobody, and only a live child can be calling.
fn recover_bridge_session(
    app: &tauri::AppHandle,
    session_id: &str,
) -> Option<crate::coordination_bridge::BridgeSession> {
    let dir = scrollback_dir(app)?;
    let meta = pty_host::read_scrollback_meta(&dir, session_id)?;
    let live = all_live_ids(
        app.state::<SessionHost>().live_ids(),
        &daemon_live_rows(app),
    );
    recoverable_session(&meta, session_id, &live)
}

/// The rule for rebuilding a binding from a spawn record, without an
/// AppHandle. The record must be this session's, still running in a host,
/// never have recorded an exit, and carry its secret's hash — a session
/// spawned before per-session secrets cannot prove who it is, so it is not
/// recovered (its CLI is told to restart). The bridge still checks the
/// presented secret and the journal before it remembers the result.
fn recoverable_session(
    meta: &pty_host::ScrollbackMeta,
    session_id: &str,
    live: &HashSet<String>,
) -> Option<crate::coordination_bridge::BridgeSession> {
    if meta.session_id != session_id || meta.ended_ms.is_some() || !live.contains(session_id) {
        return None;
    }
    Some(crate::coordination_bridge::BridgeSession {
        run_id: convo_id_for(session_id, &meta.provider),
        workspace_root: meta.cwd.clone()?,
        terminal: meta.mission_link.is_some(),
        secret_sha256: meta.coord_secret_sha256.clone().filter(|h| !h.is_empty())?,
    })
}

/// Bring the bridge up at boot, so the endpoint file names this process's
/// port before any surviving Delegate calls — otherwise a CLI the ptyd daemon
/// kept alive reads the previous run's dead port until something new spawns.
pub fn init_coordination_bridge(app: &tauri::AppHandle) {
    let Some(endpoint) = endpoint_path(app) else {
        return;
    };
    let store = app.state::<crate::coordination::CoordinationStoreState>();
    if let Err(error) = app
        .state::<crate::coordination_bridge::CoordinationBridgeState>()
        .ensure_server(&endpoint, store.inner().clone(), bridge_hooks(app))
    {
        eprintln!("coordination bridge startup: {error}");
    }
}

/// Where a session's MCP config files and secret live.
fn mcp_config_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("delegate-mcp"))
}

/// Filesystem-safe stem for every file one session writes there.
fn mcp_file_stem(session_id: &str) -> String {
    session_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect()
}

fn session_secret_path(app: &tauri::AppHandle, session_id: &str) -> Option<PathBuf> {
    mcp_config_dir(app).map(|d| d.join(format!("{}.secret", mcp_file_stem(session_id))))
}

/// The secret this session's MCP child will present, as (file, sha256). A
/// session already bound whose file still holds the bound secret keeps it —
/// a headless Focus turn re-wiring beside a live PTY must not rotate the
/// PTY child's credential — otherwise a fresh one is minted and written 0600.
fn session_secret(
    app: &tauri::AppHandle,
    session_id: &str,
) -> Result<(PathBuf, String), String> {
    let path = session_secret_path(app, session_id).ok_or("no app data dir")?;
    let bound = app
        .state::<crate::coordination_bridge::CoordinationBridgeState>()
        .session(session_id);
    if let (Some(bound), Ok(existing)) = (bound, std::fs::read_to_string(&path)) {
        if crate::coordination_bridge::secret_sha256(&existing) == bound.secret_sha256 {
            return Ok((path, bound.secret_sha256));
        }
    }
    let secret = crate::coordination_bridge::mint_session_secret()?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("could not create the MCP config dir: {e}"))?;
    }
    crate::durable::write_atomic_private(&path, secret.as_bytes())?;
    Ok((path, crate::coordination_bridge::secret_sha256(&secret)))
}

/// A Delegate's coordination Run id is its conversation id — the same id the
/// AI panel, the stored-conversation index, and the peer link UI already use
/// for a thread (`delegateSessionId` in src/ipc/delegatePty.ts is the other
/// half of this rule).
pub(crate) fn delegate_run_id(session_id: &str, provider: &str) -> String {
    convo_id_for(session_id, provider)
}

/// Register the Delegate as a coordination Run, bind its session at the
/// bridge, and compute the adapter's MCP wiring (writing any config file it
/// asks for). Returns `(None, None)` — and logs why — when any step fails, so
/// the spawn itself never depends on coordination.
#[allow(clippy::too_many_arguments)]
pub(crate) fn wire_coordination(
    app: &tauri::AppHandle,
    adapter: &dyn delegate::Delegate,
    session_id: &str,
    provider: &str,
    workspace_root: &str,
    task: Option<&str>,
    parent_run_id: Option<&str>,
    mission_id: Option<&str>,
    mission_task_id: Option<&str>,
) -> Option<delegate::McpWiring> {
    let store = app.state::<crate::coordination::CoordinationStoreState>();
    let bridge = app.state::<crate::coordination_bridge::CoordinationBridgeState>();
    let run_id = delegate_run_id(session_id, provider);
    let (secret_path, secret_sha256) = match session_secret(app, session_id) {
        Ok(secret) => secret,
        Err(error) => {
            wiring_failed(app, session_id, format!("could not mint the session secret: {error}"));
            return None;
        }
    };
    if let Err(error) = crate::coordination_bridge::register_delegate(
        store.inner(),
        &bridge_hooks(app),
        bridge.inner(),
        crate::coordination_bridge::DelegateRegistration {
            session_id,
            run_id: &run_id,
            workspace_root,
            task,
            parent_run_id,
            mission_id,
            mission_task_id,
            secret_sha256: &secret_sha256,
        },
    ) {
        wiring_failed(app, session_id, format!("could not register the Run: {error}"));
        return None;
    }
    let Some(endpoint) = endpoint_path(app) else {
        wiring_failed(app, session_id, "no app data directory".to_string());
        return None;
    };
    if let Err(error) = bridge.ensure_server(&endpoint, store.inner().clone(), bridge_hooks(app)) {
        wiring_failed(app, session_id, format!("the bridge could not start: {error}"));
        return None;
    }
    match mcp_wiring_for(app, adapter, session_id, &endpoint, &secret_path) {
        Ok(wiring) => wiring,
        Err(reason) => {
            wiring_failed(app, session_id, reason);
            None
        }
    }
}

/// A Delegate that starts without its coordination tools is a silent
/// failure the user would only discover by asking the CLI — so it is said
/// once, on the toast bus (src/delegateStatusNotify.ts listens) and in the
/// dev log, and the session still runs.
fn wiring_failed(app: &tauri::AppHandle, session_id: &str, reason: String) {
    eprintln!("coordination could not wire Delegate {session_id}: {reason}");
    let _ = app.emit(
        "coordination:wiring-failed",
        serde_json::json!({ "sessionId": session_id, "reason": reason }),
    );
}

/// Ask the adapter how its CLI learns about `klide mcp coordination`, then
/// write the files it needs under the app data dir. The server command is
/// this very executable — the `klide ptyd` pattern, nothing to bundle.
fn mcp_wiring_for(
    app: &tauri::AppHandle,
    adapter: &dyn delegate::Delegate,
    session_id: &str,
    endpoint: &std::path::Path,
    secret_path: &std::path::Path,
) -> Result<Option<delegate::McpWiring>, String> {
    let exe = std::env::current_exe().map_err(|e| format!("no path to the Klide binary: {e}"))?;
    let config_dir = mcp_config_dir(app).ok_or("no app data dir")?;
    std::fs::create_dir_all(&config_dir)
        .map_err(|e| format!("could not create the MCP config dir: {e}"))?;
    let Some(wiring) = adapter.mcp_wiring(&delegate::McpServerSpec {
        command: exe.to_string_lossy().to_string(),
        args: vec!["mcp".to_string(), "coordination".to_string()],
        endpoint_path: endpoint.to_string_lossy().to_string(),
        session_id: session_id.to_string(),
        secret_path: secret_path.to_string_lossy().to_string(),
        config_dir: config_dir.to_string_lossy().to_string(),
        file_stem: mcp_file_stem(session_id),
        connectors: crate::connector_relay::any_enabled(),
    }) else {
        // This CLI has no MCP client Klide configures (omp): not a failure.
        return Ok(None);
    };
    // Private and atomic: a CLI never reads half a config, and nothing in it
    // is anyone else's business.
    for (path, content) in &wiring.files {
        crate::durable::write_atomic_private(std::path::Path::new(path), content.as_bytes())
            .map_err(|e| format!("could not write {path}: {e}"))?;
    }
    Ok(Some(wiring))
}

/// A Delegate status hook (`working` / `blocked` / `waiting`) is also the
/// Run's coordination state; called from the status server's change callback.
pub(crate) fn note_delegate_coordination_status(
    app: &tauri::AppHandle,
    session_id: &str,
    status: &str,
) {
    if let Err(error) = crate::coordination_bridge::note_delegate_status(
        app.state::<crate::coordination::CoordinationStoreState>().inner(),
        &bridge_hooks(app),
        app.state::<crate::coordination_bridge::CoordinationBridgeState>().inner(),
        session_id,
        status,
    ) {
        eprintln!("coordination could not note Delegate status for {session_id}: {error}");
    }
}

#[tauri::command]
pub fn delegate_pty_write(
    app: tauri::AppHandle,
    host: State<SessionHost>,
    status_state: State<crate::delegate::status::DelegateStatusState>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    let wrote = first_host_that_claims(&app, &host, |h| h.write(&session_id, &data))?;
    // Typing into the TUI answers whatever the agent was waiting on, so
    // "Needs input" / "Turn done" no longer describe the session. Forget
    // the hook status; the next hook (or the activity timer) re-derives
    // it. This is also what flips Codex back to Active — its notify
    // program has no turn-start event. Housekeeping the TUI asked the
    // terminal to report (focus in/out on every panel switch, mouse
    // wheel scrolls) is NOT the user answering — see `is_user_input` —
    // or a freshly finished turn would flip back to Active the moment
    // the panel changes focus.
    if wrote && pty_host::is_user_input(&data) {
        status_state.statuses.lock().unwrap().remove(&session_id);
    }
    Ok(())
}

#[tauri::command]
pub async fn delegate_pty_snapshot(
    app: tauri::AppHandle,
    host: State<'_, SessionHost>,
    session_id: String,
) -> Result<DelegatePtySnapshot, String> {
    let host = host.inner().clone();
    // A daemon socket round-trip plus up to 1 MB of disk log — off the main
    // thread (blocking.rs).
    crate::blocking::run(move || {
        // Whichever host has the session live serves its buffer — its ring has
        // the authoritative seq for the dedup handshake.
        for h in both_hosts(&app, &host) {
            if let Some(snap) = h.live_snapshot(&session_id) {
                return Ok(snap);
            }
        }
        // Neither hosts it: the shared disk log, identical from either side.
        Ok(host.snapshot(&session_id, scrollback_dir(&app).as_deref()))
    })
    .await
}

#[tauri::command]
pub async fn delegate_pty_recent_sessions(
    app: tauri::AppHandle,
    host: State<'_, SessionHost>,
) -> Result<Vec<RecentDelegateSession>, String> {
    let host = host.inner().clone();
    // Polled every 2.5 s by Mission Control: a daemon round-trip plus a
    // read_dir + one JSON parse per persisted session — off the main thread.
    crate::blocking::run(move || {
        let Some(dir) = scrollback_dir(&app) else {
            return Ok(Vec::new());
        };
        // "Recent" = persisted but not live ANYWHERE — a session still running
        // in the daemon must not be offered as a reopen.
        let live = all_live_ids(host.live_ids(), &daemon_live_rows(&app));
        Ok(pty_host::scan_recent_sessions(&dir, &live))
    })
    .await
}

/// One live delegate session, for Mission Control's "reattach" surface. These
/// are the sessions Klide can rejoin in-process and replay (via the scrollback
/// buffer) — distinct from on-disk runs, which need a fresh `--resume` spawn.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveDelegateSession {
    /// Full PTY session id (`{convoId}:{provider}`).
    session_id: String,
    /// The AI-panel conversation id — `session_id` minus the `:provider`
    /// suffix. Reattaching opens an AI panel bound to this id so the rebuilt
    /// `DelegateTerminalSurface` lands on the same `session_id`.
    convo_id: String,
    provider: String,
    cwd: Option<String>,
    task: Option<String>,
    model: Option<String>,
    started_ms: i64,
    updated_ms: i64,
    /// Hook-reported state when the CLI has status hooks installed —
    /// `"working"` / `"blocked"` / `"waiting"` (see delegate/status.rs).
    /// Otherwise the timer heuristic: `"running"` while output/input is
    /// fresh, `"idle"` when the PTY has been quiet for a while.
    status: String,
    /// Bytes of replay buffer currently retained — a cheap "has output" signal.
    buffered_bytes: usize,
}

#[tauri::command]
pub fn delegate_pty_live_sessions(
    app: tauri::AppHandle,
    host: State<SessionHost>,
    status_state: State<crate::delegate::status::DelegateStatusState>,
) -> Vec<LiveDelegateSession> {
    let hook_statuses = status_state.statuses.lock().unwrap();
    let now = pty_host::now_ms();
    // Merge both hosts; on an id collision (shouldn't happen — spawn checks
    // both before starting) the in-process row wins.
    let rows = merge_live_rows(host.live_rows(), daemon_live_rows(&app));
    let mut out: Vec<LiveDelegateSession> = rows
        .into_iter()
        .map(|row| {
            // `session_id` is `{convoId}:{provider}`; strip the known provider
            // suffix to recover the conversation id. Fall back to the whole id
            // if the shape is unexpected.
            let convo_id = convo_id_for(&row.session_id, &row.provider);
            // The CLI's own hooks are the truth when present (they know
            // "blocked on a permission" from "thinking hard" — no amount
            // of PTY-quietness timing does); the timer is the fallback.
            let status = match hook_statuses.get(&row.session_id) {
                Some((hook_status, _)) => hook_status.as_str().to_string(),
                None if now - row.updated_ms >= IDLE_SESSION_MS => "idle".to_string(),
                None => "running".to_string(),
            };
            LiveDelegateSession {
                session_id: row.session_id,
                convo_id,
                provider: row.provider,
                cwd: row.cwd,
                task: row.task,
                model: row.model,
                started_ms: row.started_ms,
                updated_ms: row.updated_ms,
                status,
                buffered_bytes: row.buffered_bytes,
            }
        })
        .collect();
    // Urgency first — a session waiting on the user outranks a busy one, a
    // finished turn outranks background churn — then freshest activity.
    fn urgency(status: &str) -> u8 {
        match status {
            "blocked" => 0,
            "waiting" => 1,
            "working" | "running" => 2,
            _ => 3, // idle
        }
    }
    out.sort_by(|a, b| {
        urgency(&a.status)
            .cmp(&urgency(&b.status))
            .then(b.updated_ms.cmp(&a.updated_ms))
    });
    out
}

#[tauri::command]
pub fn delegate_pty_resize(
    app: tauri::AppHandle,
    host: State<SessionHost>,
    session_id: String,
    rows: u16,
    cols: u16,
) -> Result<(), String> {
    // Both hosts no-op for an id they don't hold, so there is no ownership
    // question — and the daemon may still be hosting the session the user is
    // looking at, which would otherwise keep the old geometry forever.
    tell_every_host(&app, &host, |h| h.resize(&session_id, rows, cols));
    Ok(())
}

#[tauri::command]
pub fn delegate_pty_stop(
    app: tauri::AppHandle,
    host: State<SessionHost>,
    session_id: String,
) -> Result<(), String> {
    // Both, or turning persistence off would leave the sessions the daemon
    // already hosts with no way to be stopped from the UI.
    tell_every_host(&app, &host, |h| h.stop(&session_id));
    Ok(())
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DelegatePtyChunk {
    session_id: String,
    data: String,
    /// Monotonic per-session chunk number; lets a reattaching terminal drop
    /// chunks already included in its snapshot.
    seq: u64,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DelegatePtyExit {
    session_id: String,
    outcome: PtyExitOutcome,
}

// ── Delegate session parent tracking ──────────────────────────────────────────
// Records delegate session → parent run ID mappings so Mission Control can
// build the sub-agent tree. The mapping is stored in a JSON file in the app
// data directory.

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct DelegateSessionMapping {
    pub delegate_id: String,
    pub parent_id: String,
    pub provider: String,
    pub created_at_ms: i64,
    /// Once we learn the external session ID (e.g. OpenCode's actual session ID),
    /// we store it here so lookups work both by Klide's internal ID and the
    /// external tool's session ID.
    pub external_id: Option<String>,
}

fn delegate_sessions_path(app: &tauri::AppHandle) -> std::path::PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("."))
        .join("delegate_sessions.json")
}

pub fn read_delegate_sessions(app: &tauri::AppHandle) -> HashMap<String, DelegateSessionMapping> {
    let path = delegate_sessions_path(app);
    if let Ok(content) = std::fs::read_to_string(&path) {
        if let Ok(mappings) = serde_json::from_str::<Vec<DelegateSessionMapping>>(&content) {
            return mappings
                .into_iter()
                .map(|m| (m.delegate_id.clone(), m))
                .collect();
        }
    }
    HashMap::new()
}

/// Read sessions into TWO maps: one keyed by delegate_id, one by external_id.
/// This lets us look up parent_id by either Klide's session ID or the external
/// session ID that OpenCode/Claude Code/Codex creates internally.
pub fn read_delegate_sessions_by_id(
    app: &tauri::AppHandle,
) -> (
    HashMap<String, DelegateSessionMapping>,
    HashMap<String, DelegateSessionMapping>,
) {
    let path = delegate_sessions_path(app);
    let mut by_delegate = HashMap::new();
    let mut by_external = HashMap::new();
    if let Ok(content) = std::fs::read_to_string(&path) {
        if let Ok(mappings) = serde_json::from_str::<Vec<DelegateSessionMapping>>(&content) {
            for m in mappings {
                by_delegate.insert(m.delegate_id.clone(), m.clone());
                if let Some(ref ext) = m.external_id {
                    by_external.insert(ext.clone(), m);
                }
            }
        }
    }
    (by_delegate, by_external)
}

fn write_delegate_sessions(
    app: &tauri::AppHandle,
    mappings: &HashMap<String, DelegateSessionMapping>,
) -> Result<(), String> {
    let path = delegate_sessions_path(app);
    // Deduplicate by delegate_id before writing
    let mut seen = HashMap::new();
    for m in mappings.values() {
        seen.insert(m.delegate_id.clone(), m.clone());
    }
    let vec: Vec<DelegateSessionMapping> = seen.into_values().collect();
    let content = serde_json::to_string_pretty(&vec).map_err(|e| e.to_string())?;
    // Atomic: two threads write this file (the PTY session-id detector and the
    // hook server), so a truncating write can be observed half-done.
    crate::durable::write_atomic(&path, content.as_bytes())
}

pub fn record_delegate_parent(
    app: &tauri::AppHandle,
    delegate_id: &str,
    parent_id: &str,
    provider: &str,
) -> Result<(), String> {
    let mut mappings = read_delegate_sessions(app);
    mappings.insert(
        delegate_id.to_string(),
        DelegateSessionMapping {
            delegate_id: delegate_id.to_string(),
            parent_id: parent_id.to_string(),
            provider: provider.to_string(),
            created_at_ms: pty_host::now_ms(),
            external_id: None,
        },
    );
    write_delegate_sessions(app, &mappings)
}

/// Record the external session ID (OpenCode's actual session ID) so lookups
/// work by both Klide's internal ID and the external tool's session ID.
pub fn set_delegate_external_id(
    app: &tauri::AppHandle,
    delegate_id: &str,
    external_id: &str,
) -> Result<(), String> {
    // This link is useful even when the session has no parent-run mapping:
    // recent-session resume and historical lifecycle enrichment both read the
    // durable PTY metadata.
    if let Some(dir) = scrollback_dir(app) {
        pty_host::update_scrollback_resume_id(&dir, delegate_id, external_id);
    }
    let mut mappings = read_delegate_sessions(app);
    if let Some(m) = mappings.get_mut(delegate_id) {
        if m.external_id.as_deref() != Some(external_id) {
            m.external_id = Some(external_id.to_string());
            write_delegate_sessions(app, &mappings)?;
        }
    }
    Ok(())
}

#[allow(dead_code)]
pub fn get_delegate_parent(app: &tauri::AppHandle, delegate_id: &str) -> Option<String> {
    read_delegate_sessions(app)
        .get(delegate_id)
        .map(|m| m.parent_id.clone())
}

#[cfg(test)]
mod tests {
    //! The two-host merge rules. The commands around them are Tauri glue and
    //! need an `AppHandle`, which is why this file carried no tests at all —
    //! but the rules themselves are data in, data out, and they are where the
    //! bugs were: the account-switch guard asked only the in-process host, and
    //! stop/resize skipped the daemon whenever the persistence toggle was off.
    use super::*;

    /// A `Write` that hands each write to the test, or fails on demand.
    struct Probe { seen: std::sync::mpsc::Sender<Vec<u8>>, fail: bool }
    impl Write for Probe {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            if self.fail { return Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "pty gone")); }
            self.seen.send(bytes.to_vec()).unwrap();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
    }

    /// Keystrokes reach the PTY in the order they were typed, even past the
    /// queue's capacity: a full queue waits, it never drops or reorders.
    #[tokio::test]
    async fn shell_writes_land_in_order_past_the_queue_size() {
        let (seen, landed) = std::sync::mpsc::channel();
        let writer = ShellWriter::spawn(Box::new(Probe { seen, fail: false }));
        let count = ShellWriter::QUEUE * 3;
        for n in 0..count { writer.send(n.to_string().into_bytes()).await.unwrap(); }
        let got: Vec<String> = (0..count)
            .map(|_| String::from_utf8(landed.recv_timeout(std::time::Duration::from_secs(5)).unwrap()).unwrap())
            .collect();
        assert_eq!(got, (0..count).map(|n| n.to_string()).collect::<Vec<_>>());
    }

    /// A write that fails on the writer thread is reported by the next send,
    /// rather than every later write reading as delivered.
    #[tokio::test]
    async fn a_failed_write_is_returned_by_the_next_send() {
        let (seen, _landed) = std::sync::mpsc::channel();
        let writer = ShellWriter::spawn(Box::new(Probe { seen, fail: true }));
        writer.send(b"ls\n".to_vec()).await.unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while writer.failure().is_none() && std::time::Instant::now() < deadline { tokio::task::yield_now().await; }
        assert!(writer.send(b"pwd\n".to_vec()).await.unwrap_err().contains("pty gone"));
        assert!(writer.try_queue(b"cd /\n".to_vec()).unwrap_err().contains("pty gone"));
    }

    /// The reader is never slowed: a flood is gathered into a few emits, and
    /// dropping the sender flushes the tail before the thread ends.
    #[test]
    fn coalescer_batches_a_flood_and_flushes_on_close() {
        let out = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = out.clone();
        let (tx, handle) = spawn_pty_coalescer(move |chunk| sink.lock().unwrap().push(chunk));
        let started = std::time::Instant::now();
        for _ in 0..2000 {
            tx.send("x".repeat(1024)).unwrap();
        }
        drop(tx);
        handle.join().unwrap();
        let emitted = out.lock().unwrap();
        assert_eq!(emitted.iter().map(String::len).sum::<usize>(), 2000 * 1024);
        assert!(emitted.len() < 100, "{} emits for 2000 chunks", emitted.len());
        // ~2 MB through in well under the old 15 ms-per-chunk floor (30 s).
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }

    /// A lone keystroke echo after a quiet frame goes out at once.
    #[test]
    fn coalescer_emits_a_lone_chunk_without_waiting() {
        let (seen_tx, seen_rx) = std::sync::mpsc::channel::<std::time::Instant>();
        let (tx, handle) = spawn_pty_coalescer(move |_| { let _ = seen_tx.send(std::time::Instant::now()); });
        std::thread::sleep(std::time::Duration::from_millis(40));
        let sent = std::time::Instant::now();
        tx.send("a".into()).unwrap();
        let at = seen_rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap();
        assert!(at.duration_since(sent) < std::time::Duration::from_millis(8));
        drop(tx);
        handle.join().unwrap();
    }

    fn secret_meta(session_id: &str) -> pty_host::ScrollbackMeta {
        pty_host::ScrollbackMeta {
            session_id: session_id.to_string(),
            provider: "claude-code".to_string(),
            cwd: Some("/tmp/ws".to_string()),
            task: None,
            model: None,
            resume_session_id: None,
            mission_link: None,
            started_ms: 1,
            ended_ms: None,
            exit_outcome: None,
            coord_secret_sha256: Some("ab12".to_string()),
        }
    }

    /// What a restarted app may rebuild from a spawn record: only a session
    /// still running somewhere, whose record is its own and carries the hash
    /// its child's secret must match.
    #[test]
    fn a_spawn_record_recovers_only_a_live_session_with_a_secret_hash() {
        let id = "convo-1:claude-code";
        let live: HashSet<String> = [id.to_string()].into();
        let session = recoverable_session(&secret_meta(id), id, &live).expect("recoverable");
        assert_eq!(session.run_id, "convo-1");
        assert_eq!(session.workspace_root, "/tmp/ws");
        assert_eq!(session.secret_sha256, "ab12");

        let mut pre_upgrade = secret_meta(id);
        pre_upgrade.coord_secret_sha256 = None;
        assert!(recoverable_session(&pre_upgrade, id, &live).is_none(), "no hash");
        assert!(
            recoverable_session(&secret_meta("convo-2:claude-code"), id, &live).is_none(),
            "another session's record"
        );
        assert!(recoverable_session(&secret_meta(id), id, &HashSet::new()).is_none(), "not live");
        let mut ended = secret_meta(id);
        ended.ended_ms = Some(2);
        assert!(recoverable_session(&ended, id, &live).is_none(), "recorded an exit");
    }

    #[test]
    fn every_file_a_session_writes_shares_one_safe_stem() {
        assert_eq!(mcp_file_stem("convo/1:claude-code"), "convo-1-claude-code");
    }

    fn row(session_id: &str, provider: &str) -> LiveSessionRow {
        LiveSessionRow {
            session_id: session_id.to_string(),
            provider: provider.to_string(),
            cwd: None,
            task: None,
            model: None,
            started_ms: 0,
            updated_ms: 0,
            buffered_bytes: 0,
        }
    }

    #[test]
    fn hosted_lifecycle_overrides_transcript_recency_for_the_board() {
        use crate::delegate::status::AgentStatus;

        assert_eq!(
            historical_board_status(true, Some(AgentStatus::Working), None),
            "running"
        );
        assert_eq!(
            historical_board_status(true, Some(AgentStatus::Blocked), None),
            "waiting"
        );
        assert_eq!(
            historical_board_status(true, Some(AgentStatus::Waiting), None),
            "done",
            "turn-complete waiting stays green in the Live strip; the transcript is settled"
        );
        let failed = PtyExitOutcome {
            exit_code: 1,
            signal: None,
            stop_requested: false,
        };
        assert_eq!(historical_board_status(false, None, Some(&failed)), "error");
        let stopped = PtyExitOutcome {
            stop_requested: true,
            ..failed
        };
        assert_eq!(historical_board_status(false, None, Some(&stopped)), "done");
    }

    #[test]
    fn merge_live_rows_keeps_both_hosts_and_prefers_in_process() {
        let local = vec![row("a:claude-code", "claude-code")];
        let daemon = vec![row("b:codex", "codex")];
        let merged = merge_live_rows(local, daemon);
        assert_eq!(
            merged
                .iter()
                .map(|r| r.session_id.as_str())
                .collect::<Vec<_>>(),
            ["a:claude-code", "b:codex"],
            "in-process rows come first"
        );

        // A collision means the daemon is reporting a session we now hold
        // ourselves. Taking both would double the row on the board.
        let mut stale = row("a:claude-code", "claude-code");
        stale.task = Some("stale".into());
        let merged = merge_live_rows(vec![row("a:claude-code", "claude-code")], vec![stale]);
        assert_eq!(merged.len(), 1);
        assert!(merged[0].task.is_none(), "the in-process row won");
    }

    #[test]
    fn recent_excludes_sessions_live_in_either_host() {
        let live = all_live_ids(
            HashSet::from(["a:claude-code".to_string()]),
            &[row("b:codex", "codex")],
        );
        assert!(live.contains("a:claude-code"));
        // The one that matters: a session running in the daemon must not be
        // offered as a "reopen", or clicking it spawns a second CLI.
        assert!(live.contains("b:codex"));
        assert!(!live.contains("c:opencode"));
    }

    #[test]
    fn a_daemon_hosted_session_blocks_an_account_switch() {
        let daemon = [row("a:claude-code", "claude-code")];

        // The bug this replaced: the guard consulted only the in-process host,
        // so a ptyd-hosted session — the whole point of which is to outlive the
        // app — let the switch through, and the running CLI then wrote its
        // refreshed token back into the store that had just been replaced.
        assert!(provider_is_live(false, &daemon, "claude-code"));
        // A different CLI is unaffected.
        assert!(!provider_is_live(false, &daemon, "codex"));
        // In-process alone still counts, with no daemon rows at all.
        assert!(provider_is_live(true, &[], "claude-code"));
        assert!(!provider_is_live(false, &[], "claude-code"));
    }

    #[test]
    fn convo_id_strips_only_the_matching_provider_suffix() {
        assert_eq!(convo_id_for("run-7:claude-code", "claude-code"), "run-7");
        // Colons are legal inside a conversation id, so only the trailing
        // `:provider` comes off.
        assert_eq!(convo_id_for("a:b:codex", "codex"), "a:b");
        // Unexpected shape: return the id whole rather than truncate it, or
        // reattach would bind an AI panel to a conversation that doesn't exist.
        assert_eq!(convo_id_for("run-7", "claude-code"), "run-7");
        assert_eq!(convo_id_for("run-7:codex", "claude-code"), "run-7:codex");
    }

    // ── Routing over the two hosts ──────────────────────────────────────────
    // `first_host_that_claims` / `tell_every_host` take `&dyn SessionHosting`,
    // so the ordering and the stop-at-first rules can be driven with fakes.
    // Neither real adapter is reachable from here — `LocalHost` needs a live
    // PTY and `DaemonHost` an `AppHandle` — which is exactly why the rules are
    // separated from them.

    #[derive(Default)]
    struct FakeHost {
        name: &'static str,
        holds: Option<&'static str>,
        log: Arc<Mutex<Vec<String>>>,
        fail: bool,
    }

    impl SessionHosting for FakeHost {
        fn spawn(&self, spec: &SpawnSpec) -> Result<(), String> {
            self.record("spawn", &spec.session_id);
            if self.fail {
                return Err(format!("{} exploded", self.name));
            }
            Ok(())
        }
        fn reuse_or_cd(&self, id: &str, _cwd: Option<&str>) -> Result<bool, String> {
            self.record("reuse", id);
            self.claim(id)
        }
        fn write(&self, id: &str, _data: &str) -> Result<bool, String> {
            self.record("write", id);
            self.claim(id)
        }
        fn resize(&self, id: &str, _rows: u16, _cols: u16) {
            self.record("resize", id);
        }
        fn stop(&self, id: &str) {
            self.record("stop", id);
        }
        fn live_snapshot(&self, id: &str) -> Option<DelegatePtySnapshot> {
            self.record("snapshot", id);
            None
        }
        fn live_rows(&self) -> Vec<LiveSessionRow> {
            Vec::new()
        }
    }

    impl FakeHost {
        fn record(&self, op: &str, id: &str) {
            self.log
                .lock()
                .unwrap()
                .push(format!("{}:{op}:{id}", self.name));
        }
        fn claim(&self, id: &str) -> Result<bool, String> {
            if self.fail {
                return Err(format!("{} exploded", self.name));
            }
            Ok(self.holds == Some(id))
        }
    }

    /// The same walk `first_host_that_claims` performs, over injected hosts.
    fn walk_claiming(
        hosts: &[&dyn SessionHosting],
        mut op: impl FnMut(&dyn SessionHosting) -> Result<bool, String>,
    ) -> Result<bool, String> {
        for h in hosts {
            if op(*h)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    #[test]
    fn the_first_host_that_claims_a_session_ends_the_walk() {
        let log = Arc::new(Mutex::new(Vec::new()));
        let local = FakeHost {
            name: "local",
            holds: Some("a:codex"),
            log: log.clone(),
            fail: false,
        };
        let daemon = FakeHost {
            name: "daemon",
            holds: Some("a:codex"),
            log: log.clone(),
            fail: false,
        };

        let wrote = walk_claiming(&[&local, &daemon], |h| h.write("a:codex", "hi")).unwrap();
        assert!(wrote);
        // In-process is asked first and the daemon is never troubled — a session
        // the local host holds is definitively not the daemon's.
        assert_eq!(*log.lock().unwrap(), ["local:write:a:codex"]);
    }

    #[test]
    fn a_session_the_local_host_does_not_hold_falls_through_to_the_daemon() {
        // The regression this shape prevents: keystrokes for a ptyd-hosted
        // session used to be dropped, and the command still returned Ok.
        let log = Arc::new(Mutex::new(Vec::new()));
        let local = FakeHost {
            name: "local",
            holds: None,
            log: log.clone(),
            fail: false,
        };
        let daemon = FakeHost {
            name: "daemon",
            holds: Some("b:claude-code"),
            log: log.clone(),
            fail: false,
        };

        let wrote = walk_claiming(&[&local, &daemon], |h| h.write("b:claude-code", "hi")).unwrap();
        assert!(wrote, "the daemon must get the keystrokes");
        assert_eq!(
            *log.lock().unwrap(),
            ["local:write:b:claude-code", "daemon:write:b:claude-code"]
        );
    }

    #[test]
    fn no_host_claiming_is_ok_false_not_an_error() {
        let log = Arc::new(Mutex::new(Vec::new()));
        let local = FakeHost {
            name: "local",
            holds: None,
            log: log.clone(),
            fail: false,
        };
        let daemon = FakeHost {
            name: "daemon",
            holds: None,
            log: log.clone(),
            fail: false,
        };
        // "Nobody holds this id" is a normal answer — the snapshot path turns it
        // into a read of the shared disk log.
        assert!(!walk_claiming(&[&local, &daemon], |h| h.write("gone", "hi")).unwrap());
        assert_eq!(log.lock().unwrap().len(), 2, "both were asked");
    }

    #[test]
    fn a_host_error_stops_the_walk_and_propagates() {
        let log = Arc::new(Mutex::new(Vec::new()));
        let local = FakeHost {
            name: "local",
            holds: None,
            log: log.clone(),
            fail: true,
        };
        let daemon = FakeHost {
            name: "daemon",
            holds: Some("a:codex"),
            log: log.clone(),
            fail: false,
        };
        let err = walk_claiming(&[&local, &daemon], |h| h.write("a:codex", "hi")).unwrap_err();
        assert_eq!(err, "local exploded");
        assert_eq!(log.lock().unwrap().len(), 1, "the daemon was not asked");
    }

    #[test]
    fn resize_and_stop_go_to_both_hosts_regardless_of_ownership() {
        // These no-op for an id a host doesn't hold, so there is no ownership
        // question — and skipping the daemon would leave a session it hosts
        // stuck at the old geometry, or unstoppable from the UI.
        let log = Arc::new(Mutex::new(Vec::new()));
        let local = FakeHost {
            name: "local",
            holds: None,
            log: log.clone(),
            fail: false,
        };
        let daemon = FakeHost {
            name: "daemon",
            holds: Some("a:codex"),
            log: log.clone(),
            fail: false,
        };

        for h in [&local as &dyn SessionHosting, &daemon] {
            h.resize("a:codex", 40, 120);
        }
        for h in [&local as &dyn SessionHosting, &daemon] {
            h.stop("a:codex");
        }
        assert_eq!(
            *log.lock().unwrap(),
            [
                "local:resize:a:codex",
                "daemon:resize:a:codex",
                "local:stop:a:codex",
                "daemon:stop:a:codex",
            ]
        );
    }

    // ── Spawn routing ────────────────────────────────────────────────────
    // Spawn walks the REAL helpers (`spawn_order` + `first_host_that_spawns`),
    // driven with fakes — unlike the id-keyed walks above, no re-statement of
    // the rule is needed, because the helpers take any `SessionHosting`.

    fn spawn_spec(id: &str) -> SpawnSpec {
        SpawnSpec {
            session_id: id.to_string(),
            provider: "codex".to_string(),
            cwd: None,
            command: "codex".to_string(),
            env: Vec::new(),
            task: None,
            model: None,
            resume_session_id: None,
            mission_link: None,
            detect_session_id: true,
            coord_secret_sha256: None,
        }
    }

    fn boxed(name: &'static str, fail: bool, log: &Arc<Mutex<Vec<String>>>) -> Box<dyn SessionHosting> {
        Box::new(FakeHost {
            name,
            holds: None,
            log: log.clone(),
            fail,
        })
    }

    #[test]
    fn spawn_is_the_one_operation_that_consults_the_toggle() {
        // Toggle off: the daemon is never even offered a new session. Every
        // other operation keeps asking it regardless (`ask_daemon`, and the
        // walks above) — `ask_daemon_gate_is_not_toggled` pins that half.
        assert_eq!(spawn_order(false, "local", "daemon"), ["local"]);
        // Toggle on: the daemon comes FIRST, so the CLI survives an app
        // restart; in-process is the fallback, not a peer.
        assert_eq!(spawn_order(true, "local", "daemon"), ["daemon", "local"]);
    }

    #[test]
    fn a_daemon_spawn_failure_falls_back_in_process() {
        // The user's task always starts; only persistence is lost.
        let log = Arc::new(Mutex::new(Vec::new()));
        let hosts = spawn_order(true, boxed("local", false, &log), boxed("daemon", true, &log));
        first_host_that_spawns(&hosts, &spawn_spec("a:codex")).unwrap();
        assert_eq!(
            *log.lock().unwrap(),
            ["daemon:spawn:a:codex", "local:spawn:a:codex"]
        );
    }

    #[test]
    fn a_successful_daemon_spawn_never_troubles_the_local_host() {
        let log = Arc::new(Mutex::new(Vec::new()));
        let hosts = spawn_order(true, boxed("local", false, &log), boxed("daemon", false, &log));
        first_host_that_spawns(&hosts, &spawn_spec("a:codex")).unwrap();
        assert_eq!(*log.lock().unwrap(), ["daemon:spawn:a:codex"]);
    }

    #[test]
    fn with_the_toggle_off_a_local_failure_is_the_callers_error() {
        // No silent fallback INTO the daemon: routing a new session there
        // against the toggle would strand it in a host the user turned off.
        let log = Arc::new(Mutex::new(Vec::new()));
        let hosts = spawn_order(false, boxed("local", true, &log), boxed("daemon", false, &log));
        let err = first_host_that_spawns(&hosts, &spawn_spec("a:codex")).unwrap_err();
        assert_eq!(err, "local exploded");
        assert_eq!(*log.lock().unwrap(), ["local:spawn:a:codex"]);
    }

    #[test]
    fn ask_daemon_gate_is_not_toggled() {
        // The persistent-sessions toggle routes NEW SPAWNS to the daemon. It
        // never hides sessions the daemon already hosts. That rule used to be
        // encoded only in which of two identically-shaped helpers a call site
        // happened to name — and it drifted: `Write`, `Snapshot` and
        // `ReuseOrCd` all sat on the gated path, so with the toggle off a live
        // daemon session silently swallowed keystrokes, snapshotted from disk
        // with `seq: 0`, and could be duplicated by a second spawn.
        //
        // There is now one helper, and the toggle has one consumer. Read this
        // file's own source to keep that true — the commands themselves need an
        // `AppHandle` and cannot be driven from here.
        // Production half only — this test names the very strings it counts.
        let whole = include_str!("pty.rs");
        let src = &whole[..whole
            .find("#[cfg(test)]")
            .expect("test module marker in pty.rs")];

        let gate_sites = src.matches("daemon_enabled(&app)").count()
            + src.matches("daemon_enabled(app)").count();
        assert_eq!(
            gate_sites, 3,
            "expected exactly 3 reads of the toggle: the subscriber's \
             re-subscribe pause, `delegate_daemon_status` reporting it, and \
             `delegate_pty_spawn` gating the spawn route. Found {gate_sites} — \
             if a read or lifecycle op started consulting the toggle, a live \
             daemon session just became invisible to it."
        );

        // And the shared round-trip helper must never be one of them.
        let start = src
            .find("fn ask_daemon(")
            .expect("ask_daemon is the one round-trip helper");
        let body = &src[start..];
        let end = body.find("\n}").expect("end of ask_daemon");
        assert!(
            !body[..end].contains("daemon_enabled"),
            "ask_daemon must not consult the toggle — every listing, liveness \
             check and lifecycle op goes through it"
        );
    }
}
