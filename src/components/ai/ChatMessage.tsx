import { Fragment, memo, useEffect, useId, useMemo, useState, type ReactElement, type ReactNode } from "react";
import type { Msg } from "./types";
import { DelegateConsole } from "../lazySurfaces";
import {
  COORDINATION_TOOL_NAMES,
  parseDeliveryReason,
  parseHeadsUp,
  peerName,
  usePeerIndex,
  type DeliveredEnvelopeRef,
  type PeerAgent,
  type PeerIndex,
} from "./coordinationPeers";
import { readCoordinationSnapshot, type CoordinationEnvelope, type CoordinationEnvelopeSnapshot } from "../../agent/coordination";
import { DotGridLoader, ProviderLogo, ToolIcon } from "./icons";
import { AskIcon, CheckIcon, ChevronIcon, CompactIcon } from "../../icons";
import "./askCard.css";
import { SIGHT_TOOL } from "../../agent/foldEvents";
import { eyesName } from "./sight";
import { formatCost } from "../../runs";
import type { ResponseCost, ResponseStats } from "./responseCost";
import { ConnectorMark } from "../linkMark";
import { renderMarkdown, splitThinking, stripPlanJson } from "../markdown";
import { providerName } from "../../agent/providers";
import type { ProviderId } from "../../agent/types";
import { conversationMark } from "../../modelIdentity";
import { AgentMark } from "../fileMarks";
import { codingAgentMark } from "./agentMark";
import { KIT_LABEL } from "../../agent/kit";
import { formatElapsed, useElapsed } from "./WorkingRow";
import { MissionCard, MissionReportCard, parsePlanMissionReceipt } from "./MissionCard";
import { liftLetteredChoices } from "./QuestionCard";

import { MIN_STACKED_CALLS, PLAN_MISSION_TOOL, USER_QUESTION_TOOL, isSpeakingCall, dropVerdictMark, gradeAnswer, questionArgs, toolCallKey, toolRunLabel, withoutAnswerKey, type QuestionVerdict } from "./toolRuns";
import { isTraySubagentCall } from "./turnSubagents";
import { SubagentPermissionCard, SubagentWatchBody, SubagentWatchLine, WorkerCancelButton, useSubagentWatch } from "./SubagentWatcher";
import { WorkerBranchActions } from "./WorkerBranchActions";
import { childTranscriptRows, isWatchable, neverStarted } from "./subagentWatch";
import { foldAgentEvents, foldedToMsgs } from "../../agent/foldEvents";

// The thinking block: a disclosure line and, under it, the reasoning as one
// run of quiet prose. Open by default while the message is still streaming
// (no content yet), collapsed once the answer arrives — matches Claude Code's
// "thought process" disclosure.
//
// Reasoning is prose, never a document: its newlines fold to spaces, and a
// fence the model *mentions* ("the wrapper is ```html") must not open a code
// block in the middle of a sentence (DeepSeek, 2026-10-12 — every mention of
// a fence cut the thought into boxes). A tagged fence becomes the language
// word in code; a bare one disappears.
export function normalizeThinking(text: string): string {
  return text
    .replace(/```(\w+)?/g, (_, lang: string | undefined) => (lang ? `\`${lang}\`` : ""))
    .replace(/\n+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** The one disclosure line a conversation draws: a quiet label in the UI
 *  face — "Worked for 19.4s", "Thought for 0.5s" — and a small chevron after
 *  it that turns down when the line is open. Both the folded run and a
 *  thought on its own are this line, so the reader learns one control. */
export function FoldLine({ expanded, children, trailing }: { expanded: boolean; children: ReactNode; trailing?: ReactNode }) {
  return (
    <>
      <span style={{ flexShrink: 0 }}>{children}</span>
      <span
        aria-hidden
        className="klide-fold-chev"
        style={{
          display: "grid",
          placeItems: "center",
          width: 12,
          height: 22,
          flexShrink: 0,
          opacity: 0.7,
          // A disclosure that points at what it will show: right while the
          // rows wait beside it, down once they are under it.
          transform: expanded ? "rotate(90deg)" : "none",
          transition: "transform var(--motion-slow) var(--ease-out)",
        }}
      >
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9 5l7 7-7 7" />
        </svg>
      </span>
      {trailing}
    </>
  );
}

/** Shared by the fold row and a thought's summary: the same face, size,
 *  colour, rule underneath. */
export const foldLineStyle = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  minWidth: 0,
  fontFamily: "var(--font-ui)",
  fontSize: 13,
  lineHeight: "22px",
  color: "var(--fg-subtle)",
} as const;

export function ThinkingBlock({
  text,
  streaming,
  startedAt,
  thinkingMs,
}: {
  text: string;
  streaming: boolean;
  /** Epoch ms reasoning began — the live timer counts from here. */
  startedAt?: number;
  /** Settled reasoning span; drawn as "Thought for 4.2s" when known. */
  thinkingMs?: number;
}) {
  // The same line as a folded run (`ToolRunRow`). On its own — a thought
  // before an answer that called nothing — it carries the rule a fold row
  // does; inside a fold's body it is one row among the work, and the rule
  // goes (`.klide-tool-run-body .klide-think`, tokens.css).
  return (
    <details open={streaming} className={`klide-think${streaming ? " is-streaming" : ""}`} style={{ margin: 0 }}>
      {/* The hairline spans the conversation, as the fold row's does; only the
          label and chevron take the click (tokens.css `.klide-think`). */}
      <summary style={{ ...foldLineStyle, width: "100%", padding: 0, listStyle: "none", userSelect: "none" }}>
        <FoldLine expanded={false}>
          {streaming ? <LiveLabel label="Thinking" startedAt={startedAt} /> : thinkingMs !== undefined ? `Thought for ${formatElapsed(thinkingMs)}` : "Thought process"}
        </FoldLine>
      </summary>
      <div
        style={{
          margin: "8px 0 6px",
          paddingLeft: 12,
          borderLeft: "1px solid var(--border)",
          fontSize: 12,
          lineHeight: 1.6,
          color: "var(--fg-subtle)",
        }}
      >
        {renderMarkdown(normalizeThinking(text))}
      </div>
    </details>
  );
}

// The live header: a shimmer sweeping through "Thinking" / "Working" and a
// timer beside it, the same pair the Working row wears — one language for
// "the model is busy". Its own component so the 100ms tick re-renders only
// this label, never the reasoning body or the fold's rows under it.
function LiveLabel({ label, startedAt }: { label: string; startedAt?: number }) {
  const elapsed = useElapsed(startedAt);
  // Its own flex box: the fold line wraps its children in a plain span, so
  // the gap between the word and the clock has to be this element's.
  return (
    <span style={{ display: "inline-flex", alignItems: "baseline", gap: 6 }}>
      <span className="ai-working-label">{label}</span>
      <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, fontVariantNumeric: "tabular-nums" }}>{elapsed}</span>
    </span>
  );
}

// Every flavour of "the model is thinking out loud" a message can carry,
// merged in arrival order: the structured block the adapter captured
// (Anthropic / Ollama), an inline `<think>…</think>` leak, and the bare
// plan-JSON fallback smaller local models emit. One reader for all three, so
// the thinking block and the fold rule (toolRuns.ts) agree on what a turn
// said out loud.
export function extractThinking(m: Msg): string {
  if (m.role !== "assistant") return "";
  const { thinking: inlineThinking, content: cleaned } = splitThinking(m.content);
  const { thinking: planThinking } = stripPlanJson(cleaned);
  return [m.thinking, inlineThinking, planThinking].filter(Boolean).join("\n\n");
}

// Pull the most human-meaningful value out of a tool's args for the inline
// summary — `read_file README.md`, not a JSON block. Live events pass the
// input object; transcript replay passes it JSON-stringified.
function summarizeArgs(args: unknown): string {
  let v: unknown = args;
  if (typeof v === "string") {
    const raw: string = v;
    try {
      v = JSON.parse(raw);
    } catch {
      return raw.slice(0, 80);
    }
  }
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    for (const key of ["path", "pattern", "query", "url", "command", "title", "text"]) {
      const val = o[key];
      if (typeof val === "string" && val) return val.length > 80 ? val.slice(0, 79) + "…" : val;
    }
    const first = Object.values(o).find((x) => typeof x === "string" && x) as string | undefined;
    if (first) return first.length > 80 ? first.slice(0, 79) + "…" : first;
    const keys = Object.keys(o);
    return keys.length ? `{ ${keys.join(", ")} }` : "";
  }
  return "";
}

// A delegation stays inline: worker identity, a thin activity rail, and one
// status disclosure. Behind it, two things and no more: the facts of the
// dispatch — model, branch, Run id — as a short list, and the child's own
// rows. The receipt's sentence is written for the model ("You are not
// waiting for it…") and is not drawn; the child's brief and its completion
// are not drawn either, because the row above already says both.
function SubagentCallRow({ args, childRunId, settled, receipt, declined, setupFailure, workspaceRoot }: { args: unknown; childRunId?: string; settled: boolean; receipt?: string; declined?: boolean; setupFailure?: string; workspaceRoot?: string | null }) {
  const setupFailed = setupFailure !== undefined;
  const setupCancelled = /^(?:The worktree setup was cancelled|The worker dispatch was cancelled)/.test(setupFailure ?? "");
  // A failed setup keeps its worktree (agent/tool_handlers.rs says where);
  // the script's own output is everything after that first paragraph.
  const keptWorktree = setupFailure?.match(/kept at (\S+) for a look/)?.[1];
  const setupOutput = setupFailure?.split("\n\n").slice(1).join("\n\n").trim();
  const o = (args ?? {}) as Record<string, unknown>;
  // The worktree setup runs between the card and the child's Run; its
  // progress is the line's word until the child exists.
  const rawStage = typeof o.stage === "string" && o.stage ? o.stage : undefined;
  const subagent = typeof o.subagent === "string" ? o.subagent : "subagent";
  const worker = typeof o.worker === "string" && o.worker.trim() ? (o.worker.trim() as ProviderId) : null;
  // The model the worker was started on, once the card decided it — the
  // fold writes it onto the call. A CLI on its own default carries none.
  const workerModel = worker && typeof o.model === "string" && o.model.trim() && o.model !== "default" ? o.model.trim() : null;
  // The worktree branch the child edits on, from `subagent_requested`;
  // absent when it worked directly in the project folder.
  const branch = typeof o.branch === "string" && o.branch.trim() ? o.branch.trim() : null;
  const task = typeof o.task === "string" ? o.task.replace(/\s+/g, " ").trim() : "";

  // A background dispatch settles its call at once while the child is still
  // working, so the call being settled says nothing about the child: keep
  // following it until its own transcript settles. Unless there is no child:
  // a dispatch cancelled at its card never registered a Run, so the model's
  // own `background: true` must not keep the row waiting on a start that
  // cannot come — that is how "Starting…" and its clock ran forever.
  const started = !!childRunId;
  const background = o.background === true || !!receipt;
  const live = !setupFailed && (!settled || (background && started));
  // While the child works, its own Run is the only thing happening — watch it.
  // Once the report lands the parent shows that instead, and the child's rows
  // stay one click away (fetched only if that click comes).
  const [opened, setOpened] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const toggle = () => { setRevealed(true); setOpened((was) => !was); };
  const watch = useSubagentWatch(childRunId, !!childRunId && (live || opened));
  // Only once its transcript has been read: an unresolved call whose child
  // actually died with the app would otherwise flash "starting" and vanish.
  const watching = !!childRunId && live && watch.loaded && isWatchable(watch.activity);
  // A worker over capacity has its Run id but no Run until a slot frees
  // (agent/worker_slots.rs): "Queued: …" is its word until its first event.
  const stage = !childRunId
    ? rawStage
    : watch.events.length === 0 && live ? rawStage : undefined;
  const rows = useMemo(
    () => (revealed && watch.events.length ? childTranscriptRows(foldedToMsgs(foldAgentEvents(watch.events)), task) : []),
    [revealed, watch.events, task],
  );
  const facts: Array<[string, string]> = [];
  if (workerModel) facts.push(["Model", workerModel]);
  if (branch) facts.push(["Branch", branch]);
  if (childRunId) facts.push(["Run", childRunId]);
  if (background) facts.push(["Dispatch", "background"]);
  // A worker dispatch is announced in the conversation's own voice, as a
  // sentence of the answer, so a parent that dispatched without a word still
  // says what it did. From the first frame, so the row never shifts under it.
  const sentLine = worker && !declined && !setupFailed
    ? `I'm sending a worker: ${providerName(worker)} will work on it${background ? " in the background, and I'll tell you when it reports" : ""}.`
    : null;
  const activity = declined ? neverStarted("Cancelled at its dispatch card.")
    : setupFailed ? neverStarted(setupCancelled ? "Cancelled during setup." : "Setup failed before the worker started.")
    : !watch.loaded && !live ? { ...watch.activity, status: "done" as const } : watch.activity;
  return (
    <>
    {sentLine && <div style={{ marginTop: 8 }}>{renderMarkdown(sentLine)}</div>}
    <div className="klide-worker" data-child-run={childRunId} style={{ margin: "8px 0", scrollMarginTop: 72, minWidth: 0, padding: "10px 12px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
        {worker && <ProviderLogo id={worker} size={14} />}
        <span style={{ fontSize: 13, fontWeight: 500, color: "var(--fg-strong)" }}>{worker ? providerName(worker) : `@${subagent}`}</span>
        {worker && <span style={{ fontSize: 12, color: "var(--fg-subtle)" }}>{subagent}</span>}
        <WorkerCancelButton key={childRunId} runId={live && !setupFailed && !declined ? childRunId : undefined} active={isWatchable(activity)} />
      </div>
      <div style={{ margin: "10px 0 0 7px", padding: "1px 0 2px 18px", borderLeft: "1px solid var(--border)", minWidth: 0 }}>
        {task && <div style={{ fontSize: 13, color: "var(--fg)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: opened ? "normal" : "nowrap", overflowWrap: "anywhere" }}>{task}</div>}
        <SubagentWatchLine
          activity={activity}
          open={opened} onToggle={toggle} hasRows={started} stage={stage}
        />
        {/* Once the worker is done, its branch waits on the operator: merge
            it or drop it, here, without a trip to Mission Control. */}
        {/* A failed setup is part of this delegation, not a report of its
            own: its output sits on the same spine, quiet, and the worktree
            it left behind can be dropped from here. */}
        {setupFailed && setupOutput && (
          <div style={{ marginTop: 6, fontFamily: "var(--font-mono)", fontSize: 11.5, lineHeight: 1.55, color: "var(--fg-dim)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {setupOutput}
          </div>
        )}
        {setupFailed && keptWorktree && workspaceRoot && (
          <WorkerBranchActions workspaceRoot={workspaceRoot} path={keptWorktree} discardOnly />
        )}
        {settled && !watching && !declined && !setupFailed && branch && workspaceRoot && (
          <WorkerBranchActions workspaceRoot={workspaceRoot} branch={branch} />
        )}
        <div className="klide-subagent-reveal" data-open={opened ? "true" : "false"} inert={!opened}>
          <div>
            {revealed && facts.length > 0 && (
              <div style={{ display: "grid", gridTemplateColumns: "max-content minmax(0, 1fr)", columnGap: 12, rowGap: 3, marginTop: 8, fontSize: 11, lineHeight: 1.5 }}>
                {facts.map(([label, value]) => (
                  <Fragment key={label}>
                    <span style={{ color: "var(--fg-dim)" }}>{label}</span>
                    <span style={{ fontFamily: "var(--font-mono)", color: "var(--fg-subtle)", overflowWrap: "anywhere" }}>{value}</span>
                  </Fragment>
                ))}
              </div>
            )}
            {revealed && (
              // One spine for the whole delegation — the column's — so the
              // child's rows hang off the same line as its brief, one size
              // down, rather than off a second rail of their own.
              <div className="ai-msg-in" style={{ marginTop: 12 }}>
                {rows.length === 0 ? (
                  <span style={{ fontSize: 12, color: "var(--fg-dim)" }}>
                    {watch.loaded ? "Nothing on its transcript yet." : "Reading its transcript…"}
                  </span>
                ) : (
                  rows.map((row, i) => <div key={i}>{renderMessageBody(row, false, { nested: true })}</div>)
                )}
              </div>
            )}
          </div>
        </div>
        {/* The child's own gate, drawn here because nothing else is attached to
            its channel: a worker that asks before a command would otherwise wait
            on nobody until it timed out. */}
        {childRunId && watching && watch.activity.pendingPermission && (
          <SubagentPermissionCard runId={childRunId} request={watch.activity.pendingPermission} />
        )}
      </div>
    </div>
    </>
  );
}

/** What the Harness hands the model for a question the operator skipped
 *  (src-tauri/src/agent/tool_handlers.rs). The card says "Skipped" instead. */
const SKIPPED_ANSWER = "[user skipped this question]";

/** The question a run asked and what the operator answered, kept in the
 *  conversation after the live card above the composer has gone.
 *
 *  Drawn the way the GitHub observer card is (`GithubObserverCard`,
 *  `askCard.css`): the ask mark large beside a bold title, then an indicator
 *  and two lines — the question, and the answer under it in the strong face.
 *  It stands in for the mono `userAnswerQuestion` row and the `└ answer`
 *  under it, which drew the one moment that was a conversation as
 *  machinery. A skipped question leaves the indicator empty and says
 *  "Skipped" in the dim face rather than quoting the harness's note. */
function AnsweredQuestionCard({ args, answer, verdict: replied }: { args: unknown; answer: string; verdict?: QuestionVerdict }) {
  const o = questionArgs(args);
  const asked = typeof o.question === "string" ? o.question.trim() : "";
  const choices = Array.isArray(o.choices) ? o.choices.filter((c): c is string => typeof c === "string") : [];
  // Answers the model wrote into the question and offered as bare letters
  // leave the question here as they do on the live card, and a bare letter
  // answer reads as the line it picked.
  const lifted = liftLetteredChoices(asked, choices);
  const question = lifted?.question ?? asked;
  const said = answer.trim();
  const skipped = said === "" || said === SKIPPED_ANSWER;
  const letter = said.replace(/[.)]$/, "").toUpperCase();
  const picked = lifted?.options.find((line) => line === said || line.startsWith(`${letter}. `));
  const shown = picked ?? said;
  // A question that carried its answer key is marked the moment it is
  // answered; otherwise the reply's ✅ / ❌ marks it once it arrives.
  const verdict = skipped ? undefined : gradeAnswer(said, o.correct) ?? replied;
  return (
    <section className={`ask-card ${skipped ? "ask-card-skipped" : verdict === "wrong" ? "ask-card-wrong" : "ask-card-answered"}`} aria-label={verdict ? `Question answered ${verdict === "right" ? "correctly" : "incorrectly"}` : "Question answered"}>
      <span className="ask-card-mark" aria-hidden="true"><AskIcon size={24} /></span>
      <div className="ask-card-head">
        <span className="ask-card-title">Question</span>
        {question && <span className="ask-card-question">{question}</span>}
      </div>
      <span className="ask-card-indicator" aria-hidden="true">{skipped ? "" : verdict === "wrong" ? "✕" : "✓"}</span>
      <span className="ask-card-answer">{skipped ? "Skipped" : shown}</span>
    </section>
  );
}

// A background worker's report opened this response. The row is the link
// between the two agents, drawn the way two conversations talking are: the
// worker's mark, a short hairline, this conversation's mark — then who
// reported, and the commit the Harness observed. Click it to scroll back to
// the dispatch row the report answers; the report itself stays one click
// away there. The answer below is Kit's reading of it.
const REPORT_MARK = 14;
const REPORT_TRACK = 44;
function WorkerReportRow({ report }: { report: NonNullable<Extract<Msg, { role: "system" }>["workerReport"]> }) {
  const worker = report.worker ? (report.worker as ProviderId) : null;
  const mine = conversationMark(report.model, report.provider, REPORT_MARK) ?? { node: <AgentMark size={11} />, label: KIT_LABEL };
  const [hover, setHover] = useState(false);
  const jump = () => {
    if (typeof document === "undefined") return;
    const target = document.querySelector(`[data-child-run="${CSS.escape(report.childRunId)}"]`);
    target?.scrollIntoView({ behavior: "smooth", block: "center" });
  };
  const mark = (node: ReactNode, label: string) => (
    <span aria-hidden style={{ display: "grid", placeItems: "center", width: REPORT_MARK, height: REPORT_MARK, flexShrink: 0 }} title={label}>{node}</span>
  );
  return (
    <button
      type="button"
      onClick={jump}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      aria-label={`${worker ? providerName(worker) : "Background worker"}${report.role ? ` ${report.role}` : ""} ${report.ok ? "reported" : "failed"} — show the dispatch`}
      title="Show the dispatch"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 7,
        margin: "12px 0 5px",
        padding: 0,
        border: "none",
        background: "none",
        font: "inherit",
        fontSize: 12,
        color: "var(--fg-dim)",
        cursor: "default",
        textAlign: "left",
        opacity: hover ? 1 : 0.78,
        transition: "opacity var(--motion-fast) var(--ease-out)",
      }}
    >
      {mark(worker ? <ProviderLogo id={worker} size={REPORT_MARK} /> : <AgentMark size={11} />, worker ? providerName(worker) : "Background worker")}
      <span aria-hidden style={{ width: REPORT_TRACK, height: 1, flexShrink: 0, background: "color-mix(in srgb, var(--border-strong) 55%, transparent)" }} />
      {mark(mine.node, mine.label)}
      <span style={{ color: "var(--fg-subtle)", marginLeft: 2 }}>{worker ? providerName(worker) : "Background worker"}</span>
      {report.role && <span style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}>{report.role}</span>}
      <span>{report.ok ? "reported" : "failed"}</span>
      {report.commit && (
        <>
          <span aria-hidden>·</span>
          <span style={{ fontFamily: "var(--font-mono)", fontSize: 11.5, color: "var(--fg-subtle)" }}>{report.commit.slice(0, 7)}</span>
        </>
      )}
    </button>
  );
}

// A subagent dispatched by an embedded `@role` mention runs *beside* the main
// answer rather than inside a tool call, so its progress has nowhere else to
// show. Same watcher, same line — the only difference is where the child's id
// came from (the message, not the call).
function BackgroundSubagentReport({
  role,
  runId,
  pending,
  content,
}: {
  role: string;
  runId?: string;
  pending: boolean;
  content: string;
}) {
  const [opened, setOpened] = useState(false);
  const watch = useSubagentWatch(runId, !!runId && (pending || opened));
  const rows = useMemo(
    () => (opened && watch.events.length ? foldedToMsgs(foldAgentEvents(watch.events)) : []),
    [opened, watch.events],
  );
  return (
    <div className="klide-worker" style={{ margin: "4px 0 8px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 500, letterSpacing: "0.01em", color: "var(--accent)", marginBottom: 4 }}>
        <span>@{role}</span>
        <WorkerCancelButton key={runId} runId={runId} active={pending && isWatchable(watch.activity)} />
        {/* Without a run id to watch there is still something to say. */}
        {pending && !runId && <span style={{ color: "var(--fg-dim)", fontWeight: 400 }}> · working…</span>}
      </div>
      {runId && ((pending && watch.loaded) || opened) && (
        <SubagentWatchLine
          activity={watch.activity}
          open={opened}
          onToggle={() => setOpened((was) => !was)}
          hasRows={watch.events.length > 0}
        />
      )}
      {opened && (
        <SubagentWatchBody>
          {rows.length === 0 ? (
            <span style={{ fontSize: 12, color: "var(--fg-dim)" }}>
              {watch.loaded ? "Nothing on its transcript yet." : "Reading its transcript…"}
            </span>
          ) : (
            rows.map((row, i) => <div key={i}>{renderMessageBody(row)}</div>)
          )}
        </SubagentWatchBody>
      )}
      {content.trim() && (
        <div style={{ marginTop: 4, padding: "8px 11px", fontSize: 12.5, lineHeight: 1.55, color: "var(--fg-subtle)", background: "color-mix(in srgb, var(--bg-elevated) 60%, var(--bg))", border: "1px solid var(--border)", borderLeft: "2px solid var(--accent)", borderRadius: "var(--radius-sm)" }}>
          {renderMarkdown(content)}
        </div>
      )}
    </div>
  );
}

function coordinationArg(args: unknown, key: string): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function AgentCoordinationCallRow({ name, args, count = 1 }: { name: string; args: unknown; count?: number }) {
  const titles = usePeerIndex();
  const targetId = coordinationArg(args, name === "agent_send" ? "toRunId" : "runId")
    || coordinationArg(args, "fromRunId");
  // A Run id is a conversation id, so the thread's own title is its name.
  const target = targetId ? peerName(targetId, titles) : "";
  const body = coordinationArg(args, "body");
  const kind = coordinationArg(args, "kind") || "instruction";
  const waits = !!args
    && typeof args === "object"
    && !Array.isArray(args)
    && (args as Record<string, unknown>).waitForReply === true;
  const action = name === "agent_send"
    ? (kind === "question" || waits ? "Asked" : "Messaged")
    : name === "agent_wait"
      ? "Waiting for"
      : name === "agent_cancel"
        ? "Cancelling"
        : name === "agent_read_result"
          ? "Reading result from"
          : name === "agent_feed"
            ? "Caught up on the project"
            : name === "agent_peek"
              ? "Looked at"
            : "Checked agent network";
  return <CoordinationLine verb={action} peerId={targetId} peer={target} peerAgent={titles.get(targetId)?.provider} body={body} count={count} />;
}

// The one line every agent-to-agent event is drawn as — the sender's call
// ("Asked @peer · body"), the receiver's delivery ("Asked by @peer · body"),
// and a message still waiting for its turn. The verb, the peer by thread
// title, the sentence. A long body folds open under it.
function CoordinationLine({
  verb,
  peerId,
  peer,
  peerAgent,
  body,
  count = 1,
  trailing,
  margin = "5px 0 -3px",
}: {
  verb: string;
  peerId: string;
  peer: string;
  peerAgent?: PeerAgent | null;
  body: string;
  /** How many identical messages this one line stands for. */
  count?: number;
  /** The right end: what is still to happen, when anything is. */
  trailing?: ReactNode;
  margin?: string;
}) {
  const mark = peerAgent && codingAgentMark(peerAgent, 13);
  const preview = body.length > 96 ? `${body.slice(0, 95)}…` : body;
  const folds = body.length > 96;
  const [hover, setHover] = useState(false);
  return (
    // Quieter than the prose around it — a line about the plumbing, not the
    // conversation. Full strength under the pointer.
    <details
      style={{ margin, opacity: hover ? 1 : 0.72, transition: "opacity var(--motion-fast) var(--ease-out)" }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <summary
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 7,
          padding: 0,
          cursor: "default",
          listStyle: "none",
          userSelect: "none",
          minWidth: 0,
        }}
      >
        <span style={{ fontSize: 12, color: "var(--fg-subtle)", flexShrink: 0 }}>{verb}</span>
        {peer && (
          <span
            title={peerId}
            style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0, maxWidth: "40%", fontFamily: "var(--font-mono)", fontSize: 11.5, fontWeight: 500, color: "var(--accent)" }}
          >
            {mark && <span aria-hidden="true" style={{ display: "inline-flex", flexShrink: 0 }}>{mark.node}</span>}
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>@{peer}</span>
          </span>
        )}
        {preview && (
          <span title={body} className="ai-coordination-preview">
            {preview}
          </span>
        )}
        {count > 1 && (
          <span style={{ fontSize: 12, color: "var(--fg-dim)", flexShrink: 0, fontVariantNumeric: "tabular-nums" }} title={`${count} identical messages`}>
            · ×{count}
          </span>
        )}
        {trailing && <span style={{ ...COMPACT_MONO, color: "var(--fg-dim)", flexShrink: 0 }}>{trailing}</span>}
      </summary>
      {folds && (
        <div style={{ margin: "3px 0 3px 13px", padding: "6px 10px", fontSize: 12, lineHeight: 1.55, color: "var(--fg-subtle)", background: "color-mix(in srgb, var(--bg-elevated) 60%, var(--bg))", border: "1px solid var(--border)", borderRadius: "var(--radius-sm)", whiteSpace: "pre-wrap" }}>
          {body}
        </div>
      )}
    </details>
  );
}

// A shell call's only interesting arg is the command line itself — expanded,
// it reads as a command, not as the JSON envelope it travelled in. Covers the
// harness tool and the delegate CLIs' names for the same thing.
function commandArg(name: string, args: unknown): string | null {
  if (!/^(run_command|bash|shell)$/i.test(name)) return null;
  let v: unknown = args;
  if (typeof v === "string") {
    const raw: string = v;
    try {
      v = JSON.parse(raw);
    } catch {
      return raw.trim() || null;
    }
  }
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const cmd = (v as Record<string, unknown>).command;
    if (typeof cmd === "string" && cmd.trim()) return cmd;
  }
  return null;
}

// Minimalist tool-call line, à la Claude Code's `⏺ Read(file)`: one slim
// mono row — tool glyph, tool name, primary arg — expandable to the full
// args JSON (or, for a shell call, the bare command line).
/** A result row the call above it owns — drawn under the call, so what came
 *  back sits with what asked for it. `active` while the tool is still running. */
export type AttachedResult = { msg: Extract<Msg, { role: "tool" }>; active: boolean };

// Every call keeps its icon and name, a second `read_file` included: a bare
// path on a branch read as the first call's result, not a call of its own.
// A turn that speaks *and* makes a wall of calls — "I'll set up a todo list
// and read the code", then seven `update_todo_list` rows — keeps its sentence
// in view and folds the rows under it, behind the same "N tool calls" row a
// prose-free stretch gets from AiPanel. The sentence is the agent explaining
// itself; the rows are the machinery it explained. Open while the work is
// still running, so the only thing moving on screen is never hidden.
function InlineToolRun({ count, working, children }: { count: string; working: boolean; children: ReactNode }) {
  const [opened, setOpened] = useState(false);
  const open = opened || working;
  return (
    <>
      <ToolRunRow label={count} expanded={open} onToggle={() => setOpened((was) => !was)} />
      <div className="klide-tool-run-body" data-open={open ? "true" : "false"}>
        <div>{children}</div>
      </div>
    </>
  );
}

function ToolCallRow({ name, args, count = 1, result, childRunId, workspaceRoot, onOpenRun, verdict }: { name: string; args: unknown; count?: number; result?: AttachedResult; childRunId?: string; workspaceRoot?: string | null; onOpenRun?: (runId: string) => void; verdict?: QuestionVerdict }) {
  // A planned Mission is drawn, not printed: the card reads the draft the
  // receipt names and carries the operator's approval. Until the receipt
  // lands, or if the call failed, the row is an ordinary tool call.
  // The card is the call: a "plan_mission <title>" row above a card whose
  // header says the same title read as two objects for one gesture.
  const receipt = name === PLAN_MISSION_TOOL && result && !result.active ? parsePlanMissionReceipt(result.msg.content) : null;
  if (receipt) return <MissionCard receipt={receipt} workspaceRoot={workspaceRoot} onOpenRun={onOpenRun} />;
  // A question, once answered, is the exchange itself: the card replaces the
  // mono row and its result. While the run still waits, the live card above
  // the composer carries the question and the plain row is enough here.
  if (name === USER_QUESTION_TOOL && result && !result.active) return <AnsweredQuestionCard args={args} answer={result.msg.content} verdict={verdict} />;
  // Still open: the row and its disclosure never show the answer key.
  if (name === USER_QUESTION_TOOL) args = withoutAnswerKey(args);
  const call =
    isTraySubagentCall({ name, args }, result?.msg.content) ? (
      // Kit's own sub-agent works in the tray above the composer; the
      // conversation keeps one line for the call, and its report under it.
      <CoordinationLine verb="Asked" peerId={coordinationArg(args, "subagent")} peer={coordinationArg(args, "subagent") || "sub-agent"} body={coordinationArg(args, "task")} />
    ) : name === "spawn_subagent" ? (
      // The child is still going until a *real* report lands. The pending
      // "Running spawn_subagent…" placeholder is attached as a result too, so
      // "has a result" is not "settled" — that read would hide the live
      // watcher for the whole time it exists to cover.
      // "Dispatched …" and "The user declined to dispatch …" are the tool's own
      // sentences (agent/tool_handlers.rs); the declined one is the card's
      // Cancel button, and no child Run exists behind it.
      <SubagentCallRow args={args} childRunId={childRunId} settled={!!result && !/^Running /.test(result.msg.content)} receipt={result && /^Dispatched /.test(result.msg.content) ? result.msg.content : undefined} declined={!!result && !result.active && /^The user declined to dispatch /.test(result.msg.content)} setupFailure={result && !result.active && /^(?:The worktree setup (?:failed|was cancelled)|The worker dispatch was cancelled)/.test(result.msg.content) ? result.msg.content : undefined} workspaceRoot={workspaceRoot} />
    ) : COORDINATION_TOOL_NAMES.has(name) ? (
      <AgentCoordinationCallRow name={name} args={args} count={count} />
    ) : (
      <ToolCallDisclosure name={name} args={args} />
    );
  // The delegation row owns its live status line — "Starting…" before the
  // child has a Run id, the child's own activity after — so the tool
  // placeholder would repeat the same running animation underneath it.
  // Keep actual reports.
  if (!result || (name === "spawn_subagent" && /^(Running |Dispatched |The worktree setup (?:failed|was cancelled)|The worker dispatch was cancelled)/.test(result.msg.content))) return call;
  return (
    <>
      {call}
      <ToolResultRow content={result.msg.content} active={result.active} toolName={result.msg.toolName} observedBy={result.msg.observedBy} nested />
    </>
  );
}

/** A connector call reads as the tool it ran, not the door it went through:
 *  `add_issue_comment  pierreprudh/KLIDE`, behind GitHub's mark — never
 *  `connector_call github`. A lookup is `tools`. Other connectors say their
 *  name first (`linear create_issue`), since the plug alone doesn't. */
function connectorRow(name: string, args: unknown): { connector: string; label: string; summary: string } | null {
  if (name !== "connector_call" && name !== "connector_tools") return null;
  const o = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const connector = typeof o.connector === "string" ? o.connector : "";
  const prefix = connector && connector !== "github" ? `${connector} ` : "";
  if (name === "connector_tools") {
    const wanted = Array.isArray(o.tools) ? o.tools.filter((t): t is string => typeof t === "string") : [];
    return { connector, label: `${prefix}tools`, summary: wanted.join(", ") };
  }
  const tool = typeof o.tool === "string" && o.tool ? o.tool : "tool";
  return { connector, label: `${prefix}${tool}`, summary: repoSummary(o.arguments) ?? summarizeArgs(o.arguments ?? {}) };
}

/** `owner/repo #131` when a call names a repository — the fact a GitHub row
 *  most needs — else nothing, and the generic summary takes over. */
function repoSummary(args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const o = args as Record<string, unknown>;
  if (typeof o.owner !== "string" || typeof o.repo !== "string") return null;
  const n = o.pullNumber ?? o.pull_number ?? o.issue_number ?? o.issueNumber;
  return `${o.owner}/${o.repo}${typeof n === "number" || typeof n === "string" ? ` #${n}` : ""}`;
}

/** The eyes' step reads as who looked and what it cost — `shot.png ·
 *  claude-sonnet-4-6 · <$0.01` — never as its JSON: the description below
 *  is the whole point, and the usage block is bookkeeping. */
function sightRow(name: string, args: unknown): { summary: string } | null {
  if (name !== SIGHT_TOOL) return null;
  const o = (args && typeof args === "object" ? args : {}) as { path?: unknown; eyes?: unknown; usage?: { costUsd?: number } };
  const parts: string[] = [];
  if (typeof o.path === "string" && o.path) parts.push(o.path);
  if (typeof o.eyes === "string" && o.eyes) parts.push(eyesName(o.eyes));
  const cost = formatCost(o.usage?.costUsd);
  if (cost) parts.push(cost);
  return { summary: parts.join(" · ") };
}

function ToolCallDisclosure({ name, args }: { name: string; args: unknown }) {
  const command = commandArg(name, args);
  const sight = sightRow(name, args);
  const argsText = sight ? null : command ?? formatJson(args);
  const connector = connectorRow(name, args);
  const summary = sight ? sight.summary : connector ? connector.summary : summarizeArgs(args);
  return (
    <details style={{ margin: "5px 0 -3px" }}>
      <summary
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "0",
          cursor: "default",
          listStyle: "none",
          userSelect: "none",
          minWidth: 0,
          // Tool machinery sits one indent step (14px) inside the prose /
          // thought-process edge, so the hierarchy is spatial, not just tonal.
          paddingLeft: 14,
        }}
      >
        {/* One token step dimmer than prose across the whole row: tool
            work is machinery, and it should recede next to the thought
            process and the answer rather than compete with them. */}
        <span aria-hidden style={{ display: "grid", placeItems: "center", color: "var(--fg-dim)", flexShrink: 0 }}>
          {connector ? <ConnectorMark connector={connector.connector} /> : <ToolIcon name={name} />}
        </span>
        <span
          style={{
            fontFamily: "var(--font-mono)",
            fontSize: 11.5,
            color: "var(--fg-subtle)",
            fontWeight: 500,
            flexShrink: 0,
          }}
        >
          {connector ? connector.label : name}
        </span>
        {summary && (
          <span
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: 11.5,
              color: "var(--fg-dim)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {summary}
          </span>
        )}
      </summary>
      {argsText && (
        <pre
          style={{
            margin: "3px 0 3px 34px",
            padding: "6px 10px",
            fontSize: 11,
            fontFamily: "var(--font-mono)",
            color: "var(--fg-subtle)",
            background: "color-mix(in srgb, var(--bg-elevated) 60%, var(--bg))",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-sm)",
            overflowX: "auto",
            // A command is one long line — wrap it. JSON keeps its shape and
            // scrolls instead.
            whiteSpace: command ? "pre-wrap" : "pre",
            wordBreak: command ? "break-word" : undefined,
            lineHeight: 1.5,
            maxWidth: "calc(100% - 34px)",
            boxSizing: "border-box",
          }}
        >
          {argsText}
        </pre>
      )}
    </details>
  );
}

/** The one line a stretch of work folds to — "Worked for 19.4s ›" over a
 *  hairline, in the conversation's own face. The time is what the reader
 *  last saw happening; which tools ran is in the fold, not on the line. */
export function ToolRunRow({
  label,
  expanded,
  onToggle,
  working,
}: {
  /** "Worked for 19.4s" / "Thought for 6.3s" — or the count, when nothing
   *  was timed. */
  label: string;
  expanded: boolean;
  onToggle: () => void;
  /** The run is still going: the line reads "Working" with a clock that
   *  ticks from the turn's send time (`since`, epoch ms; absent → from
   *  mount), the way the thinking header does — the one heartbeat of the
   *  run, on the line, never a second row under the work. The settled
   *  label replaces it once the answer arrives. */
  working?: { since?: number };
}) {
  // The hairline spans the conversation; only the label is the control. A
  // full-width button opened the fold from a click anywhere along the line.
  return (
    <div
      style={{
        ...foldLineStyle,
        // Its host is a flex row: without this the line shrinks to its label
        // and the hover names land beside it instead of at the far end.
        width: "100%",
        // The row that hosts this owns its spacing and its gutter — a margin
        // here would push the text off the mark sitting beside it. The 22px
        // line matches that mark so the two centre on the same line.
        margin: 0,
        padding: "0 0 6px",
        borderBottom: "1px solid var(--border)",
      }}
    >
      <button
        type="button"
        className="klide-tool-run-row"
        onClick={onToggle}
        aria-expanded={expanded}
        style={{ ...foldLineStyle, flexShrink: 0, padding: 0, background: "transparent", cursor: "default", textAlign: "left" }}
      >
        <FoldLine expanded={expanded}>
          {working ? <LiveLabel label="Working" startedAt={working.since} /> : label}
        </FoldLine>
      </button>
    </div>
  );
}

function stripToolNarration(content: string, hasToolCalls: boolean): string {
  if (!hasToolCalls) return content;
  return content
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      if (/^Applied:\s*[A-Za-z_]\w*\s*\(/.test(trimmed)) return false;
      if (/^[A-Za-z_]\w*\s+tool result\s*:/i.test(trimmed)) return false;
      return true;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// First line of a tool result, trimmed for the collapsed summary row.
function summarizeResult(content: string): { line: string; extra: string } {
  const lines = content.split("\n");
  let line = (lines.find((l) => l.trim()) ?? "").trim().replace(/:$/, "");
  if (line.length > 72) line = line.slice(0, 71) + "…";
  const count = lines.length;
  return { line, extra: count > 1 ? `${count} lines` : "" };
}

// Indented result line under its tool call — `⎿ <first line> · N lines`,
// expandable to the full markdown-rendered content. Errors tint the
// connector with --danger; in-flight calls pulse.
function ToolResultRow({
  content,
  active,
  toolName,
  observedBy,
  nested = false,
}: {
  content: string;
  active: boolean;
  toolName?: string;
  /** Provider id when a delegate CLI ran this itself. The row says so: Klide
   *  applied no capability, permission gate or diff review to it. */
  observedBy?: string;
  /** Drawn directly under its own call row, which already names the tool —
   *  the result line carries only what came back. */
  nested?: boolean;
}) {
  const pending = active && /^Running /.test(content);
  const isError = /^(Tool error from|Error:)/.test(content);
  const isSubagent = toolName === "spawn_subagent";
  const isCoordination = !!toolName && COORDINATION_TOOL_NAMES.has(toolName);
  const { line, extra } = summarizeResult(content);
  const label = isSubagent
    ? (pending ? "subagent working…" : "subagent report")
    : isCoordination
      ? (pending ? "coordination in progress…" : "coordination update")
    : nested
      ? null
    : toolName || (pending ? content.replace(/^Running\s+/, "").replace(/\.\.\.$/, "") : "tool");
  return (
    // 48 = the call rows' 14px machinery indent + the 34px elbow offset,
    // so results keep their nesting depth under the calls above them.
    <details className="klide-tool-result-row" style={{ margin: pending ? "0 0 5px" : "-2px 0 6px", paddingLeft: 48 }}>
      <summary
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          padding: 0,
          cursor: "default",
          listStyle: "none",
          userSelect: "none",
          minWidth: 0,
          color: isError ? "var(--danger)" : "var(--fg-dim)",
        }}
      >
        {/* A call still running wears the loader the rest of the panel uses
            in place of the elbow — a static "running" reads as stuck. */}
        {pending ? (
          <DotGridLoader size={11} label="Tool running" />
        ) : (
          <span
            aria-hidden
            style={{
              position: "relative",
              width: 15,
              height: 14,
              flexShrink: 0,
              transform: "translateY(-2px)",
            }}
          >
            <span
              style={{
                position: "absolute",
                left: 5,
                top: 0,
                bottom: 3,
                width: 1,
                borderRadius: 999,
                background: "currentColor",
                opacity: 0.48,
              }}
            />
            <span
              style={{
                position: "absolute",
                left: 5,
                right: 0,
                bottom: 3,
                height: 1,
                borderRadius: 999,
                background: "currentColor",
                opacity: 0.48,
              }}
            />
          </span>
        )}
        {(pending || label) && (
          <span
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: 11,
              color: isError ? "var(--danger)" : "var(--fg-subtle)",
              flexShrink: 0,
              whiteSpace: "nowrap",
            }}
          >
            {pending ? "running" : label}
          </span>
        )}
        {(pending ? label : line) && (
          <span
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: 11,
              color: isError ? "var(--danger)" : "var(--fg-dim)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {pending ? label : line}
          </span>
        )}
        {!pending && extra && (
          <span
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: 10.5,
              color: "var(--fg-dim)",
              flexShrink: 0,
            }}
          >
            · {extra}
          </span>
        )}
        {observedBy && (
          <span
            title={`Run by ${providerName(observedBy as ProviderId)} under its own permissions — not reviewed by Klide`}
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: 10.5,
              color: "var(--fg-dim)",
              flexShrink: 0,
              whiteSpace: "nowrap",
            }}
          >
            · via {providerName(observedBy as ProviderId)}
          </span>
        )}
      </summary>
      {!pending && (
        <div
          style={{
            margin: "3px 0 3px 13px",
            padding: "6px 10px",
            fontSize: 12,
            lineHeight: 1.55,
            color: "var(--fg-subtle)",
            background: "color-mix(in srgb, var(--bg-elevated) 60%, var(--bg))",
            border: "1px solid var(--border)",
            // An accent left-rail marks output that came back from a subagent.
            ...(isSubagent ? { borderLeft: "2px solid var(--accent)" } : null),
            borderRadius: "var(--radius-sm)",
          }}
        >
          {/* A subagent report is written *as* markdown — render it. Every
              other tool result is raw program output (grep hits, file
              contents, command stdout): markdown-rendering it mangles the
              text it's supposed to show — `**` turns italic, backticks turn
              into code chips, asterisks vanish. */}
          {isSubagent ? (
            renderMarkdown(content)
          ) : (
            <pre
              style={{
                margin: 0,
                fontFamily: "var(--font-mono)",
                fontSize: 11,
                lineHeight: 1.5,
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
              }}
            >
              {content}
            </pre>
          )}
        </div>
      )}
    </details>
  );
}

function formatJson(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

// Quiet per-message stats — centered under the answer, barely-there by
// default, full strength on hover (see .klide-msg-meta in tokens.css).
export function MessageMeta({ meta = {}, responseCost }: ResponseStats) {
  const parts: string[] = [];
  const details: string[] = [];
  const tokenCount = (n: number) => n.toLocaleString("en", { notation: "compact", maximumSignificantDigits: 3 });
  if (meta.promptTokens !== undefined) parts.push(`in ${tokenCount(meta.promptTokens)}`);
  if (meta.tokens !== undefined) parts.push(`out ${meta.exact ? "" : "~"}${tokenCount(meta.tokens)}`);
  if (meta.cacheReadTokens !== undefined) {
    parts.push(`cache ${tokenCount(meta.cacheReadTokens)}`);
  } else if (meta.promptTokens !== undefined && meta.cachedPct !== undefined) {
    parts.push(`cache ~${tokenCount(Math.round(meta.promptTokens * meta.cachedPct / 100))}`);
  }
  if (meta.tps) parts.push(`${meta.tps} tok/s`);
  // The duration slot is the model's own time when the harness measured it.
  // Wall clock only earns its own slot when it's meaningfully longer — that
  // gap is tool execution and time the turn sat waiting on a diff review.
  const durationMs = meta.modelMs ?? meta.ms;
  if (durationMs !== undefined) parts.push(`${formatDuration(durationMs)} ${meta.modelMs !== undefined ? "model" : "elapsed"}`);
  if (meta.modelMs !== undefined && meta.ms !== undefined && meta.ms - meta.modelMs >= 1000) {
    parts.push(`${formatDuration(meta.ms)} total`);
  }
  // A TTFT that reads the same as the duration says the whole answer arrived
  // at once — it repeats the slot above rather than adding anything.
  if (meta.ttftMs !== undefined && (durationMs === undefined || formatDuration(meta.ttftMs) !== formatDuration(durationMs))) {
    parts.push(`TTFT ${formatDuration(meta.ttftMs)}`);
  }
  // Cost last, so the eye lands on it. Sub-cent turns show "<$0.01".
  if (meta.costUsd !== undefined && meta.costUsd > 0 && !responseCost) {
    details.push(`${formatCost(meta.costUsd)} this call`);
  }
  if (responseCost && responseCost.costUsd > 0) {
    details.push(`${formatCost(responseCost.costUsd)} response total (${responseCost.calls} priced call${responseCost.calls === 1 ? "" : "s"})`);
  }
  const costLabel = formatCost(responseCost ? responseCost.costUsd : meta.costUsd);
  if (costLabel) parts.push(responseCost ? `${costLabel} (${responseCost.calls} call${responseCost.calls === 1 ? "" : "s"})` : costLabel);
  if (parts.length === 0) return null;
  return (
    <div className="klide-msg-meta">
      <div className="klide-msg-meta-stats" tabIndex={0} title={`${parts.join("\n")}\n${details.join("\n")}\n\nInput, output, cache, speed and timing describe the last model call. Cached tokens are included in input. ~ marks estimates; older messages estimate cache reads from a rounded percentage. Response cost includes all known model calls behind the answer, including automatic compaction.`}>
        {parts.map((part, index) => <span key={index}>{part}</span>)}
      </div>
    </div>
  );
}

// The compaction mark, from the app's icon vocabulary.
function CompactionGlyph() {
  return <CompactIcon size={15} style={{ flexShrink: 0 }} />;
}

const COMPACT_MONO = { fontFamily: "var(--font-mono)", fontSize: 11.5 } as const;

// A thin hairline used to fill the gutter of the full-width (manual) layout.
function Hairline() {
  return <span aria-hidden style={{ flex: 1, height: 1, background: "var(--border)", minWidth: 12 }} />;
}

function compactSummaryCard(summary: string, centered: boolean) {
  return (
    <div
      style={{
        margin: centered ? "7px 0 2px" : "4px 0 3px",
        padding: "7px 11px",
        fontSize: 12,
        lineHeight: 1.55,
        color: "var(--fg-subtle)",
        background: "color-mix(in srgb, var(--bg-elevated) 60%, var(--bg))",
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-sm)",
      }}
    >
      {renderMarkdown(summary)}
    </div>
  );
}

// Context-compaction. Two layouts, picked by `source`:
//   "agent"  → nested under the run: mark and line in the text column, the
//              same disclosure line as "Worked for", opening onto the summary.
//   "manual" → a full-width divider row (hairline · label · hairline), reading
//              as a deliberate conversation boundary the user asked for.
// Three states either way: running (live label), error (danger), done
// (expandable).
export function CompactionRow({
  count,
  summary,
  status = "done",
  error,
  source = "agent",
  messages,
  toolCalls,
  costUsd,
}: {
  count?: number;
  summary?: string;
  status?: "running" | "done";
  error?: string | null;
  source?: "manual" | "agent";
  messages?: number;
  toolCalls?: number;
  costUsd?: number;
}) {
  // Done marker reports the folded slice as "N messages + M tool calls"; older
  // markers without the breakdown fall back to the plain turn count.
  const doneDetail =
    messages != null || toolCalls != null
      ? `${messages ?? 0} message${messages === 1 ? "" : "s"} + ${toolCalls ?? 0} tool call${toolCalls === 1 ? "" : "s"}`
      : `${count ?? 0} earlier turn${count === 1 ? "" : "s"}`;
  const failed = error != null;
  const text = failed ? (
    <span style={{ color: "var(--danger)" }}>Compaction failed — {error}</span>
  ) : status === "running" ? (
    <LiveLabel label="Compacting" />
  ) : (
    `Compacted ${doneDetail}${costUsd !== undefined && costUsd > 0 ? ` · ${formatCost(costUsd)}` : ""}`
  );
  const tone = failed ? "var(--danger)" : "var(--fg-subtle)";
  const expandable = !failed && status === "done" && !!summary;
  // FoldLine turns its chevron from `expanded`, inline — so the row tracks
  // its own open state rather than leaving it to a stylesheet rule.
  const [open, setOpen] = useState(false);
  const line = expandable ? (
    <details className="klide-compaction" style={{ margin: 0 }} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary style={{ ...foldLineStyle, width: "fit-content", padding: 0, cursor: "default", listStyle: "none", userSelect: "none" }}>
        <FoldLine expanded={open}>{text}</FoldLine>
      </summary>
      {compactSummaryCard(summary, source === "manual")}
    </details>
  ) : (
    <div style={foldLineStyle}>{text}</div>
  );

  // ---- Manual: full-width divider row -------------------------------------
  if (source === "manual") {
    const head = (
      <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0, color: tone }}>
        <CompactionGlyph />
        <span style={{ ...foldLineStyle, color: failed ? "var(--danger)" : "var(--fg-subtle)" }}>{text}</span>
      </span>
    );
    if (expandable) {
      return (
        <details className="klide-compaction" style={{ margin: "12px 0" }}>
          <summary style={{ display: "flex", alignItems: "center", gap: 12, cursor: "default", listStyle: "none", userSelect: "none" }}>
            <Hairline />
            {head}
            <Hairline />
          </summary>
          {compactSummaryCard(summary, true)}
        </details>
      );
    }
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 12, margin: "12px 0" }}>
        <Hairline />
        {head}
        <Hairline />
      </div>
    );
  }

  // ---- Agent: nested under the run — the gutter stays the agent marks',
  // and the mark + line start in the text column, where "Worked for" starts.
  return (
    <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
      <span aria-hidden="true" style={{ width: 22, flexShrink: 0 }} />
      <div style={{ flex: 1, minWidth: 0, display: "flex", gap: 8, alignItems: "flex-start" }}>
        <span aria-hidden="true" style={{ height: 22, flexShrink: 0, display: "grid", placeItems: "center", color: tone }}>
          <CompactionGlyph />
        </span>
        <div style={{ flex: 1, minWidth: 0 }}>{line}</div>
      </div>
    </div>
  );
}

// The body of a delivered message lives in the coordination journal, not in
// the transcript, so the row reads it once it is on screen. One local read
// per row; the journal is small and already on disk.
function useEnvelopeBodies(workspaceRoot: string | null | undefined, ids: string[]): Map<string, CoordinationEnvelope> {
  const [bodies, setBodies] = useState<Map<string, CoordinationEnvelope>>(() => new Map());
  const key = ids.join("|");
  useEffect(() => {
    if (!workspaceRoot || !key) return;
    let cancelled = false;
    readCoordinationSnapshot(workspaceRoot)
      .then((snapshot) => {
        if (cancelled) return;
        const found = new Map<string, CoordinationEnvelope>();
        for (const entry of snapshot.envelopes) found.set(entry.envelope.id, entry.envelope);
        setBodies(found);
      })
      .catch(() => { /* Unreadable journal: the row still names who wrote and what kind. */ });
    return () => { cancelled = true; };
  }, [workspaceRoot, key]);
  return bodies;
}

/** Identical neighbours — same verb, same peer, same words — become one line
 *  with a count. Two "ping from A" in a row are two messages, and the count
 *  says so without the reader taking the repeat for a glitch. */
function foldIdentical<T>(items: T[], keyOf: (item: T) => string | null): { item: T; count: number }[] {
  const out: { item: T; count: number }[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    const key = keyOf(item);
    if (last && key !== null && keyOf(last.item) === key) last.count += 1;
    else out.push({ item, count: 1 });
  }
  return out;
}

// Messages another agent left for this conversation, delivered at a turn
// boundary. Drawn in the same line as the sender's call, from the other side:
// The delivery remains visible above the response even when its tools fold.
export function AgentInboxRow({
  delivered,
  remoteQuestions,
  workspaceRoot,
}: {
  delivered: DeliveredEnvelopeRef[];
  remoteQuestions?: Record<string, string>;
  workspaceRoot?: string | null;
}) {
  const titles = usePeerIndex();
  const bodies = useEnvelopeBodies(workspaceRoot, delivered.map((ref) => ref.envelopeId));
  const bodyOf = (ref: DeliveredEnvelopeRef) => (remoteQuestions?.[ref.envelopeId] ?? bodies.get(ref.envelopeId)?.body ?? "").replace(/\s+/g, " ").trim();
  return (
    <>
      {foldIdentical(delivered, (ref) => `${ref.kind}\n${ref.from}\n${bodyOf(ref)}`).map(({ item: ref, count }) => (
        <CoordinationLine
          key={ref.envelopeId}
          verb={inboundVerb(ref.kind)}
          peerId={ref.from}
          peer={remoteQuestions?.[ref.envelopeId] != null ? "Kit" : peerName(ref.from, titles)}
          peerAgent={remoteQuestions?.[ref.envelopeId] != null ? "kit" : titles.get(ref.from)?.provider}
          body={bodyOf(ref)}
          count={count}
          margin="0"
        />
      ))}
    </>
  );
}

// What a peer's message does to this conversation, by kind — the receiving
// side of the sender's "Asked" / "Messaged".
function inboundVerb(kind: string): string {
  switch (kind) {
    case "question": return "Asked by";
    case "answer": return "Answered by";
    case "handoff": return "Handed off by";
    case "progress": return "Progress from";
    default: return "Instructed by";
  }
}

// Messages another agent has queued for this conversation that the Run has
// not taken in yet, once the user has let them through — the ones still to be
// reviewed sit on the approval card by the composer instead. They arrive at
// the next turn boundary; until then the panel would otherwise show nothing.
export function PendingInboxRow({ pending, titles }: { pending: CoordinationEnvelopeSnapshot[]; titles: PeerIndex }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const fromOf = (e: CoordinationEnvelopeSnapshot) => (e.envelope.from.type === "run" ? e.envelope.from.runId : "operator");
  const bodyOf = (e: CoordinationEnvelopeSnapshot) => e.envelope.body.replace(/\s+/g, " ").trim();
  const questions = pending.every(e => e.envelope.kind === "question");
  const delivered = pending.every(e => e.deliveryState === "delivered");
  const noun = questions ? "question" : "message";
  return (
    <div className="ai-inbox-waiting" data-open={open}>
      <button type="button" aria-expanded={open} aria-controls={listId}
        onClick={() => setOpen(value => !value)}
        onKeyDown={event => {
          if (open && event.key === "Escape") { event.stopPropagation(); setOpen(false); }
        }}>
        <ChevronIcon size={13} aria-hidden="true" />
        {pending.length} {noun}{pending.length === 1 ? "" : "s"} {delivered ? "delivered" : "pending"}
      </button>
      <div id={listId} className="ai-inbox-reveal" inert={!open} aria-hidden={!open}>
        <div>
          {pending.map(e => {
            const sender = fromOf(e);
            const provider = titles.get(sender)?.provider;
            const agent = provider && codingAgentMark(provider, 14);
            return (
              <div key={e.envelope.id}>
                <strong title={peerName(sender, titles)}>
                  {agent ? <>{agent.node}{agent.label}</> : peerName(sender, titles)}
                </strong>
                <span>{bodyOf(e)}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// Course-correction glyph for a steering marker: an arrow that bends away,
// echoing the "you were heading in circles — turn" idea.
function SteeringGlyph() {
  return (
    <span aria-hidden style={{ display: "grid", placeItems: "center", color: "currentColor", flexShrink: 0 }}>
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 11a5 5 0 0 1 5-5h5" />
        <path d="M10 3l3 3-3 3" />
      </svg>
    </span>
  );
}

// Loop-monitor steering marker: a slim, left-aligned row in the same idiom as an
// inline compaction, so it nests quietly in the run's flow. The `reason` is the
// short line the harness recorded ("Loop detected — `read_file` called 3× …").
export function SteeringRow({ reason, check }: { reason: string; check?: { verified: boolean } }) {
  if (check) {
    // A finish-line verdict: plain type, not the loop monitor's mono marker.
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 6, margin: "5px 0", fontSize: 12, color: "var(--fg-subtle)" }}>
        {check.verified && <CheckIcon size={12} />}
        <span style={{ color: "var(--fg-dim)", flexShrink: 0 }}>{check.verified ? "Verified" : /^attempt \d/.test(reason) ? "Not verified yet" : "Not proven"}</span>
        {/* Wraps: it may end on what is left for the person to judge. */}
        <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{reason}</span>
      </div>
    );
  }
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "5px 0", color: "var(--fg-subtle)" }}>
      <SteeringGlyph />
      <span style={{ ...COMPACT_MONO, color: "var(--fg-strong)", fontWeight: 500, flexShrink: 0 }}>Steered</span>
      <span style={{ ...COMPACT_MONO, color: "var(--fg-subtle)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{reason}</span>
    </div>
  );
}

/** Klide told the model that another conversation touched a file this one
 *  changed (the workspace feed): that conversation's own mark and title, then
 *  what it did. Plain type — news, not a course correction. */
export function HeadsUpRow({ runId, text }: { runId: string | null; text: string }) {
  const peers = usePeerIndex();
  const info = runId ? peers.get(runId) : undefined;
  const mark = codingAgentMark(info?.provider ?? "kit", 14);
  const line = runId ? text : text.charAt(0).toUpperCase() + text.slice(1);
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 7, margin: "5px 0", minWidth: 0, fontSize: 12, color: "var(--fg-subtle)" }}>
      {runId && (
        <span title={mark?.label} style={{ display: "grid", placeItems: "center", flexShrink: 0 }}>
          {mark.node}
        </span>
      )}
      {runId && (
        <span title={runId} style={{ color: "var(--fg)", flexShrink: 1, minWidth: 0, maxWidth: "50%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {peerName(runId, peers)}
        </span>
      )}
      <span title={line} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{line}</span>
    </div>
  );
}

/** The quiet underlined action both terminal rows wear — Retry, Try again. */
function RowAction({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      style={{
        ...COMPACT_MONO,
        background: "none",
        border: 0,
        padding: 0,
        color: disabled ? "var(--fg-dim)" : "var(--fg)",
        cursor: "default",
        textDecoration: "underline",
        textDecorationColor: "var(--border)",
        textUnderlineOffset: 3,
      }}
    >
      {label}
    </button>
  );
}

/** `onTryAgain` is offered for a retryable failure that still ends the
 *  conversation: it continues from where the Run stopped — what already ran
 *  is not run again. */
export function RunFailedRow({ message, hasOutput = false, onTryAgain, disabled }: { message: string; hasOutput?: boolean; onTryAgain?: () => void; disabled?: boolean }) {
  return (
    <div role="status" style={{ display: "flex", flexDirection: "column", gap: 4, width: "100%", fontSize: 12, lineHeight: 1.5 }}>
      <div style={{ color: "var(--danger)", fontWeight: 500 }}>
        {hasOutput ? "Response received · run ended with an error" : "Run ended with an error"}
      </div>
      <div style={{ ...COMPACT_MONO, color: "var(--fg-subtle)", overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
        {message}
        {onTryAgain && <>{" "}<RowAction label="Try again" onClick={onTryAgain} disabled={disabled} /></>}
      </div>
    </div>
  );
}

/**
 * The line for a turn the app was closed on — centered between hairlines,
 * with quiet ink because no failure was reported, and
 * one plain verb to move on. `onRetry` is the panel's resend; a read-only
 * surface renders the line without it.
 */
export function RunInterruptedRow({ onRetry, disabled }: { onRetry?: () => void; disabled?: boolean }) {
  const hairline = (
    <span
      aria-hidden="true"
      style={{
        height: 1,
        flex: "1 1 44px",
        minWidth: 28,
        maxWidth: 72,
        background: "color-mix(in srgb, var(--border) 82%, transparent)",
      }}
    />
  );
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 5, width: "100%" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, width: "100%", maxWidth: "min(520px, 100%)" }}>
        {hairline}
        <span style={{ ...COMPACT_MONO, color: "var(--fg-subtle)", fontWeight: 500, flexShrink: 0 }}>
          Interrupted
        </span>
        {hairline}
      </div>
      <div style={{ ...COMPACT_MONO, color: "var(--fg-subtle)", textAlign: "center", maxWidth: "min(520px, 92%)", lineHeight: 1.5 }}>
        Klide closed before this turn answered.
        {onRetry && <>{" "}<RowAction label="Retry" onClick={onRetry} disabled={disabled} /></>}
      </div>
    </div>
  );
}

/**
 * What stands in for the first token on a turn that will not stream: the
 * panel's loader, the status word with its shimmer, and a clock that counts
 * from `since` — the same three parts the Working row under a tool turn
 * wears, so "the model is busy" reads the same everywhere. On the Delegate
 * headless path no token comes until the whole reply does, and the clock is
 * what keeps a minute of that from reading as a stall.
 */
export function WorkingSince({ since }: { since?: number }) {
  // The user turn's own timestamp when it has one; otherwise the moment this
  // line appeared, held for as long as it stays mounted.
  const [mountedAt] = useState(() => Date.now());
  const from = since ?? mountedAt;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    // Skip the re-render ticks while hidden. macOS WebKit can call a visible
    // window hidden (main.tsx), so showing or focusing the window catches the
    // clock up at once instead of leaving it frozen.
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(() => {
      if (!document.hidden) tick();
    }, 250);
    const onVisibility = () => { if (!document.hidden) tick(); };
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  const seconds = Math.max(0, Math.floor((now - from) / 1000));
  const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return (
    <span
      role="status"
      aria-label={`Working, ${clock} elapsed`}
      style={{ ...COMPACT_MONO, color: "var(--fg-dim)", letterSpacing: "0.02em", display: "inline-flex", alignItems: "center", height: 22, gap: 8 }}
    >
      <DotGridLoader size={11} label="Working" />
      <span className="ai-working-label">Working</span>
      <span style={{ fontVariantNumeric: "tabular-nums" }}>{clock}</span>
    </span>
  );
}

/** Delegation responses share one reasoning disclosure without losing later reasoning. */
export function delegationThinking(msgs: Msg[]): Map<number, string> {
  const grouped = new Map<number, string>();
  let segment: number[] = [];
  const flush = () => {
    if (segment.some((i) => { const msg = msgs[i]; return msg.role === "assistant" && msg.toolCalls?.some((call) => call.name === "spawn_subagent"); })) {
      const thoughts = segment.filter((i) => !!extractThinking(msgs[i]));
      if (thoughts.length) {
        grouped.set(thoughts[0], thoughts.map((i) => extractThinking(msgs[i])).join("\n\n"));
        for (const i of thoughts.slice(1)) grouped.set(i, "");
      }
    }
    segment = [];
  };
  msgs.forEach((msg, i) => {
    if (msg.role !== "assistant" && msg.role !== "tool") flush();
    if (msg.role === "assistant") segment.push(i);
  });
  flush();
  return grouped;
}

type MessageBodyOptions = {
  responseCost?: ResponseCost;
  /** Lets a delivered-agent-message row fetch its bodies from the journal. */
  workspaceRoot?: string | null;
  onOpenRun?: (runId: string) => void;
  /** This turn's tool results, by call key (`toolCallKey`) — each call row
   *  draws its own underneath. See `pairToolResults`. */
  results?: Map<string, AttachedResult>;
  /** The turn's reasoning is drawn elsewhere — folded into the run that led
   *  to it (`ToolRun.answer`) — so the body must not draw it again. */
  hideThinking?: boolean;
  thinkingOverride?: string;
  /** This turn already sits inside a conversation-level fold; its own rows
   *  stay flat rather than folding a second time under the sentence. */
  inRun?: boolean;
  /** A child Run's row drawn inside its parent's disclosure: one size down,
   *  no speed line (the parent's answer owns that space), a user turn quiet. */
  nested?: boolean;
  /** How the reply after this turn's question graded the answer — the
   *  answered card wears it (`questionVerdicts`). */
  questionVerdict?: QuestionVerdict;
  /** This turn is that reply: its leading ✅ / ❌ is on the card already. */
  dropVerdict?: boolean;
};

type MessageBodyProps = MessageBodyOptions & {
  m: Msg;
  active?: boolean;
};

function MessageBodyImpl({ m, active = false, workspaceRoot, results, onOpenRun, hideThinking, thinkingOverride, inRun, nested, questionVerdict, dropVerdict, responseCost }: MessageBodyProps): ReactElement {
  if (m.role === "assistant" && m.missionReportId && !nested) {
    return <MissionReportCard workspaceRoot={workspaceRoot} missionId={m.missionReportId} fallback={m.content} />;
  }
  if (m.role === "system" && m.observer) {
    return <div style={{ margin: "12px 0 5px", fontSize: 12, color: "var(--fg-dim)" }}>Background observer finished</div>;
  }
  if (m.role === "system" && m.workerReport) {
    return <WorkerReportRow report={m.workerReport} />;
  }
  if (m.role === "system" && m.steering) {
    const delivered = parseDeliveryReason(m.steering.reason);
    if (delivered) return <AgentInboxRow delivered={delivered} remoteQuestions={m.remoteQuestions} workspaceRoot={workspaceRoot} />;
    const headsUp = parseHeadsUp(m.steering.reason);
    if (headsUp) return <HeadsUpRow runId={headsUp.runId} text={headsUp.text} />;
    return <SteeringRow reason={m.steering.reason} check={m.steering.check} />;
  }
  if (m.role === "system" && m.runError) {
    return <RunFailedRow message={m.runError.message} />;
  }
  if (m.role === "system" && m.runInterrupted) {
    return <RunInterruptedRow />;
  }
  if (m.role === "system" && m.compaction) {
    return <CompactionRow count={m.compaction.count} summary={m.compaction.summary} source={m.compaction.source} messages={m.compaction.messages} toolCalls={m.compaction.toolCalls} costUsd={m.compaction.costUsd} />;
  }

  if (m.role === "tool") {
    return (
      <ToolResultRow
        content={m.content}
        active={active}
        toolName={m.toolName}
        observedBy={m.observedBy}
      />
    );
  }

  if (m.role === "assistant") {
    if (m.delegateConsole) {
      return (
        <DelegateConsole
          provider={m.delegateProvider ?? "Delegate"}
          output={m.content}
          active={active}
        />
      );
    }
    // Strip two flavours of "the model is thinking out loud" leak:
    //   1. `<think>…</think>` blocks some models emit inline.
    //   2. A bare `{"analysis":…,"plan":…,"commands":[…]}` JSON that
    //      smaller local chat models (qwen, gemma, small ollama
    //      weights) fall back to. The commands are would-be tool
    //      calls that chat mode doesn't honour; surfacing them as
    //      thinking + leaving the visible text empty is the honest
    //      answer.
    // Background subagent report (dispatched via an embedded @role mention,
    // running concurrently with the main answer): a Codex-style @role header on
    // top, an accent-railed report below, and a quiet "working…" until it lands.
    if (m.subagent) {
      return (
        <BackgroundSubagentReport
          role={m.subagent}
          runId={m.subagentRunId}
          pending={!!m.subagentPending}
          content={m.content}
        />
      );
    }
    const { content: cleanedContent } = splitThinking(m.content);
    const { content } = stripPlanJson(cleanedContent);
    const narrated = stripToolNarration(content, !!m.toolCalls?.length);
    const visibleContent = dropVerdict ? dropVerdictMark(narrated) : narrated;
    // Everything the model thought out loud, however it arrived — structured
    // block, inline <think> leak, or plan-JSON fallback (see extractThinking).
    const mergedThinking = thinkingOverride ?? extractThinking(m);
    // Streaming: no answer yet → show thinking open. After arrival: closed.
    // `visibleContent`, not the raw content: a model that thinks inline
    // streams `<think>…` *as* content, and the live "Thinking" header must
    // run for it too.
    const streaming =
      active &&
      visibleContent === "" &&
      !!mergedThinking;
    return (
      <>
        {mergedThinking && !hideThinking && (
          <ThinkingBlock text={mergedThinking} streaming={streaming} startedAt={m.thinkingStartedAt} thinkingMs={thinkingOverride !== undefined ? undefined : m.thinkingMs} />
        )}
        {visibleContent && (
          <div style={{ marginBottom: m.toolCalls?.length ? 4 : 0, fontSize: nested ? 13 : 14, lineHeight: nested ? 1.55 : 1.6 }}>
            {/* The assistant's own answer is the one surface that draws. */}
            {renderMarkdown(visibleContent, { streaming: active, visuals: true })}
          </div>
        )}
        {(() => {
          // Identical agent messages sent back to back — "pong" to two pings —
          // are one line with a count; every other call keeps its row.
          const calls = m.toolCalls ?? [];
          const rows = foldIdentical(
            calls.map((tc, index) => ({ tc, key: toolCallKey(tc, index) })),
            ({ tc }) => (COORDINATION_TOOL_NAMES.has(tc.name) ? `${tc.name}\n${JSON.stringify(tc.args ?? null)}` : null),
          ).map(({ item: { tc, key }, count }) => (
            <ToolCallRow key={key} name={tc.name} args={tc.args} count={count} result={results?.get(key)} childRunId={tc.childRunId} workspaceRoot={workspaceRoot} onOpenRun={onOpenRun} verdict={questionVerdict} />
          ));
          // A call that draws a card is the point of the turn, never folded.
          if (inRun || !visibleContent || calls.length < MIN_STACKED_CALLS || calls.some(isSpeakingCall)) return rows;
          const names: string[] = [];
          for (const tc of calls) if (!names.includes(tc.name)) names.push(tc.name);
          const label = toolRunLabel({ calls: calls.length, names });
          const working = active || [...(results?.values() ?? [])].some((r) => r.active);
          return (
            <InlineToolRun count={label.count} working={working}>
              {rows}
            </InlineToolRun>
          );
        })()}
        {(m.meta || responseCost) && !active && !nested && visibleContent !== "" && !m.toolCalls?.length && (
          <MessageMeta meta={m.meta} responseCost={responseCost} />
        )}
      </>
    );
  }

  // The plain-body fallback. A user message never arrives here — `AiPanel`
  // renders those itself, with its own attachment strips (photo thumbnails, a
  // document line, and a name for a photo the snapshot cache dropped) — so
  // this branch stays about content and nothing else.
  // Inside a child's disclosure a user turn is the parent talking to the
  // child (a goal-check round, a nudge): one size down and quiet, so the
  // child's own answer stays the loudest thing in the column.
  return (
    <div>
      {m.content && <div style={nested ? { whiteSpace: "pre-wrap", fontSize: 13, lineHeight: 1.55, color: "var(--fg-subtle)" } : { whiteSpace: "pre-wrap" }}>{m.content}</div>}
    </div>
  );
}

/**
 * The memo boundary under every transcript row.
 *
 * The Conversation fold and `transcriptReducer` already keep an untouched
 * `Msg` at the same object identity from one flush to the next; the panel
 * re-renders ~28 times a second while a Run streams (`streamPacer`). Without a
 * boundary here every row re-ran `renderMarkdown`, `splitThinking` and
 * `stripPlanJson` on each tick, so streaming cost grew with the length of the
 * whole Conversation instead of with the delta. `memo` compares the props
 * shallowly: a settled row's `m` is the same object, `active` is false, and
 * the rest are strings or the caller's `Map` — so it returns the element it
 * already made. Only the live tail row, whose `m` changes, renders.
 */
export const MessageBody = memo(MessageBodyImpl);

/** The call-site shape the panel has always used; it now lands on the memo
 *  boundary above rather than running the body inline in the parent. */
export function renderMessageBody(m: Msg, active = false, opts?: MessageBodyOptions): ReactElement {
  return (
    <MessageBody
      m={m}
      active={active}
      workspaceRoot={opts?.workspaceRoot}
      results={opts?.results}
      responseCost={opts?.responseCost}
      onOpenRun={opts?.onOpenRun}
      thinkingOverride={opts?.thinkingOverride}
      hideThinking={opts?.hideThinking}
      inRun={opts?.inRun}
      nested={opts?.nested}
      questionVerdict={opts?.questionVerdict}
      dropVerdict={opts?.dropVerdict}
    />
  );
}
