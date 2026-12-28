//! Delegate PTY session host — the Tauri-free core of delegate terminals.
//!
//! Everything here runs identically inside the app process (today's mode) and
//! inside the detached `klide ptyd` daemon (Slice 3 of
//! docs/delegate-session-replay.md): sessions, scrollback ring + disk sink,
//! persisted spawn metadata, and the reader loop. The host talks to its
//! surroundings only through [`PtyEventSink`] — the app implements it with
//! Tauri event emits, the daemon with socket broadcasts — and through plain
//! paths instead of an `AppHandle`, so the whole module tests without a Tauri
//! app and links into a headless binary.

use crate::delegate::shell_quote;
use crate::pty_io::{spawn_pty_coalescer, PtyWriter, PTY_EMIT_FRAME, PTY_EMIT_MAX};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

/// Max bytes of TUI output we retain per delegate session for replay on
/// reattach. 256 KB comfortably holds a full screen plus scrollback for any
/// CLI agent; older bytes are dropped from the front.
pub const SCROLLBACK_CAP: usize = 256 * 1024;
/// Max bytes the on-disk scrollback log may grow to before it is compacted
/// back down to the in-memory ring (the newest `SCROLLBACK_CAP` bytes). The
/// log is a bounded superset of the ring: same tail, plus older history —
/// including bytes written before an app restart.
pub const SCROLLBACK_DISK_CAP: usize = 4 * SCROLLBACK_CAP;
/// Persisted scrollback older than this is pruned (checked at spawn time).
const SCROLLBACK_KEEP_MS: u128 = 14 * 24 * 60 * 60 * 1000;

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// How the session host reports what happened to whoever is hosting it. The
/// app's implementation emits Tauri events to the webview; the daemon's will
/// broadcast to attached socket clients. Every callback is fire-and-forget —
/// a sink must never block the reader thread.
pub trait PtyEventSink: Send + Sync + 'static {
    /// A chunk of PTY output, already appended to the scrollback as `seq`.
    fn chunk(&self, session_id: &str, data: &str, seq: u64);
    /// The CLI exited (finished, crashed, or was stopped) and the session was
    /// removed from the host.
    fn exit(&self, session_id: &str, outcome: &PtyExitOutcome);
    /// The CLI announced its own session id in its output (only OpenCode
    /// does today) — already persisted to the session's meta for `--resume`.
    fn external_id(&self, session_id: &str, external_id: &str);
}

/// Durable process outcome for a Delegate PTY. A Mission uses this as evidence
/// that a one-shot Delegate attempt settled, but never as acceptance by itself.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PtyExitOutcome {
    pub exit_code: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signal: Option<String>,
    #[serde(default)]
    pub stop_requested: bool,
}

/// Durable link from a Delegate PTY session back to the Mission attempt that
/// owns it. The Mission event log remains authoritative; this metadata exists
/// so an exit that happens while the GUI is closed can be reconciled later.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DelegateMissionLink {
    pub workspace_root: String,
    pub mission_id: String,
    pub task_id: String,
}

/// The write-through disk half of a session's scrollback, so replay survives
/// an app restart (the PTY process itself does not — see
/// docs/delegate-session-replay.md). Best-effort throughout: a failed write
/// drops persistence for the session, never the session itself.
struct ScrollbackSink {
    file: fs::File,
    path: PathBuf,
    len: u64,
}

/// Per-session replay state: the retained bytes and the count of chunks they
/// represent, mutated together under one lock so a snapshot can read both
/// atomically. `seq` is the high-water mark stamped on each emitted chunk.
#[derive(Default)]
struct Scrollback {
    buf: VecDeque<u8>,
    seq: u64,
    /// Disk write-through (`delegate-scrollback/{id}.log`). `None` when the
    /// data dir is unavailable or a write failed.
    sink: Option<ScrollbackSink>,
}

impl Scrollback {
    fn new(sink: Option<ScrollbackSink>) -> Self {
        Self {
            buf: VecDeque::new(),
            seq: 0,
            sink,
        }
    }

    /// Append a chunk, trim to the cap, advance the sequence, and return the
    /// new chunk's seq for stamping the live event. The same bytes are
    /// appended to the disk sink under this same lock, so the log is always a
    /// superset of the ring.
    fn push(&mut self, bytes: &[u8]) -> u64 {
        self.buf.extend(bytes);
        let overflow = self.buf.len().saturating_sub(SCROLLBACK_CAP);
        if overflow > 0 {
            self.buf.drain(..overflow);
            // The cap may have cut a character in half; a replay must not
            // open on the orphaned tail of one.
            crate::pty_frame::skip_partial_char_prefix(&mut self.buf);
        }
        self.seq += 1;
        self.persist(bytes);
        self.seq
    }

    /// Mirror a chunk to the disk log; compact the log back down to the ring
    /// contents once it outgrows `SCROLLBACK_DISK_CAP`.
    fn persist(&mut self, bytes: &[u8]) {
        let Some(sink) = self.sink.as_mut() else {
            return;
        };
        if sink.file.write_all(bytes).is_err() {
            self.sink = None;
            return;
        }
        sink.len += bytes.len() as u64;
        if sink.len as usize <= SCROLLBACK_DISK_CAP {
            return;
        }
        let tail: Vec<u8> = self.buf.iter().copied().collect();
        let path = sink.path.clone();
        self.sink = fs::File::create(&path).ok().and_then(|mut file| {
            file.write_all(&tail).ok()?;
            Some(ScrollbackSink {
                file,
                path,
                len: tail.len() as u64,
            })
        });
    }
}

// ── Scrollback persistence (survives app restart) ────────────────────────────
// One `.log` (raw PTY bytes) + one `.meta.json` (spawn facts) per session id
// under `{app_data_dir}/delegate-scrollback/`. Because a conversation's PTY
// session id is deterministic (`{convoId}:{provider}`), history accumulates
// across respawns of the same conversation — including across app restarts.

/// Spawn-time facts about a persisted session, so an ended session can be
/// listed and reopened after a restart.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollbackMeta {
    pub session_id: String,
    pub provider: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub task: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    /// The CLI's own session id when known (the `--resume` arg the spawn was
    /// given, or an id detected from the CLI's output) — lets a reopen after
    /// restart resume the CLI session, not just repaint its history.
    #[serde(default)]
    pub resume_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mission_link: Option<DelegateMissionLink>,
    pub started_ms: i64,
    /// Stamped when the CLI exits cleanly. A session killed by the app
    /// quitting never gets one — readers fall back to the log's mtime.
    #[serde(default)]
    pub ended_ms: Option<i64>,
    /// Written atomically with `ended_ms` when the child exits. `None` means
    /// the hosting process disappeared before it could observe a real exit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_outcome: Option<PtyExitOutcome>,
    /// sha256 of the secret this spawn's MCP child presents to the bridge.
    /// `None` for a session with no coordination wiring — or one spawned
    /// before per-session secrets, which the bridge will not recover.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coord_secret_sha256: Option<String>,
}

/// Session ids contain `:` (and whatever a convo id holds) — flatten to a
/// filesystem-safe stem.
fn scrollback_stem(session_id: &str) -> String {
    session_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub fn scrollback_log_path(dir: &Path, session_id: &str) -> PathBuf {
    dir.join(format!("{}.log", scrollback_stem(session_id)))
}

fn scrollback_meta_path(dir: &Path, session_id: &str) -> PathBuf {
    dir.join(format!("{}.meta.json", scrollback_stem(session_id)))
}

pub fn read_scrollback_meta(dir: &Path, session_id: &str) -> Option<ScrollbackMeta> {
    let text = fs::read_to_string(scrollback_meta_path(dir, session_id)).ok()?;
    serde_json::from_str(&text).ok()
}

/// Every intact persisted Delegate session record. The app uses this small
/// metadata index to join a CLI transcript id back to the PTY that hosted it;
/// no scrollback bytes are read here.
pub fn scan_scrollback_metas(dir: &Path) -> Vec<ScrollbackMeta> {
    // Read on every board tick for the historical-status join; a meta only
    // changes when its session spawns or exits, so remember the parse per file
    // (file_memo.rs).
    static METAS: crate::file_memo::FileMemo<Option<ScrollbackMeta>> = crate::file_memo::FileMemo::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_str()?;
            if !name.ends_with(".meta.json") || name.ends_with(".tmp") {
                return None;
            }
            METAS.get_or_compute(&path, 0, |p| {
                fs::read_to_string(p)
                    .ok()
                    .and_then(|text| serde_json::from_str(&text).ok())
            })
        })
        .collect()
}

/// Persist a session's spawn/exit facts.
///
/// Atomic, because this file is load-bearing for Mission recovery: a reader that
/// catches it half-written gets `None` from `read_scrollback_meta`, which
/// `delegate_attempt_recovery` reports as `Missing`, which makes the Mission
/// supervisor append `attempt_interrupted` — an attempt declared dead because
/// of a partial write.
fn write_scrollback_meta(dir: &Path, meta: &ScrollbackMeta) {
    if let Ok(json) = serde_json::to_string_pretty(meta) {
        let _ = crate::durable::write_atomic_private(
            &scrollback_meta_path(dir, &meta.session_id),
            json.as_bytes(),
        );
    }
}

/// Record spawn facts, merging with any earlier run of the same conversation:
/// the original start survives, a known resume id is never forgotten, and the
/// ended stamp is cleared (the session is live again).
fn upsert_scrollback_meta(dir: &Path, meta: ScrollbackMeta) {
    let merged = match read_scrollback_meta(dir, &meta.session_id) {
        Some(prev) => ScrollbackMeta {
            session_id: meta.session_id,
            provider: meta.provider,
            cwd: meta.cwd,
            task: meta.task,
            model: meta.model,
            resume_session_id: meta.resume_session_id.or(prev.resume_session_id),
            mission_link: meta.mission_link.or(prev.mission_link),
            started_ms: prev.started_ms.min(meta.started_ms),
            ended_ms: None,
            exit_outcome: None,
            // Never inherited: each spawn has its own secret, or none.
            coord_secret_sha256: meta.coord_secret_sha256,
        },
        None => meta,
    };
    write_scrollback_meta(dir, &merged);
}

fn stamp_scrollback_ended(dir: &Path, session_id: &str, outcome: PtyExitOutcome) {
    if let Some(mut meta) = read_scrollback_meta(dir, session_id) {
        meta.ended_ms = Some(now_ms());
        meta.exit_outcome = Some(outcome);
        write_scrollback_meta(dir, &meta);
    }
}

pub fn update_scrollback_resume_id(dir: &Path, session_id: &str, resume_id: &str) {
    if let Some(mut meta) = read_scrollback_meta(dir, session_id) {
        if meta.resume_session_id.as_deref() == Some(resume_id) {
            return;
        }
        meta.resume_session_id = Some(resume_id.to_string());
        write_scrollback_meta(dir, &meta);
    }
}

/// Open the disk sink for a session, trimming an oversized log from earlier
/// runs down to its newest `SCROLLBACK_CAP` bytes before appending.
fn open_scrollback_sink(dir: &Path, session_id: &str) -> Option<ScrollbackSink> {
    fs::create_dir_all(dir).ok()?;
    let path = scrollback_log_path(dir, session_id);
    if let Ok(existing_meta) = fs::metadata(&path) {
        if existing_meta.len() as usize > SCROLLBACK_DISK_CAP {
            if let Ok(existing) = fs::read(&path) {
                let keep = existing.len().saturating_sub(SCROLLBACK_CAP);
                // Atomic: this is a read-all-then-overwrite, so a truncating
                // write that is interrupted loses the entire replay history
                // rather than just the trimmed head.
                let _ = crate::durable::write_atomic_private(&path, &existing[keep..]);
            }
        }
    }
    // A terminal's output can hold anything a CLI printed, tokens included:
    // the log is the owner's alone. A log created before this rule is
    // tightened on its next open.
    let mut options = fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        options.mode(0o600);
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    let file = options.open(&path).ok()?;
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    Some(ScrollbackSink { file, path, len })
}

/// Drop persisted scrollback older than `SCROLLBACK_KEEP_MS` (by mtime).
/// Called at spawn time — cheap, the dir holds a handful of files.
fn prune_scrollback(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let stale = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.elapsed().ok())
            .map(|age| age.as_millis() > SCROLLBACK_KEEP_MS)
            .unwrap_or(false);
        if stale {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Does a PTY input chunk contain something the user actually did (keys,
/// enter, paste, arrows) rather than terminal reports the TUI subscribed to?
/// Focus reports (`ESC[I`/`ESC[O`) fire on every panel switch and SGR mouse
/// reports (`ESC[<…M/m`) on every wheel notch; cursor-position (`…R`) and
/// device-attribute (`…c`) replies answer the TUI's own queries. None of
/// those mean "the user responded".
pub fn is_user_input(data: &str) -> bool {
    let bytes = data.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        // Anything that isn't a CSI escape sequence is typing.
        if bytes[i] != 0x1b {
            return true;
        }
        if i + 1 >= bytes.len() || bytes[i + 1] != b'[' {
            return true; // bare ESC key or an alt-modified key
        }
        // Scan to the CSI final byte (0x40..=0x7E) and classify by it.
        let mut j = i + 2;
        while j < bytes.len() && !(0x40..=0x7e).contains(&bytes[j]) {
            j += 1;
        }
        let Some(&fin) = bytes.get(j) else {
            // Sequence split across chunks — err on not clearing; a real
            // key will follow if the user is actually here.
            return false;
        };
        let params = &bytes[i + 2..j];
        let is_report = match fin {
            b'I' | b'O' => params.is_empty(),             // focus in/out
            b'M' | b'm' => params.first() == Some(&b'<'), // SGR mouse
            b'R' | b'c' | b'n' => true,                   // CPR / DA / DSR replies
            _ => false, // arrows (A–D), keys (~), kitty (u)… — the user
        };
        if !is_report {
            return true;
        }
        i = j + 1;
    }
    false
}

/// Everything the host needs to launch one delegate CLI in a fresh PTY. The
/// caller (Tauri command or daemon request handler) owns all provider
/// knowledge: it builds the shell command from the delegate adapter (see
/// `crate::pty_spawn::spawn_spec_for`) and decides the extra env (e.g. the
/// status-hook callback URL). The host only runs what it is given.
///
/// Plain data on purpose — one spec serves the in-process host, the daemon
/// request, and the pure assembly function, instead of three hand-kept field
/// lists. It mirrors the wire's `Request::Spawn` field for field.
#[derive(Debug, Clone, PartialEq)]
pub struct SpawnSpec {
    pub session_id: String,
    pub provider: String,
    /// Already validated as an existing directory by the caller.
    pub cwd: Option<String>,
    /// The payload for `$SHELL -lc <command>`.
    pub command: String,
    pub env: Vec<(String, String)>,
    pub task: Option<String>,
    pub model: Option<String>,
    pub resume_session_id: Option<String>,
    pub mission_link: Option<DelegateMissionLink>,
    /// Watch the CLI's startup output for it announcing its own session id
    /// (only OpenCode does today). True exactly when a built-in Delegate
    /// adapter matched `provider`; the host resolves the detector from the
    /// same registry (`delegate::lookup`) at spawn — a bool travels the
    /// daemon wire, a closure cannot.
    pub detect_session_id: bool,
    /// sha256 of the session's coordination-bridge secret, persisted in the
    /// meta so the bridge can recognise the child after an app restart.
    pub coord_secret_sha256: Option<String>,
}

struct HostedSession {
    writer: PtyWriter,
    master: Box<dyn MasterPty + Send>,
    cwd: Option<String>,
    provider: String,
    /// Capped replay buffer + chunk sequence, shared with the reader thread.
    /// Lets a remounting (or freshly opened) terminal repaint history instead
    /// of coming back blank, and lets it drop live chunks already in the
    /// snapshot. See [`Scrollback`].
    scrollback: Arc<Mutex<Scrollback>>,
    /// The CLI's first prompt, kept for auto-titling the live-session list in
    /// Mission Control (à la Unpeel). `None` for a bare resume with no task.
    task: Option<String>,
    /// Model the delegate was launched with, for the live-session list.
    model: Option<String>,
    /// When this session was spawned (epoch ms), for "running for N min".
    started_ms: i64,
    /// Last observed PTY activity (input or output), used by Mission Control
    /// to distinguish active streaming sessions from quiet live sessions.
    updated_ms: Arc<AtomicI64>,
    /// Shared with the reader thread so an operator stop is distinguishable
    /// from a one-shot Delegate completing or crashing on its own.
    stop_requested: Arc<AtomicBool>,
}

/// A live session as the host sees it — no status field, because status is a
/// hosting-side concern (the app joins its hook map; the daemon has none).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSessionRow {
    pub session_id: String,
    pub provider: String,
    pub cwd: Option<String>,
    pub task: Option<String>,
    pub model: Option<String>,
    pub started_ms: i64,
    pub updated_ms: i64,
    pub buffered_bytes: usize,
}

/// Replay buffer contents for one session: the retained bytes plus the
/// sequence number of the last chunk they include. The consumer paints
/// `data`, then drops any live chunk whose `seq <=` this `seq`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub data: String,
    pub seq: u64,
    /// False when no session by this ID is live (nothing to replay).
    pub live: bool,
}

/// A persisted-but-not-live delegate session: its PTY died (CLI finished, or
/// the app restarted) but its scrollback + spawn facts survive on disk.
/// Reopening one repaints the history and — when `resume_session_id` is known
/// — resumes the CLI session itself.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentDelegateSession {
    pub session_id: String,
    /// The AI-panel conversation id (`session_id` minus `:provider`).
    pub convo_id: String,
    pub provider: String,
    pub cwd: Option<String>,
    pub task: Option<String>,
    pub model: Option<String>,
    pub resume_session_id: Option<String>,
    pub started_ms: i64,
    /// Clean-exit stamp, or the log's mtime for sessions the app quit killed.
    pub ended_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_outcome: Option<PtyExitOutcome>,
    pub buffered_bytes: u64,
}

/// The delegate session table plus every operation on it. One instance lives
/// in the Tauri-managed state today; the same type will be the daemon's whole
/// world in Slice 3.
#[derive(Default, Clone)]
pub struct SessionHost {
    /// Shared with each session's reader thread, which removes its own entry
    /// on CLI exit.
    sessions: Arc<Mutex<HashMap<String, HostedSession>>>,
}

impl SessionHost {
    /// Is a delegate PTY for `provider` currently live? Used by account
    /// switching to refuse swapping a CLI's credentials out from under a
    /// running session (it would refresh its token and write back to the
    /// store we're replacing). Only covers host-spawned PTYs — a CLI running
    /// in an external terminal is invisible to us.
    pub fn has_live_session(&self, provider: &str) -> bool {
        self.sessions
            .lock()
            .unwrap()
            .values()
            .any(|s| s.provider == provider)
    }

    pub fn live_ids(&self) -> HashSet<String> {
        self.sessions.lock().unwrap().keys().cloned().collect()
    }

    /// If a session with this id is already live, reuse it: `cd` it to the
    /// requested cwd when that changed, and report `true` so the caller skips
    /// spawning. This is what makes `spawn` idempotent per session id.
    pub fn reuse_or_cd(&self, session_id: &str, cwd: Option<&str>) -> Result<bool, String> {
        let mut sessions = self.sessions.lock().unwrap();
        let Some(session) = sessions.get_mut(session_id) else {
            return Ok(false);
        };
        if session.cwd.as_deref() != cwd {
            if let Some(path) = cwd {
                let cd = format!("cd {}\n", shell_quote(path));
                // As for plain terminals: a full queue only means the cd didn't
                // go out. The session is running, so this is no start failure.
                match session.writer.try_queue(cd.into_bytes()) {
                    Ok(()) => session.cwd = Some(path.to_string()),
                    Err(error) => eprintln!("[pty] {session_id}: couldn't change the agent's directory: {error}"),
                }
            }
        }
        Ok(true)
    }

    /// Launch the CLI in a fresh PTY and start its reader loop. The caller
    /// must have checked [`Self::reuse_or_cd`] first.
    pub fn spawn(
        &self,
        spec: SpawnSpec,
        scroll_dir: Option<PathBuf>,
        sink: Arc<dyn PtyEventSink>,
    ) -> Result<(), String> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 30,
                cols: 100,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;

        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let mut cmd = CommandBuilder::new(shell);
        // Klide renders this PTY with xterm.js. Inheriting TERM=dumb from
        // the launcher makes Codex stop at a warning before sign-in.
        cmd.env("TERM", "xterm-256color");
        cmd.arg("-lc");
        // The login shell runs the user's profile, which may activate a
        // Python venv (VIRTUAL_ENV / PYTHONHOME / PYTHONPATH). Bundled-
        // Python CLIs (PyInstaller binaries such as `vibe`) then abort at
        // startup with "Fatal Python error: init_import_site: Failed to
        // import the site module", so the PTY starts with those scrubbed.
        for var in ["PYTHONHOME", "PYTHONPATH", "VIRTUAL_ENV"] {
            cmd.env_remove(var);
        }
        let mut command = spec.command.clone();
        let mut routed_env = Vec::new();
        if let Some(path) = spec.cwd.as_deref() {
            cmd.cwd(path);
        }
        for (key, value) in &spec.env {
            if spec.provider == "hermes" && key == crate::hermes_settings::KEY_PROVIDER_ENV {
                let env = crate::hermes_settings::runtime_env(value, spec.cwd.as_deref().map(std::path::Path::new))?;
                crate::hermes_settings::check_environment_overrides(&env)?;
                for (name, secret) in &env {
                    cmd.env(format!("KLIDE_ROUTE_{name}"), secret);
                }
                routed_env.extend(env);
            } else if matches!(spec.provider.as_str(), "claude-code" | "codex" | "opencode") && key == crate::harness_source::ENV {
                let model = format!("{}{}", crate::harness_source::PREFIX, value);
                let env = crate::model_source_bridge::runtime_env(&spec.provider, &model, spec.cwd.as_deref().unwrap_or("."))?;
                for arg in crate::model_source_bridge::launch_args(&spec.provider, &model, &env)? { command.push(' '); command.push_str(&crate::delegate::shell_quote(&arg)); }
                for (name, value) in &env { cmd.env(format!("KLIDE_ROUTE_{name}"), value); }
                routed_env.extend(env);
            } else {
                cmd.env(key, value);
            }
        }
        cmd.arg(crate::pty_spawn::restore_source_env(&command, &routed_env));
        let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
        drop(pair.slave);

        let master = pair.master;
        let mut reader = master.try_clone_reader().map_err(|e| e.to_string())?;
        let writer = PtyWriter::spawn(master.take_writer().map_err(|e| e.to_string())?);
        let started_ms = now_ms();
        // Persist scrollback write-through so this session's history survives
        // an app restart (the PTY itself does not — reopening spawns a fresh
        // CLI, but the terminal repaints everything from before the restart).
        if let Some(dir) = scroll_dir.as_deref() {
            prune_scrollback(dir);
            upsert_scrollback_meta(
                dir,
                ScrollbackMeta {
                    session_id: spec.session_id.clone(),
                    provider: spec.provider.clone(),
                    cwd: spec.cwd.clone(),
                    task: spec.task.clone(),
                    model: spec.model.clone(),
                    resume_session_id: spec.resume_session_id.clone(),
                    mission_link: spec.mission_link.clone(),
                    started_ms,
                    ended_ms: None,
                    exit_outcome: None,
                    coord_secret_sha256: spec.coord_secret_sha256.clone(),
                },
            );
        }
        let disk_sink = scroll_dir
            .as_deref()
            .and_then(|dir| open_scrollback_sink(dir, &spec.session_id));
        let scrollback: Arc<Mutex<Scrollback>> = Arc::new(Mutex::new(Scrollback::new(disk_sink)));
        let updated_ms = Arc::new(AtomicI64::new(started_ms));
        let stop_requested = Arc::new(AtomicBool::new(false));
        self.sessions.lock().unwrap().insert(
            spec.session_id.clone(),
            HostedSession {
                writer,
                master,
                cwd: spec.cwd.clone(),
                provider: spec.provider.clone(),
                scrollback: scrollback.clone(),
                task: spec.task.clone(),
                model: spec.model.clone(),
                started_ms,
                updated_ms: updated_ms.clone(),
                stop_requested: stop_requested.clone(),
            },
        );

        let sessions = self.sessions.clone();
        let session_id = spec.session_id;
        // Resolve the session-id detector from the Delegate registry — both
        // hosts link the same crate, so the daemon runs it in-process too.
        let extract = spec
            .detect_session_id
            .then(|| crate::delegate::lookup(&spec.provider))
            .flatten();
        std::thread::spawn(move || {
            // Rate-limit output events without slowing the CLI: TUI agents
            // (claude's spinner especially) redraw constantly, and every event
            // crosses an IPC boundary. This thread only reads; the coalescer
            // emits at most once a frame, so a big redraw arrives whole.
            //
            // A batch joins the replay buffer as it is emitted, under the
            // sequence number it is emitted with: a reattaching terminal paints
            // history, then drops any live chunk it already saw.
            let (tx, emitter) = spawn_pty_coalescer({
                let (sink, session_id) = (sink.clone(), session_id.clone());
                move |chunk| {
                    let seq = scrollback.lock().unwrap().push(chunk.as_bytes());
                    sink.chunk(&session_id, &chunk, seq);
                    // A flood is held to one full batch a frame (16 MB/s), so
                    // the daemon's bounded queues outlast a client's hiccup.
                    if chunk.len() >= PTY_EMIT_MAX {
                        std::thread::sleep(PTY_EMIT_FRAME);
                    }
                }
            });
            let mut buf = [0u8; 65536];
            let mut matched_external_id = false;
            // A read can end in the middle of a multi-byte character; the
            // framer carries that tail into the next read instead of
            // painting `�` twice.
            let mut framer = crate::pty_frame::Utf8Framer::new();
            loop {
                let (chunk, eof) = match reader.read(&mut buf) {
                    Ok(0) | Err(_) => (framer.finish(), true),
                    Ok(n) => (framer.push(&buf[..n]), false),
                };
                if chunk.is_empty() {
                    // Either the child is gone, or this read ended inside a
                    // character and the whole of it is still pending.
                    if eof {
                        break;
                    }
                    continue;
                }
                updated_ms.store(now_ms(), Ordering::Relaxed);
                // Try to detect the CLI's own session ID from startup output
                // (only OpenCode announces one today).
                if !matched_external_id {
                    if let Some(capt) = extract.and_then(|d| d.extract_session_id(&chunk)) {
                        // Remember it in the persisted meta, so reopening this
                        // session after an app restart can `--resume` the CLI;
                        // the sink forwards it to app-side run mappings.
                        if let Some(dir) = scroll_dir.as_deref() {
                            update_scrollback_resume_id(dir, &session_id, &capt);
                        }
                        sink.external_id(&session_id, &capt);
                        matched_external_id = true;
                    }
                }
                if tx.send(chunk).is_err() {
                    break;
                }
            }
            // Every byte is in the log and on its way before the exit is told.
            drop(tx);
            let _ = emitter.join();
            let status = child.wait().ok();
            let outcome = PtyExitOutcome {
                exit_code: status
                    .as_ref()
                    .map(|status| status.exit_code())
                    .unwrap_or(1),
                signal: status
                    .as_ref()
                    .and_then(|status| status.signal().map(str::to_string)),
                stop_requested: stop_requested.load(Ordering::Relaxed),
            };
            // The CLI exited (finished, crashed, or was stopped). Drop our
            // handle, stamp the persisted meta so the recent-sessions list can
            // show a truthful "ended N ago" (sessions killed by the app
            // quitting have no stamp and fall back to the log's mtime), and
            // let the sink tell the frontend / clients.
            sessions.lock().unwrap().remove(&session_id);
            if let Some(dir) = scroll_dir.as_deref() {
                stamp_scrollback_ended(dir, &session_id, outcome.clone());
            }
            sink.exit(&session_id, &outcome);
        });

        Ok(())
    }

    /// Queue user/terminal input for the session's PTY; never waits for the CLI
    /// to read it. Returns `false` when no such session is live (the write is
    /// dropped, matching the previous behavior of silently ignoring writes to
    /// dead sessions).
    pub fn write(&self, session_id: &str, data: &str) -> Result<bool, String> {
        let sessions = self.sessions.lock().unwrap();
        let Some(session) = sessions.get(session_id) else {
            return Ok(false);
        };
        session.writer.try_queue(data.as_bytes().to_vec())?;
        session.updated_ms.store(now_ms(), Ordering::Relaxed);
        Ok(true)
    }

    pub fn resize(&self, session_id: &str, rows: u16, cols: u16) -> Result<(), String> {
        if rows == 0 || cols == 0 {
            return Ok(());
        }
        if let Some(session) = self.sessions.lock().unwrap().get_mut(session_id) {
            session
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

    /// Ask the CLI to stop (Ctrl-C + exit). The reader thread observes the
    /// real exit and does the cleanup, so the session stays listed until the
    /// process actually dies.
    pub fn stop(&self, session_id: &str) {
        if let Some(session) = self.sessions.lock().unwrap().remove(session_id) {
            session.stop_requested.store(true, Ordering::Relaxed);
            session.writer.queue_or_wait_aside(b"\x03exit\n".to_vec());
        }
    }

    /// The session's replay buffer. For a live session, prefer the disk log —
    /// it's a bounded superset of the in-memory ring that also holds history
    /// from before an app restart with the same session id; the ring is the
    /// fallback when persistence is off. For a dead session, serve the
    /// persisted log so the terminal can still repaint history.
    pub fn snapshot(&self, session_id: &str, scroll_dir: Option<&Path>) -> SessionSnapshot {
        if let Some(session) = self.sessions.lock().unwrap().get(session_id) {
            // Read bytes and seq under one lock so they always agree: every
            // byte in `data` is accounted for by `seq`, and the next live
            // chunk gets seq+1.
            let sb = session.scrollback.lock().unwrap();
            let bytes = sb
                .sink
                .as_ref()
                .and_then(|sink| fs::read(&sink.path).ok())
                .unwrap_or_else(|| sb.buf.iter().copied().collect());
            SessionSnapshot {
                data: String::from_utf8_lossy(&bytes).to_string(),
                seq: sb.seq,
                live: true,
            }
        } else {
            let bytes = scroll_dir
                .map(|dir| scrollback_log_path(dir, session_id))
                .and_then(|path| fs::read(path).ok())
                .unwrap_or_default();
            SessionSnapshot {
                data: String::from_utf8_lossy(&bytes).to_string(),
                seq: 0,
                live: false,
            }
        }
    }

    /// Every live session, unordered and without status — the hosting side
    /// joins its own status source and sorts.
    pub fn live_rows(&self) -> Vec<LiveSessionRow> {
        self.sessions
            .lock()
            .unwrap()
            .iter()
            .map(|(session_id, s)| LiveSessionRow {
                session_id: session_id.clone(),
                provider: s.provider.clone(),
                cwd: s.cwd.clone(),
                task: s.task.clone(),
                model: s.model.clone(),
                started_ms: s.started_ms,
                updated_ms: s.updated_ms.load(Ordering::Relaxed),
                buffered_bytes: s.scrollback.lock().unwrap().buf.len(),
            })
            .collect()
    }

}

/// Pure scan over the scrollback dir — separated so it can be tested against
/// a temp dir without a host, and public so the app can exclude live ids
/// gathered from BOTH hosts (in-process + daemon) when daemon mode is on.
pub fn scan_recent_sessions(dir: &Path, live_ids: &HashSet<String>) -> Vec<RecentDelegateSession> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        // Skip a write that is still in flight. The suffix check below would
        // already exclude it, but stating it keeps the two modules' contract
        // explicit rather than accidental.
        if crate::durable::is_tmp_path(&path) {
            continue;
        }
        let is_meta = path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.ends_with(".meta.json"))
            .unwrap_or(false);
        if !is_meta {
            continue;
        }
        let Some(meta) = fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<ScrollbackMeta>(&text).ok())
        else {
            continue;
        };
        if live_ids.contains(&meta.session_id) {
            continue;
        }
        let log = scrollback_log_path(dir, &meta.session_id);
        let (buffered_bytes, log_mtime_ms) = fs::metadata(&log)
            .map(|m| {
                let mtime = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64);
                (m.len(), mtime)
            })
            .unwrap_or((0, None));
        if buffered_bytes == 0 {
            continue; // nothing to replay
        }
        let suffix = format!(":{}", meta.provider);
        let convo_id = meta
            .session_id
            .strip_suffix(&suffix)
            .unwrap_or(&meta.session_id)
            .to_string();
        out.push(RecentDelegateSession {
            session_id: meta.session_id,
            convo_id,
            provider: meta.provider,
            cwd: meta.cwd,
            task: meta.task,
            model: meta.model,
            resume_session_id: meta.resume_session_id,
            started_ms: meta.started_ms,
            ended_ms: meta.ended_ms.or(log_mtime_ms),
            exit_outcome: meta.exit_outcome,
            buffered_bytes,
        });
    }
    out.sort_by(|a, b| {
        b.ended_ms
            .unwrap_or(b.started_ms)
            .cmp(&a.ended_ms.unwrap_or(a.started_ms))
    });
    out.truncate(8);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bytes(sb: &Scrollback) -> String {
        String::from_utf8_lossy(&sb.buf.iter().copied().collect::<Vec<u8>>()).to_string()
    }

    #[test]
    fn user_input_ignores_terminal_reports_but_keeps_real_keys() {
        // Housekeeping that must NOT clear a waiting/blocked status:
        assert!(!is_user_input("\x1b[I"), "focus in");
        assert!(!is_user_input("\x1b[O"), "focus out");
        assert!(
            !is_user_input("\x1b[I\x1b[O\x1b[I"),
            "focus churn on panel switches"
        );
        assert!(!is_user_input("\x1b[<65;10;5M"), "mouse wheel (SGR)");
        assert!(!is_user_input("\x1b[<0;3;7m"), "mouse release (SGR)");
        assert!(!is_user_input("\x1b[24;80R"), "cursor position report");
        assert!(!is_user_input("\x1b[?1;2c"), "device attributes reply");
        assert!(!is_user_input("\x1b[<65;10"), "report split across chunks");
        assert!(!is_user_input(""), "empty chunk");
        // Real interaction that must clear it:
        assert!(is_user_input("y"));
        assert!(is_user_input("\r"), "enter");
        assert!(is_user_input("\x1b[A"), "arrow key");
        assert!(is_user_input("\x1b[5~"), "page up");
        assert!(is_user_input("\x1b"), "bare escape key");
        assert!(is_user_input("\x1b[Iy"), "typing after a focus report");
        assert!(is_user_input("\x1b[200~hello\x1b[201~"), "bracketed paste");
    }

    #[test]
    fn push_returns_monotonic_seq() {
        let mut sb = Scrollback::default();
        assert_eq!(sb.push(b"a"), 1);
        assert_eq!(sb.push(b"b"), 2);
        assert_eq!(sb.push(b"c"), 3);
        assert_eq!(sb.seq, 3);
        assert_eq!(bytes(&sb), "abc");
    }

    #[test]
    fn buffer_is_capped_to_scrollback_cap_dropping_oldest() {
        let mut sb = Scrollback::default();
        // Write 10 KB more than the cap; only the newest SCROLLBACK_CAP bytes
        // should survive, and seq still counts every chunk.
        let chunk = vec![b'x'; 10 * 1024];
        let mut chunks = 0u64;
        let mut total = 0usize;
        while total < SCROLLBACK_CAP + 10 * 1024 {
            sb.push(&chunk);
            chunks += 1;
            total += chunk.len();
        }
        assert_eq!(sb.seq, chunks, "seq counts every chunk, even dropped ones");
        assert!(
            sb.buf.len() <= SCROLLBACK_CAP,
            "buffer never exceeds the cap"
        );
    }

    #[test]
    fn cap_keeps_the_newest_bytes() {
        let mut sb = Scrollback::default();
        // Fill exactly to the cap with 'a', then push one 'b' — the oldest 'a'
        // is dropped and 'b' lands at the end.
        sb.push(&vec![b'a'; SCROLLBACK_CAP]);
        sb.push(b"b");
        assert_eq!(sb.buf.len(), SCROLLBACK_CAP);
        assert_eq!(*sb.buf.back().unwrap(), b'b');
        assert_eq!(*sb.buf.front().unwrap(), b'a');
    }

    // ── Throughput ────────────────────────────────────────────────────────

    /// Every chunk with its sequence number, then the exit.
    #[cfg(unix)]
    enum Seen {
        Chunk(String, u64),
        Exit,
    }

    #[cfg(unix)]
    struct RecordingSink(std::sync::mpsc::Sender<Seen>);

    #[cfg(unix)]
    impl PtyEventSink for RecordingSink {
        fn chunk(&self, _: &str, data: &str, seq: u64) {
            let _ = self.0.send(Seen::Chunk(data.to_string(), seq));
        }
        fn exit(&self, _: &str, _: &PtyExitOutcome) {
            let _ = self.0.send(Seen::Exit);
        }
        fn external_id(&self, _: &str, _: &str) {}
    }

    #[cfg(unix)]
    fn host_running(command: &str, dir: Option<PathBuf>) -> (SessionHost, std::sync::mpsc::Receiver<Seen>) {
        let (tx, rx) = std::sync::mpsc::channel();
        let host = SessionHost::default();
        host.spawn(
            SpawnSpec {
                session_id: "s".to_string(),
                provider: "claude-code".to_string(),
                cwd: None,
                command: command.to_string(),
                env: Vec::new(),
                task: None,
                model: None,
                resume_session_id: None,
                mission_link: None,
                detect_session_id: false,
                coord_secret_sha256: None,
            },
            dir,
            Arc::new(RecordingSink(tx)),
        )
        .unwrap();
        (host, rx)
    }

    /// A CLI resuming a long session prints hundreds of kilobytes at once. It
    /// used to arrive at 55 KB/s (these 400 KB took 7 s), the CLI blocked
    /// meanwhile. A terminal attaching in the middle paints the replay and the
    /// chunks after it, with nothing missing and nothing twice.
    #[cfg(unix)]
    #[test]
    fn a_big_redraw_arrives_at_once_and_a_reattach_joins_it_mid_way() {
        let dir = temp_scroll_dir("throughput");
        let lines = 10_000;
        let (host, seen) = host_running(
            &format!("stty -opost; i=0; while [ $i -lt {lines} ]; do printf '%039d\\n' $i; i=$((i+1)); done; sleep 1"),
            Some(dir.clone()),
        );
        let wait = std::time::Duration::from_secs(20);
        let (mut live, mut chunks, mut replay) = (String::new(), 0, None);
        let started = std::time::Instant::now();
        let mut printed = None;
        while let Ok(Seen::Chunk(data, seq)) = seen.recv_timeout(wait) {
            chunks += 1;
            assert_eq!(seq, chunks, "one number per emitted batch");
            live.push_str(&data);
            match &mut replay {
                None => {
                    let snapshot = host.snapshot("s", Some(&dir));
                    replay = Some((snapshot.data, snapshot.seq));
                }
                Some((painted, through)) if seq > *through => painted.push_str(&data),
                Some(_) => {}
            }
            if live.len() >= lines * 40 {
                printed.get_or_insert_with(|| started.elapsed());
            }
        }
        let expected: String = (0..lines).map(|i| format!("{i:039}\n")).collect();
        assert!(live.ends_with(&expected), "{} of {} bytes", live.len(), expected.len());
        assert_eq!(replay.unwrap().0, live);
        assert!(printed.unwrap() < std::time::Duration::from_secs(4), "took {printed:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    /// Input goes to the CLI in order without the caller waiting for the CLI to
    /// read it: `delegate_pty_write` runs on the main thread, and a paste into a
    /// busy CLI used to freeze the window until it read again.
    #[cfg(unix)]
    #[test]
    fn a_paste_into_a_busy_cli_returns_at_once_and_arrives_whole() {
        let paste = "0123456789abcdef".repeat(2_048);
        let (host, seen) = host_running(
            &format!("stty raw -echo; echo ready; sleep 2; head -c {} | cksum; exit 0", paste.len() + 3),
            None,
        );
        let wait = std::time::Duration::from_secs(20);
        let mut out = String::new();
        while !out.contains("ready") {
            let Ok(Seen::Chunk(data, _)) = seen.recv_timeout(wait) else { panic!("no prompt: {out}") };
            out.push_str(&data);
        }
        let started = std::time::Instant::now();
        assert!(host.write("s", &paste).unwrap());
        assert!(host.write("s", "end").unwrap());
        assert!(started.elapsed() < std::time::Duration::from_millis(500), "the paste waited for the CLI");
        while let Ok(Seen::Chunk(data, _)) = seen.recv_timeout(wait) {
            out.push_str(&data);
        }
        let mut sum = std::process::Command::new("cksum")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        sum.stdin.take().unwrap().write_all(format!("{paste}end").as_bytes()).unwrap();
        let expected = String::from_utf8(sum.wait_with_output().unwrap().stdout).unwrap();
        assert!(out.contains(expected.trim()), "expected {expected:?} in {out:?}");
    }

    // ── Scrollback persistence ────────────────────────────────────────────

    struct ExitSink(std::sync::mpsc::Sender<()>);

    impl PtyEventSink for ExitSink {
        fn chunk(&self, _: &str, _: &str, _: u64) {}
        fn exit(&self, _: &str, _: &PtyExitOutcome) {
            let _ = self.0.send(());
        }
        fn external_id(&self, _: &str, _: &str) {}
    }

    /// The bridge recognises a child after an app restart by the hash in its
    /// spawn record, so a spawn must write it there.
    #[test]
    fn a_spawn_records_its_coordination_secret_hash() {
        let dir = temp_scroll_dir("secret-hash");
        let (exited, exit) = std::sync::mpsc::channel();
        let sid = "convo-5:claude-code";
        let host = SessionHost::default();
        host.spawn(
            SpawnSpec {
                session_id: sid.to_string(),
                provider: "claude-code".to_string(),
                cwd: None,
                command: "exit 0".to_string(),
                env: Vec::new(),
                task: None,
                model: None,
                resume_session_id: None,
                mission_link: None,
                detect_session_id: false,
                coord_secret_sha256: Some("feedface".to_string()),
            },
            Some(dir.clone()),
            Arc::new(ExitSink(exited)),
        )
        .unwrap();
        assert_eq!(meta_for(&dir, sid).coord_secret_sha256.as_deref(), Some("feedface"));
        // Wait for the exit handler to finish writing the first spawn's meta
        // before simulating a later spawn on the same session id.
        exit.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        // A later spawn without wiring must not inherit the old hash.
        upsert_scrollback_meta(&dir, spawn_meta(sid, "claude-code", 9_000));
        assert!(meta_for(&dir, sid).coord_secret_sha256.is_none());
        let _ = fs::remove_dir_all(dir);
    }

    fn temp_scroll_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "klide-scrollback-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn meta_for(dir: &Path, session_id: &str) -> ScrollbackMeta {
        read_scrollback_meta(dir, session_id).expect("meta on disk")
    }

    fn spawn_meta(session_id: &str, provider: &str, started_ms: i64) -> ScrollbackMeta {
        ScrollbackMeta {
            session_id: session_id.to_string(),
            provider: provider.to_string(),
            cwd: Some("/tmp/ws".to_string()),
            task: Some("fix the tests".to_string()),
            model: None,
            resume_session_id: None,
            mission_link: None,
            started_ms,
            ended_ms: None,
            exit_outcome: None,
            coord_secret_sha256: None,
        }
    }

    #[test]
    fn sink_mirrors_pushed_bytes_to_disk() {
        let dir = temp_scroll_dir("mirror");
        let sid = "convo-1:claude-code";
        let mut sb = Scrollback::new(open_scrollback_sink(&dir, sid));
        sb.push(b"hello ");
        sb.push(b"world");
        let log = fs::read(scrollback_log_path(&dir, sid)).unwrap();
        assert_eq!(log, b"hello world");
        assert_eq!(sb.seq, 2, "persistence never affects the seq contract");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn disk_log_compacts_to_the_ring_once_past_the_disk_cap() {
        let dir = temp_scroll_dir("compact");
        let sid = "convo-2:codex";
        let mut sb = Scrollback::new(open_scrollback_sink(&dir, sid));
        let chunk = vec![b'x'; 64 * 1024];
        let mut written = 0usize;
        while written <= SCROLLBACK_DISK_CAP {
            sb.push(&chunk);
            written += chunk.len();
        }
        let log = fs::read(scrollback_log_path(&dir, sid)).unwrap();
        assert!(
            log.len() <= SCROLLBACK_DISK_CAP,
            "log stays bounded ({} bytes)",
            log.len()
        );
        let ring: Vec<u8> = sb.buf.iter().copied().collect();
        assert!(
            log.len() >= ring.len(),
            "log remains a superset of the ring"
        );
        assert_eq!(
            &log[log.len() - ring.len()..],
            ring.as_slice(),
            "log tail equals the ring"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn reopening_an_oversized_log_trims_it_to_the_newest_tail() {
        let dir = temp_scroll_dir("reopen");
        let sid = "convo-3:opencode";
        let path = scrollback_log_path(&dir, sid);
        // A log left oversized by a previous run (e.g. compaction never fired
        // because the app was killed mid-session).
        let mut oversized = vec![b'o'; SCROLLBACK_DISK_CAP + 8 * 1024];
        let tail_marker = b"NEWEST";
        oversized.extend_from_slice(tail_marker);
        fs::write(&path, &oversized).unwrap();

        let sink = open_scrollback_sink(&dir, sid).expect("sink opens");
        assert!(sink.len as usize <= SCROLLBACK_CAP);
        let trimmed = fs::read(&path).unwrap();
        assert!(trimmed.ends_with(tail_marker), "newest bytes survive");
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn scrollback_logs_are_private_new_or_old() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_scroll_dir("private");
        let fresh = "convo-p1:claude-code";
        open_scrollback_sink(&dir, fresh).expect("sink opens");
        let mode = |sid: &str| fs::metadata(scrollback_log_path(&dir, sid)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(fresh), 0o600);
        // A log an older build left world-readable is tightened on reopen.
        let old = "convo-p2:codex";
        fs::write(scrollback_log_path(&dir, old), b"old").unwrap();
        fs::set_permissions(scrollback_log_path(&dir, old), fs::Permissions::from_mode(0o644)).unwrap();
        open_scrollback_sink(&dir, old).expect("sink opens");
        assert_eq!(mode(old), 0o600);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn meta_upsert_keeps_earliest_start_and_known_resume_id() {
        let dir = temp_scroll_dir("meta");
        let sid = "convo-4:claude-code";
        // First spawn of the conversation.
        upsert_scrollback_meta(&dir, spawn_meta(sid, "claude-code", 1_000));
        update_scrollback_resume_id(&dir, sid, "cli-session-uuid");
        stamp_scrollback_ended(
            &dir,
            sid,
            PtyExitOutcome {
                exit_code: 0,
                signal: None,
                stop_requested: false,
            },
        );
        let ended = meta_for(&dir, sid);
        assert!(ended.ended_ms.is_some());
        assert_eq!(
            ended.exit_outcome,
            Some(PtyExitOutcome {
                exit_code: 0,
                signal: None,
                stop_requested: false,
            })
        );

        // Respawn (same conversation, later, no resume arg): the original
        // start and the detected resume id survive, the ended stamp clears.
        upsert_scrollback_meta(&dir, spawn_meta(sid, "claude-code", 5_000));
        let meta = meta_for(&dir, sid);
        assert_eq!(meta.started_ms, 1_000);
        assert_eq!(meta.resume_session_id.as_deref(), Some("cli-session-uuid"));
        assert!(meta.ended_ms.is_none(), "live again — no ended stamp");
        assert!(
            meta.exit_outcome.is_none(),
            "a new live run has no exit yet"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn recent_sessions_skip_live_ids_and_sort_newest_first() {
        let dir = temp_scroll_dir("recent");
        for (sid, provider, started, ended) in [
            // convo-a: killed by an app quit — no clean ended stamp. Its log's
            // mtime (written just now) dates it, which also makes it newest.
            ("convo-a:claude-code", "claude-code", 1_000, None),
            ("convo-b:codex", "codex", 1_500, Some(9_000)),
            ("convo-live:claude-code", "claude-code", 3_000, None),
        ] {
            let mut meta = spawn_meta(sid, provider, started);
            meta.ended_ms = ended;
            write_scrollback_meta(&dir, &meta);
            fs::write(scrollback_log_path(&dir, sid), b"some scrollback").unwrap();
        }
        // A meta with an EMPTY log (nothing to replay) must not be listed.
        write_scrollback_meta(&dir, &spawn_meta("convo-empty:codex", "codex", 100));

        let live: HashSet<String> = ["convo-live:claude-code".to_string()].into();
        let recent = scan_recent_sessions(&dir, &live);
        let ids: Vec<&str> = recent.iter().map(|s| s.session_id.as_str()).collect();
        assert!(!ids.contains(&"convo-live:claude-code"), "live is excluded");
        assert!(!ids.contains(&"convo-empty:codex"), "empty log is excluded");
        // The app-killed session lists first: its mtime-derived end (now) is
        // newer than convo-b's clean stamp.
        assert_eq!(ids, ["convo-a:claude-code", "convo-b:codex"]);
        assert_eq!(recent[0].convo_id, "convo-a");
        assert_eq!(recent[0].buffered_bytes, 15);
        assert!(
            recent[0].ended_ms.is_some(),
            "no clean stamp — dated by the log's mtime"
        );
        let _ = fs::remove_dir_all(dir);
    }
}
