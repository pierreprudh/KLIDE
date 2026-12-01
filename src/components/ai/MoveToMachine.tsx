// "This Mac ⌄" in a conversation's status row — where a Remote conversation
// shows its machine. Picking a machine moves the conversation there, files and
// history (`remote_machine::agent_move_conversation`): its uncommitted work
// arrives uncommitted, its whole transcript arrives as the machine's own, and
// the next turn continues there with full context. A turn still running moves
// right after it ends. The move is one way for now; this Mac keeps its files
// as they were.
import { useEffect, useState, useSyncExternalStore } from "react";
import { MachineIcon, ThisMacIcon } from "../../icons";
import { machineLabel, machinesList, moveConversationToMachine, subscribeMachines, type Machine, type MachineStatus } from "../../ipc/machines";
import { errMessage } from "../../errors";
import { lastKnownStatus, machineStatusCheck, machineStatusVersion, refreshMachineStatus, subscribeMachineStatus } from "../../machineStatus";
import { InlineMenu } from "../InlineMenu";
import { pushToast } from "../../toast";
import { providerLabel } from "../../agent/providerCatalog";
import { isDelegateId } from "../../delegates";

const HERE = "__this-mac__";

/** Why `provider` can't continue on the machine right now, or null. */
export function moveBlockedReason(status: MachineStatus | null, failed: string | null, provider: string): string | null {
  if (failed) return failed;
  if (!status) return "Checking the connection…";
  if (!status.ready) return status.caption;
  const label = providerLabel(provider) ?? provider;
  if (isDelegateId(provider)) {
    const agent = status.setup.agents?.find((a) => a.id === provider);
    if (agent && !agent.version) return `${label} isn't installed there`;
    if (agent && !agent.signedIn) return `${label} isn't signed in there`;
  } else if (status.setup.apiKeys && !status.setup.apiKeys.includes(provider)) {
    return `Authorize a ${label} key for this machine`;
  }
  return null;
}

export function MoveToMachine({
  workspaceRoot,
  provider,
  pending,
  moving,
  onMove,
  onOpenMachineSettings,
}: {
  workspaceRoot: string;
  provider: string;
  /** The machine this conversation moves to when its turn ends. */
  pending: string | null;
  moving: boolean;
  onMove: (machineId: string | null) => void;
  onOpenMachineSettings?: () => void;
}) {
  const [machines, setMachines] = useState<Machine[]>([]);
  useSyncExternalStore(subscribeMachineStatus, machineStatusVersion, machineStatusVersion);
  useEffect(() => {
    let live = true;
    const reload = () => { void machinesList().then((list) => { if (live) setMachines(list); }).catch(() => {}); };
    reload();
    const unsubscribe = subscribeMachines(reload);
    return () => { live = false; unsubscribe(); };
  }, []);
  if (machines.length === 0) return null;

  const reason = (m: Machine) => {
    const check = machineStatusCheck(m.id, workspaceRoot);
    return moveBlockedReason(lastKnownStatus(check), check?.state === "failed" ? check.error : null, provider);
  };
  const target = machines.find((m) => m.id === pending);
  const display = moving && target ? `Moving to ${machineLabel(target)}…`
    : target ? `Moves to ${machineLabel(target)} after this turn`
    : "This Mac";
  return (
    <div className="klide-remote-controls" aria-label="Where it runs">
      <InlineMenu
        label="Where it runs"
        width={240}
        menuClassName="klide-where-menu"
        display={display}
        leading={target ? <MachineIcon size={13} /> : <ThisMacIcon size={13} />}
        selected={pending ?? HERE}
        onOpen={() => { for (const m of machines) refreshMachineStatus(m.id, workspaceRoot, { force: true }); }}
        options={[
          { label: "This Mac", value: HERE, icon: <ThisMacIcon size={14} /> },
          ...machines.map((m) => ({
            label: `Move to ${machineLabel(m)}`,
            value: m.id,
            icon: <MachineIcon size={14} />,
            caption: "Files and history follow",
            dimmed: reason(m) !== null,
          })),
        ]}
        onSelect={(value) => {
          if (moving) return;
          if (value === HERE || value === undefined) { onMove(null); return; }
          const m = machines.find((item) => item.id === value);
          if (!m) return;
          const why = reason(m);
          if (why) {
            refreshMachineStatus(m.id, workspaceRoot, { force: true });
            pushToast(`${machineLabel(m)}: ${why}`, {
              tone: "warn",
              duration: 8000,
              ...(onOpenMachineSettings ? { action: { label: "Set up machine", run: onOpenMachineSettings } } : {}),
            });
            return;
          }
          onMove(m.id);
        }}
      />
    </div>
  );
}

/** Move one conversation and say how it went. True when it now lives on the
 *  machine; the caller records that. */
export async function runConversationMove(id: string, machineId: string, workspaceRoot: string): Promise<boolean> {
  const label = await machinesList().then((list) => {
    const m = list.find((item) => item.id === machineId);
    return m ? machineLabel(m) : machineId;
  }).catch(() => machineId);
  try {
    try {
      await moveConversationToMachine(id, machineId, workspaceRoot);
    } catch (error) {
      // The Run reports itself settled a moment before Rust releases it.
      if (!errMessage(error).startsWith("Wait for this turn")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await moveConversationToMachine(id, machineId, workspaceRoot);
    }
    pushToast(`Moved to ${label}. It keeps working when this Mac sleeps.`, { tone: "success" });
    return true;
  } catch (error) {
    pushToast(`Couldn't move to ${label}: ${errMessage(error)}`, { tone: "error", duration: 10000 });
    return false;
  }
}
