//! Connectors — the MCP servers Klide itself connects *to*.
//!
//! A connector is one named MCP server plus the decision to use it. The config
//! lives in `~/.klide/connectors.json`, the same `~/.klide` home the skills
//! loader and the custom-provider store already use, and looks a lot like the
//! `mcpServers` block every other tool writes — deliberately, because the most
//! valuable thing this module does is **not** ask the user to type it again.
//!
//! [`discover`] reads the MCP config the user already has — Claude Code's
//! `~/.claude.json` and a project's `.mcp.json`, Codex's `~/.codex/config.toml`,
//! OpenCode's `opencode.json`, Antigravity's `mcp_config.json` — and offers each entry for import. Reading only:
//! Klide never edits another tool's config file. Importing copies the launch
//! spec into Klide's own store, so a later change there is Klide's, and
//! removing a connector here never touches the file it came from.
//!
//! Klide's own `klide mcp coordination` entry is filtered out of discovery
//! everywhere. It is the server Klide *serves* to a Delegate (`mcp_server.rs`),
//! and a connector pointing back at this app would be a loop, not a capability.
//!
//! Storage is non-secret by design, like `custom_providers.rs`: a connector's
//! `env` is exactly what the source config held. A token that lives in another
//! tool's config file is already on disk in plain text — Klide copying it does
//! not make that worse, but it is why a connector's env is shown in the UI as
//! the sensitive thing it is rather than folded away.
//!
//! A value may instead be a `${VAR}` reference — in a stdio server's `env` or
//! a remote server's `headers` — resolved at connect time by [`resolve`] from
//! the process env or a `.env` (project, then `~/.klide`), exactly like a
//! self-hosted provider's token. One name is Klide's own: `${KLIDE_GITHUB_TOKEN}`
//! is the token of the GitHub account Klide already acts as (the pinned one,
//! else gh's active login), which is how the GitHub preset connects without a
//! token ever being typed or stored.

use crate::mcp_client::{HttpServer, Probe, ServerSpec, StdioServer, PROBE_TIMEOUT};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// The id Klide's own embedded server is registered under in every CLI's
/// config (`delegate::Delegate::mcp_wiring`). Never a connector.
const OWN_SERVER_ID: &str = "klide";

/// The reference that resolves to the GitHub account Klide acts as.
const GITHUB_TOKEN_REF: &str = "KLIDE_GITHUB_TOKEN";

/// GitHub's own remote MCP server.
pub const GITHUB_MCP_URL: &str = "https://api.githubcopilot.com/mcp/";

/// The toolsets the preset asks GitHub for. The full server is ~100 tools;
/// these four are what a coding Run reaches for — code, issues, PRs, CI.
pub const GITHUB_TOOLSETS: &str = "repos,issues,pull_requests,actions";

/// One MCP server Klide may use. `id` is a slug, unique in the store, and the
/// name the Harness will eventually namespace this server's tools under.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Connector {
    pub id: String,
    /// What the user sees. Defaults to the id when imported.
    pub label: String,
    pub server: ServerSpec,
    /// A disabled connector stays in the store with its config intact — the
    /// off switch for one flaky server, not a reason to retype it later.
    #[serde(default = "yes")]
    pub enabled: bool,
    /// Where this came from: `manual`, or the tool whose config it was
    /// imported from. Shown on the row, and the reason an import can tell the
    /// user "you already have this" instead of silently duplicating it.
    #[serde(default)]
    pub origin: String,
    /// Which agents may use it: every Run, only Kit (the Harness), or only
    /// the Delegate CLIs served through `klide mcp connectors`. A CLI that
    /// already reaches the same service another way (`gh` for GitHub) can be
    /// left out without taking the structured tools away from a small model.
    #[serde(default)]
    pub audience: Audience,
}

/// Who a connector serves. `All` is the default, and what an older store
/// without the field reads as.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Audience {
    #[default]
    All,
    Kit,
    Cli,
}

impl Audience {
    /// Whether a connector with this audience serves `who`. Asking for `All`
    /// means "every connector", the pool's own view when it warms up.
    pub fn serves(self, who: Audience) -> bool {
        who == Audience::All || self == Audience::All || self == who
    }
}

fn yes() -> bool {
    true
}

/// A server found in someone else's config that Klide does not have yet.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Discovered {
    pub id: String,
    pub label: String,
    pub origin: String,
    /// The file it was read from, shown so an import is never a mystery.
    pub source_path: String,
    pub server: ServerSpec,
    /// True when a connector with this id is already in Klide's store.
    pub already_added: bool,
}

/// `~/.klide/connectors.json`.
fn store_path() -> Option<PathBuf> {
    crate::cli::home_dir_path().map(|home| home.join(".klide").join("connectors.json"))
}

/// Read the store. A missing or unreadable file is "no connectors", not an
/// error — the feature is opt-in and the file appears with the first one.
pub fn list() -> Vec<Connector> {
    let Some(path) = store_path() else {
        return Vec::new();
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return Vec::new();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn write_all(connectors: &[Connector]) -> Result<(), String> {
    let path = store_path().ok_or_else(|| "Could not resolve home directory".to_string())?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Could not create {parent:?}: {e}"))?;
    }
    let json = serde_json::to_vec_pretty(connectors).map_err(|e| e.to_string())?;
    // Private mode: a connector's env is where an imported API token ends up.
    crate::durable::write_atomic_private(&path, &json)
}

/// Insert or replace one connector, keyed by id. Returns the whole store so a
/// caller re-renders from one answer.
pub fn upsert(mut connector: Connector) -> Result<Vec<Connector>, String> {
    connector.id = slug(&connector.id);
    if connector.id.is_empty() {
        return Err("A connector needs a name".to_string());
    }
    if connector.id == OWN_SERVER_ID {
        return Err(format!(
            "`{OWN_SERVER_ID}` is Klide's own server, which it serves to delegate CLIs. Pick another name."
        ));
    }
    if connector.server.is_blank() {
        return Err(match connector.server {
            ServerSpec::Stdio(_) => "A connector needs a command to run",
            ServerSpec::Http(_) => "A connector needs a URL",
        }
        .to_string());
    }
    if connector.label.trim().is_empty() {
        connector.label = connector.id.clone();
    }
    let mut all = list();
    match all.iter_mut().find(|c| c.id == connector.id) {
        Some(existing) => *existing = connector,
        None => all.push(connector),
    }
    all.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
    write_all(&all)?;
    Ok(all)
}

/// Drop one connector. Removing something Klide never had is not an error —
/// the caller's intent ("it should not be there") already holds.
pub fn remove(id: &str) -> Result<Vec<Connector>, String> {
    let mut all = list();
    all.retain(|c| c.id != id);
    write_all(&all)?;
    Ok(all)
}

/// Lowercase, `-`-separated, safe as a filename and as a tool-name prefix.
fn slug(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    out.trim_matches('-').to_string()
}

/* --------------------------------------------------------------- discovery --*/

/// Every MCP server configured in the tools Klide already drives, minus the
/// ones already imported. `workspace` scopes the project-local sources; `None`
/// reads only the user-level ones.
pub fn discover(workspace: Option<&Path>) -> Vec<Discovered> {
    let existing = list();
    let mut found: Vec<Discovered> = Vec::new();
    let mut push = |mut candidate: Discovered| {
        if candidate.id == OWN_SERVER_ID || candidate.server.is_blank()
            || matches!(&candidate.server, ServerSpec::Stdio(s)
                if matches!(candidate.id.as_str(), "klide-mobility" | "klide_mobility") && s.args.starts_with(&["mcp".into(), "mobility".into()]))
        {
            return;
        }
        // First source wins. A server configured in three CLIs is one offer,
        // labelled with wherever it was seen first, not three identical rows.
        if found.iter().any(|f| f.id == candidate.id) {
            return;
        }
        candidate.already_added = existing.iter().any(|c| c.id == candidate.id);
        found.push(candidate);
    };

    // Where each CLI keeps its config is the adapter's knowledge — including
    // a home the user moved (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, XDG).
    use crate::delegate::{Antigravity, ClaudeCode, Codex, Delegate, OpenCode, ProcessEnv};
    let env = ProcessEnv;
    if let Some(claude) = ClaudeCode.user_state_file(&env) {
        for candidate in from_claude_json(&claude, workspace) {
            push(candidate);
        }
    }
    if let Some(home) = crate::cli::home_dir_path() {
        for candidate in from_mcp_servers_file(&home.join(".mcp.json"), ClaudeCode.id()) {
            push(candidate);
        }
    }
    if let Some(codex) = Codex.config_file(&env) {
        for candidate in from_codex_toml(&codex) {
            push(candidate);
        }
    }
    // Antigravity (CLI and app) share `~/.gemini/config/mcp_config.json`;
    // `~/.gemini/antigravity/mcp_config.json` is where the app kept it before.
    if let Some(home) = crate::cli::home_dir_path() {
        let gemini = home.join(".gemini");
        for path in [gemini.join("config").join("mcp_config.json"), gemini.join("antigravity").join("mcp_config.json")] {
            for candidate in from_mcp_servers_file(&path, Antigravity.id()) {
                push(candidate);
            }
        }
    }
    if let Some(dir) = OpenCode.config_home(&env) {
        for path in [dir.join("opencode.json"), dir.join("cli.json")] {
            for candidate in from_opencode_json(&path) {
                push(candidate);
            }
        }
    }
    if let Some(workspace) = workspace {
        for candidate in from_mcp_servers_file(&workspace.join(".mcp.json"), "workspace") {
            push(candidate);
        }
        for candidate in from_opencode_json(&workspace.join("opencode.json")) {
            push(candidate);
        }
        for candidate in from_mcp_servers_file(&workspace.join(".agents").join("mcp_config.json"), "workspace") {
            push(candidate);
        }
    }
    found.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
    found
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// The `{ "mcpServers": { name: { command, args, env } } }` shape — Claude
/// Code's `.mcp.json`, and the block Klide itself writes for a delegate.
fn from_mcp_servers_file(path: &Path, origin: &str) -> Vec<Discovered> {
    let Some(json) = read_json(path) else {
        return Vec::new();
    };
    mcp_servers_block(json.get("mcpServers"), origin, path)
}

/// Claude Code's `~/.claude.json`: user-level servers at the top, plus a
/// per-project block keyed by absolute path. Both are real places a user's
/// connectors live, so both are offered — the project's only when its path is
/// the workspace open right now.
fn from_claude_json(path: &Path, workspace: Option<&Path>) -> Vec<Discovered> {
    let Some(json) = read_json(path) else {
        return Vec::new();
    };
    let mut found = mcp_servers_block(json.get("mcpServers"), "claude-code", path);
    if let Some(workspace) = workspace.and_then(|w| w.to_str()) {
        let project = json.get("projects").and_then(|p| p.get(workspace));
        found.extend(mcp_servers_block(
            project.and_then(|p| p.get("mcpServers")),
            "claude-code",
            path,
        ));
    }
    found
}

fn mcp_servers_block(block: Option<&Value>, origin: &str, path: &Path) -> Vec<Discovered> {
    let Some(map) = block.and_then(Value::as_object) else {
        return Vec::new();
    };
    map.iter()
        .filter_map(|(name, entry)| {
            // A remote connector: `"type": "http"` (or the older `"sse"`) with
            // a `url` and optional `headers`. Antigravity spells it `serverUrl`.
            let url = entry.get("url").or_else(|| entry.get("serverUrl")).and_then(Value::as_str);
            if let Some(url) = url {
                return Some(discovered(
                    name,
                    origin,
                    path,
                    ServerSpec::Http(HttpServer {
                        url: url.to_string(),
                        headers: string_map(entry.get("headers")),
                    }),
                ));
            }
            let command = entry.get("command")?;
            Some(discovered(
                name,
                origin,
                path,
                ServerSpec::Stdio(StdioServer {
                    command: command.as_str()?.to_string(),
                    args: string_list(entry.get("args")),
                    env: string_map(entry.get("env")),
                    cwd: None,
                }),
            ))
        })
        .collect()
}

/// OpenCode keeps its servers under `mcp` (v1) or `mcp.servers` (v2), with the
/// program and its arguments in one `command` array and the environment under
/// `environment`.
fn from_opencode_json(path: &Path) -> Vec<Discovered> {
    let Some(json) = read_json(path) else {
        return Vec::new();
    };
    let block = json
        .get("mcp")
        .and_then(|mcp| mcp.get("servers").or(Some(mcp)))
        .and_then(Value::as_object);
    let Some(map) = block else {
        return Vec::new();
    };
    map.iter()
        .filter_map(|(name, entry)| {
            // `"type": "remote"` carries a `url` and `headers`.
            if let Some(url) = entry.get("url").and_then(Value::as_str) {
                return Some(discovered(
                    name,
                    "opencode",
                    path,
                    ServerSpec::Http(HttpServer {
                        url: url.to_string(),
                        headers: string_map(entry.get("headers")),
                    }),
                ));
            }
            let mut command = string_list(entry.get("command"));
            if command.is_empty() {
                return None;
            }
            Some(discovered(
                name,
                "opencode",
                path,
                ServerSpec::Stdio(StdioServer {
                    command: command.remove(0),
                    args: command,
                    env: string_map(entry.get("environment").or_else(|| entry.get("env"))),
                    cwd: None,
                }),
            ))
        })
        .collect()
}

fn discovered(name: &str, origin: &str, path: &Path, server: ServerSpec) -> Discovered {
    Discovered {
        id: slug(name),
        label: name.to_string(),
        origin: origin.to_string(),
        source_path: path.to_string_lossy().to_string(),
        server,
        already_added: false,
    }
}

fn string_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|i| i.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn string_map(value: Option<&Value>) -> BTreeMap<String, String> {
    value
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string())))
                .collect()
        })
        .unwrap_or_default()
}

/* ------------------------------------------------------------- codex toml --*/

/// Codex writes `[mcp_servers.<name>]` blocks in `~/.codex/config.toml`.
///
/// Read by hand rather than with a TOML crate: a handful of key shapes in one
/// table kind, from a file Klide only ever reads. Anything it does not
/// understand is skipped, which is the right failure — a connector Klide cannot
/// offer is a missing row, never a broken import.
///
/// Two shapes both appear in the wild and both matter, because a connector
/// imported without its environment starts and then fails at the first call:
/// `env = { KEY = "v" }` inline, and a `[mcp_servers.<name>.env]` sub-table.
///
/// A remote server is `url = "…"`, with `bearer_token_env_var = "NAME"` (kept
/// as an `Authorization: Bearer ${NAME}` reference, never read here) and
/// `http_headers = { … }`.
fn from_codex_toml(path: &Path) -> Vec<Discovered> {
    /// Which table the reader is inside. Any other sub-table of a server
    /// (`.tool_timeouts`, a future one) is ignored without ending the server.
    enum In {
        Server,
        Env,
        Other,
    }
    let Ok(text) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    let mut current: Option<(String, StdioServer, HttpServer)> = None;
    let mut section = In::Other;
    let flush = |current: &mut Option<(String, StdioServer, HttpServer)>, found: &mut Vec<Discovered>| {
        if let Some((name, stdio, http)) = current.take() {
            if !http.url.is_empty() {
                found.push(discovered(&name, "codex", path, ServerSpec::Http(http)));
            } else if !stdio.command.is_empty() {
                found.push(discovered(&name, "codex", path, ServerSpec::Stdio(stdio)));
            }
        }
    };
    for line in text.lines() {
        let line = line.trim();
        if let Some(header) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            let Some(rest) = header.strip_prefix("mcp_servers.") else {
                flush(&mut current, &mut found);
                section = In::Other;
                continue;
            };
            match rest.split_once('.') {
                // A sub-table of the server being read.
                Some((name, "env")) if current.as_ref().is_some_and(|(c, _, _)| c == &unquote(name)) => {
                    section = In::Env;
                }
                Some(_) => section = In::Other,
                None => {
                    flush(&mut current, &mut found);
                    current = Some((unquote(rest).to_string(), StdioServer::default(), HttpServer::default()));
                    section = In::Server;
                }
            }
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let Some((_, server, http)) = current.as_mut() else {
            continue;
        };
        let (key, value) = (key.trim(), value.trim());
        match section {
            In::Env => {
                server.env.insert(unquote(key).to_string(), unquote(value).to_string());
            }
            In::Server => match key {
                "command" => server.command = unquote(value).to_string(),
                "args" => server.args = toml_string_array(value),
                "env" => server.env = toml_inline_table(value),
                "url" => http.url = unquote(value).to_string(),
                "http_headers" => http.headers.extend(toml_inline_table(value)),
                "bearer_token_env_var" => {
                    http.headers
                        .insert("Authorization".to_string(), format!("Bearer ${{{}}}", unquote(value)));
                }
                // A relative cwd is relative to the CLI that wrote it, which is
                // not Klide — only an absolute one can be carried over.
                "cwd" => {
                    let cwd = unquote(value);
                    if Path::new(cwd).is_absolute() {
                        server.cwd = Some(cwd.to_string());
                    }
                }
                _ => {}
            },
            In::Other => {}
        }
    }
    flush(&mut current, &mut found);
    found
}

fn unquote(raw: &str) -> &str {
    raw.trim().trim_matches('"').trim_matches('\'')
}

fn toml_string_array(raw: &str) -> Vec<String> {
    raw.trim_start_matches('[')
        .trim_end_matches(']')
        .split(',')
        .map(unquote)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

fn toml_inline_table(raw: &str) -> BTreeMap<String, String> {
    raw.trim_start_matches('{')
        .trim_end_matches('}')
        .split(',')
        .filter_map(|pair| {
            let (k, v) = pair.split_once('=')?;
            let (k, v) = (unquote(k), unquote(v));
            (!k.is_empty()).then(|| (k.to_string(), v.to_string()))
        })
        .collect()
}

/* -------------------------------------------------------------- resolution --*/

/// The spec with every `${VAR}` reference replaced by its value, ready to
/// connect. `workspace` scopes the project `.env`. An unresolved reference is
/// an error naming the variable — a request sent with a literal `${TOKEN}` in
/// its `Authorization` header fails later and says less.
pub fn resolve(spec: &ServerSpec, workspace: Option<&Path>) -> Result<ServerSpec, String> {
    // `${KLIDE_OAUTH}` is the signed-in token of the server it is sent to, so
    // a remote spec's headers expand knowing their URL.
    let url = match spec {
        ServerSpec::Http(http) => Some(http.url.as_str()),
        ServerSpec::Stdio(_) => None,
    };
    let expand_map = |map: &BTreeMap<String, String>| -> Result<BTreeMap<String, String>, String> {
        map.iter()
            .map(|(key, value)| Ok((key.clone(), expand(value, workspace, url)?)))
            .collect()
    };
    Ok(match spec {
        ServerSpec::Stdio(stdio) => ServerSpec::Stdio(StdioServer {
            env: expand_map(&stdio.env)?,
            ..stdio.clone()
        }),
        ServerSpec::Http(http) => ServerSpec::Http(HttpServer {
            url: http.url.clone(),
            headers: expand_map(&http.headers)?,
        }),
    })
}

/// Replace each `${NAME}` in `raw`. Text around a reference is kept, so
/// `Bearer ${TOKEN}` works; a value with no reference passes through untouched.
fn expand(raw: &str, workspace: Option<&Path>, server_url: Option<&str>) -> Result<String, String> {
    let mut out = String::new();
    let mut rest = raw;
    while let Some(start) = rest.find("${") {
        let Some(len) = rest[start..].find('}') else { break };
        let name = rest[start + 2..start + len].trim();
        out.push_str(&rest[..start]);
        let value = if name == crate::connector_oauth::OAUTH_REF {
            let url = server_url.ok_or("${KLIDE_OAUTH} only works in a remote connector's headers")?;
            crate::connector_oauth::access_token(url)?
        } else if name == GITHUB_TOKEN_REF {
            crate::git::github::klide_token().ok_or_else(|| {
                "No GitHub account is signed in. Run `gh auth login`, or pick an account in Settings → Accounts."
                    .to_string()
            })?
        } else {
            crate::providers::resolve_reference(&format!("${{{name}}}"), workspace)
                .ok_or_else(|| format!("${{{name}}} is not set in the environment or a .env file"))?
        };
        out.push_str(&value);
        rest = &rest[start + len + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

/// The GitHub connector: GitHub's own remote server, authenticated as the
/// account Klide already uses, limited to the toolsets a coding Run needs.
pub fn github_preset() -> Connector {
    Connector {
        id: "github".to_string(),
        label: "GitHub".to_string(),
        server: ServerSpec::Http(HttpServer {
            url: GITHUB_MCP_URL.to_string(),
            headers: BTreeMap::from([
                ("Authorization".to_string(), format!("Bearer ${{{GITHUB_TOKEN_REF}}}")),
                ("X-MCP-Toolsets".to_string(), GITHUB_TOOLSETS.to_string()),
            ]),
        }),
        enabled: true,
        audience: Audience::All,
        origin: "preset".to_string(),
    }
}

/* ---------------------------------------------------------------- commands --*/

#[tauri::command]
pub(crate) async fn connectors_list() -> Result<Vec<Connector>, String> {
    crate::blocking::run(|| Ok(list())).await
}

#[tauri::command]
pub(crate) async fn connectors_upsert(connector: Connector) -> Result<Vec<Connector>, String> {
    let all = crate::blocking::run(move || upsert(connector)).await?;
    crate::connector_pool::warm();
    Ok(all)
}

#[tauri::command]
pub(crate) async fn connectors_remove(id: String) -> Result<Vec<Connector>, String> {
    crate::blocking::run(move || remove(&id)).await
}

/// Add (or restore) the GitHub connector in one step. Probes it first, so a
/// missing sign-in is an error on the button, not a silent row that fails at
/// the first Run.
#[tauri::command]
pub(crate) async fn connectors_add_github() -> Result<Vec<Connector>, String> {
    let all = crate::blocking::run(|| {
        let preset = github_preset();
        crate::mcp_client::probe(&resolve(&preset.server, None)?, PROBE_TIMEOUT)?;
        upsert(preset)
    })
    .await?;
    crate::connector_pool::warm();
    Ok(all)
}

/// Sign in to a remote connector in the browser, then save it.
///
/// The connector may be new (a catalog card) or already stored (a row whose
/// sign-in expired). Its headers gain `Authorization: Bearer ${KLIDE_OAUTH}`
/// when they carry no `Authorization` of their own, and it is probed before it
/// is saved, so a sign-in that "worked" but reaches nothing is this call's
/// error rather than a row that fails later.
#[tauri::command]
pub(crate) async fn connectors_sign_in(mut connector: Connector) -> Result<Vec<Connector>, String> {
    let all = crate::blocking::run(move || {
        let ServerSpec::Http(http) = &mut connector.server else {
            return Err("Only a remote connector signs in; a program takes its key in its environment".to_string());
        };
        if !http.headers.keys().any(|k| k.eq_ignore_ascii_case("authorization")) {
            http.headers.insert("Authorization".to_string(), format!("Bearer ${{{}}}", crate::connector_oauth::OAUTH_REF));
        }
        let url = http.url.clone();
        crate::connector_oauth::sign_in(&url, |authorize| {
            tauri_plugin_opener::open_url(authorize, None::<&str>).map_err(|e| format!("Could not open the browser: {e}"))
        })?;
        crate::mcp_client::probe(&resolve(&connector.server, None)?, PROBE_TIMEOUT)?;
        connector.enabled = true;
        upsert(connector)
    })
    .await?;
    crate::connector_pool::warm();
    Ok(all)
}

/// Stop waiting for a browser sign-in.
#[tauri::command]
pub(crate) async fn connectors_sign_in_cancel() -> Result<(), String> {
    crate::connector_oauth::cancel();
    Ok(())
}

/// Forget a remote connector's sign-in. The connector stays, switched off.
#[tauri::command]
pub(crate) async fn connectors_sign_out(id: String) -> Result<Vec<Connector>, String> {
    crate::blocking::run(move || {
        let Some(mut connector) = list().into_iter().find(|c| c.id == id) else {
            return Ok(list());
        };
        if let ServerSpec::Http(http) = &connector.server {
            crate::connector_oauth::sign_out(&http.url);
        }
        connector.enabled = false;
        upsert(connector)
    })
    .await
}

/// Whether each enabled connector is connected right now, for the page.
#[tauri::command]
pub(crate) async fn connectors_status() -> Result<Vec<crate::connector_pool::Status>, String> {
    crate::blocking::run(|| Ok(crate::connector_pool::status())).await
}

#[tauri::command]
pub(crate) async fn connectors_discover(workspace: Option<String>) -> Result<Vec<Discovered>, String> {
    crate::blocking::run(move || Ok(discover(workspace.as_deref().map(Path::new)))).await
}

/// Start one connector, ask what it can do, stop it. The page calls this for a
/// row the user asks about — never on a loop, because each call is a process
/// spawn and, the first time, an `npx` download.
#[tauri::command]
pub(crate) async fn connectors_probe(server: ServerSpec, workspace: Option<String>) -> Result<Probe, String> {
    crate::blocking::run(move || {
        let resolved = resolve(&server, workspace.as_deref().map(Path::new))?;
        crate::mcp_client::probe(&resolved, PROBE_TIMEOUT)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stdio(spec: &ServerSpec) -> &StdioServer {
        match spec {
            ServerSpec::Stdio(s) => s,
            other => panic!("expected stdio, got {other:?}"),
        }
    }

    fn http(spec: &ServerSpec) -> &HttpServer {
        match spec {
            ServerSpec::Http(h) => h,
            other => panic!("expected http, got {other:?}"),
        }
    }

    fn write(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, body).unwrap();
        path
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "klide-connectors-{tag}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn reads_the_mcp_servers_shape_every_tool_writes() {
        let dir = temp_dir("mcp-json");
        let path = write(
            &dir,
            ".mcp.json",
            r#"{"mcpServers":{"Linear":{"command":"npx","args":["-y","linear-mcp"],"env":{"LINEAR_KEY":"abc"}}}}"#,
        );
        let found = from_mcp_servers_file(&path, "workspace");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].id, "linear");
        assert_eq!(found[0].label, "Linear");
        assert_eq!(stdio(&found[0].server).command, "npx");
        assert_eq!(stdio(&found[0].server).args, ["-y", "linear-mcp"]);
        assert_eq!(stdio(&found[0].server).env["LINEAR_KEY"], "abc");
    }

    #[test]
    fn a_remote_connector_is_imported_with_its_headers() {
        let dir = temp_dir("remote");
        let path = write(
            &dir,
            ".mcp.json",
            r#"{"mcpServers":{"notion":{"type":"http","url":"https://mcp.notion.com/mcp","headers":{"Authorization":"Bearer ${NOTION}"}}}}"#,
        );
        let found = from_mcp_servers_file(&path, "workspace");
        assert_eq!(found.len(), 1);
        assert_eq!(http(&found[0].server).url, "https://mcp.notion.com/mcp");
        assert_eq!(http(&found[0].server).headers["Authorization"], "Bearer ${NOTION}");
    }

    #[test]
    fn a_codex_remote_server_keeps_its_bearer_as_a_reference() {
        let dir = temp_dir("codex-remote");
        let path = write(
            &dir,
            "config.toml",
            r#"
[mcp_servers.github]
url = "https://api.githubcopilot.com/mcp/"
bearer_token_env_var = "GITHUB_PAT"
http_headers = { X-MCP-Toolsets = "repos" }
"#,
        );
        let found = from_codex_toml(&path);
        assert_eq!(found.len(), 1, "{found:?}");
        let server = http(&found[0].server);
        assert_eq!(server.url, "https://api.githubcopilot.com/mcp/");
        assert_eq!(server.headers["Authorization"], "Bearer ${GITHUB_PAT}");
        assert_eq!(server.headers["X-MCP-Toolsets"], "repos");
    }

    #[test]
    fn references_expand_in_place_and_a_missing_one_names_itself() {
        std::env::set_var("KLIDE_TEST_CONNECTOR_TOKEN", "s3cret");
        assert_eq!(expand("Bearer ${KLIDE_TEST_CONNECTOR_TOKEN}", None, None).unwrap(), "Bearer s3cret");
        assert_eq!(expand("plain value", None, None).unwrap(), "plain value");
        assert_eq!(expand("a ${ KLIDE_TEST_CONNECTOR_TOKEN } b", None, None).unwrap(), "a s3cret b");
        let error = expand("Bearer ${KLIDE_TEST_CONNECTOR_UNSET}", None, None).unwrap_err();
        assert!(error.contains("KLIDE_TEST_CONNECTOR_UNSET"), "{error}");
    }

    /// Live: the preset against GitHub itself, as the account Klide uses.
    /// `cargo test --lib -- --ignored github_preset_connects_live`
    #[test]
    #[ignore]
    fn github_preset_connects_live() {
        let spec = resolve(&github_preset().server, None).expect("a gh login");
        let mut session = crate::mcp_client::Session::connect(&spec, PROBE_TIMEOUT).expect("connect");
        assert!(session.info.tools.iter().any(|t| t.name == "list_pull_requests"));
        let result = session
            .call_tool(
                "search_repositories",
                serde_json::json!({ "query": "repo:pierreprudh/KLIDE" }),
                PROBE_TIMEOUT,
            )
            .expect("call");
        assert!(!result.is_error, "{}", result.text);
        eprintln!("{} tools; reply {} bytes", session.info.tools.len(), result.text.len());
    }

    #[test]
    fn the_github_preset_stores_a_reference_never_a_token() {
        let preset = github_preset();
        let server = http(&preset.server);
        assert_eq!(server.url, GITHUB_MCP_URL);
        assert_eq!(server.headers["Authorization"], "Bearer ${KLIDE_GITHUB_TOKEN}");
        assert_eq!(server.headers["X-MCP-Toolsets"], GITHUB_TOOLSETS);
    }

    #[test]
    fn reads_codex_toml_blocks() {
        let dir = temp_dir("codex");
        let path = write(
            &dir,
            "config.toml",
            r#"
model = "gpt-5"

[mcp_servers.playwright]
command = "npx"
args = ["-y", "@playwright/mcp@latest"]
env = { PW_HEADLESS = "1" }

[other_table]
command = "not-a-connector"
"#,
        );
        let found = from_codex_toml(&path);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].id, "playwright");
        assert_eq!(stdio(&found[0].server).args, ["-y", "@playwright/mcp@latest"]);
        assert_eq!(stdio(&found[0].server).env["PW_HEADLESS"], "1");
    }

    /// The shape Codex actually writes for a server with an environment — the
    /// env is a *sub-table*, and reading it as a new server would both lose the
    /// env and invent a connector called `node_repl.env`.
    #[test]
    fn a_codex_env_sub_table_belongs_to_the_server_above_it() {
        let dir = temp_dir("codex-env");
        let path = write(
            &dir,
            "config.toml",
            r#"
[mcp_servers.node_repl]
command = "/opt/node_repl"
args = []
startup_timeout_sec = 120

[mcp_servers.node_repl.env]
NODE_REPL_NODE_PATH = "/opt/node"
NODE_REPL_HOME = "/Users/x/repl"

[mcp_servers.computer-use]
command = "/opt/sky"
args = ["mcp"]
cwd = "."

[features]
web_search = true
"#,
        );
        let found = from_codex_toml(&path);
        let ids: Vec<&str> = found.iter().map(|f| f.id.as_str()).collect();
        assert_eq!(ids, ["node-repl", "computer-use"], "{ids:?}");
        assert_eq!(stdio(&found[0].server).env["NODE_REPL_NODE_PATH"], "/opt/node");
        assert_eq!(stdio(&found[0].server).env["NODE_REPL_HOME"], "/Users/x/repl");
        // A relative cwd means "wherever Codex ran", which Klide cannot honour.
        assert_eq!(stdio(&found[1].server).cwd, None);
    }

    #[test]
    fn reads_antigravitys_mcp_config() {
        let dir = temp_dir("antigravity");
        let path = write(
            &dir,
            "mcp_config.json",
            r#"{"mcpServers":{
                "remote":{"serverUrl":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer ${TOKEN}"}},
                "local":{"command":"npx","args":["-y","some-mcp"],"env":{"A":"b"}}}}"#,
        );
        let found = from_mcp_servers_file(&path, "antigravity");
        assert_eq!(found.len(), 2);
        let remote = found.iter().find(|f| f.id == "remote").unwrap();
        assert_eq!(http(&remote.server).url, "https://mcp.example.com/mcp");
        assert_eq!(http(&remote.server).headers["Authorization"], "Bearer ${TOKEN}");
        let local = found.iter().find(|f| f.id == "local").unwrap();
        assert_eq!(stdio(&local.server).args, ["-y", "some-mcp"]);
        assert_eq!(local.origin, "antigravity");
    }

    #[test]
    fn reads_opencodes_command_array() {
        let dir = temp_dir("opencode");
        let path = write(
            &dir,
            "opencode.json",
            r#"{"mcp":{"fs":{"type":"local","command":["uvx","mcp-server-fs","/tmp"],"environment":{"A":"b"}}}}"#,
        );
        let found = from_opencode_json(&path);
        assert_eq!(found.len(), 1);
        assert_eq!(stdio(&found[0].server).command, "uvx");
        assert_eq!(stdio(&found[0].server).args, ["mcp-server-fs", "/tmp"]);
        assert_eq!(stdio(&found[0].server).env["A"], "b");
    }

    #[test]
    fn claude_project_servers_come_from_the_open_workspace_only() {
        let dir = temp_dir("claude");
        let path = write(
            &dir,
            "claude-state.json",
            r#"{"mcpServers":{"global":{"command":"a"}},
                "projects":{"/work/here":{"mcpServers":{"here":{"command":"b"}}},
                            "/work/elsewhere":{"mcpServers":{"elsewhere":{"command":"c"}}}}}"#,
        );
        let ids: Vec<String> = from_claude_json(&path, Some(Path::new("/work/here")))
            .into_iter()
            .map(|d| d.id)
            .collect();
        assert!(ids.contains(&"global".to_string()), "{ids:?}");
        assert!(ids.contains(&"here".to_string()), "{ids:?}");
        assert!(!ids.contains(&"elsewhere".to_string()), "{ids:?}");
    }

    #[test]
    fn klides_own_server_is_never_a_connector() {
        let dir = temp_dir("own");
        let path = write(
            &dir,
            ".mcp.json",
            r#"{"mcpServers":{"klide":{"command":"/Applications/Klide.app/Contents/MacOS/klide","args":["mcp","coordination"]}}}"#,
        );
        // The reader sees it; `discover`'s filter is what drops it, so assert
        // the filter rather than the reader.
        assert_eq!(from_mcp_servers_file(&path, "claude-code").len(), 1);
        assert!(upsert(Connector {
            id: "klide".to_string(),
            label: "Klide".to_string(),
            server: ServerSpec::default(),
            enabled: true,
            origin: "manual".to_string(),
            audience: Audience::All,
        })
        .is_err());
    }

    #[test]
    fn an_older_store_serves_everyone_and_an_audience_narrows_it() {
        let old: Connector = serde_json::from_str(r#"{"id":"gh","label":"GitHub","server":{"url":"https://x"},"enabled":true}"#).unwrap();
        assert_eq!(old.audience, Audience::All);
        assert!(old.audience.serves(Audience::Kit) && old.audience.serves(Audience::Cli));
        assert!(Audience::Kit.serves(Audience::Kit) && !Audience::Kit.serves(Audience::Cli));
        assert!(Audience::Cli.serves(Audience::Cli) && !Audience::Cli.serves(Audience::Kit));
        // The pool warming every connector asks for All and sees each one.
        assert!(Audience::Kit.serves(Audience::All) && Audience::Cli.serves(Audience::All));
        let kit: Connector = serde_json::from_str(r#"{"id":"gh","label":"GitHub","server":{"url":"https://x"},"audience":"kit"}"#).unwrap();
        assert_eq!(kit.audience, Audience::Kit);
    }

    #[test]
    fn ids_are_slugs_so_a_tool_prefix_is_always_safe() {
        assert_eq!(slug("  Linear MCP! "), "linear-mcp");
        assert_eq!(slug("@playwright/mcp"), "playwright-mcp");
        assert_eq!(slug("---"), "");
    }
}
