use super::runs::{
    cap_messages, clean_title, project_name, tool_file_path, transcript_status, RunToolCall,
    TranscriptState,
};
use super::cli_commands::{CliCommands, SlashProbe};
use super::chat_stream::{result_text, StreamItem};
use super::{
    shell_quote, AgentRun, ChatSpec, Delegate, Env, McpServerSpec, McpWiring, RunCandidate,
    RunMessage, RunParser,
};

#[path = "opencode_native.rs"]
mod native;

/// The only URL a CLI-printed "listening on …" line may name: plain
/// `http://127.0.0.1:<port>` (or `[::1]`), with an explicit port and no
/// userinfo. Any path or query is dropped: the origin is rebuilt from the parsed parts, so lookalikes
/// like `http://127.0.0.1:@evil.com/` (userinfo — the real host is
/// evil.com) or `http://127.0.0.1.evil.com/` are refused. The CLI's own
/// stdout is attacker-influenceable (a plugin or tampered binary can
/// print anything), and the URL is where the per-probe basic-auth
/// password and the conversation prompt are sent.
fn loopback_server_origin(raw: &str) -> Option<String> {
    let url = reqwest::Url::parse(raw).ok()?;
    if url.scheme() != "http" || url.port().is_none() {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    // The parsed host is normalized (IPv4 spellings like `0x7f.1` read as
    // 127.0.0.1) and an IPv6 host keeps its brackets: "[::1]".
    let port = url.port()?;
    match url.host_str()? {
        "127.0.0.1" => Some(format!("http://127.0.0.1:{port}")),
        "[::1]" => Some(format!("http://[::1]:{port}")),
        _ => None,
    }
}

fn model_variant(model: &str, effort: Option<&str>) -> String {
    let decoded = crate::harness_source::cli_model("opencode", model).unwrap_or_else(|_| model.into());
    if model.starts_with(crate::harness_source::PREFIX) { return decoded; }
    let model = decoded.as_str();
    let Some(effort) = effort.map(str::trim).filter(|v| !v.is_empty()) else { return model.to_string(); };
    if !model.contains('/') { return model.to_string(); }
    format!("{}#{effort}", model.split('#').next().unwrap_or(model))
}

/// OpenCode — the SST CLI. The quirkiest of the three:
///
/// - Its TUI treats the first positional arg as a project path
///   (`opencode [project]`), not a prompt — so `opencode '<task>'` tries to
///   cd into `<cwd>/<task>` and dies. The `run` subcommand is the
///   non-interactive mode that *does* take a message.
/// - `run` is only injected when we're actually feeding it a message —
///   without one the CLI errors with "You must provide a message or a
///   command". In resume mode or with no task we use the bare TUI so the
///   user can interact.
/// - Resume is `-s <session-id>`: the positional `[project]` arg is ignored
///   when -s is set, so the TUI comes up in the run's cwd with that
///   session's history loaded.
/// - `--standalone` gives each launch a private host, so its MCP bridge and
///   status callbacks never land on a shared one.
/// - It announces its own session id on startup, which Mission Control needs
///   to link the run back to its parent.
/// - History lives in SQLite (opencode.db), not JSONL — `session_v2` (one
///   row per run, its cost and outcome) and `session_message` (the turns).
///   The CLI's `opencode session list` only emits a text table, so we read
///   the DB directly, SQLITE_OPEN_READ_ONLY — never write to it.
pub struct OpenCode;

impl Delegate for OpenCode {
    /// `opencode run --file <path>`, once per photo.
    fn image_flag(&self) -> Option<&'static str> {
        Some("--file")
    }
    fn id(&self) -> &'static str {
        "opencode"
    }

    fn binary(&self) -> &'static str {
        "opencode"
    }

    fn label(&self) -> &'static str {
        "OpenCode"
    }

    /// `$XDG_CONFIG_HOME/opencode`, or `~/.config/opencode`.
    fn config_home(&self, env: &dyn Env) -> Option<std::path::PathBuf> {
        super::home::xdg(env, "XDG_CONFIG_HOME", ".config", "opencode")
    }

    /// `$XDG_DATA_HOME/opencode`, or `~/.local/share/opencode` — and, when
    /// that does not exist yet, the `~/Library/Application Support/opencode`
    /// an older macOS install left behind. One answer for the session DB
    /// and the login files alike: the run board and the account switcher
    /// used to resolve this separately and could look at different installs.
    fn data_home(&self, env: &dyn Env) -> Option<std::path::PathBuf> {
        let xdg = super::home::xdg(env, "XDG_DATA_HOME", ".local/share", "opencode")?;
        if env.var("XDG_DATA_HOME").is_some() || xdg.exists() {
            return Some(xdg);
        }
        let Some(home) = super::home_dir(env) else { return Some(xdg) };
        let apple = home.join("Library/Application Support/opencode");
        Some(if apple.exists() { apple } else { xdg })
    }

    /// `opencode.json` — the user's MCP servers, read by connector discovery.
    fn config_file(&self, env: &dyn Env) -> Option<std::path::PathBuf> {
        self.config_home(env).map(|d| d.join("opencode.json"))
    }

    /// `auth.json` (provider credentials) then `account.json` (the active
    /// opencode-go account and its label).
    fn auth_files(&self, env: &dyn Env) -> Vec<std::path::PathBuf> {
        self.data_home(env)
            .map(|d| vec![d.join("auth.json"), d.join("account.json")])
            .unwrap_or_default()
    }

    /// Provider keys: the data-home `auth.json` the CLI writes, and the
    /// config-home one an older install or a hand edit left.
    fn secret_files(&self, env: &dyn Env) -> Vec<std::path::PathBuf> {
        [self.data_home(env), self.config_home(env)]
            .into_iter()
            .flatten()
            .map(|d| d.join("auth.json"))
            .collect()
    }

    fn supports_accounts(&self) -> bool {
        true
    }

    fn account_snapshots_available(&self) -> bool {
        // Credentials live in the CLI's SQLite database; a file snapshot
        // would only shuffle a stale auth.json.
        false
    }

    /// Keys are session ids looked up in the DB, not files.
    fn run_key_is_path(&self) -> bool {
        false
    }

    /// OpenCode loads JS plugins — Klide drops a status plugin into
    /// `~/.config/opencode/plugin/` (see status.rs).
    fn ensure_status_hooks(&self, env: &dyn Env) -> Result<bool, String> {
        let plugins = self
            .config_home(env)
            .ok_or_else(|| "Could not resolve home directory".to_string())?
            .join("plugin");
        super::status::install_opencode_hooks(&plugins)
    }

    fn spawn_prefix(&self, has_task: bool, resuming: bool) -> String {
        launch_prefix(has_task, resuming)
    }

    fn model_arg(&self, model: &str) -> String {
        format!(" -m {}", shell_quote(&crate::harness_source::cli_model(self.id(), model).unwrap_or_else(|_| model.into())))
    }

    fn spawn_command(&self, task: Option<&str>, model: Option<&str>, resume: Option<&str>, effort: Option<&str>) -> String {
        pty_command(task, model, resume, effort)
    }

    fn spawn_env(&self, model: Option<&str>, effort: Option<&str>) -> Result<Vec<(String, String)>, String> {
        let Some(model) = model.map(str::trim).filter(|v| !v.is_empty() && !v.eq_ignore_ascii_case(super::CLI_DEFAULT_MODEL)) else { return Ok(vec![]); };
        // Routed sources supply this configuration at the process host, where
        // their provider endpoint and credentials are resolved.
        if crate::harness_source::selection(model)?.is_some() { return Ok(vec![]); }
        crate::model_source_bridge::opencode_model_env(&model_variant(model, effort))
    }

    /// OpenCode has no per-invocation MCP flag; `OPENCODE_CONFIG` names an
    /// extra config file merged over the user's, so the server rides in a
    /// per-session file and the env var, not in `~/.config/opencode`.
    fn mcp_wiring(&self, spec: &McpServerSpec) -> Option<McpWiring> {
        let path = format!("{}/{}.opencode.json", spec.config_dir, spec.file_stem);
        let content = mcp_config(spec);
        Some(McpWiring {
            args: vec![],
            env: vec![("OPENCODE_CONFIG".to_string(), path.clone())],
            files: vec![(path, content.to_string())],
        })
    }

    fn resume_arg(&self, session_id: &str) -> String {
        format!(" -s {}", shell_quote(session_id))
    }

    fn mission_command(&self, task: Option<&str>, model: Option<&str>) -> Result<String, String> {
        if let Some(model) = model { crate::harness_source::cli_model(self.id(), model)?; }
        let task = self.mission_task(task)?;
        let model_arg = self.mission_model_arg(model);
        Ok(format!("opencode run --standalone{model_arg} {}", shell_quote(task)))
    }

    /// `opencode run` with no message argument reads the prompt from stdin and
    /// exits — so OpenCode does have a headless mode after all. This used to
    /// return an error ("interactive PTY delegate only"), which was invisible
    /// while Focus filtered delegates out of its picker and became a failed turn
    /// the moment it stopped.
    ///
    /// Note `-p` is NOT the print flag here — for OpenCode it is `--password`.
    /// `--auto` is the permission posture the other adapters already take
    /// (Claude Code's `acceptEdits`, Codex's `workspace-write`): a headless turn
    /// has no terminal to approve anything in.
    fn chat_args(&self, _cwd: &str, model: &str) -> Result<Vec<String>, String> {
        let model = crate::harness_source::cli_model(self.id(), model)?;
        let mut args: Vec<String> = vec!["run".into()];
        if !model.is_empty() {
            args.extend(["--model".into(), model.into()]);
        }
        args.push("--auto".into());
        Ok(args)
    }

    /// `--format json` puts structured events on stdout — which is also what
    /// stops a turn reading as a wall of `stderr:` chrome, since the human
    /// format writes its banner, its `→ Read README.md` progress and the full
    /// output of every command it runs to stderr.
    /// `spec.allowed_commands` is not used: `chat_args` already passes
    /// `--auto`, so OpenCode approves its own tool calls and has nothing to
    /// carry an allowlist into.
    fn chat_stream_args(&self, cwd: &str, spec: &ChatSpec) -> Option<Vec<String>> {
        let mut args = self.chat_args(cwd, &model_variant(spec.model, spec.effort)).ok()?;
        args.extend(["--format".to_string(), "json".to_string()]);
        // `-s <id>` continues an existing session (`--continue` would take the
        // last one, which is the wrong session as soon as two conversations run
        // side by side). Named explicitly, so a second Focus thread never
        // resumes the first one's work.
        if let Some(session) = spec.resume.map(str::trim).filter(|s| !s.is_empty()) {
            args.extend(["-s".to_string(), session.to_string()]);
        }
        Some(args)
    }

    fn chat_source_env(&self, cwd: &str, model: &str) -> Result<Vec<(String, String)>, String> {
        crate::model_source_bridge::runtime_env(self.id(), model, cwd)
    }

    /// `opencode run -s <id>` continues the named session.
    fn resumes_sessions(&self) -> bool {
        true
    }

    /// `opencode run --format json` prints a text part only once it is
    /// finished, so an answer arrives in one piece at the end. Its server
    /// streams every fragment (`message.part.delta`) — see `chat_server.rs`.
    fn chat_server(&self, spec: &ChatSpec) -> Option<Box<dyn super::chat_server::ChatServer>> {
        Some(Box::new(OpenCodeServer::new(spec.resume)))
    }

    /// OpenCode lists its commands — built-ins (`init`, `review`), the user's
    /// and the project's, and skills — only over its local server
    /// (`GET /api/command`). The probe starts `opencode serve` in the workspace
    /// long enough to ask, behind a password minted for this probe alone (its
    /// API can run the agent), then it is killed. No session is created.
    fn slash_command_probe(&self, cwd: &str) -> Option<Result<SlashProbe, String>> {
        let password = match probe_password() {
            Ok(password) => password,
            Err(e) => return Some(Err(e)),
        };
        Some(crate::cli::resolve_command(self.binary()).map(|cli| {
            let mut command = tokio::process::Command::new(cli);
            command
                .current_dir(cwd)
                .env("PWD", cwd)
                .args(["serve", "--port", "0", "--hostname", "127.0.0.1"])
                .env("OPENCODE_SERVER_USERNAME", "opencode")
                .env("OPENCODE_SERVER_PASSWORD", &password);
            SlashProbe { command, stdin: Vec::new(), basic_auth: Some(("opencode".to_string(), password)) }
        }))
    }

    fn probe_fetch_url(&self, line: &str) -> Option<String> {
        let url = line.split_once("listening on ")?.1.split_whitespace().next()?;
        Some(format!("{}{}", loopback_server_origin(url)?, "/api/command"))
    }

    fn parse_probe_body(&self, body: &str) -> Option<CliCommands> {
        parse_command_list(body)
    }

    /// `opencode run` reads `/init` as prose; a command goes by name in
    /// `--command`, and only its arguments are the message.
    fn run_command_args(&self, name: &str) -> Option<Vec<String>> {
        Some(vec!["--command".to_string(), name.to_string()])
    }

    /// OpenCode's dialect is its own: one event object per line, each wrapping a
    /// `part`. Two differences from Claude Code's shape drive everything here —
    /// a single `tool_use` event carries the call *and* its result (keyed by
    /// `callID`, with `state.status` saying which stage it is in), and text
    /// arrives per part rather than as deltas, so it is reported as
    /// [`StreamItem::TextPart`] and the runner streams the new suffix.
    fn parse_stream_line(&self, line: &str) -> Vec<StreamItem> {
        let line = line.trim();
        if line.is_empty() {
            return Vec::new();
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            return Vec::new();
        };
        let part = value.get("part");
        match value.get("type").and_then(|v| v.as_str()) {
            Some("error") => vec![StreamItem::Error(opencode_error(value.get("error")))],
            Some("text") => {
                let Some(part) = part else { return Vec::new() };
                let text = part.get("text").and_then(|v| v.as_str()).unwrap_or_default();
                if text.is_empty() {
                    return Vec::new();
                }
                vec![StreamItem::TextPart {
                    // Without an id every part would look like the same one, and
                    // the suffix logic would drop the second block's text.
                    id: part
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("text")
                        .to_string(),
                    text: text.to_string(),
                }]
            }
            Some("tool_use") => {
                let Some(part) = part else { return Vec::new() };
                let id = part
                    .get("callID")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let name = part
                    .get("tool")
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool")
                    .to_string();
                let state = part.get("state");
                let status = state
                    .and_then(|s| s.get("status"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let mut items = vec![StreamItem::ToolCall {
                    id: id.clone(),
                    name,
                    input: state
                        .and_then(|s| s.get("input"))
                        .cloned()
                        .unwrap_or(serde_json::Value::Null),
                }];
                // A call is re-sent as it progresses (pending → running →
                // completed); emitting the call every time is harmless because
                // the fold upserts by id, and the result only exists at the end.
                match status {
                    "completed" => items.push(StreamItem::ToolResult {
                        id,
                        ok: true,
                        content: result_text(state.and_then(|s| s.get("output"))),
                    }),
                    "error" => items.push(StreamItem::ToolResult {
                        id,
                        ok: false,
                        content: state
                            .and_then(|s| s.get("error"))
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                            .unwrap_or_else(|| result_text(state.and_then(|s| s.get("output")))),
                    }),
                    _ => {}
                }
                items
            }
            // Every event carries the session id; the first one to arrive is
            // enough, and the runner ignores repeats.
            Some("step_start") => value
                .get("sessionID")
                .and_then(|v| v.as_str())
                .map(|id| vec![StreamItem::Session(id.to_string())])
                .unwrap_or_default(),
            _ => Vec::new(),
        }
    }

    /// OpenCode prints "Using session: <id>" (or similar) when it starts.
    fn extract_session_id(&self, output: &str) -> Option<String> {
        for line in output.lines() {
            let line = line.trim();
            if line.contains("Using session:")
                || line.contains("Session ID:")
                || line.contains("session:")
            {
                // Extract the ID after the colon.
                if let Some(colon_pos) = line.rfind(':') {
                    let after = line[colon_pos + 1..].trim();
                    // Session IDs are typically alphanumeric with dashes.
                    if after.len() > 3
                        && after
                            .chars()
                            .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
                    {
                        return Some(after.to_string());
                    }
                }
                // Fall back to the "oss-" prefix common in OpenCode ids.
                if let Some(pos) = line.find("oss-") {
                    let candidate = &line[pos..];
                    let end = candidate
                        .find(|c: char| !c.is_alphanumeric() && c != '-')
                        .unwrap_or(candidate.len());
                    if end > 3 {
                        return Some(candidate[..end].to_string());
                    }
                }
            }
        }
        None
    }

    /// `opencode auth login` stores a provider credential in `auth.json`;
    /// the TUI's own `/connect` writes the same file.
    fn login_commands(&self) -> Vec<String> {
        vec!["opencode auth login".to_string()]
    }

    /// OpenCode has no status command, so login is read from its own
    /// database: a saved credential means logged in. Keys from the shell
    /// environment still work without one — the detail says so rather than
    /// calling that state broken.
    fn check_auth(&self, _command_path: &str) -> Result<(bool, String), String> {
        let count = self.connect(&super::ProcessEnv).and_then(|conn| conn.query_row("SELECT COUNT(*) FROM credential", [], |row| row.get::<_, i64>(0)).ok()).unwrap_or(0);
        Ok((count > 0, if count > 0 { format!("Logged in — {count} provider credentials saved by OpenCode.") } else { "No saved login yet; keys from your shell environment still work.".into() }))
    }

    fn install_paths(&self, home: &str) -> Vec<String> {
        vec![
            format!("{home}/.opencode/bin/opencode"),
            format!("{home}/.local/bin/opencode"),
        ]
    }
    /// OpenCode's installer — the one opencode.ai offers today (the bare
    /// `/install` refuses 2.x) — which puts `opencode` in `~/.opencode/bin`,
    /// then `opencode` by that path, since a fresh install is not on the login
    /// shell's PATH yet. `pipefail`: a failed download must not reach bash as
    /// an empty, successful script.
    fn install_command(&self) -> Option<String> {
        Some(
            "set -o pipefail; \
             if curl -fsSL https://opencode.ai/v2/install | bash; then \
             \"$HOME/.opencode/bin/opencode\"; \
             else printf '\\nThe install did not finish. Press Enter to close.'; read -r _; fi"
                .into(),
        )
    }

    /// OpenCode spells it `upgrade`, and takes an optional version target
    /// Klide never passes — latest is the only thing this action promises.
    fn update_args(&self) -> Option<&'static [&'static str]> {
        Some(&["upgrade"])
    }

    fn release_package(&self) -> Option<&'static str> {
        Some("@opencode/cli")
    }

    /// One candidate per session row. The mtime is the session's own
    /// `time_updated` (not the DB file's mtime — they diverge while the WAL
    /// is being flushed). The key holds the session id, not a file path; the
    /// parser reads it back as an id and looks the row up in the DB.
    fn discover_runs(&self, env: &dyn Env) -> Vec<RunCandidate> {
        self.connect(env)
            .map(|conn| native::discover(&conn, None))
            .unwrap_or_default()
    }

    /// OpenCode stores the workspace as a column, so narrowing is a `WHERE`
    /// clause rather than a per-candidate probe. The trailing-slash tolerance
    /// matches `normalize_path`.
    fn discover_runs_for_workspace(&self, env: &dyn Env, workspace_root: &str) -> Vec<RunCandidate> {
        let want = crate::delegate::normalize_path(workspace_root);
        self.connect(env)
            .map(|conn| native::discover(&conn, Some(&want)))
            .unwrap_or_default()
    }

    /// The connection is opened once per page — opening the SQLite file for
    /// every candidate would dominate the page time.
    fn run_parser(&self, env: &dyn Env) -> Box<dyn RunParser> {
        Box::new(OpenCodeRunParser {
            conn: self.connect(env),
        })
    }

    fn read_run(&self, env: &dyn Env, key: &str) -> Result<Vec<RunMessage>, String> {
        let conn = self
            .connect(env)
            .ok_or_else(|| "OpenCode session database is unavailable".to_string())?;
        native::read_run(&conn, key)
    }
}

impl OpenCode {
    /// `opencode.db` in the data dir (see `data_home` for the macOS fallback).
    fn db_path(&self, env: &dyn Env) -> Option<std::path::PathBuf> {
        self.data_home(env)
            .map(|d| d.join("opencode.db"))
            .filter(|p| p.exists())
    }

    fn connect(&self, env: &dyn Env) -> Option<rusqlite::Connection> {
        let path = self.db_path(env)?;
        rusqlite::Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).ok()
    }
}

// The `model` column on `session` is JSON: {"id":"minimax-m3","providerID":"opencode-go"}.
// Flatten to "opencode-go/minimax-m3" so the user can tell the paid `opencode-go/*`
// models apart from the free `opencode/*` ones on the board.
fn model_label(raw: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(raw).ok()?;
    let id = value.get("id").and_then(|v| v.as_str())?;
    let provider = value.get("providerID").and_then(|v| v.as_str());
    match provider {
        Some(p) if !p.is_empty() => Some(format!("{p}/{id}")),
        _ => Some(id.to_string()),
    }
}

/// OpenCode's server, as one turn uses it: `opencode serve` on a free port,
/// `run --server` against it, and its `/api/event` stream read into the same
/// [`StreamItem`]s its stdout would have produced — only sooner.
///
/// The stream carries everything the server does, so it is narrowed to this
/// turn by [`native::Turn`]: one root session (the resumed one, or the first
/// created without a parent — a subagent's child session has one), assistant
/// messages only (the prompt comes back as a text part too), and text parts
/// only (reasoning streams through the same delta event).
struct OpenCodeServer {
    turn: native::Turn,
}

impl OpenCodeServer {
    fn new(resume: Option<&str>) -> Self {
        Self {
            turn: native::Turn::new(
                resume
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
            ),
        }
    }
}

impl super::chat_server::ChatServer for OpenCodeServer {
    fn standalone_args(&self) -> Vec<String> {
        vec!["--standalone".into()]
    }

    fn native_commands(&self) -> bool { true }

    fn run_command<'a>(&'a mut self, turn: super::chat_server::CommandTurn<'a>) -> super::chat_server::CommandFuture<'a> {
        Box::pin(native::run_command(self, turn))
    }

    fn feed_stdout(&mut self, line: &str) -> Option<Vec<StreamItem>> {
        Some(self.turn.feed_stdout(line))
    }

    fn history_path(&self) -> Option<String> {
        self.turn.history_path()
    }

    fn session_path(&self) -> Option<String> {
        self.turn.session_path()
    }

    fn set_history_boundary(&mut self, id: Option<String>) {
        self.turn.boundary = id;
    }

    fn history_boundary(&self) -> Option<&str> {
        self.turn.boundary.as_deref()
    }

    fn recover_history(&mut self, messages: &[serde_json::Value]) -> Vec<StreamItem> {
        self.turn.recover(messages)
    }
    fn serve_args(&self) -> Vec<String> {
        ["serve", "--port", "0", "--hostname", "127.0.0.1"].map(String::from).to_vec()
    }

    fn listening_url(&self, line: &str) -> Option<String> {
        let url = line.split_once("listening on ")?.1.split_whitespace().next()?;
        loopback_server_origin(url)
    }

    /// `run --server` reads the password from the same env var the server
    /// does, so it never appears in an argument list.
    fn attach_args(&self, url: &str) -> Vec<String> {
        vec!["--server".to_string(), url.to_string()]
    }

    fn events_url(&self, url: &str) -> String {
        format!("{url}/api/event")
    }

    fn username(&self) -> &'static str {
        "opencode"
    }

    fn auth_env(&self, password: &str) -> Vec<(&'static str, String)> {
        vec![
            ("OPENCODE_SERVER_USERNAME", "opencode".to_string()),
            ("OPENCODE_SERVER_PASSWORD", password.to_string()),
        ]
    }

    fn feed(&mut self, data: &str) -> Vec<StreamItem> {
        self.turn.feed(data)
    }

    fn settled(&self) -> bool {
        self.turn.settled
    }
}

fn opencode_error(error: Option<&serde_json::Value>) -> String {
    error.and_then(|e| e.pointer("/data/message").or_else(|| e.get("message")).or(Some(e)))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("OpenCode reported a provider error without details")
        .to_string()
}

struct OpenCodeRunParser {
    conn: Option<rusqlite::Connection>,
}

impl RunParser for OpenCodeRunParser {
    fn parse(&self, key: &str) -> Option<AgentRun> {
        let conn = self.conn.as_ref()?;
        native::parse_run(conn, key)
    }
}

fn probe_password() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("OS RNG unavailable: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// `GET /api/command`: every command with its description. Each runs headless
/// through `--command`, so none is terminal-only.
fn parse_command_list(body: &str) -> Option<CliCommands> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let list = value.as_array().or_else(|| value.get("data").and_then(|v| v.as_array()))?;
    let mut out = CliCommands::default();
    for command in list {
        let Some(name) = command.get("name").and_then(|v| v.as_str()) else { continue };
        out.commands.push(name.to_string());
        if let Some(desc) = command.get("description").and_then(|v| v.as_str()).map(str::trim).filter(|d| !d.is_empty()) {
            out.descriptions.insert(name.to_string(), desc.to_string());
        }
    }
    Some(out)
}

/// PTY/mission launches also need a private service: their MCP bridge and
/// status callback belong to this launch's environment, never a shared host.
/// The per-session config file that names Klide's MCP server, in the CLI's
/// own `mcp.servers.<name>` + `disabled` shape.
fn mcp_config(spec: &McpServerSpec) -> serde_json::Value {
    let mut servers = vec![("klide", spec.args.clone())];
    if let Some(args) = spec.connectors_args() {
        servers.push((crate::connector_relay::SERVER_NAME, args));
    }
    let map: serde_json::Map<String, serde_json::Value> = servers
        .iter()
        .map(|(name, args)| {
            let mut command = vec![spec.command.clone()];
            command.extend(args.iter().cloned());
            (
                name.to_string(),
                serde_json::json!({
                    "type": "local",
                    "command": command,
                    "environment": spec.env_json(),
                    "disabled": false,
                }),
            )
        })
        .collect();
    serde_json::json!({ "mcp": { "servers": map } })
}

fn launch_prefix(has_task: bool, resuming: bool) -> String {
    format!("opencode{} --standalone", if has_task && !resuming { " run" } else { "" })
}

fn pty_command(task: Option<&str>, model: Option<&str>, resume: Option<&str>, effort: Option<&str>) -> String {
    let task = task.map(str::trim).filter(|v| !v.is_empty());
    let model = model.map(str::trim).filter(|v| !v.is_empty() && !v.eq_ignore_ascii_case(super::CLI_DEFAULT_MODEL));
    let resume = resume.map(str::trim).filter(|v| !v.is_empty());
    let interactive = task.is_none() || resume.is_some();
    // The classic TUI has no --model flag. spawn_env carries the selection
    // in per-process config, preserving the interface and persistent settings.
    let prefix = launch_prefix(task.is_some(), resume.is_some());
    let resume_arg = resume.map(|v| OpenCode.resume_arg(v)).unwrap_or_default();
    let model_arg = if interactive { String::new() } else {
        model.map(|v| OpenCode.model_arg(&model_variant(v, effort))).unwrap_or_default()
    };
    match task {
        // A resumed interactive prompt is a flag, not a directory.
        Some(task) if interactive => format!("{prefix}{resume_arg}{model_arg} --prompt {}", shell_quote(task)),
        Some(task) => format!("{prefix}{resume_arg}{model_arg} {}", shell_quote(task)),
        None => format!("{prefix}{resume_arg}{model_arg}"),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn install_runs_the_official_installer_then_opencode_by_path() {
        let install = OpenCode.install_command().unwrap();
        assert!(install.starts_with("set -o pipefail;"));
        assert!(install.contains("curl -fsSL https://opencode.ai/v2/install | bash"));
        assert!(install.contains("\"$HOME/.opencode/bin/opencode\""));
        assert!(install.contains("read -r _"));
    }

    /// Runs the Free-layout command in a real PTY against the smoke script's
    /// isolated model. Focus's streaming path is exercised by chat_server.rs.
    #[test]
    #[ignore = "requires scripts/opencode-smoke.py and its local mock model"]
    fn mock_interactive_terminal_starts_and_resumes() {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use std::io::{Read, Write};
        use std::time::{Duration, Instant};
        let binary = std::env::var("KLIDE_OPENCODE_TEST_BINARY").expect("test binary");
        let root = std::env::var("KLIDE_OPENCODE_TEST_ROOT").expect("disposable test root");
        let mut resume = None;
        for turn in 0..2 {
            let pair = native_pty_system().openpty(PtySize { rows: 30, cols: 100, pixel_width: 0, pixel_height: 0 }).unwrap();
            let launch = pty_command(if turn == 0 { None } else { Some("hello again") }, Some("mock/mock"), resume.as_deref(), Some("high"));
            let mut command = CommandBuilder::new("/bin/sh");
            command.args(["-c", &format!("{}{}", shell_quote(&binary), launch.strip_prefix("opencode").unwrap())]);
            command.cwd(&root);
            command.env("TERM", "xterm-256color");
            for (key, value) in OpenCode.spawn_env(Some("mock/mock"), Some("high")).unwrap() {
                command.env(key, value);
            }
            let mut child = pair.slave.spawn_command(command).unwrap();
            drop(pair.slave);
            let mut reader = pair.master.try_clone_reader().unwrap();
            let mut writer = pair.master.take_writer().unwrap();
            let (send, receive) = std::sync::mpsc::channel();
            let reading = std::thread::spawn(move || {
                let mut bytes = [0; 8192];
                while let Ok(size) = reader.read(&mut bytes) {
                    if size == 0 || send.send(String::from_utf8_lossy(&bytes[..size]).into_owned()).is_err() { break; }
                }
            });
            let deadline = Instant::now() + Duration::from_secs(35);
            let mut output = String::new();
            let mut sent = turn != 0;
            while Instant::now() < deadline {
                if let Ok(chunk) = receive.recv_timeout(Duration::from_millis(100)) { output.push_str(&chunk); }
                if !sent && output.contains("Ask anything") && output.contains("Build") && output.contains("Mock") {
                    // Wait for the agent and catalog, not just the early
                    // placeholder: OpenCode rejects Enter until its input queue is
                    // ready. Input goes through the same PTY
                    // writer the Free layout's xterm forwards keystrokes to.
                    writer.write_all(b"hello\r").unwrap();
                    writer.flush().unwrap();
                    sent = true;
                }
                if output.contains("Hello from V2.") || output.contains("Unrecognized flag") { break; }
            }
            let _ = child.kill();
            let _ = child.wait();
            drop(writer);
            drop(pair.master);
            drop(receive);
            let _ = reading.join();
            assert!(output.contains("Hello from V2."), "interactive turn {turn}: {output}");
            assert!(!output.contains("oc mini"), "classic interface was replaced by mini");
            let db = rusqlite::Connection::open_with_flags(format!("{root}/data/opencode/opencode.db"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
            let session: String = db.query_row("SELECT id FROM session_v2 ORDER BY time_created DESC LIMIT 1", [], |row| row.get(0)).unwrap();
            if let Some(previous) = &resume { assert_eq!(previous, &session); }
            resume = Some(session);
        }
    }

    #[test]
    fn interactive_launch_keeps_the_classic_interface() {
        assert_eq!(pty_command(None, Some("opencode-go/minimax-m3"), None, Some("thinking")),
            "opencode --standalone");
        assert_eq!(pty_command(Some("continue working"), Some("mock/mock"), Some("ses_1"), None),
            "opencode --standalone -s 'ses_1' --prompt 'continue working'");
        assert_eq!(pty_command(Some("continue working"), None, Some("ses_1"), None),
            "opencode --standalone -s 'ses_1' --prompt 'continue working'");
        assert_eq!(pty_command(None, Some("default"), None, None), "opencode --standalone");
        assert_eq!(pty_command(Some("do work"), Some("mock/mock"), None, None),
            "opencode run --standalone -m 'mock/mock' 'do work'");
    }

    #[test]
    fn selected_effort_reaches_the_opencode_model_reference() {
        use super::*;
        let spec = ChatSpec { model: "opencode-go/minimax-m3", effort: Some("thinking"), resume: Some("session"), mcp: None, allowed_commands: &[] };
        let args = OpenCode.chat_stream_args("/workspace", &spec).unwrap();
        assert_eq!(args[args.iter().position(|arg| arg == "--model").unwrap() + 1], "opencode-go/minimax-m3#thinking");
        assert_eq!(model_variant("opencode-go/glm-5.3-flash#low", Some("high")), "opencode-go/glm-5.3-flash#high");
        assert_eq!(model_variant("", Some("high")), "");
        assert_eq!(model_variant("mock/mock", None), "mock/mock");
        assert_eq!(model_variant("mock/mock", Some("none")), "mock/mock#none");
    }
    use super::*;

    // Captured from a real `opencode run --auto --format json` turn. OpenCode's
    // events wrap a `part`, and one `tool_use` carries the call *and* its result.
    const STEP_START: &str = r#"{"type":"step_start","sessionID":"ses_fef0","part":{"id":"prt_01","type":"step-start"}}"#;
    const TEXT: &str = r#"{"type":"text","sessionID":"ses_fef0","part":{"id":"prt_02","type":"text","text":"DONE"}}"#;
    const TOOL_DONE: &str = r#"{"type":"tool_use","sessionID":"ses_fef0","part":{"type":"tool","tool":"read","callID":"call_1b21","state":{"status":"completed","input":{"filePath":"/ws/TODO.md","limit":1},"output":"<content>\n1: # TODO\n</content>"}}}"#;
    const TOOL_RUNNING: &str = r#"{"type":"tool_use","sessionID":"ses_fef0","part":{"type":"tool","tool":"bash","callID":"call_9","state":{"status":"running","input":{"command":"npm test"}}}}"#;

    #[test]
    fn probe_reads_the_server_url_and_its_command_list() {
        assert_eq!(
            OpenCode.probe_fetch_url("server listening on http://127.0.0.1:52011"),
            Some("http://127.0.0.1:52011/api/command".to_string())
        );
        // Only loopback is ever asked; warnings are not URLs.
        assert_eq!(OpenCode.probe_fetch_url("listening on http://0.0.0.0:4096"), None);
        assert_eq!(OpenCode.probe_fetch_url("Warning: OPENCODE_SERVER_PASSWORD is not set"), None);
        let got = OpenCode
            .parse_probe_body(r#"[{"name":"init","description":"guided AGENTS.md setup","source":"command"},{"name":"tdd","source":"skill","description":" "}]"#)
            .unwrap();
        assert!(got.runs("init") && got.runs("tdd"));
        assert_eq!(got.descriptions.get("init").map(String::as_str), Some("guided AGENTS.md setup"));
        assert!(!got.descriptions.contains_key("tdd"));
    }

    #[test]
    fn probe_url_must_be_plain_loopback_with_explicit_port() {
        use super::super::chat_server::ChatServer;
        // Userinfo makes the real host evil.com — the classic bypass of a
        // starts_with("http://127.0.0.1:") check.
        assert_eq!(OpenCode.probe_fetch_url("listening on http://127.0.0.1:@evil.com:8080"), None);
        assert_eq!(OpenCode.probe_fetch_url("listening on http://user:pw@127.0.0.1:1234"), None);
        // Lookalike hosts, other schemes, no explicit port, paths.
        assert_eq!(OpenCode.probe_fetch_url("listening on http://127.0.0.1.evil.com:1234"), None);
        assert_eq!(OpenCode.probe_fetch_url("listening on https://127.0.0.1:1234"), None);
        assert_eq!(OpenCode.probe_fetch_url("listening on http://127.0.0.1"), None);
        assert_eq!(OpenCode.probe_fetch_url("listening on http://127.0.0.1:1234/steal"), Some("http://127.0.0.1:1234/api/command".into()));
        // A sane line still parses, path rebuilt from the origin only.
        assert_eq!(
            OpenCode.probe_fetch_url("listening on http://127.0.0.1:52011/"),
            Some("http://127.0.0.1:52011/api/command".to_string())
        );
        let server = OpenCodeServer::new(None);
        assert_eq!(server.listening_url("listening on http://127.0.0.1:@evil.com:4096"), None);
        assert_eq!(server.listening_url("listening on http://127.0.0.1:4096"), Some("http://127.0.0.1:4096".into()));
        assert_eq!(server.listening_url("listening on http://[::1]:4096/"), Some("http://[::1]:4096".into()));
        assert_eq!(server.listening_url("listening on http://localhost:4096"), None);
    }

    #[test]
    fn the_server_speaks_the_native_command_contract() {
        use super::super::chat_server::ChatServer;
        let server = OpenCodeServer::new(Some("ses_resume"));
        assert_eq!(server.standalone_args(),["--standalone"]);
        assert_eq!(server.attach_args("http://127.0.0.1:1234"),["--server","http://127.0.0.1:1234"]);
        assert_eq!(server.events_url("http://127.0.0.1:1234"),"http://127.0.0.1:1234/api/event");
        assert!(server.native_commands());
        assert!(server.history_path().unwrap().contains("ses_resume"));
        assert_eq!(OpenCode.probe_fetch_url("server listening on http://127.0.0.1:1234"),Some("http://127.0.0.1:1234/api/command".into()));
        let commands = OpenCode.parse_probe_body(r#"{"location":{"directory":"/workspace"},"data":[{"name":"review","description":"Review changes"}]}"#).unwrap();
        assert!(commands.runs("review"));
    }

    #[test]
    fn the_mcp_config_file_names_its_servers_under_mcp_servers() {
        let spec = McpServerSpec {
            command: "/k/klide".into(),
            args: vec!["mcp".into(), "coordination".into()],
            endpoint_path: "/data/endpoint.json".into(),
            session_id: "c:opencode".into(),
            secret_path: "/tmp/c.secret".into(),
            config_dir: "/tmp".into(),
            file_stem: "c".into(),
            connectors: false,
        };
        let config = mcp_config(&spec);
        assert!(config["mcp"].get("klide").is_none(), "server names live under mcp.servers");
        assert_eq!(config["mcp"]["servers"]["klide"]["command"], serde_json::json!(["/k/klide", "mcp", "coordination"]));
        assert_eq!(config["mcp"]["servers"]["klide"]["disabled"], false);
        assert!(config["mcp"].get("connectors").is_none());
        let with = McpServerSpec { connectors: true, ..spec.clone() };
        assert_eq!(mcp_config(&with)["mcp"]["servers"]["connectors"]["command"], serde_json::json!(["/k/klide", "mcp", "connectors"]));
        assert_eq!(mcp_config(&with)["mcp"]["servers"]["connectors"]["disabled"], false);
    }

    #[test]
    fn pty_launches_keep_their_environment_on_a_private_host() {
        assert_eq!(launch_prefix(true,false),"opencode run --standalone");
        assert_eq!(launch_prefix(true,true),"opencode --standalone");
        assert_eq!(launch_prefix(false,false),"opencode --standalone");
    }

    #[test]
    fn one_tool_event_yields_both_the_call_and_its_result() {
        assert_eq!(
            OpenCode.parse_stream_line(TOOL_DONE),
            vec![
                StreamItem::ToolCall {
                    id: "call_1b21".into(),
                    name: "read".into(),
                    input: serde_json::json!({"filePath": "/ws/TODO.md", "limit": 1}),
                },
                StreamItem::ToolResult {
                    id: "call_1b21".into(),
                    ok: true,
                    content: "<content>\n1: # TODO\n</content>".into(),
                },
            ]
        );
    }

    #[test]
    fn a_call_still_running_reports_no_result_yet() {
        // Re-sent as it progresses; the fold upserts by id, so emitting the call
        // again is harmless — inventing a result would not be.
        assert_eq!(
            OpenCode.parse_stream_line(TOOL_RUNNING),
            vec![StreamItem::ToolCall {
                id: "call_9".into(),
                name: "bash".into(),
                input: serde_json::json!({"command": "npm test"}),
            }]
        );
    }

    #[test]
    fn a_failed_call_is_marked_not_ok() {
        let line = r#"{"type":"tool_use","part":{"tool":"read","callID":"c3","state":{"status":"error","error":"file not found"}}}"#;
        let items = OpenCode.parse_stream_line(line);
        assert_eq!(
            items[1],
            StreamItem::ToolResult {
                id: "c3".into(),
                ok: false,
                content: "file not found".into(),
            }
        );
    }

    #[test]
    fn text_is_reported_per_part_so_the_runner_can_stream_the_suffix() {
        assert_eq!(
            OpenCode.parse_stream_line(TEXT),
            vec![StreamItem::TextPart {
                id: "prt_02".into(),
                text: "DONE".into()
            }]
        );
    }

    #[test]
    fn the_session_id_comes_off_the_first_step() {
        assert_eq!(
            OpenCode.parse_stream_line(STEP_START),
            vec![StreamItem::Session("ses_fef0".into())]
        );
    }

    #[test]
    fn unknown_and_malformed_lines_are_ignored_not_fatal() {
        for line in [
            r#"{"type":"step_finish","part":{"reason":"stop"}}"#,
            r#"{"type":"something_new","part":{}}"#,
            r#"{"type":"text","part":{"id":"p","text":""}}"#,
            "{not json",
            "",
        ] {
            assert!(OpenCode.parse_stream_line(line).is_empty(), "line: {line}");
        }
    }

    #[test]
    fn stream_args_continue_the_named_session() {
        let args = OpenCode
            .chat_stream_args(
                "/tmp/ws",
                &ChatSpec { effort: None, model: "", resume: Some("ses_fef0"), mcp: None, allowed_commands: &[] },
            )
            .unwrap();
        // `-s <id>`, never `--continue`: the last session is the wrong one as
        // soon as two conversations run side by side.
        assert!(args.windows(2).any(|w| w == ["-s", "ses_fef0"]));
        assert!(!args.contains(&"--continue".to_string()));
    }

    #[test]
    fn stream_args_ask_for_json_on_stdout() {
        let args = OpenCode
            .chat_stream_args(
                "/tmp/ws",
                &ChatSpec { effort: None, model: "minimax/minimax-m3", resume: None, mcp: None, allowed_commands: &[] },
            )
            .unwrap();
        assert_eq!(
            args.join(" "),
            "run --model minimax/minimax-m3 --auto --format json"
        );
    }

    fn temp_home(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("klide-delegate-test-opencode-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn missing_db_yields_no_candidates_and_no_parse() {
        let home = temp_home("missing");
        assert!(OpenCode.discover_runs(&crate::delegate::home::test_env(&home)).is_empty());
        let parser = OpenCode.run_parser(&crate::delegate::home::test_env(&home));
        assert!(parser.parse("oss-1").is_none());
        assert!(OpenCode.read_run(&crate::delegate::home::test_env(&home), "oss-1").is_err());
    }

    #[test]
    fn provider_errors_survive_the_stdout_stream() {
        let error = serde_json::json!({"name":"APIError","data":{"message":"This Go model requires Global regions.","isRetryable":false}});
        assert_eq!(
            OpenCode.parse_stream_line(&serde_json::json!({"type":"error","error":error}).to_string()),
            vec![StreamItem::Error("This Go model requires Global regions.".into())]
        );
    }
}
