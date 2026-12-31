use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentMode {
    Chat,
    Plan,
    Goal,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentRunStatus {
    Queued,
    Running,
    WaitingForPermission,
    WaitingForDiff,
    Paused,
    Done,
    Error,
    Cancelled,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentAttachment {
    pub path: String,
    pub content: String,
    /// For image attachments: the MIME type (e.g. "image/png"). Text
    /// attachments leave this `None`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    /// For image attachments: the full `data:<mime>;base64,…` URI. When set,
    /// the attachment is an image and is NOT folded into the message text;
    /// instead the assembly hangs it on the provider message's neutral
    /// `images` array, which each adapter translates to its own wire shape
    /// (Anthropic image block / OpenAI `image_url` / Ollama `images`). Text
    /// attachments leave this `None`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_uri: Option<String>,
    /// Set when the run's own model could not see this image and another
    /// model described it on its behalf (`agent::sight`): `provider/model`
    /// of those eyes. `content` then holds the description, and the
    /// attachment rides the wire as text — `data_uri` stays only so the
    /// thread can still draw the picture the person attached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen_by: Option<String>,
    /// For a dropped PDF: where Klide kept the original, as
    /// `<sha256>/<name>.pdf` under the app's `attachments/` folder
    /// (`attachment_store.rs`). `content` is its extracted text and is what
    /// the model reads; this only lets the thread reopen the file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stored: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentContextSnapshot {
    /// Rust-owned frozen recall, persisted once and reused on continuation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<super::memory_recall::MemorySnapshot>,
    pub workspace_root: Option<String>,
    #[serde(default)]
    pub attachments: Vec<AgentAttachment>,
    #[serde(default)]
    pub lens_items: Vec<serde_json::Value>,
    #[serde(default)]
    pub estimated_tokens: usize,
    #[serde(default)]
    pub omitted: Vec<serde_json::Value>,
}

/// Imported prose, persisted separately from provider messages.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ConversationHistory {
    pub source: String,
    pub messages: Vec<HistoryMessage>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct HistoryMessage {
    pub role: String,
    pub text: String,
}

/// A user message a person removed from their Conversation (Retry, Edit or
/// Delete), as the surface knows it (`agent::past`).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovedMessage {
    /// The Transcript's own id of the message. Absent on one the surface saved
    /// before messages carried it: `text` and `sent_at` name that one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<i64>,
    /// When the person removed it. A turn that started later stays.
    pub removed_at: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRunRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_history: Option<ConversationHistory>,
    /// Client-supplied run id. When present, the harness keys the transcript,
    /// supervisor handle, and events under this id instead of minting its own —
    /// so the AI panel's conversation id, the on-disk transcript, and the
    /// Mission Control row all share one id. Falls back to a fresh id when
    /// absent (older callers, delegate spawns).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub workspace_root: Option<String>,
    pub mode: AgentMode,
    pub provider: String,
    pub model: String,
    pub initial_text: String,
    /// The id the surface gave this message. The Transcript records it under
    /// the same one, so a later Edit can name it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    /// The user messages removed since the last turn. Admission writes where
    /// the past now ends (`agent::past::rewind`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rewind: Vec<RemovedMessage>,
    /// Explicit operator retry, distinct from an inbox wake with no new mail.
    #[serde(default)]
    pub retry: bool,
    #[serde(default)]
    pub attachments: Vec<AgentAttachment>,
    pub context: Option<AgentContextSnapshot>,
    pub system_prompt: Option<String>,
    /// Skill bodies available to read_skill, not appended to model context.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<RunSkill>,
    #[serde(default)]
    pub disabled_tools: Vec<String>,
    /// Context window (num_ctx) for local models — the frontend resolves each
    /// model's real trained window (or a user override) and passes it here.
    /// `None` lets the provider adapter fall back to its default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub num_ctx: Option<usize>,
    /// Reply budget (num_predict) for local models. `None` keeps the provider
    /// default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub num_predict: Option<usize>,
    /// Reflection/thinking preference for models that support it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reflection_level: Option<String>,
    /// Max read-only tool calls to run concurrently within one turn. `None`
    /// or `Some(1)` keeps execution sequential.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_parallel_tools: Option<usize>,
    /// Max tool turns before the run hands back to the user. `None` uses the
    /// harness default; a runaway-loop guard, not a task-size limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_turns: Option<usize>,
    /// Seconds a `run_command` may run before it's killed. `None` uses the
    /// harness default (180s); a hang guard, not a task limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_timeout_secs: Option<u64>,
    /// Optional wall-clock budget for the whole Run, provider calls and tools
    /// included. `None` (the default) means no deadline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_timeout_secs: Option<u64>,
    /// Stop starting work this many seconds before the deadline (default 60,
    /// capped at half the total budget). Only applies with `run_timeout_secs`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finalization_reserve_secs: Option<u64>,
    /// Optional ceiling, in USD, on what this Run's own model calls may cost.
    /// Checked between turns, so the last turn can pass it. `None` = no cap;
    /// local and subscription models are unpriced and never reach one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_cost_cap_usd: Option<f64>,
    /// The native monotonic clock, set by the host when the loop starts;
    /// never read from or written to the wire.
    #[serde(skip)]
    pub(crate) execution_budget: Option<super::budget::ExecutionBudget>,
    #[serde(skip)]
    pub(crate) reply_policy: ReplyPolicy,
    /// Optional project verification command to run after an accepted edit.
    /// User-configured in Settings → Harness; the edit stays applied, and a
    /// failing check is returned to the model as a not-ok tool result.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_after_edit_command: Option<String>,
    /// `Some(false)` when code intelligence is off in Settings: a finished
    /// Run is then not asked to fix the errors its edits caused
    /// (`agent::edit_errors`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_edits: Option<bool>,
    /// Set when this turn was a `/goal <objective>`: the model's "done" is
    /// checked against `test_after_edit_command` before the Run may end, and a
    /// failing check buys another round (`agent::goal`). Absent on an
    /// ordinary turn, which ends when the model stops calling tools.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<super::goal::GoalSpec>,
    /// Whether native Work needs a frozen acceptance contract. Unset, a
    /// person's conversation needs none (`admission::scrub`), and a Schedule's,
    /// a Mission's or a sub-agent's needs one before it edits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub require_completion_verification: Option<bool>,
    /// A person is in this conversation and sees how it ends. Set at
    /// admission, never read from a sender.
    #[serde(skip)]
    pub attended: bool,
    /// A Delegate CLI's own session this conversation continues (`claude
    /// --resume <id>`) — set when a CLI conversation was carried into Focus
    /// (`klide://resume`, `open_cli_session`), so the first headless turn
    /// resumes the real session instead of a cold start over a folded
    /// transcript. Only the subscription-CLI path reads it, and only when it
    /// remembers no session of its own for this conversation yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegate_session: Option<String>,
    /// Backend-populated project approvals. Renderer input is deliberately
    /// ignored: a compromised webview must not be able to mint command trust.
    #[serde(default, skip_deserializing)]
    pub command_allowlist: Vec<String>,
    /// Whether file edits pause for diff review before applying. `None` or
    /// `Some(true)` keeps the default review-every-edit behavior; `Some(false)`
    /// is auto-accept — edits apply without a prompt (still emitted as a diff +
    /// checkpoint so they stay visible and revertable). Safe because every
    /// applied edit writes a rollback checkpoint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub require_diff_review: Option<bool>,
    /// Whether `run_command` may execute without a permission prompt. `None`
    /// or `Some(false)` keeps the normal gate (run-scoped approvals + the
    /// project allowlist); `Some(true)` is the full-auto rung — commands run
    /// as if allowlisted. Network requests keep prompting: this flag trades
    /// away only the command gate, is chosen per conversation, and is never
    /// persisted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_approve_commands: Option<bool>,
    /// Explicit native CLI permission selection for this turn. Never changes
    /// the agent's global configuration or grants authority to spawned runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_permission_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    /// Read-only side conversation, pinned durably on its first launch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side_question_of: Option<String>,
    /// Durable Mission linkage. A Mission Task is not this Run: each retry or
    /// race member carries the same task id with a fresh run id. The Rust
    /// harness records validation back to the Mission after it settles.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mission_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mission_task_id: Option<String>,
    /// Where the Mission lives when the attempt works elsewhere — an
    /// isolated attempt runs in its own worktree (`missions/isolation.rs`).
    /// `None`: the Mission is in `workspace_root`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mission_root: Option<String>,
    /// The user's starred models, sent only when the Provider is `auto`. Stars
    /// live in the renderer's storage (`favModels.ts`), so the request carries
    /// the preference while the routing policy stays in Rust
    /// (`agent::routing`). Ignored for a concrete Provider.
    #[serde(default)]
    pub preferred_models: Vec<PreferredModel>,
    /// The pair Settings names as the eyes for a model that cannot see images
    /// (Harness settings → "Eyes model"). Absent = automatic: an installed
    /// local vision model first, then a hosted one behind a key. Read only
    /// when a turn carries a photo the run's own model cannot see
    /// (`agent::sight`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eyes: Option<PreferredModel>,
    /// The panel asks for the conversation to be named: a thread's first
    /// turn, nobody has named it, the setting is on. Carries the pair
    /// Settings pins, if any (`agent::naming` picks otherwise).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub naming: Option<super::naming::NamingRequest>,
    /// Backend-populated: how an `auto` request was routed, so the loop can
    /// record the decision on the Transcript right after `RunStarted`. Renderer
    /// input is ignored — the router is the only writer.
    #[serde(default, skip)]
    pub routed: Option<RouteDecision>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSkill {
    pub command: String,
    pub name: String,
    pub description: String,
    pub instructions: String,
}

/// One photo the eyes described, for `SightResolved`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SightDescription {
    pub path: String,
    pub description: String,
    /// What the eyes' turn cost — tokens, and USD when their pair is priced
    /// (`agent_usage_from`). The run's own totals include it, so a borrowed
    /// look is billed to the conversation that borrowed it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<AgentUsage>,
}

/// One photo the eyes could not read, for `SightResolved`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SightDrop {
    pub path: String,
    pub reason: String,
}

/// One starred provider + model pair, as the picker records it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PreferredModel {
    pub provider: String,
    pub model: String,
}

/// The router's evidence for one resolved `auto` request. Travels on the
/// request only between `start_run` and the loop's first emit; the durable
/// form is the `RouteResolved` event.
#[derive(Clone, Debug, PartialEq)]
pub struct RouteDecision {
    pub reason: String,
    pub skipped: Vec<String>,
    /// OpenRouter's router only: the models it may choose from, sent as
    /// `allowed_models` until the first answer names one (`RouteLocked`).
    pub pool: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRunResponse {
    pub run_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionDecisionRequest {
    pub run_id: String,
    pub request_id: String,
    pub decision: serde_json::Value,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffDecisionRequest {
    pub run_id: String,
    pub proposal_id: String,
    pub decision: serde_json::Value,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentValidationCheckSummary {
    pub id: String,
    pub label: String,
    pub status: String,
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentValidationSummary {
    pub status: String,
    #[serde(default)]
    pub checks: Vec<AgentValidationCheckSummary>,
    #[serde(default)]
    pub files_changed: u32,
    #[serde(default)]
    pub commands_run: u32,
    #[serde(default)]
    pub commands_failed: u32,
    #[serde(default)]
    pub diff_reviews: u32,
    #[serde(default)]
    pub permissions_approved: u32,
    #[serde(default)]
    pub permissions_denied: u32,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunSummary {
    pub id: String,
    pub path: String,
    pub source: String,
    pub title: String,
    pub status: String,
    pub provider: String,
    pub model: String,
    pub cwd: Option<String>,
    pub project: Option<String>,
    pub git_branch: Option<String>,
    pub created_ms: i64,
    pub updated_ms: i64,
    pub message_count: u32,
    /// Sum of `assistant_message.usage.promptTokens` across the run.
    /// 0 when the provider never reported usage.
    #[serde(default)]
    pub input_tokens: i64,
    /// Completion tokens across the whole Conversation (`usage_ledger`).
    #[serde(default)]
    pub output_tokens: i64,
    /// Count of unique paths in the Transcript's `file_changed` events,
    /// counted again on every `write_summary`.
    #[serde(default)]
    pub files_touched: u32,
    /// Cost in USD of every call made for the Conversation so far, added up by
    /// `usage_ledger` (charged amount, else list price). `None` for local /
    /// subscription / passthrough / unknown models.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    /// One-line summary of the run's most recent assistant turn — "what it
    /// last did" — for the Mission Control row. Enriched from the transcript
    /// by `write_summary` when absent. `None` before any assistant turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_event: Option<String>,
    /// Name of the linked git worktree the run executed in, when `cwd` is a
    /// linked worktree rather than the repo's main checkout. `None` for runs in
    /// a main working copy (the common case) or outside a git repo. Derived from
    /// `cwd` in `agent_list_runs`, mirroring the delegate board's `worktree`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub validation: Option<AgentValidationSummary>,
    /// GitHub URLs of the pull requests this conversation opened, first
    /// opened first. Read from the transcript by `write_summary`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pr_urls: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AgentContentBlock {
    Text {
        text: String,
    },
    Thinking {
        text: String,
    },
    ToolCall {
        tool_call_id: String,
        name: String,
        input: serde_json::Value,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResult {
    pub ok: bool,
    pub content: String,
    pub metadata: Option<serde_json::Value>,
}

/// Real token accounting reported by the provider (Ollama eval counts,
/// OpenAI/Anthropic usage blocks). All fields optional — adapters fill
/// what their wire format exposes; the UI falls back to estimates when
/// absent. Mirrors `crate::AiUsage` but lives in the agent protocol so the
/// frontend can decode it without depending on a private provider type.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsage {
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub prompt_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub completion_tokens: Option<u64>,
    /// Time spent generating the completion, ms (Ollama eval_duration).
    /// The frontend prefers this over wall-clock when computing tok/s.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub eval_duration_ms: Option<u64>,
    /// Time spent processing the prompt, ms (Ollama prompt_eval_duration).
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub prompt_eval_duration_ms: Option<u64>,
    /// Per-turn cost in USD. Provider-reported when available (OpenRouter
    /// sends the real charged amount), otherwise estimated from the local
    /// pricing table × token counts. `None` for local / subscription /
    /// unknown-price models. Persisted in the transcript, so reopened
    /// conversations and Mission Control show the same cost the live panel did.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub cost_usd: Option<f64>,
    /// The context window this turn ran in (Ollama's sized `num_ctx`). The
    /// gauge's denominator, when present; absent for hosted providers whose
    /// window is a fixed property of the model.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub context_window: Option<u64>,
    /// What the window holds once the turn settles, when the provider can say
    /// it exactly (the last call's prompt plus its own output). The gauge's
    /// numerator when present; `prompt + completion` otherwise.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub context_tokens: Option<u64>,
    /// Prompt tokens the provider served from its prompt cache — a part of
    /// `prompt_tokens`, not added to it. What says the cache is working.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub cache_read_tokens: Option<u64>,
    /// Prompt tokens written to the cache this turn — also a part of
    /// `prompt_tokens`.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub cache_write_tokens: Option<u64>,
}

/// Wall-clock timing for one provider turn, measured in the harness around the
/// provider call itself. `model_ms` is the honest number: it starts when the
/// request goes out and ends when the response lands, so it excludes tool
/// execution and any time the run sat paused waiting for diff review. The
/// frontend used to derive a turn duration by subtracting event timestamps,
/// which folded all of that waiting into the model's time.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTurnTiming {
    /// Provider request → final response, ms.
    pub model_ms: u64,
    /// Provider request → first streamed token, ms. `None` for a
    /// non-streaming turn (no delta ever arrived).
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub ttft_ms: Option<u64>,
    /// Opt-in logical-input diagnostics, never sent to the model.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub diagnostics: Option<AgentRequestDiagnostics>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AgentPromptChange {
    NoBaseline, Unchanged, Appended, Configuration, Tools, Message, MessagesRemoved,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPromptComparison {
    pub change: AgentPromptChange,
    /// Equal logical messages at the start, independent of config/tool changes.
    pub unchanged_messages: usize,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub first_changed_message: Option<usize>,
}

/// Selected one-time setup spans, present on the first successful provider turn
/// of each Harness invocation (including resumed Conversations). Not cumulative.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSetupTiming {
    pub context_gather_ms: u64,
    pub tool_catalog_ms: u64,
    pub history_replay_ms: u64,
    pub capabilities_ms: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRequestDiagnostics {
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub setup: Option<AgentSetupTiming>,
    /// Cloning neutral inputs into ProviderTurnRequest; excludes wire encoding.
    pub input_build_ms: u64,
    /// Diagnostics' own hashing time, excluded from input_build_ms.
    pub inspection_ms: u64,
    pub prompt: AgentPromptComparison,
    /// Attempts for this turn, including a retried pre-stream failure.
    pub attempts: u32,
}

/// One button on a permission card. `option_id` goes out as `optionId` — the
/// name the frontend mirror got wrong for as long as this was an untyped
/// The short list a question may put to the user beside free text. `options`
/// are drawn as rows and clicked; `more_models_from` names a provider whose
/// whole catalogue the card should also offer through the model picker, for a
/// question that is really "which model".
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuestionChoices {
    pub options: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub more_models_from: Option<String>,
    /// `dispatch`: the options are workers, and the card walks two steps —
    /// which agent, then which of its models — answering with both as one
    /// JSON object, `{"worker":"codex","model":"default"}`. Absent for a
    /// plain list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// For a dispatch: the worker the call already named, so the card opens
    /// on the model step with the agent step one link back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preselected: Option<String>,
    /// For a dispatch: the model the call already named, drawn as the current
    /// row on the model step — one click confirms it, another changes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preselected_model: Option<String>,
}

/// `serde_json::Value` and nothing read the field.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub option_id: String,
    pub label: String,
    pub behavior: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub scope: Option<String>,
}

/// The payload of `AgentEvent::PermissionRequested`: what the run wants to do,
/// why, and the choices offered. `input` stays open because it is
/// capability-specific — the command gate sends
/// `{command, cwd, externalPaths, matchedAllowRule}`, a network capability
/// sends whatever it declared.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequest {
    pub id: String,
    pub run_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    pub input: serde_json::Value,
    pub summary: String,
    pub reason: String,
    pub options: Vec<PermissionOption>,
}

impl PermissionRequest {
    /// The command this gate is asking about, when the capability is the
    /// command gate. `None` for network and other capabilities.
    pub fn command(&self) -> Option<&str> {
        self.input.get("command").and_then(|c| c.as_str())
    }

    /// A command-gate request, for tests that only care about the command and
    /// the ids that pair the request with its resolution.
    #[cfg(test)]
    pub fn for_command(id: &str, tool_call_id: &str, command: &str) -> Self {
        Self {
            id: id.to_string(),
            run_id: String::new(),
            tool_call_id: tool_call_id.to_string(),
            tool_name: "run_command".to_string(),
            input: serde_json::json!({ "command": command }),
            summary: format!("run `{command}`"),
            reason: String::new(),
            options: Vec::new(),
        }
    }
}

/// Every `code` the Harness puts on an `AgentError`, declared once.
///
/// `code` stays a `String` on the struct so a transcript written by an older
/// build still deserializes — but nothing in this build should invent a code
/// outside this list. The frontend mirror (`AgentError["code"]` in
/// `src/agent/types.ts`) must list exactly these, and
/// `frontend_mirror_matches_agent_wire` fails the build if it drifts.
pub mod error_code {
    pub const ABORTED: &str = "aborted";
    pub const OUTPUT_LIMIT: &str = "output_limit";
    pub const COMPLETION_CHECK_FAILED: &str = "completion_check_failed";
    /// The work is there, but part of it only a person can judge, or no check
    /// was accepted for it, and nobody was watching.
    pub const COMPLETION_NEEDS_REVIEW: &str = "completion_needs_review";
    pub const GOAL_CHECK_FAILED: &str = "goal_check_failed";
    pub const MAX_TURNS: &str = "max_turns";
    pub const PROVIDER_UNAVAILABLE: &str = "provider_unavailable";
    pub const CONTEXT_WINDOW_EXCEEDED: &str = "context_window_exceeded";
    pub const STEERING_GAVE_UP: &str = "steering_gave_up";
    /// The loop left without settling — a failed Transcript write, a panic —
    /// and its host wrote this one terminal line in its place.
    pub const RUN_HOST_FAILED: &str = "run_host_failed";
    /// An opt-in wall-clock deadline (`run_timeout_secs`) stopped unfinished work.
    pub const RUN_DEADLINE: &str = "run_deadline";
    /// An opt-in spend ceiling (`run_cost_cap_usd`) stopped the Run.
    pub const RUN_COST_CAP: &str = "run_cost_cap";
    /// The app lost its socket to the background host mid-turn and could not
    /// reconnect. Never on disk: the Run may well still be running there.
    pub const RUN_HOST_DISCONNECTED: &str = "run_host_disconnected";

    /// The set the drift test compares against the frontend mirror. Nothing in
    /// the running app iterates it — it exists so the contract has one home.
    #[allow(dead_code)]
    pub const ALL: [&str; 13] = [
        ABORTED,
        MAX_TURNS,
        GOAL_CHECK_FAILED,
        OUTPUT_LIMIT,
        COMPLETION_CHECK_FAILED,
        COMPLETION_NEEDS_REVIEW,
        PROVIDER_UNAVAILABLE,
        CONTEXT_WINDOW_EXCEEDED,
        STEERING_GAVE_UP,
        RUN_HOST_FAILED,
        RUN_DEADLINE,
        RUN_COST_CAP,
        RUN_HOST_DISCONNECTED,
    ];
}

impl AgentEvent {
    /// When this event happened.
    ///
    /// Every variant carries a `ts`, and extracting it took a 23-arm exhaustive
    /// match — written out twice, in `transcripts::append_event` and
    /// `evidence::event_ts`, so a 24th variant meant editing two matches in two
    /// files and the compiler only told you about whichever it reached first.
    pub fn ts(&self) -> i64 {
        match self {
            AgentEvent::RunStarted { ts, .. }
            | AgentEvent::ContextSnapshot { ts, .. }
            | AgentEvent::UserMessage { ts, .. }
            | AgentEvent::AssistantDelta { ts, .. }
            | AgentEvent::AssistantMessage { ts, .. }
            | AgentEvent::ToolCallStarted { ts, .. }
            | AgentEvent::ToolProgress { ts, .. }
            | AgentEvent::ToolCallFinished { ts, .. }
            | AgentEvent::ObservedToolCall { ts, .. }
            | AgentEvent::ObservedToolResult { ts, .. }
            | AgentEvent::ObservedSubagent { ts, .. }
            | AgentEvent::ObservedTurnEnded { ts, .. }
            | AgentEvent::ConversationTitled { ts, .. }
            | AgentEvent::PermissionRequested { ts, .. }
            | AgentEvent::PermissionResolved { ts, .. }
            | AgentEvent::DiffProposed { ts, .. }
            | AgentEvent::DiffResolved { ts, .. }
            | AgentEvent::FileChanged { ts, .. }
            | AgentEvent::ArtifactProduced { ts, .. }
            | AgentEvent::RunResult { ts, .. }
            | AgentEvent::RunError { ts, .. }
            | AgentEvent::ContextCompacted { ts, .. }
            | AgentEvent::ConversationRewound { ts, .. }
            | AgentEvent::ContextInjected { ts, .. }
            | AgentEvent::UserQuestionRequested { ts, .. }
            | AgentEvent::UserQuestionResolved { ts, .. }
            | AgentEvent::SubagentRequested { ts, .. }
            | AgentEvent::SubagentResolved { ts, .. }
            | AgentEvent::AdvisorRequested { ts, .. }
            | AgentEvent::AdvisorResolved { ts, .. }
            | AgentEvent::ObserverCompleted { ts, .. }
            | AgentEvent::SteeringInjected { ts, .. }
            | AgentEvent::CompletionChecked { ts, .. }
            | AgentEvent::RouteResolved { ts, .. }
            | AgentEvent::RouteLocked { ts, .. }
            | AgentEvent::SightStarted { ts, .. }
            | AgentEvent::SightResolved { ts, .. } => *ts,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentError {
    /// One of [`error_code::ALL`].
    pub code: String,
    pub message: String,
    pub detail: Option<String>,
    pub retryable: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffProposal {
    pub id: String,
    pub run_id: String,
    pub tool_call_id: String,
    pub path: String,
    pub old_content: String,
    pub new_content: String,
    pub old_hash: String,
    pub new_hash: String,
    pub unified_diff: String,
    pub is_create: bool,
    pub reason: Option<String>,
    /// Bytes are separate from the readable workbook diff.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary: Option<BinaryWrite>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryWrite {
    pub old_base64: Option<String>,
    pub new_base64: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AgentEvent {
    RunStarted {
        run_id: String,
        cwd: Option<String>,
        mode: AgentMode,
        provider: String,
        model: String,
        ts: i64,
    },
    ContextSnapshot {
        run_id: String,
        snapshot: AgentContextSnapshot,
        ts: i64,
    },
    UserMessage {
        run_id: String,
        message_id: String,
        text: String,
        attachments: Vec<AgentAttachment>,
        ts: i64,
    },
    AssistantDelta {
        run_id: String,
        message_id: String,
        text: String,
        thinking: Option<String>,
        ts: i64,
    },
    AssistantMessage {
        run_id: String,
        message_id: String,
        content: Vec<AgentContentBlock>,
        /// Real provider-reported token accounting for this turn. The UI
        /// uses `completion_tokens` to replace the rough length/4 estimate
        /// and `eval_duration_ms` to compute an honest tok/s instead of
        /// wall-clock decode.
        #[serde(skip_serializing_if = "Option::is_none", default)]
        usage: Option<AgentUsage>,
        /// Measured provider timing for this turn. `None` on messages the
        /// harness synthesizes itself (turn-limit / give-up notices), which
        /// never made a provider call.
        #[serde(skip_serializing_if = "Option::is_none", default)]
        timing: Option<AgentTurnTiming>,
        ts: i64,
    },
    ToolCallStarted {
        run_id: String,
        tool_call_id: String,
        name: String,
        input: serde_json::Value,
        summary: String,
        /// The Tool's capability at dispatch time, as
        /// [`crate::agent::tools::ToolCapability::wire`].
        ///
        /// Recorded because a Tool's *name* does not tell a later reader what it
        /// did: a workspace-defined command tool is called whatever its author
        /// called it, so `summarize_validation` counted zero commands for it and
        /// reported the run `unverified`. `None` on transcripts written before
        /// this field existed.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        capability: Option<String>,
        ts: i64,
    },
    ToolProgress {
        run_id: String,
        tool_call_id: String,
        message: String,
        ts: i64,
        /// What the window's app preview is asked for (`preview_inspect.rs`).
        /// Only the live event acts; a replayed one is history.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        preview_inspection: Option<serde_json::Value>,
    },
    ToolCallFinished {
        run_id: String,
        tool_call_id: String,
        result: ToolResult,
        ts: i64,
    },
    /// A tool the *delegate CLI* ran itself, reported by its own structured
    /// output stream (`claude -p --output-format stream-json`).
    ///
    /// Separate from [`AgentEvent::ToolCallStarted`] on purpose. That variant
    /// means "Klide dispatched this call under a capability, after whatever
    /// permission policy applied"; this one means "the delegate did this under
    /// its own permission mode, and Klide only watched". Folding the two
    /// together would let an observed `Bash` be counted as a command Klide
    /// verified (`summarize_validation` counts capabilities) and would tell the
    /// user a diff was reviewed when nothing reviewed it.
    ///
    /// A relayed permission prompt (`agent/permission_relay.rs`) does not
    /// change that: the operator answered the CLI's *question*, and the CLI
    /// still ran the call itself. The answer is on the record as a
    /// `PermissionRequested` / `PermissionResolved` pair beside this event;
    /// the call stays observed.
    ObservedToolCall {
        run_id: String,
        tool_call_id: String,
        /// The delegate that ran it, e.g. `claude-code`.
        provider: String,
        name: String,
        input: serde_json::Value,
        summary: String,
        /// Set when the step ran inside one of the delegate's own sub-agents:
        /// the id of the observed call that started it (Claude Code's `Agent`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent_tool_call_id: Option<String>,
        ts: i64,
    },
    ObservedToolResult {
        run_id: String,
        tool_call_id: String,
        ok: bool,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent_tool_call_id: Option<String>,
        ts: i64,
    },
    /// Where one of the delegate's own sub-agents is — started, its current
    /// step, how it ended — keyed by the observed call that started it.
    ObservedSubagent {
        run_id: String,
        tool_call_id: String,
        status: crate::delegate::chat_stream::SubagentStatus,
        /// The step in hand, in the CLI's words ("Reading a.txt").
        #[serde(default, skip_serializing_if = "Option::is_none")]
        activity: Option<String>,
        /// Running totals the CLI reports for the sub-agent.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        steps: Option<u64>,
        /// Which of the call's sub-agents, when one call starts several
        /// (omp's `task` list): its index there.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        item: Option<u32>,
        ts: i64,
    },
    /// The delegate CLI finished its answer. When the Run does not end right
    /// after, the CLI is waiting on background work it started itself (a
    /// background shell watching CI, say) and will answer again when that
    /// work ends; a message sent meanwhile waits for it.
    ObservedTurnEnded {
        run_id: String,
        ts: i64,
    },
    /// The delegate CLI named the conversation's session itself (OpenCode
    /// titles a session with a small model after its first message). A
    /// suggestion for the conversation's title: the panel adopts it for a
    /// thread nobody has named, and a name the person typed always wins.
    ConversationTitled {
        run_id: String,
        title: String,
        ts: i64,
    },
    PermissionRequested {
        run_id: String,
        request: PermissionRequest,
        /// The full-auto rung answered this before it went up; the
        /// `PermissionResolved` follows at once. Absent (false) on a card that
        /// waits for a person, which is the only kind that asks for attention.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        auto_answered: bool,
        ts: i64,
    },
    PermissionResolved {
        run_id: String,
        request_id: String,
        decision: serde_json::Value,
        ts: i64,
    },
    DiffProposed {
        run_id: String,
        proposal: DiffProposal,
        /// The edit applies by policy without pausing; the `DiffResolved`
        /// follows at once. Absent (false) on a card that waits for a person,
        /// which is the only kind that asks for attention.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        auto_applied: bool,
        ts: i64,
    },
    DiffResolved {
        run_id: String,
        proposal_id: String,
        /// `behavior` is the answer; `notApplied`, when there, says why an
        /// accepted edit still did not reach the file.
        decision: serde_json::Value,
        ts: i64,
    },
    FileChanged {
        run_id: String,
        path: String,
        old_hash: String,
        new_hash: String,
        ts: i64,
    },
    /// A file an approved `run_command` left behind — a deck built by a
    /// script, a PDF from pandoc, a generated report. No write tool ran, so
    /// there is no diff review and no checkpoint behind this: it is the
    /// harness noticing that the workspace gained something, by reading the
    /// dirty set either side of the command.
    ArtifactProduced {
        run_id: String,
        path: String,
        /// Size on disk when the command finished. Zero when the file could
        /// not be stat'd, which is a report worth keeping, not a reason to
        /// drop the event.
        bytes: u64,
        /// The command created the file, rather than rewriting one that was
        /// already there.
        created: bool,
        ts: i64,
    },
    RunResult {
        run_id: String,
        result: serde_json::Value,
        ts: i64,
    },
    RunError {
        run_id: String,
        error: AgentError,
        ts: i64,
    },
    /// A compaction marker written into the transcript when the user compacts
    /// the conversation to free context. On replay, everything BEFORE this
    /// marker collapses into a single system message holding `summary`; events
    /// after it replay verbatim. So the model keeps the gist of old turns plus
    /// the recent exchanges in full, at a fraction of the tokens.
    ContextCompacted {
        run_id: String,
        summary: String,
        /// How many events right before this marker stay in the conversation
        /// verbatim, after the summary (`compaction::effective_events`). The
        /// transcript is append-only, so the marker can only land after the
        /// turns it keeps. Absent on markers written before it existed: those
        /// keep nothing before them.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kept: Option<usize>,
        /// Estimated summary + retained provider history, excluding base
        /// system instructions and tool schemas. Used by the context gauge.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context_tokens: Option<usize>,
        /// Cost of the summary model call, separate from ordinary replies.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cost_usd: Option<f64>,
        /// A Compact action between runs, rather than a step of a live Run.
        #[serde(default)]
        manual: bool,
        ts: i64,
    },
    /// A person replaced or deleted `message_id`: the Conversation's past now
    /// ends before that message's turn. The Transcript keeps what was removed;
    /// `agent::past::standing` is the one reading of what is left.
    ConversationRewound {
        run_id: String,
        message_id: String,
        /// How many events right before this one stay: a turn that ran after
        /// the removal and before it was recorded here. Counted like
        /// `ContextCompacted::kept`. Absent: none.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kept: Option<usize>,
        ts: i64,
    },
    /// A message the loop put in front of the model that nobody typed — a
    /// TODO snapshot, a steering nudge, a requested skill's instructions, a
    /// `/goal` check's verdict — with the exact role and text it rode as.
    /// Replay puts it back where it was, so a continuation's prompt opens with
    /// the very bytes the provider cached on the turn before; leaving these out
    /// changed the history at its first snapshot and the cache missed from
    /// there. Not something a surface shows: `SteeringInjected` is the line
    /// for people.
    ContextInjected {
        run_id: String,
        role: String,
        content: String,
        /// Turn-boundary deliveries are recorded after the operator's event
        /// but shown immediately before its message. Replay preserves that
        /// position without rewriting the append-only transcript.
        #[serde(default)]
        before_user: bool,
        ts: i64,
    },
    /// The loop monitor detected the run repeating a tool call without progress
    /// and injected a one-time steering nudge into the model's context. `reason`
    /// is the short human-readable line the transcript shows (the long nudge the
    /// model receives lives only in the provider messages, not here). See
    /// `steering.rs`.
    ObserverCompleted {
        run_id: String,
        shell_id: String,
        text: String,
        /// The exact fenced delivery is already a ContextInjected event.
        /// Old transcripts lack it and still replay this raw completion.
        #[serde(default)]
        context_recorded: bool,
        ts: i64,
    },
    SteeringInjected {
        run_id: String,
        reason: String,
        ts: i64,
    },
    /// A Work run's finish line: its frozen acceptance checks ran. One per
    /// "done" claim; `summary` is the short line a person reads ("3 checks
    /// passed", "attempt 1 of 3"). The evidence itself is
    /// on the run's result and the fed-back message.
    CompletionChecked {
        run_id: String,
        verified: bool,
        summary: String,
        ts: i64,
    },
    /// An `auto` request settled on this concrete pair. Emitted once, right
    /// after `RunStarted` (which already carries the resolved provider and
    /// model, so every surface shows what actually runs), and only for runs
    /// that were requested as `auto`. `reason` is why this one; `skipped`
    /// names each candidate ranked above it and what ruled it out — the
    /// decision is auditable from the Transcript, not just its outcome. A
    /// continuation of an `auto` thread reuses its origin and emits nothing:
    /// the pair is locked for the conversation. See `routing.rs`.
    RouteResolved {
        run_id: String,
        provider: String,
        model: String,
        reason: String,
        skipped: Vec<String>,
        /// The models OpenRouter's router may choose from, when the pick is
        /// that router (`routing::OPENROUTER_ROUTER`). Empty otherwise.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pool: Vec<String>,
        ts: i64,
    },
    /// OpenRouter's router answered with this model. The rest of the Run is
    /// sent to it directly, and the conversation's origin is this pair, not
    /// the router — a continuation stays on the model that answered, and its
    /// prompt cache with it. Emitted once, after the first response.
    RouteLocked {
        run_id: String,
        provider: String,
        model: String,
        ts: i64,
    },
    /// The turn carries photos the run's own model cannot see, and this pair
    /// is about to describe them (`agent::sight`). Follows `RunStarted`;
    /// `paths` names the photos. The panel draws it as a running
    /// `look_at_image` step under the message until `SightResolved` lands.
    SightStarted {
        run_id: String,
        provider: String,
        model: String,
        paths: Vec<String>,
        ts: i64,
    },
    /// What the eyes read. One entry per photo described, the description
    /// verbatim — the same text the blind model receives — and one per photo
    /// they could not read. The described attachments on the following
    /// `UserMessage` carry `seen_by` too, so a replayed thread knows which
    /// pictures the model read as prose.
    SightResolved {
        run_id: String,
        provider: String,
        model: String,
        described: Vec<SightDescription>,
        dropped: Vec<SightDrop>,
        ts: i64,
    },
    /// The model called `userAnswerQuestion` and is paused waiting for the
    /// user's typed reply. The frontend renders an inline Q&A card; the
    /// answer comes back through `agent_resolve_question`, which unblocks
    /// the run and emits a paired `UserQuestionResolved` so the transcript
    /// captures both halves of the exchange.
    UserQuestionRequested {
        run_id: String,
        request_id: String,
        question: String,
        /// Answers the card offers as rows, when the question has a short
        /// list of right answers — which model a worker should use, say. A
        /// click answers with the row's text; free text stays possible.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        choices: Option<QuestionChoices>,
        ts: i64,
    },
    UserQuestionResolved {
        run_id: String,
        request_id: String,
        answer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        via: Option<String>,
        ts: i64,
    },
    /// The model called `spawn_subagent` and is paused waiting for a child
    /// subagent run to finish. The frontend runs the named (read-only)
    /// subagent as a nested run and resolves through `agent_resolve_question`
    /// (the spawn shares the question pause's oneshot); the subagent's report
    /// becomes the tool result. A paired `SubagentResolved` is emitted so the
    /// transcript captures both halves.
    SubagentRequested {
        run_id: String,
        request_id: String,
        subagent: String,
        task: String,
        /// The Delegate CLI the task was handed to, when the call named a
        /// `worker`. Absent for a child on the parent's own model.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        worker: Option<String>,
        /// The branch a worker's worktree was created on. Absent for an
        /// in-model child, and for a worker in a folder that is not a Git
        /// repository (it then edits the project folder directly).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
        /// The model the worker was started on, once the card decided it.
        /// Absent for an in-model child, and for a CLI on its own default.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        /// True when the parent did not wait: the call returned at once with
        /// the child's Run id, and the report arrives later as its own
        /// `SubagentResolved`, delivered at a turn boundary.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        background: bool,
        ts: i64,
    },
    /// The child's report. Foreground: written by the parent's tool step,
    /// beside the tool result that carries the same text. Background: written
    /// when the report is delivered to the parent's model, opening a new
    /// response the way `ObserverCompleted` does.
    SubagentResolved {
        run_id: String,
        request_id: String,
        result: String,
        /// Whether the child settled `done` with an answer. Absent on
        /// transcripts written before it was recorded.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ok: Option<bool>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        background: bool,
        /// The HEAD the Harness observed in the worker's checkout after it
        /// settled — Git evidence, not the worker's claim. Absent for a
        /// subagent with no worktree, or when the inspection failed.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        commit: Option<String>,
        ts: i64,
    },
    /// The model called `consult_advisor` and is paused waiting for guidance
    /// from a stronger advisor model. Unlike a subagent (a nested *agentic*
    /// run with tools), the advisor is a one-shot consultation: the frontend
    /// asks a bigger model (or a Claude Code session) the executor's question
    /// and resolves through `agent_resolve_question` (shared oneshot) with the
    /// advice, which becomes the tool result. A paired `AdvisorResolved` is
    /// emitted so the transcript captures both halves.
    AdvisorRequested {
        run_id: String,
        request_id: String,
        question: String,
        ts: i64,
    },
    AdvisorResolved {
        run_id: String,
        request_id: String,
        advice: String,
        ts: i64,
    },
}

#[cfg(test)]
mod tests {
    //! Serde round-trips for the new wire types. These are tiny but they
    //! catch the easy regressions: a field renamed to snake_case would
    //! break the frontend's camelCase decoder, and dropping `default` on
    //! an Option would break transcripts written by older builds.
    use super::*;

    #[test]
    fn renderer_cannot_deserialize_command_approvals() {
        let request: StartRunRequest = serde_json::from_value(serde_json::json!({
            "workspaceRoot": "/tmp/project",
            "mode": "goal",
            "provider": "mock",
            "model": "mock",
            "initialText": "test",
            "commandAllowlist": ["rm -rf important"]
        }))
        .unwrap();
        assert!(
            request.command_allowlist.is_empty(),
            "command trust must be loaded by native code, never supplied over IPC"
        );
    }

    #[test]
    fn agent_usage_serializes_camel_case_and_omits_nones() {
        let u = AgentUsage {
            prompt_tokens: Some(120),
            completion_tokens: None,
            eval_duration_ms: Some(450),
            prompt_eval_duration_ms: None,
            cost_usd: None,
            context_window: Some(32_768), context_tokens: None, cache_read_tokens: None, cache_write_tokens: None,
        };
        let v = serde_json::to_value(&u).expect("serialize");
        assert_eq!(v["promptTokens"], 120);
        assert_eq!(v["evalDurationMs"], 450);
        assert_eq!(v["contextWindow"], 32_768);
        // None fields must not appear on the wire — keeps the channel
        // shape stable for older frontend builds that ignore unknown
        // keys but log warnings on unexpected ones.
        assert!(v.get("completionTokens").is_none());
        assert!(v.get("promptEvalDurationMs").is_none());
    }

    #[test]
    fn agent_usage_deserializes_missing_fields_as_none() {
        // Old transcripts (pre-usage) won't have the block; the
        // `#[serde(default)]` on every field lets them decode cleanly
        // into `AgentUsage { .., None, None, None, None }`.
        let v = serde_json::json!({});
        let u: AgentUsage = serde_json::from_value(v).expect("deserialize empty");
        assert!(u.prompt_tokens.is_none());
        assert!(u.completion_tokens.is_none());
        assert!(u.eval_duration_ms.is_none());
        assert!(u.prompt_eval_duration_ms.is_none());
    }

    #[test]
    fn assistant_message_with_usage_round_trips() {
        // The full event must serialize usage as camelCase and survive
        // a deserialize round-trip. Catches accidental field renames
        // that would otherwise only surface in the running app.
        let event = AgentEvent::AssistantMessage {
            run_id: "r1".into(),
            message_id: "m1".into(),
            content: vec![AgentContentBlock::Text { text: "hi".into() }],
            usage: Some(AgentUsage {
                prompt_tokens: Some(10),
                completion_tokens: Some(5),
                eval_duration_ms: Some(200),
                prompt_eval_duration_ms: None,
                cost_usd: None,
                context_window: None, context_tokens: None, cache_read_tokens: None, cache_write_tokens: None,
            }),
            timing: None,
            ts: 1_700_000_000,
        };
        let v = serde_json::to_value(&event).expect("serialize event");
        assert_eq!(v["type"], "assistant_message");
        assert_eq!(v["usage"]["completionTokens"], 5);
        assert_eq!(v["usage"]["evalDurationMs"], 200);
        let back: AgentEvent = serde_json::from_value(v).expect("deserialize event");
        match back {
            AgentEvent::AssistantMessage { usage, .. } => {
                assert_eq!(usage.and_then(|u| u.completion_tokens), Some(5));
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn assistant_message_without_usage_omits_field() {
        // The new field is optional. When the provider doesn't report
        // usage (subscription CLIs, old transcripts), the event must
        // not carry a `"usage": null` key on the wire.
        let event = AgentEvent::AssistantMessage {
            run_id: "r1".into(),
            message_id: "m1".into(),
            content: vec![],
            usage: None,
            timing: None,
            ts: 0,
        };
        let v = serde_json::to_value(&event).expect("serialize");
        assert!(v.get("usage").is_none(), "got: {v}");
    }

    #[test]
    fn assistant_message_carries_turn_timing_as_camel_case() {
        // The panel reads `modelMs` / `ttftMs` off this event to report the
        // provider's own time instead of wall clock. A rename here silently
        // turns both numbers back into estimates.
        let event = AgentEvent::AssistantMessage {
            run_id: "r1".into(),
            message_id: "m1".into(),
            content: vec![],
            usage: None,
            timing: Some(AgentTurnTiming {
                model_ms: 4_200,
                ttft_ms: Some(310),
                diagnostics: None,
            }),
            ts: 0,
        };
        let v = serde_json::to_value(&event).expect("serialize");
        assert_eq!(v["timing"]["modelMs"], 4_200);
        assert_eq!(v["timing"]["ttftMs"], 310);
        assert!(v["timing"].get("diagnostics").is_none());
        let old: AgentTurnTiming = serde_json::from_value(serde_json::json!({"modelMs": 10})).unwrap();
        assert!(old.diagnostics.is_none(), "old transcripts stay readable");

        // Harness-authored messages made no provider call, so the key stays off
        // the wire rather than reporting a zero-length turn.
        let untimed = AgentEvent::AssistantMessage {
            run_id: "r1".into(),
            message_id: "m2".into(),
            content: vec![],
            usage: None,
            timing: None,
            ts: 0,
        };
        let v = serde_json::to_value(&untimed).expect("serialize");
        assert!(v.get("timing").is_none(), "got: {v}");
    }

    /// Read `src/agent/types.ts` — the frontend's hand-written mirror of the
    /// wire types in this file.
    fn frontend_mirror() -> String {
        std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/agent/types.ts"),
        )
        .expect("read src/agent/types.ts")
    }

    /// The body of a `export type X = …;` union in the mirror, as source text.
    fn mirror_union(ts: &str, name: &str) -> String {
        let marker = format!("export type {name} =");
        let start = ts
            .find(&marker)
            .unwrap_or_else(|| panic!("{marker} in src/agent/types.ts"))
            + marker.len();
        // Every declaration in the mirror is top-level, so the next one
        // begins the first `\nexport ` after this union ends.
        let end = ts[start..]
            .find("\nexport ")
            .map(|i| start + i)
            .unwrap_or(ts.len());
        ts[start..end].to_string()
    }

    /// Every double-quoted string in a slice of mirror source.
    fn quoted(src: &str) -> Vec<String> {
        src.split('"')
            .skip(1)
            .step_by(2)
            .map(String::from)
            .collect()
    }

    fn snake_case(variant: &str) -> String {
        let mut out = String::new();
        for (i, ch) in variant.char_indices() {
            if ch.is_ascii_uppercase() {
                if i != 0 {
                    out.push('_');
                }
                out.push(ch.to_ascii_lowercase());
            } else {
                out.push(ch);
            }
        }
        out
    }

    /// The `AgentEvent` variant names declared in *this* file, read from source.
    ///
    /// Reading the source rather than keeping a hand-written list is what makes
    /// this test self-maintaining: a new variant added below shows up here for
    /// free, so the mirror has to gain it too or the build fails.
    fn rust_event_types() -> Vec<String> {
        let rs = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/agent/types.rs"),
        )
        .expect("read src/agent/types.rs");
        let start = rs
            .find("pub enum AgentEvent {")
            .expect("AgentEvent enum in this file");
        let body = &rs[start..];
        let end = body.find("\n}").expect("end of AgentEvent enum");
        body[..end]
            .lines()
            // rustfmt puts each variant at exactly one indent level, and doc
            // comments start with `///`, so this matches variants only.
            .filter_map(|line| line.strip_prefix("    ")?.strip_suffix(" {"))
            .filter(|name| name.starts_with(|c: char| c.is_ascii_uppercase()))
            .map(snake_case)
            .collect()
    }

    #[test]
    fn frontend_mirror_matches_agent_wire() {
        // `AgentEvent` is the only way any surface learns what a Run is doing,
        // and its two halves are typed by hand in two languages. Nothing else
        // checks them: a variant added in Rust and forgotten in TypeScript
        // reaches every consumer as an unhandled `switch` case and silently
        // fails to render. This is the seam that makes that a build failure.
        // Same trick as `delegate::tests::frontend_delegate_ids_match_all`.
        let ts = frontend_mirror();
        let union = mirror_union(&ts, "AgentEvent");
        // The union's members carry other string literals too (inline field
        // unions like `"allow" | "deny"`), so match on the discriminant's
        // `type: "…"` prefix rather than on every quoted string.
        let mut frontend: Vec<String> = union
            .match_indices("type: \"")
            .map(|(i, m)| {
                let rest = &union[i + m.len()..];
                rest[..rest.find('"').expect("closing quote")].to_string()
            })
            .collect();
        frontend.sort();
        frontend.dedup();

        let mut backend = rust_event_types();
        backend.sort();

        assert_eq!(
            backend, frontend,
            "AgentEvent drifted between src-tauri/src/agent/types.rs and \
src/agent/types.ts — update both"
        );
    }

    #[test]
    fn frontend_mirror_matches_error_codes() {
        // The mirror used to declare ten codes: three real, seven invented,
        // and it was missing `steering_gave_up` — which the loop monitor does
        // emit. A closed union that lists codes nobody sends is worse than no
        // union, because it reads as a checked contract.
        let ts = frontend_mirror();
        let start = ts
            .find("export type AgentError = {")
            .expect("AgentError in src/agent/types.ts");
        let body = &ts[start..];
        let end = body
            .find("message:")
            .expect("message field after code union");
        let mut frontend = quoted(&body[..end]);
        frontend.sort();

        let mut backend: Vec<String> = error_code::ALL.iter().map(|c| c.to_string()).collect();
        backend.sort();

        assert_eq!(
            backend, frontend,
            "AgentError.code drifted between error_code::ALL and \
src/agent/types.ts — update both"
        );
    }

    /// Byte offset of the first `#[cfg(test)]` that opens an inline module.
    fn first_test_module(src: &str) -> Option<usize> {
        src.match_indices("#[cfg(test)]\n")
            .find(|(at, marker)| {
                let line = src[at + marker.len()..].lines().next().unwrap_or("");
                line.starts_with("mod ") && line.trim_end().ends_with('{')
            })
            .map(|(at, _)| at)
    }

    /// `ALL` is only a contract if every emit site draws from it. Two hosts
    /// once invented codes of their own (`background_run_failed`,
    /// `background_disconnected`) that the mirror test never saw, because it
    /// compared the list, not the code. So: every `code: "..."` literal in
    /// the Harness's non-test source names a declared code.
    #[test]
    fn every_emit_site_uses_a_declared_error_code() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/agent");
        let mut offenders = Vec::new();
        for entry in std::fs::read_dir(&dir).expect("src/agent") {
            let path = entry.unwrap().path();
            if path.extension().and_then(|e| e.to_str()) != Some("rs") {
                continue;
            }
            let src = std::fs::read_to_string(&path).unwrap();
            // Everything before the first inline test module: the running
            // code. (A `#[cfg(test)] mod eval;` file declaration is not one.)
            let live = &src[..first_test_module(&src).unwrap_or(src.len())];
            if path.ends_with("mod.rs") {
                assert!(live.contains("fn settle_run"), "the cut left the loop out");
            }
            for (line_no, line) in live.lines().enumerate() {
                let Some(rest) = line.trim_start().strip_prefix("code: \"") else {
                    continue;
                };
                let Some(code) = rest.split('"').next() else { continue };
                if !error_code::ALL.contains(&code) {
                    offenders.push(format!(
                        "{}:{}: {code}",
                        path.file_name().unwrap().to_string_lossy(),
                        line_no + 1
                    ));
                }
            }
        }
        assert!(
            offenders.is_empty(),
            "AgentError codes outside error_code::ALL: {offenders:?}"
        );
    }
}


/// Host-only control, never selected by a model or a wire request.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) enum ReplyPolicy {
    #[default]
    Normal,
    Report(String),
    FollowUntilReserve,
}
