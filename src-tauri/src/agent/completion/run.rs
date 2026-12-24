//! A Run's completion contract, end to end: opening it (restored or fresh),
//! refusing work before it is registered, registering it — including the
//! independent coverage-review conversation with its own call budget,
//! deadline and format-repair counter — and the finish-line verification.
//! The loop hands this the provider caller and gets back a tool result or a
//! verification report; none of the contract's state lives in `loop_body`.
use super::{
    decode_review, due, instruction, needs_contract, policy, repair_review_messages, report, review_messages,
    Check, Contract, CoverageReview, Evidence, Policy, ReviewBudget, ReviewFailure, State, Verification,
    CHECK_SECONDS, REVIEW_FORMAT_REPAIRS, REVIEW_SECONDS, ROUND_SECONDS,
};
use crate::agent::tools::{self, ToolKind};
use crate::agent::types::{AgentContentBlock, AgentEvent, AgentRunSummary, StartRunRequest, ToolResult};
use crate::agent::{
    assistant_provider_message, goal, hooks, message_id, now_ms, process_command_tool, tool_provider_message,
    usage_ledger, wire_tool_call, AgentProviderCaller, NormalizedToolCall, ProviderTurnRequest, ToolCtx, ToolOutcome,
};
use serde_json::Value;
use std::path::Path;
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tokio_util::sync::CancellationToken;

/// The completion contract one Run carries.
pub(in crate::agent) struct RunContract {
    policy: Policy,
    task: String,
    state: State,
    attempts: usize,
    budget: ReviewBudget,
    /// No check was accepted and there are no reviews left: the work goes on
    /// without a contract, and the run never says it is proven.
    unproven: bool,
}

/// Who reviews the contract's coverage: the Run's own model, tool-less, on a
/// quiet stream. Everything a review request needs except its messages.
pub(in crate::agent) struct ReviewSeat {
    pub provider: String,
    pub model: String,
    pub allowed_models: Vec<String>,
    pub workspace_root: Option<String>,
    pub run_id: String,
    pub num_ctx: Option<usize>,
    pub num_predict: Option<usize>,
    pub reflection_level: Option<String>,
}

impl ReviewSeat {
    fn request(&self, messages: Vec<Value>) -> ProviderTurnRequest {
        ProviderTurnRequest {
            provider: self.provider.clone(), model: self.model.clone(), allowed_models: self.allowed_models.clone(),
            messages, tools: None, workspace_root: self.workspace_root.clone(),
            run_id: Some(self.run_id.clone()), delegate_session: None, allowed_commands: vec![], native_permission_mode: None,
            mcp: None, num_ctx: self.num_ctx, num_predict: self.num_predict,
            reflection_level: self.reflection_level.clone(), cache_hour: false,
            stream: Channel::new(|_| Ok(())),
        }
    }
}

const UNPROVEN: &str = "No contract was accepted and there are no reviews left. Go on without one: do the work the user asked for, nothing more, and propose no other contract. Klide will report the result as not proven, so say plainly what you did and what you could not check.";

/// What registering a contract hands back to the loop.
pub(in crate::agent) enum Registered {
    /// The tool result the model reads (ok or refused).
    Result(ToolResult),
    /// The user cancelled while the reviewer was reading.
    Cancelled,
}

impl RunContract {
    /// The Run's contract — restored from the Transcript on a continuation —
    /// and the instruction that opens the conversation, when one is required.
    pub fn open(request: &StartRunRequest, prior_events: &[AgentEvent], wake: bool) -> Result<(Self, Option<String>), String> {
        let policy = policy(request);
        let required = policy != Policy::Off;
        let task = if required && (wake || request.retry) {
            State::task_for_resume(prior_events, &request.initial_text)?
        } else { request.initial_text.clone() };
        let mut state = State::restore(prior_events, &task)?;
        let mut opening = None;
        if required {
            if request.goal.as_ref().is_some_and(|goal| goal.check_without_work) {
                if let Some(command) = request.test_after_edit_command.as_deref() {
                    state.configured(&task, command);
                }
            }
            opening = Some(if state.prepared.is_some() {
                format!("The acceptance contract is already frozen for this task. Continue the work and satisfy it before success. Contract: {}", state.summary())
            } else { instruction(policy) });
        }
        Ok((Self { policy, task, state, attempts: 0, budget: ReviewBudget::default(), unproven: false }, opening))
    }

    /// The refusal for a call that changes files before a contract is
    /// registered, or `None` when the call may go ahead.
    pub fn refuse_unregistered(&self, kind: Option<ToolKind>, subagent: bool) -> Option<ToolResult> {
        (!self.unproven && self.state.prepared.is_none() && needs_contract(self.policy, kind, subagent)).then(|| ToolResult {
            ok: false,
            content: format!("Register the completion contract before changing files. {}", instruction(self.policy)),
            metadata: None,
        })
    }

    /// Whether the model's "done" must be verified against the contract.
    pub fn due(&self) -> bool { !self.unproven && due(self.policy, &self.state) }

    /// Whether the run works without an accepted contract (see `unproven`).
    pub fn unproven(&self) -> bool { self.unproven }

    /// Count one more finish-line attempt.
    pub fn start_attempt(&mut self) { self.attempts += 1; }

    /// Finish-line attempts so far.
    pub fn attempts(&self) -> usize { self.attempts }

    /// Lock the contract the model just proposed (a successful
    /// `set_completion_contract` result) and, when it is new, have its
    /// coverage reviewed independently. Every review call is billed to
    /// `summary` and recorded on the result's metadata.
    #[allow(clippy::too_many_arguments)]
    pub async fn register(
        &mut self,
        tool_result: ToolResult,
        seat: &ReviewSeat,
        caller: &impl AgentProviderCaller,
        cancel: &CancellationToken,
        summary: &mut AgentRunSummary,
    ) -> Result<Registered, String> {
        if self.unproven {
            return Ok(Registered::Result(ToolResult { ok: false, content: UNPROVEN.into(), metadata: None }));
        }
        let previous = self.state.clone();
        let mut state = std::mem::take(&mut self.state);
        let root = seat.workspace_root.clone().unwrap_or_default();
        let task = self.task.clone();
        let (updated, mut result) = crate::blocking::run(move || {
            let mut tool_result = tool_result;
            let ws = crate::workspace::Workspace::new(&root)?;
            state.accept(&ws, &task, &mut tool_result);
            Ok((state, tool_result))
        }).await?;
        self.state = updated;
        let unreviewed = self.state.prepared.as_ref().filter(|p| p.coverage_review.is_none()).map(|p| p.contract.clone());
        let Some(contract) = unreviewed.filter(|_| result.ok) else { return Ok(Registered::Result(result)) };
        let Some(outcome) = self.review(&contract, seat, caller, cancel, summary, &mut result).await else {
            return Ok(Registered::Cancelled);
        };
        match (outcome, self.state.prepared.as_mut()) {
            (Ok(review), Some(prepared)) => {
                prepared.coverage_review = Some(review);
                let frozen = serde_json::to_value(&*prepared).map_err(|e| e.to_string())?;
                if let Some(metadata) = metadata(&mut result) { metadata.insert("completionContract".into(), frozen); }
                result.content.push_str(" Independent coverage review approved every recorded obligation.");
            }
            (outcome, _) => {
                let error = outcome.err().unwrap_or_else(|| "The completion contract was lost during its review".into());
                self.state = previous;
                result.ok = false;
                self.unproven = !self.budget.available() && self.state.prepared.is_none();
                result.content = if self.unproven { format!("{error}\n{UNPROVEN}") } else {
                    format!("{error}\nRevise the contract to cover every user requirement with executable checks before doing work. No new contract has been frozen.")
                };
                if let Some(metadata) = metadata(&mut result) { metadata.remove("completionContract"); }
            }
        }
        Ok(Registered::Result(result))
    }

    /// The independent coverage-review conversation. `None` when cancelled.
    async fn review(
        &mut self,
        contract: &Contract,
        seat: &ReviewSeat,
        caller: &impl AgentProviderCaller,
        cancel: &CancellationToken,
        summary: &mut AgentRunSummary,
        result: &mut ToolResult,
    ) -> Option<Result<CoverageReview, String>> {
        if !self.budget.available() {
            return Some(Err("Independent coverage-review budget exhausted; no unchecked execution is allowed".into()));
        }
        let deadline = Duration::from_secs(REVIEW_SECONDS);
        let mut messages = review_messages(&self.task, contract);
        let clock = Instant::now();
        let mut repairs = 0;
        loop {
            let remaining = deadline.saturating_sub(clock.elapsed());
            if !self.budget.available() || remaining.is_zero() {
                return Some(Err("Independent coverage-review call/time budget exhausted".into()));
            }
            // No marker: the contract's call stays open in the conversation
            // while its reviewer reads it, and every review call is kept on
            // that call's result.
            self.budget.calls += 1;
            let response = tokio::select! {
                _ = cancel.cancelled() => return None,
                response = tokio::time::timeout(remaining, caller.call(seat.request(messages.clone()))) =>
                    response.unwrap_or_else(|_| Err("Independent coverage review timed out".into())),
            };
            let response = match response {
                Ok(response) => response,
                Err(error) => {
                    record_call(result, serde_json::json!({"messages":messages,"error":error}), false);
                    return Some(Err(format!("Independent coverage review failed: {error}")));
                }
            };
            let (provider, model) = (summary.provider.clone(), summary.model.clone());
            let usage = usage_ledger::bill_response(summary, response.usage.clone(), &provider, &model);
            record_call(result, serde_json::json!({"messages":messages,"response":response.content,"stopReason":response.stop_reason,"usage":usage}), true);
            let truncated = response.stop_reason.as_deref().is_some_and(|s| matches!(s, "length" | "max_tokens" | "max_output_tokens"));
            let review = if truncated || !response.tool_calls.is_empty() {
                Err(ReviewFailure::Format("Review was incomplete; return a concise complete JSON verdict without tools".into()))
            } else { decode_review(&response.content, &self.task, contract) };
            match review {
                Ok(review) => { self.budget.decisions += 1; return Some(Ok(review)); }
                Err(ReviewFailure::Blocking(error)) => { self.budget.decisions += 1; return Some(Err(error)); }
                Err(ReviewFailure::Format(error)) => {
                    if repairs < REVIEW_FORMAT_REPAIRS && self.budget.available() && clock.elapsed() < deadline {
                        repairs += 1;
                        repair_review_messages(&mut messages, &response.content, &error);
                        continue;
                    }
                    return Some(Err(error));
                }
            }
        }
    }

    /// Run the frozen checks at the finish line. Harness-authored checks use
    /// the ordinary command gate and the same replayable assistant/tool
    /// exchange. No model-supplied "passed" value is accepted, and no direct
    /// shell execution bypasses permissions here. `None` when cancelled.
    pub async fn verify<E: FnMut(AgentEvent) -> Result<(), String>>(
        &self,
        ctx: &ToolCtx<'_>,
        operator_check: Option<&goal::CheckOutcome>,
        messages: &mut Vec<Value>,
        message_count: &mut u32,
        project_hooks: &mut Option<hooks::Set>,
        emit: &mut E,
    ) -> Result<Option<Verification>, String> {
        let (state, attempt) = (&self.state, self.attempts);
        let mut evidence = Vec::new();
        if operator_check.is_none() && state.prepared.as_ref().is_some_and(|p|p.coverage_review.is_none()) {
            evidence.push(Evidence { id:"coverage-review".into(), passed:false,
                detail:"The frozen contract has no independent coverage approval. Re-register it for review before claiming success.".into() });
        }
        let clock = Instant::now();
        if let Some(prepared) = &state.prepared {
            for (index, criterion) in prepared.contract.acceptance_criteria.iter().enumerate() {
                let Check::Command { command } = &criterion.check else { continue };
                // An explicit operator check already executed at this finish
                // boundary. Reuse that evidence; don't run it twice or shorten
                // the operator's configured timeout to the native-check ceiling.
                if let Some(check) = operator_check.filter(|check| check.ok && check.command == *command) {
                    let tail: String = check.output.chars().rev().take(2000).collect::<Vec<_>>().into_iter().rev().collect();
                    evidence.push(Evidence { id:criterion.id.clone(), passed:true, detail:format!("Operator check `{command}` passed.\n{tail}") });
                    continue;
                }
                let remaining = ROUND_SECONDS.saturating_sub(clock.elapsed().as_secs());
                if remaining == 0 {
                    evidence.push(Evidence { id:criterion.id.clone(), passed:false, detail:"Verification round exceeded its time limit".into() });
                    continue;
                }
                let call = NormalizedToolCall {
                    id: message_id(&format!("completion_{attempt}_{index}")), name: tools::RUN_COMMAND_TOOL.into(),
                    input: serde_json::json!({"command":command,"background":false}),
                };
                let text = format!("Verifying acceptance criterion {}: {}", criterion.id, criterion.description);
                emit(AgentEvent::AssistantMessage {
                    run_id:ctx.id.into(), message_id:message_id("verification"),
                    content:vec![AgentContentBlock::Text { text:text.clone() }, AgentContentBlock::ToolCall {
                        tool_call_id:call.id.clone(), name:call.name.clone(), input:call.input.clone(),
                    }], usage:None, timing:None, ts:now_ms(),
                })?;
                messages.push(assistant_provider_message(&text, &[wire_tool_call(&call.id, &call.name, &call.input)]));
                *message_count += 1;
                emit(AgentEvent::ToolCallStarted {
                    run_id:ctx.id.into(), tool_call_id:call.id.clone(), name:call.name.clone(), input:call.input.clone(),
                    summary:text, capability:Some("run_command".into()), ts:now_ms(),
                })?;
                let mut request = ctx.request.clone();
                request.command_timeout_secs = Some(request.command_timeout_secs.unwrap_or(CHECK_SECONDS)
                    .min(CHECK_SECONDS).min(remaining).max(1));
                let checked_ctx = ToolCtx { request:&request, ..*ctx };
                let disabled = request.disabled_tools.iter().any(|name| name == tools::RUN_COMMAND_TOOL);
                let mut refused = None;
                if let (false, Some(set), Some(root)) = (disabled, project_hooks.as_ref(), request.workspace_root.as_deref()) {
                    let env = hooks::tool_env(hooks::On::PreTool, ctx.id, &call, None);
                    for hook in set.matching(hooks::On::PreTool, &call.name) {
                        match hooks::run(hook, Path::new(root), &env, ctx.cancel).await {
                            None => return Ok(None),
                            Some(outcome) if !outcome.ok => { refused = Some(hooks::refusal(hook, &outcome)); break; }
                            Some(_) => {}
                        }
                    }
                }
                let run_post_hooks = !disabled && refused.is_none();
                let mut result = if let Some(result) = refused { result }
                else if disabled {
                    ToolResult { ok:false, content:"Verification command was not run: shell commands are disabled for this Run".into(), metadata:None }
                } else {
                    match process_command_tool(&checked_ctx, &call, emit).await? {
                        ToolOutcome::Produced(result) => result,
                        ToolOutcome::Cancelled => return Ok(None),
                    }
                };
                if let (true, Some(set), Some(root)) = (run_post_hooks, project_hooks.as_mut(), request.workspace_root.as_deref()) {
                    let env = hooks::tool_env(hooks::On::PostTool, ctx.id, &call, Some(&result));
                    for hook in set.matching(hooks::On::PostTool, &call.name) {
                        match hooks::run(hook, Path::new(root), &env, ctx.cancel).await {
                            None => return Ok(None),
                            Some(outcome) if !outcome.ok => hooks::note_failure(&mut result, hook, &outcome),
                            Some(_) => {}
                        }
                    }
                    if let Some(problem) = set.problem.take() { result.content.push_str(&format!("\n\n[Klide] {problem}")); }
                }
                emit(AgentEvent::ToolCallFinished { run_id:ctx.id.into(), tool_call_id:call.id.clone(), result:result.clone(), ts:now_ms() })?;
                messages.push(tool_provider_message(&call, &result));
                let tail: String = result.content.chars().rev().take(2000).collect::<Vec<_>>().into_iter().rev().collect();
                evidence.push(Evidence { id:criterion.id.clone(), passed:result.ok, detail:tail });
            }
        }
        if ctx.cancel.is_cancelled() { return Ok(None); }
        let native = match ctx.request.workspace_root.clone() {
            Some(root) => {
                let state = state.clone();
                crate::blocking::run_infallible(move || state.native_evidence(&root)).await
            }
            None => vec![Evidence { id:"workspace".into(), passed:false, detail:"No Workspace was supplied for verification".into() }],
        };
        evidence.extend(native);
        Ok(Some(report(state, attempt, evidence)))
    }
}

/// The result's metadata as an object, made one if the tool left none.
fn metadata(result: &mut ToolResult) -> Option<&mut serde_json::Map<String, Value>> {
    if !matches!(result.metadata, Some(Value::Object(_))) {
        result.metadata = Some(Value::Object(Default::default()));
    }
    result.metadata.as_mut().and_then(Value::as_object_mut)
}

/// Keep one reviewer exchange on the contract call's result: every call in
/// `coverageReviewCalls`, and an answered one also as `coverageReviewCall`.
fn record_call(result: &mut ToolResult, record: Value, answered: bool) {
    let Some(metadata) = metadata(result) else { return };
    if answered { metadata.insert("coverageReviewCall".into(), record.clone()); }
    let calls = metadata.entry("coverageReviewCalls").or_insert_with(|| Value::Array(Vec::new()));
    if !calls.is_array() { *calls = Value::Array(Vec::new()); }
    if let Some(calls) = calls.as_array_mut() { calls.push(record); }
}
