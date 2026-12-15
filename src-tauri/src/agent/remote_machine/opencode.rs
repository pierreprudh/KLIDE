//! OpenCode 2 owns its database. Move a single native export through its CLI.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const INVALID: &str = "Invalid OpenCode session export";
const REQUIRED: &str =
    "Install OpenCode 2 with session import and export on both machines to move this conversation";

fn cli(args: &[&str]) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let binary = crate::cli::resolve_command("opencode").map_err(|_| REQUIRED)?;
    let mut child = Command::new(binary)
        .args(args)
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| REQUIRED)?;
    let mut pipe = child.stdout.take().unwrap();
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        pipe.read_to_end(&mut bytes).map(|_| bytes)
    });
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            // Some releases report an existing ID by exit status, others
            // exit zero. Either way import must verify the stored messages.
            Ok(Some(_)) if args.starts_with(&["session", "import"]) => break,
            Ok(Some(_)) => return Err("OpenCode could not export the session".into()),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("OpenCode session transfer timed out".into());
            }
        }
    }
    reader
        .join()
        .map_err(|_| INVALID)?
        .map_err(|e| e.to_string())
}

fn check(id: &str) -> Result<(), String> {
    if !id.starts_with("ses_") || !crate::delegate::run_sessions::plain_id(id) {
        return Err(INVALID.into());
    }
    let version = cli(&["--version"]).map_err(|_| REQUIRED)?;
    let version = String::from_utf8_lossy(&version);
    let number = version.split_whitespace().last().unwrap_or_default();
    if !number.trim_start_matches('v').starts_with("2.") {
        return Err(REQUIRED.into());
    }
    Ok(())
}

fn parse(bytes: &[u8], id: &str) -> Result<Value, String> {
    let v: Value = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    if v["info"]["id"] != id || !v["messages"].is_array() {
        return Err(INVALID.into());
    }
    Ok(v)
}

fn read(id: &str) -> Result<Value, String> {
    parse(&cli(&["session", "export", "--standalone", id])?, id)
}

pub(super) fn export(id: &str) -> Result<Vec<String>, String> {
    check(id)?;
    let data = serde_json::to_vec(&read(id)?).map_err(|_| INVALID)?;
    Ok(STANDARD
        .encode(data)
        .as_bytes()
        .chunks(super::FOLDER_CHUNK)
        .map(|s| String::from_utf8_lossy(s).into_owned())
        .collect())
}

// OpenCode refuses duplicate session AND message IDs. A deterministic fork
// lets retries find the same import while preserving the previous copy.
fn fork(v: &mut Value, root: &str) -> Result<String, String> {
    let seed = Sha256::digest(serde_json::to_vec(&v).map_err(|_| INVALID)?);
    let key = |prefix: &str, id: &str| {
        format!(
            "{prefix}_{:.26}",
            format!(
                "{:x}",
                Sha256::new()
                    .chain_update(seed)
                    .chain_update(root)
                    .chain_update(id)
                    .finalize()
            )
        )
    };
    let old = v["info"]["id"].as_str().ok_or(INVALID)?;
    let new = key("ses", old);
    let mut ids = HashMap::from([(old.to_owned(), new.clone())]);
    for msg in v["messages"].as_array().ok_or(INVALID)? {
        let id = msg["id"].as_str().ok_or(INVALID)?;
        if !id.starts_with("msg_") || ids.insert(id.into(), key("msg", id)).is_some() {
            return Err(INVALID.into());
        }
    }
    fn rewrite(v: &mut Value, ids: &HashMap<String, String>) {
        match v {
            Value::Object(map) => {
                for (k, value) in map {
                    if matches!(
                        k.as_str(),
                        "id" | "sessionID"
                            | "messageID"
                            | "parentID"
                            | "userMessageID"
                            | "assistantMessageID"
                    ) {
                        if let Some(new) = value.as_str().and_then(|s| ids.get(s)) {
                            *value = Value::String(new.clone());
                        }
                    } else if !matches!(k.as_str(), "input" | "output" | "metadata" | "arguments") {
                        rewrite(value, ids);
                    }
                }
            }
            Value::Array(a) => {
                for item in a {
                    rewrite(item, ids)
                }
            }
            _ => {}
        }
    }
    rewrite(v, &ids);
    Ok(new)
}

pub(super) fn decode(text: &str, session: &str) -> Result<Value, String> {
    let bytes = STANDARD
        .decode(text.lines().collect::<String>())
        .map_err(|_| INVALID)?;
    parse(&bytes, session)
}

pub(super) fn import(
    text: &str,
    session: &str,
    root: &Path,
    staging: &Path,
) -> Result<String, String> {
    check(session)?;
    let mut v = decode(text, session)?;
    let canonical = root.canonicalize().map_err(|e| e.to_string())?;
    let dir = canonical.to_str().ok_or(INVALID)?;
    let mut id = session.to_string();
    for attempt in 0..2 {
        let file = staging.join(format!(
            "{}.opencode.json",
            crate::agent::transcripts::run_id()
        ));
        crate::durable::write_atomic_private(&file, &serde_json::to_vec(&v).map_err(|_| INVALID)?)?;
        let result = cli(&[
            "session",
            "import",
            "--standalone",
            "--directory",
            dir,
            file.to_str().ok_or(INVALID)?,
        ]);
        let _ = std::fs::remove_file(file);
        // The CLI can exit zero on a conflict. Check the stored messages.
        result?;
        if let Ok(actual) = read(&id) {
            if actual["messages"] == v["messages"] && actual["info"]["location"]["directory"] == dir
            {
                return Ok(id);
            }
        }
        if attempt == 0 {
            id = fork(&mut v, dir)?;
        }
    }
    Err(
        "OpenCode could not verify the imported session. The source still owns this conversation."
            .into(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn forks_are_retryable_and_preserve_message_content() {
        let mut v = serde_json::json!({"info":{"id":"ses_a"},"messages":[{"id":"msg_a","text":"msg_a"},{"id":"msg_b","parentID":"msg_a","input":{"id":"msg_b"}}]});
        let mut retry = v.clone();
        let id = fork(&mut v, "/project").unwrap();
        assert_eq!(id, fork(&mut retry, "/project").unwrap());
        assert_eq!(v, retry);
        assert_eq!(v["info"]["id"], id);
        assert_eq!(id.len(), 30);
        assert_eq!(v["messages"][1]["parentID"], v["messages"][0]["id"]);
        assert_eq!(v["messages"][0]["text"], "msg_a");
        assert_eq!(v["messages"][1]["input"]["id"], "msg_b");
        assert!(parse(br#"{"info":{"id":"ses_b"},"messages":[]}"#, "ses_a").is_err());
    }
    #[test]
    #[ignore = "Requires OpenCode 2 in a disposable HOME and an export from a second machine"]
    fn native_return() {
        let root = std::env::var("KLIDE_TEST_OC_ROOT").unwrap();
        let root = Path::new(&root);
        assert_eq!(std::env::var_os("HOME").as_deref(), Some(root.as_os_str()));
        let data = std::fs::read(root.join("return.json")).unwrap();
        let v: Value = serde_json::from_slice(&data).unwrap();
        let id = v["info"]["id"].as_str().unwrap();
        let before = export(id).unwrap();
        let text = STANDARD.encode(data);
        let new_id = import(&text, id, root, root).unwrap();
        assert_ne!(id, new_id);
        assert_eq!(before, export(id).unwrap());
        assert_eq!(new_id, import(&text, id, root, root).unwrap());
        println!("Returned as {new_id}");
    }
}
