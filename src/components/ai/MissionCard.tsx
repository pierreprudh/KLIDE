import { TaskMark } from "./SubagentTray";
import { AgentHeading, agentName, groupByAgent, MissionDisclosure, MissionTaskLine, MissionTray, MissionWorkerTranscript, whereItFailed, missionRouteHasSameBrand, type MissionTrayRow } from "./MissionTray";
export { missionRouteHasSameBrand };
import { MissionWorkflowIcon, ChevronIcon } from "../../icons";
import { renderMarkdown } from "../markdown";
// MissionCard — a Mission drawn in the conversation that planned it.
//
// `plan_mission` returns a draft's id and the route this Run would give it;
// the card reads the durable bundle from disk (the same `mission_list` the
// console polls — Rust emits no Mission event), draws it with MissionFlow,
// and offers the one decision that is the operator's: approve and run. After
// approval the card keeps following the supervisor until the Mission
// completes or parks, so the thread shows the work landing without a visit
// to Mission Control. A Delegate attempt that ends needs a human verdict;
// the selected card offers it in place.
//
// Nothing here is a source of truth: statuses come from the board's
// arbitration over the compiled bundle, and every button is a Rust command.
import { useEffect, useMemo, useState } from "react";
import {
  approveDurableMission,
  compileDurableMissionBundle,
  listDurableMissions,
  missionBranchOf,
  attemptCheckoutOf,
  reviewDurableMissionAttempt,
  saveDurableMissionTask,
  requestDurableMissionTask,
  setDurableMissionPolicy,
  terminalOutcome,
  type DurableMissionBundle,
  type DurableMissionTaskDispatch,
} from "../../agent/durableMissions";
import { presentMissionBoard, type MissionTaskRow } from "../../agent/missionBoard";
import type { GraphTask } from "../../agent/missionGraph";
import { MissionFlow, type MissionFlowMeta } from "../MissionFlow";
import { notify } from "../../toast";
import { errMessage } from "../../errors";
import { makerMark } from "../../modelIdentity";
import { useMissionGates, type MissionGate } from "./missionGates";
import { InlineCommandReview, type CommandInterpreter } from "../InlineCommandReview";
import { InlineDiffReview } from "../InlineDiffReview";
import { listCheckpoints, revertCheckpoint } from "../../agent/client";
import { deleteWorkspaceEntry, isWriteConflict, readWorkspaceTextFile, workspacePathExists, writeWorkspaceTextFile } from "../../workspaceFs";
import { openGitChange } from "../../gitNavigation";
import type { CheckpointEntry } from "../../agent/types";
import { KlideMark, ProviderLogo } from "./icons";
import { missionWorkerEvidence, type PlanMissionReceipt } from "./missionReports";
export { parsePlanMissionReceipt } from "./missionReports";
import "./missionReportCard.css";
import { Tooltip } from "../Tooltip";
import { MissionTaskEditor } from "./MissionTaskEditor";
import { GOAL_POLICIES, nextGoalPolicy, type GoalPolicy } from "./autonomyLadder";
import { QuestionCard } from "./QuestionCard";
import { MissionBranchActions } from "./MissionBranchActions";
import { providerName } from "../../agent/providers";
import type { ProviderId } from "../../agent/types";
import { GAP } from "../../gap";

const POLL_MS = 1200;

/** The bundle for one Mission, re-read while it can still change. */
function useMissionBundle(workspaceRoot: string | null | undefined, missionId: string, follow = true) {
  const [bundle, setBundle] = useState<DurableMissionBundle | null>(null);
  const [missing, setMissing] = useState(false);
  const settled = bundle ? terminalOutcome(bundle.events)?.event.type === "mission_completed" : false;

  useEffect(() => {
    if (!workspaceRoot) return;
    let live = true;
    let timer: number | null = null;
    const read = async () => {
      try {
        const found = (await listDurableMissions(workspaceRoot)).find((b) => b.mission.id === missionId) ?? null;
        if (!live) return;
        setMissing(found === null);
        setBundle((prev) => {
          if (!found) return prev;
          const prevSeq = prev?.events[prev.events.length - 1]?.seq ?? -1;
          const nextSeq = found.events[found.events.length - 1]?.seq ?? -1;
          return prev && prevSeq >= nextSeq && prev.tasks.length === found.tasks.length && prev.report?.markdown === found.report?.markdown ? prev : found;
        });
      } catch {
        if (live) setMissing(true);
      }
      if (live && follow && !settled) timer = window.setTimeout(() => void read(), POLL_MS);
    };
    void read();
    return () => {
      live = false;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [workspaceRoot, missionId, follow, settled]);

  return { bundle, missing, setBundle };
}

export function MissionReportCard({ workspaceRoot, missionId, fallback }: {
  workspaceRoot?: string | null;
  missionId: string;
  fallback: string;
}) {
  const { bundle } = useMissionBundle(workspaceRoot, missionId, false);
  const [missionDetailsOpen, setMissionDetailsOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [shownTranscript, setShownTranscript] = useState<string | null>(null);
  const [loadedTranscript, setLoadedTranscript] = useState<string | null>(null);
  const report = bundle?.report;
  if (!bundle || !report || terminalOutcome(bundle.events)?.event.type !== "mission_completed") {
    return <div>{renderMarkdown(fallback)}</div>;
  }

  const state = compileDurableMissionBundle(bundle);
  const rows: MissionTrayRow[] = bundle.tasks.map((task) => {
    const recorded = state.tasks[task.id];
    const accepted = recorded?.attempts.find((attempt) => attempt.runId === recorded.acceptedRunId);
    return {
      taskId: task.id, title: task.title, status: recorded?.status ?? "queued",
      runId: accepted?.runId, startedMs: accepted?.attachedMs, settledMs: accepted?.settledMs,
      workerKind: task.dispatch?.workerKind, provider: task.dispatch?.provider, model: task.dispatch?.model,
    };
  });
  const done = rows.filter((row) => row.status === "done").length;
  const branch = missionBranchOf(bundle.events);
  const readOnly = rows.length > 0 && bundle.tasks.every((task) => {
    const recorded = state.tasks[task.id];
    const accepted = recorded?.attempts.find((attempt) => attempt.runId === recorded.acceptedRunId);
    return !task.writesFiles && accepted?.validation?.filesChanged === 0;
  });
  return (
    <section className="klide-mission-report-card" aria-label="Mission report">
      <header className="klide-mission-report-header">
        <KlideMark size={18} />
        <div>
          <strong>{bundle.mission.title}</strong>
          <div className="klide-mission-report-status">Completed{readOnly && ", no file changes reported"}</div>
        </div>
        <span className="klide-mission-report-count">{done} of {rows.length} done</span>
      </header>
      <div className="klide-mission-report-workers">
        {groupByAgent(rows).map((agent) => (
          <section key={agent.key} aria-label={agentName(agent)} className="klide-mission-report-group">
            <AgentHeading group={agent} />
            {agent.rows.map((row) => {
              const open = selected === row.taskId;
              const runId = row.runId;
              const evidence = runId ? missionWorkerEvidence(report.markdown, row.title, runId) : null;
              return <div key={row.taskId}>
                <MissionTaskLine row={row} expanded={open} onClick={() => { setSelected(open ? null : row.taskId); setShownTranscript(null); }} />
                <MissionDisclosure open={open}><div className="klide-mission-report-evidence klide-mission-review-content">
                  {evidence ? renderMarkdown(evidence) : <p>Worker evidence is available in Mission details.</p>}
                  {runId && <button type="button" className="klide-mission-text-action" aria-expanded={shownTranscript === runId} onClick={() => { setLoadedTranscript(runId); setShownTranscript(shownTranscript === runId ? null : runId); }}>Worker transcript</button>}
                  {runId && <MissionDisclosure open={shownTranscript === runId}><div className="klide-mission-review-content klide-mission-report-transcript">{loadedTranscript === runId && <MissionWorkerTranscript runId={runId} task={row.title} />}</div></MissionDisclosure>}
                </div></MissionDisclosure>
              </div>;
            })}
          </section>
        ))}
      </div>
      <div className="klide-mission-report-details">
        <button type="button" className="klide-mission-report-details-toggle" aria-expanded={missionDetailsOpen} onClick={() => setMissionDetailsOpen(!missionDetailsOpen)}>
          Mission details <ChevronIcon open={missionDetailsOpen} size={11} />
        </button>
        <MissionDisclosure open={missionDetailsOpen}>
          <div className="klide-mission-report-evidence klide-mission-review-content klide-mission-report-full-evidence">{renderMarkdown(report.markdown)}</div>
        </MissionDisclosure>
      </div>
      {workspaceRoot && branch && <MissionBranchActions workspaceRoot={workspaceRoot} branch={branch} refreshKey={bundle.events.length} />}
    </section>
  );
}

/** The approved Mission's tasks above the composer, while it can still move. */
export function MissionWorkerTray({ workspaceRoot, missionId }: { workspaceRoot?: string | null; missionId: string }) {
  const { bundle, setBundle } = useMissionBundle(workspaceRoot, missionId);
  const [reviewing, setReviewing] = useState<string | null>(null);
  if (!bundle || terminalOutcome(bundle.events)) return null;
  const state = compileDurableMissionBundle(bundle);
  if (state.missions[missionId]?.approvedAtMs == null) return null;
  const boardRows = presentMissionBoard({
    state, missionId, liveCards: {}, missionLive: true,
    plan: bundle.tasks.map((task) => ({ taskId: task.id, title: task.title, dependsOn: task.dependencies })),
  });
  const byId = new Map(boardRows.map((row) => [row.taskId, row]));
  const titles = new Map(bundle.tasks.map((task) => [task.id, task.title]));
  const rows: MissionTrayRow[] = bundle.tasks.map((task) => {
    const row = byId.get(task.id);
    const attempt = row?.lastAttempt;
    const waitingFor = task.dependencies.filter((id) => byId.get(id)?.status !== "done");
    return {
      taskId: task.id,
      title: task.title,
      status: row?.status ?? "queued",
      runId: attempt?.runId,
      waitingFor: waitingFor.map((id) => titles.get(id) ?? id),
      branch: attempt ? attemptCheckoutOf(bundle.events, attempt.runId)?.branch : undefined,
      acceptanceCriteria: task.acceptanceCriteria,
      startedMs: attempt?.attachedMs,
      settledMs: attempt?.settledMs,
      failure: whereItFailed(attempt),
      workerKind: task.dispatch?.workerKind,
      provider: task.dispatch?.provider,
      model: task.dispatch?.model,
    };
  });
  if (rows.every((r) => r.status === "done")) return null;
  return <MissionTray rows={rows} reviewing={reviewing} onReview={async (row, accepted) => {
    if (!workspaceRoot || !row.runId || reviewing) return;
    setReviewing(row.runId);
    try {
      setBundle(await reviewDurableMissionAttempt(workspaceRoot, missionId, {
        taskId: row.taskId, runId: row.runId, accepted,
      }));
    } catch (error) {
      notify(`Couldn't record the review — ${errMessage(error)}`, { tone: "warn" });
    } finally {
      setReviewing(null);
    }
  }} />;
}

const NO_ATTEMPTS: ReadonlyArray<{ taskId: string; runId: string }> = [];

/** Harness attempts still running — the ones whose pauses (diff, command,
 *  question) can wait on a person. */
function runningAttempts(bundle: DurableMissionBundle | null): Array<{ taskId: string; runId: string }> {
  if (!bundle) return [];
  const out: Array<{ taskId: string; runId: string }> = [];
  for (const task of bundle.tasks) {
    if (task.dispatch?.workerKind === "delegate") continue;
    const attached = bundle.events.filter((line) => line.event.type === "attempt_attached" && line.event.taskId === task.id);
    const last = attached[attached.length - 1];
    if (!last || last.event.type !== "attempt_attached") continue;
    const runId = last.event.runId;
    const settled = bundle.events.some((line) =>
      (line.event.type === "attempt_validation_recorded" || line.event.type === "attempt_settled" || line.event.type === "attempt_dispatch_failed" || line.event.type === "attempt_interrupted")
      && line.event.runId === runId);
    if (!settled) out.push({ taskId: task.id, runId });
  }
  return out;
}

/** Harness attempts that finished and wait for the operator's review — their
 *  edits are shown then, at the end, not while the worker writes them. */
function openAttempts(bundle: DurableMissionBundle | null): string[] {
  if (!bundle) return [];
  const state = compileDurableMissionBundle(bundle);
  const out: string[] = [];
  for (const task of bundle.tasks) {
    if (task.dispatch?.workerKind === "delegate") continue;
    const attempts = state.tasks[task.id]?.attempts ?? [];
    const last = attempts[attempts.length - 1];
    if (last && last.status === "review") out.push(last.runId);
  }
  return out;
}

type AppliedEdit = CheckpointEntry & { runId: string };

/** The edits the Mission's open attempts already applied, newest last. An open
 *  attempt has settled, so its checkpoints only change when the Mission does —
 *  read again on `refreshKey`, never on a timer. */
function useAppliedEdits(runIds: string[], refreshKey: number) {
  const [edits, setEdits] = useState<AppliedEdit[]>([]);
  const key = runIds.join(",");
  useEffect(() => {
    let live = true;
    void (async () => {
      const found: AppliedEdit[] = [];
      for (const runId of runIds) {
        // A run with no checkpoints answers an empty list; a throw is a real failure.
        try { found.push(...(await listCheckpoints(runId)).map((entry) => ({ ...entry, runId }))); }
        catch (error) { if (live) notify(`Couldn't read a worker's edits — ${errMessage(error)}`, { tone: "warn" }); }
      }
      found.sort((a, b) => a.ts - b.ts);
      if (!live) return;
      setEdits((prev) => prev.length === found.length && prev.every((e, i) => e.toolCallId === found[i].toolCallId && e.runId === found[i].runId) ? prev : found);
    })();
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, refreshKey]);
  return { edits };
}

/** Undo (`"old"`) or put back (`"new"`) an applied edit, only while the file
 *  still holds the edit's other side: anything newer is somebody's work, and
 *  stays. A file that is gone has nothing to lose, so it comes back. */
export async function flipEdit(
  edit: { workspaceRoot: string; path: string; oldContent: string; newContent: string; isCreate: boolean }, content: "old" | "new",
): Promise<void> {
  const { workspaceRoot: root, path } = edit;
  const newer = () => new Error("it has newer changes, so it was left as it is");
  const exists = await workspacePathExists(root, path);
  if (content === "old" && edit.isCreate) {
    if (!exists) return;
    if (await readWorkspaceTextFile(root, path) !== edit.newContent) throw newer();
    return deleteWorkspaceEntry(root, path);
  }
  const otherSide = content === "old" ? edit.newContent : edit.isCreate ? null : edit.oldContent;
  try { await writeWorkspaceTextFile(root, path, content === "old" ? edit.oldContent : edit.newContent, exists ? otherSide : null); }
  catch (error) { throw isWriteConflict(error) ? newer() : error; }
}

/** The edits a Revert or an Apply of `target` has to move with it so the file
 *  stays a prefix of its history: reverting an edit first reverts every later
 *  applied edit to the same file (newest first); applying one first applies
 *  every earlier reverted edit (oldest first). `edits` is in time order. */
export function editChain<E extends { workspaceRoot: string; path: string }>(
  edits: E[],
  target: E,
  reverted: (edit: E) => boolean,
  direction: "revert" | "apply",
): E[] {
  const at = edits.indexOf(target);
  if (at < 0) return [];
  const sameFile = (edit: E) => edit.workspaceRoot === target.workspaceRoot && edit.path === target.path;
  if (direction === "revert") {
    return edits.filter((edit, i) => i >= at && sameFile(edit) && !reverted(edit)).reverse();
  }
  return edits.filter((edit, i) => i <= at && sameFile(edit) && reverted(edit));
}

/** A Mission worker's work, drawn the way the conversation draws its own:
 *  under the message, the classic card, the task's name above it. Edits are
 *  applied by default and offer only Revert; a pause (a command, a question,
 *  or a diff under the Review policy) waits for an answer. */
export function MissionGateReviews({ workspaceRoot, missionId }: { workspaceRoot?: string | null; missionId: string }) {
  const { bundle } = useMissionBundle(workspaceRoot, missionId);
  const running = useMemo(() => runningAttempts(bundle), [bundle]);
  const open = useMemo(() => openAttempts(bundle), [bundle]);
  const { gates, answerPermission, answerDiff, answerQuestion } = useMissionGates(running);
  const { edits: applied } = useAppliedEdits(open, bundle?.events.length ?? 0);
  // Reverted edits stay on screen with Apply, which puts them back — the
  // checkpoint is gone once used, so both directions after the first write
  // the file from the edit's own two contents.
  const [toggled, setToggled] = useState<Record<string, { edit: AppliedEdit; reverted: boolean }>>({});
  const idOf = (edit: AppliedEdit) => `${edit.runId}:${edit.toolCallId}`;
  const edits = [...applied.filter((edit) => !toggled[idOf(edit)]), ...Object.values(toggled).map((t) => t.edit)].sort((a, b) => a.ts - b.ts);
  if (!bundle || (gates.length === 0 && edits.length === 0)) return null;
  const taskOfRun = (runId: string) => {
    const state = compileDurableMissionBundle(bundle);
    return bundle.tasks.find((task) => state.tasks[task.id]?.attempts.some((attempt) => attempt.runId === runId));
  };
  const titleOf = (taskId: string) => bundle.tasks.find((task) => task.id === taskId)?.title ?? taskId;
  const warn = (error: unknown) => notify(`Couldn't answer — ${errMessage(error)}`, { tone: "warn" });
  const isReverted = (edit: AppliedEdit) => toggled[idOf(edit)]?.reverted === true;
  // Each step is recorded as it lands, so a failure part-way leaves the cards
  // saying what the file actually holds.
  const revert = async (edit: AppliedEdit) => {
    for (const step of editChain(edits, edit, isReverted, "revert")) {
      try {
        if (toggled[idOf(step)]) await flipEdit(step, "old");
        else await revertCheckpoint(step.runId, step.toolCallId);
        setToggled((prev) => ({ ...prev, [idOf(step)]: { edit: step, reverted: true } }));
      } catch (error) { notify(`Couldn't revert ${step.path} — ${errMessage(error)}`, { tone: "warn" }); return; }
    }
  };
  const reapply = async (edit: AppliedEdit) => {
    for (const step of editChain(edits, edit, isReverted, "apply")) {
      try {
        await flipEdit(step, "new");
        setToggled((prev) => ({ ...prev, [idOf(step)]: { edit: step, reverted: false } }));
      } catch (error) { notify(`Couldn't apply ${step.path} — ${errMessage(error)}`, { tone: "warn" }); return; }
    }
  };
  return <div style={{ display: "grid", gap: 6, margin: "2px 0 4px 32px" }}>
    {edits.map((edit) => (
      <div key={idOf(edit)} style={{ display: "grid", gap: 4 }}>
        <span style={{ fontSize: 11.5, color: "var(--fg-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{taskOfRun(edit.runId)?.title ?? "Mission worker"}</span>
        <InlineDiffReview
          edit={{ path: edit.path, oldContent: edit.oldContent, newContent: edit.newContent, isCreate: edit.isCreate }}
          onOpenInGit={() => openGitChange(edit.workspaceRoot, edit.path)}
          onRevert={() => void revert(edit)}
          onReapply={toggled[idOf(edit)]?.reverted ? () => void reapply(edit) : undefined}
        />
      </div>
    ))}
    {gates.map((gate) => (
      <GateRow
        key={gate.kind === "permission" ? gate.request.id : gate.kind === "diff" ? gate.proposal.id : gate.question.requestId}
        gate={gate}
        title={titleOf(gate.taskId)}
        onPermission={(allow, scope) => { if (gate.kind === "permission") void answerPermission(gate, allow, scope).catch(warn); }}
        onQuestion={(answer) => { if (gate.kind === "question") void answerQuestion(gate, answer).catch(warn); }}
        onDiff={(apply) => { if (gate.kind === "diff") void answerDiff(gate, apply).catch(warn); }}
      />
    ))}
  </div>;
}

type MissionCardProps = { variant?: "conversation" | "sidebar"; receipt: PlanMissionReceipt; workspaceRoot?: string | null; onOpenRun?: (runId: string) => void };

export function MissionCard(props: MissionCardProps) {
  return <MissionCardBody key={`${props.workspaceRoot}:${props.receipt.missionId}`} {...props} />;
}

function MissionCardBody({ receipt, workspaceRoot, onOpenRun, variant = "conversation" }: MissionCardProps) {
  const { bundle, missing, setBundle } = useMissionBundle(workspaceRoot, receipt.missionId);
  const [expanded, setExpanded] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  // The report folds to one line; the plan above it is the summary.
  const [reportOpen, setReportOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Applied by default: a worker edits its own worktree, the Mission's review
  // of the attempt is the real gate, and every edit can be reverted under the
  // message. Commands still ask.
  const [policy, setPolicy] = useState<GoalPolicy>("auto");
  const [dirty, setDirty] = useState(false);
  const [routes, setRoutes] = useState<Record<string, DurableMissionTaskDispatch>>({});

  // The running attempts, so their gates reach this card. A Delegate attempt
  // has no Harness transcript to follow; its verdict comes after exit.
  const running = useMemo(() => runningAttempts(bundle), [bundle]);
  // In a conversation the reviews render under the message (MissionGateReviews,
  // mounted by the panel where its own diff review sits); the card would only
  // attach to the same Runs a second time.
  const { gates, answerPermission, answerDiff, answerQuestion } = useMissionGates(variant === "conversation" ? NO_ATTEMPTS : running);

  const view = useMemo(() => {
    if (!bundle) return null;
    const state = compileDurableMissionBundle(bundle);
    const mission = state.missions[bundle.mission.id];
    const approved = mission?.approvedAtMs != null;
    const terminal = terminalOutcome(bundle.events);
    const rows = presentMissionBoard({
      state,
      missionId: bundle.mission.id,
      plan: bundle.tasks.map((task) => ({ taskId: task.id, title: task.title, dependsOn: task.dependencies })),
      liveCards: {},
      missionLive: approved && terminal === null,
    });
    const rowById = new Map(rows.map((row) => [row.taskId, row]));
    const tasks: GraphTask[] = bundle.tasks.map((task) => ({ id: task.id, dependencies: task.dependencies }));
    const meta: Record<string, MissionFlowMeta> = {};
    for (const task of bundle.tasks) {
      const row = rowById.get(task.id);
      meta[task.id] = {
        title: task.title,
        phase: task.phase,
        caption: row?.block?.reason,
        worker: <RouteMark
          route={approved ? task.dispatch : routes[task.id] ?? receipt.taskRoutes?.[task.id] ?? receipt.route}
          size={20}
          onOpen={row?.lastAttempt && onOpenRun ? () => onOpenRun(row.lastAttempt!.runId) : undefined}
        />,
        status: gates.some((gate) => gate.taskId === task.id) ? "waiting" : row?.status ?? "queued",
      };
    }
    const done = rows.filter((row) => row.status === "done").length;
    return { approved, terminal, rows, rowById, tasks, meta, done };
  }, [bundle, gates, routes, receipt.taskRoutes, receipt.route, onOpenRun]);

  async function approveAndRun() {
    if (!workspaceRoot || !bundle || !receipt.route || busy || dirty) return;
    setBusy(true);
    try {
      setBundle(await approveDurableMission(workspaceRoot, bundle.mission.id, {
        tasks: bundle.tasks.map((task) => ({ taskId: task.id, ...(routes[task.id] ?? receipt.taskRoutes?.[task.id] ?? receipt.route!), ...(policy === "full" ? { requireDiffReview: false, autoApproveCommands: true } : policy === "auto" ? { requireDiffReview: false, autoApproveCommands: false } : { autoApproveCommands: false }) })),
        autoStart: true,
      }));
    } catch (error) {
      notify(`Couldn't start the Mission — ${errMessage(error)}`, { tone: "warn" });
    } finally {
      setBusy(false);
    }
  }

  async function review(row: MissionTaskRow, accepted: boolean) {
    if (!workspaceRoot || !bundle || !row.lastAttempt || busy) return;
    setBusy(true);
    try {
      setBundle(await reviewDurableMissionAttempt(workspaceRoot, bundle.mission.id, { taskId: row.taskId, runId: row.lastAttempt.runId, accepted }));
    } catch (error) {
      notify(`Couldn't record the review — ${errMessage(error)}`, { tone: "warn" });
    } finally {
      setBusy(false);
    }
  }

  if (missing && !bundle) {
    return <Frame title={receipt.title} variant={variant}><Line dim>This Mission is no longer on disk.</Line></Frame>;
  }
  if (!view || !bundle) {
    return <Frame title={receipt.title} variant={variant}><Line dim>Reading the plan…</Line></Frame>;
  }

  const selectedTask = selected ? bundle.tasks.find((task) => task.id === selected) ?? null : null;
  const selectedRow = selected ? view.rowById.get(selected) ?? null : null;
  const total = bundle.tasks.length;
  const currentPolicy = view.approved
    ? bundle.tasks.every((task) => task.dispatch?.autoApproveCommands && !task.dispatch.requireDiffReview) ? "full" : bundle.tasks.every((task) => !task.dispatch?.requireDiffReview) ? "auto" : "review"
    : policy;
  const policyChoice = GOAL_POLICIES.find((choice) => choice.key === currentPolicy)!;
  const nextPolicy = nextGoalPolicy(currentPolicy);

  const completed = view.terminal?.event.type === "mission_completed";
  const missionBranch = missionBranchOf(bundle.events);
  const compact = variant === "sidebar" && gates.length === 0 && (!completed || !expanded);
  const detailsToggle = variant === "sidebar" && completed && gates.length === 0 ? <button type="button" aria-label={compact ? "Expand Mission details" : "Compact Mission"} aria-expanded={!compact} title={compact ? "Expand Mission details" : "Compact Mission"} onClick={() => setExpanded(!expanded)} style={{ marginLeft: "auto", flexShrink: 0, display: "grid", placeItems: "center", width: 24, height: 24, padding: 0, border: 0, background: "transparent", color: "var(--fg-dim)", cursor: "default" }}><ChevronIcon size={14} open={!compact} /></button> : undefined;
  if (compact) return <Frame title={bundle.mission.title} variant={variant} action={detailsToggle}>
    <div style={{ padding: "0 14px 12px", display: "grid", gap: 10 }}>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
        <Line dim>{view.terminal?.event.type === "mission_parked" ? "Parked" : completed ? "Completed" : view.approved ? "Running" : "Draft"}</Line>
        <Line dim>{view.done}/{total}</Line>
      </div>
      {view.terminal?.event.type === "mission_parked" && <Line dim>{view.terminal.event.reason}</Line>}
      <div role="progressbar" aria-label="Mission progress" aria-valuenow={view.done} aria-valuemin={0} aria-valuemax={Math.max(total, 1)} style={{ height: 2, borderRadius: 2, overflow: "hidden", background: "var(--border)" }}>
        <div style={{ width: `${view.done / Math.max(total, 1) * 100}%`, height: "100%", borderRadius: 2, background: "var(--accent)", opacity: 0.5, transition: "width var(--motion-med) var(--ease-out)" }} />
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
          {bundle.tasks.filter((task, position, tasks) => task.dispatch && tasks.findIndex((other) =>
            other.dispatch?.provider === task.dispatch?.provider && other.dispatch?.model === task.dispatch?.model
          ) === position).map(task => <RouteMark key={task.id} route={task.dispatch} size={14} onOpen={() => setExpanded(true)} />)}
        </div>
        {completed ? <button className="github-observer-action" style={{ fontSize: 11, flexShrink: 0 }} onClick={() => setExpanded(true)}>View report</button> : !view.approved ? <Line dim>Awaiting approval in chat</Line> : null}
      </div>
    </div>
  </Frame>;

  function selectTask(id: string | null) {
    if (dirty) notify("Save the task before selecting another", { tone: "warn" });
    else setSelected(id);
  }

  const gateRows = gates.map((gate) => (
    <GateRow
      key={gate.kind === "permission" ? gate.request.id : gate.kind === "diff" ? gate.proposal.id : gate.question.requestId}
      gate={gate}
      title={view.meta[gate.taskId]?.title ?? gate.taskId}
      inset
      onPermission={(allow, scope) => { if (gate.kind === "permission") void answerPermission(gate, allow, scope).catch((error) => notify(`Couldn't answer — ${errMessage(error)}`, { tone: "warn" })); }}
      onQuestion={(answer) => { if (gate.kind === "question") void answerQuestion(gate, answer).catch((error) => notify(`Couldn't answer — ${errMessage(error)}`, { tone: "warn" })); }}
      onDiff={(apply) => { if (gate.kind === "diff") void answerDiff(gate, apply).catch((error) => notify(`Couldn't answer — ${errMessage(error)}`, { tone: "warn" })); }}
    />
  ));

  if (dismissed && !view.approved) return <button type="button" className="klide-mission-text-action" style={{ margin: "6px 0" }} onClick={() => setDismissed(false)}>Show proposed Mission <ChevronIcon size={11} /></button>;

  return (<>
    <Frame title={bundle.mission.title} variant={variant} action={detailsToggle} draft={!view.approved}>
      {variant === "conversation" && (
        <ol aria-label="Mission tasks" style={{ listStyle: "none", padding: "6px 0", margin: 0 }}>
          {bundle.tasks.map((task) => {
            const row = view.rowById.get(task.id);
            const attempt = view.approved ? row?.lastAttempt : null;
            const waiting = gates.some((gate) => gate.taskId === task.id);
            return <li key={task.id}>
              <MissionTaskLine
                inset={14}
                fontSize={13}
                leading={<RouteMark route={view.approved ? task.dispatch : routes[task.id] ?? receipt.taskRoutes?.[task.id] ?? receipt.route} size={13} inline />}
                expanded={selected === task.id}
                onClick={() => selectTask(selected === task.id ? null : task.id)}
                row={{
                  taskId: task.id,
                  title: task.title,
                  status: !view.approved ? "queued" : waiting ? "review" : row?.status ?? "queued",
                  runId: attempt?.runId,
                  startedMs: attempt?.attachedMs,
                  settledMs: attempt?.settledMs,
                  failure: whereItFailed(attempt),
                }}
              />
            </li>;
          })}
        </ol>
      )}
      {variant !== "conversation" && <MissionFlow tasks={view.tasks} meta={view.meta} selected={selected} onSelect={selectTask} />}

      {selectedTask && !view.approved && (
        <MissionTaskEditor key={`${selectedTask.id}:${selectedTask.updatedMs}`} task={selectedTask} tasks={bundle.tasks} route={routes[selectedTask.id] ?? receipt.taskRoutes?.[selectedTask.id] ?? receipt.route} busy={busy} onDirty={setDirty} onRoute={(route) => setRoutes((current) => ({ ...current, [selectedTask.id]: route }))} onSave={async (input) => {
          if (!workspaceRoot || busy) return;
          setBusy(true);
          try { setBundle(await saveDurableMissionTask(workspaceRoot, bundle.mission.id, input)); }
          catch (error) { notify(`Couldn't save task — ${errMessage(error)}`, { tone: "warn" }); }
          finally { setBusy(false); }
        }} />
      )}
      {selectedTask && view.approved && (
        <div style={{ display: "grid", gap: 6, padding: "10px 14px 2px" }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: "var(--fg-strong)" }}>{selectedTask.title}</span>
          {selectedTask.bodyMarkdown.trim() && (
            <span style={{ fontSize: 12.5, lineHeight: 1.55, color: "var(--fg-subtle)", whiteSpace: "pre-wrap" }}>{selectedTask.bodyMarkdown.trim()}</span>
          )}
          {selectedTask.acceptanceCriteria.length > 0 && (
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, lineHeight: 1.55, color: "var(--fg-subtle)" }}>
              {selectedTask.acceptanceCriteria.map((criterion, i) => <li key={i}>{criterion}</li>)}
            </ul>
          )}
          {selectedRow?.lastAttempt && onOpenRun && <button className="klide-button" onClick={() => onOpenRun(selectedRow.lastAttempt!.runId)}>Open worker</button>}
          {selectedRow && view.terminal?.event.type === "mission_parked" && selectedRow.status !== "done" && selectedRow.status !== "review" && selectedRow.ready && (
            <button className="klide-button" disabled={busy} onClick={async () => {
              if (!workspaceRoot || busy) return;
              setBusy(true);
              try { setBundle(await requestDurableMissionTask(workspaceRoot, bundle.mission.id, selectedRow.taskId)); }
              catch (error) { notify(`Couldn't retry task — ${errMessage(error)}`, { tone: "warn" }); }
              finally { setBusy(false); }
            }}>{selectedRow.lastAttempt ? "Retry task" : "Run task"}</button>
          )}
          {selectedRow?.status === "review" && selectedRow.lastAttempt && (
            <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
              <button className="klide-button klide-button-primary" disabled={busy} onClick={() => void review(selectedRow, true)}>Accept</button>
              <button className="klide-button" disabled={busy} onClick={() => void review(selectedRow, false)}>Reject</button>
            </div>
          )}
          {selectedRow?.status === "review" && selectedRow.lastAttempt && (() => {
            const checkout = attemptCheckoutOf(bundle.events, selectedRow.lastAttempt.runId);
            return checkout && (
              <Line dim>
                Worked on <code style={{ fontFamily: "var(--font-mono)" }}>{checkout.branch}</code> in {checkout.path}. Accept commits what it left and adds it to the Mission branch.
              </Line>
            );
          })()}
        </div>
      )}

      {gateRows}

      <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 14px 12px", minHeight: 40 }}>
        {!view.approved ? (
          <>
            <button className="klide-button klide-button-primary" disabled={busy || dirty || !receipt.route || !workspaceRoot || Object.values(routes).some((route) => !route.model)} onClick={() => void approveAndRun()}>
              {busy ? "Starting…" : `Approve and run (${total})`}
            </button>
            {variant === "conversation" && <button type="button" className="klide-mission-text-action" disabled={busy || dirty} onClick={() => setDismissed(true)}>Dismiss</button>}
            {!receipt.route && <Line dim>No route for this Run</Line>}
          </>
        ) : view.terminal?.event.type === "mission_parked" ? (
          (() => {
            // One word for why it stopped, and the one thing to do about it.
            // The supervisor's sentence stays on hover.
            const stuck = view.rows.find((row) => (row.status === "interrupted" || row.status === "failed") && row.ready);
            const reason = view.terminal.event.reason;
            return <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <span title={reason} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {stuck && <TaskMark state={stuck.status === "failed" ? "failed" : "interrupted"} size={12} />}
                <Line tone={stuck ? "var(--danger)" : "var(--fg-subtle)"}>{stuck ? "Stopped" : "Paused"}</Line>
              </span>
              {stuck && <button type="button" className="klide-mission-text-action" disabled={busy} onClick={async () => {
                if (!workspaceRoot || busy) return;
                setBusy(true);
                try { setBundle(await requestDurableMissionTask(workspaceRoot, bundle.mission.id, stuck.taskId)); }
                catch (error) { notify(`Couldn't retry — ${errMessage(error)}`, { tone: "warn" }); }
                finally { setBusy(false); }
              }}>Retry</button>}
            </span>;
          })()
        ) : view.terminal ? (
          <span style={{ display: "inline-flex", gap: 10 }}><Line>Done</Line><Line dim>{view.done} of {total}</Line></span>
        ) : (
          <Line dim>{view.done} of {total} done</Line>
        )}
        <button
          type="button"
          className={currentPolicy === "review" ? "klide-ai-mode-note klide-ai-mode-note--muted" : "klide-ai-mode-note"}
          disabled={busy || view.terminal?.event.type === "mission_completed"}
          title={`${policyChoice.description}. Click: ${nextPolicy.label}.`}
          style={{ marginLeft: "auto", flexShrink: 0 }}
          onClick={async () => {
            if (!view.approved) { setPolicy(nextPolicy.key); return; }
            if (!workspaceRoot || busy) return;
            setBusy(true);
            try { setBundle(await setDurableMissionPolicy(workspaceRoot, bundle.mission.id, nextPolicy.review, nextPolicy.commands)); }
            catch (error) { notify(`Couldn't change policy — ${errMessage(error)}`, { tone: "warn" }); }
            finally { setBusy(false); }
          }}
        >
          <span key={currentPolicy} className="klide-ai-mode-note-label">{policyChoice.label}</span>
        </button>
      </div>
      {bundle.report && <section aria-label="Mission report" style={{ borderTop: "var(--hairline)", padding: "6px 8px" }}>
        <button type="button" className="klide-mission-text-action" aria-expanded={reportOpen} onClick={() => setReportOpen((open) => !open)}>
          Report <ChevronIcon open={reportOpen} size={11} />
        </button>
        {reportOpen && <div className="ai-msg-in" style={{ padding: "4px 6px 10px", fontSize: 13, lineHeight: 1.6, overflowWrap: "anywhere" }}>{renderMarkdown(bundle.report.markdown)}</div>}
      </section>}
      {workspaceRoot && missionBranch && <MissionBranchActions workspaceRoot={workspaceRoot} branch={missionBranch} refreshKey={bundle.events.length} />}
    </Frame>
  </>);
}

/** A worker's pause, drawn as the panel draws its own: the task it belongs
 *  to on a line above, then the command or the diff with its answers. */
function GateRow({ gate, title, inset, onPermission, onDiff, onQuestion }: {
  gate: MissionGate;
  title: string;
  /** Inside a card (the sidebar): a hairline above. Under it: nothing. */
  inset?: boolean;
  onPermission: (allow: boolean, scope: "once" | "run" | "project") => void;
  onDiff: (apply: boolean) => void;
  onQuestion: (answer: string) => void;
}) {
  const [answer, setAnswer] = useState("");
  return (
    <div style={{ padding: inset ? "6px 14px 2px" : "2px 0 0", borderTop: inset ? "var(--hairline)" : undefined, display: "grid", gap: 4 }}>
      <span style={{ fontSize: 11.5, color: "var(--fg-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
      {gate.kind === "question" ? (
        <QuestionCard question={gate.question.question} choices={gate.question.choices} onChoose={onQuestion} answer={answer} onAnswerChange={setAnswer} onSubmit={() => onQuestion(answer)} onSkip={() => onQuestion("")} />
      ) : gate.kind === "permission" ? (
        (() => {
          const input = (gate.request.input ?? {}) as { command?: string; externalPaths?: string[]; interpreter?: CommandInterpreter | null };
          return (
            <InlineCommandReview
              command={input.command ?? gate.request.summary ?? gate.request.toolName}
              kind={input.command ? "command" : "network"}
              detail={gate.request.reason}
              externalPaths={input.externalPaths}
              interpreter={input.interpreter ?? undefined}
              onReject={() => onPermission(false, "once")}
              onApproveOnce={() => onPermission(true, "once")}
              onApproveForRun={() => onPermission(true, "run")}
              onApproveForProject={() => onPermission(true, "project")}
            />
          );
        })()
      ) : (
        <InlineDiffReview
          edit={{ path: gate.proposal.path, oldContent: gate.proposal.oldContent, newContent: gate.proposal.newContent, isCreate: gate.proposal.isCreate, reason: gate.proposal.reason }}
          onApply={() => onDiff(true)}
          onReject={() => onDiff(false)}
        />
      )}
    </div>
  );
}


/** One quiet worker mark; identity lives in the shared hover/focus tooltip. */
function RouteMark({ route, size = 16, onOpen, inline = false }: { route: DurableMissionTaskDispatch | undefined; size?: number; onOpen?: () => void; inline?: boolean }) {
  if (!route) return null;
  const provider = route.provider as ProviderId;
  const model = route.model === "default" ? null : route.model;
  const kit = route.workerKind === "harness";
  const harnessName = kit ? "Kit" : providerName(provider);
  const harnessLogo = kit ? <KlideMark size={size} /> : <ProviderLogo id={provider} size={size} />;
  const modelLogo = model && (kit || !missionRouteHasSameBrand(provider, model)) ? makerMark(model, provider, size) : null;
  const routeName = [harnessName, model].filter(Boolean).join(GAP);
  if (inline) {
    return <span role="img" aria-label={routeName} title={routeName} style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
      {harnessLogo}
      {modelLogo}
    </span>;
  }
  const mark = (name: string, logo: React.ReactNode) => (
    <Tooltip label={name} description={onOpen ? "Open worker" : undefined} placement="bottom">
      <button
        type="button"
        aria-label={onOpen ? `Open worker: ${name}` : name}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => { event.stopPropagation(); onOpen?.(); }}
        style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: size + 12, height: size + 12, flexShrink: 0, padding: 6, border: 0, borderRadius: "var(--radius-sm)", background: "transparent", color: "inherit", cursor: "default" }}
      >{logo}</button>
    </Tooltip>
  );
  return <span style={{ display: "inline-flex", alignItems: "center", gap: 2, padding: modelLogo ? "1px 2px" : 0, border: modelLogo ? "var(--hairline)" : undefined, borderRadius: 999, background: modelLogo ? "var(--bg-elevated)" : "transparent" }}>
    {mark(modelLogo ? harnessName : routeName, harnessLogo)}
    {modelLogo && <>
      <span aria-hidden="true" style={{ width: 12, height: 1, background: "var(--border-strong)", flexShrink: 0 }} />
      {mark(model ?? "CLI default model", modelLogo)}
    </>}
  </span>;
}

function Frame({ title, children, action, variant = "conversation", draft = false }: { draft?: boolean; title: string; children: React.ReactNode; action?: React.ReactNode; variant?: "conversation" | "sidebar" }) {
  const sidebar = variant === "sidebar";
  return (
    <section
      aria-label={draft ? "Proposed Mission" : "Mission"}
      style={{ margin: sidebar ? 0 : "10px 0 6px", border: sidebar ? "var(--hairline-composer)" : "var(--hairline)", borderRadius: sidebar ? "var(--radius-xl)" : "var(--radius-2xl)", background: sidebar ? "var(--composer-glass)" : "var(--bg-elevated)", backdropFilter: sidebar ? "var(--composer-blur)" : undefined, WebkitBackdropFilter: sidebar ? "var(--composer-blur)" : undefined, overflow: "hidden", minWidth: 0 }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: sidebar ? "10px 14px" : "14px 14px 8px", minWidth: 0 }}>
        {sidebar && <MissionWorkflowIcon size={18} />}
        <span style={{ fontSize: sidebar ? 13 : 14, fontWeight: 600, color: "var(--fg-strong)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{title}</span>
        {!sidebar && draft && <span style={{ marginLeft: "auto", flexShrink: 0, fontSize: 12, color: "var(--fg-dim)" }}>Proposed</span>}
        {action}
      </div>
      {children}
    </section>
  );
}

function Line({ children, dim, tone }: { children: React.ReactNode; dim?: boolean; tone?: string }) {
  return <span style={{ fontSize: 12, color: tone ?? (dim ? "var(--fg-dim)" : "var(--fg-subtle)"), fontVariantNumeric: "tabular-nums" }}>{children}</span>;
}
