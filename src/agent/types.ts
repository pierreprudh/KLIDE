import type { ProjectContextItem, ProjectContextMode } from "../contextTray";
import type { BuiltinProviderId } from "./providerCatalog";

export type AgentMode = "chat" | "plan" | "goal";

export type AgentRunStatus =
  | "queued"
  | "running"
  | "waiting_for_permission"
  | "waiting_for_diff"
  | "paused"
  | "done"
  | "error"
  | "cancelled";

export type ProviderId =
  // The router: not a Provider that serves models, but the id the picker
  // sends when the user leaves the choice to Klide. See `AUTO_PROVIDER` in
  // ./providers.ts and `agent::routing` in Rust.
  | "auto"
  // Every row of the Rust registry, by the ids the generated mirror carries
  // (src/agent/providerCatalog.generated.ts) — never a list kept by hand here.
  | BuiltinProviderId
  // Self-hosted (custom) OpenAI-compatible endpoints. The id is minted at
  // runtime (`custom:<slug>`); config lives in the Rust custom-provider
  // store, not the static registry. See src/customProviders.ts.
  | `custom:${string}`
  // Runtime-configured CLI agents. They run in the delegate PTY surface using
  // a user-authored command template. See src/customCli.ts.
  | `cli:${string}`;

export type AgentAttachment = {
  path: string;
  content: string;
  /** For image attachments: MIME type (e.g. "image/png"). Text attachments omit it. */
  mime?: string;
  /** For image attachments: the full `data:<mime>;base64,…` URI. When set, this
   *  attachment is an image — the harness sends it to vision-capable models and
   *  the chat renders it, rather than folding it into the message text. */
  dataUri?: string;
  /** Set when the run's own model could not see this image and another model
   *  described it on its behalf (Rust `agent::sight`): `provider/model` of
   *  those eyes. `content` then holds the description and the attachment
   *  reaches the model as text; `dataUri` stays so the thread still draws it. */
  seenBy?: string;
  /** For a dropped PDF: where Klide kept the original, `<sha256>/<name>.pdf`
   *  under the app's `attachments/` folder (`attachment_store.rs`). The model
   *  reads `content`, the extracted text; this only lets the thread reopen
   *  the file (`openStoredAttachment`). */
  stored?: string;
};

export type AgentContextPayload = {
  mode: ProjectContextMode;
  items: ProjectContextItem[];
};

export type AgentContextSnapshot = {
  /** Rust-owned recall frozen at conversation start, including evidence. */
  memory?: { prompt: string; estimatedTokens: number; entries: import("../memory").MemoryEntry[] };
  workspaceRoot: string | null;
  attachments: AgentAttachment[];
  lensItems: ProjectContextItem[];
  estimatedTokens: number;
  omitted: Array<{ reason: string; path?: string; count?: number }>;
};

export type AgentContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; toolCallId: string; name: string; input: unknown };

export type ToolResult = {
  ok: boolean;
  content: string;
  metadata?: Record<string, unknown>;
};

/** Real token accounting reported by the provider, carried on
 *  `assistant_message` events. All fields optional — adapters fill what
 *  their wire format exposes; the UI falls back to estimates when absent. */
export type AgentUsage = {
  promptTokens?: number;
  completionTokens?: number;
  /** Time spent generating the completion, ms (Ollama eval_duration).
   *  The live panel uses this to compute an honest tok/s instead of
   *  wall-clock decode. */
  evalDurationMs?: number;
  /** Time spent processing the prompt, ms (Ollama prompt_eval_duration). */
  promptEvalDurationMs?: number;
  /** Per-turn cost in USD. Provider-reported when available (OpenRouter
   *  sends the real charged amount), else estimated from the pricing table.
   *  Absent for local / subscription / unknown-price models. */
  costUsd?: number;
  /** The context window this turn ran in — Ollama's sized `num_ctx`. The
   *  gauge's denominator when present. Absent for hosted providers, whose
   *  window is a fixed property of the model. */
  contextWindow?: number;
  /** What the window holds once the turn settles, when the provider can say
   *  it exactly: the last call's prompt plus its own output. The gauge's
   *  numerator when present; `promptTokens + completionTokens` otherwise
   *  (which counts a multi-call turn's earlier output twice). */
  contextTokens?: number;
  /** Prompt tokens served from the provider's prompt cache — a part of
   *  `promptTokens`, not added to it. */
  cacheReadTokens?: number;
  /** Prompt tokens written to the cache this turn — also part of `promptTokens`. */
  cacheWriteTokens?: number;
};

/** Provider-turn timing measured by the Rust harness around the provider call
 *  itself, carried on `assistant_message`. `modelMs` is the honest duration:
 *  it excludes tool execution and any pause waiting on diff review, both of
 *  which land between one event's `ts` and the next. */
export type AgentTurnTiming = {
  /** Provider request → final response, ms. */
  modelMs: number;
  /** Provider request → first streamed token, ms. Absent when the turn never
   *  streamed a delta (non-streaming providers). */
  ttftMs?: number;
  /** Opt-in diagnostics of neutral Harness inputs, before Provider encoding. */
  diagnostics?: AgentRequestDiagnostics;
};

export type AgentSetupTiming = {
  contextGatherMs: number;
  toolCatalogMs: number;
  historyReplayMs: number;
  capabilitiesMs: number;
};

export type AgentRequestDiagnostics = {
  /** Selected setup spans, only on the first successful turn of an invocation. */
  setup?: AgentSetupTiming;
  /** Input cloning only; excludes Provider wire serialization. */
  inputBuildMs: number;
  inspectionMs: number;
  attempts: number;
  prompt: {
    change: "no_baseline" | "unchanged" | "appended" | "configuration" | "tools" | "message" | "messages_removed";
    unchangedMessages: number;
    /** Zero-based logical message index. */
    firstChangedMessage?: number;
  };
};

export type PermissionOption = {
  /** The wire name is `optionId`, not `id` — see `standard_gate_options` in
   *  `src-tauri/src/agent/mod.rs`. This mirror said `id` for as long as nobody
   *  read the field; the Rust `frontend_mirror_matches_agent_wire` test now
   *  pins the enclosing event, and AiPanel consumes this type directly. */
  optionId: string;
  label: string;
  behavior: "allow" | "deny" | "ask_later";
  scope?: "once" | "run" | "project" | "user";
};

export type QuestionChoices = {
  options: string[];
  moreModelsFrom?: ProviderId;
  /** `dispatch`: the options are workers and the card walks two steps — which
   *  agent, then which of its models — answering with both as one JSON object,
   *  `{"worker":"codex","model":"default"}`. Absent for a plain list. */
  kind?: "dispatch";
  /** For a dispatch: the agent the call already named; the card opens on the
   *  model step with the agent step one link back. */
  preselected?: ProviderId;
  /** For a dispatch: the model the call already named, drawn as the current
   *  row — one click confirms it, another changes it. */
  preselectedModel?: string;
};

export type PermissionRequest = {
  id: string;
  runId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  summary: string;
  reason: string;
  options: PermissionOption[];
};

export type PermissionDecision =
  /** `via` names a policy that answered in the user's place — the full-auto
   *  rung flipped while the card was up — so a transcript never reads as a
   *  click the user did not make. */
  | {
      behavior: "allow";
      scope: "once" | "run" | "project" | "user";
      pattern?: string;
      via?: "full_auto";
      /** On a worker dispatch: start the worker on the full-auto rung, so it
       *  runs its commands unasked (each still recorded as answered by
       *  policy). Read by the spawn in Rust, ignored by every other gate. */
      workerFullAuto?: boolean;
    }
  | { behavior: "deny"; message?: string }
  | { behavior: "ask_later" };

export type DiffProposal = {
  id: string;
  runId: string;
  toolCallId: string;
  path: string;
  oldContent: string;
  newContent: string;
  oldHash: string;
  newHash: string;
  unifiedDiff: string;
  isCreate: boolean;
  reason?: string;
};

export type DiffDecision =
  /** `scope: "run"` is "Validate all": apply this edit AND auto-apply every
   *  later edit of the live run (the harness remembers it on the run handle;
   *  the panel flips its rung so later turns follow). */
  | { behavior: "apply"; scope?: "run"; /** Answered by policy (auto-accept), not a person. Set by the harness only. */ via?: "auto";
      /** Why the accepted edit still did not reach the file (it changed while
       *  the card waited). Set by the harness only; absent when it landed. */
      notApplied?: string }
  /** `note` is the user's review feedback ("request changes") — the harness
   *  folds it into the rejection tool result so the model revises toward it
   *  instead of abandoning course. */
  | { behavior: "reject"; note?: string; message?: string };

export type AgentRunResult = {
  status: "done" | "cancelled" | "max_turns";
  message?: string;
};

/** Mirrors `AgentError` in `src-tauri/src/agent/types.rs`.
 *
 *  `code` lists exactly what the Harness emits — kept honest by the Rust
 *  `frontend_mirror_matches_error_codes` test against `error_code::ALL`. A
 *  transcript written by an older build may still carry a retired code; that
 *  only affects the `!== "aborted"` comparisons, which stay correct. */
export type AgentError = {
  code:
    | "aborted"
    | "max_turns"
    | "goal_check_failed"
    | "output_limit"
    | "completion_check_failed"
    | "completion_needs_review"
    | "provider_unavailable"
    | "context_window_exceeded"
    | "steering_gave_up"
    | "run_host_failed"
    | "run_deadline"
    | "run_cost_cap"
    | "run_host_disconnected";
  message: string;
  detail?: string;
  retryable: boolean;
};

export type AgentEvent =
  | {
      type: "run_started";
      runId: string;
      cwd: string | null;
      mode: AgentMode;
      provider: ProviderId;
      model: string;
      ts: number;
    }
  | { type: "context_snapshot"; runId: string; snapshot: AgentContextSnapshot; ts: number }
  | {
      type: "user_message";
      runId: string;
      messageId: string;
      text: string;
      attachments: AgentAttachment[];
      ts: number;
    }
  | {
      type: "assistant_delta";
      runId: string;
      messageId: string;
      text: string;
      thinking?: string;
      ts: number;
    }
  | {
      type: "assistant_message";
      runId: string;
      messageId: string;
      content: AgentContentBlock[];
      /** Real provider-reported token accounting for this turn. */
      usage?: AgentUsage;
      /** Measured provider timing for this turn. Absent on messages the
       *  harness authored itself (turn-limit / give-up notices) and on
       *  transcripts written before timing was recorded. */
      timing?: AgentTurnTiming;
      ts: number;
    }
  | {
      type: "tool_call_started";
      runId: string;
      toolCallId: string;
      name: string;
      input: unknown;
      summary: string;
      /** What the Tool *was* at dispatch time — `ToolCapability::wire()` in
       *  Rust. A Tool's name doesn't say what it did: a workspace-defined
       *  command tool carries its author's name, so the Validation contract
       *  used to count zero commands for it. Absent on runs recorded before
       *  the field existed. */
      capability?: string;
      ts: number;
    }
  | {
      type: "tool_progress";
      runId: string;
      toolCallId: string;
      message: string;
      ts: number;
      /** What the app preview is asked for. Only the live event acts. */
      previewInspection?: import("../ipc/design").PreviewInspection;
    }
  | { type: "tool_call_finished"; runId: string; toolCallId: string; result: ToolResult; ts: number }
  /** A tool the *delegate CLI* ran on its own, lifted from its structured
   *  output stream. Deliberately not a `tool_call_started`: Klide neither
   *  chose nor gated it — no capability, no permission prompt, no diff review
   *  — so anything rendering or counting these must keep them apart from calls
   *  the harness dispatched. */
  | {
      type: "observed_tool_call";
      runId: string;
      toolCallId: string;
      /** The delegate that ran it, e.g. `claude-code`. */
      provider: string;
      name: string;
      input: unknown;
      summary: string;
      /** Set when the step ran inside one of the delegate's own sub-agents:
       *  the id of the observed call that started it (Claude Code's `Agent`). */
      parentToolCallId?: string;
      ts: number;
    }
  | { type: "observed_tool_result"; runId: string; toolCallId: string; ok: boolean; content: string; parentToolCallId?: string; ts: number }
  /** The delegate CLI named its session itself (OpenCode titles a session
   *  with a small model after its first message). A suggestion for the
   *  conversation's title; a name the person typed always wins. */
  /** Where one of the delegate's own sub-agents is — started, its current
   *  step, how it ended — keyed by the observed `Agent` call that started it.
   *  A background sub-agent's call settles the moment it launches; this is
   *  what says when it finishes. */
  /** The delegate CLI finished its answer. When the Run does not end right
   *  after, the CLI is waiting on background work it started itself (a
   *  background shell watching CI) and answers again when that work ends. */
  | { type: "observed_turn_ended"; runId: string; ts: number }
  | {
      type: "observed_subagent";
      runId: string;
      toolCallId: string;
      status: ObservedSubagentStatus;
      /** The step in hand, in the CLI's words ("Reading a.txt"). */
      activity?: string;
      tokens?: number;
      steps?: number;
      /** Which of the call's sub-agents, when one call starts several
       *  (omp's `task` list): its index there. */
      item?: number;
      ts: number;
    }
  | { type: "conversation_titled"; runId: string; title: string; ts: number }
  | { type: "permission_requested"; runId: string; request: PermissionRequest; /** The full-auto rung answered it before it went up; absent on a card that waits. */ autoAnswered?: boolean; ts: number }
  | { type: "permission_resolved"; runId: string; requestId: string; decision: PermissionDecision; ts: number }
  | { type: "diff_proposed"; runId: string; proposal: DiffProposal; /** Applied by policy without pausing; absent on a card that waits. */ autoApplied?: boolean; ts: number }
  | { type: "diff_resolved"; runId: string; proposalId: string; decision: DiffDecision; ts: number }
  | { type: "file_changed"; runId: string; path: string; oldHash: string; newHash: string; ts: number }
  /** A file an approved `run_command` left behind — a deck, a PDF, a generated
   *  report. No write tool ran, so there is no diff and no checkpoint behind
   *  it: the harness read the workspace's dirty set either side of the command
   *  and this is what appeared. */
  | { type: "artifact_produced"; runId: string; path: string; bytes: number; created: boolean; ts: number }
  | { type: "run_result"; runId: string; result: AgentRunResult; ts: number }
  | { type: "run_error"; runId: string; error: AgentError; ts: number }
  /** `choices`, when present, are short answers the card draws as rows; a click
   *  answers with the row's text. `moreModelsFrom` names a provider whose whole
   *  catalogue the card also offers through the model picker. */
  | { type: "user_question_requested"; runId: string; requestId: string; question: string; choices?: QuestionChoices; ts: number }
  | { type: "user_question_resolved"; runId: string; requestId: string; answer: string; via?: string; ts: number }
  /** `worker` and `branch` are set when the call handed the task to a Delegate
   *  CLI: the worker id, and the worktree branch it edits on (absent when the
   *  project is not a Git repository and it works in the folder directly). */
  | { type: "subagent_requested"; runId: string; requestId: string; subagent: string; task: string; worker?: string; branch?: string; model?: string; background?: boolean; ts: number }
  /** The child's report. A foreground child's rides its parent's tool step
   *  (the tool result carries the same text). A `background` child's is
   *  written when the report is delivered to the parent's model, and opens a
   *  new response the way `observer_completed` does. */
  /** `commit` is the HEAD the Harness observed in the worker's checkout —
   *  Git evidence, not the worker's claim; absent without a worktree. */
  | { type: "subagent_resolved"; runId: string; requestId: string; result: string; ok?: boolean; background?: boolean; commit?: string; ts: number }
  | { type: "advisor_requested"; runId: string; requestId: string; question: string; ts: number }
  | { type: "advisor_resolved"; runId: string; requestId: string; advice: string; ts: number }
  /** The auto-compactor collapsed the older turns into `summary` to free
   *  context. Emitted by the Harness and persisted to the Transcript, so a
   *  replayed Conversation must render the marker where it happened —
   *  otherwise the reloaded transcript looks like an unbroken conversation
   *  that mysteriously forgot its early turns. */
  /** `kept`: how many events right before the marker stay in the model's
   *  conversation, after the summary. Absent on older markers (none). */
  | { type: "context_compacted"; runId: string; summary: string; kept?: number; contextTokens?: number; costUsd?: number; manual?: boolean; ts: number }
  /** A person replaced or deleted `messageId`: the Conversation's past ends
   *  before that message's turn (`agent/past.ts`). `kept`: how many events
   *  right before this one stay. */
  | { type: "conversation_rewound"; runId: string; messageId: string; kept?: number; ts: number }
  /** What the Harness put in front of the model that nobody typed, recorded
   *  so replay rebuilds the cached prompt. Rust reads it; no surface draws it. */
  | { type: "context_injected"; runId: string; role: string; content: string; beforeUser?: boolean; ts: number }
  | { type: "observer_completed"; runId: string; shellId: string; text: string; contextRecorded?: boolean; ts: number }
  | { type: "steering_injected"; runId: string; reason: string; ts: number }
  /** A Work run's finish line: its frozen acceptance checks ran. `summary` is
   *  the short line ("3 checks passed", "attempt 1 of 3"), or why nothing could be proven. */
  | { type: "completion_checked"; runId: string; verified: boolean; summary: string; ts: number }
  /** An `auto` request settled on this pair. Follows `run_started` (which
   *  already carries the resolved provider/model); `skipped` names each
   *  candidate ranked above the pick and why it was ruled out. */
  | { type: "route_resolved"; runId: string; provider: ProviderId; model: string; reason: string; skipped: string[]; pool?: string[]; ts: number }
  /** OpenRouter's router (`pool` above) answered with this model: the rest of
   *  the Run, and the conversation's origin, are this pair. */
  | { type: "route_locked"; runId: string; provider: ProviderId; model: string; ts: number }
  /** The turn carries photos the run's own model cannot see, and this pair is
   *  about to describe them (Rust `agent::sight`). The fold draws a running
   *  `look_at_image` step per path until `sight_resolved` lands. */
  | { type: "sight_started"; runId: string; provider: ProviderId; model: string; paths: string[]; ts: number }
  /** What the eyes read: one description per photo, verbatim — the same text
   *  the blind model receives — and one reason per photo they could not read. */
  | {
      type: "sight_resolved";
      runId: string;
      provider: ProviderId;
      model: string;
      /** `usage` is what the eyes' own turn cost — tokens, and USD when their
       *  pair is priced. Billed to this conversation: the turn footer and the
       *  Eyes participant's card both add it in. */
      described: { path: string; description: string; usage?: AgentUsage }[];
      dropped: { path: string; reason: string }[];
      ts: number;
    };

export type AgentMessageView = {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  thinking?: string;
  toolName?: string;
  toolCallId?: string;
  attachments?: AgentAttachment[];
};

export type AgentTimelineItem =
  | { type: "tool"; toolCallId: string; name: string; summary: string; status: "running" | "done"; result?: ToolResult }
  | { type: "permission"; request: PermissionRequest; status: "pending" | "resolved" }
  | { type: "diff"; proposal: DiffProposal; status: "pending" | "resolved" }
  | { type: "error"; error: AgentError };

export type AgentRunView = {
  id: string;
  status: AgentRunStatus;
  mode: AgentMode;
  provider: ProviderId;
  model: string;
  messages: AgentMessageView[];
  timeline: AgentTimelineItem[];
  pendingPermission?: PermissionRequest;
  pendingDiff?: DiffProposal;
  context?: AgentContextSnapshot;
  error?: AgentError;
};

export type AgentState = {
  runs: Record<string, AgentRunView>;
  activeRunId: string | null;
};

export type CheckpointEntry = {
  toolCallId: string;
  path: string;
  oldContent: string;
  newContent: string;
  isCreate: boolean;
  workspaceRoot: string;
  ts: number;
};

export type ConversationHistory = {
  source: string;
  messages: { role: "user" | "assistant"; text: string }[];
};

/** A user message a person removed (Retry, Edit, Delete) since the last turn. */
export type RemovedMessage = {
  /** The Transcript's id of it. Absent on a message saved before they carried
   *  one: `text` and `sentAt` name that one. */
  messageId?: string;
  text?: string;
  sentAt?: number;
  removedAt: number;
};

export type StartAgentRunInput = {
  /** The id this message is recorded under, so a later Edit can name it. */
  messageId?: string;
  /** What the person removed since the last turn: Rust ends the past there. */
  rewind?: RemovedMessage[];
  /** Resume a failed turn from its recorded progress, without an inbox wake. */
  retry?: boolean;
  /** Stored locally for retrieval; never inserted into provider messages. */
  conversationHistory?: ConversationHistory;
  /** Client-supplied run id. The AI panel passes its conversation id so the
   *  on-disk transcript shares the convo id and Mission Control can dedupe. */
  runId?: string;
  workspaceRoot: string | null;
  mode: AgentMode;
  provider: ProviderId;
  model: string;
  text: string;
  attachments: AgentAttachment[];
  context?: AgentContextSnapshot;
  systemPrompt?: string;
  skills?: { command: string; name: string; description: string; instructions: string }[];
  disabledTools?: string[];
  /** Context window (num_ctx) for local models — resolved per model from the
   *  detected window or a user override. Omit to use the adapter default. */
  numCtx?: number;
  /** Reply budget (num_predict) for local models. Omit to use provider default. */
  numPredict?: number;
  /** Reflection/thinking preference for models that support it. */
  reflectionLevel?: string;
  /** Max read-only tool calls to run concurrently in one turn (1 = sequential). */
  maxParallelTools?: number;
  /** Max tool turns before handing back to the user. Omit for the harness
   *  default; a runaway-loop guard, not a task-size limit. */
  maxTurns?: number;
  /** Seconds a run_command may run before it's killed. Omit for the harness
   *  default (180s). */
  commandTimeoutSecs?: number;
  /** Optional wall-clock deadline for the whole run, in seconds. Omit for no
   *  deadline; reaching it settles the run as `run_deadline`. */
  runTimeoutSecs?: number;
  /** Seconds before the deadline when tools are withheld so the model can
   *  answer (default 60, capped at half the budget). */
  finalizationReserveSecs?: number;
  /** Optional ceiling, in USD, on this run's own model spend. Checked between
   *  turns; reaching it settles the run as `run_cost_cap`. */
  runCostCapUsd?: number;
  /** Whether file edits pause for diff review. Omit/true = review every edit;
   *  false = auto-accept (edits apply without a prompt; still checkpointed). */
  requireDiffReview?: boolean;
  /** Whether shell commands skip the permission gate. Omit/false keeps the
   *  normal gate (run-scoped approvals + project allowlist); true is the
   *  full-auto rung — commands and web reads (web_fetch / web_search) run as
   *  if allowlisted. Connector writes and peer messages still prompt.
   *  Per-conversation, never persisted. */
  autoApproveCommands?: boolean;
  /** Native agent permission mode, explicitly selected for this conversation. */
  nativePermissionMode?: string;
  /** Optional command to run after an accepted edit/create. */
  testAfterEditCommand?: string;
  /** False when code intelligence is off: a finished run is then not sent back
   *  to fix the errors its edits caused (Rust `agent::edit_errors`). */
  checkEdits?: boolean;
  /** Set when the turn was a `/goal <objective>`: the model's "done" is
   *  checked against `testAfterEditCommand` before the run may end, and a
   *  failing check buys another round (Rust `agent::goal`, default 3). */
  goal?: { objective: string; maxRounds?: number; checkWithoutWork?: boolean };
  /** Unset, only a `/goal`, a Schedule, a Mission or a sub-agent needs a completion contract. */
  requireCompletionVerification?: boolean;
  /** When this run is a spawned sub-agent, the parent run's id. */
  parentId?: string;
  sideQuestionOf?: string;
  /** The user's starred models, sent when `provider` is `auto` so the Rust
   *  router can prefer them. Stars live in this renderer's storage
   *  (favModels.ts); the policy that reads them lives in Rust. */
  preferredModels?: { provider: string; model: string }[];
  /** The pair Harness settings names as the eyes for a model that cannot see
   *  images. Absent = automatic (an installed local vision model, then a hosted
   *  one behind a key). Rust reads it only when a turn carries a photo the
   *  run's model cannot see (`agent::sight`). */
  eyes?: { provider: string; model: string };
  /** Ask Rust to name this conversation (`agent::naming`): sent on a thread's
   *  first turn when nobody has named it. `model` is the pair Settings pins;
   *  absent = automatic. */
  naming?: { model?: { provider: string; model: string } };
  /** Optional durable Mission attempt linkage. Task id and Run id stay distinct. */
  missionId?: string;
  missionTaskId?: string;
  /** A Delegate CLI session this conversation continues; see
   *  `Conversation.delegateSession`. Only a subscription CLI turn reads it. */
  delegateSession?: string;
};

export type ObservedSubagentStatus = "running" | "completed" | "failed" | "stopped";

/** Where a Delegate's own sub-agent is, folded from its `observed_subagent`
 *  events onto the call that started it. */
export type ObservedSubagentState = {
  status: ObservedSubagentStatus;
  activity?: string;
  tokens?: number;
  steps?: number;
  /** First report, epoch ms — the row's clock counts from here. */
  startedMs?: number;
  /** When it settled, epoch ms. */
  endedMs?: number;
};
