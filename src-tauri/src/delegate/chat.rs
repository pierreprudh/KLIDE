//! One-shot headless chat with a subscription delegate CLI.
//!
//! The AI panel's "subscription" providers (Claude Code, Codex, OpenCode, Omp)
//! don't stream over a wire API — they run the CLI once with the prompt on
//! stdin and read plain text back. Building the command is the adapter's job
//! (`Delegate::chat_invocation`); this module owns the rest — folding the
//! conversation into a prompt, running the process, and streaming its output.
//! Keeping it here means the whole one-shot-chat operation lives behind the
//! Delegate seam instead of being split across the lib.rs IPC glue.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::ipc::Channel;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command as TokioCommand;
use tokio::time::timeout;

use super::{ChatSpec, Delegate};
use crate::providers::{text_from_message, AiChatResponse, ObservedToolActivity, StreamChunk};

/// Hard ceiling for one headless delegate turn. See `run_cli_with_stdin`.
pub(super) const CHAT_TURN_CEILING: Duration = Duration::from_secs(30 * 60);

/// When a turn that reports itself line by line is given up on.
///
/// A prose turn says nothing until it is done, so the only thing that can end
/// a stuck one is a wall clock ([`CHAT_TURN_CEILING`]). A streaming turn says
/// what it is doing as it goes, so silence is the signal instead: it stops
/// after `quiet` with no line, however long it has been working. That is what
/// lets a long task on a Remote machine run while the Mac is closed. `ceiling`
/// is only a backstop for a CLI that never stops talking.
#[derive(Clone, Copy, Debug)]
pub(super) struct TurnLimits {
    pub quiet: Duration,
    pub ceiling: Duration,
}

impl TurnLimits {
    /// Quiet as long as a whole prose turn may take, so no turn is ended
    /// sooner than before; eight hours in all.
    pub(super) const STREAMING: TurnLimits = TurnLimits {
        quiet: CHAT_TURN_CEILING,
        ceiling: Duration::from_secs(8 * 60 * 60),
    };
}

/// "30 minutes", "8 hours" — how an error names a limit.
fn span(limit: Duration) -> String {
    let minutes = limit.as_secs() / 60;
    match minutes {
        m if m >= 60 && m % 60 == 0 => format!("{} hour{}", m / 60, if m == 60 { "" } else { "s" }),
        1 => "1 minute".to_string(),
        m if m >= 1 => format!("{m} minutes"),
        _ => format!("{} seconds", limit.as_secs()),
    }
}

/// The CLI session each conversation is talking to, keyed by run id + provider.
///
/// A headless turn used to be self-contained: spawn the CLI, paste the whole
/// transcript on stdin, read the answer, exit. That made every message a cold
/// start — the CLI re-read the entire conversation, kept none of its own
/// context or prompt cache between turns, and filed a separate run on disk each
/// time. Remembering the session id it reports lets the next turn continue it
/// (`claude --resume`, `opencode run -s`) and send only what is new.
///
/// In memory on purpose: losing it costs one cold turn, which is exactly the
/// old behaviour, whereas a stale id persisted across a restart would point at
/// a session the CLI may already have collected.
static SESSIONS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

/// What Klide's instructions looked like the last time a conversation's
/// delegate session saw them — a fingerprint of the system messages, keyed
/// like [`SESSIONS`]. A resumed turn sends only the newest user message, so a
/// system message that changed in between (Chat → Goal, a skill toggled, the
/// project rules edited) would otherwise never reach the session; comparing
/// the fingerprint is how a turn knows it has to deliver them again.
static INSTRUCTIONS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();

/// How often the person had rewound each conversation (`agent::past`) when
/// this process last ran it, keyed like [`SESSIONS`]. Its turns run in more
/// than one process, so the one that wrote the rewind cannot clear the
/// others' memory: each notices the count moved.
static REWINDS: OnceLock<Mutex<HashMap<String, usize>>> = OnceLock::new();

/// The CLI side of one conversation, as the Harness hands it to a turn.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct CliThread {
    /// The CLI session it was carried in from, if any
    /// (`StartRunRequest::delegate_session`).
    pub seed: Option<String>,
    /// Rewinds in its Transcript. A session from before the last one holds
    /// what the person removed and is never resumed.
    pub rewinds: usize,
}

fn sessions() -> &'static Mutex<HashMap<String, String>> {
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn instructions() -> &'static Mutex<HashMap<String, u64>> {
    INSTRUCTIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn remembered_instructions(key: &str) -> Option<u64> {
    instructions().lock().ok()?.get(key).copied()
}

fn remember_instructions(key: &str, fingerprint: u64) {
    if let Ok(mut map) = instructions().lock() {
        map.insert(key.to_string(), fingerprint);
    }
}

/// The system messages as one block — what a cold start folds into its prompt
/// and what a resumed session must be told again when it changes.
fn system_text(messages: &[serde_json::Value]) -> String {
    messages
        .iter()
        .filter(|m| m.get("role").and_then(|r| r.as_str()) == Some("system"))
        .map(text_from_message)
        .filter(|t| !t.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn instructions_fingerprint(system: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    system.trim().hash(&mut hasher);
    hasher.finish()
}

/// The instructions a *resumed* turn has to carry again: the current system
/// block when the session last saw a different one (or none Klide recorded).
/// `None` on a cold start — that path folds the whole conversation in — and
/// when nothing changed, which is the common turn.
fn stale_instructions(resumed: bool, key: Option<&str>, messages: &[serde_json::Value]) -> Option<String> {
    if !resumed {
        return None;
    }
    let system = system_text(messages);
    if system.is_empty() {
        return None;
    }
    let seen = key.and_then(remembered_instructions);
    (seen != Some(instructions_fingerprint(&system))).then_some(system)
}

/// Changed instructions ride the prompt, ahead of the message, and say what
/// they are — for every CLI, including the two with a system-prompt flag.
/// Claude Code records its system prompt on a session's first request and
/// reuses that snapshot on `--resume` (until compaction, or with
/// `--system-prompt-snapshot off`, a flag older CLIs reject), so a flag passed
/// on a resumed turn would be silently dropped. The prompt is the one channel
/// a resumed session is guaranteed to read; the cold start folds the system
/// block into the prompt the same way.
fn resumed_prompt_with_instructions(system: &str, latest: &str) -> String {
    format!(
        "Klide's instructions for this conversation have changed. Follow these from now on:\n\n{system}\n\n---\n\n{latest}"
    )
}

/// One conversation with one delegate. The provider is part of the key because
/// switching a thread from Claude Code to OpenCode must not hand OpenCode a
/// Claude session id.
fn session_key(run_id: &str, provider: &str) -> String {
    format!("{run_id}:{provider}")
}

fn remembered_session(key: &str) -> Option<String> {
    sessions().lock().ok()?.get(key).cloned()
}

fn remember_session(key: &str, session: &str) {
    if let Ok(mut map) = sessions().lock() {
        map.insert(key.to_string(), session.to_string());
    }
}

/// Start a conversation on a session the CLI already has (a `klide://resume`
/// or `open_cli_session` target) — unless this conversation has already run a
/// turn, whose reported id is newer than what it was opened with.
fn seed_session(key: &str, seed: &str) -> bool {
    let seed = seed.trim();
    if seed.is_empty() || remembered_session(key).is_some() {
        return false;
    }
    remember_session(key, seed);
    true
}

/// Adopt an already persisted import. The next resume needs this host's
/// instructions even when the native id matched the previous visit.
pub(crate) fn adopt_session(run_id: &str, provider: &str, session: &str) {
    let key = session_key(run_id, provider);
    forget_session(&key);
    remember_session(&key, session);
}

/// Forget the session this process remembers when the conversation was rewound
/// since. What the turns after the rewind recorded is still on disk.
fn keep_to_past(key: &str, rewinds: usize) {
    let seen = REWINDS
        .get_or_init(Default::default)
        .lock()
        .ok()
        .and_then(|mut map| map.insert(key.to_string(), rewinds));
    if seen.unwrap_or(0) != rewinds {
        forget_session(key);
    }
}

/// Put the session this turn continues where [`remembered_session`] finds it,
/// or leave none there: the turn then starts cold and carries the history.
fn settle_session(key: &str, run_id: &str, provider: &str, thread: Option<CliThread>, routed: bool) {
    // The person removed part of this conversation since: no session that
    // read it continues, the seed included.
    let mut seed = None;
    if let Some(thread) = thread {
        keep_to_past(key, thread.rewinds);
        seed = thread.seed.filter(|_| thread.rewinds == 0);
    }
    if routed {
        return;
    }
    // A conversation carried in from the CLI's own session starts *there*:
    // the seed is remembered like a session the CLI reported, but only when
    // nothing is remembered yet — once a turn has run, the CLI's newest id
    // (a fork, a compaction) outranks what the conversation was opened with.
    if let Some(seed) = seed {
        seed_session(key, &seed);
        // This conversation is that session's row now (`hosted_sessions`).
        super::hosted_sessions::record(provider, &seed);
    }
    // Nothing in memory after a restart, or on the machine a conversation
    // moved to: continue the session it last used (`run_sessions`).
    if remembered_session(key).is_none() {
        if let Some(session) = super::run_sessions::get(run_id, provider) {
            seed_session(key, &session);
        }
    }
}

fn forget_session(key: &str) {
    if let Ok(mut map) = sessions().lock() {
        map.remove(key);
    }
    // A new session has seen nothing; the cold start will fold it all in.
    if let Ok(mut map) = instructions().lock() {
        map.remove(key);
    }
}

/// Run one headless chat turn against a subscription delegate CLI: fold the
/// conversation into a prompt, spawn the adapter's chat invocation, stream its
/// output back, and wrap the result. The single entry the `ai_chat` dispatcher
/// calls for the subscription path.
pub async fn run_subscription_chat(
    adapter: &dyn Delegate,
    label: &str,
    model: String,
    effort: Option<String>,
    messages: Vec<serde_json::Value>,
    workspace_root: Option<String>,
    run_id: Option<String>,
    delegate_session: Option<CliThread>,
    allowed_commands: Vec<String>,
    native_permission_mode: Option<String>,
    mcp: Option<super::McpWiring>,
    on_chunk: &Channel<StreamChunk>,
) -> Result<AiChatResponse, String> {
    // Keep streamed reasoning in the authoritative completed message too;
    // otherwise the final fold would erase the live thinking display.
    let thinking = std::sync::Arc::new(Mutex::new(String::new()));
    let thinking_sink = thinking.clone();
    let usage = std::sync::Arc::new(Mutex::new(None));
    let usage_sink = usage.clone();
    let downstream = on_chunk.clone();
    let channel = Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(json) = body {
            let chunk: StreamChunk = serde_json::from_str(&json).map_err(|e| tauri::Error::Anyhow(e.into()))?;
            thinking_sink.lock().unwrap().push_str(&chunk.thinking);
            if let Some(reported) = &chunk.usage { *usage_sink.lock().unwrap() = Some(reported.clone()); }
            if chunk.content.is_empty() && chunk.thinking.is_empty() && chunk.observed.is_none() && chunk.title.is_none() { return Ok(()); }
            downstream.send(chunk)?;
        }
        Ok(())
    });
    let on_chunk = &channel;
    super::native_permissions::validate(adapter.id(), native_permission_mode.as_deref())?;
    let cwd = workspace_root.unwrap_or_else(|| ".".to_string());
    let configure = |command| {
        let mut command = super::native_permissions::configure(command, adapter.id(), native_permission_mode.as_deref())?;
        // On a Remote machine with GitHub access on: klide-bot, for this CLI only.
        let github = crate::machine_github::run_env(std::path::Path::new(&cwd), &|key| crate::machine_github::command_var(command.as_std(), true, key));
        command.envs(github);
        Ok::<_, String>(command)
    };
    // The "default" sentinel means "no model picked" — hand the adapter an
    // empty model so it omits its model flag and the CLI uses its own default.
    let model = model.trim();
    let model = if model.eq_ignore_ascii_case(super::CLI_DEFAULT_MODEL) {
        ""
    } else {
        model
    };
    let selected_model = crate::harness_source::with_effort(model, effort.as_deref())?;
    let model = selected_model.as_str();
    let routed_source = crate::harness_source::selection(model)?;
    if routed_source.is_some() {
        let (harness, selected, root) = (adapter.id().to_string(), model.to_string(), cwd.clone());
        tokio::task::spawn_blocking(move || crate::model_source_bridge::prepare(&harness, &selected, &root)).await
            .map_err(|_| "Could not prepare the intelligence source bridge.")??;
    }
    // Which conversation this turn belongs to. Without a run id there is
    // nothing to key a session on, so the turn stays a cold start.
    let run_id = run_id.filter(|id| !id.trim().is_empty());
    let key = run_id
        .clone()
        .map(|id| match &routed_source {
            Some(source) => format!("{}:{}:{}:{:?}", session_key(&id, adapter.id()), source.provider, source.model, source.effort),
            None => session_key(&id, adapter.id()),
        });
    if let (Some(k), Some(id)) = (key.as_deref(), run_id.as_deref()) {
        settle_session(k, id, adapter.id(), delegate_session, routed_source.is_some());
    }
    let base_spec = ChatSpec {
        model,
        effort: effort.as_deref(),
        resume: None,
        mcp: mcp.as_ref(),
        allowed_commands: &allowed_commands,
    };
    let uses_acp = adapter.uses_acp(&base_spec);
    let resumable = adapter.resumes_sessions() && (adapter.id() != "hermes" || uses_acp);
    // Resume only when this adapter actually honours the id — claiming to and
    // then ignoring it would silently drop every earlier turn, since a resuming
    // turn deliberately sends just the newest message.
    let resume = key
        .as_deref()
        .filter(|_| resumable)
        .and_then(remembered_session)
        // A resumed session already holds the history, so re-sending it would
        // say everything twice. Send what is new — and if there is no new user
        // message to send, fall back to the full fold rather than an empty turn.
        .filter(|_| !latest_user_message(&messages).is_empty() || messages.iter().rev().find(|m| m["role"] == "user").and_then(|m| m["images"].as_array()).is_some_and(|images| !images.is_empty()));
    // A `/` command the CLI said it runs goes out as typed even on a cold
    // start: folded under Klide's preamble it would reach the model as prose.
    let cli_command = super::cli_commands::leading_command(adapter.id(), &cwd, &latest_user_message(&messages));
    // What a command turn sends: the command as typed, or — for a CLI that
    // takes the name as a flag (`run_command_args`) — only its arguments.
    let command_message = cli_command.as_deref().map(|name| {
        let typed = latest_user_message(&messages);
        match adapter.run_command_args(name) {
            Some(_) => command_arguments(&typed).to_string(),
            None => typed,
        }
    });
    // Instructions that changed since this session last saw them go ahead of
    // the message. A `/` command turn carries them its own way
    // (`with_command_instructions`), and a cold start folds everything in.
    let stale = stale_instructions(resume.is_some(), key.as_deref(), &messages);
    let prompt = match (&resume, &command_message) {
        (_, Some(message)) => message.clone(),
        (Some(_), None) => {
            let turn = resumed_turn_text(&messages);
            match stale.as_deref() {
                Some(system) => resumed_prompt_with_instructions(system, &turn),
                None => turn,
            }
        }
        (None, None) => prompt_from_messages(&messages),
    };

    // Prefer the CLI's structured stream when it has one: the prose-only mode
    // reports an answer with no visible work behind it, and a delegate's work
    // is most of what the user wants to see.
    let spec = ChatSpec {
        resume: resume.as_deref(),
        ..base_spec
    };
    if adapter.id() == "hermes" && !uses_acp {
        // A legacy effort turn receives the full transcript. Its changes must
        // also reach the next ACP session rather than resume stale history.
        if let Some(key) = key.as_deref() { forget_session(key); }
    }
    let images = super::images::Images::stage(&messages, resume.is_some()).await?;
    // A `/` command goes out as typed; a note would become its arguments.
    let prompt = if cli_command.is_some() { prompt } else { images.with_prompt_note(adapter, prompt) };
    let content = if uses_acp {
        let emitted = AtomicBool::new(false);
        // No cold retry after an ACP prompt: tools may already have changed
        // files even if the transport failed before an event arrived.
        match super::hermes_acp::run(adapter, &spec, &cwd, native_permission_mode.as_deref(), prompt, key.as_deref(), &emitted, on_chunk).await {
            Ok(answer) => answer,
            Err(error) => {
                if let Some(key) = key.as_deref() { forget_session(key); }
                return Err(error);
            }
        }
    } else { match adapter.chat_stream_invocation(&cwd, &spec) {
        Some(command) => {
            let mut command = configure(command?)?;
            images.attach(adapter, &mut command);
            let emitted = AtomicBool::new(false);
            match run_stream_turn(
                adapter,
                &spec,
                with_command_instructions(command, adapter, cli_command.as_deref(), &messages),
                prompt,
                label,
                &cwd,
                key.as_deref(),
                &emitted,
                on_chunk,
            )
            .await
            {
                Ok(answer) => answer,
                // A remembered session the CLI no longer has fails the spawn,
                // and would keep failing every turn from here on. Forget it and
                // take the cold path once — but only while the failed attempt
                // said nothing, or the retry would repeat text already on screen.
                Err(err) if resume.is_some() && !emitted.load(Ordering::Relaxed) => {
                    if let Some(key) = key.as_deref() {
                        forget_session(key);
                    }
                    let _ = err;
                    let cold = ChatSpec { resume: None, ..spec };
                    let command = adapter
                        .chat_stream_invocation(&cwd, &cold)
                        .ok_or_else(|| format!("{label} has no structured mode"))??;
                    let mut command = configure(command)?;
                    let cold_images = super::images::Images::stage(&messages, false).await?;
                    cold_images.attach(adapter, &mut command);
                    run_stream_turn(
                        adapter,
                        &cold,
                        with_command_instructions(command, adapter, cli_command.as_deref(), &messages),
                        command_message.clone().unwrap_or_else(|| cold_images.with_prompt_note(adapter, prompt_from_messages(&messages))),
                        label,
                        &cwd,
                        key.as_deref(),
                        &emitted,
                        on_chunk,
                    )
                    .await?
                }
                Err(err) => return Err(err),
            }
        }
        None => {
            let mut command = configure(adapter.chat_invocation(&cwd, model)?)?;
            if adapter.id() == "hermes" {
                if let Some(level) = effort.as_deref().filter(|level| crate::harness_source::EFFORT_LEVELS.contains(level)) {
                    command.args(["--reasoning", level]);
                }
            }
            run_cli_with_stdin(
            super::contain::contain(
                with_command_instructions(command, adapter, cli_command.as_deref(), &messages),
                adapter,
                std::path::Path::new(&cwd),
            )?,
            prompt,
            label,
            on_chunk,
        )
            .await?
        }
    }};
    // The session has now seen the current instructions — whether folded into
    // a cold start, carried on this resumed turn, or unchanged since last time.
    if let Some(key) = key.as_deref() {
        remember_instructions(key, instructions_fingerprint(&system_text(&messages)));
    }
    let reported_usage = usage.lock().unwrap().clone();
    Ok(AiChatResponse {
        content,
        thinking: {
            let text = thinking.lock().unwrap().clone();
            (!text.is_empty()).then_some(text)
        },
        // Empty on purpose: a delegate has *already run* its tools. Reporting
        // them here would make the harness queue them for execution a second
        // time. They reach the UI as observed activity instead.
        tool_calls: Vec::new(),
        usage: reported_usage,
        stop_reason: None,
        answered_model: None,
    })
}

/// One structured turn: over the CLI's local server when it has one that
/// streams (`chat_server.rs`), on its stdout otherwise — and on its stdout as
/// well when that server could not be started, so a turn never fails for the
/// sake of arriving sooner.
#[allow(clippy::too_many_arguments)]
async fn run_stream_turn(
    adapter: &dyn Delegate,
    spec: &ChatSpec<'_>,
    mut command: TokioCommand,
    prompt: String,
    label: &str,
    cwd: &str,
    session_key: Option<&str>,
    emitted: &AtomicBool,
    on_chunk: &Channel<StreamChunk>,
) -> Result<String, String> {
    if let Some(server) = adapter.chat_server(spec) {
        match super::chat_server::run_via_server(
            adapter,
            server,
            &mut command,
            prompt.clone(),
            label,
            cwd,
            session_key,
            emitted,
            on_chunk,
        )
        .await
        {
            super::chat_server::ServerTurn::Ran(outcome) => return outcome,
            super::chat_server::ServerTurn::Unavailable(why) => {
                eprintln!("[klide] {label}: streaming server unavailable, using stdout ({why})");
            }
        }
    }
    run_cli_streaming(adapter, command, prompt, label, cwd, session_key, emitted, on_chunk, TurnLimits::STREAMING).await
}

/// Drive a CLI that reports itself line by line: prompt on stdin, one JSON
/// object per stdout line. Assistant prose is streamed as ordinary content;
/// tool calls and their results are streamed as *observed* activity, which the
/// harness forwards without ever dispatching or gating it.
///
/// The returned string is the assistant text only — the answer — so a saved
/// transcript reads as prose rather than as a mixture of prose and tool logs.
#[allow(clippy::too_many_arguments)]
async fn run_cli_streaming(
    adapter: &dyn Delegate,
    command: TokioCommand,
    prompt: String,
    label: &str,
    cwd: &str,
    session_key: Option<&str>,
    emitted: &AtomicBool,
    on_chunk: &Channel<StreamChunk>,
    limits: TurnLimits,
) -> Result<String, String> {
    let mut command = super::contain::contain(command, adapter, std::path::Path::new(cwd))?;
    command.stdin(Stdio::piped());
    command.stdout(Stdio::piped());
    command.stderr(Stdio::piped());

    let mut child = super::child::Child::spawn(&mut command)
        .map_err(|e| format!("Unable to start {label}: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(prompt.as_bytes())
            .await
            .map_err(|e| format!("Unable to write prompt to {label}: {e}"))?;
        // The CLI reads until EOF before it starts working, so the handle has to
        // drop here — holding it open deadlocks the turn.
        drop(stdin);
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| format!("Unable to capture {label} stdout"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| format!("Unable to capture {label} stderr"))?;

    let answer = timeout(limits.ceiling, async {
        let mut lines = BufReader::new(stdout).lines();
        let mut emitter = Emitter::new(adapter, cwd, session_key, emitted, on_chunk);
        loop {
            let line = timeout(limits.quiet, lines.next_line())
                .await
                .map_err(|_| format!("{label} stopped: nothing heard from it for {}", span(limits.quiet)))?
                .map_err(|e| format!("Unable to read {label} stdout: {e}"))?;
            let Some(line) = line else { break };
            for item in adapter.parse_stream_line(&line) {
                emitter.handle(item);
            }
        }

        let status = child
            .wait()
            .await
            .map_err(|e| format!("Unable to read {label} exit status: {e}"))?;
        if !status.success() {
            // Codex reports account/model failures on stdout and then exits
            // nonzero. Keep that actionable error instead of replacing it
            // with a bare exit code (stderr can be empty).
            if let Some(error) = emitter.error.take() {
                return Err(error);
            }
            // stderr is only read on failure: on the happy path it carries
            // warnings that would otherwise be pasted into the answer.
            let mut stderr_text = String::new();
            let mut stderr_lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = stderr_lines.next_line().await {
                stderr_text.push_str(&line);
                stderr_text.push('\n');
            }
            let stderr_text = stderr_text.trim().to_string();
            return Err(delegate_exit_error(label, status, &stderr_text));
        }
        emitter.finish()
    })
    .await
    .map_err(|_| format!("{label} timed out after {}", span(limits.ceiling)))??;

    Ok(answer)
}

/// Where a turn's [`StreamItem`]s go: text onto the answer and the channel,
/// tools as observed activity, the session id into memory. One copy, shared by
/// every transport — a CLI's own stdout and the local server that streams a
/// turn as it is written (`chat_server.rs`) — so both read the same on screen.
pub(super) struct Emitter<'a> {
    provider_id: &'static str,
    cwd: &'a str,
    session_key: Option<&'a str>,
    emitted: &'a AtomicBool,
    on_chunk: &'a Channel<StreamChunk>,
    /// The assistant text only — the answer — so a saved transcript reads as
    /// prose rather than as a mixture of prose and tool logs.
    answer: String,
    error: Option<String>,
    // With partial messages on, every block arrives twice: as deltas while
    // it is written, then again whole. Deltas win — they are what makes the
    // answer type out — so a completed block is dropped once any delta has
    // been seen. (The flag is per-adapter, so the whole-block path still has
    // to work for a CLI that streams no deltas.)
    saw_delta: bool,
    // How much of each named text part has already been streamed. OpenCode
    // reports text per part rather than as deltas, and a part that is still
    // growing may be re-sent whole; keeping the emitted length per id means
    // only the new suffix goes out either way — no duplicated answer if it
    // repeats, no lost text if it does not.
    emitted_parts: HashMap<String, usize>,
    usage_steps: HashMap<String, (u64, Option<f64>)>,
    // The newest step's prompt and the window the CLI reported, so a window
    // that arrives after the steps can be sent with the usage it measures.
    last_prompt: Option<u64>,
    window: Option<u64>,
    // The newest step's id, and each step's cached share of its prompt
    // (read, write): the gauge counts only the newest step's output, and a
    // priced run bills that prompt's cached part at cache rates.
    last_step: Option<String>,
    cache_split: HashMap<String, (u64, u64)>,
    // A new assistant message began after this one's prose, with no tool
    // call between them to split the rows: the next delta opens a paragraph.
    paragraph_due: bool,
    // Whether the last thing streamed was prose (a call resets it).
    prose_last: bool,
    // The last report sent for each sub-agent, keyed by call and item.
    subagents: HashMap<(String, Option<u32>), (super::chat_stream::SubagentStatus, Option<String>, Option<u64>, Option<u64>)>,
}

impl<'a> Emitter<'a> {
    pub(super) fn new(
        adapter: &dyn Delegate,
        cwd: &'a str,
        session_key: Option<&'a str>,
        emitted: &'a AtomicBool,
        on_chunk: &'a Channel<StreamChunk>,
    ) -> Self {
        Self {
            provider_id: adapter.id(),
            cwd,
            session_key,
            emitted,
            on_chunk,
            answer: String::new(),
            error: None,
            saw_delta: false,
            emitted_parts: HashMap::new(),
            usage_steps: HashMap::new(),
            last_prompt: None,
            window: None,
            last_step: None,
            cache_split: HashMap::new(),
            paragraph_due: false,
            prose_last: false,
            subagents: HashMap::new(),
        }
    }

    pub(super) fn finish(self) -> Result<String, String> {
        if let Some(error) = self.error {
            return Err(error);
        }
        Ok(self.answer.trim().to_string())
    }

    fn observe_call(&mut self, id: String, name: String, input: serde_json::Value, parent: Option<String>) {
        let summary = super::chat_stream::summarize_call(&name, &input);
        if parent.is_none() {
            self.prose_last = false;
        }
        self.emitted.store(true, Ordering::Relaxed);
        let _ = self.on_chunk.send(StreamChunk {
            observed: Some(ObservedToolActivity::Call {
                id,
                name,
                input,
                provider: self.provider_id.to_string(),
                summary,
                parent,
            }),
            ..Default::default()
        });
    }

    fn observe_result(&mut self, id: String, ok: bool, content: String, parent: Option<String>) {
        let _ = self.on_chunk.send(StreamChunk {
            observed: Some(ObservedToolActivity::Result { id, ok, content, parent }),
            ..Default::default()
        });
    }

    fn send_usage(&self, prompt: u64) {
        let completion = self.usage_steps.values().fold(0u64, |total, (tokens, _)| total.saturating_add(*tokens));
        let costs: Vec<f64> = self.usage_steps.values().filter_map(|(_, cost)| *cost).collect();
        let last = self.last_step.as_deref();
        // What the window holds once the turn settles: the newest call's whole
        // prompt plus that call's own output. Earlier steps' output is already
        // inside that prompt, so adding the turn's summed completion would
        // count it twice.
        let last_completion = last.and_then(|id| self.usage_steps.get(id)).map(|(tokens, _)| *tokens).unwrap_or(0);
        let split = last.and_then(|id| self.cache_split.get(id)).copied();
        let _ = self.on_chunk.send(StreamChunk {
            usage: Some(crate::providers::AiUsage {
                prompt_tokens: Some(prompt), completion_tokens: Some(completion),
                cost_usd: (!costs.is_empty()).then(|| costs.iter().sum()),
                context_window: self.window,
                context_tokens: Some(prompt.saturating_add(last_completion)),
                cache_read_tokens: split.map(|(read, _)| read),
                cache_write_tokens: split.map(|(_, write)| write),
                ..Default::default()
            }),
            ..Default::default()
        });
    }

    pub(super) fn handle(&mut self, item: super::chat_stream::StreamItem) {
        use super::chat_stream::StreamItem;
        match item {
            StreamItem::Usage { id, prompt, completion, cost, context_window } => {
                self.emitted.store(true, Ordering::Relaxed);
                self.usage_steps.insert(id.clone(), (completion, cost));
                self.last_step = Some(id);
                self.last_prompt = Some(prompt);
                if context_window.is_some() {
                    self.window = context_window;
                }
                self.send_usage(prompt);
            }
            // Arrives just before the `Usage` with the same id, which sends it.
            StreamItem::CacheSplit { id, read, write } => {
                self.cache_split.insert(id, (read, write));
            }
            StreamItem::ContextWindow(window) => {
                self.window = Some(window);
                if let Some(prompt) = self.last_prompt {
                    self.send_usage(prompt);
                }
            }
            StreamItem::Error(message) => {
                // A provider rejection is not a missing session: do not resend
                // the prompt through the cold-session retry path.
                self.emitted.store(true, Ordering::Relaxed);
                self.error = Some(message);
            }
            StreamItem::MessageStart => {
                self.paragraph_due = self.prose_last;
            }
            StreamItem::TextDelta(text) => {
                self.saw_delta = true;
                let text = if std::mem::take(&mut self.paragraph_due) && !self.answer.ends_with(char::is_whitespace) {
                    format!("\n\n{text}")
                } else {
                    text
                };
                self.prose_last = true;
                self.answer.push_str(&text);
                self.emitted.store(true, Ordering::Relaxed);
                let _ = self.on_chunk.send(StreamChunk::text(text));
            }
            StreamItem::TextPart { id, text } => {
                let already = self.emitted_parts.get(&id).copied().unwrap_or(0);
                // A part that shrank or was replaced is not a suffix of
                // what we sent; start it over rather than slicing at a
                // stale offset (which could also split a char boundary).
                let suffix = if text.len() > already && text.is_char_boundary(already) {
                    &text[already..]
                } else if already == 0 {
                    &text[..]
                } else {
                    ""
                };
                if !suffix.is_empty() {
                    self.answer.push_str(suffix);
                    self.emitted.store(true, Ordering::Relaxed);
                    let _ = self.on_chunk.send(StreamChunk::text(suffix.to_string()));
                }
                self.emitted_parts.insert(id, text.len());
            }
            StreamItem::ThinkingPart { id, text } => {
                let key = format!("thinking:{id}");
                let already = self.emitted_parts.get(&key).copied().unwrap_or(0);
                if text.len() > already && text.is_char_boundary(already) {
                    self.emitted.store(true, Ordering::Relaxed);
                    let _ = self.on_chunk.send(StreamChunk {
                        thinking: text[already..].to_string(),
                        ..Default::default()
                    });
                }
                self.emitted_parts.insert(key, text.len());
            }
            StreamItem::Text(text) if self.saw_delta => {
                // Already streamed, character for character.
                let _ = text;
            }
            StreamItem::Text(text) => {
                self.answer.push_str(&text);
                self.answer.push('\n');
                self.emitted.store(true, Ordering::Relaxed);
                let _ = self.on_chunk.send(StreamChunk::text(format!("{text}\n")));
            }
            StreamItem::ToolCall { id, name, input } => self.observe_call(id, name, input, None),
            StreamItem::ToolResult { id, ok, content } => self.observe_result(id, ok, content, None),
            StreamItem::Nested { parent, item } => match *item {
                StreamItem::ToolCall { id, name, input } => self.observe_call(id, name, input, Some(parent)),
                StreamItem::ToolResult { id, ok, content } => self.observe_result(id, ok, content, Some(parent)),
                // Dialects nest only tool work; anything else is not this
                // turn's to show.
                _ => {}
            },
            StreamItem::Subagent { id, status, activity, tokens, steps, item } => {
                // omp repeats every sub-agent's progress on each update of
                // its call; only a change is news.
                let report = (status, activity.clone(), tokens, steps);
                if self.subagents.get(&(id.clone(), item)) == Some(&report) {
                    return;
                }
                self.subagents.insert((id.clone(), item), report);
                let _ = self.on_chunk.send(StreamChunk {
                    observed: Some(ObservedToolActivity::Subagent { id, status, activity, tokens, steps, item }),
                    ..Default::default()
                });
            }
            // Remember what to continue next turn. Recorded even on a
            // turn that was itself a resume: a CLI may answer with a new
            // id (a fork, a compaction), and the newest one is the live
            // session.
            StreamItem::Session(session) => {
                if let Some(key) = self.session_key {
                    remember_session(key, &session);
                    super::hosted_sessions::record(self.provider_id, &session);
                    // Only the plain `<run>:<provider>` key: a routed source
                    // runs a different session of the same CLI.
                    if let Some(run) = key.strip_suffix(&format!(":{}", self.provider_id)) {
                        super::run_sessions::record(run, self.provider_id, &session);
                    }
                }
            }
            // The CLI's name for its session rides its own chunk; nothing
            // about the answer changes.
            StreamItem::Title(title) => {
                let _ = self.on_chunk.send(StreamChunk { title: Some(title), ..Default::default() });
            }
            // Every turn refreshes the composer's `/` menu for free.
            StreamItem::Commands(commands) => {
                super::cli_commands::remember(self.provider_id, self.cwd, commands);
            }
            // Cost is not shown here; the harness reports run cost. The
            // answer is over, though: say so, because a CLI that still holds
            // background work keeps running long after it.
            StreamItem::Finished { .. } => {
                let _ = self.on_chunk.send(StreamChunk {
                    observed: Some(ObservedToolActivity::TurnEnded),
                    ..Default::default()
                });
            }
        }
    }
}

/// A `/` command turn: native slash syntax stays on stdin while the system
/// block rides the CLI's own system-prompt flag, when it has one — including
/// the cold-session retry. (On a resumed Claude Code session that flag is
/// read only after compaction; see [`resumed_prompt_with_instructions`].)
fn with_command_instructions(
    mut command: TokioCommand,
    adapter: &dyn Delegate,
    cli_command: Option<&str>,
    messages: &[serde_json::Value],
) -> TokioCommand {
    let Some(name) = cli_command else { return command };
    if let Some(args) = adapter.run_command_args(name) {
        command.args(args);
    }
    if let Some(flag) = adapter.append_system_prompt_flag() {
        let system = system_text(messages);
        if !system.is_empty() {
            command.arg(flag).arg(system);
        }
    }
    command
}

/// `/review main --staged` → `main --staged`: what follows the command word.
fn command_arguments(message: &str) -> &str {
    let message = message.trim_start();
    message.split_once(char::is_whitespace).map(|(_, rest)| rest.trim()).unwrap_or("")
}

/// The newest user message, which is all a resumed session still needs — it
/// already holds everything before it.
///
/// It deliberately carries no system message. A system message that changed
/// since the session last saw it (Chat → Goal mid-conversation) is delivered
/// separately — see [`stale_instructions`] — so this stays the bare message.
fn latest_user_message(messages: &[serde_json::Value]) -> String {
    messages
        .iter()
        .rev()
        .find(|m| m.get("role").and_then(|r| r.as_str()) == Some("user"))
        .map(text_from_message)
        .unwrap_or_default()
        .trim()
        .to_string()
}

/// What a resumed session is sent: what Klide delivered at this turn
/// boundary (agent mail, a worker's report, a workspace-feed heads-up —
/// fenced user-role messages the loop set in front of the operator's), then
/// the operator's newest message. Sending only the newest message dropped
/// every delivery on the floor while the conversation showed it as read.
fn resumed_turn_text(messages: &[serde_json::Value]) -> String {
    let latest = latest_user_message(messages);
    let since_answer = messages
        .iter()
        .rposition(|m| m.get("role").and_then(|r| r.as_str()) == Some("assistant"))
        .map_or(0, |at| at + 1);
    let deliveries: Vec<String> = messages[since_answer..]
        .iter()
        .filter(|m| m.get("role").and_then(|r| r.as_str()) == Some("user"))
        .map(|m| text_from_message(m).trim().to_string())
        .filter(|text| text.starts_with(crate::agent::delivery::DELIVERED_MARKER) && *text != latest)
        .collect();
    if deliveries.is_empty() {
        return latest;
    }
    format!("{}\n\n{latest}", deliveries.join("\n\n"))
}

/// The first line of every prompt a cold headless turn folds — how a CLI's own
/// session log is recognised as one Klide drove (`AgentRun::klide_hosted`).
pub(crate) const KLIDE_PREAMBLE: &str = "You are running as a subscription CLI backend inside Klide.";

fn prompt_from_messages(messages: &[serde_json::Value]) -> String {
    let mut out = format!(
        "{KLIDE_PREAMBLE}\n\
         Answer the user's latest request using the conversation below. The system blocks are instructions for you, not content to reproduce. Do not append skill definitions or tool instructions to an ordinary answer.\n\
         Follow the active Klide mode described in the system message. In Work mode,\n\
         you may edit files directly in the current workspace; Klide will surface the\n\
         resulting file and git diffs after you finish. In Chat or Plan mode, do not\n\
         edit files unless the mode instructions explicitly allow it.\n\
         Your working folder is the current directory, and it may be a worktree of\n\
         the repository. Read and edit files only through paths inside it, relative\n\
         paths preferred. An absolute path in the conversation that points into\n\
         another checkout of the same repository means the same file here: rewrite\n\
         it to its place under the current directory. Touching anything outside it\n\
         stops the run for the user's approval.\n\n",
    );

    for message in messages {
        let role = message
            .get("role")
            .and_then(|role| role.as_str())
            .unwrap_or("message");
        if role == "tool" {
            continue;
        }
        let content = text_from_message(message);
        if content.trim().is_empty() {
            continue;
        }
        out.push_str(&format!("[{role}]\n{content}\n\n"));
    }
    out
}

async fn run_cli_with_stdin(
    mut command: TokioCommand,
    prompt: String,
    label: &str,
    on_chunk: &Channel<StreamChunk>,
) -> Result<String, String> {
    command.stdin(Stdio::piped());
    command.stdout(Stdio::piped());
    command.stderr(Stdio::piped());
    // Dropping a turn stops the CLI and its owned descendants before their
    // parentage is lost. Killing only the CLI would orphan its shell commands.

    let mut child = super::child::Child::spawn(&mut command)
        .map_err(|e| format!("Unable to start {label}: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(prompt.as_bytes())
            .await
            .map_err(|e| format!("Unable to write prompt to {label}: {e}"))?;
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| format!("Unable to capture {label} stdout"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| format!("Unable to capture {label} stderr"))?;

    // A backstop against a wedged CLI, not a work budget. Three minutes was
    // enough when this only answered questions; a delegate driving a Goal-mode
    // task in Focus routinely runs longer, and cutting it mid-edit leaves the
    // workspace half-written. Stop in the composer is the real control.
    let (status, stdout, stderr) = timeout(CHAT_TURN_CEILING, async {
        let mut stdout_lines = BufReader::new(stdout).lines();
        let mut stderr_lines = BufReader::new(stderr).lines();
        let mut stdout_done = false;
        let mut stderr_done = false;
        let mut stdout_text = String::new();
        let mut stderr_text = String::new();

        while !stdout_done || !stderr_done {
            tokio::select! {
                line = stdout_lines.next_line(), if !stdout_done => {
                    match line.map_err(|e| format!("Unable to read {label} stdout: {e}"))? {
                        Some(line) => {
                            stdout_text.push_str(&line);
                            stdout_text.push('\n');
                            let _ = on_chunk.send(StreamChunk::text(format!("{line}\n")));
                        }
                        None => stdout_done = true,
                    }
                }
                line = stderr_lines.next_line(), if !stderr_done => {
                    match line.map_err(|e| format!("Unable to read {label} stderr: {e}"))? {
                        Some(line) => {
                            // Collected for diagnostics, never streamed into the
                            // answer. A CLI's stderr is its chrome: OpenCode puts
                            // its banner, its `→ Read README.md` progress and the
                            // full stdout of every command it ran there, which
                            // arrived in the conversation as a wall of
                            // "stderr: total 720 / drwxr-xr-x@ …". The answer is
                            // on stdout; this is only shown if the turn fails.
                            stderr_text.push_str(&line);
                            stderr_text.push('\n');
                        }
                        None => stderr_done = true,
                    }
                }
            }
        }

        let status = child
            .wait()
            .await
            .map_err(|e| format!("Unable to read {label} exit status: {e}"))?;
        Ok::<_, String>((
            status,
            stdout_text.trim().to_string(),
            stderr_text.trim().to_string(),
        ))
    })
    .await
    .map_err(|_| {
        format!(
            "{label} timed out after {} minutes",
            CHAT_TURN_CEILING.as_secs() / 60
        )
    })??;

    if status.success() {
        Ok(if stdout.is_empty() { stderr } else { stdout })
    } else {
        Err(delegate_exit_error(label, status, &stderr))
    }
}

fn delegate_exit_error(label: &str, status: std::process::ExitStatus, stderr: &str) -> String {
    if label == "Vibe" && stderr.lines().any(|line| {
        line.trim() == "Error: Missing MISTRAL_API_KEY environment variable for mistral provider"
    }) {
        return "Vibe couldn't find a Mistral credential. Sign in to the Vibe CLI or configure MISTRAL_API_KEY on the machine running this task, then retry.".to_string();
    }
    if stderr.is_empty() {
        format!("{label} exited with {status}")
    } else {
        format!("{label} exited with {status}: {stderr}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    async fn cancelled_turn_stops_detached_command(streaming: bool) {
        struct Fixture {
            path: std::path::PathBuf,
            pids: Vec<i32>,
        }
        impl Drop for Fixture {
            fn drop(&mut self) {
                for &pid in &self.pids {
                    // SAFETY: this is the detached process created by this test.
                    unsafe {
                        libc::kill(pid, libc::SIGKILL);
                    }
                }
                let _ = std::fs::remove_file(&self.path);
            }
        }
        let mut fixture = Fixture {
            path: std::env::temp_dir().join(format!(
                "klide-stop-descendant-{}-{streaming}",
                std::process::id()
            )),
            pids: Vec::new(),
        };
        let _ = std::fs::remove_file(&fixture.path);
        let mut command = TokioCommand::new("/usr/bin/perl");
        command
            .args([
                "-MPOSIX=setsid",
                "-e",
                r#"
            my $child = fork(); die "fork" unless defined $child;
            if ($child == 0) {
                setsid() >= 0 or die "setsid";
                my $grandchild = fork(); die "fork" unless defined $grandchild;
                if ($grandchild == 0) { sleep 60; exit 0; }
                open(my $pid, '>', $ARGV[0]) or die "pid file";
                print $pid "$$ $grandchild"; close($pid);
                sleep 60; exit 0;
            }
            sleep 60;
        "#,
            ])
            .arg(&fixture.path);
        let mut unrelated = TokioCommand::new("/bin/sleep")
            .arg("60")
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let turn = tokio::spawn(async move {
            let channel = Channel::new(|_| Ok(()));
            if streaming {
                run_cli_streaming(
                    &super::super::ClaudeCode,
                    command,
                    String::new(),
                    "fixture",
                    ".",
                    None,
                    &AtomicBool::new(false),
                    &channel,
                    TurnLimits::STREAMING,
                )
                .await
            } else {
                run_cli_with_stdin(command, String::new(), "fixture", &channel).await
            }
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(text) = std::fs::read_to_string(&fixture.path) {
                    if let Ok(pids) = text
                        .split_whitespace()
                        .map(str::parse::<i32>)
                        .collect::<Result<Vec<_>, _>>()
                    {
                        if pids.len() == 2 {
                            fixture.pids = pids;
                            break;
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fixture must launch its detached child");
        turn.abort();
        assert!(turn.await.unwrap_err().is_cancelled());
        let stopped = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let mut all_stopped = true;
                for pid in &fixture.pids {
                    let output = std::process::Command::new("/bin/ps")
                        .args(["-o", "stat=", "-p", &pid.to_string()])
                        .output()
                        .unwrap();
                    let state = String::from_utf8_lossy(&output.stdout);
                    all_stopped &= state.trim().is_empty() || state.trim().starts_with('Z');
                }
                if all_stopped {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        assert!(
            stopped.is_ok(),
            "Stop left detached commands {:?} running",
            fixture.pids
        );
        assert!(
            unrelated.try_wait().unwrap().is_none(),
            "Stop must leave unrelated processes running"
        );
        unrelated.kill().await.unwrap();
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn cancelling_plain_turn_stops_detached_command() {
        cancelled_turn_stops_detached_command(false).await;
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn cancelling_streaming_turn_stops_detached_command() {
        cancelled_turn_stops_detached_command(true).await;
    }

    fn msg(role: &str, text: &str) -> serde_json::Value {
        serde_json::json!({ "role": role, "content": text })
    }

    // Dogfood: a worktree Run edited the main checkout's absolute path from
    // pasted git status, and every edit stopped for approval.
    #[test]
    fn a_cold_turn_keeps_the_cli_inside_its_working_folder() {
        let prompt = prompt_from_messages(&[msg("user", "fix it")]);
        assert!(prompt.starts_with(KLIDE_PREAMBLE));
        assert!(prompt.contains("rewrite\nit to its place under the current directory"), "{prompt}");
    }

    #[test]
    fn a_cli_that_takes_the_command_as_a_flag_gets_the_name_there() {
        let messages = vec![msg("user", "/review main --staged")];
        let command = with_command_instructions(TokioCommand::new("opencode"), &super::super::OpenCode, Some("review"), &messages);
        let args: Vec<_> = command.as_std().get_args().map(|s| s.to_string_lossy().into_owned()).collect();
        assert_eq!(args, ["--command", "review"]);
        assert_eq!(command_arguments("/review main --staged"), "main --staged");
        assert_eq!(command_arguments("/init"), "");
    }

    #[test]
    fn native_commands_keep_mode_instructions_outside_the_command_text() {
        let messages = vec![
            msg("system", "PLAN MODE: do not edit files."),
            msg("system", "Use the project rules."),
            msg("user", "/init"),
        ];
        for resume in [None, Some("session")] {
            let mut command = TokioCommand::new("claude");
            if let Some(id) = resume { command.arg("--resume").arg(id); }
            let command = with_command_instructions(command, &super::super::ClaudeCode, Some("init"), &messages);
            let args: Vec<_> = command.as_std().get_args().map(|s| s.to_string_lossy().into_owned()).collect();
            assert_eq!(&args[args.len()-2..], &["--append-system-prompt", "PLAN MODE: do not edit files.\n\nUse the project rules."]);
            assert_eq!(latest_user_message(&messages), "/init");
        }
        let other = with_command_instructions(TokioCommand::new("codex"), &super::super::Codex, Some("init"), &messages);
        assert_eq!(other.as_std().get_args().count(), 0);
    }

    #[test]
    fn a_resumed_turn_sends_only_the_newest_user_message() {
        let messages = vec![
            msg("system", "You are in Goal mode."),
            msg("user", "first ask"),
            msg("assistant", "first answer"),
            msg("user", "second ask"),
        ];
        assert_eq!(latest_user_message(&messages), "second ask");
        // The cold path still carries everything, so a fresh session is not
        // handed a conversation with no history.
        let full = prompt_from_messages(&messages);
        assert!(full.contains("first ask"));
        assert!(full.contains("second ask"));
    }

    #[test]
    fn no_user_message_means_nothing_to_resume_with() {
        // Empty rather than the assistant's last turn — the caller reads this
        // as "fall back to the full fold", never as a prompt to send.
        assert_eq!(latest_user_message(&[msg("assistant", "hi")]), "");
        assert_eq!(latest_user_message(&[]), "");
    }

    #[test]
    fn a_resumed_turn_carries_what_was_delivered_in_front_of_it() {
        let msg = |role: &str, content: &str| serde_json::json!({ "role": role, "content": content });
        let messages = vec![
            msg("user", "[Delivered] old news"),
            msg("assistant", "noted"),
            msg("user", "[Delivered] Delivered at this turn boundary.\n\n<<f [workspace feed]\n⚠ Kit also edited `a.md`\nf>>"),
            msg("user", "keep going"),
        ];
        let text = resumed_turn_text(&messages);
        assert!(text.starts_with("[Delivered] Delivered at this turn boundary."), "{text}");
        assert!(text.ends_with("\n\nkeep going"), "{text}");
        assert!(!text.contains("old news"), "the session already holds earlier turns: {text}");
        assert_eq!(resumed_turn_text(&messages[..2]), "[Delivered] old news", "nothing new: just the message");
        assert_eq!(resumed_turn_text(&[msg("assistant", "hi"), msg("user", "plain")]), "plain");
        assert_eq!(latest_user_message(&[msg("user", "   ")]), "");
    }

    #[test]
    fn a_seed_starts_the_session_but_never_outranks_one_the_cli_reported() {
        let key = session_key("seeded-run", "claude-code");
        assert!(!seed_session(&key, "  "), "an empty seed is no seed");
        assert!(seed_session(&key, "cli-session-1"));
        assert_eq!(remembered_session(&key).as_deref(), Some("cli-session-1"));
        // The same seed arrives on every turn of the conversation; after the
        // CLI answered with a fork, the fork is the live session.
        remember_session(&key, "cli-session-1-fork");
        assert!(!seed_session(&key, "cli-session-1"));
        assert_eq!(remembered_session(&key).as_deref(), Some("cli-session-1-fork"));
        forget_session(&key);
    }

    /// Retry, Edit or Delete removed part of the conversation: every session
    /// that read it is out, in this process's memory, on disk and in the seed.
    #[test]
    fn a_rewound_conversation_does_not_resume_the_session_that_read_it() {
        let dir = std::env::temp_dir().join(crate::agent::transcripts::run_id());
        super::super::run_sessions::use_test_dir(Some(dir.clone()));
        let run = crate::agent::transcripts::run_id();
        let turn = |key: &str, rewinds, seed: Option<&str>, routed| {
            settle_session(key, &run, "claude-code", Some(CliThread { seed: seed.map(str::to_string), rewinds }), routed);
            remembered_session(key)
        };
        let key = session_key(&run, "claude-code");
        assert_eq!(turn(&key, 0, None, false), None);
        remember_session(&key, "first");
        super::super::run_sessions::record(&run, "claude-code", "first");
        assert_eq!(turn(&key, 0, None, false).as_deref(), Some("first"));

        // Admission forgot the record; this process still remembers "first".
        super::super::run_sessions::forget(&run).unwrap();
        assert_eq!(turn(&key, 1, Some("carried-in"), false), None);
        // The new session continues as any other, until the next rewind.
        remember_session(&key, "second");
        super::super::run_sessions::record(&run, "claude-code", "second");
        assert_eq!(turn(&key, 1, None, false).as_deref(), Some("second"));
        // Another process ran the turns since: its record is the live one.
        super::super::run_sessions::forget(&run).unwrap();
        super::super::run_sessions::record(&run, "claude-code", "third");
        assert_eq!(turn(&key, 2, None, false).as_deref(), Some("third"));

        // A routed source has no record, only this memory.
        let routed = format!("{key}:openai:m:None");
        remember_session(&routed, "bridge");
        assert_eq!(turn(&routed, 0, None, true).as_deref(), Some("bridge"));
        assert_eq!(turn(&routed, 1, None, true), None);
        // A call that is no turn of the conversation leaves its session alone.
        settle_session(&key, &run, "claude-code", None, false);
        assert_eq!(remembered_session(&key).as_deref(), Some("third"));
        super::super::run_sessions::forget(&run).unwrap();
        super::super::run_sessions::forget(&run).unwrap();
        super::super::run_sessions::use_test_dir(None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn sessions_are_remembered_per_conversation_and_provider() {
        let a = session_key("run-1", "claude-code");
        let b = session_key("run-1", "opencode");
        let c = session_key("run-2", "claude-code");
        remember_session(&a, "sess-a");
        remember_session(&b, "sess-b");
        // Switching a thread's provider must not hand the new CLI the old
        // CLI's session id, and two conversations must not share one session.
        assert_eq!(remembered_session(&a).as_deref(), Some("sess-a"));
        assert_eq!(remembered_session(&b).as_deref(), Some("sess-b"));
        assert_eq!(remembered_session(&c), None);

        // A session the CLI no longer has is forgotten, so the next turn is a
        // cold start rather than a permanent failure.
        forget_session(&a);
        assert_eq!(remembered_session(&a), None);
    }

    #[test]
    fn returning_to_the_same_host_refreshes_the_native_prompt() {
        let run = "returning-to-host";
        let key = session_key(run, "codex");
        let system = "Current execution location: remote";
        let messages = [msg("system", system), msg("user", "Where are we?")];
        remember_session(&key, "same-id");
        remember_instructions(&key, instructions_fingerprint(system));
        assert_eq!(stale_instructions(true, Some(&key), &messages), None);
        adopt_session(run, "codex", "same-id");
        assert_eq!(remembered_session(&key).as_deref(), Some("same-id"));
        assert_eq!(stale_instructions(true, Some(&key), &messages).as_deref(), Some(system));
        forget_session(&key);
    }

    #[test]
    fn a_resumed_turn_carries_instructions_only_when_they_changed() {
        let key = session_key("run-mode", "claude-code");
        let chat = vec![msg("system", "CHAT MODE: answer, do not edit."), msg("user", "hi")];
        let goal = vec![msg("system", "GOAL MODE: edit files directly."), msg("user", "now do it")];
        // A cold start folds everything in; nothing is stale.
        assert_eq!(stale_instructions(false, Some(&key), &goal), None);
        // The first resumed turn after a cold start that recorded nothing
        // still sends them: better said twice than never.
        assert_eq!(stale_instructions(true, Some(&key), &chat).as_deref(), Some("CHAT MODE: answer, do not edit."));
        remember_instructions(&key, instructions_fingerprint(&system_text(&chat)));
        // Same instructions: the common turn sends only the message.
        assert_eq!(stale_instructions(true, Some(&key), &chat), None);
        // Chat → Goal mid-conversation: the session must hear it.
        assert_eq!(stale_instructions(true, Some(&key), &goal).as_deref(), Some("GOAL MODE: edit files directly."));
        // Whitespace alone is not a change.
        let padded = vec![msg("system", "  CHAT MODE: answer, do not edit.\n"), msg("user", "hi")];
        assert_eq!(stale_instructions(true, Some(&key), &padded), None);
        // Forgetting the session forgets what it saw.
        forget_session(&key);
        assert_eq!(remembered_instructions(&key), None);
        // No system message at all: nothing to carry.
        assert_eq!(stale_instructions(true, Some(&key), &[msg("user", "hi")]), None);
    }

    #[test]
    fn changed_instructions_ride_the_prompt_ahead_of_the_message() {
        let prompt = resumed_prompt_with_instructions("GOAL MODE: edit files directly.", "now do it");
        assert!(prompt.starts_with("Klide's instructions for this conversation have changed."));
        assert!(prompt.contains("GOAL MODE: edit files directly.\n\n---\n\nnow do it"));
        // Not on argv: an ordinary resumed turn adds no system flag, because
        // Claude Code would ignore one on a resumed session.
        let goal = vec![msg("system", "GOAL MODE: edit files directly."), msg("user", "now do it")];
        let command = with_command_instructions(TokioCommand::new("claude"), &super::super::ClaudeCode, None, &goal);
        assert_eq!(command.as_std().get_args().count(), 0);
    }

    #[test]
    fn opencode_usage_replays_do_not_double_count_completion() {
        let emitted = AtomicBool::new(false);
        let chunks = std::sync::Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
        let sink = chunks.clone();
        let channel = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                sink.lock().unwrap().push(serde_json::from_str(&json).unwrap());
            }
            Ok(())
        });
        let mut emitter = Emitter::new(&super::super::opencode::OpenCode, "/tmp", None, &emitted, &channel);
        for _ in 0..2 {
            for (id, prompt, completion, cost) in [("first", 10, 5, 0.1), ("last", 20, 8, 0.2)] {
                emitter.handle(super::super::chat_stream::StreamItem::Usage {
                    id: id.into(), prompt, completion, cost: Some(cost), context_window: Some(1_000_000),
                });
            }
        }
        let chunks = chunks.lock().unwrap();
        let usage = &chunks.last().unwrap()["usage"];
        assert_eq!(usage["promptTokens"], 20);
        assert_eq!(usage["completionTokens"], 13);
        assert_eq!(usage["contextWindow"], 1_000_000);
        assert!((usage["costUsd"].as_f64().unwrap() - 0.3).abs() < 1e-9);
        assert!(emitted.load(Ordering::Relaxed));
        assert_eq!(emitter.finish().unwrap(), "");
    }

    #[test]
    fn a_finished_answer_is_reported_while_the_cli_keeps_running() {
        // Claude Code writes `result` when its answer ends, then stays up
        // while a background shell it started is still working. The panel
        // needs to know the answer is over, not only that the process lives.
        use super::super::chat_stream::StreamItem;
        let emitted = AtomicBool::new(false);
        let chunks = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = chunks.clone();
        let channel = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                sink.lock().unwrap().push(json);
            }
            Ok(())
        });
        let mut emitter = Emitter::new(&super::super::ClaudeCode, "/tmp", None, &emitted, &channel);
        emitter.handle(StreamItem::Finished { cost_usd: None, turns: Some(2) });
        let chunks = chunks.lock().unwrap();
        assert_eq!(chunks.len(), 1);
        assert!(chunks[0].contains("turnEnded") || chunks[0].contains("TurnEnded"), "{}", chunks[0]);
    }

    #[test]
    fn two_messages_of_prose_in_a_row_are_two_paragraphs() {
        // Seen 2026-10-28: "…once all three report back.The CONTEXT.md agent
        // has finished." — the CLI's second message, after a background
        // sub-agent woke it, ran straight on from the first.
        use super::super::chat_stream::StreamItem;
        let emitted = AtomicBool::new(false);
        let channel = Channel::new(|_| Ok(()));
        let mut emitter = Emitter::new(&super::super::ClaudeCode, "/tmp", None, &emitted, &channel);
        emitter.handle(StreamItem::MessageStart);
        emitter.handle(StreamItem::TextDelta("Three agents are running.".into()));
        emitter.handle(StreamItem::MessageStart);
        emitter.handle(StreamItem::TextDelta("The CONTEXT.md agent has finished.".into()));
        // A call between them already splits the rows: no paragraph added.
        emitter.handle(StreamItem::ToolCall { id: "t".into(), name: "Read".into(), input: serde_json::json!({}) });
        emitter.handle(StreamItem::MessageStart);
        emitter.handle(StreamItem::TextDelta(" Done.".into()));
        assert_eq!(
            emitter.finish().unwrap(),
            "Three agents are running.\n\nThe CONTEXT.md agent has finished. Done."
        );
    }

    #[test]
    fn a_sub_agent_report_repeated_unchanged_is_sent_once() {
        // omp re-sends every sub-agent's progress on each update of its call.
        use super::super::chat_stream::{StreamItem, SubagentStatus};
        let sent = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = sent.clone();
        let emitted = AtomicBool::new(false);
        let channel = Channel::new(move |_| {
            counter.fetch_add(1, Ordering::Relaxed);
            Ok(())
        });
        let mut emitter = Emitter::new(&super::super::omp::Omp, "/tmp", None, &emitted, &channel);
        let report = |status, item| StreamItem::Subagent { id: "t".into(), status, activity: None, tokens: None, steps: None, item: Some(item) };
        emitter.handle(report(SubagentStatus::Running, 0));
        emitter.handle(report(SubagentStatus::Running, 1));
        emitter.handle(report(SubagentStatus::Running, 0));
        emitter.handle(report(SubagentStatus::Running, 1));
        emitter.handle(report(SubagentStatus::Completed, 0));
        assert_eq!(sent.load(Ordering::Relaxed), 3);
    }

    #[test]
    fn provider_failure_is_not_an_empty_success_or_a_cold_retry() {
        let emitted = AtomicBool::new(false);
        let channel = Channel::new(|_| Ok(()));
        let mut emitter = Emitter::new(&super::super::opencode::OpenCode, "/tmp", None, &emitted, &channel);
        emitter.handle(super::super::chat_stream::StreamItem::Error("Global regions required".into()));
        assert!(emitted.load(Ordering::Relaxed));
        assert_eq!(emitter.finish(), Err("Global regions required".into()));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn nonzero_cli_exit_preserves_the_structured_provider_error() {
        let mut command = TokioCommand::new("/bin/sh");
        command.args(["-c", "cat >/dev/null; printf '%s\\n' '{\"type\":\"turn.failed\",\"error\":{\"message\":\"The selected model is not supported with this account.\"}}'; exit 1"]);
        let emitted = AtomicBool::new(false);
        let channel = Channel::new(|_| Ok(()));
        let result = run_cli_streaming(&super::super::Codex, command, "test".into(), "Codex", "/tmp", None, &emitted, &channel, TurnLimits::STREAMING).await;
        assert_eq!(result, Err("The selected model is not supported with this account.".into()));
        assert!(emitted.load(Ordering::Relaxed), "a provider rejection must prevent a cold retry");
    }

    /// A line every 400 ms for 2.4 s, then a final answer. Under limits of
    /// 1.2 s quiet / 20 s in all it outlives the quiet window twice over, so it
    /// only finishes if each line resets it. Each gap leaves 800 ms of slack:
    /// a busy CI runner overran the old 200 ms.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_streaming_turn_that_keeps_reporting_outlives_the_quiet_limit() {
        let mut command = TokioCommand::new("/bin/sh");
        command.args(["-c", "cat >/dev/null; for i in 1 2 3 4 5 6; do printf '%s\\n' '{\"type\":\"item.started\",\"item\":{}}'; sleep 0.4; done; printf '%s\\n' '{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"done\"}}'"]);
        let channel = Channel::new(|_| Ok(()));
        let limits = TurnLimits { quiet: Duration::from_millis(1200), ceiling: Duration::from_secs(20) };
        let result = run_cli_streaming(&super::super::Codex, command, "test".into(), "Codex", "/tmp", None, &AtomicBool::new(false), &channel, limits).await;
        assert_eq!(result, Ok("done".to_string()));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_streaming_turn_that_goes_quiet_is_stopped_and_says_why() {
        let mut command = TokioCommand::new("/bin/sh");
        command.args(["-c", "cat >/dev/null; printf '%s\\n' '{\"type\":\"item.started\",\"item\":{}}'; sleep 30"]);
        let channel = Channel::new(|_| Ok(()));
        let limits = TurnLimits { quiet: Duration::from_millis(300), ceiling: Duration::from_secs(20) };
        let started = std::time::Instant::now();
        let result = run_cli_streaming(&super::super::Codex, command, "test".into(), "Vibe", "/tmp", None, &AtomicBool::new(false), &channel, limits).await;
        let error = result.expect_err("a silent turn must not succeed");
        assert!(error.starts_with("Vibe stopped: nothing heard from it for"), "{error}");
        assert!(started.elapsed() < Duration::from_secs(5), "the quiet limit, not the ceiling, ended it");
    }

    #[cfg(unix)]
    #[test]
    fn vibe_missing_credential_error_explains_how_to_retry() {
        use std::os::unix::process::ExitStatusExt;

        let stderr = "Reading API keys from the macOS Keychain\nError: Missing MISTRAL_API_KEY environment variable for mistral provider";
        let status = std::process::ExitStatus::from_raw(1 << 8);
        let message = delegate_exit_error("Vibe", status, stderr);
        assert!(message.contains("Sign in to the Vibe CLI"));
        assert!(message.contains("MISTRAL_API_KEY"));
    }

    #[test]
    fn limits_read_as_people_say_them() {
        assert_eq!(span(Duration::from_secs(30 * 60)), "30 minutes");
        assert_eq!(span(Duration::from_secs(60 * 60)), "1 hour");
        assert_eq!(span(TurnLimits::STREAMING.ceiling), "8 hours");
        assert_eq!(span(Duration::from_secs(60)), "1 minute");
    }
}

#[cfg(test)]
#[tokio::test]
#[ignore = "Installed Hermes ACP with a local mock endpoint; run scripts/hermes-acp-smoke.py"]
async fn installed_hermes_acp_streams_tools_and_resumes() {
    let root = std::env::var("KLIDE_HERMES_SMOKE_ROOT").expect("Use scripts/hermes-acp-smoke.py");
    let chunks = std::sync::Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
    let sink = chunks.clone();
    let channel = Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(json) = body {
            sink.lock().unwrap().push(serde_json::from_str(&json).unwrap());
        }
        Ok(())
    });
    let model = r#"hermes-source:{"provider":"openai","model":"mock-acp"}"#;
    let id = "installed-hermes-acp-smoke";
    let first = run_subscription_chat(&super::HERMES, "Hermes", model.into(), None,
        vec![serde_json::json!({"role":"user","content":"Read note.txt and report its contents."})],
        Some(root.clone()), Some(id.into()), None, vec![], None, None, &channel).await.unwrap();
    assert!(first.content.contains("acp-smoke-ok"), "{}", first.content);
    let remembered = remembered_session(&session_key(id, "hermes")).expect("ACP session recorded");
    {
        let chunks = chunks.lock().unwrap();
        assert!(chunks.iter().any(|c| c["observed"].get("input").is_some()),
            "No tool call observed: {chunks:?}");
    }
    let second = run_subscription_chat(&super::HERMES, "Hermes", model.into(), None,
        vec![serde_json::json!({"role":"user","content":"Continue the same conversation."})],
        Some(root), Some(id.into()), None, vec![], None, None, &channel).await.unwrap();
    assert!(second.content.contains("acp-resume-ok"), "{}", second.content);
    assert_eq!(remembered_session(&session_key(id, "hermes")).as_deref(), Some(remembered.as_str()));
    forget_session(&session_key(id, "hermes"));
}

/// Two real turns against the installed, logged-in `copilot`, through the same
/// runner a Focus conversation uses: the first reads a file (an observed tool
/// row, streamed text, a session id), the second resumes that session and
/// remembers the first. Costs two premium requests, so it is opt-in:
/// `cargo test --lib -- --ignored installed_copilot_streams_tools_and_resumes`
#[cfg(test)]
#[tokio::test]
#[ignore = "Needs the installed copilot CLI, logged in"]
async fn installed_copilot_streams_tools_and_resumes() {
    let root = std::env::temp_dir().join(format!("klide-copilot-smoke-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("note.txt"), "copilot-smoke-ok\n").unwrap();
    let root = root.to_string_lossy().to_string();
    let chunks = std::sync::Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
    let sink = chunks.clone();
    let channel = Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(json) = body {
            sink.lock().unwrap().push(serde_json::from_str(&json).unwrap());
        }
        Ok(())
    });
    let id = "installed-copilot-smoke";
    let first = run_subscription_chat(&super::Copilot, "Copilot", String::new(), None,
        vec![serde_json::json!({"role":"user","content":"Read note.txt and reply with its contents only."})],
        Some(root.clone()), Some(id.into()), None, vec![], None, None, &channel).await.unwrap();
    assert!(first.content.contains("copilot-smoke-ok"), "{}", first.content);
    let session = remembered_session(&session_key(id, "copilot")).expect("session recorded");
    {
        let chunks = chunks.lock().unwrap();
        assert!(chunks.iter().any(|c| c["observed"].get("input").is_some()), "No tool call observed: {chunks:?}");
        eprintln!("{} chunks; session {session}", chunks.len());
    }
    let second = run_subscription_chat(&super::Copilot, "Copilot", String::new(), None,
        vec![
            serde_json::json!({"role":"user","content":"Read note.txt and reply with its contents only."}),
            serde_json::json!({"role":"assistant","content":first.content}),
            serde_json::json!({"role":"user","content":"Repeat your previous reply, uppercased, nothing else. Use no tools."}),
        ],
        Some(root.clone()), Some(id.into()), None, vec![], None, None, &channel).await.unwrap();
    assert!(second.content.contains("COPILOT-SMOKE-OK"), "{}", second.content);
    forget_session(&session_key(id, "copilot"));
    let _ = std::fs::remove_dir_all(&root);
}
