import { refreshConversationMachines, requestedConversationMachine } from "../conversationMachines";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getSetting, SETTINGS } from "../settingsStore";
import type { LiveWorkerUsage } from "./capacityPlanner";
import type {
  AgentEvent,
  AgentMode,
  CheckpointEntry,
  DiffDecision,
  PermissionDecision,
  ProviderId,
  StartAgentRunInput,
} from "./types";

type StartRunRequest = {
  messageId?: string;
  rewind?: StartAgentRunInput["rewind"];
  retry?: boolean;
  conversationHistory?: StartAgentRunInput["conversationHistory"];
  runId?: string;
  workspaceRoot: string | null;
  mode: AgentMode;
  provider: ProviderId;
  model: string;
  initialText: string;
  attachments: StartAgentRunInput["attachments"];
  context?: StartAgentRunInput["context"];
  systemPrompt?: string;
  skills?: { command: string; name: string; description: string; instructions: string }[];
  disabledTools?: string[];
  numCtx?: number;
  numPredict?: number;
  reflectionLevel?: string;
  maxParallelTools?: number;
  maxTurns?: number;
  commandTimeoutSecs?: number;
  runTimeoutSecs?: number;
  finalizationReserveSecs?: number;
  runCostCapUsd?: number;
  requireDiffReview?: boolean;
  autoApproveCommands?: boolean;
  nativePermissionMode?: string;
  testAfterEditCommand?: string;
  checkEdits?: boolean;
  goal?: { objective: string; maxRounds?: number };
  delegateSession?: string;
  parentId?: string;
  sideQuestionOf?: string;
  missionId?: string;
  missionTaskId?: string;
  preferredModels?: { provider: string; model: string }[];
  eyes?: { provider: string; model: string };
  naming?: { model?: { provider: string; model: string } };
};

type StartRunResponse = {
  runId: string;
};

export type AgentRunSession = {
  /** Available immediately — pass it to stopAgentRun to abort. */
  runId: string;
  /** Settles when the run emits run_result or run_error. */
  done: Promise<void>;
};

/** The backend refused a start because this conversation's Run still holds
 *  its handle (`start_run`'s busy guard). The Rust string is the contract. */
export function isRunBusyError(err: unknown): boolean {
  return String(err).includes("A run is already active for this conversation");
}

export function toStartRunRequest(input: StartAgentRunInput): StartRunRequest {
  return {
    runId: input.runId,
    workspaceRoot: input.workspaceRoot,
    mode: input.mode,
    provider: input.provider,
    model: input.model,
    initialText: input.text,
    messageId: input.messageId,
    rewind: input.rewind?.length ? input.rewind : undefined,
    retry: input.retry,
    conversationHistory: input.conversationHistory,
    attachments: input.attachments,
    context: input.context,
    systemPrompt: input.systemPrompt,
    skills: input.skills,
    disabledTools: input.disabledTools,
    numCtx: input.numCtx,
    numPredict: input.numPredict,
    reflectionLevel: input.reflectionLevel,
    maxParallelTools: input.maxParallelTools,
    maxTurns: input.maxTurns,
    commandTimeoutSecs: input.commandTimeoutSecs,
    runTimeoutSecs: input.runTimeoutSecs,
    finalizationReserveSecs: input.finalizationReserveSecs,
    runCostCapUsd: input.runCostCapUsd,
    requireDiffReview: input.requireDiffReview,
    autoApproveCommands: input.autoApproveCommands,
    nativePermissionMode: input.nativePermissionMode,
    testAfterEditCommand: input.testAfterEditCommand,
    // The same switch as the editor's own errors; Rust checks unless told not to.
    checkEdits: input.checkEdits ?? (getSetting(SETTINGS.codeIntelligence) ? undefined : false),
    goal: input.goal,
    delegateSession: input.delegateSession,
    parentId: input.parentId,
    sideQuestionOf: input.sideQuestionOf,
    missionId: input.missionId,
    missionTaskId: input.missionTaskId,
    preferredModels: input.preferredModels,
    eyes: input.eyes,
    naming: input.naming,
  };
}

export async function startAgentRun(
  input: StartAgentRunInput,
  onEvent: (event: AgentEvent) => void
): Promise<AgentRunSession> {
  const onEventChannel = new Channel<AgentEvent>();
  let settle: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    settle = resolve;
  });
  onEventChannel.onmessage = (event) => {
    onEvent(event);
    if (event.type === "run_result" || event.type === "run_error") settle();
  };
  // The Rust command spawns the run loop and returns the id immediately;
  // progress streams through the channel until run_result / run_error.
  // Rust owns placement: only a first message's requested Machine is sent; a
  // placed conversation runs where Rust's binding says.
  const machineId = requestedConversationMachine(input.runId);
  try {
    const response = await invoke<StartRunResponse>("agent_start_run", {
      machineId,
      request: toStartRunRequest(input),
      onEvent: onEventChannel,
    });
    return { runId: response.runId, done };
  } finally {
    // Placed or not, the cache learns from Rust — even when the reply was lost.
    if (machineId) void refreshConversationMachines();
  }
}

export async function stopAgentRun(runId: string): Promise<void> {
  await invoke("agent_abort_run", { runId });
}

export async function resolvePermission(input: {
  runId: string;
  requestId: string;
  decision: PermissionDecision;
}): Promise<void> {
  await invoke("agent_resolve_permission", { decision: input });
}

/** The command half of the Goal policy, told to a Run that is already working.
 *  The rung is per conversation and this Run is the conversation's, so a flip
 *  reaches it: later commands and web reads follow the new policy, and such a
 *  card it has up right now is answered by full auto. Every other card stays. Resolves to
 *  whether a card was answered; rejects when no such Run is live. */
export async function setRunCommandPolicy(input: {
  runId: string;
  autoApproveCommands: boolean;
}): Promise<boolean> {
  return invoke<boolean>("agent_set_command_policy", input);
}

/** The edit half of the Goal policy, told to a Run that is already working.
 *  Auto-accept and full auto apply a diff card it has up and every later edit;
 *  stepping back down to review makes the next edit wait again. Resolves to
 *  whether a card was answered; rejects when no such Run is live (or its host
 *  predates this control). */
export async function setRunEditPolicy(input: {
  runId: string;
  autoApplyEdits: boolean;
}): Promise<boolean> {
  return invoke<boolean>("agent_set_edit_policy", input);
}

/** Post one macOS notification as Klide — for a Run that needs you while the
 *  window is behind another app. A no-op off macOS. */
export async function notifyMac(input: { title: string; subtitle?: string; body: string }): Promise<void> {
  await invoke("agent_notify_mac", input);
}

export async function resolveDiff(input: {
  runId: string;
  proposalId: string;
  decision: DiffDecision;
}): Promise<void> {
  await invoke("agent_resolve_diff", { decision: input });
}

export async function resolveUserQuestion(input: {
  runId: string;
  requestId: string;
  answer: string;
}): Promise<void> {
  await invoke("agent_resolve_question", { decision: input });
}

/** Live API worker pool occupancy — the one capacity Rust enforces. */
export async function readWorkerCapacity(): Promise<LiveWorkerUsage> {
  return invoke<LiveWorkerUsage>("agent_worker_capacity");
}

export async function readAgentRunEvents(runId: string): Promise<AgentEvent[]> {
  return invoke<AgentEvent[]>("agent_read_run", { runId });
}

/** Wire statuses that mean the run is still going in Rust (worth reattaching). */
const ACTIVE_RUN_STATUSES = new Set([
  "queued",
  "running",
  "waiting_for_permission",
  "waiting_for_diff",
  "paused",
]);

/**
 * Live status of a run, or null if the supervisor isn't tracking it (finished
 * and evicted, or never started this session). Used on panel mount to decide
 * whether to reattach to a still-running harness run.
 */
export type AgentRunState = { status: string | null; fromSeq: number | null };

export async function getAgentRunState(runId: string): Promise<AgentRunState> {
  return invoke<AgentRunState>("agent_run_status", { runId });
}

export async function getAgentRunStatus(runId: string): Promise<string | null> {
  return (await getAgentRunState(runId)).status;
}

export function isActiveRunStatus(status: string | null): boolean {
  return status !== null && ACTIVE_RUN_STATUSES.has(status);
}

export type RunReattachment = {
  /** Stop listening to the run's global event stream. Settles `done` too. */
  detach: () => void;
  /** Settles when this attachment ends — the run emitted run_result /
   *  run_error, or the caller detached. It answers "is this panel still tied to
   *  that run", not "how did the run turn out": a caller waiting on it (the
   *  send queue) must not hang because the panel walked away. */
  done: Promise<void>;
};

/**
 * Reattach to a run that's still going in Rust after the panel remounted (the
 * request-scoped channel from `startAgentRun` died with the old mount). Follows
 * the global `agent-run:{id}` stream the harness broadcasts for every persisted
 * event, dropping any event already covered by the caller's snapshot
 * (`seq < fromSeq`). App-owned runs replay structural events. Background
 * subscription runs also persist their deltas and observed tool activity,
 * so those continue streaming after a desktop restart.
 *
 * Listen is registered before the caller snapshots, and dedup is by absolute
 * `seq`, so no event is lost or double-applied across the snapshot/live seam.
 */
export async function reattachAgentRun(
  runId: string,
  fromSeq: number,
  onEvent: (event: AgentEvent, seq: number) => void
): Promise<RunReattachment> {
  let settle: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const unlisten = await listen<{ seq: number; event: AgentEvent }>(
    `agent-run:${runId}`,
    ({ payload }) => {
      if (payload.seq < fromSeq) return;
      onEvent(payload.event, payload.seq);
      if (payload.event.type === "run_result" || payload.event.type === "run_error") settle();
    }
  );
  // Several owners can reach detach on one teardown (a settle event racing a
  // conversation switch or unmount). Tauri's unlisten is not idempotent: a
  // second call reads its listener map after the entry is gone and rejects
  // ("undefined is not an object (evaluating 'listeners[eventId].handlerId')"),
  // which the last-resort rejection net in main.tsx shows as an error toast.
  let detached = false;
  return {
    detach: () => {
      if (detached) return;
      detached = true;
      try {
        // Typed `() => void`, but it returns the unregister promise.
        void Promise.resolve(unlisten() as unknown).catch(() => {});
      } catch {
        // A listener the page already dropped needs no unregistering.
      }
      settle();
    },
    done,
  };
}

export async function listCheckpoints(runId: string): Promise<CheckpointEntry[]> {
  return invoke<CheckpointEntry[]>("agent_list_checkpoints", { runId });
}

export async function revertCheckpoint(runId: string, toolCallId: string): Promise<void> {
  await invoke("agent_revert_checkpoint", { runId, toolCallId });
}

export async function revertRunCheckpoints(runId: string): Promise<{ reverted: number }> {
  return invoke<{ reverted: number }>("agent_revert_run_checkpoints", { runId });
}

export async function acceptRunCheckpoints(runId: string): Promise<{ accepted: number }> {
  return invoke<{ accepted: number }>("agent_accept_run_checkpoints", { runId });
}

/** Current background workers, including requests raised before this page loaded. */
export async function listWorkerStatuses(): Promise<import("../workerStatus").WorkerStatus[]> {
  return invoke("agent_worker_statuses");
}
