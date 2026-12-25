//! Remote account inventory. Reuse the same adapters as local account settings;
//! include only a pseudonymous Codex source and its local model catalog.
use serde::{Deserialize, Serialize};

pub const CAPABILITY: &str = "agent-credentials-v1";
// Keep accepting the complete inventory from older four-agent helpers.
const LEGACY: &[&str] = &["claude-code", "codex", "opencode", "vibe"];

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AgentCredentials {
    pub id: String,
    pub state: String,
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
}

pub fn inventory() -> Vec<AgentCredentials> {
    crate::delegate::mobility::agents()
        .map(|id| {
            let adapter = crate::delegate::lookup(id).expect("remote account adapter");
            let Ok(path) = crate::cli::resolve_command(adapter.binary()) else {
                return AgentCredentials {
                    id: id.into(),
                    state: "missing".into(),
                    version: None,
                    account_hint: None,
                    models: None,
                };
            };
            let state = if id == "vibe" && cfg!(target_os = "linux") {
                vibe_linux_auth(&path)
            } else if id == "hermes" {
                // Its adapter only knows the CLI is installed, which let a
                // conversation move to a machine where no turn could run.
                match crate::hermes_settings::has_model_source() {
                    Ok(true) => "ready",
                    Ok(false) => "needsLogin",
                    Err(_) => "unknown",
                }
            } else {
                match adapter.check_auth(&path) {
                    Ok((true, _)) => "ready",
                    Ok((false, _)) => "needsLogin",
                    Err(_) => "unknown",
                }
            };
            let version = std::process::Command::new(&path)
                .args(adapter.version_args())
                .output()
                .ok()
                .filter(|output| output.status.success())
                .and_then(|output| String::from_utf8(output.stdout).ok())
                .and_then(|text| {
                    text.lines()
                        .next()
                        .map(|line| line.trim().chars().take(120).collect::<String>())
                })
                .filter(|text| !text.is_empty());
            let codex = id == "codex" && state == "ready";
            AgentCredentials {
                account_hint: codex.then(crate::accounts::live_codex_hint).flatten(),
                models: codex
                    .then(crate::models::codex_cached_models)
                    .flatten()
                    .filter(|list| list.len() <= 256 && list.iter().all(|m| m.len() <= 128)),
                id: id.into(),
                state: state.into(),
                version,
            }
        })
        .collect()
}

// Vibe on Linux persists keys through its Python client rather than the macOS
// keychain. Ask that installed client to resolve its key, returning only a bool.
fn vibe_linux_auth(path: &str) -> &'static str {
    let python = std::fs::canonicalize(path)
        .ok()
        .and_then(|path| path.parent().map(|parent| parent.join("python")))
        .filter(|path| path.is_file());
    let Some(python) = python else {
        return "unknown";
    };
    let output = std::process::Command::new(python)
        .args([
            "-c",
            include_str!("../../scripts/remote-host/vibe-status.py"),
        ])
        .output();
    match output {
        Ok(output) if output.status.success() => {
            match String::from_utf8_lossy(&output.stdout).trim() {
                "true" => "ready",
                "false" => "needsLogin",
                _ => "unknown",
            }
        }
        _ => "unknown",
    }
}

/// Older helpers have no inventory endpoint. Ignore incomplete or malformed
/// replies and preserve the existing shell probe for backward compatibility.
pub fn parse_inventory(json: &str) -> Option<Vec<AgentCredentials>> {
    let agents: Vec<AgentCredentials> = serde_json::from_str(json).ok()?;
    let expected = if agents.len() == LEGACY.len() {
        LEGACY.to_vec()
    } else {
        crate::delegate::mobility::agents().collect()
    };
    if agents.len() != expected.len()
        || !expected
            .iter()
            .all(|id| agents.iter().filter(|agent| agent.id == *id).count() == 1)
        || !agents.iter().all(|agent| {
            matches!(
                agent.state.as_str(),
                "ready" | "needsLogin" | "missing" | "unknown"
            )
        })
    {
        return None;
    }
    Some(agents)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_the_full_registry_and_rejects_partial_updates() {
        let mut rows: Vec<_> = crate::delegate::mobility::agents()
            .map(|id| serde_json::json!({"id":id,"state":"missing","version":null}))
            .collect();
        assert_eq!(
            parse_inventory(&serde_json::to_string(&rows).unwrap())
                .unwrap()
                .len(),
            rows.len()
        );
        rows.pop();
        assert!(parse_inventory(&serde_json::to_string(&rows).unwrap()).is_none());
    }
    #[test]
    fn inventory_preserves_unknown_instead_of_claiming_a_missing_login() {
        let json = r#"[{"id":"claude-code","state":"ready","version":"2"},{"id":"codex","state":"needsLogin","version":"1"},{"id":"opencode","state":"missing","version":null},{"id":"vibe","state":"unknown","version":"3"}]"#;
        let agents = parse_inventory(json).unwrap();
        assert_eq!(agents[3].state, "unknown");
        assert!(agents[1].account_hint.is_none() && agents[1].models.is_none());
        assert!(parse_inventory(&json.replace("unknown", "invalid")).is_none());
        assert!(parse_inventory(&json.replace("opencode", "codex")).is_none());
        assert!(parse_inventory("[]").is_none());
        assert!(parse_inventory("not json").is_none());
    }
}
