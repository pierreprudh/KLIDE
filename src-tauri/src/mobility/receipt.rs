//! Identify callers that don't supply a per-call session through MCP.
//! Only a random receipt in an actual tool result can identify the caller.
use super::{directory, valid_ticket, Source};
use crate::delegate::{self, mobility::Identity, Delegate, ProcessEnv};
use serde_json::Value;
use std::io::BufRead;
use std::path::Path;

pub(crate) fn issue(provider: &str, machine: &str) -> Result<Value, String> {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let token = format!("klide-move-{:032x}", u128::from_le_bytes(random));
    let mut reply = super::request(
        Source::Receipt {
            provider: provider.into(),
            receipt: token.clone(),
        },
        machine,
    )?;
    reply["text"] = Value::String(format!(
        "{} Receipt {token}",
        reply["text"].as_str().unwrap_or_default()
    ));
    Ok(reply)
}

fn copilot(
    root: &Path,
    receipt: &str,
    machine: &str,
    created: i64,
) -> Result<Option<String>, String> {
    let mut found = None;
    for dir in std::fs::read_dir(root)
        .map_err(|_| "Copilot session store unavailable.")?
        .flatten()
    {
        if !dir.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let id = dir.file_name().to_string_lossy().to_string();
        let log = dir.path().join("events.jsonl");
        if !delegate::run_sessions::plain_id(&id)
            || log.is_symlink()
            || std::fs::metadata(&log)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .is_some_and(|t| (t.as_millis() as i64) < created - 2000)
        {
            continue;
        }
        let Ok(file) = std::fs::File::open(log) else {
            continue;
        };
        let mut calls = std::collections::HashSet::new();
        for line in std::io::BufReader::new(file).lines().map_while(Result::ok) {
            if !line.contains(receipt) && !line.contains("agent_request_move") {
                continue;
            }
            let Ok(event) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let data = &event["data"];
            let Some(call) = data["toolCallId"].as_str() else {
                continue;
            };
            if !data["parentToolCallId"].is_null() {
                continue;
            }
            if event["type"] == "tool.execution_start"
                && data["toolName"]
                    .as_str()
                    .is_some_and(|s| s == "klide-mobility-agent_request_move")
                && data["arguments"]["machine"].as_str().map(str::trim) == Some(machine)
            {
                calls.insert(call.to_owned());
            }
            if event["type"] == "tool.execution_complete"
                && calls.contains(call)
                && data["success"] == true
                && data["result"].to_string().contains(receipt)
            {
                if found.replace(id.clone()).is_some() {
                    return Err("Multiple Copilot sessions matched this request.".into());
                }
                break;
            }
        }
    }
    Ok(found)
}

fn token_path(receipt: &str) -> Result<std::path::PathBuf, String> {
    let key = receipt
        .strip_prefix("klide-move-")
        .filter(|s| valid_ticket(s))
        .ok_or("Invalid receipt")?;
    Ok(directory()?.join(format!("agy-{key}")))
}
fn hook_identity(event: &Value) -> Option<(&str, &str, &str)> {
    if event["hookEventName"] != "PostToolUse"
        || event["toolCall"]["name"] != "mcp_klide_mobility_agent_request_move"
    {
        return None;
    }
    let id = event["conversationId"]
        .as_str()
        .filter(|s| delegate::run_sessions::plain_id(s))?;
    let machine = event["toolCall"]["args"]["machine"].as_str()?.trim();
    let result = event["result"].as_str()?.split_once("Receipt ")?.1;
    let token = result.get(..43)?;
    if !valid_ticket(token.strip_prefix("klide-move-")?) {
        return None;
    }
    Some((id, machine, token))
}

// Antigravity's PostToolUse hook supplies the authenticated CLI context.
// Never store a tool's input/output or any other hook event.
pub(crate) fn hook(event: &Value) -> Result<(), String> {
    let Some((id, machine, receipt)) = hook_identity(event) else {
        return Ok(());
    };
    let path = token_path(receipt)?;
    let bytes = serde_json::to_vec(&(id, machine)).map_err(|e| e.to_string())?;
    crate::durable::write_atomic_new(&path, &bytes)
}
fn agy(receipt: &str, machine: &str) -> Result<Option<String>, String> {
    let path = token_path(receipt)?;
    if !path.is_file() || path.is_symlink() {
        return Ok(None);
    }
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    std::fs::remove_file(&path).map_err(|e| e.to_string())?;
    let (id, requested): (String, String) =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid Antigravity hook")?;
    if requested != machine || !delegate::run_sessions::plain_id(&id) {
        return Err("Antigravity request changed.".into());
    }
    Ok(Some(id))
}

pub(super) fn resolve(
    provider: &str,
    receipt: &str,
    machine: &str,
    created: i64,
) -> Result<Source, String> {
    let cfg = delegate::mobility::capability(provider).ok_or("Unknown CLI")?;
    let _ = token_path(receipt)?;
    for _ in 0..80 {
        let id = match cfg.identity {
            Identity::Journal => return super::vibe_receipt::resolve(receipt, machine, created),
            Identity::Events => copilot(
                &delegate::Copilot
                    .sessions_dir(&ProcessEnv)
                    .ok_or("Copilot home unavailable")?,
                receipt,
                machine,
                created,
            )?,
            Identity::Messages => delegate::session_db::hermes_receipt(receipt,machine,created)?,
            Identity::Hook => agy(receipt, machine)?,
            _ => return Err("Unexpected receipt".into()),
        };
        if let Some(session) = id {
            return Ok(Source::Native {
                provider: provider.into(),
                session,
            });
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    Err(format!("Could not verify the exact {provider} tool result. Check the CLI integration and session logging."))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn copilot_needs_the_actual_tool_result_and_one_matching_session() {
        let dir = std::env::temp_dir().join(crate::agent::transcripts::run_id());
        let log = r#"{"type":"tool.execution_start","data":{"toolName":"klide-mobility-agent_request_move","arguments":{"machine":"box"},"toolCallId":"call"}}
{"type":"tool.execution_complete","data":{"toolCallId":"call","success":true,"result":{"content":"Receipt token"}}}"#;
        for id in ["one", "two"] {
            let path = dir.join(id);
            std::fs::create_dir_all(&path).unwrap();
            std::fs::write(path.join("events.jsonl"), log).unwrap();
            let result = copilot(&dir, "token", "box", 0);
            if id == "one" {
                assert_eq!(result.unwrap().as_deref(), Some("one"))
            } else {
                assert!(result.is_err())
            }
        }
        assert!(copilot(&dir, "token", "wrong", 0).unwrap().is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn hook_only_accepts_klide_post_results() {
        let token = format!("klide-move-{}", "ab".repeat(16));
        let mut event = serde_json::json!({"hookEventName":"PostToolUse","conversationId":"sid","toolCall":{"name":"mcp_klide_mobility_agent_request_move","args":{"machine":"box"}},"result":format!("Review. Receipt {token}")});
        assert_eq!(hook_identity(&event), Some(("sid", "box", token.as_str())));
        event["toolCall"]["name"] = "other".into();
        assert!(hook_identity(&event).is_none());
    }
}
