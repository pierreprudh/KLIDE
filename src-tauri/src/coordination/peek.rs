//! `agent_peek`: what another conversation is doing, read from its transcript.
//!
//! The answer to "what is it doing, and why?" without interrupting anyone:
//! the last few messages, the reply being written, the latest steps and
//! whatever is still open. Tool *output* is never included — it is long, and
//! may hold file contents nobody meant to hand over; a step is its one-line
//! summary. Who may be read is decided before this module is reached, by the
//! journal's own visibility (`ops::peek`); the caller's text is fenced like
//! peer mail, because it is another conversation's words.

use crate::agent::conversation_search::prose;
use crate::agent::transcripts::{read_events, transcript_path, validate_run_id};
use crate::agent::types::AgentEvent;
use std::path::Path;

const MAX_MESSAGES: usize = 6;
const MAX_MESSAGE_CHARS: usize = 1_000;
const MAX_STEPS: usize = 8;
const MAX_STEP_CHARS: usize = 160;

/// The transcript of `run_id`, or a sentence saying why there is none: a CLI
/// in a terminal tab and a Run on another machine write no transcript here.
pub fn transcript(runs_dir: &Path, run_id: &str) -> Result<Vec<AgentEvent>, String> {
    validate_run_id(run_id)?;
    if !transcript_path(runs_dir, run_id).exists() {
        return Err(format!(
            "Klide has no transcript of @{run_id} here: it runs in a terminal or on another machine. Ask it with agent_send."
        ));
    }
    read_events(runs_dir, run_id)
}

struct Step {
    id: String,
    summary: String,
    ts: i64,
    done: bool,
}

/// Pure: the peek itself. `now_ms` only dates it.
pub fn render(events: &[AgentEvent], now_ms: i64) -> String {
    let mut steps: Vec<Step> = Vec::new();
    // Requests waiting for a person: (id, what for). A Run holds one at a time,
    // but a sub-agent's card can stand beside its parent's.
    let mut waiting: Vec<(&str, String)> = Vec::new();
    // Text streamed since the last finished message.
    let mut draft = String::new();
    // How the turn stands. An interrupted app leaves no end, hence "last
    // activity" beside it.
    let mut turn = "in progress".to_string();
    let mut agent = String::new();
    for event in events {
        match event {
            // A new turn: anything an interrupted one left open is over.
            AgentEvent::RunStarted { provider, .. } => {
                // "Claude Code" is how the user asks for it, not a Run id.
                agent = crate::delegate::lookup(provider).map_or("Kit", |delegate| delegate.label()).to_string();
                steps.clear();
                waiting.clear();
                draft.clear();
                turn = "in progress".into();
            }
            AgentEvent::RunResult { .. } | AgentEvent::RunError { .. } => {
                turn = match event {
                    AgentEvent::RunError { error, .. } => format!("failed: {}", clip(&error.message, MAX_STEP_CHARS)),
                    _ => "ended".into(),
                };
                waiting.clear();
                steps.iter_mut().for_each(|step| step.done = true);
            }
            AgentEvent::AssistantDelta { text, .. } => draft.push_str(text),
            AgentEvent::AssistantMessage { .. } => draft.clear(),
            AgentEvent::ToolCallStarted { tool_call_id, summary, ts, .. }
            | AgentEvent::ObservedToolCall { tool_call_id, summary, ts, .. } => {
                steps.push(Step { id: tool_call_id.clone(), summary: clip(summary, MAX_STEP_CHARS), ts: *ts, done: false });
            }
            AgentEvent::ToolCallFinished { tool_call_id, .. }
            | AgentEvent::ObservedToolResult { tool_call_id, .. } => {
                if let Some(step) = steps.iter_mut().rev().find(|step| &step.id == tool_call_id) {
                    step.done = true;
                }
            }
            AgentEvent::PermissionRequested { request, auto_answered: false, .. } => {
                waiting.push((&request.id, "the operator's permission".into()));
            }
            AgentEvent::DiffProposed { proposal, auto_applied: false, .. } => {
                waiting.push((&proposal.id, format!("the operator's review of an edit to {}", proposal.path)));
            }
            AgentEvent::UserQuestionRequested { request_id, question, .. } => {
                waiting.push((request_id, format!("the operator's answer to: {}", clip(question, MAX_STEP_CHARS))));
            }
            AgentEvent::PermissionResolved { request_id: id, .. }
            | AgentEvent::DiffResolved { proposal_id: id, .. }
            | AgentEvent::UserQuestionResolved { request_id: id, .. } => waiting.retain(|(open, _)| open != id),
            _ => {}
        }
    }

    let mut parts = Vec::new();
    if let Some(last) = events.last() {
        // An imported transcript may never say who ran it.
        let who = if agent.is_empty() { String::new() } else { format!("Agent: {agent}\n") };
        parts.push(format!("{who}Turn: {turn}\nLast activity: {}", ago(now_ms - last.ts())));
    }
    for (_, what) in &waiting {
        parts.push(format!("Waiting for {what}."));
    }
    let messages = prose(events);
    let first = messages.len().saturating_sub(MAX_MESSAGES);
    if !messages.is_empty() {
        let mut text = "Latest messages, oldest first:".to_string();
        if first > 0 {
            text.push_str(&format!(" ({first} earlier not shown)"));
        }
        for (role, body) in &messages[first..] {
            text.push_str(&format!("\n\n{role}: {}", clip(body, MAX_MESSAGE_CHARS)));
        }
        parts.push(text);
    }
    if !draft.trim().is_empty() {
        parts.push(format!("Writing now:\n{}", clip_start(&draft, MAX_MESSAGE_CHARS)));
    }
    if !steps.is_empty() {
        let first = steps.len().saturating_sub(MAX_STEPS);
        let mut text = "Steps this turn, oldest first:".to_string();
        if first > 0 {
            text.push_str(&format!(" ({first} earlier not shown)"));
        }
        for step in &steps[first..] {
            text.push_str(&format!("\n- {}", step.summary));
            if !step.done {
                text.push_str(&format!(" — running, started {}", ago(now_ms - step.ts)));
            }
        }
        parts.push(text);
    }
    if parts.is_empty() {
        return "Nothing has happened in this conversation yet.".into();
    }
    parts.join("\n\n")
}

/// The start of `text`, cut at `max` characters.
fn clip(text: &str, max: usize) -> String {
    let text = text.trim();
    match text.char_indices().nth(max) {
        Some((at, _)) => format!("{}…", &text[..at]),
        None => text.to_string(),
    }
}

/// The end of `text`: of a reply still being written, the newest words.
fn clip_start(text: &str, max: usize) -> String {
    let text = text.trim();
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    format!("…{}", text.chars().skip(count - max).collect::<String>())
}

fn ago(ms: i64) -> String {
    match ms.max(0) / 1000 {
        s @ 0..=59 => format!("{s} s ago"),
        s @ 60..=3599 => format!("{} min ago", s / 60),
        s @ 3600..=86_399 => format!("{} h ago", s / 3600),
        s => format!("{} d ago", s / 86_400),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn events(rows: serde_json::Value) -> Vec<AgentEvent> {
        serde_json::from_value(rows).unwrap()
    }

    fn started(ts: i64) -> serde_json::Value {
        json!({ "type": "run_started", "runId": "a", "cwd": "/w", "mode": "goal", "provider": "claude-code", "model": "m", "ts": ts })
    }
    fn user(text: &str, ts: i64) -> serde_json::Value {
        json!({ "type": "user_message", "runId": "a", "messageId": "u", "text": text, "attachments": [], "ts": ts })
    }
    fn call(id: &str, summary: &str, ts: i64) -> serde_json::Value {
        json!({ "type": "observed_tool_call", "runId": "a", "toolCallId": id, "provider": "claude-code", "name": "Read", "input": {}, "summary": summary, "ts": ts })
    }
    fn result(id: &str, ts: i64) -> serde_json::Value {
        json!({ "type": "observed_tool_result", "runId": "a", "toolCallId": id, "ok": true, "content": "SECRET=1", "ts": ts })
    }

    #[test]
    fn a_busy_cli_shows_its_request_its_words_and_its_open_step_but_no_output() {
        let text = render(&events(json!([
            started(0), user("Fix the login page", 0), call("1", "Read login.ts", 1_000), result("1", 2_000),
            { "type": "assistant_delta", "runId": "a", "messageId": "m", "text": "The token is stale, ", "thinking": null, "ts": 3_000 },
            { "type": "assistant_delta", "runId": "a", "messageId": "m", "text": "so I'm running the tests.", "thinking": null, "ts": 3_000 },
            call("2", "npm test", 4_000)
        ])), 64_000);
        assert!(text.contains("Agent: Claude Code\nTurn: in progress"), "{text}");
        assert!(text.contains("user: Fix the login page"), "{text}");
        assert!(text.contains("Writing now:\nThe token is stale, so I'm running the tests."), "{text}");
        assert!(text.contains("- Read login.ts\n- npm test — running, started 1 min ago"), "{text}");
        assert!(!text.contains("SECRET"), "tool output stays out: {text}");
    }

    #[test]
    fn a_new_turn_forgets_what_an_interrupted_one_left_open() {
        let text = render(&events(json!([
            started(0), user("one", 0), call("1", "old step", 1), started(5), user("two", 5)
        ])), 10);
        assert!(!text.contains("old step"), "{text}");
        assert!(text.contains("user: one") && text.contains("user: two"), "{text}");
    }

    #[test]
    fn a_pause_says_what_it_waits_for_until_it_is_answered() {
        let ask = json!({ "type": "user_question_requested", "runId": "a", "requestId": "q", "question": "Which port?", "ts": 1 });
        let answer = json!({ "type": "user_question_resolved", "runId": "a", "requestId": "q", "answer": "1420", "ts": 2 });
        assert!(render(&events(json!([started(0), ask])), 3).contains("Waiting for the operator's answer to: Which port?"));
        assert!(!render(&events(json!([started(0), ask, answer])), 3).contains("Waiting"));
    }

    #[test]
    fn a_transcript_without_a_start_names_no_agent() {
        let text = render(&events(json!([user("hello", 1)])), 3);
        assert!(!text.contains("Agent:") && text.contains("user: hello"), "{text}");
    }

    #[test]
    fn a_turn_says_whether_it_runs_ended_or_failed() {
        let failed = json!({ "type": "run_error", "runId": "a", "error": { "code": "provider_unavailable", "message": "Usage limit hit", "detail": null, "retryable": true }, "ts": 1 });
        let ended = json!({ "type": "run_result", "runId": "a", "result": {}, "ts": 1 });
        assert!(render(&events(json!([started(0)])), 3).contains("Turn: in progress"));
        assert!(render(&events(json!([started(0), ended])), 3).contains("Turn: ended"));
        assert!(render(&events(json!([started(0), failed])), 3).contains("Turn: failed: Usage limit hit"));
        assert!(render(&events(json!([started(0), failed, started(2)])), 3).contains("Turn: in progress"));
    }

    #[test]
    fn a_long_conversation_is_bounded() {
        let mut rows = vec![started(0)];
        for i in 0..50 {
            rows.push(user(&format!("message {i} {}", "é".repeat(5_000)), i));
            rows.push(call(&i.to_string(), &"step ".repeat(200), i));
        }
        let text = render(&events(rows.into()), 100);
        assert!(text.chars().count() < 9_000, "{}", text.chars().count());
        assert!(text.contains("(44 earlier not shown)") && text.contains("message 49"));
    }
}
