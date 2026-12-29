// The Delegate's own sub-agents of this turn, above the composer (rules in
// turnSubagents.ts). A drawer on the composer's top edge: one row per
// sub-agent while they work, one line once they have all settled, and a
// row's own steps one click away.

import { useMemo, useState, type ReactNode } from "react";
import { foldAgentEvents, foldedToMsgs } from "../../agent/foldEvents";
import type { ProviderId } from "../../agent/types";
import { ChevronIcon } from "../../icons";
import { renderMessageBody } from "./ChatMessage";
import { ProviderLogo } from "./icons";
import "./subagentTray.css";
import { childTranscriptRows, isWatchable } from "./subagentWatch";
import { traySummary, type TraySubagent } from "./turnSubagents";
import { useElapsed } from "./WorkingRow";
import { SubagentPermissionCard, WorkerCancelButton, useSubagentWatch } from "./SubagentWatcher";

export function SubagentTray({ subagents, onOpenRun }: { subagents: TraySubagent[]; onOpenRun?: (id: string) => void }) {
  const running = subagents.some((s) => s.status === "running");
  // Open while any of them works, folded to its header once all have settled;
  // a click overrides either until the next turn brings new sub-agents (the
  // panel keys the tray by them).
  const [pinned, setPinned] = useState<boolean | null>(null);
  const open = pinned ?? running;
  const [opened, setOpened] = useState<string | null>(null);
  const provider = subagents[0]?.provider;
  // The type only tells one row from another when the rows differ: three
  // `Explore`s say "Explore" three times and nothing else.
  const mixedKinds = new Set(subagents.map((s) => s.kind)).size > 1;
  return (
    <div
      className="ai-msg-in klide-subagent-tray"
      style={{
        margin: "0 14px -1px",
        border: "var(--hairline-composer)",
        borderBottom: "none",
        borderRadius: "var(--radius-lg) var(--radius-lg) 0 0",
        background: "var(--bg-elevated)",
        minWidth: 0,
      }}
    >
      <button
        type="button"
        onClick={() => setPinned(!open)}
        aria-expanded={open}
        style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "7px 12px", border: "none", background: "transparent", color: "var(--fg-subtle)", font: "inherit", fontSize: 12, textAlign: "left", cursor: "default", minWidth: 0 }}
      >
        {provider && <ProviderLogo id={provider as ProviderId} size={12} />}
        <span style={{ color: "var(--fg)" }}>{subagents.length === 1 ? "Sub-agent" : `${subagents.length} sub-agents`}</span>
        <span className="klide-subagent-summary" data-visible={!open} aria-hidden={open}>{traySummary(subagents).map((part) => <span key={part}>{part}</span>)}</span>
        <ChevronIcon open={open} size={12} style={{ marginLeft: "auto", flexShrink: 0, color: "var(--fg-dim)", transition: "transform var(--subagent-morph-duration) var(--subagent-morph-ease)" }} />
      </button>
      <div className="klide-subagent-rows" data-open={open} aria-hidden={!open} inert={!open}>
        <div style={{ minHeight: 0, overflow: "hidden" }}>
          <div style={{ maxHeight: 260, overflowY: "auto", padding: "0 0 6px" }}>
            {subagents.map((s) => (
              <TrayRowFor key={s.id} subagent={s} showKind={mixedKinds} open={opened === s.id} onToggle={() => setOpened((was) => (was === s.id ? null : s.id))} onOpenRun={onOpenRun ? () => onOpenRun(s.id) : undefined} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

type TrayRowProps = { subagent: TraySubagent; showKind: boolean; open: boolean; onToggle: () => void; onOpenRun?: () => void };

function TrayRowFor(props: TrayRowProps) {
  return props.subagent.childRunId !== undefined || !props.subagent.provider ? <KitTrayRow {...props} /> : <TrayRow {...props} />;
}

/** Kit's own sub-agent: its child Run is the only source of where it is, so
 *  the row follows that Run — its step, its clock, its steps when opened, and
 *  a gate it raises, which nothing else is listening for. */
function KitTrayRow(props: TrayRowProps) {
  const s = props.subagent;
  const running = s.status === "running";
  const watch = useSubagentWatch(s.childRunId, !!s.childRunId && (running || props.open));
  const step = watch.activity.current;
  const followed: TraySubagent = {
    ...s,
    state: { status: running ? "running" : s.status === "failed" ? "failed" : "completed", startedMs: watch.activity.startedMs },
    activity: step ? [step.name, step.detail].filter(Boolean).join(" ") : undefined,
    nested: watch.events,
  };
  const live = running && isWatchable(watch.activity);
  return (
    <>
      <TrayRow {...props} subagent={followed} trailing={<WorkerCancelButton key={s.childRunId} runId={live ? s.childRunId : undefined} />} />
      {s.childRunId && live && watch.activity.pendingPermission && (
        <div style={{ margin: "2px 12px 8px 36px" }}>
          <SubagentPermissionCard runId={s.childRunId} request={watch.activity.pendingPermission} />
        </div>
      )}
    </>
  );
}

function TrayRow({ subagent: s, showKind, open, onToggle, onOpenRun, trailing }: TrayRowProps & { trailing?: ReactNode }) {
  const working = s.status === "running";
  const done = s.status === "completed";
  const rows = useMemo(
    () => (open && s.nested?.length ? childTranscriptRows(foldedToMsgs(foldAgentEvents(s.nested)), s.task) : []),
    [open, s.nested, s.task],
  );
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", minWidth: 0, paddingRight: trailing ? 8 : 0 }}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        style={{ display: "grid", gridTemplateColumns: "14px minmax(0, max-content) minmax(0, 1fr) auto", alignItems: "center", columnGap: 10, flex: "1 1 auto", width: "100%", padding: "4px 12px", border: "none", background: "transparent", font: "inherit", textAlign: "left", cursor: "default", minWidth: 0 }}
      >
        <SubagentMark status={s.status} />
        {/* One sweep across the name and the brief while it works — the
            Working row's shimmer, painted through the text. */}
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12.5, ...(working ? {} : { color: "var(--fg-dim)" }) }}>
          {/* The type goes once its sub-agent is done — folded away, never
              struck: what was done is the brief, not the kind of helper. Its
              own sweep, since a clip-to-text parent is dropped through a
              child that clips its overflow (WebKit). */}
          {showKind && (
            <span className={`klide-subagent-kind${working ? " ai-working-label" : ""}`} data-gone={done} style={working ? undefined : { color: "var(--fg-subtle)" }}>
              {s.kind}
            </span>
          )}
          <span className={working ? "ai-working-label" : "klide-subagent-brief"} data-done={done}>{s.task}</span>
        </span>
        {/* Its own column, outside the sweep: a clip-to-text parent paints
            through its children's glyphs, so the step would shimmer too. */}
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--fg-dim)" }}>
          {working ? s.activity : null}
        </span>
        <TrayStatusWord subagent={s} />
      </button>
      {trailing}
      </div>
      {open && (
        <div style={{ margin: "2px 12px 8px 36px", padding: "0 0 0 12px", borderLeft: "var(--hairline)", minWidth: 0 }}>
          {onOpenRun && <button type="button" className="klide-button" onClick={onOpenRun}>Open worker</button>}
          {rows.length === 0 && !onOpenRun ? (
            <span style={{ fontSize: 12, color: "var(--fg-dim)" }}>No steps yet.</span>
          ) : (
            rows.map((row, i) => <div key={i}>{renderMessageBody(row, false, { nested: true })}</div>)
          )}
        </div>
      )}
    </div>
  );
}

/** A circle per sub-agent: a turning arc while it works; when it is done a
 *  filled circle carries a contrasting check. Failed keeps the ring in the danger
 *  colour; a sub-agent that stopped or ended without a report keeps a broken
 *  ring, because nothing said it finished. */
function SubagentMark({ status }: { status: TraySubagent["status"] }) {
  return <TaskMark state={status === "running" ? "running" : status === "completed" ? "done" : status === "failed" ? "failed" : "ended"} />;
}

/** The one mark for a unit of delegated work — a sub-agent here, a Mission
 *  task in its card and tray. `queued` is a faint ring (nothing has started);
 *  `review` is a full accent ring (it waits on you); `failed` and
 *  `interrupted` a red ring holding a small exclamation. */
export type TaskMarkState = "running" | "done" | "failed" | "ended" | "queued" | "review" | "interrupted";

export function TaskMark({ state, size = 14 }: { state: TaskMarkState; size?: number }) {
  return (
    <svg className="klide-subagent-mark" data-state={state} width={size} height={size} viewBox="0 0 14 14" aria-label={state} role="img">
      <circle className="klide-subagent-mark-track" cx={7} cy={7} r={6} fill="none" pathLength={100} />
      {state === "running" && <circle className="klide-subagent-mark-arc" cx={7} cy={7} r={6} fill="none" pathLength={100} strokeLinecap="round" />}
      {(state === "interrupted" || state === "failed") && (
        <>
          <path className="klide-subagent-mark-alert" d="M7 4.1v3.4" fill="none" strokeLinecap="round" />
          <circle className="klide-subagent-mark-alert-dot" cx={7} cy={9.7} r={0.8} />
        </>
      )}
      {state === "done" && (
        <>
          <circle className="klide-subagent-mark-complete" cx={7} cy={7} r={6} />
          <path className="klide-subagent-mark-check" d="M4.2 7.1 6.1 9 9.8 5.2" fill="none" pathLength={100} strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
    </svg>
  );
}

function TrayStatusWord({ subagent: s }: { subagent: TraySubagent }) {
  const elapsed = useElapsed(s.status === "running" ? s.state?.startedMs : undefined);
  const style = { fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--fg-dim)", whiteSpace: "nowrap" as const };
  if (s.status === "running") return <span style={style}>{elapsed}</span>;
  // Done says itself: the check and the struck line. Only an outcome that
  // is not "done" needs a word.
  if (s.status === "completed") return null;
  const word = s.status === "failed" ? "Failed" : s.status === "stopped" ? "Stopped" : "Ended";
  return <span style={{ ...style, color: s.status === "failed" ? "var(--danger)" : "var(--fg-dim)" }}>{word}</span>;
}
