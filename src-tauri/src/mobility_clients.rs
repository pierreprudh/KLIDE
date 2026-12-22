//! User-scoped, opt-in CLI integration. Only a recognized Klide entry
//! belongs to this switch. Never replace a custom server with the same name.
use crate::delegate::{self, Delegate, ProcessEnv};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;
use toml_edit::{value, Array, ArrayOfTables, DocumentMut, Item, Table};

const BIN: &str = "/Applications/Klide.app/Contents/MacOS/klide";
const NAME: &str = "klide-mobility";
const VIBE_NAME: &str = "klide_mobility";
const PLUGIN: &str = include_str!("../resources/klide-mobility-opencode.js");
const CUSTOM: &str = "Custom entry found. Klide left it unchanged.";

#[derive(Serialize, Debug, PartialEq, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum State {
    On,
    Off,
    Update,
    Blocked,
}

#[derive(Serialize)]
pub struct Client {
    id: String,
    label: String,
    state: State,
    detail: String,
}

fn json_server(
    provider: &str,
    text: &str,
    enabled: Option<bool>,
) -> Result<(State, String), String> {
    let hook = provider == "antigravity-hook";
    let name = match provider {
        "hermes" | "antigravity" => VIBE_NAME,
        _ => NAME,
    };
    let text = if text.trim().is_empty() && provider != "claude-code" {
        "{}"
    } else {
        text
    };
    // Claude stores account state and high precision usage data alongside
    // MCP. Borrow the original JSON so those bytes never get re-encoded.
    type Object<'a> = std::collections::BTreeMap<String, &'a serde_json::value::RawValue>;
    let doc: Object =
        serde_json::from_str(text).map_err(|_| "Cannot parse the CLI’s JSON settings.")?;
    let block = if hook {
        Some(text.trim())
    } else {
        doc.get("mcpServers").map(|v| v.get())
    };
    let mut servers: Object = serde_json::from_str(block.unwrap_or("{}")).map_err(|_| CUSTOM)?;
    let raw = servers.get(name).map(|v| v.get());
    let existing = raw
        .map(serde_json::from_str::<Value>)
        .transpose()
        .map_err(|_| CUSTOM)?;
    let entry = match provider {
        "claude-code" => {
            json!({"command": BIN, "args":["mcp","mobility",provider], "type":"stdio", "env":{}})
        }
        "copilot" => {
            json!({"command": BIN, "args":["mcp","mobility",provider], "type":"local","tools":["agent_request_move"]})
        }
        "antigravity" => {
            json!({"command": BIN, "args":["mcp","mobility",provider], "disabled":false, "eager":true})
        }
        "antigravity-hook" => {
            json!({"PostToolUse":[{"matcher":"^mcp_klide_mobility_agent_request_move$","hooks":[{"type":"command","command":format!("{BIN} mobility-antigravity-hook"),"timeout":5}]}]})
        }
        _ => return Err(CUSTOM.into()),
    };
    let state = match existing.as_ref() {
        None => State::Off,
        Some(existing) if existing == &entry => State::On,
        Some(_) if provider != "claude-code" => return Err(CUSTOM.into()),
        Some(existing) => {
            // Migrate only the exact old Klide installation, including its
            // empty environment. Other commands or options belong to the user.
            let old = existing["command"].as_str().ok_or(CUSTOM)?;
            let previous = crate::cli::home_dir_path()
                .map(|p| p.join(".cache/klide-mobility-target/debug/klide"));
            if !(old == BIN || Some(Path::new(old)) == previous.as_deref())
                || existing
                    != &json!({"command":old,"args":["mcp","mobility"],"type":"stdio","env":{}})
            {
                return Err(CUSTOM.into());
            }
            State::Update
        }
    };
    // Both spans are borrowed from text via RawValue, even if another
    // project in the same file has a server with identical contents.
    let mut next = text.to_owned();
    let offset = |span: &str| span.as_ptr() as usize - text.as_ptr() as usize;
    match (enabled, raw, block) {
        (Some(true), Some(value), _) => {
            let start = offset(value);
            next.replace_range(start..start + value.len(), &entry.to_string());
        }
        (Some(true), None, Some(object)) => {
            let comma = if servers.is_empty() { "" } else { "," };
            next.insert_str(offset(object) + 1, &format!(r#""{name}":{entry}{comma}"#));
        }
        (Some(true), None, None) => {
            let comma = if doc.is_empty() { "" } else { "," };
            let start = text.find('{').ok_or(CUSTOM)? + 1;
            next.insert_str(
                start,
                &format!(r#""mcpServers":{{"{name}":{entry}}}{comma}"#),
            );
        }
        (Some(false), Some(_), Some(object)) => {
            servers.remove(name);
            let start = offset(object);
            let remaining = serde_json::to_string(&servers).map_err(|e| e.to_string())?;
            next.replace_range(start..start + object.len(), &remaining);
        }
        _ => {}
    }
    Ok((state, next))
}

fn server(provider: &str) -> Table {
    let mut table = Table::new();
    if provider == "vibe" {
        table["name"] = value(VIBE_NAME);
        table["transport"] = value("stdio");
    }
    table["command"] = value(BIN);
    table["args"] = value(["mcp", "mobility", provider].into_iter().collect::<Array>());
    table
}

fn owned(table: &Table, provider: &str) -> bool {
    let expected = server(provider);
    table.len() == expected.len()
        && expected.iter().all(|(k, v)| {
            let Some(actual) = table.get(k) else {
                return false;
            };
            if k == "args" {
                actual.as_array().is_some_and(|a| {
                    a.iter()
                        .map(|x| x.as_str())
                        .eq([Some("mcp"), Some("mobility"), Some(provider)])
                })
            } else {
                actual.as_str() == v.as_str()
            }
        })
}

fn toml(provider: &str, text: &str, enabled: Option<bool>) -> Result<(State, String), String> {
    let mut doc = text
        .parse::<DocumentMut>()
        .map_err(|_| "Cannot parse the CLI’s TOML settings.")?;
    let present = if provider == "codex" {
        let servers = doc
            .entry("mcp_servers")
            .or_insert_with(|| {
                let mut t = Table::new();
                t.set_implicit(true);
                Item::Table(t)
            })
            .as_table_mut()
            .ok_or(CUSTOM)?;
        let exists = match servers.get(NAME) {
            Some(item) if item.as_table().is_some_and(|t| owned(t, provider)) => true,
            Some(_) => return Err(CUSTOM.into()),
            None => false,
        };
        match enabled {
            Some(true) if !exists => {
                servers.insert(NAME, Item::Table(server(provider)));
            }
            Some(false) => {
                servers.remove(NAME);
            }
            _ => {}
        }
        exists
    } else {
        if doc.get("enable_mcp").and_then(Item::as_bool) == Some(false) && enabled != Some(false) {
            return Err("MCP is turned off in Vibe.".into());
        }
        if doc
            .get("mcp_servers")
            .and_then(Item::as_array)
            .is_some_and(Array::is_empty)
        {
            doc.remove("mcp_servers");
        }
        let servers = doc
            .entry("mcp_servers")
            .or_insert(Item::ArrayOfTables(ArrayOfTables::new()))
            .as_array_of_tables_mut()
            .ok_or(CUSTOM)?;
        let mut index = None;
        for (i, t) in servers.iter().enumerate() {
            if t.get("name").and_then(Item::as_str) == Some(VIBE_NAME) {
                if index.is_some() || !owned(t, provider) {
                    return Err(CUSTOM.into());
                }
                index = Some(i);
            }
        }
        match (enabled, index) {
            (Some(true), None) => servers.push(server(provider)),
            (Some(false), Some(i)) => {
                servers.remove(i);
            }
            _ => {}
        }
        index.is_some()
    };
    Ok((
        if present { State::On } else { State::Off },
        doc.to_string(),
    ))
}

// Hermes reformats inline JSON when it saves settings. Compare the command
// and arguments, keeping duplicate fields and custom options off limits.
fn owned_hermes_entry(line: &str) -> bool {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Entry {
        command: String,
        args: Vec<String>,
    }
    line.strip_prefix("  klide_mobility: ")
        .and_then(|v| serde_json::from_str::<Entry>(v).ok())
        .is_some_and(|entry| entry.command == BIN && entry.args == ["mcp", "mobility", "hermes"])
}

// Only handle a plain top-level YAML mapping. Never reserialize unrelated
// user settings or guess at flow mappings, aliases, or duplicate keys.
fn hermes(text: &str, enabled: Option<bool>) -> Result<(State, String), String> {
    let line = format!(
        "  {VIBE_NAME}: {}",
        json!({"command":BIN,"args":["mcp","mobility","hermes"]})
    );
    let empty = "mcp_servers: {}";
    let expanded = "mcp_servers: # Klide mobility (previously empty)";
    let marker = "# Klide mobility";
    let header = format!("mcp_servers: {marker}");
    let mut at = None;
    let mut inside = false;
    let mut empty_at = None;
    let mut owned = None;
    let mut pos = 0;
    for raw in text.split_inclusive('\n') {
        let v = raw.trim_end();
        let k = v
            .split(':')
            .next()
            .unwrap_or("")
            .trim()
            .trim_matches(['\'', '"']);
        if !v.is_empty() && !v.starts_with(char::is_whitespace) && !v.starts_with('#') {
            inside = false;
        }
        if k == "mcp_servers" {
            inside = true;
            if v == empty {
                empty_at = Some(pos);
            }
            if at.is_some() || !(v == "mcp_servers:" || v == header || v == empty || v == expanded)
            {
                return Err(CUSTOM.into());
            }
            at = Some(pos + raw.len());
        }
        if k == VIBE_NAME {
            if !owned_hermes_entry(v) || owned.is_some() || !inside || empty_at.is_some() {
                return Err(CUSTOM.into());
            }
            owned = Some(pos..pos + raw.len());
        }
        if v == "..." || v == "---" && pos > 0 {
            return Err(CUSTOM.into());
        }
        pos += raw.len();
    }
    let state = if owned.is_some() {
        State::On
    } else {
        State::Off
    };
    let mut next = text.to_string();
    match (enabled, owned) {
        (Some(true), None) => {
            if !next.is_empty() && !next.ends_with('\n') {
                next.push('\n');
            }
            if let Some(position) = at {
                let position = if position == text.len() {
                    next.len()
                } else {
                    position
                };
                if let Some(first) = next[position..]
                    .lines()
                    .find(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
                {
                    if first.starts_with(char::is_whitespace)
                        && first.len() - first.trim_start().len() != 2
                    {
                        return Err(CUSTOM.into());
                    }
                }
                next.insert_str(position, &format!("{line}\n"));
                if let Some(start) = empty_at {
                    next.replace_range(start..start + empty.len(), expanded);
                }
            } else {
                next.push_str(&format!("{header}\n{line}\n"));
            }
        }
        (Some(false), Some(range)) => {
            next.replace_range(range, "");
            if let Some(pos) = next.find(expanded) {
                if next[pos + expanded.len()..]
                    .lines()
                    .find(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
                    .is_none_or(|v| !v.starts_with(char::is_whitespace))
                {
                    next.replace_range(pos..pos + expanded.len(), empty);
                }
            }
            if next.ends_with(&format!("{header}\n")) {
                next.truncate(next.len() - header.len() - 1);
            }
        }
        _ => (),
    }
    Ok((state, next))
}

fn edit(id: &str, text: Option<&str>, enabled: Option<bool>) -> Result<(State, String), String> {
    match id {
        "claude-code" | "copilot" | "antigravity" | "antigravity-hook" => {
            json_server(id, text.unwrap_or("{}"), enabled)
        }
        "hermes" => hermes(text.unwrap_or_default(), enabled),
        "omp" => {
            let code = include_str!("../resources/klide-mobility-omp.ts");
            match text {
                None => Ok((State::Off, code.into())),
                Some(v) if v == code => Ok((State::On, code.into())),
                _ => Err(CUSTOM.into()),
            }
        }
        "codex" | "vibe" => toml(id, text.unwrap_or_default(), enabled),
        "opencode" => match text {
            None => Ok((State::Off, PLUGIN.into())),
            Some(PLUGIN) => Ok((State::On, PLUGIN.into())),
            _ => Err(CUSTOM.into()),
        },
        _ => Err("Native transfer unavailable".into()),
    }
}

fn read(path: &Path) -> Result<Option<String>, String> {
    if path.is_symlink() {
        return Err("Settings are symlinked. Manage this CLI manually.".into());
    }
    match std::fs::read_to_string(path) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn configure(id: &str, path: &Path, enabled: Option<bool>) -> Result<State, String> {
    let before = read(path)?;
    if id == "claude-code" && before.as_deref() == Some("") {
        return Err(CUSTOM.into());
    }
    let (state, next) = edit(id, before.as_deref(), enabled)?;
    let Some(enable) = enabled else {
        return Ok(state);
    };
    if (enable && state == State::On) || (!enable && state == State::Off) {
        return Ok(state);
    }
    if before != read(path)? {
        return Err("The CLI changed its settings. Try again.".into());
    }
    if matches!(id, "omp" | "opencode") && !enable {
        std::fs::remove_file(path).map_err(|e| e.to_string())?;
    } else {
        let want = if enable { State::On } else { State::Off };
        if edit(id, Some(&next), Some(enable))?.0 != want {
            return Err("Couldn’t verify settings.".into());
        }
        std::fs::create_dir_all(path.parent().ok_or("Missing config folder")?)
            .map_err(|e| e.to_string())?;
        if before.is_none() {
            crate::durable::write_atomic_new(path, next.as_bytes())?;
        } else {
            crate::durable::write_atomic_private(path, next.as_bytes())?;
        }
    }
    Ok(edit(id, read(path)?.as_deref(), Some(enable))?.0)
}

fn client(cli: &dyn Delegate, binary: &str, enabled: Option<bool>) -> Result<State, String> {
    let id = cli.id();
    let capability = cli.mobility().ok_or("Native transfer unavailable")?;
    if capability.client == delegate::mobility::Client::Opencode
        && enabled != Some(false)
        && !crate::cli::shell_one_line(binary, "--version")
            .is_some_and(|v| v.trim_start_matches('v').starts_with("2."))
    {
        return Err("Requires OpenCode 2 on both machines".into());
    }
    let path =
        delegate::mobility::settings(cli, &ProcessEnv).ok_or("Cannot find the CLI’s settings.")?;
    if capability.client == delegate::mobility::Client::Antigravity {
        return agy_pair(&path, enabled);
    }
    configure(id, &path, enabled)
}

fn agy_pair(path: &Path, enabled: Option<bool>) -> Result<State, String> {
    let hook = path.with_file_name("hooks.json");
    let a = configure("antigravity", path, None)?;
    let b = configure("antigravity-hook", &hook, None)?;
    if enabled.is_none() {
        return Ok(if a == b { a } else { State::Update });
    }
    let updated = configure("antigravity-hook", &hook, enabled)?;
    match configure("antigravity", path, enabled) {
        Ok(actual) if actual == updated => Ok(actual),
        result => {
            if b != updated {
                let _ = configure("antigravity-hook", &hook, Some(b == State::On));
            }
            Err(result
                .err()
                .unwrap_or_else(|| "Antigravity settings changed.".into()))
        }
    }
}

pub fn clients(enabled: Option<bool>) -> Result<Vec<Client>, String> {
    if !cfg!(target_os = "macos") {
        return Ok(vec![]);
    }
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| "CLI setup unavailable.")?;
    if enabled == Some(true) && !crate::cli::is_executable_file(Path::new(BIN)) {
        return Err("Install Klide in Applications first.".into());
    }
    let mut rows = vec![];
    for cli in delegate::ALL {
        let Ok(binary) = crate::cli::resolve_command(cli.binary()) else {
            continue;
        };
        let (state, detail) = match client(cli, &binary, enabled) {
            Ok(state) => (
                state,
                match state {
                    State::On => "Configured",
                    State::Off => "Off",
                    State::Update => "Needs update",
                    State::Blocked => unreachable!(),
                }
                .into(),
            ),
            Err(reason) => (State::Blocked, reason),
        };
        rows.push(Client {
            id: cli.id().into(),
            label: cli.label().into(),
            state,
            detail,
        });
    }
    Ok(rows)
}

#[tauri::command]
pub async fn mobility_clients(enabled: Option<bool>) -> Result<Vec<Client>, String> {
    crate::blocking::run(move || clients(enabled)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    fn claude(t: &str, e: Option<bool>) -> Result<(State, String), String> {
        json_server("claude-code", t, e)
    }
    #[test]
    fn every_movable_cli_has_a_reversible_installer() {
        for id in delegate::mobility::agents() {
            let (_, on) = edit(id, None, Some(true)).unwrap();
            assert_eq!(edit(id, Some(&on), None).unwrap().0, State::On, "{id}");
            if !matches!(id, "omp" | "opencode") {
                let (_, off) = edit(id, Some(&on), Some(false)).unwrap();
                assert_eq!(edit(id, Some(&off), None).unwrap().0, State::Off, "{id}");
            }
        }
        assert!(hermes("mcp_servers: &alias\n", Some(true)).is_err());
    }
    #[test]
    fn hermes_recognizes_reformatted_entries_without_touching_custom_settings() {
        let saved = r#"mcp_servers:
  klide_mobility: {"args": ["mcp", "mobility", "hermes"], "command": "/Applications/Klide.app/Contents/MacOS/klide"}
  other: {}
"#;
        for enabled in [None, Some(true)] {
            let (state, unchanged) = hermes(saved, enabled).unwrap();
            assert_eq!(state, State::On);
            assert_eq!(unchanged, saved);
        }
        assert_eq!(
            hermes(saved, Some(false)).unwrap().1,
            "mcp_servers:\n  other: {}\n"
        );
        for custom in [
            saved.replace("hermes", "codex"),
            saved.replace(BIN, "/other/klide"),
            saved.replace("{\"args\"", "{\"env\":{},\"args\""),
            saved.replace("{\"args\"", "{\"command\":\"/custom\",\"args\""),
        ] {
            assert!(hermes(&custom, Some(false)).is_err());
        }
    }

    #[test]
    fn new_clients_only_manage_their_own_configuration() {
        for (id, original) in [
            ("copilot", r#"{"mcpServers":{"other":{"command":"read"}}}"#),
            (
                "antigravity",
                r#"{"mcpServers":{"other":{"command":"read"}}}"#,
            ),
            ("antigravity-hook", r#"{"custom":{"enabled":false}}"#),
            ("hermes", "model: other\nmcp_servers:\n  custom: {}\n"),
            ("hermes", "model: other\n"),
            ("hermes", "mcp_servers: {}\nmodel: other\n"),
        ] {
            let (_, on) = edit(id, Some(original), Some(true)).unwrap();
            assert!(on.contains(BIN));
            assert_eq!(edit(id, Some(&on), None).unwrap().0, State::On);
            let (_, off) = edit(id, Some(&on), Some(false)).unwrap();
            assert_eq!(original, off);
            assert!(edit(id, Some(&on.replace(BIN, "custom")), Some(false)).is_err());
        }
    }
    #[test]
    fn setup_and_removal_touch_only_the_managed_entry() {
        for (provider, text) in [
            (
                "codex",
                "# keep\nmodel = 'custom'\n[mcp_servers.docs]\ncommand = 'reader'\n",
            ),
            (
                "vibe",
                "# keep\n[[mcp_servers]]\nname = 'docs'\ncommand = 'reader'\n",
            ),
        ] {
            let (before, on) = edit(provider, Some(text), Some(true)).unwrap();
            assert_eq!(before, State::Off);
            assert!(on.contains(BIN));
            assert!(on.contains(text.trim()));
            let (state, again) = edit(provider, Some(&on), Some(true)).unwrap();
            assert_eq!(state, State::On);
            assert_eq!(on, again);
            let (_, off) = edit(provider, Some(&on), Some(false)).unwrap();
            assert_eq!(off.trim(), text.trim());
            assert!(edit(provider, Some(&on.replace(BIN, "/custom")), Some(false)).is_err());
        }
    }

    #[test]
    fn claude_preserves_user_state_and_refuses_custom_entries() {
        let config = json!({"projects":{"old":{}},"mcpServers":{"other":{"command":"other"}}});
        let (_, on) = claude(&config.to_string(), Some(true)).unwrap();
        assert_eq!(claude(&on, None).unwrap().0, State::On);
        let (_, off) = claude(&on, Some(false)).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&off).unwrap(), config);
        assert!(claude(&on.replace(BIN, "custom"), Some(true)).is_err());
        assert!(claude("broken", Some(true)).is_err());
        assert!(toml("codex", "[broken", Some(true)).is_err());
        assert!(toml("vibe", "enable_mcp=false", Some(true)).is_err());
    }

    #[test]
    fn claude_only_edits_the_user_server_and_keeps_raw_numbers() {
        let metric = r#""lastCost": 1.1234567890123456789"#;
        let other = r#"{"limit":1.1234567890123456789}"#;
        let block = format!(r#"{{"docs":{other}}}"#);
        let text = format!(r#"{{{metric}, "project":{block}, "mcpServers":{block}}}"#);
        let (_, on) = claude(&text, Some(true)).unwrap();
        assert!(on.contains(metric));
        assert!(on.contains(&format!(r#""project":{block}"#)));
        assert_eq!(claude(&on, Some(false)).unwrap().1, text);
        for fresh in ["{}", r#"{"theme":"dark"}"#] {
            let (_, on) = claude(fresh, Some(true)).unwrap();
            assert_eq!(claude(&on, None).unwrap().0, State::On);
        }
        let old = json!({"command":BIN,"args":["mcp","mobility"],"type":"stdio","env":{}});
        let text = format!(r#"{{{metric},"project":{old},"mcpServers":{{"{NAME}":{old}}}}}"#);
        let (state, updated) = claude(&text, Some(true)).unwrap();
        assert_eq!(state, State::Update);
        assert!(updated.starts_with(&format!(r#"{{{metric},"project":{old},"mcpServers":"#)));
        assert_eq!(claude(&updated, None).unwrap().0, State::On);
    }

    #[test]
    fn disabling_vibe_can_remove_klide_after_mcp_is_switched_off() {
        let dir = std::env::temp_dir().join(crate::agent::transcripts::run_id());
        let path = dir.join("config.toml");
        configure("vibe", &path, Some(true)).unwrap();
        let config = std::fs::read_to_string(&path).unwrap();
        std::fs::write(&path, format!("enable_mcp=false\n{config}")).unwrap();
        assert_eq!(configure("vibe", &path, Some(false)).unwrap(), State::Off);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap().trim(),
            "enable_mcp=false"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn setup_only_removes_the_exact_opencode_plugin() {
        let dir = std::env::temp_dir().join(crate::agent::transcripts::run_id());
        let path = dir.join("klide-mobility.js");
        assert_eq!(configure("opencode", &path, Some(true)).unwrap(), State::On);
        assert_eq!(
            configure("opencode", &path, Some(false)).unwrap(),
            State::Off
        );
        assert!(!path.exists());
        std::fs::write(&path, "custom").unwrap();
        assert!(configure("opencode", &path, Some(false)).is_err());
        assert_eq!(std::fs::read_to_string(path).unwrap(), "custom");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
