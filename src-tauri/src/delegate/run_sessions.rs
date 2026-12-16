//! The CLI session each Klide conversation last continued, on disk.
//!
//! `chat::SESSIONS` keeps it in memory, which is enough while one process
//! runs every turn. Two things need it beyond that process: a conversation
//! moving to a machine carries the CLI's own session file with it
//! (`remote_machine`, docs/MACHINE_SWAP.md slice 1), and a turn after an app
//! or `klide ptyd` restart can resume instead of starting cold. A stale id
//! costs nothing: a session the CLI no longer has fails the spawn and the turn
//! takes the cold path (`chat::run_subscription_chat`).
//!
//! One small file per conversation, `~/.klide/run-sessions/<run>.json`,
//! `{ "<provider>": "<session>" }`, replaced atomically: the app and `klide
//! ptyd` may both write it, and the last turn's id is the live one.

use std::collections::BTreeMap;
use std::path::PathBuf;

type Sessions = BTreeMap<String, String>;

fn dir() -> Option<PathBuf> {
    #[cfg(test)]
    {
        TEST_DIR.with(|p| p.borrow().clone())
    }
    #[cfg(not(test))]
    {
        crate::cli::home_dir_path().map(|home| home.join(".klide").join("run-sessions"))
    }
}

#[cfg(test)]
thread_local! {
    static TEST_DIR: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) fn use_test_dir(path: Option<PathBuf>) {
    TEST_DIR.with(|p| *p.borrow_mut() = path);
}

/// A run id or session id as a file name or CLI argument: no separators, no
/// leading dash.
pub(crate) fn plain_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with('-')
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        && id != "."
        && id != ".."
}

fn path(run_id: &str) -> Option<PathBuf> {
    plain_id(run_id).then(|| dir().map(|d| d.join(format!("{run_id}.json"))))?
}

fn read(run_id: &str) -> Sessions {
    path(run_id)
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// The session `provider` last reported for this conversation.
pub(crate) fn get(run_id: &str, provider: &str) -> Option<String> {
    read(run_id).remove(provider).filter(|s| plain_id(s))
}

/// A conversation imported before its first Klide turn has no RunStarted
/// event. Only an unambiguous binding can identify its original agent.
pub(crate) fn sole_session(run_id: &str) -> Option<(String, String)> {
    let sessions = read(run_id);
    if sessions.len() != 1 {
        return None;
    }
    sessions.into_iter().next().filter(|(_, id)| plain_id(id))
}

/// Remember the session `provider` is on for this conversation. Best effort:
/// losing it costs one cold turn.
pub(crate) fn record(run_id: &str, provider: &str, session: &str) {
    let session = session.trim();
    if !plain_id(session) {
        return;
    }
    let Some(path) = path(run_id) else { return };
    let mut sessions = read(run_id);
    if sessions.get(provider).map(String::as_str) == Some(session) {
        return;
    }
    sessions.insert(provider.to_string(), session.to_string());
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(bytes) = serde_json::to_vec(&sessions) {
        let _ = crate::durable::write_atomic_private(&path, &bytes);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_conversation_keeps_the_newest_session_per_provider() {
        let dir = std::env::temp_dir().join(format!("klide-run-sessions-{}", std::process::id()));
        use_test_dir(Some(dir.clone()));
        assert_eq!(get("run_1", "claude-code"), None);
        record("run_1", "claude-code", "abc-1");
        record("run_1", "codex", "c-9");
        record("run_1", "claude-code", "abc-2");
        assert_eq!(get("run_1", "claude-code").as_deref(), Some("abc-2"));
        assert_eq!(get("run_1", "codex").as_deref(), Some("c-9"));
        // Nothing that could leave the folder or reach a CLI as an option.
        record("../x", "claude-code", "abc");
        record("run_2", "claude-code", "--evil");
        assert_eq!(get("run_2", "claude-code"), None);
        assert!(!dir.parent().unwrap().join("x.json").exists());
        use_test_dir(None);
        let _ = std::fs::remove_dir_all(dir);
    }
}
