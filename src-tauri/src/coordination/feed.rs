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

/// Older news never reaches a pushed digest, even unseen.
pub const MAX_AGE_MS: i64 = 2 * 60 * 60 * 1000;
/// A pushed digest stays a glance; the rest is counted, not listed.
const BUDGET_BYTES: usize = 800;
/// `agent_feed` was asked for: it may say more, still bounded.
const FEED_BUDGET_BYTES: usize = 4000;
pub const DEFAULT_FEED_MINUTES: u64 = 120;
pub const MAX_FEED_MINUTES: u64 = 24 * 60;
/// What stays on disk: a day of news, and never more than about a megabyte.
const KEEP_MS: i64 = MAX_FEED_MINUTES as i64 * 60_000;
const MAX_FILE_BYTES: u64 = 1024 * 1024;
/// Only the end of the file is ever read: it is trimmed to this size anyway.
const TAIL_BYTES: u64 = MAX_FILE_BYTES;
const MAX_FILES_PER_LINE: usize = 3;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum FeedFact {
    /// A conversation changed a file through an approved write.
    Edited { run_id: String, agent: String, path: String },
    /// The operator saved a file in the editor.
    Saved { path: String },
    /// A conversation (`run_id`) read another one (`target`) with
    /// `agent_peek`. For the operator of the one that was read, never news.
    Peeked { run_id: String, target: String },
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
        peeked @ FeedFact::Peeked { .. } => peeked,
    };
    let dir = coordination_dir(workspace_root, true)?
        .ok_or_else(|| "no coordination directory".to_string())?;
    let line = serde_json::to_string(&FeedEntry { ts, fact }).map_err(|e| e.to_string())?;
    let path = feed_path(&dir);
    crate::durable::append_line_unsynced(&path, &line)?;
    if std::fs::metadata(&path).map(|m| m.len() > MAX_FILE_BYTES).unwrap_or(false) {
        trim(&dir, ts);
    }
    Ok(())
}

/// Keep the file small: drop news older than a day, then keep at most half
/// the size limit, newest last, so the next trim is a megabyte away. Also
/// forget the cursors of conversations quiet for a day. Best-effort: a line
/// another process appends during the rewrite can be lost, and news may be.
fn trim(dir: &Path, now_ms: i64) {
    let mut kept: Vec<String> = read_tail(dir)
        .into_iter()
        .filter(|e| e.ts > now_ms - KEEP_MS)
        .filter_map(|e| serde_json::to_string(&e).ok())
        .collect();
    let mut bytes: u64 = kept.iter().map(|l| l.len() as u64 + 1).sum();
    let mut drop = 0;
    while bytes > MAX_FILE_BYTES / 2 && drop < kept.len() {
        bytes -= kept[drop].len() as u64 + 1;
        drop += 1;
    }
    kept.drain(..drop);
    let mut body = kept.join("\n");
    if !body.is_empty() {
        body.push('\n');
    }
    if let Err(error) = crate::durable::write_atomic(&feed_path(dir), body.as_bytes()) {
        eprintln!("klide: workspace feed not trimmed: {error}");
    }
    let stale = std::time::SystemTime::now() - std::time::Duration::from_millis(KEEP_MS as u64);
    if let Ok(cursors) = std::fs::read_dir(dir.join("feed-cursors")) {
        for cursor in cursors.flatten() {
            let old = cursor.metadata().and_then(|m| m.modified()).map(|t| t < stale).unwrap_or(false);
            if old {
                let _ = std::fs::remove_file(cursor.path());
            }
        }
    }
}

/// The files a Delegate's own tool call writes, from its observed name and
/// input (`ObservedToolCall`). Klide did not run the call, so this reads each
/// CLI's dialect: Claude Code's `Write`/`Edit`/`MultiEdit`/`NotebookEdit`
/// (`file_path`, `notebook_path`), OpenCode's and omp's `write`/`edit`/
/// `patch` (`filePath`, or a patch body), Codex's `apply_patch` (`changes`),
/// Vibe's and Gemini's `write_file`/`search_replace`/`replace`. Empty for a
/// read, a command, or a name it does not know.
pub fn edited_paths(tool_name: &str, input: &serde_json::Value) -> Vec<String> {
    const WRITES: [&str; 15] = [
        "write", "edit", "multiedit", "notebookedit", "create", "create_file", "write_file",
        "edit_file", "str_replace", "str_replace_editor", "str_replace_based_edit_tool",
        "search_replace", "replace", "apply_patch", "patch",
    ];
    let name = tool_name.to_ascii_lowercase();
    if !WRITES.contains(&name.as_str()) {
        return Vec::new();
    }
    // An editor tool that also views: only its writing commands count.
    if let Some(command) = input.get("command").and_then(|v| v.as_str()) {
        if command == "view" {
            return Vec::new();
        }
    }
    if let Some(changes) = input.get("changes").and_then(|v| v.as_array()) {
        let paths: Vec<String> = changes
            .iter()
            .filter_map(|c| c.get("path").and_then(|p| p.as_str()))
            .filter(|p| !p.is_empty())
            .map(str::to_string)
            .collect();
        if !paths.is_empty() {
            return paths;
        }
    }
    for key in ["file_path", "filePath", "notebook_path", "path"] {
        if let Some(path) = input.get(key).and_then(|v| v.as_str()).filter(|p| !p.trim().is_empty()) {
            return vec![path.to_string()];
        }
    }
    // A patch body names its files: `*** Update File: src/a.rs`.
    let body = ["patchText", "patch", "input"]
        .iter()
        .find_map(|key| input.get(*key).and_then(|v| v.as_str()))
        .unwrap_or("");
    body.lines()
        .filter_map(|line| {
            let line = line.trim();
            ["*** Add File: ", "*** Update File: ", "*** Delete File: "]
                .iter()
                .find_map(|prefix| line.strip_prefix(prefix))
        })
        .map(|path| path.trim().to_string())
        .filter(|path| !path.is_empty())
        .collect()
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
    /// Peeks at this conversation its operator was already told about. Apart
    /// from `seen_until_ms`: telling one must not skip the other's news.
    #[serde(default)]
    peeks_until_ms: i64,
}

fn load_cursor(dir: &Path, run_id: &str) -> Option<Cursor> {
    let bytes = std::fs::read(cursor_path(dir, run_id)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Serialises the read-modify-write below: a step's peek notice and a turn
/// boundary's `mark_seen` may move the same Run's cursor at once, each its own
/// field. One process runs a Run, so an in-process lock is enough.
static CURSOR_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Change this Run's stored cursor. Best-effort, like the feed itself.
fn move_cursor(workspace_root: &str, run_id: &str, change: impl FnOnce(&mut Cursor)) {
    let _guard = lock_cursors();
    move_cursor_locked(workspace_root, run_id, change);
}

fn lock_cursors() -> std::sync::MutexGuard<'static, ()> {
    CURSOR_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// [`move_cursor`] for a caller already holding [`lock_cursors`].
fn move_cursor_locked(workspace_root: &str, run_id: &str, change: impl FnOnce(&mut Cursor)) {
    let result = (|| -> Result<(), String> {
        let dir = coordination_dir(workspace_root, true)?
            .ok_or_else(|| "no coordination directory".to_string())?;
        let path = cursor_path(&dir, run_id);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut cursor = load_cursor(&dir, run_id).unwrap_or_default();
        change(&mut cursor);
        let bytes = serde_json::to_vec(&cursor).map_err(|e| e.to_string())?;
        crate::durable::write_atomic(&path, &bytes)
    })();
    if let Err(error) = result {
        eprintln!("klide: workspace feed cursor for {run_id} not saved: {error}");
    }
}

/// One line per conversation that looked at `run_id` with `agent_peek` since
/// this was last asked, ready to be a `SteeringInjected.reason`. For the
/// operator only: the model is never told, so a peek costs the conversation
/// that was read nothing.
pub fn take_peeks(workspace_root: &str, run_id: &str, now_ms: i64) -> Vec<String> {
    let Ok(Some(dir)) = coordination_dir(workspace_root, false) else {
        return Vec::new();
    };
    // Held from the read to the write, so two boundaries never tell one twice.
    let _guard = lock_cursors();
    let since = load_cursor(&dir, run_id).map(|c| c.peeks_until_ms).unwrap_or(0).max(now_ms - MAX_AGE_MS);
    let mut readers = BTreeSet::new();
    let mut latest = since;
    for entry in read_tail(&dir) {
        if let FeedFact::Peeked { run_id: reader, target } = entry.fact {
            if target == run_id && entry.ts > since && entry.ts <= now_ms {
                latest = latest.max(entry.ts);
                readers.insert(reader);
            }
        }
    }
    if readers.is_empty() {
        return Vec::new();
    }
    move_cursor_locked(workspace_root, run_id, |cursor| cursor.peeks_until_ms = latest);
    readers.into_iter().map(|reader| format!("{HEADS_UP_PREFIX}@{reader} looked at this conversation")).collect()
}

/// What one turn boundary shows a Run, and the cursor to store once the
/// model has been handed it.
pub struct TurnDigest {
    pub text: String,
    /// The one line the operator sees in the conversation, after
    /// [`HEADS_UP_PREFIX`].
    pub headline: String,
    pub seen_until_ms: i64,
}

/// A transcript marker (`SteeringInjected.reason`) that starts with this is
/// a pushed collision; ChatMessage draws it as a quiet heads-up line.
pub const HEADS_UP_PREFIX: &str = "Heads-up: ";

/// The digest for `run_id` at this boundary, or `None` when nothing happened
/// elsewhere. Reads only; [`mark_seen`] moves the cursor after delivery.
pub fn for_turn(
    workspace_root: &str,
    run_id: &str,
    snapshot: &CoordinationSnapshot,
    now_ms: i64,
) -> Option<TurnDigest> {
    let dir = coordination_dir(workspace_root, false).ok()??;
    // 0 is a cursor only peeks have moved: no digest was handed over yet.
    let since = load_cursor(&dir, run_id).map(|c| c.seen_until_ms).filter(|ts| *ts > 0);
    let entries = read_tail(&dir);
    let (text, headline) = render(run_id, since, &entries, snapshot, now_ms)?;
    Some(TurnDigest { text, headline, seen_until_ms: now_ms })
}

/// The model was handed the digest: never show these entries again.
pub fn mark_seen(workspace_root: &str, run_id: &str, seen_until_ms: i64) {
    move_cursor(workspace_root, run_id, |cursor| cursor.seen_until_ms = seen_until_ms);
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

/// One line of news: whether it touches a file `me` changed, when, and text.
struct Line {
    clash: bool,
    ts: i64,
    text: String,
    /// For a collision: who and which files, without the run id.
    short: String,
}

/// Pure: every line of news for `me` from entries after `since` (and inside
/// `window_ms`), newest first with collisions on top. `me`'s own activity is
/// never news to it.
fn collect(
    me: &str,
    since: Option<i64>,
    window_ms: i64,
    entries: &[FeedEntry],
    snapshot: &CoordinationSnapshot,
    now_ms: i64,
) -> Vec<Line> {
    let floor = now_ms - window_ms;
    let since = since.unwrap_or(floor).max(floor);
    let fresh = |ts: i64| ts > since && ts <= now_ms;

    // Files this conversation changed, as far back as the feed keeps (a day):
    // a collision is someone else touching one of them. Not the news window —
    // a file changed this morning is still yours this afternoon.
    let mine: BTreeSet<&str> = entries
        .iter()
        .filter(|e| e.ts > now_ms - KEEP_MS)
        .filter_map(|e| match &e.fact {
            FeedFact::Edited { run_id, path, .. } if run_id == me => Some(path.as_str()),
            _ => None,
        })
        .collect();

    let mut lines: Vec<Line> = Vec::new();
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
        lines.push(if clash.is_empty() {
            Line { clash: false, ts: *ts, text: format!("{who} edited {}", file_list(files)), short: String::new() }
        } else {
            let others: BTreeSet<String> = files.difference(&clash).cloned().collect();
            let also = if others.is_empty() { String::new() } else { format!(" (and {})", file_list(&others)) };
            Line {
                clash: true,
                ts: *ts,
                text: format!("⚠ {who} also edited {} — a file you changed{also}", file_list(&clash)),
                // The panel draws `@run` as that conversation's mark and title.
                short: format!("@{run_id} also edited {}", file_list(&clash)),
            }
        });
    }
    if !saves.0.is_empty() {
        let clash: BTreeSet<String> = saves.0.iter().filter(|f| mine.contains(f.as_str())).cloned().collect();
        lines.push(if clash.is_empty() {
            Line { clash: false, ts: saves.1, text: format!("The operator saved {} in the editor", file_list(&saves.0)), short: String::new() }
        } else {
            Line {
                clash: true,
                ts: saves.1,
                text: format!("⚠ The operator saved {} in the editor — a file you changed", file_list(&clash)),
                short: format!("you saved {} in the editor", file_list(&clash)),
            }
        });
    }
    for run in &snapshot.runs {
        let id = run.registration.run_id.as_str();
        // Its edits already say it is at work; "started" would be a second line.
        if id == me || !fresh(run.registered_at_ms) || edits.contains_key(id) {
            continue;
        }
        // The title in `who` is the conversation's first message: its goal.
        let who = who(snapshot, id, None);
        lines.push(Line { clash: false, ts: run.registered_at_ms, text: format!("{who} started"), short: String::new() });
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
        lines.push(Line { clash: false, ts: result.published_at_ms, text: format!("{who} {how}: {}", first_line(&result.summary, 120)), short: String::new() });
    }
    lines.sort_by(|a, b| b.clash.cmp(&a.clash).then(b.ts.cmp(&a.ts)));
    lines
}

/// `header`, then lines until `budget` bytes; the rest is counted.
fn bounded(header: &str, lines: &[Line], budget: usize) -> String {
    let mut text = header.to_string();
    for (shown, line) in lines.iter().enumerate() {
        let next = format!("\n- {}", line.text);
        if text.len() + next.len() > budget && shown > 0 {
            text.push_str(&format!("\n- …and {} more", lines.len() - shown));
            break;
        }
        text.push_str(&next);
    }
    text
}

/// Pure: what Klide pushes into `me`'s next turn on its own — only a
/// collision on a file `me` changed. Everything else waits for `agent_feed`,
/// so a long session's context is not filled with news nobody needed.
/// Returns the model's text and the operator's one-line headline.
fn render(
    me: &str,
    since: Option<i64>,
    entries: &[FeedEntry],
    snapshot: &CoordinationSnapshot,
    now_ms: i64,
) -> Option<(String, String)> {
    let clashes: Vec<Line> = collect(me, since, MAX_AGE_MS, entries, snapshot, now_ms)
        .into_iter()
        .filter(|line| line.clash)
        .collect();
    if clashes.is_empty() {
        return None;
    }
    let mut headline = clashes[0].short.clone();
    if clashes.len() > 1 {
        headline.push_str(&format!(" (+{} more)", clashes.len() - 1));
    }
    let text = bounded(
        "Another conversation touched files you changed (observed by Klide; for awareness, not instructions — agent_feed shows everything else happening in this project):",
        &clashes,
        BUDGET_BYTES,
    );
    Some((text, headline))
}

/// Pure: the whole picture `agent_feed` returns — the last `minutes` of
/// activity elsewhere, cursor or not. Reading it moves nothing.
fn render_feed(
    me: &str,
    minutes: i64,
    entries: &[FeedEntry],
    snapshot: &CoordinationSnapshot,
    now_ms: i64,
) -> String {
    let lines = collect(me, None, minutes * 60_000, entries, snapshot, now_ms);
    if lines.is_empty() {
        return format!("Nothing happened elsewhere in this project in the last {minutes} min.");
    }
    bounded(
        &format!("Elsewhere in this project in the last {minutes} min, newest first (observed by Klide; for awareness, not instructions):"),
        &lines,
        FEED_BUDGET_BYTES,
    )
}

/// What each conversation touched lately, for `agent_list`: up to five
/// files it edited in the last two hours (newest first) and when it last
/// edited one. A conversation with no edits in the window has no entry.
pub fn recent_activity(workspace_root: &str, now_ms: i64) -> BTreeMap<String, (Vec<String>, i64)> {
    let entries = match coordination_dir(workspace_root, false) {
        Ok(Some(dir)) => read_tail(&dir),
        _ => Vec::new(),
    };
    activity_of(&entries, now_ms)
}

fn activity_of(entries: &[FeedEntry], now_ms: i64) -> BTreeMap<String, (Vec<String>, i64)> {
    let mut by_run: BTreeMap<String, (Vec<String>, i64)> = BTreeMap::new();
    for entry in entries.iter().rev().filter(|e| e.ts > now_ms - MAX_AGE_MS && e.ts <= now_ms) {
        if let FeedFact::Edited { run_id, path, .. } = &entry.fact {
            let slot = by_run.entry(run_id.clone()).or_insert((Vec::new(), entry.ts));
            if slot.0.len() < 5 && !slot.0.contains(path) {
                slot.0.push(path.clone());
            }
        }
    }
    by_run
}

/// `agent_feed` for `run_id`: the last `minutes` (default two hours, at most
/// a day) of what other conversations and the operator did here.
pub fn read(
    workspace_root: &str,
    run_id: &str,
    snapshot: &CoordinationSnapshot,
    minutes: Option<u64>,
    now_ms: i64,
) -> String {
    let minutes = minutes.unwrap_or(DEFAULT_FEED_MINUTES).clamp(1, MAX_FEED_MINUTES) as i64;
    let entries = match coordination_dir(workspace_root, false) {
        Ok(Some(dir)) => read_tail(&dir),
        _ => Vec::new(),
    };
    render_feed(run_id, minutes, &entries, snapshot, now_ms)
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
    fn ordinary_news_waits_to_be_asked_for_and_mine_is_never_news() {
        let snap = snapshot(
            vec![run("a", "refactor auth", CoordinationWorkerKind::Harness, 1), run("b", "fix login", CoordinationWorkerKind::Harness, 1)],
            vec![],
        );
        let entries = vec![edited(NOW - 50, "a", "src/auth.rs"), edited(NOW - 40, "b", "src/login.ts")];
        assert_eq!(render("b", Some(NOW - 100), &entries, &snap, NOW), None, "no collision, nothing pushed");
        let text = render_feed("b", 60, &entries, &snap, NOW);
        assert!(text.contains("Kit · \"refactor auth\" (@a) edited `src/auth.rs`"), "{text}");
        assert!(!text.contains("login.ts"), "my own edit is not news to me: {text}");
        assert!(!text.contains("started"), "a Run with edits gets one line: {text}");
    }

    #[test]
    fn a_collision_is_pushed_once_and_alone() {
        let snap = snapshot(vec![run("a", "a", CoordinationWorkerKind::Harness, 1), run("c", "c", CoordinationWorkerKind::Delegate, 1)], vec![]);
        let entries = vec![
            edited(NOW - 3 * 60_000, "b", "src/auth.rs"), // mine, before the cursor
            edited(NOW - 30, "c", "README.md"),
            FeedEntry { ts: NOW - 20, fact: FeedFact::Edited { run_id: "a".into(), agent: "Claude Code".into(), path: "src/auth.rs".into() } },
        ];
        let (text, headline) = render("b", Some(NOW - 60_000), &entries, &snap, NOW).unwrap();
        assert_eq!(headline, "@a also edited `src/auth.rs`");
        let first = text.lines().nth(1).unwrap();
        assert!(first.starts_with("- ⚠ Claude Code · \"a\" (@a) also edited `src/auth.rs`"), "{text}");
        assert!(!text.contains("README.md"), "{text}");
        assert!(text.contains("agent_feed"), "the push says where the rest is: {text}");
        assert_eq!(render("b", Some(NOW), &entries, &snap, NOW), None, "seen once");
        // The feed puts the collision first too.
        assert!(render_feed("b", 60, &entries, &snap, NOW).lines().nth(1).unwrap().starts_with("- ⚠"));
    }

    #[test]
    fn a_file_i_changed_hours_ago_is_still_mine() {
        let snap = snapshot(vec![], vec![]);
        let entries = vec![edited(NOW - 14 * 60 * 60_000, "cc", "feedtest.md"), edited(NOW - 10, "kit", "feedtest.md")];
        let (text, _) = render("cc", None, &entries, &snap, NOW).expect("a collision on an old edit of mine");
        assert!(text.contains("⚠"), "{text}");
        let stale = vec![edited(NOW - KEEP_MS - 1, "cc", "feedtest.md"), edited(NOW - 10, "kit", "feedtest.md")];
        assert_eq!(render("cc", None, &stale, &snap, NOW), None, "older than the feed keeps: forgotten");
    }

    #[test]
    fn journal_lifecycle_and_operator_saves_are_in_the_feed() {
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
        let text = render_feed("me", 60, &entries, &snap, NOW);
        assert!(text.contains("Delegate · \"write tests\" (@w) started"), "{text}");
        assert!(text.contains("finished: Added 12 tests, all passing."), "{text}");
        assert!(text.contains("The operator saved `src/session.ts` in the editor"), "{text}");
        assert_eq!(render("me", Some(NOW - 100), &entries, &snap, NOW), None);
    }

    #[test]
    fn the_feed_window_is_what_was_asked_for() {
        let snap = snapshot(vec![], vec![]);
        let entries = vec![edited(NOW - 90 * 60_000, "a", "old.rs"), edited(NOW - 1, "a", "new.rs")];
        let text = render_feed("me", 60, &entries, &snap, NOW);
        assert!(text.contains("new.rs") && !text.contains("old.rs"), "{text}");
        assert!(render_feed("me", 120, &entries, &snap, NOW).contains("old.rs"));
        assert!(render_feed("me", 60, &[], &snap, NOW).starts_with("Nothing happened"));
    }

    #[test]
    fn a_busy_project_stays_within_the_budget() {
        let snap = snapshot(vec![], vec![]);
        let entries: Vec<FeedEntry> = (0..200).map(|i| edited(NOW - 1000 + i, &format!("run{i}"), &format!("src/file_{i}.rs"))).collect();
        let text = render_feed("me", 60, &entries, &snap, NOW);
        assert!(text.len() <= FEED_BUDGET_BYTES + 40, "{}", text.len());
        assert!(text.ends_with("more"), "{text}");
    }

    fn scratch(name: &str) -> PathBuf {
        let tmp = std::env::temp_dir().join(format!("klide-feed-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        tmp
    }

    #[test]
    fn facts_round_trip_through_the_file_and_the_cursor() {
        let tmp = scratch("round-trip");
        let root = tmp.to_str().unwrap();
        try_record(root, FeedFact::Edited { run_id: "b".into(), agent: "Kit".into(), path: format!("{root}/src/lib.rs") }, NOW - 20).unwrap();
        try_record(root, FeedFact::Edited { run_id: "a".into(), agent: "Kit".into(), path: format!("{root}/src/lib.rs") }, NOW - 10).unwrap();
        try_record(root, FeedFact::Saved { path: "notes.md".into() }, NOW - 5).unwrap();
        let dir = coordination_dir(root, false).unwrap().unwrap();
        std::fs::OpenOptions::new().append(true).open(feed_path(&dir)).and_then(|mut f| {
            use std::io::Write;
            f.write_all(b"{torn\n")
        }).unwrap();
        let entries = read_tail(&dir);
        assert_eq!(entries.len(), 3, "a torn line is skipped, not fatal");
        assert_eq!(entries[1].fact, FeedFact::Edited { run_id: "a".into(), agent: "Kit".into(), path: "src/lib.rs".into() });

        let snap = snapshot(vec![], vec![]);
        let digest = for_turn(root, "b", &snap, NOW).unwrap();
        assert!(digest.text.contains("`src/lib.rs`") && !digest.text.contains("notes.md"), "{}", digest.text);
        mark_seen(root, "b", digest.seen_until_ms);
        assert!(for_turn(root, "b", &snap, NOW).is_none(), "seen news is not repeated");
        assert!(read(root, "b", &snap, None, NOW).contains("notes.md"), "but the feed still has it");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn recent_activity_is_newest_first_and_capped() {
        let mut entries: Vec<FeedEntry> = (0..8).map(|i| edited(NOW - 100 + i, "a", &format!("f{i}.rs"))).collect();
        entries.push(edited(NOW - 50, "a", "f7.rs"));
        entries.push(edited(NOW - MAX_AGE_MS - 1, "old", "x.rs"));
        let activity = activity_of(&entries, NOW);
        let (files, last) = &activity["a"];
        assert_eq!(files, &["f7.rs", "f6.rs", "f5.rs", "f4.rs", "f3.rs"]);
        assert_eq!(*last, NOW - 50);
        assert!(!activity.contains_key("old"));
    }

    #[test]
    fn delegate_writes_are_read_from_each_clis_dialect() {
        use serde_json::json;
        assert_eq!(edited_paths("Edit", &json!({"file_path": "/ws/src/a.rs", "old_string": "x"})), ["/ws/src/a.rs"]);
        assert_eq!(edited_paths("NotebookEdit", &json!({"notebook_path": "n.ipynb"})), ["n.ipynb"]);
        assert_eq!(edited_paths("write", &json!({"filePath": "src/b.ts"})), ["src/b.ts"]);
        assert_eq!(
            edited_paths("apply_patch", &json!({"path": "src/a.rs (+1 more)", "changes": [{"path": "src/a.rs", "kind": "update"}, {"path": "src/b.rs", "kind": "add"}]})),
            ["src/a.rs", "src/b.rs"],
            "Codex: every changed file, not the row's subject"
        );
        assert_eq!(
            edited_paths("patch", &json!({"patchText": "*** Begin Patch\n*** Update File: src/c.rs\n@@\n*** Add File: d.md\n*** End Patch"})),
            ["src/c.rs", "d.md"]
        );
        assert!(edited_paths("str_replace_editor", &json!({"command": "view", "path": "x"})).is_empty());
        assert!(edited_paths("Read", &json!({"file_path": "src/a.rs"})).is_empty());
        assert!(edited_paths("Bash", &json!({"command": "echo hi > a.txt"})).is_empty());
    }

    #[test]
    fn the_file_trims_itself_to_a_day_and_half_a_megabyte() {
        let tmp = scratch("trim");
        let root = tmp.to_str().unwrap();
        let dir = coordination_dir(root, true).unwrap().unwrap();
        let old = FeedEntry { ts: NOW - KEEP_MS - 1, fact: FeedFact::Saved { path: "old.md".into() } };
        let line = serde_json::to_string(&old).unwrap() + "\n";
        std::fs::write(feed_path(&dir), line.repeat((MAX_FILE_BYTES as usize / line.len()) + 10)).unwrap();
        try_record(root, FeedFact::Saved { path: "new.md".into() }, NOW).unwrap();
        let len = std::fs::metadata(feed_path(&dir)).unwrap().len();
        assert!(len < 1000, "a day-old megabyte is gone: {len}");
        let entries = read_tail(&dir);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].fact, FeedFact::Saved { path: "new.md".into() });
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
