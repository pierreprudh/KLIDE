//! Native stores that can't be treated as a single JSONL file.
//! Only the requested session crosses the wire. Never copy a profile DB.
use super::{
    mobility::{store, Store},
    run_sessions::plain_id,
    AgentRun, Env, RunMessage,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn ro(path: &Path) -> Result<Connection> {
    Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(err)
}
pub(crate) fn handles(id: &str) -> bool {
    matches!(store(id), Some(Store::Hermes | Store::Antigravity))
}
fn home(provider: &str, env: &dyn Env) -> Result<PathBuf> {
    super::lookup(provider)
        .and_then(|d| d.config_home(env))
        .ok_or_else(|| "CLI home unavailable".into())
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Turn {
    role: String,
    content: Option<String>,
    tool_call_id: Option<String>,
    tool_calls: Option<String>,
    tool_name: Option<String>,
    timestamp: f64,
    finish_reason: Option<String>,
    api_content: Option<String>,
    reasoning: Option<String>,
    reasoning_content: Option<String>,
    reasoning_details: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(tag = "format", deny_unknown_fields)]
enum Record {
    Hermes {
        session: String,
        cwd: String,
        model: Option<String>,
        started: f64,
        turns: Vec<Turn>,
    },
    Antigravity {
        session: String,
        transcript: String,
        database: String,
    },
}
pub(crate) struct Snapshot {
    pub row: AgentRun,
    pub messages: Vec<RunMessage>,
    pub lines: Vec<String>,
}

fn chat(role: &str, text: &str) -> Option<RunMessage> {
    if !matches!(role, "user" | "assistant") || text.trim().is_empty() {
        return None;
    }
    Some(RunMessage {
        role: role.into(),
        text: text.into(),
        tools: vec![],
        images: vec![],
    })
}
fn row(
    source: &str,
    id: &str,
    cwd: String,
    messages: &[RunMessage],
    done: bool,
    ts: i64,
) -> AgentRun {
    AgentRun {
        id: id.into(),
        path: id.into(),
        source: source.into(),
        title: messages
            .iter()
            .find(|m| m.role == "user")
            .map(|m| super::clean_title(&m.text))
            .unwrap_or_else(|| source.into()),
        model: None,
        project: super::runs::project_name(&cwd),
        cwd: (!cwd.is_empty()).then_some(cwd),
        git_branch: None,
        created_ms: ts,
        updated_ms: ts,
        message_count: messages.len() as u32,
        exchanges: None,
        context_tokens: None,
        input_tokens: 0,
        output_tokens: 0,
        status: if done { "done" } else { "running" }.into(),
        files_touched: 0,
        cost_usd: None,
        subagent_count: 0,
        last_event: None,
        worktree: None,
        parent_id: None,
        pr_urls: Vec::new(),
        klide_hosted: false,
    }
}
pub(crate) fn read(provider: &str, id: &str, env: &dyn Env, full: bool) -> Result<Snapshot> {
    snapshot(provider, id, &home(provider, env)?, full)
}
fn snapshot(provider: &str, id: &str, dir: &Path, full: bool) -> Result<Snapshot> {
    if !plain_id(id) {
        return Err("Invalid native session ID".into());
    }
    let (row, messages, record) = match store(provider) {
        Some(Store::Hermes) => hermes(dir, id)?,
        Some(Store::Antigravity) => agy(dir, id, full)?,
        _ => return Err("Unknown database store".into()),
    };
    let lines = if full {
        let text = STANDARD.encode(serde_json::to_vec(&record).map_err(err)?);
        text.as_bytes()
            .chunks(512 * 1024)
            .map(|s| String::from_utf8_lossy(s).into_owned())
            .collect()
    } else {
        vec![]
    };
    Ok(Snapshot {
        row,
        messages,
        lines,
    })
}

pub(crate) fn hermes_receipt(token: &str, machine: &str, created: i64) -> Result<Option<String>> {
    let db = ro(&home("hermes", &super::ProcessEnv)?.join("state.db"))?;
    find_receipt(&db, token, machine, created)
}

fn find_receipt(
    db: &Connection,
    token: &str,
    machine: &str,
    created: i64,
) -> Result<Option<String>> {
    // Match the exact result to its own call. Hermes may defer MCP tools
    // through tool_call, including a batch of several unrelated calls.
    let mut q = db
        .prepare(
            "SELECT r.session_id, a.tool_calls, r.tool_call_id FROM messages r
       JOIN messages a ON r.session_id=a.session_id AND a.id<r.id
       WHERE r.role='tool' AND r.timestamp>=?2 AND r.active=1
       AND r.tool_name='mcp__klide_mobility__agent_request_move' AND instr(r.content,?1)>0
       AND a.role='assistant' AND a.tool_calls IS NOT NULL AND a.active=1",
        )
        .map_err(err)?;
    let rows = q
        .query_map(params![token, created as f64 / 1000. - 2.], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(err)?;
    let mut found = None;
    for row in rows {
        let (id, raw, key) = row.map_err(err)?;
        let Ok(calls) = serde_json::from_str::<Vec<serde_json::Value>>(&raw) else {
            continue;
        };
        let matches = calls.iter().any(|call| {
            if call["id"] != key && call["call_id"] != key {
                return false;
            }
            let f = &call["function"];
            let args = match f["arguments"].as_str() {
                Some(s) => serde_json::from_str(s).unwrap_or_default(),
                None => f["arguments"].clone(),
            };
            let name = "mcp__klide_mobility__agent_request_move";
            let matches =
                |v: &serde_json::Value| v["machine"].as_str().map(str::trim) == Some(machine);
            let wrapped = |v: &serde_json::Value| v["name"] == name && matches(&v["arguments"]);
            (f["name"] == name && matches(&args))
                || (f["name"] == "tool_call"
                    && (wrapped(&args)
                        || args["calls"]
                            .as_array()
                            .is_some_and(|calls| calls.iter().any(wrapped))))
        });
        if matches && (!plain_id(&id) || found.replace(id).is_some()) {
            return Err("Ambiguous Hermes tool receipt".into());
        }
    }
    Ok(found)
}

fn hermes(dir: &Path, id: &str) -> Result<(AgentRun, Vec<RunMessage>, Record)> {
    let mut conn = ro(&dir.join("state.db"))?;
    let db = conn.transaction().map_err(err)?;
    let (cwd,model,started):(String,Option<String>,f64)=db.query_row(
        "SELECT coalesce(cwd,''),model,started_at FROM sessions WHERE id=?1 AND source IN ('local','cli','acp','oneshot') AND coalesce(parent_session_id,'')=''",
        [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(|_|"Hermes needs a root CLI session.")?;
    let leased:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM session_turn_leases WHERE conversation_id=?1 AND expires_at>unixepoch())",[id],|r|r.get(0)).map_err(err)?;
    let mut q=db.prepare("SELECT role,content,tool_call_id,tool_calls,tool_name,timestamp,finish_reason,api_content,reasoning,reasoning_content,reasoning_details FROM messages WHERE session_id=?1 AND active=1 AND compacted=0 ORDER BY id").map_err(err)?;
    let turns = q
        .query_map([id], |r| {
            Ok(Turn {
                role: r.get(0)?,
                content: r.get(1)?,
                tool_call_id: r.get(2)?,
                tool_calls: r.get(3)?,
                tool_name: r.get(4)?,
                timestamp: r.get(5)?,
                finish_reason: r.get(6)?,
                api_content: r.get(7)?,
                reasoning: r.get(8)?,
                reasoning_content: r.get(9)?,
                reasoning_details: r.get(10)?,
            })
        })
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;
    let messages: Vec<_> = turns
        .iter()
        .filter_map(|m| chat(&m.role, m.content.as_deref()?))
        .collect();
    let done = !leased
        && turns.last().is_some_and(|t| {
            t.role == "assistant"
                && matches!(t.tool_calls.as_deref(), None | Some("" | "[]" | "null"))
        });
    let mut run = row(
        "hermes",
        id,
        cwd.clone(),
        &messages,
        done,
        (started * 1000.) as i64,
    );
    run.updated_ms = turns
        .last()
        .map_or(run.created_ms, |t| (t.timestamp * 1000.) as i64);
    Ok((
        run,
        messages,
        Record::Hermes {
            session: id.into(),
            cwd,
            model,
            started,
            turns,
        },
    ))
}

fn agy_log(dir: &Path, id: &str) -> PathBuf {
    dir.join("brain")
        .join(id)
        .join(".system_generated/logs/transcript.jsonl")
}
fn agy_db(dir: &Path, id: &str) -> PathBuf {
    dir.join("conversations").join(format!("{id}.db"))
}
fn validate_trajectory(conn: &Connection, id: &str) -> Result<()> {
    let owned: bool = conn
        .query_row(
            "SELECT count(*)=1 AND min(cascade_id)=?1 FROM trajectory_meta",
            [id],
            |r| r.get(0),
        )
        .map_err(err)?;
    if !owned {
        return Err("Antigravity conversation ID changed".into());
    }
    Ok(())
}
fn agy_messages(text: &str) -> Result<Vec<RunMessage>> {
    let mut messages = vec![];
    for line in text.lines() {
        let v: serde_json::Value = serde_json::from_str(line).map_err(err)?;
        let role = match v["type"].as_str() {
            Some("USER_INPUT") => "user",
            Some("PLANNER_RESPONSE") => "assistant",
            _ => continue,
        };
        if let Some(msg) = v["content"].as_str().and_then(|s| chat(role, s)) {
            messages.push(msg);
        }
    }
    Ok(messages)
}
fn agy_image(dir: &Path, id: &str) -> Result<String> {
    let from = ro(&agy_db(dir, id))?;
    validate_trajectory(&from, id)?;
    // SQLite's backup API includes committed WAL pages. Only this
    // conversation travels, never the global search index or credentials.
    let mut to = Connection::open_in_memory().map_err(err)?;
    rusqlite::backup::Backup::new(&from, &mut to)
        .map_err(err)?
        .run_to_completion(256, std::time::Duration::from_millis(5), None)
        .map_err(err)?;
    let data = to.serialize("main").map_err(err)?;
    // The serialized copy has no WAL beside it. SQLite deserialize
    // requires rollback-journal read/write versions in its header.
    let mut image = data.to_vec();
    if image.get(18..20) == Some(&[2, 2]) {
        image[18..20].copy_from_slice(&[1, 1]);
    }
    // The backup writes a new change counter and matching version-valid-for
    // value. Normalize this pair in the standalone image for round trips.
    if image.len() >= 100 && image[24..28] == image[92..96] {
        image[24..28].copy_from_slice(&1u32.to_be_bytes());
        image[92..96].copy_from_slice(&1u32.to_be_bytes());
    }
    Ok(STANDARD.encode(image))
}

// The CLI creates its own index on resume. An immediate return can use
// Klide's private placement only while both imported files are unchanged.
fn placement(dir: &Path, id: &str) -> PathBuf {
    agy_db(dir, id).with_extension("klide-placement")
}
fn fingerprint(transcript: &str, database: &str) -> String {
    format!(
        "{:x}:{:x}",
        Sha256::digest(transcript.as_bytes()),
        Sha256::digest(database.as_bytes())
    )
}
fn agy(dir: &Path, id: &str, full: bool) -> Result<(AgentRun, Vec<RunMessage>, Record)> {
    let index = dir.join("conversation_summaries.db");
    let summary: Option<(String, bool, bool)> = if index.try_exists().map_err(err)? {
        ro(&index)?.query_row("SELECT coalesce(workspace_uris,'[]'),status='CASCADE_RUN_STATUS_IDLE' AND NOT coalesce(not_fully_idle,0),
            coalesce(parent_conversation_id,'')='' AND coalesce(nesting_depth,0)=0
            FROM conversation_summaries WHERE conversation_id=?1",[id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(err)?
    } else {
        None
    };
    let path = agy_log(dir, id);
    if !path
        .canonicalize()
        .map_err(err)?
        .starts_with(dir.canonicalize().map_err(err)?)
    {
        return Err("Unsafe Antigravity transcript path".into());
    }
    let transcript = std::fs::read_to_string(&path).map_err(err)?;
    let messages = agy_messages(&transcript)?;
    let database = if full || summary.is_none() {
        agy_image(dir, id)?
    } else {
        String::new()
    };
    let (root, idle) = match summary {
        Some((_, _, false)) => return Err("Only a root Antigravity conversation can move.".into()),
        Some((uris, idle, true)) => {
            let paths: Vec<String> = serde_json::from_str(&uris).map_err(err)?;
            let root = match paths.as_slice() {
                [] => PathBuf::new(),
                [uri] => tauri::Url::parse(uri)
                    .ok()
                    .and_then(|v| v.to_file_path().ok())
                    .ok_or("No local Antigravity project.")?,
                _ => return Err("Antigravity cannot move multiple workspaces.".into()),
            };
            (root, idle)
        }
        None => {
            let file = placement(dir, id);
            if file.is_symlink() {
                return Err("Unsafe placement".into());
            }
            let (root, hash): (PathBuf, String) =
                serde_json::from_slice(&std::fs::read(file).map_err(err)?).map_err(err)?;
            if hash != fingerprint(&transcript, &database) {
                return Err(
                    "Antigravity has changed since import. Wait for the CLI to finish indexing."
                        .into(),
                );
            }
            (root, true)
        }
    };
    let done = idle && messages.last().is_some_and(|m| m.role == "assistant");
    let run = row(
        "antigravity",
        id,
        root.to_string_lossy().into(),
        &messages,
        done,
        super::runs::mtime_ms(&path),
    );
    Ok((
        run,
        messages,
        Record::Antigravity {
            session: id.into(),
            transcript,
            database,
        },
    ))
}

pub(crate) fn install(provider: &str, id: &str, text: &str, root: &Path) -> Result<String> {
    install_into(
        provider,
        id,
        text,
        root,
        &home(provider, &super::ProcessEnv)?,
    )
}
/// Written as `acp`: Klide continues it over ACP, and only a session an ACP
/// client owns takes that client's MCP servers and asks it before an edit.
fn insert_hermes(
    tx: &rusqlite::Transaction,
    key: &str,
    root: &Path,
    model: Option<&str>,
    started: f64,
    turns: &[Turn],
) -> Result<()> {
    tx.execute("INSERT INTO sessions(id,source,cwd,model,started_at,message_count) VALUES(?1,'acp',?2,?3,?4,?5)",params![key,root.to_string_lossy(),model,started,turns.len() as i64]).map_err(err)?;
    for t in turns {
        tx.execute("INSERT INTO messages(session_id,role,content,tool_call_id,tool_calls,tool_name,timestamp,finish_reason,api_content,reasoning,reasoning_content,reasoning_details) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",params![key,t.role,t.content,t.tool_call_id,t.tool_calls,t.tool_name,t.timestamp,t.finish_reason,t.api_content,t.reasoning,t.reasoning_content,t.reasoning_details]).map_err(err)?;
    }
    Ok(())
}

/// Copy a session Hermes's terminal owns into one Klide can drive, and answer
/// its id. The original is left as it was.
pub(crate) fn hermes_owned_copy(id: &str, root: &Path) -> Result<String> {
    owned_copy_in(&home("hermes", &super::ProcessEnv)?, id, root)
}
fn owned_copy_in(dir: &Path, id: &str, root: &Path) -> Result<String> {
    if !plain_id(id) {
        return Err("Invalid native session ID".into());
    }
    let (row, _, record) = hermes(dir, id)?;
    if row.status != "done" {
        return Err("Hermes has not finished its last answer in this conversation. Finish it in the Hermes terminal, then try again.".into());
    }
    let Record::Hermes { model, started, turns, .. } = record else {
        return Err("Unknown database store".into());
    };
    let mut db = Connection::open_with_flags(
        dir.join("state.db"),
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(err)?;
    db.busy_timeout(std::time::Duration::from_secs(5)).map_err(err)?;
    let key = format!("klide_{}", crate::agent::transcripts::run_id());
    let tx = db.transaction().map_err(err)?;
    insert_hermes(&tx, &key, root, model.as_deref(), started, &turns)?;
    tx.commit().map_err(err)?;
    Ok(key)
}

fn install_into(provider: &str, id: &str, text: &str, root: &Path, dir: &Path) -> Result<String> {
    if !plain_id(id) {
        return Err("Invalid native session ID".into());
    }
    let bytes = STANDARD
        .decode(text.lines().collect::<String>())
        .map_err(err)?;
    let record: Record = serde_json::from_slice(&bytes).map_err(err)?;
    match (store(provider), record) {
        (
            Some(Store::Hermes),
            Record::Hermes {
                session,
                model,
                started,
                turns,
                ..
            },
        ) if session == id && !turns.is_empty() => {
            let mut db = Connection::open_with_flags(
                dir.join("state.db"),
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )
            .map_err(|_| "Initialize Hermes on the destination before moving.")?;
            let tx = db.transaction().map_err(err)?;
            // A return trip never replaces an existing user's session.
            let exists = |key: &str| {
                tx.query_row("SELECT 1 FROM sessions WHERE id=?1", [key], |r| {
                    r.get::<_, i64>(0)
                })
                .optional()
                .map_err(err)
            };
            let mut key = id.to_owned();
            if exists(id)?.is_some() {
                key = format!("klide_{:x}", Sha256::digest(&bytes));
                if exists(&key)?.is_some() {
                    drop(tx);
                    let (_, _, existing) = hermes(dir, &key)?;
                    if let Record::Hermes {
                        turns: old, cwd, ..
                    } = existing
                    {
                        if cwd == root.to_string_lossy()
                            && serde_json::to_vec(&old).map_err(err)?
                                == serde_json::to_vec(&turns).map_err(err)?
                        {
                            return Ok(key);
                        }
                    }
                    return Err("The previously imported Hermes conversation has changed.".into());
                }
            }
            insert_hermes(&tx, &key, root, model.as_deref(), started, &turns)?;
            tx.commit().map_err(err)?;
            Ok(key)
        }
        (
            Some(Store::Antigravity),
            Record::Antigravity {
                session,
                transcript,
                database,
            },
        ) if session == id => {
            if agy_messages(&transcript)?.is_empty() {
                return Err("Empty Antigravity transcript".into());
            }
            let data = STANDARD.decode(database).map_err(err)?;
            let mut source = Connection::open_in_memory().map_err(err)?;
            source
                .deserialize_read_exact("main", data.as_slice(), data.len(), true)
                .map_err(err)?;
            validate_trajectory(&source, id)?;
            let path = agy_db(dir, id);
            let log = agy_log(dir, id);
            for p in [&path, &log] {
                let parent = p.parent().ok_or("Missing parent")?;
                std::fs::create_dir_all(parent).map_err(err)?;
                if p.is_symlink()
                    || !parent
                        .canonicalize()
                        .map_err(err)?
                        .starts_with(dir.canonicalize().map_err(err)?)
                {
                    return Err("Unsafe conversation store".into());
                }
            }
            if log.try_exists().map_err(err)? != path.try_exists().map_err(err)?
                || placement(dir, id).is_symlink()
            {
                return Err(
                    "Incomplete Antigravity history. The destination was left unchanged.".into(),
                );
            }
            if path.exists() {
                let (local, _, _) = agy(dir, id, false)?;
                if local.status != "done" || local.cwd.as_deref() != root.to_str() {
                    return Err("Antigravity is busy or belongs to a different project.".into());
                }
                validate_trajectory(&ro(&path)?, id)?;
                let prior = std::fs::read_to_string(&log).map_err(err)?;
                if prior == transcript {
                    if agy_image(dir, id)? == STANDARD.encode(&data) {
                        return Ok(id.into());
                    }
                    return Err("Antigravity has different steps for the same transcript.".into());
                }
                if prior.is_empty() || !transcript.starts_with(&prior) {
                    return Err(
                        "Antigravity history has diverged. The local copy was left unchanged."
                            .into(),
                    );
                }
            }
            let mut dest = Connection::open_with_flags(
                &path,
                OpenFlags::SQLITE_OPEN_READ_WRITE
                    | OpenFlags::SQLITE_OPEN_CREATE
                    | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )
            .map_err(err)?;
            rusqlite::backup::Backup::new(&source, &mut dest)
                .map_err(err)?
                .run_to_completion(256, std::time::Duration::from_millis(5), None)
                .map_err(err)?;
            validate_trajectory(&dest, id)?;
            drop(dest);
            crate::durable::write_atomic_private(&log, transcript.as_bytes())?;
            let mark = serde_json::to_vec(&(root, fingerprint(&transcript, &agy_image(dir, id)?)))
                .map_err(err)?;
            crate::durable::write_atomic_private(&placement(dir, id), &mark)?;
            Ok(id.into())
        }
        _ => Err("Native export does not match the reviewed provider and session.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn dir() -> PathBuf {
        let d = std::env::temp_dir().join(crate::agent::transcripts::run_id());
        std::fs::create_dir_all(&d).unwrap();
        d.canonicalize().unwrap()
    }
    fn init_hermes(dir: &Path) -> Connection {
        let c = Connection::open(dir.join("state.db")).unwrap();
        c.execute_batch("CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, cwd TEXT, model TEXT, started_at REAL, parent_session_id TEXT, message_count INTEGER);
          CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id TEXT, role TEXT, content TEXT,tool_call_id TEXT,tool_calls TEXT,tool_name TEXT,timestamp REAL,finish_reason TEXT,api_content TEXT,reasoning TEXT,reasoning_content TEXT,reasoning_details TEXT,active INTEGER DEFAULT 1,compacted INTEGER DEFAULT 0);
          CREATE TABLE session_turn_leases(conversation_id TEXT, expires_at REAL);").unwrap();
        c
    }
    #[test]
    fn hermes_local_sessions_keep_their_project_or_can_be_projectless() {
        let home = dir();
        let db = init_hermes(&home);
        db.execute_batch(
            "INSERT INTO sessions VALUES
          ('work','local','/app','demo',1,NULL,2),
          ('chat','local',NULL,'demo',1,NULL,2),
          ('child','local','/app','demo',1,'work',2),
          ('other','telegram','/app','demo',1,NULL,2);
          INSERT INTO messages(session_id,role,content,timestamp) VALUES
          ('chat','user','remember mint',1),('chat','assistant','mint',2);",
        )
        .unwrap();
        let read = |id| snapshot("hermes", id, &home, true);
        assert_eq!(read("work").unwrap().row.cwd.as_deref(), Some("/app"));
        let chat = read("chat").unwrap();
        assert_eq!(chat.row.cwd, None);
        assert_eq!(chat.row.status, "done");
        assert_eq!(chat.messages.len(), 2);
        assert!(read("child").is_err());
        assert!(read("other").is_err());
        drop(db);
        std::fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn hermes_carries_one_conversation_and_never_replaces_an_existing_one() {
        let a = dir();
        let b = dir();
        let db = init_hermes(&a);
        let dest = init_hermes(&b);
        db.execute_batch("INSERT INTO sessions VALUES('abc','cli','/a','demo',1,NULL,2),('other','cli','/a','demo',2,NULL,1);
        INSERT INTO messages(session_id,role,content,timestamp) VALUES ('abc','user','remember mint',1),('other','user','private',1),('abc','assistant','mint',2);
        INSERT INTO session_turn_leases VALUES('abc',unixepoch()+20);").unwrap();
        assert_eq!(
            snapshot("hermes", "abc", &a, false).unwrap().row.status,
            "running"
        );
        db.execute_batch("DELETE FROM session_turn_leases").unwrap();
        let s = snapshot("hermes", "abc", &a, true).unwrap();
        assert_eq!(s.row.status, "done");
        let text = s.lines.join("\n");
        assert!(install_into("hermes", "other", &text, Path::new("/b"), &b).is_err());
        let land = || install_into("hermes", "abc", &text, Path::new("/b"), &b).unwrap();
        assert_eq!(land(), "abc");
        let arrived = snapshot("hermes", "abc", &b, false).unwrap();
        assert_eq!(arrived.messages.len(), 2);
        assert_eq!(arrived.row.cwd.as_deref(), Some("/b"));
        assert_eq!(arrived.messages[1].text, "mint");
        assert!(snapshot("hermes", "other", &b, true).is_err());
        let source: String = dest
            .query_row("SELECT source FROM sessions WHERE id='abc'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(source, "acp");
        let duplicate = land();
        assert_ne!(duplicate, "abc");
        assert_eq!(land(), duplicate);
        drop((dest, db));
        std::fs::remove_dir_all(a).unwrap();
        std::fs::remove_dir_all(b).unwrap();
    }
    #[test]
    fn a_terminal_session_is_copied_into_one_klide_owns() {
        let home = dir();
        let db = init_hermes(&home);
        db.execute_batch("INSERT INTO sessions VALUES('term','cli','/a','demo',1,NULL,2),('busy','cli','/a','demo',1,NULL,1);
        INSERT INTO messages(session_id,role,content,timestamp) VALUES ('term','user','remember mint',1),('term','assistant','mint',2),('busy','user','go',1);").unwrap();
        let key = owned_copy_in(&home, "term", Path::new("/a")).unwrap();
        let source = |id: &str| -> String {
            db.query_row("SELECT source FROM sessions WHERE id=?1", [id], |r| r.get(0)).unwrap()
        };
        assert_eq!((source(&key).as_str(), source("term").as_str()), ("acp", "cli"));
        let copy = snapshot("hermes", &key, &home, false).unwrap();
        assert_eq!(copy.messages.len(), 2);
        assert_eq!(copy.row.cwd.as_deref(), Some("/a"));
        assert_eq!(snapshot("hermes", "term", &home, false).unwrap().messages.len(), 2);
        assert!(owned_copy_in(&home, "busy", Path::new("/a")).is_err());
        drop(db);
        std::fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn hermes_requires_the_call_result_and_destination() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,tool_call_id TEXT,tool_calls TEXT,tool_name TEXT,timestamp REAL,active INTEGER);
        INSERT INTO messages VALUES(1,'sid','assistant','',NULL,NULL,NULL,12,1),(2,'sid','tool','Receipt xyz','call',NULL,'mcp__klide_mobility__agent_request_move',13,1);").unwrap();
        assert!(find_receipt(&db, "xyz", "box", 11000).unwrap().is_none());
        let args = serde_json::json!({"name":"mcp__klide_mobility__agent_request_move","arguments":{"machine":"box"}});
        let calls = serde_json::json!([{"id":"call","function":{"name":"tool_call","arguments":args.to_string()}}]);
        db.execute(
            "UPDATE messages SET tool_calls=?1 WHERE id=1",
            [calls.to_string()],
        )
        .unwrap();
        assert_eq!(
            find_receipt(&db, "xyz", "box", 11000).unwrap().as_deref(),
            Some("sid")
        );
        assert!(find_receipt(&db, "xyz", "wrong", 11000).unwrap().is_none());
        assert!(find_receipt(&db, "xyz", "box", 20000).unwrap().is_none());
    }

    #[test]
    fn antigravity_session_keeps_committed_wal_steps_but_no_other_conversations() {
        let a = dir();
        let b = dir();
        std::fs::create_dir_all(a.join("conversations")).unwrap();
        let db = Connection::open(agy_db(&a, "abc")).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL;CREATE TABLE trajectory_meta (cascade_id TEXT);INSERT INTO trajectory_meta VALUES ('abc');CREATE TABLE steps(idx INTEGER);INSERT INTO steps VALUES(123);").unwrap();
        let index = Connection::open(a.join("conversation_summaries.db")).unwrap();
        index.execute_batch(r#"CREATE TABLE conversation_summaries(conversation_id TEXT,workspace_uris TEXT,status TEXT,not_fully_idle INTEGER,parent_conversation_id TEXT,nesting_depth INTEGER);
        INSERT INTO conversation_summaries VALUES ('abc','["file:///tmp/project"]','CASCADE_RUN_STATUS_IDLE',0,'',0);"#).unwrap();
        let uri = tauri::Url::from_directory_path(&a).unwrap();
        index
            .execute(
                "UPDATE conversation_summaries SET workspace_uris=?1",
                [serde_json::json!([uri.as_str()]).to_string()],
            )
            .unwrap();
        let log = agy_log(&a, "abc");
        std::fs::create_dir_all(log.parent().unwrap()).unwrap();
        std::fs::write(&log,"{\"type\":\"USER_INPUT\",\"content\":\"hello\"}\n{\"type\":\"PLANNER_RESPONSE\",\"content\":\"world\"}\n").unwrap();
        let s = snapshot("antigravity", "abc", &a, true).unwrap();
        assert_eq!(s.row.status, "done");
        index
            .execute_batch("UPDATE conversation_summaries SET workspace_uris='[]'")
            .unwrap();
        let general = snapshot("antigravity", "abc", &a, true).unwrap();
        assert_eq!(general.row.cwd, None);
        assert_eq!(general.lines, s.lines);
        index
            .execute(
                "UPDATE conversation_summaries SET workspace_uris=?1",
                [serde_json::json!([uri.as_str(), uri.as_str()]).to_string()],
            )
            .unwrap();
        assert!(snapshot("antigravity", "abc", &a, true).is_err());
        index
            .execute(
                "UPDATE conversation_summaries SET workspace_uris=?1",
                [serde_json::json!([uri.as_str()]).to_string()],
            )
            .unwrap();
        assert_eq!(
            s.lines,
            snapshot("antigravity", "abc", &a, true).unwrap().lines
        );
        let text = s.lines.join("\n");
        let import = |id| install_into("antigravity", id, &text, Path::new("/b"), &b);
        assert!(import("other").is_err());
        assert_eq!(import("abc").unwrap(), "abc");
        assert_eq!(
            ro(&agy_db(&b, "abc"))
                .unwrap()
                .query_row("SELECT idx FROM steps", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            123
        );
        assert!(!b.join("conversation_summaries.db").exists());
        let back = snapshot("antigravity", "abc", &b, true).unwrap();
        assert_eq!(back.row.cwd.as_deref(), Some("/b"));
        assert_eq!(back.messages.len(), 2);
        assert_eq!(back.lines, s.lines);
        assert_eq!(import("abc").unwrap(), "abc");
        Connection::open(agy_db(&b, "abc"))
            .unwrap()
            .execute("INSERT INTO steps VALUES (124)", [])
            .unwrap();
        assert!(snapshot("antigravity", "abc", &b, true).is_err());
        assert!(import("abc").is_err());
        std::fs::write(agy_log(&b, "abc"), "different").unwrap();
        assert!(import("abc").is_err());
        drop((index, db));
        std::fs::remove_dir_all(a).unwrap();
        std::fs::remove_dir_all(b).unwrap();
    }

    #[test]
    #[ignore = "Uses a disposable Hermes profile created with its installed Python client"]
    fn native_hermes_profile() {
        let dest = dir();
        let dir = PathBuf::from(std::env::var("KLIDE_TEST_HERMES_PROFILE").unwrap());
        assert!(dir.join("klide-fixture").is_file());
        ro(&dir.join("state.db"))
            .unwrap()
            .backup("main", dest.join("state.db"), Some(|_| {}))
            .unwrap();
        let src = snapshot("hermes", "test_klide_1", &dir, true).unwrap();
        assert_eq!(src.messages.len(), 2);
        let id = install_into(
            "hermes",
            "test_klide_1",
            &src.lines.join("\n"),
            Path::new("/remote"),
            &dest,
        )
        .unwrap();
        let data = snapshot("hermes", &id, &dest, true).unwrap();
        assert_eq!(data.messages[1].text, "mint");
        assert_eq!(data.row.cwd.as_deref(), Some("/remote"));
        std::fs::remove_dir_all(dest).unwrap();
    }
}
