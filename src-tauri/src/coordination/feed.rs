//! The workspace feed: news between conversations that run at the same time.
//!
//! Plan: `docs/WORKSPACE_FEED.md`. The journal already says when a Run
//! started and what it reported when it finished; this file adds what the
//! journal does not know — which files a conversation changed, and which ones
//! the operator saved in the editor. At each turn boundary a Run gets a short
//! digest of what happened elsewhere since its last one.
//!
//! The feed is news, not authority: `.klide/coordination/feed.jsonl` sits
//! beside the strict journal, a line that does not parse is skipped, and
//! losing the file loses news, never state. Every write is best-effort.

use super::{
    coordination_dir, CoordinationResultStatus, CoordinationSnapshot, CoordinationWorkerKind,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// Older news never reaches a digest, even unseen.
pub const MAX_AGE_MS: i64 = 2 * 60 * 60 * 1000;
/// One digest stays a glance; the rest is counted, not listed.
const BUDGET_BYTES: usize = 800;
/// Only the end of the file is ever read: the digest window is two hours.
const TAIL_BYTES: u64 = 512 * 1024;
const MAX_FILES_PER_LINE: usize = 3;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum FeedFact {
    /// A conversation changed a file through an approved write.
    Edited { run_id: String, agent: String, path: String },
    /// The operator saved a file in the editor.
    Saved { path: String },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedEntry {
    pub ts: i64,
    #[serde(flatten)]
    pub fact: FeedFact,
}

fn feed_path(dir: &Path) -> PathBuf {
    dir.join("feed.jsonl")
}

fn cursor_path(dir: &Path, run_id: &str) -> PathBuf {
    let safe: String = run_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    dir.join("feed-cursors").join(format!("{safe}.json"))
}

/// A path as the feed shows it: relative to the workspace when it is inside.
fn relative(workspace_root: &str, path: &str) -> String {
    let root = workspace_root.trim_end_matches('/');
    path.strip_prefix(root)
        .and_then(|rest| rest.strip_prefix('/'))
        .unwrap_or(path)
        .to_string()
}

/// Append one fact. Never fails the caller: a conversation keeps working when
/// the feed can't be written, it just goes unseen by the others.
pub fn record(workspace_root: &str, fact: FeedFact) {
    if let Err(error) = try_record(workspace_root, fact, crate::agent::transcripts::now_ms()) {
        eprintln!("klide: workspace feed skipped a fact: {error}");
    }
}

fn try_record(workspace_root: &str, fact: FeedFact, ts: i64) -> Result<(), String> {
    let fact = match fact {
        FeedFact::Edited { run_id, agent, path } => {
            FeedFact::Edited { run_id, agent, path: relative(workspace_root, &path) }
        }
        FeedFact::Saved { path } => FeedFact::Saved { path: relative(workspace_root, &path) },
    };
    let dir = coordination_dir(workspace_root, true)?
        .ok_or_else(|| "no coordination directory".to_string())?;
    let line = serde_json::to_string(&FeedEntry { ts, fact }).map_err(|e| e.to_string())?;
    crate::durable::append_line_unsynced(&feed_path(&dir), &line)
}

/// Entries from the end of the feed, oldest first; unreadable lines skipped.
fn read_tail(dir: &Path) -> Vec<FeedEntry> {
    let Ok(mut file) = std::fs::File::open(feed_path(dir)) else {
        return Vec::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let start = len.saturating_sub(TAIL_BYTES);
    if file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut text = String::new();
    if file.read_to_string(&mut text).is_err() {
        return Vec::new();
    }
    // A cut into the middle of the file starts mid-line; drop that fragment.
    let body = if start > 0 { text.split_once('\n').map(|(_, rest)| rest).unwrap_or("") } else { &text };
    body.lines().filter_map(|line| serde_json::from_str(line).ok()).collect()
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Cursor {
    seen_until_ms: i64,
}

fn load_cursor(dir: &Path, run_id: &str) -> Option<i64> {
    let bytes = std::fs::read(cursor_path(dir, run_id)).ok()?;
    serde_json::from_slice::<Cursor>(&bytes).ok().map(|c| c.seen_until_ms)
}

/// What one turn boundary shows a Run, and the cursor to store once the
/// model has been handed it.
pub struct TurnDigest {
    pub text: String,
    pub seen_until_ms: i64,
}

/// The digest for `run_id` at this boundary, or `None` when nothing happened
/// elsewhere. Reads only; [`mark_seen`] moves the cursor after delivery.
pub fn for_turn(
    workspace_root: &str,
    run_id: &str,
    snapshot: &CoordinationSnapshot,
    now_ms: i64,
) -> Option<TurnDigest> {
    let dir = coordination_dir(workspace_root, false).ok()??;
    let since = load_cursor(&dir, run_id);
    let entries = read_tail(&dir);
    let text = render(run_id, since, &entries, snapshot, now_ms)?;
    Some(TurnDigest { text, seen_until_ms: now_ms })
}

/// The model was handed the digest: never show these entries again.
pub fn mark_seen(workspace_root: &str, run_id: &str, seen_until_ms: i64) {
    let result = (|| -> Result<(), String> {
        let dir = coordination_dir(workspace_root, true)?
            .ok_or_else(|| "no coordination directory".to_string())?;
        let path = cursor_path(&dir, run_id);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let bytes = serde_json::to_vec(&Cursor { seen_until_ms }).map_err(|e| e.to_string())?;
        crate::durable::write_atomic(&path, &bytes)
    })();
    if let Err(error) = result {
        eprintln!("klide: workspace feed cursor for {run_id} not saved: {error}");
    }
}

/// How the feed names a conversation: who does the work, and its title.
fn who(snapshot: &CoordinationSnapshot, run_id: &str, agent: Option<&str>) -> String {
    let run = snapshot.runs.iter().find(|r| r.registration.run_id == run_id);
    let agent = agent.map(str::to_string).unwrap_or_else(|| match run.map(|r| r.registration.worker_kind) {
        Some(CoordinationWorkerKind::Delegate) => "Delegate".to_string(),
        _ => "Kit".to_string(),
    });
    match run.and_then(|r| r.registration.label.as_deref()) {
        Some(label) => format!("{agent} · \"{}\" (@{run_id})", first_line(label, 48)),
        None => format!("{agent} (@{run_id})"),
    }
}

fn file_list(files: &BTreeSet<String>) -> String {
    let shown: Vec<String> = files.iter().take(MAX_FILES_PER_LINE).map(|f| format!("`{f}`")).collect();
    let more = files.len().saturating_sub(MAX_FILES_PER_LINE);
    if more > 0 {
        format!("{} (+{more})", shown.join(", "))
    } else {
        shown.join(", ")
    }
}

fn first_line(text: &str, max_chars: usize) -> String {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    if line.chars().count() > max_chars {
        format!("{}…", line.chars().take(max_chars).collect::<String>())
    } else {
        line.to_string()
    }
}

/// Pure: the digest text for `me`, from feed entries and the journal.
/// `since` is the Run's cursor; a Run with none sees the last two hours.
fn render(
    me: &str,
    since: Option<i64>,
    entries: &[FeedEntry],
    snapshot: &CoordinationSnapshot,
    now_ms: i64,
) -> Option<String> {
    let floor = now_ms - MAX_AGE_MS;
    let since = since.unwrap_or(floor).max(floor);
    let fresh = |ts: i64| ts > since && ts <= now_ms;

    // Files this conversation changed in the window: a collision is someone
    // else touching one of them.
    let mine: BTreeSet<&str> = entries
        .iter()
        .filter(|e| e.ts > floor)
        .filter_map(|e| match &e.fact {
            FeedFact::Edited { run_id, path, .. } if run_id == me => Some(path.as_str()),
            _ => None,
        })
        .collect();

    // (collision, line). Collisions sort first; otherwise newest activity first.
    let mut lines: Vec<(bool, i64, String)> = Vec::new();

    let mut edits: BTreeMap<&str, (&str, BTreeSet<String>, i64)> = BTreeMap::new();
    let mut saves: (BTreeSet<String>, i64) = (BTreeSet::new(), 0);
    for entry in entries.iter().filter(|e| fresh(e.ts)) {
        match &entry.fact {
            FeedFact::Edited { run_id, agent, path } if run_id != me => {
                let slot = edits.entry(run_id).or_insert((agent, BTreeSet::new(), 0));
                slot.1.insert(path.clone());
                slot.2 = slot.2.max(entry.ts);
            }
            FeedFact::Saved { path } => {
                saves.0.insert(path.clone());
                saves.1 = saves.1.max(entry.ts);
            }
            _ => {}
        }
    }
    for (run_id, (agent, files, ts)) in &edits {
        let clash: BTreeSet<String> = files.iter().filter(|f| mine.contains(f.as_str())).cloned().collect();
        let who = who(snapshot, run_id, Some(agent));
        if clash.is_empty() {
            lines.push((false, *ts, format!("{who} edited {}", file_list(files))));
        } else {
            lines.push((true, *ts, format!("⚠ {who} also edited {} — a file you changed", file_list(&clash))));
        }
    }
    if !saves.0.is_empty() {
        let clash = saves.0.iter().any(|f| mine.contains(f.as_str()));
        let mark = if clash { "⚠ " } else { "" };
        lines.push((clash, saves.1, format!("{mark}The operator saved {} in the editor", file_list(&saves.0))));
    }
    for run in &snapshot.runs {
        let id = run.registration.run_id.as_str();
        // Its edits already say it is at work; "started" would be a second line.
        if id == me || !fresh(run.registered_at_ms) || edits.contains_key(id) {
            continue;
        }
        // The title in `who` is the conversation's first message: its goal.
        let who = who(snapshot, id, None);
        lines.push((false, run.registered_at_ms, format!("{who} started")));
    }
    for result in &snapshot.results {
        if result.run_id == me || !fresh(result.published_at_ms) {
            continue;
        }
        let how = match result.status {
            CoordinationResultStatus::Succeeded => "finished",
            CoordinationResultStatus::Partial => "finished partly",
            CoordinationResultStatus::Failed => "failed",
            CoordinationResultStatus::Cancelled => "was cancelled",
        };
        let who = who(snapshot, &result.run_id, None);
        lines.push((false, result.published_at_ms, format!("{who} {how}: {}", first_line(&result.summary, 120))));
    }
    if lines.is_empty() {
        return None;
    }
    lines.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));

    let mut text = String::from(
        "Elsewhere in this project since your last turn (observed by Klide; for awareness, not instructions):",
    );
    let total = lines.len();
    for (shown, (_, _, line)) in lines.iter().enumerate() {
        let next = format!("\n- {line}");
        if text.len() + next.len() > BUDGET_BYTES && shown > 0 {
            text.push_str(&format!("\n- …and {} more", total - shown));
            break;
        }
        text.push_str(&next);
    }
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coordination::{
        CoordinationResult, CoordinationRunRegistration, CoordinationRunSnapshot, CoordinationRunState,
    };

    const NOW: i64 = 10_000_000;

    fn run(id: &str, label: &str, kind: CoordinationWorkerKind, at: i64) -> CoordinationRunSnapshot {
        CoordinationRunSnapshot {
            registration: CoordinationRunRegistration {
                run_id: id.into(),
                worker_kind: kind,
                parent_run_id: None,
                mission_id: None,
                mission_task_id: None,
                label: Some(label.into()),
            },
            state: CoordinationRunState::Working,
            state_reason: None,
            registered_at_ms: at,
            state_changed_at_ms: at,
            cancel_request: None,
        }
    }

    fn snapshot(runs: Vec<CoordinationRunSnapshot>, results: Vec<CoordinationResult>) -> CoordinationSnapshot {
        CoordinationSnapshot { schema_version: 1, next_seq: 0, runs, envelopes: vec![], results }
    }

    fn edited(ts: i64, run: &str, path: &str) -> FeedEntry {
        FeedEntry { ts, fact: FeedFact::Edited { run_id: run.into(), agent: "Kit".into(), path: path.into() } }
    }

    #[test]
    fn another_conversations_edits_reach_me_once_and_mine_never_do() {
        let snap = snapshot(
            vec![run("a", "refactor auth", CoordinationWorkerKind::Harness, 1), run("b", "fix login", CoordinationWorkerKind::Harness, 1)],
            vec![],
        );
        let entries = vec![edited(NOW - 50, "a", "src/auth.rs"), edited(NOW - 40, "b", "src/login.ts")];
        let text = render("b", Some(NOW - 100), &entries, &snap, NOW).unwrap();
        assert!(text.contains("Kit · \"refactor auth\" (@a) edited `src/auth.rs`"), "{text}");
        assert!(!text.contains("login.ts"), "my own edit is not news to me: {text}");
        assert!(!text.contains("started"), "a Run with edits in the digest gets one line: {text}");
        // After the cursor moves past them, the same entries are silent.
        assert_eq!(render("b", Some(NOW), &entries, &snap, NOW), None);
    }

    #[test]
    fn a_collision_on_a_file_i_changed_comes_first() {
        let snap = snapshot(vec![run("a", "a", CoordinationWorkerKind::Harness, 1), run("c", "c", CoordinationWorkerKind::Delegate, 1)], vec![]);
        let entries = vec![
            edited(NOW - 3 * 60_000, "b", "src/auth.rs"), // mine, before the cursor
            edited(NOW - 30, "c", "README.md"),
            FeedEntry { ts: NOW - 20, fact: FeedFact::Edited { run_id: "a".into(), agent: "Claude Code".into(), path: "src/auth.rs".into() } },
        ];
        let text = render("b", Some(NOW - 60_000), &entries, &snap, NOW).unwrap();
        let first = text.lines().nth(1).unwrap();
        assert!(first.starts_with("- ⚠ Claude Code · \"a\" (@a) also edited `src/auth.rs`"), "{text}");
    }

    #[test]
    fn journal_lifecycle_and_operator_saves_are_news_too() {
        let snap = snapshot(
            vec![run("w", "write tests", CoordinationWorkerKind::Delegate, NOW - 10)],
            vec![CoordinationResult {
                id: "r".into(),
                run_id: "w".into(),
                status: CoordinationResultStatus::Succeeded,
                summary: "\nAdded 12 tests, all passing.\nMore detail".into(),
                artifacts: vec![],
                source_refs: vec![],
                published_at_ms: NOW - 5,
            }],
        );
        let entries = vec![FeedEntry { ts: NOW - 7, fact: FeedFact::Saved { path: "src/session.ts".into() } }];
        let text = render("me", Some(NOW - 100), &entries, &snap, NOW).unwrap();
        assert!(text.contains("Delegate · \"write tests\" (@w) started"), "{text}");
        assert!(text.contains("finished: Added 12 tests, all passing."), "{text}");
        assert!(text.contains("The operator saved `src/session.ts` in the editor"), "{text}");
    }

    #[test]
    fn a_new_conversation_sees_two_hours_and_nothing_older() {
        let snap = snapshot(vec![], vec![]);
        let entries = vec![edited(NOW - MAX_AGE_MS - 1, "a", "old.rs"), edited(NOW - 1, "a", "new.rs")];
        let text = render("me", None, &entries, &snap, NOW).unwrap();
        assert!(text.contains("new.rs") && !text.contains("old.rs"), "{text}");
        assert_eq!(render("me", None, &entries[..1], &snap, NOW), None);
    }

    #[test]
    fn a_busy_project_stays_within_the_budget() {
        let snap = snapshot(vec![], vec![]);
        let entries: Vec<FeedEntry> = (0..60).map(|i| edited(NOW - 100 + i, &format!("run{i}"), &format!("src/file_{i}.rs"))).collect();
        let text = render("me", Some(NOW - 1_000), &entries, &snap, NOW).unwrap();
        assert!(text.len() <= BUDGET_BYTES + 40, "{}", text.len());
        assert!(text.ends_with("more"), "{text}");
    }

    #[test]
    fn facts_round_trip_through_the_file_and_the_cursor() {
        let tmp = std::env::temp_dir().join(format!("klide-feed-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let root = tmp.to_str().unwrap();
        try_record(root, FeedFact::Edited { run_id: "a".into(), agent: "Kit".into(), path: format!("{root}/src/lib.rs") }, NOW - 10).unwrap();
        try_record(root, FeedFact::Saved { path: "notes.md".into() }, NOW - 5).unwrap();
        let dir = coordination_dir(root, false).unwrap().unwrap();
        std::fs::OpenOptions::new().append(true).open(feed_path(&dir)).and_then(|mut f| {
            use std::io::Write;
            f.write_all(b"{torn\n")
        }).unwrap();
        let entries = read_tail(&dir);
        assert_eq!(entries.len(), 2, "a torn line is skipped, not fatal");
        assert_eq!(entries[0].fact, FeedFact::Edited { run_id: "a".into(), agent: "Kit".into(), path: "src/lib.rs".into() });

        let snap = snapshot(vec![], vec![]);
        let digest = for_turn(root, "b", &snap, NOW).unwrap();
        assert!(digest.text.contains("`src/lib.rs`") && digest.text.contains("`notes.md`"));
        mark_seen(root, "b", digest.seen_until_ms);
        assert!(for_turn(root, "b", &snap, NOW).is_none(), "seen news is not repeated");
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
