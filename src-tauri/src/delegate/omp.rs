use super::runs::{
    cap_messages, clean_title, extract_user_text, mtime_ms, project_name, tool_file_path,
    transcript_status, AgentRun, RunMessage, RunToolCall, TranscriptState,
};
use super::chat_stream::{result_text, StreamItem, SubagentStatus};
use super::cli_commands::{CliCommands, SlashProbe};
use super::{shell_quote, ChatSpec, Delegate, Env, RunCandidate, RunParser};
use serde_json::Value;
use std::collections::HashSet;

/// Oh My Pi (`omp`) — a terminal coding agent with IDE-grade tooling (LSP,
/// subagents, 40+ providers). Its TUI accepts the task as the first positional
/// arg directly, so no subcommand is needed; resuming is the `--resume <id>`
/// flag (ID prefix, path, or picker). Sessions land in
/// `~/.omp/agent/sessions/<encoded-cwd>/<iso-ts>_<session-uuid>.jsonl`, one
/// JSON object per line, Anthropic-shaped content blocks. Each assistant line
/// carries its own `usage` block — including omp's own cost accounting across
/// the many providers it routes to.
pub struct Omp;

impl Delegate for Omp {
    fn id(&self) -> &'static str {
        "omp"
    }

    fn binary(&self) -> &'static str {
        "omp"
    }

    fn label(&self) -> &'static str {
        "Oh My Pi"
    }

    /// `~/.omp` — omp publishes no override variable Klide knows of.
    fn config_home(&self, env: &dyn Env) -> Option<std::path::PathBuf> {
        super::home_dir(env).map(|h| h.join(".omp"))
    }

    fn sessions_dir(&self, env: &dyn Env) -> Option<std::path::PathBuf> {
        self.config_home(env).map(|d| d.join("agent").join("sessions"))
    }

    /// `agent/models.db` — the providers omp could actually reach.
    fn models_cache(&self, env: &dyn Env) -> Option<std::path::PathBuf> {
        self.config_home(env).map(|d| d.join("agent").join("models.db"))
    }

    /// omp resolves provider keys from the shell environment: there is no
    /// file and no keychain item that switching could swap, so the account
    /// switcher has nothing to offer here (see accounts.rs).
    fn supports_accounts(&self) -> bool {
        false
    }

    fn model_arg(&self, model: &str) -> String {
        format!(" --model {}", shell_quote(model))
    }

    fn resume_arg(&self, session_id: &str) -> String {
        format!(" --resume {}", shell_quote(session_id))
    }

    fn mission_command(&self, task: Option<&str>, model: Option<&str>) -> Result<String, String> {
        let task = self.mission_task(task)?;
        let model_arg = self.mission_model_arg(model);
        Ok(format!(
            "omp -p{model_arg} --auto-approve --mode text {}",
            shell_quote(task)
        ))
    }

    /// Headless: `-p` processes the prompt and exits, printing plain text.
    /// `--auto-approve` lets Goal-mode runs touch files without an interactive
    /// permission prompt nobody is there to answer (mirrors Claude's
    /// `acceptEdits` and Codex's `workspace-write`). The cwd rides in via the
    /// trait's `chat_invocation`, which sets the child's working directory.
    fn chat_args(&self, _cwd: &str, model: &str) -> Result<Vec<String>, String> {
        let mut args: Vec<String> = vec!["-p".into()];
        if !model.is_empty() {
            args.extend(["--model".into(), model.into()]);
        }
        args.extend(["--auto-approve".into(), "--mode".into(), "text".into()]);
        Ok(args)
    }

    /// `--mode json` reports the turn as one event object per line (the same
    /// stream its `rpc` mode speaks): the `session` it opened, each message's
    /// deltas, and every tool execution with its result. `--resume=<id>`
    /// continues a saved session — written as one token because the flag's
    /// value is optional (bare `--resume` opens a picker), so a separate
    /// argument could be read as the prompt.
    fn chat_stream_args(&self, _cwd: &str, spec: &ChatSpec) -> Option<Vec<String>> {
        let mut args: Vec<String> = vec!["-p".into()];
        if !spec.model.is_empty() {
            args.extend(["--model".into(), spec.model.into()]);
        }
        args.extend(["--auto-approve".into(), "--mode".into(), "json".into()]);
        if let Some(session) = spec.resume.map(str::trim).filter(|s| !s.is_empty()) {
            args.push(format!("--resume={session}"));
        }
        Some(args)
    }

    /// `omp -p --resume=<id>` continues the named session.
    fn resumes_sessions(&self) -> bool {
        true
    }

    /// omp's dialect is pi-mono's agent stream: a `session` line names the
    /// session; text arrives as `message_update` events carrying a
    /// `text_delta`, then once more whole in the assistant's `message_end`
    /// (which the runner ignores after deltas); a tool runs between
    /// `tool_execution_start` and `tool_execution_end`, the latter carrying
    /// the result and `isError`. An assistant message that stopped on an
    /// error names it in `errorMessage`.
    fn parse_stream_line(&self, line: &str) -> Vec<StreamItem> {
        let line = line.trim();
        if line.is_empty() {
            return Vec::new();
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            return Vec::new();
        };
        let text_of = |v: Option<&Value>| v.and_then(Value::as_str).unwrap_or("").to_string();
        match value.get("type").and_then(Value::as_str) {
            Some("session") => value
                .get("id")
                .and_then(Value::as_str)
                .map(|id| vec![StreamItem::Session(id.to_string())])
                .unwrap_or_default(),
            Some("message_update") => {
                let event = value.get("assistantMessageEvent");
                if event.and_then(|e| e.get("type")).and_then(Value::as_str) != Some("text_delta") {
                    return Vec::new();
                }
                let delta = text_of(event.and_then(|e| e.get("delta")));
                if delta.is_empty() {
                    Vec::new()
                } else {
                    vec![StreamItem::TextDelta(delta)]
                }
            }
            // A new assistant message: after prose with no call between, the
            // next words open a paragraph.
            Some("message_start") => match value.pointer("/message/role").and_then(Value::as_str) {
                Some("assistant") => vec![StreamItem::MessageStart],
                _ => Vec::new(),
            },
            Some("message_end") => {
                let Some(message) = value.get("message") else { return Vec::new() };
                if message.get("role").and_then(Value::as_str) != Some("assistant") {
                    return Vec::new();
                }
                let mut items: Vec<StreamItem> = message
                    .get("content")
                    .and_then(Value::as_array)
                    .map(|blocks| {
                        blocks
                            .iter()
                            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                            .map(|b| text_of(b.get("text")))
                            .filter(|t| !t.trim().is_empty())
                            .map(StreamItem::Text)
                            .collect()
                    })
                    .unwrap_or_default();
                if message.get("stopReason").and_then(Value::as_str) == Some("error") {
                    let error = text_of(message.get("errorMessage"));
                    items.push(StreamItem::Error(if error.is_empty() {
                        "Oh My Pi reported an error".to_string()
                    } else {
                        error
                    }));
                }
                items
            }
            Some("tool_execution_start") => vec![StreamItem::ToolCall {
                id: text_of(value.get("toolCallId")),
                name: value.get("toolName").and_then(Value::as_str).unwrap_or("tool").to_string(),
                input: value.get("args").cloned().unwrap_or(Value::Null),
            }],
            Some("tool_execution_end") => vec![StreamItem::ToolResult {
                id: text_of(value.get("toolCallId")),
                ok: !value.get("isError").and_then(Value::as_bool).unwrap_or(false),
                content: result_text(value.get("result").and_then(|r| r.get("content").or(Some(r)))),
            }],
            // A `task` call starts a list of sub-agents and reports each one's
            // progress on its updates — which go on arriving after the call
            // returns, for a background batch.
            Some("tool_execution_update") if value.get("toolName").and_then(Value::as_str) == Some("task") => {
                let id = text_of(value.get("toolCallId"));
                value
                    .pointer("/partialResult/details/progress")
                    .and_then(Value::as_array)
                    .map(|items| items.iter().filter_map(|item| task_progress(&id, item)).collect())
                    .unwrap_or_default()
            }
            Some("agent_end") => vec![StreamItem::Finished { cost_usd: None, turns: None }],
            _ => Vec::new(),
        }
    }

    /// omp's RPC mode answers `get_available_commands` with every command
    /// it knows, each with a description and a source, and exits once stdin
    /// closes — no model turn, no session saved (`--no-session`).
    fn slash_command_probe(&self, cwd: &str) -> Option<Result<SlashProbe, String>> {
        Some(crate::cli::resolve_command(self.binary()).map(|cli| {
            let mut command = tokio::process::Command::new(cli);
            command.current_dir(cwd).args(["--mode", "rpc", "--no-session"]);
            SlashProbe { command, stdin: format!("{{\"type\":\"get_available_commands\",\"id\":\"{PROBE_ID}\"}}\n").into_bytes(), basic_auth: None }
        }))
    }

    fn parse_probe_line(&self, line: &str) -> Option<CliCommands> {
        parse_available_commands(line)
    }

    fn append_system_prompt_flag(&self) -> Option<&'static str> {
        Some("--append-system-prompt")
    }

    /// omp has no login command — it reads provider keys straight from the
    /// shell environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) or its own
    /// config, so the "login" is just launching the TUI and picking a model.
    fn login_commands(&self) -> Vec<String> {
        vec!["omp".to_string()]
    }

    fn check_auth(&self, _command_path: &str) -> Result<(bool, String), String> {
        Ok((
            true,
            "omp CLI is installed — provider keys come from your shell environment.".to_string(),
        ))
    }

    fn update_args(&self) -> Option<&'static [&'static str]> {
        Some(&["update"])
    }

    fn release_package(&self) -> Option<&'static str> {
        Some("@oh-my-pi/pi-coding-agent")
    }

    fn discover_runs(&self, env: &dyn Env) -> Vec<RunCandidate> {
        let mut out = Vec::new();
        let Some(root) = self.sessions_dir(env) else {
            return out;
        };
        if let Ok(projects) = std::fs::read_dir(&root) {
            for proj in projects.flatten() {
                if !proj.path().is_dir() {
                    continue;
                }
                if let Ok(files) = std::fs::read_dir(proj.path()) {
                    for f in files.flatten() {
                        let p = f.path();
                        if p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                            out.push(RunCandidate {
                                mtime_ms: mtime_ms(&p),
                                key: p.to_string_lossy().to_string(),
                            });
                        }
                    }
                }
            }
        }
        out
    }

    fn run_parser(&self, _env: &dyn Env) -> Box<dyn RunParser> {
        Box::new(OmpRunParser)
    }

    fn read_run(&self, _env: &dyn Env, key: &str) -> Result<Vec<RunMessage>, String> {
        let content = std::fs::read_to_string(key).map_err(|e| e.to_string())?;
        let mut msgs: Vec<RunMessage> = Vec::new();
        for line in content.lines() {
            let v: serde_json::Value = match serde_json::from_str(line) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if v.get("type").and_then(|t| t.as_str()) != Some("message") {
                continue;
            }
            let message = match v.get("message") {
                Some(m) => m,
                None => continue,
            };
            let role = match message.get("role").and_then(|r| r.as_str()) {
                Some("user") => "user",
                Some("assistant") => "assistant",
                _ => continue,
            };
            if let Some((text, tools)) = message_text(message) {
                if role == "user" && text.starts_with('<') {
                    continue; // environment / context wrappers
                }
                msgs.push(RunMessage {
                    role: role.to_string(),
                    text,
                    tools,
                    images: vec![],
                });
            }
        }
        cap_messages(&mut msgs);
        Ok(msgs)
    }
}

struct OmpRunParser;

impl RunParser for OmpRunParser {
    fn parse(&self, key: &str) -> Option<AgentRun> {
        parse_run(std::path::Path::new(key))
    }
}

fn parse_run(path: &std::path::Path) -> Option<AgentRun> {
    let content = std::fs::read_to_string(path).ok()?;
    let (mut id, mut title, mut model, mut cwd) = (None, None, None, None);
    let mut count: u32 = 0;
    let mut created_ms: i64 = 0;
    let (mut input_tokens, mut output_tokens): (i64, i64) = (0, 0);
    let mut cost_sum: f64 = 0.0;
    let mut files: HashSet<String> = HashSet::new();
    let mut last_event: Option<String> = None;
    let mut transcript_state = TranscriptState::Unknown;
    for line in content.lines() {
        let v: serde_json::Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => continue,
        };
        match v.get("type").and_then(|t| t.as_str()) {
            // The opening `session` record carries the id, cwd, and creation
            // time (ISO 8601). Everything else is a child of it.
            Some("session") => {
                if id.is_none() {
                    id = v.get("id").and_then(|x| x.as_str()).map(str::to_string);
                }
                if cwd.is_none() {
                    cwd = v.get("cwd").and_then(|c| c.as_str()).map(str::to_string);
                }
                if created_ms == 0 {
                    created_ms = v
                        .get("timestamp")
                        .and_then(|t| t.as_str())
                        .and_then(iso_to_ms)
                        .unwrap_or(0);
                }
            }
            // `--model` switches mid-session are logged; the first one is the
            // model the run started on.
            Some("model_change") if model.is_none() => {
                model = v.get("model").and_then(|m| m.as_str()).map(str::to_string);
            }
            Some("message") => {
                let message = match v.get("message") {
                    Some(m) => m,
                    None => continue,
                };
                let role = message.get("role").and_then(|r| r.as_str()).unwrap_or("");
                count += 1;
                if role == "user" {
                    transcript_state = TranscriptState::Working;
                }
                if role == "user" && title.is_none() {
                    if let Some(t) = extract_user_text(message) {
                        title = Some(clean_title(&t));
                    }
                }
                if role == "assistant" {
                    let uses_tool = message
                        .get("content")
                        .and_then(|c| c.as_array())
                        .is_some_and(|parts| {
                            parts.iter().any(|part| {
                                part.get("type").and_then(|t| t.as_str()) == Some("tool_use")
                            })
                        });
                    transcript_state = if uses_tool {
                        TranscriptState::Working
                    } else {
                        TranscriptState::TurnComplete
                    };
                    // Newest assistant turn wins — "what the run last did".
                    if let Some((t, _)) = message_text(message) {
                        last_event = Some(clean_title(&t));
                    }
                    if model.is_none() {
                        model = message
                            .get("model")
                            .and_then(|m| m.as_str())
                            .map(str::to_string);
                    }
                    // Each assistant line carries that turn's usage. Cache
                    // *reads* are excluded (re-reads of the same prefix);
                    // cache *writes* are genuine new input so they count —
                    // mirroring the Claude parser. omp also records its own
                    // cost across the providers it routes to; sum it.
                    if let Some(u) = message.get("usage") {
                        let n = |key: &str| u.get(key).and_then(|x| x.as_i64()).unwrap_or(0);
                        input_tokens += n("input") + n("cacheWrite");
                        output_tokens += n("output");
                        cost_sum += u
                            .get("cost")
                            .and_then(|c| c.get("total"))
                            .and_then(|x| x.as_f64())
                            .unwrap_or(0.0);
                    }
                    // Walk the assistant content for tool_use parts and record
                    // every file the agent touched (deduped by path string).
                    // omp uses Anthropic-shaped blocks: `tool_use` with `name`
                    // and `input`, the same shape the shared helper expects.
                    if let Some(arr) = message.get("content").and_then(|c| c.as_array()) {
                        for part in arr {
                            if part.get("type").and_then(|t| t.as_str()) == Some("tool_use") {
                                let name = part.get("name").and_then(|n| n.as_str()).unwrap_or("");
                                let input = part.get("input").unwrap_or(&serde_json::Value::Null);
                                if let Some(p) = tool_file_path(name, input) {
                                    files.insert(p);
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    let updated_ms = mtime_ms(path);
    if created_ms == 0 {
        created_ms = updated_ms;
    }
    let id = id.unwrap_or_else(|| {
        // Filename is `<iso-ts>_<session-uuid>` — the uuid after the last
        // underscore is the resumable session id.
        let stem = path.file_stem().map(|s| s.to_string_lossy().to_string());
        stem.as_deref()
            .and_then(|s| s.rsplit('_').next())
            .map(str::to_string)
            .or(stem)
            .unwrap_or_default()
    });
    // Prefer omp's own recorded cost (accurate across its 40+ providers); fall
    // back to Klide's price table when the session logged no cost (e.g. local
    // models, which are free either way).
    let cost_usd = if cost_sum > 0.0 {
        Some(cost_sum)
    } else {
        crate::pricing::list_price_cost(model.as_deref().unwrap_or(""), input_tokens, output_tokens)
    };
    Some(AgentRun {
        status: transcript_status(updated_ms, transcript_state),
        project: cwd.as_deref().and_then(project_name),
        id,
        path: path.to_string_lossy().to_string(),
        source: "omp".to_string(),
        title: title.unwrap_or_else(|| "omp session".to_string()),
        model,
        cwd,
        git_branch: None, // omp's session record doesn't store the git branch
        worktree: None,   // filled centrally in list_agent_runs from cwd
        created_ms,
        updated_ms,
        message_count: count,
        exchanges: None,
        context_tokens: None,
        input_tokens,
        output_tokens,
        files_touched: files.len() as u32,
        cost_usd,
        subagent_count: 0, // omp's session record doesn't expose sub-agent calls.
        last_event,
        parent_id: None,
        pr_urls: Vec::new(),
        klide_hosted: false,
    })
}

/// Parse an ISO 8601 / RFC 3339 timestamp (e.g. "2026-06-15T13:28:06.376Z")
/// into epoch milliseconds. Returns None if it doesn't parse.
const PROBE_ID: &str = "klide-commands";

/// The RPC answer to the probe, as commands a headless turn can send.
///
/// `omp -p` expands only file-based commands (markdown templates) before the
/// model sees the message. Built-ins are drawn by its terminal app, `/skill:`
/// commands are expanded by the RPC, ACP and terminal front ends but not by
/// `-p`, and custom and extension commands may want a UI print mode does not
/// give them — so every source but `file` is listed as terminal-only.
/// One sub-agent of a `task` call, from its entry in the call's `progress`.
fn task_progress(call: &str, item: &Value) -> Option<StreamItem> {
    let text = |key: &str| item.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    let status = match text("status")? {
        "pending" | "running" => SubagentStatus::Running,
        "completed" => SubagentStatus::Completed,
        "failed" => SubagentStatus::Failed,
        "aborted" => SubagentStatus::Stopped,
        _ => return None,
    };
    Some(StreamItem::Subagent {
        id: call.to_string(),
        status,
        activity: text("lastIntent").or_else(|| text("currentTool")).map(str::to_string),
        tokens: item.get("tokens").and_then(Value::as_u64).filter(|n| *n > 0),
        steps: item.get("toolCount").and_then(Value::as_u64).filter(|n| *n > 0),
        item: Some(item.get("index").and_then(Value::as_u64)? as u32),
    })
}

fn parse_available_commands(line: &str) -> Option<CliCommands> {
    let value: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    if value.get("id").and_then(|v| v.as_str()) != Some(PROBE_ID) {
        return None;
    }
    let mut out = CliCommands::default();
    for command in value.get("data")?.get("commands")?.as_array()? {
        let Some(name) = command.get("name").and_then(|v| v.as_str()) else { continue };
        out.commands.push(name.to_string());
        if command.get("source").and_then(|v| v.as_str()) != Some("file") {
            out.terminal.push(name.to_string());
        }
        if let Some(desc) = command.get("description").and_then(|v| v.as_str()).map(str::trim).filter(|d| !d.is_empty()) {
            out.descriptions.insert(name.to_string(), desc.to_string());
        }
    }
    Some(out)
}

fn iso_to_ms(s: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

// Walk a message's content into readable text plus structured tool calls: text
// parts concatenate; tool_use parts become structured RunToolCall entries (no
// longer folded into text as "[tool: <name>]"). Thinking / tool_result noise is
// dropped — it has no place in a résumé view. Returns None only when there is
// neither text nor a tool call to show.
fn message_text(message: &serde_json::Value) -> Option<(String, Vec<RunToolCall>)> {
    let content = message.get("content")?;
    if let Some(s) = content.as_str() {
        let t = s.trim();
        return if t.is_empty() || t.starts_with('<') {
            None
        } else {
            Some((t.to_string(), vec![]))
        };
    }
    if let Some(arr) = content.as_array() {
        let mut buf = String::new();
        let mut tools: Vec<RunToolCall> = Vec::new();
        for part in arr {
            match part.get("type").and_then(|t| t.as_str()) {
                Some("text") => {
                    if let Some(t) = part.get("text").and_then(|x| x.as_str()) {
                        let t = t.trim();
                        if !t.is_empty() {
                            if !buf.is_empty() {
                                buf.push('\n');
                            }
                            buf.push_str(t);
                        }
                    }
                }
                Some("tool_use") => {
                    let name = part.get("name").and_then(|n| n.as_str()).unwrap_or("tool");
                    tools.push(RunToolCall {
                        name: name.to_string(),
                        ..Default::default()
                    });
                }
                _ => {}
            }
        }
        let t = buf.trim().to_string();
        if !t.is_empty() || !tools.is_empty() {
            return Some((t, tools));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    // Captured from a real `omp -p --mode json` turn (omp 15.13.3), trimmed of
    // the repeated `partial` message bodies. The delta shape is pi-ai's
    // `AssistantMessageEvent` (`types.d.ts`).
    const SESSION: &str = r#"{"type":"session","version":3,"id":"01a0fd2f-6316-7000-841d-c50e96321b5e","timestamp":"2026-10-02T15:15:36.342Z","cwd":"/ws"}"#;
    const DELTA: &str = r#"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"Hel","partial":{"role":"assistant","content":[{"type":"text","text":"Hel"}]}}}"#;
    const TOOL_DELTA: &str = r#"{"type":"message_update","assistantMessageEvent":{"type":"toolcall_delta","contentIndex":0,"delta":"{\"command\":\"echo hi\"}","partial":{"role":"assistant","content":[]}}}"#;
    const ASSISTANT_END: &str = r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"hm"},{"type":"text","text":"Hello"}],"api":"openai-responses","provider":"ollama","model":"m","stopReason":"stop"}}"#;
    const ASSISTANT_FAILED: &str = r#"{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"401 Unauthorized"}}"#;
    const TOOL_START: &str = r#"{"type":"tool_execution_start","toolCallId":"call_ptrtfe72|fc_109156_0","toolName":"bash","args":{"command":"echo hello-probe"}}"#;
    const TOOL_END: &str = r#"{"type":"tool_execution_end","toolCallId":"call_ptrtfe72|fc_109156_0","toolName":"bash","result":{"content":[{"type":"text","text":"hello-probe\n"}],"details":{}},"isError":false}"#;
    const TOOL_FAILED: &str = r#"{"type":"tool_execution_end","toolCallId":"c2","toolName":"run_command","result":{"content":[{"type":"text","text":"Tool run_command not found"}],"details":{}},"isError":true}"#;

    #[test]
    fn stream_args_ask_for_json_and_resume_in_one_token() {
        let cold = ChatSpec { model: "sonnet", effort: None, resume: None, mcp: None, allowed_commands: &[] };
        assert_eq!(Omp.chat_stream_args("/ws", &cold).unwrap(), ["-p", "--model", "sonnet", "--auto-approve", "--mode", "json"]);
        let warm = ChatSpec { model: "", effort: None, resume: Some("01a0fd2f"), mcp: None, allowed_commands: &[] };
        let args = Omp.chat_stream_args("/ws", &warm).unwrap();
        // A bare `--resume` opens a picker, so the id must not be a separate argument.
        assert_eq!(args.last().map(String::as_str), Some("--resume=01a0fd2f"));
        assert!(Omp.resumes_sessions());
    }

    #[test]
    fn session_deltas_and_whole_text_are_read() {
        assert_eq!(Omp.parse_stream_line(SESSION), vec![StreamItem::Session("01a0fd2f-6316-7000-841d-c50e96321b5e".into())]);
        assert_eq!(Omp.parse_stream_line(DELTA), vec![StreamItem::TextDelta("Hel".into())]);
        // Tool-call argument deltas are not prose.
        assert!(Omp.parse_stream_line(TOOL_DELTA).is_empty());
        // Thinking blocks stay out; the runner drops this Text after deltas.
        assert_eq!(Omp.parse_stream_line(ASSISTANT_END), vec![StreamItem::Text("Hello".into())]);
        assert_eq!(Omp.parse_stream_line(ASSISTANT_FAILED), vec![StreamItem::Error("401 Unauthorized".into())]);
    }

    #[test]
    fn a_tool_execution_is_a_call_then_a_result() {
        assert_eq!(
            Omp.parse_stream_line(TOOL_START),
            vec![StreamItem::ToolCall { id: "call_ptrtfe72|fc_109156_0".into(), name: "bash".into(), input: serde_json::json!({"command": "echo hello-probe"}) }]
        );
        assert_eq!(
            Omp.parse_stream_line(TOOL_END),
            vec![StreamItem::ToolResult { id: "call_ptrtfe72|fc_109156_0".into(), ok: true, content: "hello-probe\n".into() }]
        );
        assert_eq!(
            Omp.parse_stream_line(TOOL_FAILED),
            vec![StreamItem::ToolResult { id: "c2".into(), ok: false, content: "Tool run_command not found".into() }]
        );
    }

    #[test]
    fn a_task_calls_sub_agents_report_through_its_updates_one_per_item() {
        // Trimmed from a real `omp -p --mode json` capture: one `task` call,
        // two background sub-agents, updates after the call has returned.
        let update = |a: &str, b: &str| {
            format!(
                r#"{{"type":"tool_execution_update","toolCallId":"toolu_T","toolName":"task","partialResult":{{"content":[],"details":{{"progress":[{a},{b}]}}}}}}"#
            )
        };
        let pending = r#"{"index":0,"id":"ReadA","agent":"explore","status":"pending","description":"Read a.txt","recentTools":[],"toolCount":0,"tokens":0}"#;
        let reading = r#"{"index":1,"id":"ReadB","agent":"explore","status":"running","description":"Read b.txt","lastIntent":"Reading b.txt","currentTool":"read","recentTools":[],"toolCount":1,"tokens":900}"#;
        let done = r#"{"index":0,"id":"ReadA","agent":"explore","status":"completed","description":"Read a.txt","recentTools":[],"toolCount":1,"tokens":54689}"#;
        let aborted = r#"{"index":1,"id":"ReadB","agent":"explore","status":"aborted","recentTools":[],"toolCount":1,"tokens":900}"#;
        let report = |status, activity: Option<&str>, tokens, steps, item| StreamItem::Subagent {
            id: "toolu_T".into(),
            status,
            activity: activity.map(str::to_string),
            tokens,
            steps,
            item: Some(item),
        };
        assert_eq!(
            Omp.parse_stream_line(&update(pending, reading)),
            vec![
                report(SubagentStatus::Running, None, None, None, 0),
                report(SubagentStatus::Running, Some("Reading b.txt"), Some(900), Some(1), 1),
            ]
        );
        assert_eq!(
            Omp.parse_stream_line(&update(done, aborted)),
            vec![
                report(SubagentStatus::Completed, None, Some(54689), Some(1), 0),
                report(SubagentStatus::Stopped, None, Some(900), Some(1), 1),
            ]
        );
        // Another tool's partial output is not a sub-agent.
        assert!(Omp
            .parse_stream_line(r#"{"type":"tool_execution_update","toolCallId":"b","toolName":"bash","partialResult":{"details":{"progress":[{"index":0,"status":"running"}]}}}"#)
            .is_empty());
    }

    #[test]
    fn an_assistant_message_start_is_read_so_two_messages_are_two_paragraphs() {
        assert_eq!(Omp.parse_stream_line(r#"{"type":"message_start","message":{"role":"assistant","content":[]}}"#), vec![StreamItem::MessageStart]);
        assert!(Omp.parse_stream_line(r#"{"type":"message_start","message":{"role":"toolResult","content":[]}}"#).is_empty());
    }

    #[test]
    fn lines_omp_owns_but_klide_has_no_row_for_yield_nothing() {
        for line in [
            r#"{"type":"agent_start"}"#,
            r#"{"type":"turn_start"}"#,
            r#"{"type":"message_start","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}"#,
            r#"{"type":"message_end","message":{"role":"toolResult","toolCallId":"c","content":[]}}"#,
            "not json",
            "",
        ] {
            assert!(Omp.parse_stream_line(line).is_empty(), "{line}");
        }
        assert_eq!(Omp.parse_stream_line(r#"{"type":"agent_end","messages":[]}"#), vec![StreamItem::Finished { cost_usd: None, turns: None }]);
    }

    fn temp_home(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("klide-delegate-test-omp-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // A real (trimmed) omp session: session header, a model change, a user
    // message, and an assistant reply carrying usage + a tool_use.
    const FIXTURE: &str = concat!(
        r#"{"type":"session","version":3,"id":"019ecb77-cbe7-7000","timestamp":"2026-06-15T13:28:06.376Z","cwd":"/Users/x/proj"}"#,
        "\n",
        r#"{"type":"model_change","model":"claude-sonnet-4-6","timestamp":"2026-06-15T13:28:06.400Z"}"#,
        "\n",
        r#"{"type":"message","message":{"role":"user","content":[{"type":"text","text":"fix the login bug"}]}}"#,
        "\n",
        r#"{"type":"message","message":{"role":"assistant","model":"claude-sonnet-4-6","content":[{"type":"text","text":"On it."},{"type":"tool_use","name":"read","input":{"file_path":"/Users/x/proj/src/auth.rs"}}],"usage":{"input":100,"output":20,"cacheRead":9000,"cacheWrite":50,"cost":{"total":0.0025}}}}"#,
        "\n",
        r#"not json"#,
        "\n",
    );

    #[test]
    fn dispatch_and_resume_command_strings() {
        let dispatch = Omp.spawn_command(Some("fix the bug"), Some("opus"), None, None);
        assert_eq!(dispatch, "omp --model 'opus' 'fix the bug'");
        let resume = Omp.spawn_command(None, None, Some("019ecb77"), None);
        assert_eq!(resume, "omp --resume '019ecb77'");
    }

    #[test]
    fn only_file_commands_run_headless() {
        let line = r#"{"id":"klide-commands","type":"response","command":"get_available_commands","success":true,"data":{"commands":[
            {"name":"model","source":"builtin","description":"Show current model selection"},
            {"name":"skill:tdd","source":"skill","description":"Test first"},
            {"name":"init","source":"file","description":"Generate AGENTS.md for current codebase"},
            {"name":"review","source":"custom","description":"Launch interactive code review"}]}}"#;
        let got = parse_available_commands(line).unwrap();
        assert!(got.runs("init"));
        assert!(!got.runs("model") && !got.runs("skill:tdd") && !got.runs("review"));
        assert_eq!(got.descriptions.get("init").map(String::as_str), Some("Generate AGENTS.md for current codebase"));
        assert!(parse_available_commands(r#"{"type":"ready"}"#).is_none());
    }

    #[test]
    fn chat_args_run_headless_with_auto_approve() {
        let args = Omp.chat_args("/tmp/ws", "claude-sonnet-4-6").unwrap();
        assert_eq!(
            args.join(" "),
            "-p --model claude-sonnet-4-6 --auto-approve --mode text"
        );
    }

    #[test]
    fn parses_a_session_log() {
        let home = temp_home("parse");
        let p = home.join("2026-06-15T13-28-06_019ecb77.jsonl");
        std::fs::write(&p, FIXTURE).unwrap();
        let run = parse_run(&p).unwrap();
        assert_eq!(run.source, "omp");
        assert_eq!(run.id, "019ecb77-cbe7-7000"); // from the session line, not the filename
        assert_eq!(run.title, "fix the login bug");
        assert_eq!(run.model.as_deref(), Some("claude-sonnet-4-6"));
        assert_eq!(run.cwd.as_deref(), Some("/Users/x/proj"));
        assert_eq!(run.project.as_deref(), Some("proj"));
        assert_eq!(run.created_ms, 1781530086376); // ISO parsed to epoch ms
        assert_eq!(run.message_count, 2);
        assert_eq!(run.status, "running", "the assistant's tool request is still active");
        // input (100) + cacheWrite (50); cacheRead excluded. output = 20.
        assert_eq!(run.input_tokens, 150);
        assert_eq!(run.output_tokens, 20);
        // omp's own recorded cost wins over the price-table estimate.
        let c = run.cost_usd.expect("session recorded a cost");
        assert!((c - 0.0025).abs() < 1e-9, "got {c}");
        // One file touched via the tool_use block.
        assert_eq!(run.files_touched, 1);
    }

    #[test]
    fn local_model_run_falls_back_to_no_cost() {
        // An Ollama run logs cost.total = 0; with no price-table entry the run
        // shows no cost rather than a bogus zero.
        let home = temp_home("local");
        let p = home.join("s.jsonl");
        std::fs::write(
            &p,
            concat!(
                r#"{"type":"session","id":"s1","timestamp":"2026-06-15T13:28:06.376Z","cwd":"/proj"}"#, "\n",
                r#"{"type":"message","message":{"role":"assistant","model":"llama3.1:8b","content":[{"type":"text","text":"hi"}],"usage":{"input":10,"output":2,"cost":{"total":0}}}}"#, "\n",
            ),
        )
        .unwrap();
        let run = parse_run(&p).unwrap();
        assert_eq!(run.model.as_deref(), Some("llama3.1:8b"));
        assert!(run.cost_usd.is_none(), "local model has no cost");
        assert_eq!(run.status, "done", "plain assistant text completes the turn");
    }

    #[test]
    fn discovers_jsonl_under_encoded_cwd_dirs() {
        let home = temp_home("discover");
        let proj = home.join(".omp/agent/sessions/--Users-x-proj--");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::write(proj.join("a.jsonl"), FIXTURE).unwrap();
        std::fs::write(proj.join("session.json"), "x").unwrap();
        let found = Omp.discover_runs(&crate::delegate::home::test_env(&home));
        assert_eq!(found.len(), 1);
        assert!(found[0].key.ends_with("a.jsonl"));
    }

    #[test]
    fn read_run_keeps_the_back_and_forth_only() {
        let home = temp_home("read");
        let p = home.join("s.jsonl");
        std::fs::write(&p, FIXTURE).unwrap();
        let msgs = Omp.read_run(&crate::delegate::ProcessEnv, p.to_str().unwrap()).unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].role, "user");
        assert_eq!(msgs[0].text, "fix the login bug");
        assert_eq!(msgs[1].text, "On it.");
        assert_eq!(msgs[1].tools.len(), 1);
        assert_eq!(msgs[1].tools[0].name, "read");
    }
}
