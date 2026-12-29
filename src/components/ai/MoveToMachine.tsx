// "This Mac ⌄" in a conversation's status row — where a Remote conversation
// shows its machine. Picking a machine moves the conversation there, files and
// history (`remote_machine::agent_move_conversation`): its uncommitted work
// arrives uncommitted, its whole transcript arrives as the machine's own, and
// the next turn continues there with full context. A turn still running moves
// right after it ends. Bring back returns the files and history to this Mac.
import { useEffect, useState, useSyncExternalStore } from "react";
import { MachineIcon, PhoneIcon, ThisMacIcon } from "../../icons";
import { PhoneHandoff } from "./PhoneHandoff";
import { THIS_MAC, bringConversationBack, machineLabel, machinesList, moveConversationToMachine, prepareMachineProject, subscribeMachines, type Machine, type MachineStatus, type ProjectStage, type ReviewedMove } from "../../ipc/machines";
import { errMessage } from "../../errors";
import { machineStatusCheck, machineStatusVersion, refreshMachineStatus, subscribeMachineStatus } from "../../machineStatus";
import { InlineMenu } from "../InlineMenu";
import { pushToast } from "../../toast";
import { machineBlock, machineChoice, machineSource, verifyMachineChoice, type MachineChoice } from "../../machineChoice";
// Its own row styles: before any conversation runs on a machine,
// RemoteRunChanges (the other importer) never loads, and This Mac sat left.
import "./remoteRunControls.css";
import { GAP } from "../../gap";


/** Why `provider` (on `model`) can't continue on the machine right now, or
 *  null — the same rule the Focus picker reads (`remoteRunBlocked`). */
const PHONE = "__phone";

export function moveBlockedReason(status: MachineStatus | null, failed: string | null, provider: string, model?: string | null): string | null {
  if (failed) return failed;
  if (!status) return "Checking the connection…";
  // A missing checkout alone doesn't block: the move puts the project there.
  return machineBlock(status, provider, model, true);
}

/** What a move is doing right now; null when idle. One move runs at a time,
 *  and only the moving conversation's row shows it. */
let moveStage: string | null = null;
const stageListeners = new Set<() => void>();
function setMoveStage(next: string | null) {
  moveStage = next;
  for (const listener of stageListeners) listener();
}
function subscribeMoveStage(listener: () => void): () => void {
  stageListeners.add(listener);
  return () => stageListeners.delete(listener);
}
const currentMoveStage = () => moveStage;

/** The status-row words for each step of putting the project on `label`. */
export function projectStageText(stage: ProjectStage, label: string): string {
  switch (stage) {
    case "folder": return `Setting up ${label}…`;
    case "copy": return "Copying the project…";
    case "checkout": return "Checking out the project…";
  }
}

export function MoveToMachine({
  conversationId,
  workspaceRoot,
  provider,
  model,
  current,
  pending,
  moving,
  connectionError,
  onMove,
  onOpenMachineSettings,
}: {
  conversationId: string;
  workspaceRoot: string;
  provider: string;
  /** The conversation's model: a routed one runs on a key, not the CLI's login. */
  model?: string | null;
  /** The machine this conversation runs on now, or null for this Mac. */
  current: string | null;
  /** Where this conversation goes when its turn ends: a machine id, or
   *  `THIS_MAC` to bring it back. */
  pending: string | null;
  moving: boolean;
  /** Why the machine can't be reached right now, while Klide retries. */
  connectionError?: string | null;
  onMove: (machineId: string | null, choice?: MachineChoice) => void;
  onOpenMachineSettings?: () => void;
}) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [phone, setPhone] = useState(false);
  useSyncExternalStore(subscribeMachineStatus, machineStatusVersion, machineStatusVersion);
  const stage = useSyncExternalStore(subscribeMoveStage, currentMoveStage, currentMoveStage);
  useEffect(() => {
    let live = true;
    const reload = () => { void machinesList().then((list) => { if (live) setMachines(list); }).catch(() => {}); };
    reload();
    const unsubscribe = subscribeMachines(reload);
    return () => { live = false; unsubscribe(); };
  }, []);
  if (machines.length === 0) return null;

  const describe = (m: Machine) => {
    const check = machineStatusCheck(m.id, workspaceRoot);
    // The last probe can refer to an old checkout while the menu refreshes.
    // Only offer the destination whose path and account we can show now.
    const status = check?.state === "done" ? check.status : null;
    const why = moveBlockedReason(status, check?.state === "failed" ? check.error : null, provider, model);
    return { status, why, checking: !check || check.state === "checking" };
  };
  const away = machines.find((m) => m.id === current);
  if (current && away) {
    const returning = pending === THIS_MAC;
    // The phone opens Claude Code conversations only (companion.rs).
    const phoneable = provider === "claude-code" && !returning;
    // The machine's name gives way to the news, in its own place, and comes
    // back with the connection. A move under way speaks for itself.
    const reconnecting = !!connectionError && !moving;
    const display = reconnecting ? "Reconnecting…"
      : moving && returning ? "Bringing back to this Mac…"
      : returning ? "Comes back after this turn"
      : `On ${machineLabel(away)}`;
    return (
      <div className="klide-remote-controls" aria-label="Where it runs">
        <InlineMenu
          key={conversationId}
          label="Where it runs"
          title={reconnecting ? `${machineLabel(away)}: ${connectionError}` : undefined}
          morphDisplay
          width={240}
          menuClassName="klide-where-menu"
          display={display}
          displayClassName={moving ? "ai-working-label" : reconnecting ? "ai-working-label klide-reconnecting-label" : undefined}
          leading={returning && !reconnecting ? <ThisMacIcon size={13} /> : <MachineIcon size={13} />}
          selected={returning ? THIS_MAC : current}
          options={[
            { label: machineLabel(away), value: current, icon: <MachineIcon size={14} /> },
            ...(phoneable ? [{ label: "Continue on phone", value: PHONE, icon: <PhoneIcon size={14} />, caption: "Your Mac can sleep" }] : []),
            { label: "Bring back to this Mac", value: THIS_MAC, icon: <ThisMacIcon size={14} />, caption: "Files and history follow" },
          ]}
          onSelect={(value) => {
            if (moving) return;
            if (value === PHONE) { setPhone(true); return; }
            onMove(value === THIS_MAC ? THIS_MAC : null);
          }}
        />
        <span role="status" className="visual-sr-only">{reconnecting ? `Reconnecting to ${machineLabel(away)}…` : ""}</span>
        {phone && <PhoneHandoff runId={conversationId} machineId={current} machineName={machineLabel(away)} onClose={() => setPhone(false)} />}
      </div>
    );
  }

  const targets = machines.map((machine) => ({ machine, ...describe(machine) }));
  const target = machines.find((m) => m.id === pending);
  // The step belongs to the conversation that is moving, not every panel.
  const display = (moving ? stage : null) ?? (moving && target ? `Moving to ${machineLabel(target)}…`
    : target ? `Moves to ${machineLabel(target)} after this turn`
    : "This Mac");
  return (
    <div className="klide-remote-controls" aria-label="Where it runs">
      <InlineMenu
        label="Where it runs"
        width={332}
        menuClassName="klide-where-menu"
        display={display}
        displayClassName={moving ? "ai-working-label" : undefined}
        leading={target ? <MachineIcon size={13} /> : <ThisMacIcon size={13} />}
        selected={pending ?? THIS_MAC}
        onOpen={() => { for (const m of machines) refreshMachineStatus(m.id, workspaceRoot, { force: true }); }}
        options={[
          { label: "This Mac", value: THIS_MAC, icon: <ThisMacIcon size={14} /> },
          ...targets.map(({ machine: m, status, why, checking }) => {
            const source = status && machineSource(status, provider, model);
            return {
              label: `Move to ${machineLabel(m)}`,
              value: m.id,
              icon: <MachineIcon size={14} />,
              caption: why ?? [status?.checkout, source].filter(Boolean).join(GAP),
              disabled: checking,
              dimmed: why !== null,
            };
          }),
        ]}
        onSelect={(value) => {
          if (moving) return;
          if (value === THIS_MAC || value === undefined) { onMove(null); return; }
          const row = targets.find((item) => item.machine.id === value);
          if (!row) return;
          const { machine: m, status, why } = row;
          if (why) {
            refreshMachineStatus(m.id, workspaceRoot, { force: true });
            pushToast(`${machineLabel(m)}: ${why}`, {
              tone: "warn",
              duration: 8000,
              ...(onOpenMachineSettings ? { action: { label: "Set up machine", run: onOpenMachineSettings } } : {}),
            });
            return;
          }
          if (status) onMove(m.id, machineChoice(status, workspaceRoot, provider, model));
        }}
      />
    </div>
  );
}

/** Bring one conversation back and say how it went. True when it runs on
 *  this Mac again; the caller records that. */
export async function runConversationBringBack(id: string, machineId: string, workspaceRoot: string): Promise<boolean> {
  const label = await machinesList().then((list) => {
    const m = list.find((item) => item.id === machineId);
    return m ? machineLabel(m) : machineId;
  }).catch(() => machineId);
  try {
    const back = await bringConversationBack(id, workspaceRoot);
    if (back.applied) {
      pushToast(`Back from ${label}. Its changes are in this checkout, uncommitted.`, { tone: "success" });
    } else {
      pushToast(`Back from ${label}. Its changes wait on ${back.branch}: ${back.reason ?? "this checkout was left as it is"}.`, { tone: "success", duration: 12000 });
    }
    return true;
  } catch (error) {
    pushToast(`Couldn't bring it back from ${label}: ${errMessage(error)}`, { tone: "error", duration: 10000 });
    return false;
  }
}

/** How a caller with its own surface (the Move card) follows a move: it hears
 *  the history step (it shows the files step itself), and a failure is thrown to it instead of toasted. */
export type MoveWatch = { onStep: (step: "history") => void };

/** Move one conversation and say how it went. True when it now lives on the
 *  machine; the caller records that. With `watch`, the caller says it. */
export async function runConversationMove(id: string, choice: MachineChoice, workspaceRoot: string, reviewed?: ReviewedMove, watch?: MoveWatch): Promise<boolean> {
  const machineId = choice.id;
  const label = await machinesList().then((list) => {
    const m = list.find((item) => item.id === machineId);
    return m ? machineLabel(m) : machineId;
  }).catch(() => machineId);
  try {
    // A machine that only lacks this project gets it first, step by step.
    // Asked fresh: a pick queued behind a turn can be minutes old.
    const fresh = await verifyMachineChoice(choice, true);
    // General seeds its own empty checkout in Rust after validating the exact
    // session. Never send the source directory through project preparation.
    if (fresh.projectOnly && !reviewed?.general) {
      try {
        await prepareMachineProject(machineId, workspaceRoot, (stage) => setMoveStage(projectStageText(stage, label)));
      } finally {
        setMoveStage(null);
      }
      await verifyMachineChoice(choice);
    }
    watch?.onStep("history");
    // Rust waits out a turn that is just settling before it refuses.
    if (reviewed?.general) {
      await moveConversationToMachine(id, machineId, workspaceRoot, {
        ...reviewed, general: { ...reviewed.general, needsCheckout: !!fresh.projectOnly },
      });
    } else if (reviewed) await moveConversationToMachine(id, machineId, workspaceRoot, reviewed);
    else await moveConversationToMachine(id, machineId, workspaceRoot);
    if (!watch) pushToast(`Moved to ${label}. It keeps working when this Mac sleeps.`, { tone: "success" });
    return true;
  } catch (error) {
    if (watch) throw error;
    pushToast(`Couldn't move to ${label}: ${errMessage(error)}`, { tone: "error", duration: 10000 });
    return false;
  }
}
