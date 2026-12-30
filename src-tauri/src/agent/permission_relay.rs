//! A Delegate's permission prompt, answered in Klide.
//!
//! A headless Claude Code turn has no terminal to ask in, so until now any
//! call its own permission layer did not pre-approve was simply refused —
//! `gh pr list` came back "This command requires approval" and the turn moved
//! on without it. The one thing that reaches the operator per call is Claude
//! Code's `--permission-prompt-tool`: it names an MCP tool, and every prompt
//! becomes a call to that tool with `{tool_name, input, tool_use_id}` whose
//! single text block must read `{"behavior":"allow"|"deny",…}` back.
//!
//! Klide already runs an MCP server inside every Delegate session
//! (`klide mcp coordination`), so the prompt tool is one more tool on it.
//! The MCP child relays the call over loopback to the bridge, the bridge
//! binds the Run from the session (never from a request field), and this
//! module raises **the same card the Harness shows for its own
//! `run_command`** — same `PermissionRequested` event, same `pending_permission`
//! slot, same `agent_resolve_permission` answer, same scopes. "For this
//! project" writes the project command allowlist, which the next headless turn
//! carries as `--allowedTools`, so a project that only ever used Delegates
//! finally builds one.
//!
//! What is deliberately *not* here: the Harness does not run the command — the
//! CLI does, under its own settings, once told yes. Klide answers the question;
//! it does not take over the loop.
//!
//! The run loop cannot be asked from outside — its event writer (sequence,
//! transcript, broadcast) is a closure local to the loop. So while a Delegate
//! turn is in flight the loop installs an [`OutOfBandPort`] on the Run's handle:
//! the same sequence counter, the same channel, the same runs dir. A gate
//! raised here writes exactly what the loop would have written.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tauri::ipc::Channel;

use super::permission::{Capability, FULL_AUTO_DECISION};
use super::transcripts::now_ms;
use super::preview_inspect::{self, Inspection};
use super::types::{AgentEvent, PermissionRequest, QuestionChoices};
use crate::coordination_bridge::PreviewOp;
use super::{AgentRunHandle, AgentRunStatus, CardAnswer, PendingReply, RunSupervisor};

/// The MCP tool's name on Klide's server. Claude Code addresses it as
/// `mcp__klide__permission`.
pub const TOOL: &str = "permission";

/// One prompt Claude Code raised: what it wants to call and with what.
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatePermissionAsk {
    pub tool_name: String,
    pub input: Value,
    #[serde(default)]
    pub tool_use_id: Option<String>,
}

/// How a gate raised outside the run loop writes to the Run as the loop would:
/// the loop's own sequence counter (shared with its stream log, so indices
/// never collide), its event channel, and the runs dir its transcript lives in.
/// Installed by the loop for the span of a Delegate turn, removed after.
#[derive(Clone)]
pub struct OutOfBandPort {
    pub sequence: Arc<Mutex<u64>>,
    pub on_event: Channel<AgentEvent>,
    pub runs_dir: PathBuf,
    gate: Arc<Mutex<()>>,
}

impl OutOfBandPort {
    pub fn new(sequence: Arc<Mutex<u64>>, on_event: Channel<AgentEvent>, runs_dir: PathBuf) -> Self {
        Self { sequence, on_event, runs_dir, gate: Arc::new(Mutex::new(())) }
    }

    fn still_installed(&self, handle: &AgentRunHandle) -> bool {
        handle.out_of_band.lock().is_ok_and(|port| {
            port.as_ref().is_some_and(|port| Arc::ptr_eq(&self.gate, &port.gate))
        })
    }

    /// Append, broadcast, advance — the loop's `emit`, verbatim in order.
    fn emit(&self, sup: &dyn RunSupervisor, run_id: &str, event: AgentEvent) -> Result<(), String> {
        let mut seq = self.sequence.lock().map_err(|_| "Transcript sequence unavailable")?;
        super::transcripts::append_event(&self.runs_dir, run_id, *seq, &event)?;
        sup.broadcast(run_id, *seq, &event);
        *seq += 1;
        let _ = self.on_event.send(event);
        Ok(())
    }
}

/// A delegated Work turn uses the same transcript events as Kit. An interactive
/// PTY has no run loop, so only the desktop host can deliver that request.
pub(crate) fn preview(
    sup: &dyn RunSupervisor,
    session: &crate::coordination_bridge::BridgeSession,
    operation: PreviewOp,
    input: Value,
    desktop: Option<&tauri::AppHandle>,
) -> Result<Value, String> {
    use super::tools::{self, ToolKind, PREVIEW_ACT, PREVIEW_INSPECT, PREVIEW_OPEN};
    use tauri::Emitter;

    let (name, kind, summary) = match operation {
        PreviewOp::Open => (PREVIEW_OPEN, ToolKind::Preview, "Open app preview"),
        PreviewOp::Inspect => (PREVIEW_INSPECT, ToolKind::InspectPreview, "Look at the app preview"),
        PreviewOp::Act => (PREVIEW_ACT, ToolKind::ActPreview, "Use the app preview"),
    };
    let id = &session.run_id;
    let port = super::with_run_handle(sup, id, |handle| {
        if handle.cancel.is_cancelled() || handle.subject.permits(name, Some(kind)).is_err() {
            return Err("Preview is disabled for this run.");
        }
        handle.out_of_band.lock().ok().and_then(|p| p.clone()).ok_or("No live delegate turn.")
    }).transpose()?;
    if port.is_none() && desktop.is_none() { return Err("No active conversation.".into()); }

    let call_id = delegate_card_id("preview")?;
    let started = |input: Value| AgentEvent::ToolCallStarted {
        run_id: id.clone(), tool_call_id: call_id.clone(), name: name.into(), input,
        summary: summary.into(), capability: Some(kind.capability().wire().into()), ts: now_ms(),
    };
    let finished = |result: super::types::ToolResult| AgentEvent::ToolCallFinished {
        run_id: id.clone(), tool_call_id: call_id.clone(), result, ts: now_ms(),
    };
    let ended = || port.as_ref().is_some_and(|port| super::with_run_handle(sup, id, |h|
        !h.cancel.is_cancelled() && port.still_installed(h)) != Some(true));

    if operation != PreviewOp::Open {
        // The CLI gives the picture to its own model, which it knows and Klide does not.
        let pending = if operation == PreviewOp::Act { Inspection::act(id, &input)? } else { Inspection::look(id, &input, true)? };
        if let Some(port) = &port {
            port.emit(sup, id, started(input))?;
            port.emit(sup, id, pending.progress(&session.workspace_root, &call_id))?;
        } else if let Some(app) = desktop {
            app.emit("klide-delegate-inspect", json!({
                "runId": id, "inspection": pending.request(&session.workspace_root),
            })).map_err(|e| e.to_string())?;
        }
        let result = pending.wait(ended).unwrap_or_else(preview_inspect::failed);
        if ended() { return Err("Delegate turn ended.".into()); }
        if let Some(port) = &port {
            let mut kept = result.clone();
            preview_inspect::retain_evidence(&mut kept);
            port.emit(sup, id, finished(kept))?;
        }
        return preview_inspect::mcp_result(result);
    }

    let call = tools::NormalizedToolCall { id: call_id.clone(), name: name.into(), input };
    let result = tools::execute_read_only_tool(&session.workspace_root, &call, id);
    if let Some(port) = &port {
        if ended() { return Err("Delegate turn ended.".into()); }
        port.emit(sup, id, started(call.input))?;
        port.emit(sup, id, finished(result.clone()))?;
    } else if let Some(app) = desktop.filter(|_| result.ok) {
        let preview = &result.metadata.as_ref().ok_or("Missing preview request")?["openPreview"];
        app.emit("klide-delegate-preview", json!({
            "runId": id, "workspaceRoot": session.workspace_root, "url": preview["url"],
        })).map_err(|e| e.to_string())?;
    }
    if !result.ok { return Err(result.content); }
    Ok(json!({ "text": result.content }))
}

/// The answer Claude Code reads, as the text of one block.
fn allow(input: &Value) -> Value {
    json!({ "text": json!({ "behavior": "allow", "updatedInput": input }).to_string() })
}

fn deny(message: &str) -> Value {
    json!({ "text": json!({ "behavior": "deny", "message": message }).to_string() })
}

/// What the Run's handle already knows before any card goes up.
#[derive(Debug, PartialEq, Eq)]
enum Standing {
    /// The full-auto rung covers commands: answered by policy, recorded as such.
    FullAuto,
    /// Approved for this run earlier (an identical command).
    Approved,
    /// Rejected earlier this run; not asked again.
    Rejected,
    Ask,
}

/// Answer one prompt for the Run bound to the calling session. Blocks the
/// calling (bridge) thread until the operator answers, the run stops, or the
/// handle already knows. Returns the bridge value whose `text` is the JSON
/// Claude Code expects.
pub(crate) fn answer(
    sup: &dyn RunSupervisor,
    run_id: &str,
    workspace_root: &str,
    ask: DelegatePermissionAsk,
) -> Result<Value, String> {
    // Only a shell command has a Klide capability and a project store behind
    // it. Any other prompt (a file outside the workspace, a web fetch) is put
    // to the operator as a plain question with no "for this project".
    let command = (ask.tool_name == "Bash")
        .then(|| ask.input.get("command").and_then(Value::as_str))
        .flatten()
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .map(str::to_string);
    let cap = command.as_ref().map(|_| Capability::Command);

    let mut port = None;
    let found = sup.with_handle(run_id, &mut |h| {
        port = h.out_of_band.lock().ok().and_then(|port| port.clone());
    });
    if !found {
        return Ok(deny("Klide has no live Run for this session, so nobody can answer."));
    }
    let Some(port) = port else {
        return Ok(deny("Klide is not driving this turn; answer the prompt in the CLI."));
    };
    // Claude may submit prompts in parallel. Each card owns its reply
    // slot until it settles, and the next prompt then gets a fresh ID.
    let _gate = port.gate.lock().map_err(|_| "The delegate prompt queue is unavailable")?;
    let mut standing = Standing::Ask;
    let mut active = false;
    sup.with_handle(run_id, &mut |h| {
        active = !h.cancel.is_cancelled() && port.still_installed(h);
        if let Some(cmd) = command.as_deref() {
            standing = if h.subject.full_auto(h.trust.commands_policy()) && h.subject.rung_covers(Capability::Command) {
                Standing::FullAuto
            } else if h.trust.approved(Capability::Command, cmd) {
                Standing::Approved
            } else if h.trust.rejected(Capability::Command, cmd) {
                Standing::Rejected
            } else {
                Standing::Ask
            };
        }
    });
    if !active {
        return Ok(deny("Klide has no active turn for this session."));
    }
    if ask.tool_name == "AskUserQuestion" {
        return answer_questions(sup, &port, run_id, &ask.input);
    }
    let ts = now_ms();
    let request_id = delegate_card_id("permission")?;

    match standing {
        Standing::Approved => return Ok(allow(&ask.input)),
        Standing::Rejected => return Ok(deny("The user rejected this command earlier in this run.")),
        Standing::FullAuto => {
            // Same pair the Harness writes when the rung answers before a card.
            let request = card(run_id, &request_id, workspace_root, &ask, command.as_deref());
            port.emit(sup, run_id, AgentEvent::PermissionRequested { run_id: run_id.to_string(), request, auto_answered: true, ts })?;
            let decision: Value = serde_json::from_str(FULL_AUTO_DECISION).unwrap_or(Value::Null);
            port.emit(sup, run_id, AgentEvent::PermissionResolved { run_id: run_id.to_string(), request_id, decision, ts: now_ms() })?;
            return Ok(allow(&ask.input));
        }
        Standing::Ask => {}
    }
    // The project allowlist, read now rather than from the turn's
    // `--allowedTools`: a rule approved a moment ago on this very card holds
    // for the rest of the turn, and a pattern the flag could not carry still counts.
    if let Some(cmd) = command.as_deref() {
        if let Ok(rules) = super::command_allowlist::list(&port.runs_dir, workspace_root) {
            if super::command_allowlist::match_rule(&rules, cmd, cmd).is_some() {
                return Ok(allow(&ask.input));
            }
        }
    }

    let request = card(run_id, &request_id, workspace_root, &ask, command.as_deref());
    let reply = wait_for_reply(
        sup, &port, run_id, &request_id,
        AgentEvent::PermissionRequested { run_id: run_id.to_string(), request, auto_answered: false, ts },
        |handle| &handle.pending_permission, cap,
    )?;
    let decision: Value = reply
        .and_then(|reply| serde_json::from_str(&reply.text).ok())
        .unwrap_or_else(|| json!({ "behavior": "deny" }));
    // Best effort: after a Stop the transcript may already be sealed.
    let _ = port.emit(
        sup,
        run_id,
        AgentEvent::PermissionResolved { run_id: run_id.to_string(), request_id, decision: decision.clone(), ts: now_ms() },
    );

    if decision.get("behavior").and_then(Value::as_str) != Some("allow") {
        if decision.get("via").and_then(Value::as_str) != Some("companion") {
            if let Some(cmd) = command.as_deref() {
                sup.with_handle(run_id, &mut |h| h.trust.remember_rejected(Capability::Command, cmd));
            }
        }
        let message = decision
            .get("message")
            .and_then(Value::as_str)
            .filter(|m| !m.trim().is_empty())
            .unwrap_or("The user declined this in Klide.");
        return Ok(deny(message));
    }
    if let Some(cmd) = command.as_deref() {
        let scope = decision.get("scope").and_then(Value::as_str).unwrap_or("once");
        if scope == "run" || scope == "project" {
            sup.with_handle(run_id, &mut |h| h.trust.remember_approved(Capability::Command, cmd));
        }
        if scope == "project" {
            let rule = decision.get("pattern").and_then(Value::as_str).filter(|p| !p.trim().is_empty()).unwrap_or(cmd);
            // The command still runs on a failed write — the answer was yes —
            // but the failure is said, not swallowed.
            if let Err(e) = super::command_allowlist::add_rule(&port.runs_dir, workspace_root, rule) {
                eprintln!("delegate permission: could not remember `{rule}` for the project: {e}");
            }
        }
    }
    Ok(allow(&ask.input))
}

fn delegate_card_id(kind: &str) -> Result<String, String> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let mut nonce = [0; 16];
    getrandom::fill(&mut nonce).map_err(|error| error.to_string())?;
    Ok(format!("delegate-{kind}-{}", URL_SAFE_NO_PAD.encode(nonce)))
}

fn wait_for_reply(
    sup: &dyn RunSupervisor,
    port: &OutOfBandPort,
    run_id: &str,
    card_id: &str,
    event: AgentEvent,
    slot: fn(&AgentRunHandle) -> &Mutex<Option<PendingReply>>,
    cap: Option<Capability>,
) -> Result<Option<CardAnswer>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut pending = Some(PendingReply::delegate(card_id.to_owned(), tx));
    sup.with_handle(run_id, &mut |handle| {
        if !port.still_installed(handle) {
            return;
        }
        if let Ok(mut current) = slot(handle).lock() {
            if current.is_none() && !handle.cancel.is_cancelled() {
                *current = pending.take();
                handle.trust.note_pending_capability(cap);
            }
        }
    });
    if pending.is_some() {
        return Ok(None);
    }
    sup.set_status(run_id, AgentRunStatus::WaitingForPermission);
    let result = port.emit(sup, run_id, event).map(|()| rx.blocking_recv().ok());
    sup.with_handle(run_id, &mut |handle| {
        if !port.still_installed(handle) {
            return;
        }
        if let Ok(mut current) = slot(handle).lock() {
            if current.as_ref().is_some_and(|pending| pending.id == card_id) {
                current.take();
            }
        }
        handle.trust.note_pending_capability(None);
    });
    sup.set_status(run_id, AgentRunStatus::Running);
    result
}

fn answer_questions(
    sup: &dyn RunSupervisor,
    port: &OutOfBandPort,
    run_id: &str,
    input: &Value,
) -> Result<Value, String> {
    let Some(questions) = input.get("questions").and_then(Value::as_array)
        .filter(|questions| (1..=4).contains(&questions.len())) else {
        return Ok(deny("Claude did not send a valid question."));
    };
    let mut answers = serde_json::Map::new();
    for question in questions {
        let Some(text) = question.get("question").and_then(Value::as_str)
            .filter(|text| !text.trim().is_empty() && !answers.contains_key(*text)) else {
            return Ok(deny("Claude did not send a valid question."));
        };
        let multiple = question.get("multiSelect").and_then(Value::as_bool).unwrap_or(false);
        let mut display = text.to_owned();
        let options: Vec<_> = question.get("options").and_then(Value::as_array)
            .into_iter().flatten().filter_map(|option| {
                let label = option.get("label")?.as_str()?;
                if let Some(description) = option.get("description").and_then(Value::as_str) {
                    display.push_str(&format!("\n{label} — {description}"));
                } else if multiple {
                    display.push_str(&format!("\n{label}"));
                }
                Some(label.to_owned())
            }).collect();
        if multiple {
            display.push_str("\nEnter multiple choices separated by commas.");
        }
        let choices = (!multiple && !options.is_empty()).then_some(QuestionChoices {
            options, more_models_from: None, kind: None, preselected: None, preselected_model: None,
        });
        let card_id = delegate_card_id("question")?;
        let event = AgentEvent::UserQuestionRequested {
            run_id: run_id.to_owned(), request_id: card_id.clone(), question: display, choices, ts: now_ms(),
        };
        let Some(reply) = wait_for_reply(sup, port, run_id, &card_id, event, |handle| &handle.pending_question, None)? else {
            return Ok(deny("The question was cancelled."));
        };
        let skipped = reply.text.trim().is_empty() || reply.text == "(skipped)";
        let _ = port.emit(sup, run_id, AgentEvent::UserQuestionResolved {
            run_id: run_id.to_owned(), request_id: card_id,
            answer: if skipped { "(skipped)".into() } else { reply.text.clone() },
            via: reply.from_companion.then(|| "companion".into()), ts: now_ms(),
        });
        if skipped {
            return Ok(deny("The operator skipped the question."));
        }
        answers.insert(text.to_owned(), Value::String(reply.text));
    }
    let mut updated = input.clone();
    updated["answers"] = Value::Object(answers);
    Ok(allow(&updated))
}

/// Absolute paths the ask reaches outside the Run's folder: a file tool's
/// own path, or what a shell command names (the Harness's own preflight).
fn outside_paths(workspace_root: &str, ask: &DelegatePermissionAsk, command: Option<&str>) -> Vec<String> {
    if let Some(cmd) = command {
        return super::tools::preflight_command(workspace_root, workspace_root, cmd).external_paths;
    }
    let root = std::path::Path::new(workspace_root);
    ["file_path", "path", "notebook_path"]
        .iter()
        .filter_map(|key| ask.input.get(*key).and_then(Value::as_str))
        .filter(|p| std::path::Path::new(p).is_absolute() && !std::path::Path::new(p).starts_with(root))
        .map(str::to_string)
        .collect()
}

/// The request the card renders. A shell command carries `command` + `cwd`,
/// which is what makes the surface draw the `$` card with its scope choices;
/// anything else carries the CLI's own tool name and input, and offers no
/// project scope because Klide has no store for it.
fn card(run_id: &str, request_id: &str, workspace_root: &str, ask: &DelegatePermissionAsk, command: Option<&str>) -> PermissionRequest {
    let subject = crate::delegate::summarize_call(&ask.tool_name, &ask.input);
    let options = super::tool_handlers::standard_gate_options("Approve for this run", "Approve for this project")
        .into_iter()
        .filter(|option| command.is_some() || option.option_id != "allow_project")
        .collect();
    let outside = outside_paths(workspace_root, ask, command);
    // A missing or false flag cannot establish that the sandbox is enabled,
    // available, or applied to this command. A true flag states the request,
    // since Claude Code's strict mode can ignore it.
    let outside_requested = ask.tool_name == "Bash"
        && ask.input.get("dangerouslyDisableSandbox").and_then(Value::as_bool) == Some(true);
    let mut input = match command {
        Some(cmd) => json!({
            "command": cmd,
            "cwd": workspace_root,
            "externalPaths": outside,
            "delegateTool": ask.tool_name,
        }),
        None => json!({
            "delegateTool": ask.tool_name,
            "delegateInput": ask.input,
            "externalPaths": outside,
        }),
    };
    input["delegateSandbox"] = json!(if outside_requested { "outside_requested" } else { "unverified" });
    // Said first, so a narrow card that truncates the line still shows it: a
    // worker approved to edit a path outside its worktree changes a file no
    // branch, Merge or Discard will ever hold (dogfood: an Edit of another
    // project's test.sh, approved without that being visible).
    let outside_note = if outside.is_empty() {
        String::new()
    } else {
        format!(
            "Outside its working folder ({}): a yes lets it read or change files no branch or review holds. ",
            outside.join(", ")
        )
    };
    let sandbox_note = if outside_requested {
        "Claude Code requests execution outside the sandbox. "
    } else {
        "Klide cannot verify the sandbox for this action. "
    };
    PermissionRequest {
        id: request_id.to_string(),
        run_id: run_id.to_string(),
        tool_call_id: ask.tool_use_id.clone().unwrap_or_default(),
        tool_name: ask.tool_name.clone(),
        input,
        summary: format!("The agent asks to run {subject}"),
        reason: outside_note + sandbox_note + "The CLI asked before acting. It runs the action under its own settings if approved. Approving for this project also lets later turns run it without asking.",
        options,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::test_support::{make_handle, FakeSupervisor};
    use crate::agent::types::AgentEvent;
    use std::sync::mpsc;

    fn ask(command: &str) -> DelegatePermissionAsk {
        DelegatePermissionAsk {
            tool_name: "Bash".into(),
            input: json!({ "command": command, "description": "list PRs" }),
            tool_use_id: Some("toolu_1".into()),
        }
    }

    #[test]
    fn sandbox_status_does_not_infer_safety_from_the_tool_input() {
        let mut request = ask("printf fixture");
        for flag in [Value::Null, json!(false), json!("true"), json!(true)] {
            request.input["dangerouslyDisableSandbox"] = flag.clone();
            request.input["sandboxStatus"] = json!("verified");
            let card = card("run-1", "card-1", "/ws", &request, Some("printf fixture"));
            if flag == json!(true) {
                assert_eq!(card.input["delegateSandbox"], "outside_requested");
                assert!(card.reason.contains("requests execution outside the sandbox"));
            } else {
                assert_eq!(card.input["delegateSandbox"], "unverified");
                assert!(card.reason.contains("cannot verify the sandbox"));
            }
        }
    }

    #[test]
    fn a_path_outside_the_runs_folder_is_named_on_the_card() {
        let edit = |path: &str| DelegatePermissionAsk {
            tool_name: "Edit".into(),
            input: json!({ "file_path": path, "old_string": "a", "new_string": "b" }),
            tool_use_id: Some("toolu_2".into()),
        };
        let wt = "/Users/p/proj-worktrees/klide-worker-x";
        let outside = card("r", "q", wt, &edit("/Users/p/other/test.sh"), None);
        assert_eq!(outside.input["externalPaths"], json!(["/Users/p/other/test.sh"]));
        assert!(outside.reason.starts_with("Outside its working folder (/Users/p/other/test.sh)"), "{}", outside.reason);
        let inside = card("r", "q", wt, &edit(&format!("{wt}/test.sh")), None);
        assert_eq!(inside.input["externalPaths"], json!([]));
        assert!(inside.reason.starts_with("Klide cannot verify the sandbox for this action."));
    }

    fn port(runs_dir: &std::path::Path) -> (OutOfBandPort, mpsc::Receiver<AgentEvent>) {
        let (tx, rx) = mpsc::channel();
        let on_event = Channel::new(move |msg: tauri::ipc::InvokeResponseBody| {
            if let tauri::ipc::InvokeResponseBody::Json(json) = msg {
                if let Ok(event) = serde_json::from_str::<AgentEvent>(&json) {
                    let _ = tx.send(event);
                }
            }
            Ok(())
        });
        (OutOfBandPort::new(Arc::new(Mutex::new(7)), on_event, runs_dir.to_path_buf()), rx)
    }

    fn runs_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("klide-permission-relay-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn behavior(value: &Value) -> Value {
        serde_json::from_str(value["text"].as_str().unwrap()).unwrap()
    }

    /// Drive one relay on its own thread, answering the card with `reply`
    /// once it is up — the operator, as `agent_resolve_permission` would be.
    fn relay_with_answer(sup: Arc<FakeSupervisor>, runs_dir: &std::path::Path, ask: DelegatePermissionAsk, reply: &str) -> (Value, Vec<AgentEvent>) {
        let (port, events) = port(runs_dir);
        sup.with_handle("run-1", &mut |h| *h.out_of_band.lock().unwrap() = Some(port.clone()));
        let worker = {
            let sup = sup.clone();
            std::thread::spawn(move || answer(&*sup, "run-1", "/ws", ask))
        };
        // Wait for the card, then answer it.
        let first = events.recv_timeout(std::time::Duration::from_secs(5)).expect("a card");
        assert!(matches!(first, AgentEvent::PermissionRequested { .. }));
        let mut sent = false;
        for _ in 0..200 {
            sup.with_handle("run-1", &mut |h| {
                if let Some(tx) = h.pending_permission.lock().unwrap().take() {
                    tx.send(reply.to_string()).unwrap();
                    sent = true;
                }
            });
            if sent { break; }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(sent, "the sender was stashed before the event");
        let value = worker.join().unwrap().unwrap();
        let mut all = vec![first];
        while let Ok(event) = events.recv_timeout(std::time::Duration::from_millis(200)) {
            all.push(event);
        }
        (value, all)
    }

    #[test]
    fn the_operator_answers_the_cli_through_the_same_card() {
        let dir = runs_dir("once");
        let sup = Arc::new(FakeSupervisor::with_run("run-1"));
        let (value, events) = relay_with_answer(sup.clone(), &dir, ask("gh pr list"), r#"{"behavior":"allow","scope":"once"}"#);
        let decision = behavior(&value);
        assert_eq!(decision["behavior"], "allow");
        assert_eq!(decision["updatedInput"]["command"], "gh pr list");
        // The card was the Harness's command card: `$ gh pr list`, with the
        // CLI's tool named beside it, and the pair of events in the transcript.
        match &events[0] {
            AgentEvent::PermissionRequested { request, .. } => {
                assert!(request.id.starts_with("delegate-permission-"));
                assert_eq!(request.input["command"], "gh pr list");
                assert_eq!(request.input["delegateTool"], "Bash");
                assert!(request.options.iter().any(|o| o.option_id == "allow_project"));
            }
            other => panic!("{other:?}"),
        }
        assert!(matches!((&events[0], &events[1]),
            (AgentEvent::PermissionRequested { request, .. }, AgentEvent::PermissionResolved { request_id, .. })
                if request_id == &request.id));
        // Both lines are on disk, at the loop's own sequence numbers.
        let transcript = std::fs::read_to_string(dir.join("run-1.jsonl")).unwrap_or_default();
        assert!(transcript.contains("permission_requested") || transcript.contains("PermissionRequested"), "{transcript}");
        // Status went back to Running and the capability note was cleared.
        sup.with_handle("run-1", &mut |h| {
            assert_eq!(h.status, AgentRunStatus::Running);
            assert_eq!(h.trust.pending_capability(), None);
        });
        // Once is once: the same command asks again.
        sup.with_handle("run-1", &mut |h| assert!(!h.trust.approved(Capability::Command, "gh pr list")));
    }

    #[test]
    fn a_deny_is_remembered_and_told_to_the_cli() {
        let dir = runs_dir("deny");
        let sup = Arc::new(FakeSupervisor::with_run("run-1"));
        let (value, _) = relay_with_answer(sup.clone(), &dir, ask("rm -rf build"), r#"{"behavior":"deny"}"#);
        let decision = behavior(&value);
        assert_eq!(decision["behavior"], "deny");
        assert_eq!(decision["message"], "The user declined this in Klide.");
        // Asked again this run: declined without a card.
        let value = answer(&*sup, "run-1", "/ws", ask("rm -rf build")).unwrap();
        assert_eq!(behavior(&value)["behavior"], "deny");
        assert!(behavior(&value)["message"].as_str().unwrap().contains("earlier in this run"));
    }

    #[test]
    fn approved_for_the_run_skips_the_next_card() {
        let dir = runs_dir("run-scope");
        let sup = Arc::new(FakeSupervisor::with_run("run-1"));
        let (value, _) = relay_with_answer(sup.clone(), &dir, ask("npm test"), r#"{"behavior":"allow","scope":"run"}"#);
        assert_eq!(behavior(&value)["behavior"], "allow");
        let value = answer(&*sup, "run-1", "/ws", ask("npm test")).unwrap();
        assert_eq!(behavior(&value)["behavior"], "allow");
    }

    #[test]
    fn full_auto_answers_a_command_without_a_card_and_says_so() {
        let dir = runs_dir("full-auto");
        let sup = Arc::new(FakeSupervisor::with_run("run-1"));
        let (port, events) = port(&dir);
        let mut port = Some(port);
        sup.with_handle("run-1", &mut |h| {
            *h.out_of_band.lock().unwrap() = port.take();
            h.trust.set_commands_policy(true);
        });
        let value = answer(&*sup, "run-1", "/ws", ask("cargo build")).unwrap();
        assert_eq!(behavior(&value)["behavior"], "allow");
        let first = events.recv_timeout(std::time::Duration::from_secs(1)).unwrap();
        let second = events.recv_timeout(std::time::Duration::from_secs(1)).unwrap();
        assert!(matches!(first, AgentEvent::PermissionRequested { .. }));
        assert!(matches!(second, AgentEvent::PermissionResolved { decision, .. } if decision["via"] == "full_auto"));
    }

    #[test]
    fn no_run_or_no_turn_in_flight_is_a_deny_that_explains() {
        let sup = FakeSupervisor::with_run("run-1");
        let value = answer(&sup, "run-9", "/ws", ask("ls")).unwrap();
        assert!(behavior(&value)["message"].as_str().unwrap().contains("no live Run"));
        // A bound handle with no port: the Harness isn't turning this session.
        let value = answer(&sup, "run-1", "/ws", ask("ls")).unwrap();
        assert!(behavior(&value)["message"].as_str().unwrap().contains("not driving this turn"));
        let _ = make_handle();
    }

    #[test]
    fn a_non_shell_prompt_offers_no_project_scope() {
        let dir = runs_dir("fetch");
        let sup = Arc::new(FakeSupervisor::with_run("run-1"));
        let fetch = DelegatePermissionAsk { tool_name: "WebFetch".into(), input: json!({ "url": "https://docs.rs" }), tool_use_id: None };
        let (value, events) = relay_with_answer(sup, &dir, fetch, r#"{"behavior":"allow","scope":"once"}"#);
        assert_eq!(behavior(&value)["behavior"], "allow");
        match &events[0] {
            AgentEvent::PermissionRequested { request, .. } => {
                assert!(request.input.get("command").is_none());
                assert_eq!(request.input["delegateInput"]["url"], "https://docs.rs");
                assert!(request.options.iter().all(|o| o.option_id != "allow_project"));
                assert!(request.id.starts_with("delegate-permission-"));
            }
            other => panic!("{other:?}"),
        }
    }
}
