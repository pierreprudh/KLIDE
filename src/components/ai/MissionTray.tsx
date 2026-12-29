// The workers of an approved Mission, above the composer. The card in the
// conversation is the plan; this is who is working it: one heading per agent
// (Klide's mark on a harness worker, then provider, then the model's maker),
// its tasks under it in plan order, each wearing the card's mark — a turning
// arc on the one at work, a check on what was accepted, a faint ring on what
// waits. A task with a Run behind it opens that Run.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { foldAgentEvents, foldedToMsgs } from "../../agent/foldEvents";
import { renderMessageBody } from "./ChatMessage";
import type { MissionTaskAttempt, MissionTaskStatus } from "../../agent/missionHarness";
import { pendingGatesFromEvents } from "../../agent/pendingGates";
import type { AgentEvent, ProviderId } from "../../agent/types";
import { CheckIcon, ChevronIcon, CloseIcon } from "../../icons";
import { providerName } from "../../agent/providers";
import { makerMark, modelIdentity } from "../../modelIdentity";
import { KlideMark, ProviderLogo } from "./icons";
import { formatSpan } from "../../time";
import { TaskMark, type TaskMarkState } from "./SubagentTray";
import { childTranscriptRows, subagentActivity, watchSubagentRun } from "./subagentWatch";
import "./subagentTray.css";
import { GAP } from "../../gap";

export type MissionTrayRow = {
  taskId: string;
  title: string;
  status: MissionTaskStatus;
  /** Where its last attempt stopped, in a few words — for a failed or
   *  interrupted task. */
  failure?: string;
  waitingFor?: string[];
  branch?: string;
  acceptanceCriteria?: string[];
  /** The latest attempt's Run, when one started. */
  runId?: string;
  /** `harness` is Klide's own agent on an API/local model; `delegate` a CLI. */
  workerKind?: "harness" | "delegate";
  startedMs?: number;
  settledMs?: number | null;
  provider?: string;
  model?: string;
};

/** Where an attempt stopped, in a few words — the row's hover, never its
 *  text: the row says "Stopped", and Kit reads the rest (mission_orchestrate
 *  inspect) when asked. Its own message first, then the check that failed,
 *  then what the run did wrong, then how it ended. */
export function whereItFailed(attempt: MissionTaskAttempt | null | undefined): string | undefined {
  if (!attempt) return undefined;
  if (attempt.status !== "interrupted" && attempt.status !== "dispatch-failed" && attempt.status !== "rejected") return undefined;
  const firstLine = (text: string) => text.trim().split("\n")[0];
  if (attempt.message?.trim()) return firstLine(attempt.message);
  const check = attempt.validation?.checks.find((c) => c.status === "failed" && c.required) ?? attempt.validation?.checks.find((c) => c.status === "failed");
  if (check) return check.evidence?.trim() ? `${check.label} — ${firstLine(check.evidence)}` : `${check.label} failed`;
  const failedCommands = attempt.validation?.commandsFailed ?? 0;
  if (failedCommands > 0) return failedCommands === 1 ? "A command failed" : `${failedCommands} commands failed`;
  if (attempt.status === "interrupted") return "Stopped before it finished — the app closed or reloaded";
  if (attempt.status === "dispatch-failed") return attempt.exitCode != null ? `Couldn't start — exited with code ${attempt.exitCode}` : "Couldn't start";
  return "Rejected in review";
}

/** A task's status, as one of the marks the card and the tray share. */
export function missionTaskMark(status: MissionTaskStatus): TaskMarkState {
  switch (status) {
    case "running":
    case "assigned":
    case "validating":
      return "running";
    case "done":
      return "done";
    case "review":
    case "waiting":
      return "review";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    default:
      return "queued";
  }
}

type AgentGroup = { key: string; workerKind?: "harness" | "delegate"; provider?: string; model: string | null; rows: MissionTrayRow[] };

/** The model's maker names the provider too (Claude on Anthropic): one mark says both. */
export function missionRouteHasSameBrand(provider: ProviderId, model: string | null): boolean {
  const maker = modelIdentity(model)?.name;
  const normalize = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/ai$/, "");
  return !!maker && normalize(maker) === normalize(providerName(provider));
}

/** The workers, each once, in the order the plan first reaches them. */
export function groupByAgent(rows: MissionTrayRow[]): AgentGroup[] {
  const groups = new Map<string, AgentGroup>();
  for (const row of rows) {
    const model = row.model && row.model !== "default" ? row.model : null;
    const key = `${row.workerKind ?? "harness"}|${row.provider ?? ""}|${model ?? ""}`;
    const group = groups.get(key) ?? { key, workerKind: row.workerKind, provider: row.provider, model, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** "deepseek/deepseek-v4.1-flash" → "deepseek-v4.1-flash"; the CLI default
 *  reads as the provider itself. */
export function agentName(group: AgentGroup): string {
  if (group.model) return group.model.split("/").pop() ?? group.model;
  return group.provider ? providerName(group.provider as ProviderId) : "Agent";
}

/** One agent's heading: who runs it (Klide's own harness, or the CLI), the
 *  model's maker and its name, and — at the far end of the line — where an
 *  API worker's model is served. */
export function AgentHeading({ group }: { group: AgentGroup }) {
  const provider = group.provider as ProviderId | undefined;
  const delegate = group.workerKind === "delegate";
  const maker = provider ? makerMark(group.model, provider, 14) : null;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 12px", minWidth: 0 }}>
      {delegate ? provider && <ProviderLogo id={provider} size={14} /> : <KlideMark size={14} />}
      {maker}
      <span style={{ fontSize: 12.5, color: "var(--fg)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{agentName(group)}</span>
      {!delegate && provider && (
        <>
          <span style={{ flexShrink: 0, fontSize: 12, color: "var(--fg-dim)", whiteSpace: "nowrap" }}>{providerName(provider)}</span>
          <span style={{ marginLeft: "auto", display: "inline-flex", flexShrink: 0 }}><ProviderLogo id={provider} size={14} /></span>
        </>
      )}
    </div>
  );
}

export function MissionTray({ rows, reviewing, onReview }: {
  rows: MissionTrayRow[];
  reviewing?: string | null;
  onReview?: (row: MissionTrayRow, accepted: boolean) => void;
}) {
  const working = rows.filter((r) => missionTaskMark(r.status) === "running");
  const waitingOnYou = rows.some((r) => missionTaskMark(r.status) === "review");
  const done = rows.filter((r) => r.status === "done").length;
  const agents = groupByAgent(rows);
  // Open while a worker runs or a task waits on review; a click overrides
  // until the Mission settles (the panel keys the tray by the Mission).
  const [pinned, setPinned] = useState<boolean | null>(null);
  const open = pinned ?? (working.length > 0 || waitingOnYou);
  // Several at once sit side by side, set apart by space, not a separator.
  const folded = working.length > 0
    ? <span style={{ display: "inline-flex", gap: 14 }}>{working.map((r) => <span key={r.taskId}>{r.title}</span>)}</span>
    : waitingOnYou ? "Waiting on your review" : null;
  return (
    <div
      className="ai-msg-in klide-subagent-tray"
      style={{ margin: "0 14px -1px", border: "var(--hairline-composer)", borderBottom: "none", borderRadius: "var(--radius-lg) var(--radius-lg) 0 0", background: "var(--bg-elevated)", minWidth: 0 }}
    >
      <button
        type="button"
        onClick={() => setPinned(!open)}
        aria-expanded={open}
        style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "7px 12px", border: "none", background: "transparent", color: "var(--fg-subtle)", font: "inherit", fontSize: 12, textAlign: "left", cursor: "default", minWidth: 0 }}
      >
        <span style={{ color: "var(--fg)", flexShrink: 0 }}>{agents.length === 1 ? "1 agent" : `${agents.length} agents`}</span>
        <span className="klide-subagent-summary" data-visible={!open && !!folded} aria-hidden={open}>{folded}</span>
        <span style={{ marginLeft: "auto", flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--fg-dim)", fontVariantNumeric: "tabular-nums" }}>
          {done} of {rows.length}
        </span>
        <ChevronIcon open={open} size={12} style={{ flexShrink: 0, color: "var(--fg-dim)", transition: "transform var(--subagent-morph-duration) var(--subagent-morph-ease)" }} />
      </button>
      <div className="klide-subagent-rows" data-open={open} aria-hidden={!open} inert={!open}>
        <div style={{ minHeight: 0, overflow: "hidden" }}>
          <div style={{ maxHeight: 280, overflowY: "auto", padding: "0 0 6px" }}>
            {agents.map((agent) => (
              <section key={agent.key} aria-label={agentName(agent)} style={{ padding: "2px 0 4px" }}>
                <AgentHeading group={agent} />
                <ol style={{ listStyle: "none", margin: 0, padding: 0 }}>
                  {agent.rows.map((row) => (
                    <li key={row.taskId}>
                      <MissionWorkerLine key={row.runId} row={row} reviewing={reviewing} onReview={onReview} />
                    </li>
                  ))}
                </ol>
              </section>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function MissionWorkerLine({ row, reviewing, onReview }: {
  row: MissionTrayRow;
  reviewing?: string | null;
  onReview?: (row: MissionTrayRow, accepted: boolean) => void;
}) {
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { runId } = row;
  const running = row.status === "running";

  useEffect(() => {
    if (runId && (running || detailsOpen)) return watchSubagentRun(runId, setEvents);
  }, [runId, running, detailsOpen]);

  let detail: string | undefined;
  if (running) {
    const gates = pendingGatesFromEvents(events);
    const step = subagentActivity(events).current;
    if (gates.permission) detail = "Waiting for command approval";
    else if (gates.diff) detail = "Waiting for edit review";
    else if (gates.question) detail = "Waiting for your answer";
    else if (step) detail = [step.name, step.detail].filter(Boolean).join(GAP);
    else if (events.length === 0) detail = "No worker activity reported yet";
  } else if (row.status === "review") {
    detail = "Waiting for your review";
  } else if ((row.status === "queued" || row.status === "blocked") && row.waitingFor?.length) {
    detail = `Waiting for acceptance: ${row.waitingFor.join(", ")}`;
  }

  if (row.status === "review" && runId && onReview) {
    return <>
      <div style={{ display: "flex", alignItems: "center", paddingRight: 12, minWidth: 0 }}>
        <div style={{ flex: "1 1 0", minWidth: 0 }}>
          <MissionTaskLine row={row} expanded={detailsOpen} onClick={() => setDetailsOpen(!detailsOpen)} />
        </div>
        <div className="klide-mission-review-actions">
          <button type="button" className="klide-mission-review-icon" data-accept title="Accept changes" aria-label={`Accept ${row.title}`} aria-busy={reviewing === runId} disabled={!!reviewing} onClick={() => onReview(row, true)}>
            <CheckIcon size={14} />
          </button>
          <button type="button" className="klide-mission-review-icon" title="Reject changes" aria-label={`Reject ${row.title}`} disabled={!!reviewing} onClick={() => onReview(row, false)}><CloseIcon size={13} /></button>
          <button type="button" className="klide-mission-review-icon" title="Details" aria-label={`Details for ${row.title}`} aria-expanded={detailsOpen} onClick={() => setDetailsOpen(!detailsOpen)}><ChevronIcon open={detailsOpen} size={13} /></button>
        </div>
      </div>
      <MissionDisclosure open={detailsOpen}>
        <div className="klide-mission-review-content">
          <div>Accept adds this worker’s changes to the Mission branch.</div>
          {row.branch && <code>{row.branch}</code>}
          {!!row.acceptanceCriteria?.length && <ul style={{ margin: "4px 0", paddingLeft: 16 }}>
            {row.acceptanceCriteria.map((criterion, index) => <li key={index}>{criterion}</li>)}
          </ul>}
          <WorkerTranscriptRows events={events} task={row.title} />
        </div>
      </MissionDisclosure>
    </>;
  }

  return <>
    <MissionTaskLine row={row} detail={detail} expanded={runId ? detailsOpen : undefined}
      onClick={runId ? () => setDetailsOpen(!detailsOpen) : undefined} />
    {runId && <MissionDisclosure open={detailsOpen}>
      <div className="klide-mission-review-content"><WorkerTranscriptRows events={events} task={row.title} /></div>
    </MissionDisclosure>}
  </>;
}

export function MissionDisclosure({ open, children }: { open: boolean; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = panel.current;
    if (!element || !open) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const reveal = () => element.scrollIntoView({ block: "nearest", behavior: reduced ? "instant" : "smooth" });
    if (reduced) {
      const frame = requestAnimationFrame(reveal);
      return () => cancelAnimationFrame(frame);
    }
    const afterResize = (event: TransitionEvent) => {
      if (event.target === element && event.propertyName === "grid-template-rows") reveal();
    };
    element.addEventListener("transitionend", afterResize);
    return () => element.removeEventListener("transitionend", afterResize);
  }, [open]);
  return <div ref={panel} className="klide-mission-review-disclosure" data-open={open} aria-hidden={!open} inert={!open}>
    <div>{children}</div>
  </div>;
}

function WorkerTranscriptRows({ events, task }: { events: AgentEvent[]; task: string }) {
  const rows = useMemo(() => childTranscriptRows(foldedToMsgs(foldAgentEvents(events)), task), [events, task]);
  return <div className="klide-mission-worker-transcript" aria-label="Worker transcript">
    {rows.length ? rows.map((row, i) => <div key={i}>{renderMessageBody(row, false, { nested: true })}</div>) : <span>No worker steps available yet.</span>}
  </div>;
}

export function MissionWorkerTranscript({ runId, task }: { runId: string; task: string }) {
  const [events, setEvents] = useState<AgentEvent[]>([]);
  useEffect(() => watchSubagentRun(runId, setEvents), [runId]);
  return <WorkerTranscriptRows events={events} task={task} />;
}

/** One task as a line — the tray's row and the card's. `detail` is a dim
 *  second line (the card's "After …"); `inset` lines the mark up with what
 *  sits above it. */
export function MissionTaskLine({ row, onClick, label, detail, leading, expanded, inset = 34, fontSize = 12.5 }: {
  row: MissionTrayRow;
  onClick?: () => void;
  label?: string;
  detail?: string;
  leading?: React.ReactNode;
  expanded?: boolean;
  inset?: number;
  fontSize?: number;
}) {
  const state = missionTaskMark(row.status);
  const working = state === "running";
  const quiet = state === "queued";
  const broke = state === "failed" || state === "interrupted";
  return (
    <button
      type="button"
      className="klide-mission-tray-row"
      disabled={!onClick}
      onClick={onClick}
      aria-label={label ?? row.title}
      aria-expanded={expanded}
      title={broke ? row.failure : undefined}
      style={{ display: "grid", gridTemplateColumns: "14px minmax(0, 1fr) auto", alignItems: "center", columnGap: 10, rowGap: 1, width: "100%", padding: `${detail ? 5 : 3}px 12px ${detail ? 5 : 3}px ${inset}px`, border: "none", background: expanded ? "var(--bg-hover)" : "transparent", font: "inherit", textAlign: "left", cursor: "default", minWidth: 0 }}
    >
      <TaskMark state={state} />
      <span style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
        {leading}
        <span
          className={working ? "ai-working-label" : state === "done" ? "klide-subagent-brief" : undefined}
          data-done={state === "done"}
          style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize, ...(working ? {} : { color: quiet ? "var(--fg-subtle)" : "var(--fg-dim)" }) }}
        >
          {row.title}
        </span>
      </span>
      <RowTime row={row} state={state} />
      {detail && <span title={detail} style={{ gridColumn: "2 / 4", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 11.5, color: "var(--fg-dim)" }}>{detail}</span>}
    </button>
  );
}

function RowTime({ row, state }: { row: MissionTrayRow; state: ReturnType<typeof missionTaskMark> }) {
  const live = state === "running" ? row.startedMs : undefined;
  const now = useSecondClock(live !== undefined);
  const style = { fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--fg-dim)", whiteSpace: "nowrap" as const, fontVariantNumeric: "tabular-nums" as const, minWidth: 44, textAlign: "right" as const };
  if (live !== undefined) return <span style={style}>{clock(now - live)}</span>;
  if (state === "review") return <span style={{ ...style, color: "var(--accent-strong)" }}>Review</span>;
  if (state === "failed") return <span style={{ ...style, color: "var(--danger)" }}>Stopped</span>;
  if (state === "interrupted") return <span style={{ ...style, color: "var(--danger)" }}>Stopped</span>;
  if (state === "done" && row.startedMs && row.settledMs) return <span style={style}>{formatSpan(row.settledMs - row.startedMs)}</span>;
  return <span style={style} />;
}

/** "42s", "3m 29s", "1h 04m" — a live count, so whole seconds, never tenths. */
function clock(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${String(sec % 60).padStart(2, "0")}s`;
  return `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, "0")}m`;
}

function useSecondClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [active]);
  return now;
}
