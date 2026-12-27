//! Conversation snapshots in SQLite. Run JSONL transcripts remain independent.
//!
//! Metadata and ordered messages are separate rows. Existing per-conversation
//! JSON files are imported once in a transaction and kept as a recovery copy
//! until their conversation is deleted. A completed migration marker prevents
//! deleted conversations being reimported.
//!
//! One connection per database, opened (and migrated) on first use: the
//! renderer flushes every 400 ms while a turn streams, and a fresh open per
//! flush re-ran the schema and took the write lock twice.

use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

pub(crate) fn conversations_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("conversations"))
        .map_err(|e| format!("Unable to resolve the app data dir: {e}"))
}

#[derive(serde::Serialize, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoadedConversations {
    pub json: String,
    pub skipped: usize,
    /// SQLite's `data_version` as of this read. It moves only when *another*
    /// connection (a second Klide) commits; this process's own writes, which
    /// the renderer already holds, leave it alone.
    pub version: i64,
}

#[derive(Deserialize, Debug)]
pub struct ConversationRecord {
    pub id: String,
    pub json: String,
}

fn decode(record: &ConversationRecord) -> Result<(Map<String, Value>, Vec<Value>), String> {
    let mut metadata: Map<String, Value> = serde_json::from_str(&record.json)
        .map_err(|e| format!("Conversation {} is not a JSON object: {e}", record.id))?;
    if record.id.is_empty()
        || metadata.get("id").and_then(Value::as_str) != Some(record.id.as_str())
    {
        return Err("Conversation id is missing or does not match its record".into());
    }
    let messages = match metadata.remove("msgs") {
        Some(Value::Array(messages)) => messages,
        _ => return Err(format!("Conversation {} has no message array", record.id)),
    };
    Ok((metadata, messages))
}

fn put(conn: &Connection, record: &ConversationRecord) -> Result<(), String> {
    let (metadata, messages) = decode(record)?;
    let updated = metadata
        .get("updatedAt")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    conn.execute(
        "INSERT INTO conversations (id, updated_at, metadata) VALUES (?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, metadata=excluded.metadata",
        params![record.id, updated, Value::Object(metadata).to_string()],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM conversation_messages WHERE conversation_id=?1 AND position>=?2",
        params![record.id, messages.len() as i64],
    )
    .map_err(|e| e.to_string())?;
    let mut insert = conn.prepare_cached(
        "INSERT INTO conversation_messages (conversation_id, position, body) VALUES (?1, ?2, ?3)
         ON CONFLICT(conversation_id, position) DO UPDATE SET body=excluded.body
         WHERE conversation_messages.body != excluded.body"
    ).map_err(|e| e.to_string())?;
    for (position, message) in messages.iter().enumerate() {
        insert
            .execute(params![record.id, position as i64, message.to_string()])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// A conversation as the sidebar lists it.
pub(crate) struct Listed {
    pub id: String,
    pub title: String,
    pub cwd: Option<String>,
}

/// The sidebar's conversations, newest first, for a reader outside the app
/// (the phone session). Read-only: the app stays the one writer, and a
/// machine without this database simply lists nothing here. A database that
/// can't be read now is an error, not an empty sidebar.
pub(crate) fn listed(dir: &Path) -> Result<Vec<Listed>, String> {
    let path = dir.join("conversations.sqlite3");
    if !path.exists() {
        return Ok(Vec::new());
    }
    let read = || -> rusqlite::Result<Vec<Listed>> {
        let conn = Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        conn.busy_timeout(std::time::Duration::from_millis(500))?;
        let mut statement = conn.prepare(
            // One malformed row loses its title, not everyone's.
            "SELECT id, trim(coalesce(CAST(json_extract(meta, '$.title') AS TEXT), '')), CAST(json_extract(meta, '$.cwd') AS TEXT)
             FROM (SELECT id, updated_at, CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END AS meta FROM conversations)
             ORDER BY updated_at DESC, id",
        )?;
        let rows = statement.query_map([], |row| Ok(Listed { id: row.get(0)?, title: row.get(1)?, cwd: row.get(2)? }))?;
        rows.collect()
    };
    read().map_err(|error| format!("Unable to read {}: {error}", path.display()))
}

fn open(dir: &Path) -> Result<(Connection, usize), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Unable to create {}: {e}", dir.display()))?;
    let mut conn =
        Connection::open(dir.join("conversations.sqlite3")).map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(|e| e.to_string())?;
    conn.execute_batch(
        "PRAGMA foreign_keys=ON;
         PRAGMA journal_mode=WAL;
         PRAGMA synchronous=FULL;
         CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, metadata TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS conversations_recency ON conversations(updated_at DESC, id);
         CREATE TABLE IF NOT EXISTS conversation_messages (
            conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
            position INTEGER NOT NULL, body TEXT NOT NULL,
            PRIMARY KEY(conversation_id, position)
         );
         CREATE TABLE IF NOT EXISTS conversation_migrations (name TEXT PRIMARY KEY);",
    )
    .map_err(|e| e.to_string())?;
    // The write lock also serializes first-open migration across connections.
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let migrated: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM conversation_migrations WHERE name='json-files-v1')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let mut skipped = 0;
    if !migrated {
        for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
            let path = entry.map_err(|e| e.to_string())?.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let json = std::fs::read_to_string(&path)
                .map_err(|e| format!("Unable to read {}: {e}", path.display()))?;
            let record = serde_json::from_str::<Value>(&json).ok().and_then(|v| {
                v.get("id")
                    .and_then(Value::as_str)
                    .map(|id| ConversationRecord {
                        id: id.into(),
                        json,
                    })
            });
            let Some(record) = record else {
                skipped += 1;
                continue;
            };
            if decode(&record).is_err() {
                skipped += 1;
                continue;
            }
            // Existing SQLite rows win on a retry; imports never overwrite them.
            let exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM conversations WHERE id=?1)",
                    [&record.id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if !exists {
                put(&tx, &record)?;
            }
        }
        tx.execute(
            "INSERT INTO conversation_migrations(name) VALUES ('json-files-v1')",
            [],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok((conn, skipped))
}

/// `/Users/<name>` (or `/home/<name>`) and the rest of `path` under it.
fn home_prefix(path: &str) -> Option<(&str, &str)> {
    for root in ["/Users/", "/home/"] {
        if let Some(after) = path.strip_prefix(root) {
            let (name, rest) = after.split_once('/').unwrap_or((after, ""));
            if name.is_empty() {
                return None;
            }
            return Some((&path[..root.len() + name.len()], rest));
        }
    }
    None
}

/// A conversation keeps the folder it worked in as an absolute path, so a new
/// Mac with another user name (`/Users/pierre` → `/Users/pierre.prudhomme`)
/// strands every conversation under a home that no longer exists, and the rail
/// shows none of them. On open, each conversation is decided on its own: it
/// moves to `home` only when its folder is gone under its old home and present
/// under `home` — never a guess, never a path that still exists, never a
/// neighbour carried along by another conversation's evidence. Its metadata
/// and messages move together. Returns how many conversations moved.
fn rehome(conn: &Connection, home: &Path) -> Result<usize, String> {
    let home = home.to_string_lossy().trim_end_matches('/').to_string();
    if home.is_empty() {
        return Ok(0);
    }
    // Decoded here, not with JSON1 in SQL: a row that no longer parses is
    // skipped, as `load` skips it, instead of failing the whole store.
    let rows: Vec<(String, String)> = {
        let mut stmt = conn
            .prepare("SELECT id, metadata FROM conversations")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            let (id, json) = row.map_err(|e| e.to_string())?;
            let cwd = serde_json::from_str::<Value>(&json)
                .ok()
                .and_then(|v| v.get("cwd").and_then(Value::as_str).map(str::to_string));
            if let Some(cwd) = cwd {
                out.push((id, cwd));
            }
        }
        out
    };
    let mut moved = 0;
    for (id, cwd) in &rows {
        let Some((old, rest)) = home_prefix(cwd) else {
            continue;
        };
        if old == home || Path::new(cwd).exists() || !Path::new(&home).join(rest).exists() {
            continue;
        }
        // A path under the old home, and the old home itself as a whole JSON string.
        let swaps = [
            (format!("{old}/"), format!("{home}/")),
            (format!("\"{old}\""), format!("\"{home}\"")),
        ];
        for (from, to) in &swaps {
            conn.execute(
                "UPDATE conversations SET metadata = replace(metadata, ?1, ?2) WHERE id = ?3",
                params![from, to, id],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE conversation_messages SET body = replace(body, ?1, ?2)
                 WHERE conversation_id = ?3 AND instr(body, ?1) > 0",
                params![from, to, id],
            )
            .map_err(|e| e.to_string())?;
        }
        moved += 1;
    }
    Ok(moved)
}

struct Store {
    conn: Connection,
    /// Legacy files the one-time import could not read; the next load reports them.
    unimported: usize,
}

/// Keyed by folder so tests, each in its own folder, never share a database.
static STORES: Mutex<BTreeMap<PathBuf, Store>> = Mutex::new(BTreeMap::new());

fn with_store<T>(dir: &Path, f: impl FnOnce(&mut Store) -> Result<T, String>) -> Result<T, String> {
    // A panic mid-transaction already rolled back when its Transaction dropped.
    let mut stores = STORES.lock().unwrap_or_else(|e| e.into_inner());
    if !stores.contains_key(dir) {
        // A failed open is not cached, so a failed import retries next call.
        let (conn, unimported) = open(dir)?;
        // A home that moved is healed before the first load reads a path.
        if let Some(home) = crate::cli::home_dir_path() {
            // Best effort: a failed move leaves paths as they were, never the store closed.
            let moved = conn
                .unchecked_transaction()
                .map_err(|e| e.to_string())
                .and_then(|tx| {
                    rehome(&tx, &home).and_then(|_| tx.commit().map_err(|e| e.to_string()))
                });
            if let Err(error) = moved {
                eprintln!("Conversation home move skipped: {error}");
            }
        }
        stores.insert(dir.to_path_buf(), Store { conn, unimported });
    }
    f(stores.get_mut(dir).expect("inserted above"))
}

/// The file the pre-SQLite store kept this conversation in.
fn legacy_file(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{:x}.json", Sha256::digest(id.as_bytes())))
}

fn conversation(
    messages: &mut rusqlite::CachedStatement,
    id: &str,
    json: &str,
) -> Result<Value, String> {
    let mut metadata: Map<String, Value> =
        serde_json::from_str(json).map_err(|e| format!("Invalid conversation {id}: {e}"))?;
    let bodies = messages
        .query_map([id], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    let mut content = Vec::new();
    for body in bodies {
        content.push(
            serde_json::from_str::<Value>(&body.map_err(|e| e.to_string())?)
                .map_err(|e| format!("Invalid conversation message in {id}: {e}"))?,
        );
    }
    metadata.insert("msgs".into(), Value::Array(content));
    Ok(Value::Object(metadata))
}

/// Every conversation, newest first. A row that no longer decodes is counted
/// and left in place rather than failing the load: one bad row must not hide
/// the whole history (the Run transcript still has what was said).
pub(crate) fn load(dir: &Path) -> Result<LoadedConversations, String> {
    Ok(load_since(dir, None)?.expect("a load with nothing known always reads"))
}

/// [`load`], or `None` when no other connection has written since `known`
/// (the `version` of an earlier load).
fn load_since(dir: &Path, known: Option<i64>) -> Result<Option<LoadedConversations>, String> {
    with_store(dir, |store| {
        let mut skipped = 0;
        let mut records = Vec::new();
        let version: i64;
        {
            // One read transaction keeps metadata and messages at the same
            // revision, and `data_version`, its first read, names that revision.
            let tx = store
                .conn
                .unchecked_transaction()
                .map_err(|e| e.to_string())?;
            version = tx
                .query_row("PRAGMA data_version", [], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            if known == Some(version) {
                return Ok(None);
            }
            let mut rows = tx
                .prepare("SELECT id, metadata FROM conversations ORDER BY updated_at DESC, id")
                .map_err(|e| e.to_string())?;
            let rows = rows
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(|e| e.to_string())?;
            let mut messages = tx
                .prepare_cached(
                    "SELECT body FROM conversation_messages WHERE conversation_id=?1 ORDER BY position",
                )
                .map_err(|e| e.to_string())?;
            for row in rows {
                let (id, json) = row.map_err(|e| e.to_string())?;
                match conversation(&mut messages, &id, &json) {
                    Ok(record) => records.push(record),
                    Err(_) => skipped += 1,
                }
            }
        }
        skipped += std::mem::take(&mut store.unimported);
        Ok(Some(LoadedConversations {
            json: Value::Array(records).to_string(),
            skipped,
            version,
        }))
    })
}

pub(crate) fn write(dir: &Path, records: &[ConversationRecord], removed: &[String]) -> Result<(), String> {
    with_store(dir, |store| {
        let tx = store
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        for record in records {
            put(&tx, record)?;
        }
        for id in removed {
            tx.execute("DELETE FROM conversations WHERE id=?1", [id])
                .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())
    })?;
    // A deleted conversation must not survive in its pre-SQLite recovery copy.
    // After the commit, so a rolled-back delete keeps its file; an error here
    // makes the renderer retry the delete, which finds the rows already gone.
    for id in removed {
        match std::fs::remove_file(legacy_file(dir, id)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Unable to forget conversation {id}: {e}")),
        }
    }
    Ok(())
}

/// The whole index, or `null` when `known` (the last load's `version`) is still
/// the latest any other Klide has written: the answer to nearly every window
/// focus.
#[tauri::command]
pub async fn conversations_load(
    app: tauri::AppHandle,
    known: Option<i64>,
) -> Result<Option<LoadedConversations>, String> {
    crate::blocking::run(move || load_since(&conversations_dir(&app)?, known)).await
}

#[tauri::command]
pub async fn conversations_write(
    app: tauri::AppHandle,
    records: Vec<ConversationRecord>,
    removed: Vec<String>,
) -> Result<(), String> {
    crate::blocking::run(move || write(&conversations_dir(&app)?, &records, &removed)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("klide-sqlite-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
    fn record(id: &str, n: i64) -> ConversationRecord {
        ConversationRecord { id: id.into(), json: serde_json::json!({
            "id":id,"updatedAt":n,"title":"kept","forkedFrom":{"conversationId":"parent"},
            "msgs":[{"role":"user","content":format!("turn {n}"),"attachments":[{"path":"pic.png"}]},{"role":"assistant","thinking":"notes","toolCalls":[]}]
        }).to_string() }
    }
    fn values(dir: &Path) -> Vec<Value> {
        serde_json::from_str(&load(dir).unwrap().json).unwrap()
    }

    #[test]
    fn roundtrip_update_delete_and_unbounded_history() {
        let dir = temp("roundtrip");
        let records: Vec<_> = (0..350).map(|n| record(&format!("c{n}"), n)).collect();
        write(&dir, &records, &[]).unwrap();
        assert_eq!(values(&dir).len(), 350);
        write(&dir, &[record("c0", 500)], &["c1".into()]).unwrap();
        let loaded = values(&dir);
        assert_eq!(loaded.len(), 349);
        assert_eq!(
            loaded[0],
            serde_json::from_str::<Value>(&record("c0", 500).json).unwrap()
        );
        assert!(!loaded.iter().any(|v| v["id"] == "c1"));
        let conn = Connection::open(dir.join("conversations.sqlite3")).unwrap();
        let orphans: i64 = conn
            .query_row(
                "SELECT count(*) FROM conversation_messages WHERE conversation_id='c1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(orphans, 0);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn migrates_json_once_without_touching_transcripts_or_resurrecting_deletions() {
        let dir = temp("migration");
        let original = record("legacy", 1);
        std::fs::write(dir.join("old.json"), &original.json).unwrap();
        std::fs::write(dir.join("broken.json"), "{").unwrap();
        std::fs::write(dir.join("run.jsonl"), "original transcript").unwrap();
        let loaded = load(&dir).unwrap();
        assert_eq!(loaded.skipped, 1);
        assert_eq!(
            values(&dir),
            vec![serde_json::from_str::<Value>(&original.json).unwrap()]
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("old.json")).unwrap(),
            original.json
        );
        write(&dir, &[], &["legacy".into()]).unwrap();
        assert!(values(&dir).is_empty());
        assert_eq!(
            std::fs::read_to_string(dir.join("run.jsonl")).unwrap(),
            "original transcript"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn failed_batch_rolls_back_updates_and_deletions() {
        let dir = temp("rollback");
        write(&dir, &[record("a", 1), record("b", 2)], &[]).unwrap();
        let bad = ConversationRecord {
            id: "bad".into(),
            json: "[]".into(),
        };
        assert!(write(&dir, &[record("a", 3), bad], &["b".into()]).is_err());
        let loaded = values(&dir);
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[1]["updatedAt"], 1);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn edited_and_shortened_snapshots_replace_messages_without_stale_tail_rows() {
        let dir = temp("messages");
        write(&dir, &[record("a", 1)], &[]).unwrap();
        let changed = ConversationRecord {
            id: "a".into(),
            json: serde_json::json!({
                "id":"a", "updatedAt":2, "msgs":[{"role":"user","content":"edited"}]
            })
            .to_string(),
        };
        write(&dir, &[changed], &[]).unwrap();
        assert_eq!(
            values(&dir)[0]["msgs"],
            serde_json::json!([{"role":"user","content":"edited"}])
        );
        write(
            &dir,
            &[ConversationRecord {
                id: "a".into(),
                json: r#"{"id":"a","msgs":[]}"#.into(),
            }],
            &[],
        )
        .unwrap();
        assert_eq!(values(&dir)[0]["msgs"], serde_json::json!([]));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_file_migration_is_retryable_and_never_publishes_a_partial_import() {
        let dir = temp("retry");
        std::fs::write(dir.join("good.json"), record("good", 1).json).unwrap();
        // An unreadable source is an IO failure, not a corrupt record to skip.
        std::fs::create_dir(dir.join("unreadable.json")).unwrap();
        assert!(load(&dir).is_err());
        let conn = Connection::open(dir.join("conversations.sqlite3")).unwrap();
        let count: i64 = conn
            .query_row("SELECT count(*) FROM conversations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
        std::fs::remove_dir(dir.join("unreadable.json")).unwrap();
        assert_eq!(values(&dir).len(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn deleting_a_conversation_removes_its_legacy_recovery_copy() {
        let dir = temp("legacy-delete");
        let gone = legacy_file(&dir, "gone");
        let kept = legacy_file(&dir, "kept");
        std::fs::write(&gone, record("gone", 1).json).unwrap();
        std::fs::write(&kept, record("kept", 2).json).unwrap();
        assert_eq!(values(&dir).len(), 2);
        write(&dir, &[], &["gone".into()]).unwrap();
        assert!(!gone.exists());
        assert!(kept.exists());
        // A conversation that never had a legacy file deletes cleanly too.
        write(&dir, &[record("new", 3)], &[]).unwrap();
        write(&dir, &[], &["new".into()]).unwrap();
        assert_eq!(values(&dir).len(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_corrupt_row_is_counted_and_never_hides_the_rest() {
        let dir = temp("corrupt-row");
        write(&dir, &[record("a", 1), record("b", 2), record("c", 3)], &[]).unwrap();
        let conn = Connection::open(dir.join("conversations.sqlite3")).unwrap();
        conn.execute(
            "UPDATE conversation_messages SET body='{' WHERE conversation_id='b'",
            [],
        )
        .unwrap();
        conn.execute("UPDATE conversations SET metadata='[' WHERE id='c'", [])
            .unwrap();
        let loaded = load(&dir).unwrap();
        assert_eq!(loaded.skipped, 2);
        let ids: Vec<Value> = serde_json::from_str::<Vec<Value>>(&loaded.json)
            .unwrap()
            .into_iter()
            .map(|v| v["id"].clone())
            .collect();
        assert_eq!(ids, vec![Value::from("a")]);
        // Rewriting the thread repairs it.
        write(&dir, &[record("b", 4)], &[]).unwrap();
        assert_eq!(values(&dir).len(), 2);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_reload_is_skipped_until_another_connection_writes() {
        let dir = temp("since");
        write(&dir, &[record("mine", 1)], &[]).unwrap();
        let first = load_since(&dir, None).unwrap().unwrap();
        assert_eq!(load_since(&dir, Some(first.version)).unwrap(), None);
        // This process's own save is already in the renderer.
        write(&dir, &[record("mine", 2)], &[]).unwrap();
        assert_eq!(load_since(&dir, Some(first.version)).unwrap(), None);
        // A second Klide has its own connection.
        let other = Connection::open(dir.join("conversations.sqlite3")).unwrap();
        put(&other, &record("theirs", 3)).unwrap();
        // Its save is seen even when this process saved after it.
        write(&dir, &[record("mine", 4)], &[]).unwrap();
        let next = load_since(&dir, Some(first.version)).unwrap().unwrap();
        assert_ne!(next.version, first.version);
        assert_eq!(values(&dir).len(), 2);
        assert_eq!(load_since(&dir, Some(next.version)).unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unreadable_legacy_files_are_reported_on_the_first_load_only() {
        let dir = temp("report-once");
        std::fs::write(dir.join("broken.json"), "{").unwrap();
        assert_eq!(load(&dir).unwrap().skipped, 1);
        assert_eq!(load(&dir).unwrap().skipped, 0);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ids_are_database_keys_and_must_match_the_payload() {
        let dir = temp("ids");
        write(&dir, &[record("../../escape'", 1)], &[]).unwrap();
        assert_eq!(values(&dir)[0]["id"], "../../escape'");
        assert!(write(
            &dir,
            &[ConversationRecord {
                id: "wrong".into(),
                json: record("other", 1).json
            }],
            &[]
        )
        .is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_conversation_from_a_home_that_moved_follows_it_to_this_home() {
        let dir = temp("rehome");
        let home = temp("rehome-home");
        std::fs::create_dir_all(home.join("Documents/KIDE")).unwrap();
        let gone = "/Users/klide-test-gone-home";
        let rec = |id: &str, cwd: &str, text: &str| ConversationRecord {
            id: id.into(),
            json: format!(
                r#"{{"id":"{id}","updatedAt":1,"cwd":"{cwd}","msgs":[{{"text":"{text}"}}]}}"#
            ),
        };
        write(
            &dir,
            &[
                // Its folder exists under this home: it moves, messages too.
                rec(
                    "a",
                    &format!("{gone}/Documents/KIDE"),
                    &format!("see {gone}/Documents/KIDE/x.rs"),
                ),
                // Same old home, but no such folder here: left exactly as it was.
                rec(
                    "b",
                    &format!("{gone}/Movies/Raw"),
                    &format!("in {gone}/Movies/Raw"),
                ),
                // The old home itself: moves although no trailing slash follows it.
                rec("c", gone, "home"),
            ],
            &[],
        )
        .unwrap();
        assert_eq!(with_store(&dir, |s| rehome(&s.conn, &home)).unwrap(), 2);
        let all = values(&dir);
        let find = |id: &str| all.iter().find(|v| v["id"] == id).unwrap().clone();
        let h = home.to_string_lossy();
        assert_eq!(find("a")["cwd"], format!("{h}/Documents/KIDE"));
        assert_eq!(
            find("a")["msgs"][0]["text"],
            format!("see {h}/Documents/KIDE/x.rs")
        );
        assert_eq!(find("b")["cwd"], format!("{gone}/Movies/Raw"));
        assert_eq!(
            find("b")["msgs"][0]["text"],
            format!("in {gone}/Movies/Raw")
        );
        assert_eq!(find("c")["cwd"], h.to_string());
        // A second open finds nothing left to move.
        assert_eq!(with_store(&dir, |s| rehome(&s.conn, &home)).unwrap(), 0);
    }

    #[test]
    fn a_corrupt_row_never_stops_a_home_move_or_the_store() {
        let dir = temp("rehome-corrupt");
        let home = temp("rehome-corrupt-home");
        std::fs::create_dir_all(home.join("p")).unwrap();
        let gone = "/Users/klide-test-gone-corrupt";
        write(
            &dir,
            &[ConversationRecord {
                id: "a".into(),
                json: format!(r#"{{"id":"a","updatedAt":1,"cwd":"{gone}/p","msgs":[]}}"#),
            }],
            &[],
        )
        .unwrap();
        with_store(&dir, |s| {
            s.conn
                .execute(
                    "INSERT INTO conversations (id, updated_at, metadata) VALUES ('bad', 0, '[')",
                    [],
                )
                .map_err(|e| e.to_string())
        })
        .unwrap();
        assert_eq!(with_store(&dir, |s| rehome(&s.conn, &home)).unwrap(), 1);
        let loaded = load(&dir).unwrap();
        assert_eq!(loaded.skipped, 1);
    }

    #[test]
    fn home_prefix_reads_mac_and_linux_homes_only() {
        assert_eq!(
            home_prefix("/Users/pierre/Documents/KIDE"),
            Some(("/Users/pierre", "Documents/KIDE"))
        );
        assert_eq!(home_prefix("/home/klide"), Some(("/home/klide", "")));
        assert_eq!(home_prefix("/private/tmp/x"), None);
        assert_eq!(home_prefix("/Users/"), None);
    }
}
