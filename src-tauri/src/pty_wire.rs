//! The `ptyd` wire vocabulary: one [`Request`] per line in, one [`Response`]
//! line back, and [`Event`]s pushed to subscribed connections.
//!
//! Shared by Unix domain sockets, private Windows filesystem sockets,
//! and SSH stdio relays. Keeping the vocabulary portable lets clients replay
//! the same durable transcript regardless of the host operating system.

pub const PROTOCOL_VERSION: u32 = 3;

/// Remote installations persist across desktop rebuilds. Release version and
/// wire protocol are the compatibility contract; the source id is diagnostic.
/// Bump the release version when a host behavior fix must reach installations,
/// and the protocol when changing the client/host contract incompatibly.
pub(crate) fn remote_host_compatible(version: &str, protocol: u32) -> bool {
    version == env!("CARGO_PKG_VERSION") && protocol == PROTOCOL_VERSION
}

pub(crate) fn remote_host_identity_compatible(identity: &str) -> bool {
    let fields: Vec<_> = identity.split_whitespace().collect();
    if fields.len() != 3 {
        return false;
    }
    fields[1].parse().is_ok_and(|protocol| remote_host_compatible(fields[0], protocol))
}

/// A compatible helper built from other host source than this app: it runs,
/// but without what changed in the host since (a capability, a fix). Worth an
/// update, never a reason to refuse it. An app that could not name its own
/// source (no git at build time) never calls a helper behind.
/// `machines::helper_verdict` reads it against `KLIDE_HOST_SOURCE`.
pub(crate) fn host_source_behind(identity: &str, ours: &str) -> bool {
    ours != "unknown" && remote_host_identity_compatible(identity)
        && identity.split_whitespace().nth(2).is_some_and(|theirs| theirs != ours)
}

/// Which binary a process is running, captured once at start: the executable's
/// length and modification time. The package version alone does not change on
/// a rebuild, so without this a daemon started before `cargo build` would keep
/// running the old Harness for every background chat that follows.
pub fn build_id() -> &'static str {
    static BUILD: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    BUILD.get_or_init(|| std::env::current_exe().map(|exe| file_id(&exe)).unwrap_or_default())
}

/// The app on disk is no longer the one running: Klide was updated while open.
/// A helper launched now would be the new build, which this one won't use.
pub fn replaced_on_disk() -> bool {
    std::env::current_exe().map(|exe| file_id(&exe)).unwrap_or_default() != build_id()
}

fn file_id(exe: &std::path::Path) -> String {
    std::fs::metadata(exe)
        .map(|meta| {
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_nanos());
            format!("{}-{modified}", meta.len())
        })
        .unwrap_or_default()
}

use crate::pty_host::{
    DelegateMissionLink, LiveSessionRow, PtyExitOutcome, SessionSnapshot,
};

/// API keys on the wire. Its `Debug` names the providers only, so a request
/// logged or panicked with `{:?}` never prints a key.
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(transparent)]
pub struct SecretKeys(pub std::collections::BTreeMap<String, String>);

impl std::fmt::Debug for SecretKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_set().entries(self.0.keys()).finish()
    }
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Request {
    /// Must be the first line on every connection, carrying the token from
    /// [`token_path`]. No ack on success — the next request's response is
    /// the ack. A wrong or missing token gets one `Err` line and a closed
    /// connection.
    Auth {
        token: String,
    },
    /// Liveness + version check. A client seeing a version mismatch after an
    /// app upgrade asks the daemon to shut down and starts a fresh one.
    Ping,
    /// Upgrade this connection to an event stream.
    Subscribe,
    /// Ask the daemon to exit once this response is written. Sessions die
    /// with it — the client is expected to have drained/warned first.
    Shutdown,
    PrepareUpgrade,
    RemoteIdentity,
    ReuseOrCd {
        session_id: String,
        cwd: Option<String>,
    },
    Spawn {
        session_id: String,
        provider: String,
        cwd: Option<String>,
        command: String,
        env: Vec<(String, String)>,
        task: Option<String>,
        model: Option<String>,
        resume_session_id: Option<String>,
        mission_link: Option<DelegateMissionLink>,
        /// Whether the daemon should watch output for the CLI announcing its
        /// own session id (`delegate::lookup(provider)` — the daemon links
        /// the same crate, so the detector runs in-process here too).
        detect_session_id: bool,
        /// sha256 of the session's bridge secret, for its scrollback meta.
        /// Defaulted so an older app talking to a newer daemon still spawns.
        #[serde(default)]
        coord_secret_sha256: Option<String>,
    },
    Write {
        session_id: String,
        data: String,
    },
    Resize {
        session_id: String,
        rows: u16,
        cols: u16,
    },
    Stop {
        session_id: String,
    },
    Snapshot {
        session_id: String,
    },
    LiveRows,
    /// macOS key memory (`secret_wall::vault`): replace every key this Run
    /// host holds with exactly `keys`. Refused unless this daemon is the
    /// memory vault; a host older than the variant answers "bad request".
    /// Advertised as `key-memory` in `ptyd capabilities`, not a protocol bump.
    /// `scope` says which part `keys` replaces; absent, all of it.
    SetKeys {
        keys: SecretKeys,
        #[serde(default, skip_serializing_if = "crate::machine_inference::Scope::is_all")]
        scope: crate::machine_inference::Scope,
    },
    /// The providers the memory vault holds, with fingerprints — never values.
    KeyManifest,
    ChatStart {
        request: Box<crate::agent::types::StartRunRequest>,
        runs_dir: std::path::PathBuf,
    },
    RemotePeer {
        checkout: String, repo: Option<String>, run_id: String, key: String,
        action: crate::agent::remote_machine::peer::Exchange,
    },
    RemoteStart {
        request: Box<crate::agent::types::StartRunRequest>,
        checkout: String,
        #[serde(default)]
        expected_seq: Option<u64>,
    },
    /// A named checkout over an authenticated SSH connection. A single ID
    /// revalidates the choice before a client publishes its local binding.
    RemoteConversations { checkout: String, repo: Option<String>, run_id: Option<String> },
    /// A moved conversation's settings, so a phone paired with this machine
    /// can send its next turn (`remote_machine::keep_on_host`). Answers `Ok`.
    RemoteKeepForPhone { request: Box<crate::agent::types::StartRunRequest>, checkout: String },
    RemoteRead { run_id: String, from_seq: u64, limit: usize },
    /// One page of a conversation moving here from the Mac (`remote_machine::move_to_machine`).
    /// The first page (`from_seq == 0`) creates the worktree at `start`, a
    /// snapshot of the Mac's files, and resets it to `base` so uncommitted work
    /// stays uncommitted; `last` publishes the transcript the pages built.
    RemoteImport {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        opencode_session: Option<String>,
        run_id: String,
        checkout: String,
        start: String,
        base: String,
        local_root: String,
        from_seq: u64,
        events: Vec<crate::agent::types::AgentEvent>,
        last: bool,
    },
    /// One page of the CLI's own session file for a conversation moving
    /// here, sent before its Transcript (`remote_machine::import_session_on_host`).
    RemoteImportSession {
        run_id: String,
        provider: String,
        session: String,
        local_root: String,
        from_line: u64,
        lines: Vec<String>,
        last: bool,
    },
    /// Bringing a conversation back to the Mac: snapshot its worktree into
    /// `refs/klide/returns/<id>` and say what the Mac needs to fetch.
    RemoteExportPrepare { run_id: String },
    /// One page of the conversation's CLI session file, for the trip back.
    RemoteSessionRead { run_id: String, provider: String, session: String, from_line: u64 },
    /// The Mac has everything: archive this machine's copy (never deleted).
    RemoteRelease { run_id: String },
    RemoteChanges { run_id: String },
    ChatStatus { run_id: String },
    ChatList,
    /// Read a page from the desktop conversation store on this machine.
    ChatRead { run_id: String, from_seq: u64, limit: usize },
    ChatOperations { run_id: String },
    ChatOperationReply { operation_id: String, result: Result<serde_json::Value, String> },
    ChatControl { run_id: String, control: ChatControl },
    CompanionAnswer { run_id: String, from_seq: u64, card_id: String, reply: CompanionReply },
    /// A paired phone's next message: a new turn on the settings of the
    /// conversation's last turn started here. Answers `ChatStarted`.
    CompanionSend { run_id: String, text: String },
    /// A paired phone's new conversation `run_id`, on the settings of
    /// `from_run_id`'s last turn here (project, model, mode), with none of
    /// its history or CLI session. Answers `ChatStarted`.
    CompanionNew { from_run_id: String, run_id: String, text: String },
    /// Conversations a phone may follow or write to: running, or one whose
    /// last turn this host started. Answers `ChatList`.
    CompanionRuns,
    // NOTE: there is deliberately no `Recent` here. It existed, and was served,
    // but `pty.rs` never sent it — `delegate_pty_recent_sessions` scans the
    // shared scrollback dir directly, which is identical from either host. It
    // was an artefact of maintaining this list by hand alongside
    // `SessionHost`'s methods rather than deriving one from the other.
}

/// An approved Mission operation still belongs to the app's Mission supervisor.
/// The daemon keeps this request pending across GUI disconnects; reopening
/// replays it through the existing idempotent Mission dispatch path.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct ChatOperation {
    pub id: String,
    pub run_id: String,
    pub workspace_root: String,
    pub request: crate::missions::orchestration::Request,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChatControl {
    Stop,
    Permission { #[serde(default, skip_serializing_if = "Option::is_none")] request_id: Option<String>, decision: serde_json::Value },
    Diff { #[serde(default, skip_serializing_if = "Option::is_none")] request_id: Option<String>, decision: serde_json::Value },
    Question { #[serde(default, skip_serializing_if = "Option::is_none")] request_id: Option<String>, answer: String },
    CommandPolicy { auto_approve: bool },
    /// The edit half of the Goal policy. A host older than this variant
    /// answers "bad request"; the client treats that as nothing applied.
    EditPolicy { auto_apply: bool },
    /// The window's side of an app-preview request (`agent/preview_inspect.rs`):
    /// its question is on screen, the user said yes, or here is the answer.
    PreviewAsking { request_id: String },
    PreviewClaim { request_id: String },
    PreviewReply { request_id: String, answer: String },
}

/// Choices a paired device can make on a single, live delegate card.
#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum CompanionReply {
    Approve {},
    Deny {},
    Answer { text: String },
}

pub(crate) const COMPANION_APPROVAL_REQUIRES_MAC: &str =
    "Klide cannot verify sandboxed execution for this action. Review it on the Mac to approve.";

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    RemotePeer { answer: Option<String> },
    RemoteConversations { rows: Vec<RemoteConversation> },
    RemoteIdentity { source: String },
    RemoteChanges { diff: String, status: String, worktree: String },
    RemoteExported { commit: String, head: String, base: String, worktree: String, worktree_real: String, #[serde(default)] session: Option<(String, String)> },
    RemoteSessionLines { lines: Vec<String>, next_line: u64, more: bool },
    RemoteEvents { events: Vec<crate::agent::types::AgentEvent>, next_seq: u64, #[serde(default)] more: bool },
    ChatStarted { from_seq: u64 },
    ChatEvents { events: Vec<crate::agent::types::AgentEvent>, next_seq: u64, more: bool },
    ChatOperations { operations: Vec<ChatOperation> },
    Pong {
        version: String,
        pid: u32,
        #[serde(default)]
        protocol: u32,
        /// [`build_id`] of the serving binary; empty from older daemons.
        #[serde(default)]
        build: String,
    },
    ChatStatus { status: Option<String>, from_seq: u64 },
    ChatList { runs: std::collections::HashMap<String, String> },
    ChatControlled { answered: bool },
    Subscribed,
    Ok,
    /// Answer to `SetKeys` / `KeyManifest`: provider → fingerprint.
    KeyManifest { keys: std::collections::BTreeMap<String, String> },
    Err {
        message: String,
    },
    Reused {
        reused: bool,
    },
    Wrote {
        wrote: bool,
    },
    Snapshot(SessionSnapshot),
    LiveRows {
        rows: Vec<LiveSessionRow>,
    },
}

/// Pushed to subscribed connections — the socket twin of the app's
/// `delegate-pty:*` Tauri events plus the external-id detection callback.
#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    ChatOperation { operation: ChatOperation },
    Chat { run_id: String, seq: u64, event: crate::agent::types::AgentEvent },
    /// A Run this host owns moved the Workspace's coordination journal; the
    /// app relays it to its panels as the app's own supervisor would.
    CoordinationChanged { workspace_root: String, seq: u64 },
    Chunk {
        session_id: String,
        data: String,
        seq: u64,
    },
    Exit {
        session_id: String,
        outcome: PtyExitOutcome,
    },
    ExternalId {
        session_id: String,
        external_id: String,
    },
}

/// Largest line accepted on the ptyd wire, in either direction. Events can
/// carry tool output, but a line with no newline must not grow without bound:
/// a peer — or anything that can sit inside the connection — could otherwise
/// OOM the process, on the daemon side before auth is even checked.
pub const MAX_WIRE_LINE: usize = 8 * 1024 * 1024;

/// `BufRead::lines`, capped: read one line (without the trailing newline),
/// `Ok(None)` at EOF. A line longer than [`MAX_WIRE_LINE`] is an
/// `InvalidData` error; the caller should drop the connection.
pub fn read_line_capped(
    reader: &mut impl std::io::BufRead,
) -> std::io::Result<Option<String>> {
    read_line_capped_with(reader, MAX_WIRE_LINE)
}

/// [`read_line_capped`] with an explicit cap, so tests don't need 8 MiB.
pub fn read_line_capped_with(
    reader: &mut impl std::io::BufRead,
    max: usize,
) -> std::io::Result<Option<String>> {
    use std::io::{BufRead, Read};
    let mut buf: Vec<u8> = Vec::new();
    // `take` bounds the read itself: a bare `read_until` keeps buffering
    // until a newline or EOF, so a peer that never sends one would grow the
    // buffer without limit before any length check ran.
    let limit = max as u64 + 1;
    reader.by_ref().take(limit).read_until(b'\n', &mut buf)?;
    if buf.last() == Some(&b'\n') {
        buf.pop();
        return Ok(Some(String::from_utf8_lossy(&buf).into_owned()));
    }
    if buf.len() > max {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("wire line exceeds {max} bytes"),
        ));
    }
    Ok(if buf.is_empty() {
        None
    } else {
        Some(String::from_utf8_lossy(&buf).into_owned())
    })
}


#[cfg(test)]
mod tests {
    //! The fence these types were behind, pinned.
    //!
    //! Historically `pty_daemon.rs` and `pty_client.rs` carried `#![cfg(unix)]`; an inner
    //! file-level cfg *empties* a module rather than removing it — so on a
    //! non-unix target the modules still existed, and every name inside them
    //! stopped resolving. `pty.rs` imports the wire enums and calls the client
    //! unconditionally, so the entire delegate layer failed to compile off unix.
    //!
    //! These source guards catch reintroduced module gates. Native CI builds
    //! and runtime smoke tests provide the platform acceptance separately.
    use super::*;

    #[test]
    fn a_replaced_app_is_another_build() {
        assert!(!replaced_on_disk());
        let exe = std::env::temp_dir().join(format!("klide-build-{}", crate::agent::transcripts::run_id()));
        std::fs::write(&exe, "old").unwrap();
        let before = file_id(&exe);
        assert_eq!(file_id(&exe), before);
        std::fs::write(&exe, "newer").unwrap();
        assert_ne!(file_id(&exe), before);
        std::fs::remove_file(exe).unwrap();
    }

    #[test]
    fn a_key_request_round_trips_and_never_prints_a_key() {
        let keys = SecretKeys([("openrouter".to_string(), "sk-or-secret".to_string())].into());
        let request = Request::SetKeys { keys: keys.clone(), scope: Default::default() };
        assert!(!format!("{request:?}").contains("sk-or-secret"));
        assert!(format!("{request:?}").contains("openrouter"));
        let line = serde_json::to_string(&request).unwrap();
        assert_eq!(line, r#"{"type":"set_keys","keys":{"openrouter":"sk-or-secret"}}"#);
        assert!(matches!(serde_json::from_str::<Request>(&line).unwrap(), Request::SetKeys { keys: back, .. } if back == keys));
        assert_eq!(serde_json::to_string(&Request::KeyManifest).unwrap(), r#"{"type":"key_manifest"}"#);
    }

    #[test]
    fn remote_helper_survives_desktop_rebuilds_but_rejects_incompatible_versions() {
        use super::{remote_host_identity_compatible, PROTOCOL_VERSION};
        let version = env!("CARGO_PKG_VERSION");
        for source in ["f909940f2c00dc97a8aa29e5e43a3025692e8927", "local-desktop-rebuild"] {
            assert!(remote_host_identity_compatible(&format!("{version} {PROTOCOL_VERSION} {source}")), "compatible helper was rejected for source {source}");
        }
        assert!(!remote_host_identity_compatible(&format!("0.0.0 {PROTOCOL_VERSION} old")));
        assert!(!remote_host_identity_compatible(&format!("{version} {} old", PROTOCOL_VERSION + 1)));
        for malformed in ["", version, "invalid identity", "0.7.1 3 source extra"] {
            assert!(!remote_host_identity_compatible(malformed));
        }
    }

    #[test]
    fn a_compatible_helper_from_older_host_source_is_behind_not_refused() {
        use super::{host_source_behind, PROTOCOL_VERSION};
        let version = env!("CARGO_PKG_VERSION");
        let identity = |source: &str| format!("{version} {PROTOCOL_VERSION} {source}");
        assert!(host_source_behind(&identity("old"), "new"));
        assert!(!host_source_behind(&identity("new"), "new"));
        assert!(!host_source_behind(&identity("old"), "unknown"), "an app without its own source never asks");
        assert!(!host_source_behind(&format!("0.0.0 {PROTOCOL_VERSION} old"), "new"), "incompatible is outdated, not behind");
    }


    /// Is `src` gated as a whole? Matches the inner attribute as its own line,
    /// so a doc comment that merely *mentions* it doesn't count.
    fn is_module_gated(src: &str) -> bool {
        src.lines().any(|l| l.trim() == "#![cfg(unix)]")
    }

    /// Everything before the test module — these tests name the very strings
    /// they search for.
    fn production_half(src: &str) -> &str {
        match src.find("#[cfg(test)]") {
            Some(i) => &src[..i],
            None => src,
        }
    }

    #[test]
    fn the_wire_vocabulary_is_not_unix_gated() {
        let src = production_half(include_str!("pty_wire.rs"));
        assert!(
            !is_module_gated(src),
            "these enums are pure serde over portable pty_host types — gating \
             them is what broke the non-unix build"
        );
        assert!(
            !src.contains("std::os::unix"),
            "nothing unix-specific belongs in the wire module"
        );
    }

    #[test]
    fn pty_takes_the_wire_types_from_here_not_from_the_daemon() {
        let src = production_half(include_str!("pty.rs"));
        assert!(
            src.contains("use crate::pty_wire::{"),
            "pty.rs must name the wire types through the portable module"
        );
        assert!(
            !src.contains("use crate::pty_daemon::{"),
            "importing them through the `#![cfg(unix)]` daemon module is the \
             exact break this split removed"
        );
    }

    #[test]
    fn read_line_capped_reads_lines_eof_and_refuses_overlong_lines() {
        use std::io::Cursor;
        let mut c = Cursor::new(b"first\nsecond\n".to_vec());
        assert_eq!(read_line_capped_with(&mut c, 64).unwrap().as_deref(), Some("first"));
        assert_eq!(read_line_capped_with(&mut c, 64).unwrap().as_deref(), Some("second"));
        assert_eq!(read_line_capped_with(&mut c, 64).unwrap(), None);
        // No newline and over the cap: an error, so the caller drops the connection.
        let mut big = Cursor::new(vec![b'x'; 100]);
        assert!(read_line_capped_with(&mut big, 64).is_err());
        // A live peer that never sends a newline: the read stops at the cap
        // instead of buffering the whole stream.
        let mut endless = std::io::BufReader::new(std::io::repeat(b'x'));
        assert!(read_line_capped_with(&mut endless, 64).is_err());
        // Exactly at the cap is still a line.
        let mut edge = Cursor::new([vec![b'y'; 64], b"\nnext\n".to_vec()].concat());
        assert_eq!(read_line_capped_with(&mut edge, 64).unwrap().map(|l| l.len()), Some(64));
        assert_eq!(read_line_capped_with(&mut edge, 64).unwrap().as_deref(), Some("next"));
        // No newline but within the cap: EOF tail is returned as-is.
        let mut tail = Cursor::new(b"tail-no-newline".to_vec());
        assert_eq!(
            read_line_capped_with(&mut tail, 64).unwrap().as_deref(),
            Some("tail-no-newline")
        );
    }

    #[test]
    fn the_client_answers_on_every_target() {
        let src = include_str!("pty_client.rs");
        assert!(
            !is_module_gated(src),
            "pty_client is imported unconditionally by pty.rs; it must present \
             its three calls on every target"
        );
        // Each entry point now has one portable implementation: both Unix sockets
        // and the Windows private local socket use the same wire.
        for call in ["pub fn request(", "pub fn ensure_daemon(", "pub fn subscribe("] {
            assert_eq!(
                src.matches(call).count(),
                1,
                "{call} must have one portable implementation"
            );
        }
    }
}

/// Project-scoped metadata only. The transcript stays on the machine until opened.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConversation {
    pub id: String,
    pub title: String,
    pub updated_at: i64,
    pub active: bool,
}
