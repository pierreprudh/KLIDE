// What the start stage does when the machine it would start on isn't answering.
//
// Only a NEW conversation — nothing sent yet — falls back. It falls back to
// This Mac in the open: the stage's "where it runs" shows This Mac, and one
// notification says why, with a way to wait for the machine instead. Waiting
// keeps the machine chosen, so the first message goes there and fails loudly
// rather than running here. The project keeps remembering the machine
// throughout, and the stage switches back once it answers.
//
// A conversation that already started on a machine never passes through here:
// its machine is fixed at the first message (`conversationMachines.ts`, and the
// Rust `remote-runs` binding every later turn is routed by), so an unreachable
// machine leaves that conversation where it is.
import { setStartStageMachine, startStageMachine } from "./conversationMachines";
import { pushToast } from "./toast";

type Target = { id: string; label: string };

export type StageFallback = {
  /** The machine the stage fell back from, asked again until it answers. */
  from(): string | null;
  /** The chosen machine can't be reached. Falls back once, and says so once. */
  unreachable(machine: Target): void;
  /** A machine answered. Puts the stage back if it fell back from that one,
   *  and ends a wait for it, so a later outage is announced again. */
  answered(machine: Target): void;
  /** The stage moved some other way: stop asking the machine we left. */
  stopAsking(): void;
  /** A pick, a project switch or leaving a Remote agent: forget it all. */
  reset(): void;
  subscribe(listener: () => void): () => void;
  version(): number;
};

export function createStageFallback(): StageFallback {
  let from: string | null = null;
  // The person chose to wait for this machine rather than run here.
  let waitingFor: string | null = null;
  let version = 0;
  const listeners = new Set<() => void>();
  const changed = () => {
    version += 1;
    for (const listener of listeners) listener();
  };
  const setFrom = (next: string | null) => {
    if (from === next) return;
    from = next;
    changed();
  };

  return {
    from: () => from,
    unreachable(machine) {
      // A probe that fails again, or a stage already moved, is not a new fallback.
      if (waitingFor === machine.id || from === machine.id || startStageMachine() !== machine.id) return;
      // Memory only: the project still remembers the machine.
      setStartStageMachine(null);
      setFrom(machine.id);
      pushToast(`${machine.label} isn't answering — this conversation will run on This Mac`, {
        tone: "warn",
        duration: 8000,
        action: {
          label: `Wait for ${machine.label}`,
          run: () => {
            // Stale once the person picked something else or switched project.
            if (from !== machine.id || startStageMachine() !== null) return;
            waitingFor = machine.id;
            setFrom(null);
            setStartStageMachine(machine.id);
          },
        },
      });
    },
    answered(machine) {
      if (waitingFor === machine.id) waitingFor = null;
      if (from !== machine.id) return;
      setFrom(null);
      if (startStageMachine() !== null) return;
      setStartStageMachine(machine.id);
      pushToast(`${machine.label} is back`, { duration: 4000 });
    },
    stopAsking: () => setFrom(null),
    reset() {
      waitingFor = null;
      setFrom(null);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    version: () => version,
  };
}
