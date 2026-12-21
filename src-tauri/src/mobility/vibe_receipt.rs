//! Vibe 3 has no session ID in MCP metadata. Its post-tool journal contains
//! the server's verbatim response, even when the caller discards the result.
//! A random receipt binds the request without guessing the most recent chat.
use super::{destination, request, Source};
use crate::delegate::{Delegate, ProcessEnv, Vibe};
use serde_json::Value;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

pub(crate) fn request_vibe(machine: &str) -> Result<Value, String> {
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let receipt = format!("klide-move-{:032x}", u128::from_le_bytes(random));
    let mut reply = request(
        Source::VibeReceipt {
            receipt: receipt.clone(),
        },
        machine,
    )?;
    reply["text"] = Value::String(format!(
        "{} Receipt {receipt}",
        reply["text"].as_str().unwrap_or_default()
    ));
    Ok(reply)
}

fn matches_result(line: &str, receipt: &str, machine: &str) -> bool {
    if !line.contains(receipt) {
        return false;
    }
    let Ok(record) = serde_json::from_str::<Value>(line) else {
        return false;
    };
    let request = &record["payload"]["request"];
    let input = &request["input"];
    let call = &input["tool_call"]["call"];
    record["type"] == "action_intent"
        && request["hook"] == "post_tool_call"
        && call["group_name"] == "mcp_klide_mobility"
        && call["tool_name"] == "agent_request_move"
        && call["arguments"]["machine"].as_str().map(str::trim) == Some(machine)
        && input["tool_result"]["type"] == "success"
        && input["tool_result"]["content"][0]["text"]
            .as_str()
            .is_some_and(|text| text.ends_with(&format!("Receipt {receipt}")))
}

fn find(root: &Path, receipt: &str, machine: &str, created: i64) -> Result<Option<String>, String> {
    let mut found = None;
    for session in std::fs::read_dir(root)
        .map_err(|_| "Cannot read Vibe session history.")?
        .flatten()
    {
        let id = session.file_name().to_string_lossy().into_owned();
        if !session.file_type().is_ok_and(|t| t.is_dir())
            || !crate::delegate::run_sessions::plain_id(&id)
            || id.starts_with("child-")
        {
            continue;
        }
        let journal = session.path().join("journal");
        if journal.is_symlink() {
            continue;
        }
        let Ok(files) = std::fs::read_dir(journal) else {
            continue;
        };
        for entry in files.flatten() {
            if !entry.file_type().is_ok_and(|t| t.is_file())
                || entry.path().extension().is_none_or(|e| e != "jsonl")
            {
                continue;
            }
            // Only a freshly appended tool result can contain our random receipt.
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            let modified = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok());
            if modified.is_some_and(|time| (time.as_millis() as i64) < created - 2000) {
                continue;
            }
            let mut file =
                std::fs::File::open(entry.path()).map_err(|_| "Cannot open the Vibe journal.")?;
            let mut tail = Vec::new();
            file.seek(SeekFrom::Start(metadata.len().saturating_sub(1024 * 1024)))
                .and_then(|_| file.take(1024 * 1024).read_to_end(&mut tail))
                .map_err(|_| "Cannot read the Vibe journal.")?;
            if !String::from_utf8_lossy(&tail)
                .lines()
                .any(|line| matches_result(line, receipt, machine))
            {
                continue;
            }
            if found.replace(id.clone()).is_some() {
                return Err("Multiple Vibe sessions match. No conversation was selected.".into());
            }
            break;
        }
    }
    Ok(found)
}

pub(super) fn resolve(receipt: &str, machine: &str, created: i64) -> Result<Source, String> {
    let machine = destination(machine)?;
    let root = Vibe
        .sessions_dir(&ProcessEnv)
        .ok_or("Vibe session folder unavailable.")?;
    // The Mac may receive the ticket before the MCP client has logged its reply.
    for _ in 0..20 {
        if let Some(session) = find(&root, receipt, &machine, created)? {
            return Ok(Source::Native {
                provider: "vibe".into(),
                session,
            });
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    Err("Vibe did not record this exact move request. Check session logging and try again.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_unique_matching_vibe_tool_result_selects_a_session() {
        let dir = std::env::temp_dir().join(crate::agent::transcripts::run_id());
        let event = serde_json::json!({"type":"action_intent","payload":{"request":{
            "hook":"post_tool_call","input":{
                "tool_call":{"call":{"group_name":"mcp_klide_mobility","tool_name":"agent_request_move","arguments":{"machine":"box"}}},
                "tool_result":{"type":"success","content":[{"text":"Review in Klide. Receipt token"}]}
            }}}}).to_string();
        let write = |id: &str, text: &str| {
            let path = dir.join(id).join("journal");
            std::fs::create_dir_all(&path).unwrap();
            std::fs::write(path.join("1.jsonl"), text).unwrap();
        };
        write("exact", &event);
        write("newer", r#"{"role":"user","text":"Receipt token"}"#);
        assert_eq!(
            find(&dir, "token", "box", 0).unwrap().as_deref(),
            Some("exact")
        );
        assert_eq!(find(&dir, "token", "another", 0).unwrap(), None);
        write("copy", &event);
        assert!(find(&dir, "token", "box", 0).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
