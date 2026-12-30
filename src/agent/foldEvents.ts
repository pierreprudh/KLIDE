// The one fold of the Agent event stream. `createFold` turns `AgentEvent`s
// into normalized conversation rows and runs at two paces over the same code:
// the AI panel's live run feeds it one event at a time (through the turn
// driver in `components/ai/turnDriver.ts`), and replay drains a whole
// transcript through `foldAgentEvents`. Both renderers sit on the same rows —
// each has its own row shape (Msg vs RunMessage), so the fold owns the pairing
// logic (user↔assistant, tool-call lifecycle by toolCallId, streamed deltas)
// and the mappers do the trivial shape conversion. The wire format lives once,
// in here — everything downstream is a projection of this fold, never a
// second parse of the events.

import type {
  AgentAttachment,
  AgentContentBlock,
  AgentEvent,
  AgentMode,
  AgentTurnTiming,
  AgentUsage,
  ObservedSubagentState,
  ProviderId,
} from "./types";
import type { Msg } from "../components/ai/types";
import type { RunMessage, RunToolCall } from "../runs";
import { estimateTokens } from "../components/ai/utils";
import { standingEvents } from "./past";
import { OPENROUTER_ROUTER } from "./providers";
import { readPreviewEvidence } from "./previewEvidence";
import type { RunCompletion } from "./completion";

/** The name the describing step wears in the thread. Not a Tool the model
 *  can call (yet) — the harness ran it for the model (Rust `agent::sight`). */
export const SIGHT_TOOL = "look_at_image";

/** What a `look_at_image` step's input says it cost, in USD; 0 when unpriced. */
export function sightCostOf(call: { input?: unknown }): number {
  const usage = (call.input as { usage?: AgentUsage } | undefined)?.usage;
  return usage?.costUsd ?? 0;
}

export type FoldedToolCall = {
  id: string;
  name: string;
  input: unknown;
  summary?: string;
  result?: { content: string; ok: boolean };
  status: "started" | "finished" | "unknown";
  /** Set when a *delegate CLI* ran this itself (its provider id, e.g.
   *  `claude-code`) rather than Klide dispatching it. Klude applied no
   *  capability, no permission prompt and no diff review to these, so every
   *  surface that renders or counts tool work must be able to tell them apart —
   *  that is the whole reason this field exists rather than a silent reuse of
   *  the dispatched-call shape. */
  observedBy?: string;
  /** For a `spawn_subagent` call: the Run id of the child it started, learned
   *  from the `subagent_requested` event (the harness names it
   *  `sub_<parent>_<toolCallId>`). It is the address a surface watches the
   *  child on — the child broadcasts on `agent-run:{id}` like any other Run —
   *  so it is carried on the call rather than re-derived from a parent id the
   *  renderer does not have. */
  childRunId?: string;
  /** For a sub-agent the Delegate CLI started itself (Claude Code's `Agent`):
   *  the observed calls and results it made, in order. They are its steps,
   *  not the turn's, so they ride the call that started them — the row folds
   *  them through this same fold when it is opened. */
  nested?: AgentEvent[];
  /** …and where that sub-agent is, from its `observed_subagent` reports. */
  subagent?: ObservedSubagentState;
  /** A call that starts several sub-agents (omp's `task` list) keeps each
   *  one's reports by its index in that list. */
  subagentItems?: Record<number, ObservedSubagentState>;
};

/** Per-message footer metrics. One type for both paces — a turn must read the
 *  same after a reload as it did live. */
export type AssistantMeta = {
  /** Wall-clock duration from the previous turn boundary (user or tool).
   *  Includes tool execution and diff-review waiting — see `modelMs` for the
   *  provider's own share of it. Replay derives it from event timestamps; the
   *  live path measures it and passes it in via `FoldLiveTiming`. */
  ms?: number;
  /** Provider request → response, ms, as measured in the harness. Absent on
   *  harness-authored messages and on transcripts written before the harness
   *  recorded turn timing. */
  modelMs?: number;
  /** Provider request → first streamed token, ms. */
  ttftMs?: number;
  /** Completion tokens — exact from `AgentUsage` when present, else a
   *  length-based estimate. The mapper decides whether to expose this. */
  tokens?: number;
  tokensEstimate?: number;
  /** Provider-reported prompt tokens, when the usage block carried them. */
  promptTokens?: number;
  /** Share of the prompt the provider served from its prompt cache, 0–100. */
  cachedPct?: number;
  /** Exact provider-reported cache reads; retained alongside the rounded share. */
  cacheReadTokens?: number;
  /** Decode speed in tok/s — never derived from wall clock (see computeMeta). */
  tps?: number;
  /** True iff `tokens` came from the provider, not the estimate. */
  exact?: boolean;
  /** Per-turn cost in USD — provider-reported when present, else estimated
   *  from `FoldOptions.pricing`. Absent for local / subscription turns. */
  costUsd?: number;
};

export type FoldedRow =
  | { kind: "completion"; completion: RunCompletion }
  | {
      kind: "user";
      text: string;
      messageId?: string;
      attachments?: AgentAttachment[];
      /** The `user_message` event's `ts`, epoch ms. */
      ts?: number;
    }
  | {
      kind: "assistant";
      text: string;
      thinking?: string;
      toolCalls: FoldedToolCall[];
      meta?: AssistantMeta;
      /** The `assistant_message` event's `ts`, epoch ms. */
      ts?: number;
      /** The first delta that carried reasoning, epoch ms — the live header's
       *  timer counts from here. Only a streamed row knows it. */
      thinkingStartedAt?: number;
      /** How long the model reasoned before its first visible word (or, with
       *  no text at all, before the turn settled). Derived from event
       *  timestamps, never a stopwatch, so live and replay agree — and absent
       *  when the transcript kept no deltas to measure from. */
      thinkingMs?: number;
      /** What produced THIS turn, from the `run_started` line in effect when
       *  the row opened. Per-row, not per-thread: a conversation continued on
       *  another model has turns from both, and one label over all of them is
       *  wrong for every turn but the last. Absent on rows folded from
       *  transcripts written before the fold read `run_started`. */
      provider?: ProviderId;
      model?: string;
      /** The delegate CLI finished this answer but its Run goes on, waiting
       *  on background work it started (`observed_turn_ended`). Cleared the
       *  moment the CLI speaks or acts again. */
      answerEnded?: boolean;
    }
  | {
      kind: "compaction";
      summary: string;
      contextTokens?: number;
      costUsd?: number;
      source?: "manual";
      /** Conversation rows that preceded the marker — i.e. what the model
       *  stopped seeing verbatim from this point on. Derived here rather than
       *  carried on the wire, which has no count. */
      count: number;
    }
  | { kind: "observer"; shellId: string; ts?: number }
  /** A background worker's report was delivered: a new response opens here,
   *  as after an observer. The child is named so the row can say who, the
   *  observed HEAD so it can say what landed, and the pair this conversation
   *  was on so the row can draw its own mark beside the worker's. */
  | { kind: "workerReport"; childRunId: string; ok: boolean; worker?: string; role?: string; commit?: string; provider?: ProviderId; model?: string; ts?: number }
  | {
      kind: "steering";
      remoteQuestions?: Record<string, string>;
      ts?: number;
      reason: string;
      /** Set when the marker is a Work run's finish-line verdict rather than
       *  a course correction. */
      check?: { verified: boolean };
    }
  | {
      /** The turn above was killed with the process: a later turn began while
       *  it had neither a result nor an error. See `interruptedMsg`. */
      kind: "interrupted";
    };

type AssistantRow = Extract<FoldedRow, { kind: "assistant" }>;

export type FoldPricing = { inputPerMillion: number; outputPerMillion: number } | null;

/** Live-path measurements the fold cannot know from the events alone: the
 *  panel's wall-clock turn duration and its own first-delta TTFT fallback
 *  (for turns the harness recorded no timing for). Purely presentational —
 *  neither may feed the tok/s rule. */
export type FoldLiveTiming = {
  turnMs?: number;
  ttftFallbackMs?: number;
};

/** What one `apply` did: which row indices were created or mutated, and — when
 *  the event closed an assistant turn — that turn's meta. */
export type FoldStep = {
  changed: number[];
  finalizedMeta?: AssistantMeta;
};

export type FoldOptions = {
  /** Per-token list prices for cost estimation when the provider reports no
   *  cost of its own. The replay path passes none: a transcript either carried
   *  the provider's own figure or shows no cost. */
  pricing?: FoldPricing;
  /** Start the fold with one open (still-streaming) empty assistant row. The
   *  live path uses this to adopt the placeholder bubble the panel inserts
   *  before the run's first event arrives. */
  seedOpenAssistant?: boolean;
};

export type FoldHandle = {
  /** Feed one event. Cheap enough for per-token deltas: a delta is a string
   *  append on the open row. Returns which rows it touched. */
  apply(event: AgentEvent, live?: FoldLiveTiming): FoldStep;
  /** The current rows. The array and its row objects are mutated in place by
   *  `apply`; project them (see `foldedRowToMsgs`) before handing to React. */
  rows(): FoldedRow[];
};

export function createFold(opts: FoldOptions = {}): FoldHandle {
  const rows: FoldedRow[] = [];
  const eventTokenTotals = [0];
  const pricing = opts.pricing ?? null;
  let turnStartTs: number | undefined;
  /** A `user_message` opened a turn that nothing has answered or settled yet —
   *  no `assistant_message`, no `run_result`, no `run_error`. The next turn
   *  starting while this is set means the process died before the reply
   *  landed: the Harness writes one of those three on every exit it controls. */
  let turnOpen = false;
  // The still-streaming assistant row deltas accumulate into. Closed by the
  // turn's `assistant_message`, and by any event that means "the next text
  // belongs below me" (tool card, steering marker, user turn) — mirroring how
  // the live view splits a turn's text around its tool cards.
  let open: { row: AssistantRow; idx: number } | null = null;
  // Text this turn has already committed to rows *above* the one still open.
  //
  // A turn's text is split into several rows when work interrupts it — a tool
  // card, a steering marker. The closing `assistant_message` then carries the
  // turn's text *whole*, which is right for one row and wrong for several: it
  // would repeat, in the last row, everything the earlier rows already show.
  // A delegate CLI makes this the normal case rather than an edge one, since
  // its own tool calls interleave with its prose inside a single turn.
  let turnRendered = "";
  // Bank an interrupted row's text and start a new bubble below the card.
  const splitRow = () => {
    if (open) turnRendered += open.row.text;
    open = null;
  };
  // The pair the harness last said it was dispatching with. Every assistant row
  // is stamped with whatever this holds when the row opens, so the stamp is a
  // fact about that turn rather than about the conversation.
  let dispatch: { provider: ProviderId; model: string } | null = null;
  let completionMode: AgentMode | undefined;
  let completed = false;
  let attemptStart = 0;
  const changedFiles = new Set<string>();
  // Which proposal touched which file, and how each apply was answered: a
  // person in an edit card, or policy (`via: "auto"`). A file is "reviewed"
  // only when no edit to it was applied without being looked at.
  const proposalPaths = new Map<string, string>();
  const approvedFiles = new Set<string>();
  const unreviewedFiles = new Set<string>();
  const reviewedFiles = () => [...changedFiles].filter((path) => approvedFiles.has(path) && !unreviewedFiles.has(path));
  // Absent rather than empty, so a run with no reviewed edit keeps its old shape.
  const reviewedField = () => { const reviewed = reviewedFiles(); return reviewed.length ? { reviewed } : {}; };
  // Keyed by path: a command may rewrite the same deck twice in a run, and the
  // last size is the one on disk. `created` stays true once true — the run did
  // make the file, whatever it did to it afterwards.
  const producedFiles = new Map<string, { path: string; bytes: number; created: boolean }>();
  const commands = new Map<string, RunCompletion["commands"][number]>();
  const completionWarnings = new Set<string>();
  const comparisons = new Set<string>();
  let preview: RunCompletion["preview"];
  let previewChanged = false;
  const previewField = () => preview ? { preview } : {};
  const reviewWarnings = () => [
    ...completionWarnings,
    ...(previewChanged && preview ? ["Files changed after the last comparison in the preview."] : []),
  ];

  // A path that also came through a write tool belongs to Changes, not here:
  // that one has a checkpoint behind it, so it can be diffed and reverted.
  const producedArtifacts = () =>
    [...producedFiles.values()].filter((artifact) => !changedFiles.has(artifact.path));

  const newAssistant = (): AssistantRow => ({
    kind: "assistant",
    text: "",
    toolCalls: [],
    provider: dispatch?.provider,
    model: dispatch?.model,
  });

  if (opts.seedOpenAssistant) {
    const seeded = newAssistant();
    rows.push(seeded);
    open = { row: seeded, idx: 0 };
  }

  const lastAssistant = (): { row: AssistantRow; idx: number } | null => {
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.kind === "assistant") return { row, idx: i };
    }
    return null;
  };

  // Walk every assistant row, most-recent first. A tool call can be attached
  // to a non-final assistant (e.g. streamed tool calls interleaved with
  // follow-up text), so we don't just look at the last row.
  const findTool = (
    toolCallId: string,
  ): { call: FoldedToolCall; idx: number } | null => {
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.kind !== "assistant") continue;
      const found = row.toolCalls.find((t) => t.id === toolCallId);
      if (found) return { call: found, idx: i };
    }
    return null;
  };

  const upsertTool = (
    toolCallId: string,
    patch: (t: FoldedToolCall) => void,
  ): number => {
    const existing = findTool(toolCallId);
    if (existing) {
      patch(existing.call);
      return existing.idx;
    }
    // A tool step belongs to its own turn. On replay a delegate's first step
    // (Claude Code's tool search) arrives before any assistant row of the
    // turn exists; the last assistant row is then the *previous* answer, and
    // hanging the step on it made that answer read as work before the answer,
    // folded out of sight. The live path never hit this: it seeds the turn's
    // row before the run starts.
    let host = lastAssistant();
    if (host && rows.slice(host.idx + 1).some((row) => row.kind === "user")) host = null;
    if (!host) {
      const created = newAssistant();
      rows.push(created);
      host = { row: created, idx: rows.length - 1 };
    }
    const created: FoldedToolCall = {
      id: toolCallId,
      name: "tool",
      input: undefined,
      status: "unknown",
    };
    host.row.toolCalls.push(created);
    patch(created);
    return host.idx;
  };

  // Eyes for a blind model (Rust `agent::sight`): the describing step is drawn
  // as a `look_at_image` tool call under the message, running until the eyes
  // answer. On the live path the panel's seeded bubble is already open when
  // `sight_started` arrives, so the calls land on it at once; on replay the
  // event precedes the `user_message` it belongs to, so the calls wait and
  // open the assistant row right after the user row — never above it.
  let sightSeq = 0;
  const sightIds = new Map<string, string>();
  let pendingSight: FoldedToolCall[] = [];
  // What this turn's looks cost, added to the turn's own footer when it
  // closes: the eyes were spent on this answer, so the answer carries them.
  let sightCostUsd = 0;
  const sightCall = (path: string, eyes: string): FoldedToolCall => {
    const id = `sight:${++sightSeq}:${path}`;
    sightIds.set(path, id);
    return { id, name: SIGHT_TOOL, input: { path, eyes }, summary: path, status: "started" };
  };
  const placeSight = (calls: FoldedToolCall[]): number[] => {
    if (calls.length === 0) return [];
    // The seeded live bubble first; an open turn's last row next; else a row
    // of its own (replay, placed right after the user row by the caller).
    let host = open ?? (turnOpen ? lastAssistant() : null);
    if (!host) {
      const created = newAssistant();
      rows.push(created);
      host = { row: created, idx: rows.length - 1 };
    }
    host.row.toolCalls.push(...calls);
    // Whatever streams next belongs under the step, not merged above it.
    open = null;
    return [host.idx];
  };

  // The row whose answer a delegate CLI ended while its Run went on.
  let endedAnswer: { row: AssistantRow; idx: number } | null = null;
  const apply = (event: AgentEvent, live?: FoldLiveTiming): FoldStep => {
    if (event.type === "observed_turn_ended") {
      const host = open ?? lastAssistant();
      if (!host) return { changed: [] };
      host.row.answerEnded = true;
      endedAnswer = host;
      return { changed: [host.idx] };
    }
    // The CLI woke (its background work ended), the Run ended, or a new
    // turn began: nothing is waiting behind that answer any more.
    const resumed = endedAnswer && (event.type === "assistant_delta" || event.type === "observed_tool_call" || event.type === "user_message" || event.type === "run_started" || event.type === "run_result" || event.type === "run_error")
      ? endedAnswer
      : null;
    if (resumed) {
      resumed.row.answerEnded = undefined;
      endedAnswer = null;
    }
    const step = applyEvent(event, live);
    return resumed && !step.changed.includes(resumed.idx) ? { ...step, changed: [resumed.idx, ...step.changed] } : step;
  };
  // The host journal has its own envelope IDs. Keep only the remote questions
  // from the immediately preceding delivery, never the rest of the context.
  let delivery: string | undefined;
  const applyEvent = (event: AgentEvent, live?: FoldLiveTiming): FoldStep => {
    const previousDelivery = delivery;
    delivery = event.type === "context_injected" && event.content.startsWith("[Delivered] ")
      ? event.content : undefined;
    // Legacy markers count raw events, not rendered message rows.
    const before = eventTokenTotals.length - 1;
    let tokens = 0;
    if (event.type === "user_message") tokens = estimateTokens(event.text) + (event.attachments ?? []).reduce((sum, a) => sum + estimateTokens(a.content), 0);
    else if (event.type === "assistant_message") tokens = event.content.reduce((sum, block) => sum + (block.type === "text" ? estimateTokens(block.text) : block.type === "tool_call" ? estimateTokens(block.name + JSON.stringify(block.input)) : 0), 0);
    else if (event.type === "tool_call_finished") tokens = estimateTokens(event.result.content);
    else if (event.type === "context_injected") tokens = estimateTokens(event.content);
    // A delivered completion is already counted on its fenced context_injected.
    else if (event.type === "observer_completed" && !event.contextRecorded) tokens = estimateTokens(event.text);
    else if (event.type === "context_compacted") tokens = estimateTokens(event.summary);
    eventTokenTotals.push(eventTokenTotals[before] + tokens);
    if (settlesTurn(event)) turnOpen = false;
    // A turn that never settled before the next one began was killed with the
    // app. Its rows stay as they were; one marker in their place says why the
    // answer is missing, and the new turn opens below it.
    const interrupted: number[] = [];
    if ((event.type === "run_started" || event.type === "user_message") && turnOpen) {
      turnOpen = false;
      open = null;
      rows.push({ kind: "interrupted" });
      interrupted.push(rows.length - 1);
    }

    if (event.type === "run_started") {
      // Inbox wakes have no user_message to reset the previous turn's clock.
      turnStartTs = event.ts;
      sightCostUsd = 0;
      completionMode = event.mode;
      completed = false;
      attemptStart = open && !open.row.text && !open.row.toolCalls.length ? open.idx : rows.length;
      changedFiles.clear();
      proposalPaths.clear();
      approvedFiles.clear();
      unreviewedFiles.clear();
      producedFiles.clear();
      commands.clear();
      completionWarnings.clear();
      comparisons.clear();
      preview = undefined;
      previewChanged = false;
      dispatch = { provider: event.provider, model: event.model };
      // The live path seeds an open placeholder *before* the run starts, so the
      // row that will carry this turn already exists and has to be stamped
      // here. A row that already carries a pair keeps it: a continuation opens
      // its own row, and restamping would rewrite the turn above it.
      if (open && open.row.model === undefined && open.row.provider === undefined) {
        open.row.provider = dispatch.provider;
        open.row.model = dispatch.model;
        return { changed: [...interrupted, open.idx] };
      }
      return { changed: interrupted };
    }

    // OpenRouter's router answered. The attempt's rows were stamped with the
    // router at `run_started`; they belong to the model that answered.
    if (event.type === "route_locked") {
      dispatch = { provider: event.provider, model: event.model };
      const changed: number[] = [];
      for (let i = attemptStart; i < rows.length; i++) {
        const row = rows[i];
        if (row.kind === "assistant" && row.model === OPENROUTER_ROUTER) {
          row.provider = event.provider;
          row.model = event.model;
          changed.push(i);
        }
      }
      return { changed };
    }

    if (event.type === "user_message") {
      turnOpen = true;
      turnStartTs = event.ts;
      open = null;
      turnRendered = "";
      rows.push({
        kind: "user",
        text: event.text,
        messageId: event.messageId,
        attachments: event.attachments?.length ? event.attachments : undefined,
        ts: event.ts,
      });
      const userIdx = rows.length - 1;
      sightCostUsd = pendingSight.reduce((sum, c) => sum + sightCostOf(c), 0);
      const placed = placeSight(pendingSight);
      pendingSight = [];
      return { changed: [...interrupted, userIdx, ...placed] };
    }

    if (event.type === "sight_started") {
      const eyes = `${event.provider}/${event.model}`;
      const calls = event.paths.map((path) => sightCall(path, eyes));
      // Live: the seeded bubble (or an open turn) takes the step now. Replay:
      // the user row has not been written yet — hold the step for it.
      if (open || turnOpen) return { changed: placeSight(calls) };
      pendingSight.push(...calls);
      return { changed: [] };
    }

    if (event.type === "sight_resolved") {
      const eyes = `${event.provider}/${event.model}`;
      const changed: number[] = [];
      const settle = (path: string, result: { content: string; ok: boolean }, usage?: AgentUsage) => {
        const finish = (t: FoldedToolCall) => {
          t.result = result;
          t.status = "finished";
          if (usage) t.input = { ...(t.input as Record<string, unknown>), usage };
        };
        const id = sightIds.get(path);
        const waiting = id ? pendingSight.find((c) => c.id === id) : undefined;
        if (waiting) {
          finish(waiting);
          return;
        }
        if (id) {
          changed.push(upsertTool(id, finish));
          // Placed already (live), so the turn footer learns the cost here.
          sightCostUsd += usage?.costUsd ?? 0;
          return;
        }
        // A step the fold never saw start (an older transcript, a dropped
        // event) still gets its row, placed the way a start would have been.
        const call = sightCall(path, eyes);
        finish(call);
        if (open || turnOpen) {
          changed.push(...placeSight([call]));
          sightCostUsd += usage?.costUsd ?? 0;
        } else pendingSight.push(call);
      };
      // A transcript from before the event carried its descriptions has
      // neither list; the described attachments on its user message still say
      // who looked.
      for (const d of event.described ?? []) settle(d.path, { content: d.description, ok: true }, d.usage);
      for (const d of event.dropped ?? []) settle(d.path, { content: d.reason, ok: false });
      return { changed: [...new Set(changed)] };
    }

    if (event.type === "assistant_delta") {
      if (!open) {
        const created = newAssistant();
        rows.push(created);
        open = { row: created, idx: rows.length - 1 };
      }
      open.row.text += event.text;
      if (event.thinking) {
        open.row.thinking = (open.row.thinking ?? "") + event.thinking;
        open.row.thinkingStartedAt ??= event.ts;
      }
      // The first visible word closes the thinking span.
      if (event.text && open.row.thinkingStartedAt !== undefined && open.row.thinkingMs === undefined) {
        open.row.thinkingMs = Math.max(0, event.ts - open.row.thinkingStartedAt);
      }
      return { changed: [open.idx] };
    }

    if (event.type === "assistant_message") {
      const text = remainingText(extractAssistantText(event.content), turnRendered);
      const eventThinking = event.content
        .filter(isThinkingBlock)
        .map((b) => b.text)
        .join("")
        .trim();
      const toolBlocks = event.content.filter(isToolCallBlock);

      const ms =
        live?.turnMs ??
        (turnStartTs !== undefined && event.ts >= turnStartTs
          ? event.ts - turnStartTs
          : undefined);
      turnStartTs = event.ts;

      // Finalize the streaming row when one is open, else start a fresh one —
      // each `assistant_message` is one turn, live and on replay alike.
      let target: { row: AssistantRow; idx: number };
      if (open) {
        target = open;
        open = null;
      } else {
        const created = newAssistant();
        rows.push(created);
        target = { row: created, idx: rows.length - 1 };
      }
      const { row, idx } = target;
      // Empty final text with streamed deltas → keep the streamed content.
      row.text = text || row.text;
      row.thinking = eventThinking || row.thinking || undefined;
      // A turn that thought and then went straight to tools (or said nothing)
      // never had a first word — the settle is the span's end.
      if (row.thinking && row.thinkingStartedAt !== undefined && row.thinkingMs === undefined) {
        row.thinkingMs = Math.max(0, event.ts - row.thinkingStartedAt);
      }
      for (const b of toolBlocks) {
        if (row.toolCalls.some((t) => t.id === b.toolCallId)) continue;
        row.toolCalls.push({
          id: b.toolCallId,
          name: b.name,
          input: b.input,
          status: "unknown",
        });
      }
      const meta = computeMeta(row.text, row.thinking, ms, event.usage, event.timing, {
        ttftFallbackMs: live?.ttftFallbackMs,
        pricing,
      });
      if (meta && sightCostUsd > 0) {
        meta.costUsd = (meta.costUsd ?? 0) + sightCostUsd;
        sightCostUsd = 0;
      }
      row.meta = meta ?? undefined;
      row.ts = event.ts;
      turnRendered = "";
      return { changed: [idx], finalizedMeta: meta ?? undefined };
    }

    if (event.type === "tool_call_started") {
      if (event.name === "preview_inspect" && event.capability === "inspect_preview") {
        if ((event.input as { verification?: unknown } | null)?.verification === "compare") comparisons.add(event.toolCallId);
      }
      if (event.capability === "run_command" || (!event.capability && event.name === "run_command")) {
        const input = event.input as { command?: unknown } | null;
        commands.set(event.toolCallId, {
          id: event.toolCallId,
          label: typeof input?.command === "string" ? input.command : event.summary || event.name,
          status: "unknown",
        });
      }
      const idx = upsertTool(event.toolCallId, (t) => {
        t.name = event.name;
        t.input = event.input;
        t.summary = event.summary;
        t.status = "started";
      });
      // A tool card sits below the turn's text; whatever streams next belongs
      // in a new bubble under the card, not merged above it.
      splitRow();
      return { changed: [idx] };
    }

    if (event.type === "tool_call_finished") {
      if (comparisons.delete(event.toolCallId)) {
        const evidence = event.result.ok && readPreviewEvidence(event.result.metadata?.previewComparison);
        if (evidence) {
          preview = evidence;
          previewChanged = false;
        }
      }
      const command = commands.get(event.toolCallId);
      if (command) {
        command.status = event.result.ok ? "passed" : "failed";
        command.output = event.result.content.length > 2000
          ? `Last 2,000 characters of output:\n${event.result.content.slice(-2000)}`
          : event.result.content;
      }
      const idx = upsertTool(event.toolCallId, (t) => {
        t.result = { content: event.result.content, ok: event.result.ok };
        t.status = "finished";
      });
      return { changed: [idx] };
    }

    // A step of a call that is still running — a worker's setup script runs
    // between its card and its Run. Written onto the call's input like the
    // dispatch facts below, so the row that reads the call can say it.
    if (event.type === "tool_progress") {
      const idx = upsertTool(event.toolCallId, (t) => {
        const input = t.input && typeof t.input === "object" && !Array.isArray(t.input)
          ? { ...(t.input as Record<string, unknown>) }
          : {};
        input.stage = event.message;
        t.input = input;
      });
      return { changed: [idx] };
    }

    // The worker a dispatch actually went to is decided on the card, not in
    // the call: Kit may name Claude Code and the user pick OpenRouter. The
    // event carries what was decided — worker, branch, model — so it is
    // written onto the call's own input, and every row that reads the call
    // (the delegated-to line, the participants strip) says who really took it.
    if (event.type === "subagent_requested") {
      const prefix = `sub_${event.runId}_`;
      if (!event.requestId.startsWith(prefix)) return { changed: [] };
      const idx = upsertTool(event.requestId.slice(prefix.length), (t) => {
        // The child's address, whether or not a worker took the task: a
        // subagent on our own model is watchable too.
        t.childRunId = event.requestId;
        if (!event.worker) return;
        const input = t.input && typeof t.input === "object" && !Array.isArray(t.input)
          ? { ...(t.input as Record<string, unknown>) }
          : {};
        input.worker = event.worker;
        if (event.branch) input.branch = event.branch;
        if (event.model) input.model = event.model;
        if (event.background) input.background = true;
        t.input = input;
      });
      return { changed: [idx] };
    }

    // A background worker's report lands later, in a turn of its own. A
    // foreground child's resolution is already on its tool result, so only
    // the background one opens a row — the same shape as an observer's.
    if (event.type === "subagent_resolved") {
      if (!event.background) return { changed: [] };
      let worker: string | undefined;
      let role: string | undefined;
      for (let i = rows.length - 1; i >= 0 && !worker; i--) {
        const row = rows[i];
        if (row.kind !== "assistant") continue;
        const call = row.toolCalls.find((t) => t.childRunId === event.requestId);
        if (!call) continue;
        const input = (call.input ?? {}) as Record<string, unknown>;
        if (typeof input.worker === "string") worker = input.worker;
        if (typeof input.subagent === "string") role = input.subagent;
      }
      splitRow();
      turnOpen = true;
      turnStartTs = event.ts;
      turnRendered = "";
      completed = false;
      attemptStart = rows.length;
      changedFiles.clear();
      proposalPaths.clear();
      approvedFiles.clear();
      unreviewedFiles.clear();
      producedFiles.clear();
      commands.clear();
      completionWarnings.clear();
      comparisons.clear();
      preview = undefined;
      previewChanged = false;
      rows.push({
        kind: "workerReport",
        childRunId: event.requestId,
        ok: event.ok ?? true,
        worker,
        role,
        commit: event.commit,
        provider: dispatch?.provider,
        model: dispatch?.model,
        ts: event.ts,
      });
      return { changed: [rows.length - 1] };
    }

    // Work a delegate CLI did on its own. Same row shape as a dispatched call
    // so the conversation reads consistently, tagged with who ran it so nothing
    // downstream can claim Klide gated it.
    if ((event.type === "observed_tool_call" || event.type === "observed_tool_result") && event.parentToolCallId) {
      const host = findTool(event.parentToolCallId);
      if (host) {
        host.call.nested = [...(host.call.nested ?? []), event];
        return { changed: [host.idx] };
      }
    }

    if (event.type === "observed_subagent") {
      const host = findTool(event.toolCallId);
      if (!host) return { changed: [] };
      const item = event.item;
      const was = item === undefined ? host.call.subagent : host.call.subagentItems?.[item];
      const settled = event.status !== "running";
      const state: ObservedSubagentState = {
        status: event.status,
        activity: settled ? undefined : event.activity ?? was?.activity,
        tokens: event.tokens ?? was?.tokens,
        steps: event.steps ?? was?.steps,
        startedMs: was?.startedMs ?? event.ts,
        endedMs: settled ? event.ts : undefined,
      };
      if (item === undefined) host.call.subagent = state;
      else host.call.subagentItems = { ...host.call.subagentItems, [item]: state };
      return { changed: [host.idx] };
    }

    if (event.type === "observed_tool_call") {
      const idx = upsertTool(event.toolCallId, (t) => {
        t.name = event.name;
        t.input = event.input;
        t.summary = event.summary;
        t.status = "started";
        t.observedBy = event.provider;
      });
      splitRow();
      return { changed: [idx] };
    }

    if (event.type === "observed_tool_result") {
      const idx = upsertTool(event.toolCallId, (t) => {
        t.result = { content: event.content, ok: event.ok };
        t.status = "finished";
      });
      return { changed: [idx] };
    }

    if (event.type === "diff_proposed") proposalPaths.set(event.proposal.id, event.proposal.path);
    // An accepted edit that never reached the file reviewed nothing in it.
    if (event.type === "diff_resolved" && event.decision.behavior === "apply" && !event.decision.notApplied) {
      const path = proposalPaths.get(event.proposalId);
      if (path) (event.decision.via === "auto" ? unreviewedFiles : approvedFiles).add(path);
    }

    if (event.type === "file_changed") {
      if (preview) previewChanged = true;
      changedFiles.add(event.path);
      return { changed: [] };
    }

    if (event.type === "artifact_produced") {
      const seen = producedFiles.get(event.path);
      producedFiles.set(event.path, {
        path: event.path,
        bytes: event.bytes,
        created: seen?.created || event.created,
      });
      return { changed: [] };
    }

    if (event.type === "permission_resolved" && event.decision.behavior === "deny") {
      completionWarnings.add("A permission was denied. Review the conversation for work that may have been skipped.");
      return { changed: [] };
    }

    if (event.type === "run_result" && event.result.status === "done" && completionMode === "goal" && !completed) {
      completed = true;
      splitRow();
      const answer = rows.slice(attemptStart).reverse().find((row) => row.kind === "assistant" && row.text.trim());
      const outcome = event.result.message?.trim() || (answer?.kind === "assistant" ? answer.text.trim().split(/\n\s*\n/)[0] : "") || "Run completed. Review the recorded evidence below.";
      rows.push({ kind: "completion", completion: {
        runId: event.runId,
        completedAt: event.ts,
        outcome: outcome.slice(0, 280) + (outcome.length > 280 ? "…" : ""),
        files: [...changedFiles],
        ...reviewedField(),
        artifacts: producedArtifacts(),
        commands: [...commands.values()].map((command) => ({ ...command })),
        ...previewField(),
        warnings: reviewWarnings(),
      } });
      return { changed: [rows.length - 1] };
    }

    // An attempt that stopped early still left work on disk — the edits it
    // applied before it died are real, unreviewed files, and inline diff rows
    // are the only trace of them. So a stop earns the same entry point, with
    // `stopped` set so nothing about it reads as a finished result. Gated on
    // evidence: a failure that changed nothing already says everything in its
    // "Run failed" line, and a second row there would be noise.
    if (
      (event.type === "run_error" ||
        (event.type === "run_result" && event.result.status !== "done")) &&
      completionMode === "goal" &&
      !completed &&
      (changedFiles.size > 0 || commands.size > 0 || !!preview)
    ) {
      completed = true;
      splitRow();
      const reason =
        event.type === "run_error"
          ? event.error.message.trim()
          : event.result.message?.trim() ||
            (event.result.status === "max_turns"
              ? "The run hit its turn cap."
              : "The run was stopped.");
      rows.push({
        kind: "completion",
        completion: {
          runId: event.runId,
          completedAt: event.ts,
          outcome: reason.slice(0, 280) + (reason.length > 280 ? "…" : ""),
          files: [...changedFiles],
          ...reviewedField(),
          artifacts: producedArtifacts(),
          commands: [...commands.values()].map((command) => ({ ...command })),
          ...previewField(),
          warnings: [
            "The run stopped before finishing — this work is partial.",
            ...reviewWarnings(),
          ],
          stopped: true,
        },
      });
      return { changed: [rows.length - 1] };
    }

    if (event.type === "context_compacted") {
      // The auto-compactor collapsed the older turns for the *model*. The
      // transcript still holds them all, so replay renders everything — but it
      // has to render the marker too, or a reloaded conversation looks like an
      // unbroken thread that mysteriously forgot its early turns.
      // Where it happened: at the start of a Run that is right under the
      // turn's message — the first step of the response, which folds it in
      // (`groupToolRuns`) — mid-run among the steps, between turns on its own.
      // The live panel draws it in the same place.
      const at = rows.length;
      rows.splice(at, 0, {
        kind: "compaction",
        summary: event.summary,
        ...(event.costUsd !== undefined ? { costUsd: event.costUsd } : {}),
        ...(event.manual ? { source: "manual" as const } : {}),
        ...((event.contextTokens !== undefined || (event.kept ?? 0) > 0) ? {
          contextTokens: event.contextTokens ?? (
            estimateTokens(`[Earlier conversation compacted to save context]\n${event.summary}`) +
            eventTokenTotals[before] - eventTokenTotals[Math.max(0, before - (event.kept ?? 0))]
          ),
        } : {}),
        count: at,
      });
      if (open && open.idx >= at) open.idx += 1;
      if (attemptStart >= at) attemptStart += 1;
      return { changed: rows.map((_, i) => i).slice(at) };
    }

    if (event.type === "observer_completed") {
      // An observer starts a fresh response without inventing a user message.
      splitRow();
      turnOpen = true;
      turnStartTs = event.ts;
      turnRendered = "";
      completed = false;
      attemptStart = rows.length;
      changedFiles.clear();
      proposalPaths.clear();
      approvedFiles.clear();
      unreviewedFiles.clear();
      producedFiles.clear();
      commands.clear();
      completionWarnings.clear();
      comparisons.clear();
      preview = undefined;
      previewChanged = false;
      rows.push({ kind: "observer", shellId: event.shellId, ts: event.ts });
      return { changed: [rows.length - 1] };
    }

    if (event.type === "steering_injected" || event.type === "completion_checked") {
      const marker: FoldedRow = event.type === "completion_checked"
        ? { kind: "steering", reason: event.summary, check: { verified: event.verified } }
        : { kind: "steering", reason: event.reason };
      if (previousDelivery && event.type === "steering_injected" && event.reason.startsWith("Agent message")) {
        const fence = previousDelivery.match(/\n\n<<(klide-delivery-[a-f0-9]+) \[/)?.[1];
        if (fence) {
          for (const match of event.reason.matchAll(/question from @(peer_[a-f0-9]{32}) \((env_[a-f0-9]+)\)/g)) {
            const header = '\n\n<<' + fence + ' [question ' + match[2] + ' from @' + match[1] + ']\n';
            const start = previousDelivery.indexOf(header);
            if (start < 0) continue;
            const end = previousDelivery.indexOf('\n' + fence + '>>', start + header.length);
            if (end < 0) continue;
            (marker.remoteQuestions ??= {})[match[2]] = previousDelivery.slice(start + header.length, end);
            marker.ts = event.ts;
          }
        }
      }
      // Budget bookkeeping stays in the event log. It is not a new speaker
      // or a response boundary, and must not split one stretch of tool work.
      // The coverage-review lines are the same kind of machinery; runs from
      // before `completion_checked` recorded them as steering.
      if (event.type === "steering_injected" && (/^Finalization reserve — \d+ of \d+ tool turns left$/.test(event.reason)
        || /^Last of \d+ tool turns — answering without tools$/.test(event.reason)
        || /^Independently reviewing acceptance coverage — /.test(event.reason)
        || /^Repairing reviewer format /.test(event.reason))) {
        return { changed: [] };
      }
      // A marker that lands before the turn has said anything — an agent
      // message delivered at the turn boundary is the usual case — goes
      // *above* the still-empty open row, which then receives the turn's
      // text. Splitting here would strand an empty assistant row above the
      // marker, and the panel would draw a second model mark for it.
      if (open && open.idx === rows.length - 1 && !open.row.text && !open.row.thinking && open.row.toolCalls.length === 0) {
        rows.splice(open.idx, 0, marker);
        open.idx += 1;
        return { changed: [open.idx - 1, open.idx] };
      }
      splitRow();
      rows.push(marker);
      return { changed: [rows.length - 1] };
    }

    return { changed: [] };
  };

  return { apply, rows: () => rows };
}

/** Replay pace: drain a whole transcript through the same fold — what is
 *  still in the Conversation, that is (`past.ts`). */
export function foldAgentEvents(events: AgentEvent[]): FoldedRow[] {
  const fold = createFold();
  for (const event of standingEvents(events)) fold.apply(event);
  return fold.rows();
}

/** What is left of a turn's whole text once the rows above have had their say.
 *
 *  `already` is the text banked from rows this turn split off. When the whole
 *  text still begins with it — the normal case, since both are built from the
 *  same stream — only the remainder belongs in the last row. When it does not
 *  (a provider that returns cleaned-up text rather than what it streamed), the
 *  whole text is kept: showing a line twice is a blemish, dropping one is a
 *  lie.
 */
function remainingText(text: string, already: string): string {
  if (!already) return text;
  for (const prefix of [already, already.trimStart(), already.trim()]) {
    if (prefix && text.startsWith(prefix)) return text.slice(prefix.length);
  }
  return text;
}

/** The one "text of an assistant message" rule: concatenated text blocks.
 *  Shared by the fold, AiPanel's subagent/advisor report accumulation, and
 *  the advisor consult — they must agree on what the model "said". */
export function extractAssistantText(content: AgentContentBlock[]): string {
  return content.filter(isTextBlock).map((b) => b.text).join("");
}

function computeMeta(
  text: string,
  thinking: string | undefined,
  ms: number | undefined,
  usage: AgentUsage | undefined,
  timing: AgentTurnTiming | undefined,
  extra: { ttftFallbackMs?: number; pricing: FoldPricing },
): AssistantMeta | null {
  const hasUsage = usage?.completionTokens !== undefined;
  const estimated = estimateTokens(text) + estimateTokens(thinking ?? "");
  const tokens = hasUsage ? usage!.completionTokens! : estimated;
  // Decode window, best source first: the provider's own eval duration, then
  // the harness-measured provider time minus TTFT. Wall clock is never used —
  // it includes every tool call and diff-review pause of the turn, so a
  // wall-clock tok/s is a lie both live and on replay.
  const decodeMs =
    usage?.evalDurationMs !== undefined && usage.evalDurationMs > 0
      ? usage.evalDurationMs
      : timing !== undefined
        ? timing.modelMs - (timing.ttftMs ?? 0)
        : undefined;
  // A measured window only counts when the answer actually streamed over it.
  // A turn whose text lands in one burst at the end (a headless CLI turn, a
  // provider that flushes the whole message) has TTFT ≈ model time, so the
  // "decode" is the few ms between first and last chunk — 1,168 tokens over
  // 0.27s read as 4,278 tok/s. Provider-reported eval time is always trusted.
  const burst =
    usage?.evalDurationMs === undefined &&
    timing !== undefined &&
    decodeMs !== undefined &&
    (decodeMs < 1000 || decodeMs < timing.modelMs * 0.05);
  const tps =
    tokens > 0 && decodeMs !== undefined && decodeMs > 100 && !burst
      ? Math.round(tokens / (decodeMs / 1000))
      : undefined;
  if (ms === undefined && !tokens && tps === undefined && timing === undefined) return null;
  // Per-turn cost: the provider's own figure wins (OpenRouter reports the real
  // charged amount); otherwise token counts × list price when the caller
  // supplied pricing. Local / subscription turns leave costUsd undefined.
  const costUsd =
    usage?.costUsd !== undefined
      ? usage.costUsd
      : extra.pricing && usage?.promptTokens !== undefined && usage?.completionTokens !== undefined
        ? (usage.promptTokens * extra.pricing.inputPerMillion +
            usage.completionTokens * extra.pricing.outputPerMillion) /
          1_000_000
        : undefined;
  return {
    ms,
    modelMs: timing?.modelMs,
    ttftMs: timing?.ttftMs ?? extra.ttftFallbackMs,
    tokens: tokens || undefined,
    tokensEstimate: hasUsage ? undefined : estimated || undefined,
    promptTokens: usage?.promptTokens,
    cacheReadTokens: usage?.cacheReadTokens,
    cachedPct:
      usage?.cacheReadTokens !== undefined && usage.promptTokens
        ? Math.round((usage.cacheReadTokens / usage.promptTokens) * 100)
        : undefined,
    tps,
    exact: hasUsage,
    costUsd,
  };
}

function isTextBlock(
  b: AgentContentBlock,
): b is { type: "text"; text: string } {
  return b.type === "text";
}
function isThinkingBlock(
  b: AgentContentBlock,
): b is { type: "thinking"; text: string } {
  return b.type === "thinking";
}
function isToolCallBlock(
  b: AgentContentBlock,
): b is {
  type: "tool_call";
  toolCallId: string;
  name: string;
  input: unknown;
} {
  return b.type === "tool_call";
}

// ── Mappers ──────────────────────────────────────────────────────────────
// Each consumer picks the field it cares about. The AI panel keeps separate
// `role: "tool"` rows for tool results (so the renderer can show the call
// info and the result on distinct rows). Mission Control folds tool calls
// into the assistant's `tools` field with full lifecycle.

/** Presentation options for the Msg projection. Replay passes none; the live
 *  view tags rows with its delegate flags and shows "Running…" placeholders
 *  for calls that have started but not finished. */
export type FoldedMsgView = {
  delegate?: { delegateConsole?: boolean; delegateProvider?: string; delegateHeadless?: true };
  runningPlaceholders?: boolean;
};

/** The one compaction-marker Msg. Shared by the replay mapper below and the
 *  live `context_compacted` handler in AiPanel — the marker must read the
 *  same in both; only `count` differs by what each side could see. */
export function compactionMsg(count: number, summary: string, contextTokens?: number, costUsd?: number, source: "agent" | "manual" = "agent"): Msg {
  return {
    role: "system",
    // Plain-text fallback for serialization and search.
    content: `Compacted ${count} earlier message${count === 1 ? "" : "s"} to free context.`,
    // Older events carry no manual/automatic distinction; the unobtrusive
    // agent row stays their default. New manual markers keep their layout.
    compaction: { count, summary, source, ...(contextTokens !== undefined ? { contextTokens } : {}), ...(costUsd !== undefined ? { costUsd } : {}) },
  };
}

/** Project one row into the AI panel's Msg shape. Rows are independent, so
 *  the live path can re-project only the rows an event touched and keep every
 *  other Msg reference stable across renders. */
export function foldedRowToMsgs(row: FoldedRow, view: FoldedMsgView = {}): Msg[] {
  if (row.kind === "completion") {
    return [{ role: "system", content: row.completion.outcome, completion: row.completion }];
  }
  if (row.kind === "user") {
    return [
      {
        role: "user",
        content: row.text,
        messageId: row.messageId,
        attachments: row.attachments,
        ts: row.ts,
      },
    ];
  }
  if (row.kind === "compaction") {
    return [compactionMsg(row.count, row.summary, row.contextTokens, row.costUsd, row.source)];
  }
  if (row.kind === "observer") {
    return [{ role: "system", content: "Background observer finished", observer: { shellId: row.shellId }, ts: row.ts }];
  }
  if (row.kind === "workerReport") {
    return [{
      role: "system",
      content: row.ok ? "Background worker reported" : "Background worker failed",
      workerReport: { childRunId: row.childRunId, ok: row.ok, worker: row.worker, role: row.role, commit: row.commit, provider: row.provider, model: row.model },
      ts: row.ts,
    }];
  }
  if (row.kind === "steering") {
    return [
      {
        role: "system",
        content: row.reason,
        ...(row.remoteQuestions && { remoteQuestions: row.remoteQuestions, ts: row.ts }),
        steering: row.check ? { reason: row.reason, check: row.check } : { reason: row.reason },
      },
    ];
  }
  if (row.kind === "interrupted") {
    return [interruptedMsg()];
  }
  const msgs: Msg[] = [
    {
      role: "assistant",
      content: row.text,
      // What ran this turn — `run_started` already types its provider as a
      // `ProviderId`, so this travels the whole fold without a cast.
      provider: row.provider,
      model: row.model,
      thinking: row.thinking,
      thinkingStartedAt: row.thinkingStartedAt,
      thinkingMs: row.thinkingMs,
      toolCalls: row.toolCalls.length
        ? row.toolCalls.map((t) => ({
            id: t.id,
            name: t.name,
            // The raw input object, not a JSON string — the renderer's
            // structured rows (spawn_subagent, path summaries) read fields
            // off it, and the memory summarizer extracts file paths from it.
            args: t.input,
            childRunId: t.childRunId,
            ...(t.observedBy ? { observedBy: t.observedBy } : {}),
            ...(t.nested ? { nested: t.nested } : {}),
            ...((t.observedBy || t.name === "spawn_subagent") && t.result?.ok === false ? { failed: true } : {}),
            ...(t.subagent ? { subagent: t.subagent } : {}),
            ...(t.subagentItems ? { subagentItems: t.subagentItems } : {}),
          }))
        : undefined,
      ...(row.answerEnded ? { answerEnded: true as const } : {}),
      meta: row.meta
        ? {
            ms: row.meta.ms,
            modelMs: row.meta.modelMs,
            ttftMs: row.meta.ttftMs,
            tokens: row.meta.tokens,
            promptTokens: row.meta.promptTokens,
            cachedPct: row.meta.cachedPct,
            cacheReadTokens: row.meta.cacheReadTokens,
            tps: row.meta.tps,
            exact: row.meta.exact,
            costUsd: row.meta.costUsd,
          }
        : undefined,
      ts: row.ts,
      ...view.delegate,
    },
  ];
  for (const t of row.toolCalls) {
    if (t.result) {
      msgs.push({
        role: "tool",
        content: t.result.content,
        toolName: t.name,
        toolCallId: t.id,
        observedBy: t.observedBy,
      });
    } else if (view.runningPlaceholders && t.status === "started") {
      msgs.push({
        role: "tool",
        // Same "Running …" convention for both, so the row renders as pending
        // either way. For an observed call it names the delegate's own step.
        content: `Running ${t.observedBy ? (t.summary ?? t.name) : t.name}...`,
        toolName: t.name,
        toolCallId: t.id,
        observedBy: t.observedBy,
      });
    }
  }
  return msgs;
}

/**
 * The panel line for a turn the app was closed on. The fold draws it once a
 * later turn is written (an open turn followed by another); for the tail of a
 * transcript only the panel can, because only it knows Rust holds no live run
 * — `followConversationRun` appends this same line there.
 */
/**
 * Whether this event ends a turn. A normal finish writes no `run_result` — the
 * answer itself is the end — but an assistant message that only asks for
 * tools is the middle of a turn: a run killed while that call waited (on an
 * approval, on the command) left a transcript ending there, and it must read
 * as interrupted, not answered.
 */
export function settlesTurn(event: AgentEvent): boolean {
  if (event.type === "run_result" || event.type === "run_error") return true;
  return event.type === "assistant_message" && !event.content.some((block) => block.type === "tool_call");
}

export function interruptedMsg(): Msg {
  return { role: "system", content: "Interrupted", runInterrupted: true };
}

export function foldedToMsgs(rows: FoldedRow[]): Msg[] {
  return rows.flatMap((row) => foldedRowToMsgs(row));
}

export function foldedToRunMessages(rows: FoldedRow[]): RunMessage[] {
  const out: RunMessage[] = [];
  for (const row of rows) {
    if (row.kind === "user") {
      out.push({ role: "user", text: row.text });
      continue;
    }
    // `RunMessage.role` is "user" | "assistant" by wire contract (the Rust
    // struct and every Delegate adapter agree), so AI-panel transcript
    // annotations have no row to occupy in Mission Control.
    if (row.kind === "observer" || row.kind === "workerReport" || row.kind === "compaction" || row.kind === "steering" || row.kind === "completion" || row.kind === "interrupted") continue;
    if (!row.text.trim() && row.toolCalls.length === 0) continue;
    out.push({
      role: "assistant",
      text: row.text,
      tools: row.toolCalls.length
        ? row.toolCalls.map(toRunToolCall)
        : undefined,
    });
  }
  return out;
}

function toRunToolCall(t: FoldedToolCall): RunToolCall {
  return {
    id: t.id,
    name: t.name,
    input: t.input,
    summary: t.summary,
    result: t.result?.content,
    ok: t.result?.ok,
    status: t.status,
  };
}
