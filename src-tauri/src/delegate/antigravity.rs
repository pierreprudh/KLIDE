use super::chat_stream::StreamItem;
use super::{shell_quote, AgentRun, ChatSpec, Delegate, Env, RunCandidate, RunMessage, RunParser};
use serde_json::Value;

/// Google's Antigravity CLI (`agy`, installed by
/// `curl -fsSL https://antigravity.google/cli/install.sh | bash` into
/// `~/.local/bin`). It signs in through the OS keyring / browser OAuth on
/// first run. Its TUI takes a first prompt with `-i`; a headless turn is
/// `-p <prompt>` and, with `--output-format stream-json`, reports itself as
/// one JSON object per line — `init` (carrying the `conversation_id`
/// `--conversation` continues), `step_update` (text deltas, tool calls and
/// their results), and a closing `result`
/// (<https://antigravity.google/docs/cli/headless>).
///
/// What it does not have yet, so Klide does not claim it: an on-disk
/// transcript format the docs describe (no Mission Control history, no
/// session import), and a per-run MCP config flag (no coordination tools —
/// writing `.agents/mcp_config.json` into the user's project would change it
/// for every Antigravity session there, not just Klide's).
pub struct Antigravity;

/// The CLI's own folder: `settings.json` (permissions, `modelProvider`) and
/// its MCP tool-schema cache live here.
fn cli_home(env: &dyn Env) -> Option<std::path::PathBuf> {
    super::home_dir(env).map(|home| home.join(".gemini").join("antigravity-cli"))
}

/// Read the prompt from stdin and hand it to `-p` as one argument, so no
/// prompt text is ever evaluated as shell code. `-p` comes last: it works
/// whether the CLI reads it as a flag before a positional prompt or as an
/// option carrying the prompt.
fn prompt_from_stdin(cli: String, args: Vec<String>) -> tokio::process::Command {
    let mut command = tokio::process::Command::new("sh");
    command
        .args(["-c", "prompt=$(cat); exec \"$@\" -p \"$prompt\"", "klide-agy"])
        .arg(cli)
        .args(args);
    command
}

fn picked(model: &str) -> Option<&str> {
    let model = model.trim();
    (!model.is_empty() && !model.eq_ignore_ascii_case(super::CLI_DEFAULT_MODEL)).then_some(model)
}

impl Delegate for Antigravity {
    fn id(&self) -> &'static str {
        "antigravity"
    }
    fn binary(&self) -> &'static str {
        "agy"
    }
    fn label(&self) -> &'static str {
        "Antigravity"
    }
    fn config_home(&self, env: &dyn Env) -> Option<std::path::PathBuf> {
        cli_home(env)
    }
    fn config_file(&self, env: &dyn Env) -> Option<std::path::PathBuf> {
        cli_home(env).map(|home| home.join("settings.json"))
    }
    /// The sign-in itself sits in the OS keyring; remote MCP servers' OAuth
    /// tokens are a plain file a contained command must never read.
    fn secret_files(&self, env: &dyn Env) -> Vec<std::path::PathBuf> {
        super::home_dir(env)
            .map(|home| vec![home.join(".gemini").join("antigravity").join("mcp_oauth_tokens.json")])
            .unwrap_or_default()
    }
    fn model_arg(&self, model: &str) -> String {
        format!(" --model {}", shell_quote(model))
    }
    fn resume_arg(&self, session: &str) -> String {
        format!(" --conversation {}", shell_quote(session))
    }
    /// The TUI's first message rides `-i` (`--prompt-interactive`): run it,
    /// then stay interactive.
    fn spawn_command(
        &self,
        task: Option<&str>,
        model: Option<&str>,
        resume: Option<&str>,
        _effort: Option<&str>,
    ) -> String {
        let resume = resume
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|id| self.resume_arg(id))
            .unwrap_or_default();
        let model = self.mission_model_arg(model);
        let task = task
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(|t| format!(" -i {}", shell_quote(t)))
            .unwrap_or_default();
        format!("agy{resume}{model}{task}")
    }
    /// One headless turn. Edits are accepted (nobody is there to answer a
    /// prompt); anything else needing approval is soft-denied by the CLI.
    fn mission_command(&self, task: Option<&str>, model: Option<&str>) -> Result<String, String> {
        let task = shell_quote(self.mission_task(task)?);
        let model = self.mission_model_arg(model);
        Ok(format!("agy --mode accept-edits --disable-slash-commands --output-format text{model} -p {task}"))
    }
    fn chat_args(&self, _cwd: &str, model: &str) -> Result<Vec<String>, String> {
        // Klide's prompt names its own `/goal` and `/plan`; agy expands a slash
        // command found anywhere in `-p` text, so a headless turn turns that off.
        let mut args: Vec<String> = ["--mode", "accept-edits", "--disable-slash-commands", "--output-format", "text"]
            .into_iter()
            .map(str::to_string)
            .collect();
        if let Some(model) = picked(model) {
            args.extend(["--model".into(), model.into()]);
        }
        Ok(args)
    }
    fn chat_invocation(&self, cwd: &str, model: &str) -> Result<tokio::process::Command, String> {
        let cli = crate::cli::resolve_command(self.binary())?;
        let mut command = prompt_from_stdin(cli, self.chat_args(cwd, model)?);
        command.envs(self.headless_env()).current_dir(cwd);
        Ok(command)
    }
    fn chat_stream_args(&self, cwd: &str, spec: &ChatSpec) -> Option<Vec<String>> {
        let mut args = self.chat_args(cwd, spec.model).ok()?;
        if let Some(i) = args.iter().position(|a| a == "text") {
            args[i] = "stream-json".into();
        }
        if let Some(session) = spec.resume.map(str::trim).filter(|s| !s.is_empty()) {
            args.extend(["--conversation".into(), session.into()]);
        }
        Some(args)
    }
    /// The default would start the binary bare and leave the prompt on stdin,
    /// which `agy -p` is not documented to read.
    fn chat_stream_invocation(
        &self,
        cwd: &str,
        spec: &ChatSpec,
    ) -> Option<Result<tokio::process::Command, String>> {
        let args = self.chat_stream_args(cwd, spec)?;
        Some(crate::cli::resolve_command(self.binary()).map(|cli| {
            let mut command = prompt_from_stdin(cli, args);
            command
                .current_dir(cwd)
                .envs(self.headless_env())
                .envs(self.chat_stream_env(spec));
            command
        }))
    }
    /// `--conversation <id>` continues the named conversation, so the runner
    /// may send just the newest message.
    fn resumes_sessions(&self) -> bool {
        true
    }
    /// Antigravity's dialect. `init` names the conversation. A `step_update`
    /// is one step of the turn: an `agent_response` step streams
    /// `text_delta`s, a `tool` step reports the call while `ACTIVE` and its
    /// output once `DONE` (one id, `step_index`, ties the two). `result`
    /// closes the turn with a status and usage. Unknown lines yield nothing.
    fn parse_stream_line(&self, line: &str) -> Vec<StreamItem> {
        let Ok(value) = serde_json::from_str::<Value>(line.trim()) else {
            return Vec::new();
        };
        match value.get("event").and_then(Value::as_str) {
            Some("init") => value
                .get("conversation_id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(|id| vec![StreamItem::Session(id.into())])
                .unwrap_or_default(),
            Some("step_update") => step_items(&value["step_update"]),
            Some("result") => result_items(&value["result"]),
            _ => Vec::new(),
        }
    }
    fn login_commands(&self) -> Vec<String> {
        vec!["agy".into()]
    }
    /// `agy models` lists models only for a signed-in CLI and otherwise says
    /// "Please sign in…" — the cheapest question that needs a real login. It
    /// asks Google's server, so it is bounded: a check that cannot finish says
    /// so rather than holding Settings open.
    fn check_auth(&self, command_path: &str) -> Result<(bool, String), String> {
        match agy_models(command_path)? {
            Some((ok, text)) => Ok(auth_from_models_output(ok, &text)),
            None => Ok((false, "Antigravity didn't answer the sign-in check in time.".into())),
        }
    }
    fn install_paths(&self, home: &str) -> Vec<String> {
        vec![format!("{home}/.local/bin/agy")]
    }
    /// Google's installer (it checks the download's SHA-512 against its
    /// manifest and puts `agy` in `~/.local/bin`), then `agy` by that path —
    /// a fresh install is not on the login shell's PATH yet — whose first run
    /// is the browser sign-in. `pipefail`: a failed download must not reach
    /// bash as an empty, successful script.
    fn install_command(&self) -> Option<String> {
        Some(
            "set -o pipefail; \
             if curl -fsSL https://antigravity.google/cli/install.sh | bash; then \
             \"$HOME/.local/bin/agy\"; \
             else printf '\\nThe install did not finish. Press Enter to close.'; read -r _; fi"
                .into(),
        )
    }
    fn update_args(&self) -> Option<&'static [&'static str]> {
        Some(&["update"])
    }
    // A standalone installer, not an npm package: no release feed to compare.
    fn release_package(&self) -> Option<&'static str> {
        None
    }
    fn supports_session_import(&self) -> bool {
        false
    }
    fn discover_runs(&self, _env: &dyn Env) -> Vec<RunCandidate> {
        Vec::new()
    }
    fn run_parser(&self, _env: &dyn Env) -> Box<dyn RunParser> {
        struct NoHistory;
        impl RunParser for NoHistory {
            fn parse(&self, _key: &str) -> Option<AgentRun> {
                None
            }
        }
        Box::new(NoHistory)
    }
    fn read_run(&self, _env: &dyn Env, _key: &str) -> Result<Vec<RunMessage>, String> {
        Err("Antigravity session history import is not supported yet.".into())
    }
}

/// `agy models`, bounded: it asks Google's server, so a call that cannot
/// finish in 15 s is killed and answers `None`. `Some((exit ok, stdout+stderr))`.
fn agy_models(command_path: &str) -> Result<Option<(bool, String)>, String> {
    let child = std::process::Command::new(command_path)
        .arg("models")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("Unable to run agy models: {e}"))?;
    let (tx, rx) = std::sync::mpsc::channel();
    let pid = child.id();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    let output = match rx.recv_timeout(std::time::Duration::from_secs(15)) {
        Ok(output) => output.map_err(|e| format!("Unable to run agy models: {e}"))?,
        Err(_) => {
            let _ = std::process::Command::new("kill").arg(pid.to_string()).status();
            return Ok(None);
        }
    };
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(Some((output.status.success(), text)))
}

/// The model ids `agy models` prints, one `id<TAB>label` row each, in agy's
/// order. A signed-out CLI prints no rows, so it lists nothing.
fn model_ids(text: &str) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for line in text.lines() {
        let Some((id, _label)) = line.split_once('\t') else { continue };
        let id = id.trim();
        if !id.is_empty() && !id.contains(char::is_whitespace) && !ids.iter().any(|seen| seen == id) {
            ids.push(id.to_string());
        }
    }
    ids
}

/// The picker's Antigravity models: the CLI's own default first (so a thread
/// on `default` keeps a row), then what `agy models` lists for this sign-in.
/// The answer is a network round-trip, so it is kept for ten minutes.
pub(crate) fn cached_models() -> Option<Vec<String>> {
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};
    static MEMO: OnceLock<Mutex<Option<(Instant, Vec<String>)>>> = OnceLock::new();
    let memo = MEMO.get_or_init(|| Mutex::new(None));
    if let Some((at, models)) = memo.lock().ok()?.as_ref() {
        if at.elapsed() < Duration::from_secs(600) {
            return Some(models.clone());
        }
    }
    let cli = crate::cli::resolve_command(Antigravity.binary()).ok()?;
    let (ok, text) = agy_models(&cli).ok()??;
    let ids = model_ids(&text);
    if !ok || ids.is_empty() {
        return None;
    }
    let mut models = vec![super::CLI_DEFAULT_MODEL.to_string()];
    models.extend(ids);
    *memo.lock().ok()? = Some((Instant::now(), models.clone()));
    Some(models)
}

fn auth_from_models_output(ok: bool, text: &str) -> (bool, String) {
    if ok && !text.to_lowercase().contains("sign in") {
        (true, "Signed in to Antigravity.".into())
    } else if text.to_lowercase().contains("sign in") {
        (false, "Not signed in. Log in to finish setting up Antigravity.".into())
    } else {
        let line = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("Unknown");
        (false, line.to_string())
    }
}

fn step_items(step: &Value) -> Vec<StreamItem> {
    let text = |key: &str| step.get(key).and_then(Value::as_str).filter(|s| !s.is_empty());
    // A step ends DONE, or ERROR when its tool failed or was denied (seen on
    // agy 1.5.22); either one settles the call the ACTIVE update opened.
    let state = text("state");
    let failed = matches!(state, Some("ERROR" | "CANCELED" | "CANCELLED"));
    let done = state == Some("DONE") || failed;
    let id = || {
        let conversation = text("conversation_id").unwrap_or("agy");
        match step.get("step_index") {
            Some(index) => format!("{conversation}:{index}"),
            None => format!("{conversation}:step"),
        }
    };
    match text("step_type") {
        Some("agent_response") => text("text_delta")
            .map(|t| vec![StreamItem::TextDelta(t.into())])
            .unwrap_or_default(),
        Some("tool") => {
            let info = &step["tool_info"];
            let name = info
                .get("name")
                .and_then(Value::as_str)
                .or_else(|| text("tool_name"))
                .unwrap_or("tool");
            if !done {
                return vec![StreamItem::ToolCall {
                    id: id(),
                    name: name.into(),
                    input: info.get("parameters").cloned().unwrap_or(Value::Null),
                }];
            }
            let error = info.get("error").filter(|e| !e.is_null());
            let content = match error {
                Some(e) => e
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| e.to_string()),
                None => match info.get("output") {
                    Some(Value::String(s)) => s.clone(),
                    Some(Value::Null) | None => String::new(),
                    Some(other) => other.to_string(),
                },
            };
            // The ACTIVE update already reported the call under this id.
            vec![StreamItem::ToolResult { id: id(), ok: error.is_none() && !failed, content }]
        }
        _ => Vec::new(),
    }
}

fn result_items(result: &Value) -> Vec<StreamItem> {
    let mut items = Vec::new();
    if let Some(id) = result.get("conversation_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        items.push(StreamItem::Session(id.into()));
    }
    let usage = &result["usage"];
    if let (Some(prompt), Some(completion)) = (
        usage.get("input_tokens").and_then(Value::as_u64),
        usage.get("output_tokens").and_then(Value::as_u64),
    ) {
        items.push(StreamItem::Usage {
            id: "antigravity-turn".into(),
            prompt,
            completion,
            cost: None,
            context_window: None,
        });
    }
    match result.get("status").and_then(Value::as_str) {
        Some("SUCCESS") | None => {}
        Some(status) => {
            let message = result
                .get("error")
                .and_then(|e| e.as_str().map(str::to_string).or_else(|| {
                    e.get("message").and_then(Value::as_str).map(str::to_string)
                }))
                .unwrap_or_else(|| format!("Antigravity ended the turn with status {status}"));
            items.push(StreamItem::Error(message));
        }
    }
    items.push(StreamItem::Finished {
        cost_usd: None,
        turns: result.get("num_turns").and_then(Value::as_i64),
    });
    items
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec<'a>(model: &'a str, resume: Option<&'a str>) -> ChatSpec<'a> {
        ChatSpec { model, effort: None, resume, mcp: None, allowed_commands: &[] }
    }

    #[test]
    fn launches_quote_the_prompt_and_honour_the_cli_default() {
        let nasty = "don't run $(touch /tmp/nope)";
        let mission = Antigravity.mission_command(Some(nasty), Some("default")).unwrap();
        assert!(!mission.contains("--model"));
        assert!(mission.contains(" --disable-slash-commands "));
        assert!(mission.ends_with(&format!("-p {}", shell_quote(nasty))));
        assert!(Antigravity.mission_command(None, None).is_err());
        assert_eq!(
            Antigravity.spawn_command(Some("hi"), Some("gemini-3.8-flash-medium"), Some("c1"), None),
            "agy --conversation 'c1' --model 'gemini-3.8-flash-medium' -i 'hi'"
        );
        assert_eq!(Antigravity.spawn_command(None, None, None, None), "agy");
    }

    #[test]
    fn a_structured_turn_streams_json_and_continues_its_conversation() {
        let args = Antigravity.chat_stream_args("/tmp", &spec("default", Some(" c-42 "))).unwrap();
        assert_eq!(
            args,
            ["--mode", "accept-edits", "--disable-slash-commands", "--output-format", "stream-json", "--conversation", "c-42"]
        );
        let args = Antigravity.chat_stream_args("/tmp", &spec("gemini-x", None)).unwrap();
        assert!(args.windows(2).any(|w| w == ["--model", "gemini-x"]));
        assert!(Antigravity.resumes_sessions());
    }

    #[test]
    fn the_prompt_reaches_agy_as_one_argument_never_as_shell() {
        let command = prompt_from_stdin("/bin/agy".into(), vec!["--mode".into(), "plan".into()]);
        let args: Vec<_> = command.as_std().get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(args[1], "prompt=$(cat); exec \"$@\" -p \"$prompt\"");
        assert_eq!(&args[2..], ["klide-agy", "/bin/agy", "--mode", "plan"]);
    }

    #[test]
    fn reads_the_documented_stream() {
        let lines = [
            r#"{"event":"init","conversation_id":"c1","init":{"cwd":"/p","tools":[],"permission_mode":"accept-edits"}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"c1","step_index":0,"state":"ACTIVE","step_type":"user_input"}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"c1","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hel"}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"c1","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"lo"}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"c1","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"path":"a.rs"}}}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"c1","step_index":3,"state":"DONE","step_type":"tool","tool_info":{"name":"run","parameters":{},"error":{"type":"denied","message":"needs approval"}}}}"#,
            r#"{"event":"result","result":{"conversation_id":"c1","status":"SUCCESS","response":"Hello","num_turns":2,"usage":{"input_tokens":120,"output_tokens":7}}}"#,
            "not json",
            r#"{"event":"something_new"}"#,
        ];
        let items: Vec<_> = lines.iter().flat_map(|l| Antigravity.parse_stream_line(l)).collect();
        assert_eq!(items[0], StreamItem::Session("c1".into()));
        assert_eq!(items[1], StreamItem::TextDelta("Hel".into()));
        assert_eq!(items[2], StreamItem::TextDelta("lo".into()));
        assert_eq!(
            items[3],
            StreamItem::ToolCall { id: "c1:2".into(), name: "read_file".into(), input: serde_json::json!({"path":"a.rs"}) }
        );
        assert!(matches!(&items[4], StreamItem::ToolResult { id, ok: false, content } if id == "c1:3" && content == "needs approval"));
        assert_eq!(items[5], StreamItem::Session("c1".into()));
        assert!(matches!(items[6], StreamItem::Usage { prompt: 120, completion: 7, .. }));
        assert_eq!(items[7], StreamItem::Finished { cost_usd: None, turns: Some(2) });
        assert_eq!(items.len(), 8);
    }

    #[test]
    fn a_denied_tool_settles_on_its_error_state() {
        // Captured from agy 1.5.22: a denied command ends ERROR, never DONE.
        let lines = [
            r#"{"event":"step_update","step_update":{"conversation_id":"c1","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"ls"}}}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"c1","step_index":2,"state":"ERROR","step_type":"tool","tool_name":"run_command","duration_seconds":0.17,"tool_info":{"name":"run_command","parameters":{"CommandLine":"ls"},"error":{"type":"TOOL_ERROR","message":"user denied permission to run command"}}}}"#,
        ];
        let items: Vec<_> = lines.iter().flat_map(|l| Antigravity.parse_stream_line(l)).collect();
        assert!(matches!(&items[0], StreamItem::ToolCall { id, name, .. } if id == "c1:2" && name == "run_command"));
        assert!(matches!(&items[1], StreamItem::ToolResult { id, ok: false, content }
            if id == "c1:2" && content == "user denied permission to run command"));
        assert_eq!(items.len(), 2);
    }

    #[test]
    fn models_are_read_from_agy_models_rows() {
        // Captured from agy 1.5.22.
        let out = "Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\ngemini-4-hydrogen-high\tdup\n";
        assert_eq!(model_ids(out), ["gemini-4-hydrogen-high", "gemini-4-hydrogen-low"]);
        let signed_out = "Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.";
        assert!(model_ids(signed_out).is_empty());
    }

    #[test]
    fn sign_in_is_read_from_agy_models() {
        let out = "Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.";
        assert!(!auth_from_models_output(false, out).0);
        assert!(!auth_from_models_output(true, out).0);
        assert!(auth_from_models_output(true, "gemini-3.8-flash-medium\n").0);
        assert_eq!(auth_from_models_output(false, "\nnetwork down\n"), (false, "network down".into()));
        let install = Antigravity.install_command().unwrap();
        assert!(install.starts_with("set -o pipefail;"));
        assert!(install.contains("https://antigravity.google/cli/install.sh | bash"));
        assert!(install.contains("\"$HOME/.local/bin/agy\""));
    }

    #[test]
    fn a_failed_turn_is_an_error_even_on_exit_zero() {
        let items = Antigravity.parse_stream_line(
            r#"{"event":"result","result":{"status":"ERROR","error":"authentication required"}}"#,
        );
        assert!(items.contains(&StreamItem::Error("authentication required".into())));
    }
}
