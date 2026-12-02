// The workers of an approved Mission, above the composer. The card in the
// conversation is the plan; this is who is working it: one heading per agent
// (Klide's mark on a harness worker, then provider, then the model's maker),
// its tasks under it in plan order, each wearing the card's mark — a turning
// arc on the one at work, a check on what was accepted, a faint ring on what
// waits. A task with a Run behind it opens that Run.

import { useEffect, useState } from "react";
import type { MissionTaskAttempt, MissionTaskStatus } from "../../agent/missionHarness";
import type { ProviderId } from "../../agent/types";
import { ChevronIcon } from "../../icons";
import { providerName } from "../../agent/providers";
import { makerMark, modelIdentity } from "../../modelIdentity";
import { KlideMark, ProviderLogo } from "./icons";
import { formatSpan } from "../../time";
import { TaskMark, type TaskMarkState } from "./SubagentTray";
import "./subagentTray.css";

export type MissionTrayRow = {
  taskId: string;
  title: string;
  status: MissionTaskStatus;
  /** Where its last attempt stopped, in a few words — for a failed or
   *  interrupted task. */
  failure?: string;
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
function groupByAgent(rows: MissionTrayRow[]): AgentGroup[] {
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
function agentName(group: AgentGroup): string {
  if (group.model) return group.model.split("/").pop() ?? group.model;
  return group.provider ? providerName(group.provider as ProviderId) : "Agent";
}

/** One agent's heading: who runs it (Klide's own harness, or the CLI), the
 *  model's maker and its name, and — at the far end of the line — where an
 *  API worker's model is served. */
function AgentHeading({ group }: { group: AgentGroup }) {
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

export function MissionTray({ rows, onOpenRun }: { rows: MissionTrayRow[]; onOpenRun?: (runId: string) => void }) {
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
      style={{ margin: "0 14px -1px", border: "1px solid var(--composer-border)", borderBottom: "none", borderRadius: "12px 12px 0 0", background: "var(--bg-elevated)", minWidth: 0 }}
    >
      <button
        type="button"
        onClick={() => setPinned(!open)}
        aria-expanded={open}
        style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "7px 12px", border: "none", background: "transparent", color: "var(--fg-subtle)", font: "inherit", fontSize: 12, textAlign: "left", cursor: "pointer", minWidth: 0 }}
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
                      <MissionTaskLine row={row} label={row.runId && onOpenRun ? `Open worker: ${row.title}` : undefined} onClick={row.runId && onOpenRun ? () => onOpenRun(row.runId!) : undefined} />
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

/** One task as a line — the tray's row and the card's. `detail` is a dim
 *  second line (the card's "After …"); `inset` lines the mark up with what
 *  sits above it. */
export function MissionTaskLine({ row, onClick, label, detail, expanded, inset = 34, fontSize = 12.5 }: {
  row: MissionTrayRow;
  onClick?: () => void;
  label?: string;
  detail?: string;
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
      style={{ display: "grid", gridTemplateColumns: "14px minmax(0, 1fr) auto", alignItems: "center", columnGap: 10, rowGap: 1, width: "100%", padding: `${detail ? 5 : 3}px 12px ${detail ? 5 : 3}px ${inset}px`, border: "none", background: expanded ? "var(--bg-hover)" : "transparent", font: "inherit", textAlign: "left", cursor: onClick ? "pointer" : "default", minWidth: 0 }}
    >
      <TaskMark state={state} />
      <span
        className={working ? "ai-working-label" : state === "done" ? "klide-subagent-brief" : undefined}
        data-done={state === "done"}
        style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize, ...(working ? {} : { color: quiet ? "var(--fg-subtle)" : "var(--fg-dim)" }) }}
      >
        {row.title}
      </span>
      <RowTime row={row} state={state} />
      {detail && <span style={{ gridColumn: "2 / 4", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 11.5, color: "var(--fg-dim)" }}>{detail}</span>}
    </button>
  );
}

function RowTime({ row, state }: { row: MissionTrayRow; state: ReturnType<typeof missionTaskMark> }) {
  const live = state === "running" ? row.startedMs : undefined;
  const now = useSecondClock(live !== undefined);
  const style = { fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--fg-dim)", whiteSpace: "nowrap" as const, fontVariantNumeric: "tabular-nums" as const, minWidth: 44, textAlign: "right" as const };
  if (live !== undefined) return <span style={style}>{clock(now - live)}</span>;
  if (state === "review") return <span style={{ ...style, color: "var(--accent)" }}>Review</span>;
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
