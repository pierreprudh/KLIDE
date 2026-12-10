// "Where it runs" — which Machine a new Focus conversation starts on
// (docs/REMOTE_MACHINES.md, Q6). The menu itself is Focus's own InlineMenu, the
// same dropdown as the agent picker beside it: This Mac, then each Remote
// machine from ~/.klide/machines.json, plus an Add a machine action.
// This module is the logic behind that menu.
//
// It behaves like the environment switch in the Claude and Codex apps: each
// project remembers where it last started, readiness is checked in the
// background when the start stage appears (`machineStatus.ts`), and nothing
// waits on a check. A machine whose last check failed stays in the menu; picking
// it raises a notification with the reason and a setup action instead of
// choosing it. A remembered machine that turns out to be unreachable falls back
// to This Mac on the stage — visibly, with a way to wait for the machine instead
// — and switches back once it answers again (`startStageFallback.ts`). Only a
// new conversation falls back; one that started on a machine stays there.
// Picking a Remote machine puts the conversation on Claude Code — the one CLI
// the first slice runs there.
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { MachineIcon, NewTaskIcon, ThisMacIcon } from "../icons";
import { isRemoteProvider, machineLabel, machinesList, subscribeMachines, REMOTE_PROVIDER, type Machine, type MachineStatus } from "../ipc/machines";
import { restoreStartStageMachine, setStartStageMachine, startStageMachine, subscribeStartStageMachine } from "../conversationMachines";
import { lastKnownStatus, machineStatusCheck, machineStatusVersion, machineUnreachable, refreshMachineStatus, subscribeMachineStatus } from "../machineStatus";
import { pushToast } from "../toast";
import { helperOutdated, updateMachineHelper } from "../machineHelperUpdate";
import { createStageFallback } from "../startStageFallback";

/** The menu value for this Mac (a Remote machine's value is its id). */
export const THIS_MAC = "__this-mac__";

/** How often an unreachable machine is asked again while the stage waits on it. */
const RETRY_MS = 10_000;
/** How often a reachable chosen machine is asked again while the stage shows it. */
const WATCH_MS = 30_000;

export function useStartStageMachine(): string | null {
  return useSyncExternalStore(subscribeStartStageMachine, startStageMachine, startStageMachine);
}

export type WhereItRunsMenu = {
  /** A Remote machine is chosen: the agent menu offers only what runs there. */
  remote: boolean;
  /** The chosen machine's last checked setup (agents, keys); null when unknown
   *  yet. The agent menu reads it through `remoteRunBlocked`. */
  setup: MachineStatus["setup"] | null;
  display: string;
  leading: ReactNode;
  options: { label: string; value: string; icon: ReactNode; dimmed?: boolean; resolve?: { title: string; run: () => void; showArrow?: boolean } }[];
  selected: string;
  onOpen: () => void;
  onSelect: (value: string | number | undefined) => void;
};

/** Always available, including the first connection before any machines exist. */
export function useWhereItRuns({
  workspaceRoot,
  provider,
  onProviderChange,
  onAddMachine,
  onOpenMachineSettings,
}: {
  workspaceRoot: string | null;
  provider: string;
  onProviderChange: (provider: string) => void;
  onAddMachine: () => void;
  onOpenMachineSettings: () => void;
}): WhereItRunsMenu {
  const machine = useStartStageMachine();
  // The machine the stage fell back from while it can't be reached; null when
  // the stage shows what the person chose.
  const [fallback] = useState(createStageFallback);
  useSyncExternalStore(fallback.subscribe, fallback.version, fallback.version);
  const fallbackFrom = fallback.from();
  const [machines, setMachines] = useState<Machine[]>([]);
  const [loaded, setLoaded] = useState(false);
  useSyncExternalStore(subscribeMachineStatus, machineStatusVersion, machineStatusVersion);

  useEffect(() => {
    let live = true;
    const reload = () => { void machinesList().then((list) => { if (live) { setMachines(list); setLoaded(true); } }).catch(() => {}); };
    reload();
    const unsubscribe = subscribeMachines(reload);
    return () => { live = false; unsubscribe(); };
  }, []);

  // Each project opens on the Machine it last started on. An agent that can't
  // run there (a local server, another CLI) becomes Claude Code.
  const providerRef = useRef(provider);
  providerRef.current = provider;
  const onProviderChangeRef = useRef(onProviderChange);
  onProviderChangeRef.current = onProviderChange;
  useEffect(() => {
    fallback.reset();
    restoreStartStageMachine(workspaceRoot);
    if (startStageMachine() && !isRemoteProvider(providerRef.current)) onProviderChangeRef.current(REMOTE_PROVIDER);
  }, [fallback, workspaceRoot]);

  // Choosing an agent the machine can't run is choosing this Mac — only a
  // *change* away from a runnable one counts, not a mismatch mid-restore.
  const prevProvider = useRef(provider);
  useEffect(() => {
    const was = prevProvider.current;
    prevProvider.current = provider;
    if (isRemoteProvider(was) && !isRemoteProvider(provider) && startStageMachine()) {
      setStartStageMachine(null, workspaceRoot);
    }
  }, [provider, workspaceRoot]);

  // A machine that left the store is no longer a choice.
  useEffect(() => {
    if (loaded && machine && !machines.some((m) => m.id === machine)) setStartStageMachine(null, workspaceRoot);
  }, [loaded, machine, machines, workspaceRoot]);

  // Readiness ahead of time, so the menu never waits on SSH.
  useEffect(() => {
    for (const m of machines) refreshMachineStatus(m.id, workspaceRoot);
  }, [machines, workspaceRoot]);

  const chosen = machines.find((m) => m.id === machine);

  // A chosen machine that can't be reached falls back to this Mac for now —
  // once, with a notification and a way to wait for the machine instead — and
  // the stage keeps asking it: a slow answer or a short disconnection switches
  // back by itself as soon as the machine is ready again. The project still
  // remembers the machine throughout.
  const chosenUnreachable = !!chosen && machineUnreachable(machineStatusCheck(chosen.id, workspaceRoot));
  useEffect(() => {
    if (chosen && chosenUnreachable) fallback.unreachable({ id: chosen.id, label: machineLabel(chosen) });
  }, [fallback, chosen, chosenUnreachable]);

  useEffect(() => {
    if (!fallbackFrom) return;
    // No forced SSH probe while the tab is hidden — nobody is watching. macOS
    // WebKit can call a visible window hidden (main.tsx), and a machine that
    // came back while we skipped should switch back before the next send, so
    // showing or focusing the window probes at once.
    const probe = () => refreshMachineStatus(fallbackFrom, workspaceRoot, { force: true });
    const timer = setInterval(() => {
      if (!document.hidden) probe();
    }, RETRY_MS);
    const onVisibility = () => { if (!document.hidden) probe(); };
    window.addEventListener("focus", probe);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", probe);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [fallbackFrom, workspaceRoot]);

  // The chosen machine keeps being asked while the stage shows it, so one that
  // drops after the pick falls back before the next send instead of failing
  // it. Same visibility rule as the retry above; an unforced refresh reuses a
  // check younger than FRESH_MS.
  const watchedId = !fallbackFrom ? chosen?.id : undefined;
  useEffect(() => {
    if (!watchedId) return;
    const probe = () => { if (!document.hidden) refreshMachineStatus(watchedId, workspaceRoot); };
    const timer = setInterval(probe, WATCH_MS);
    window.addEventListener("focus", probe);
    document.addEventListener("visibilitychange", probe);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", probe);
      document.removeEventListener("visibilitychange", probe);
    };
  }, [watchedId, workspaceRoot]);

  // Leaving a Remote agent ends the fallback and any wait; the stage moving
  // some other way only stops asking the machine it left.
  // Reads the store, not this render's `machine`: the fallback effect above may
  // have just cleared it in the same commit, and the stale id would undo it.
  useEffect(() => {
    if (!isRemoteProvider(provider)) fallback.reset();
    else if (startStageMachine()) fallback.stopAsking();
  }, [fallback, provider, machine]);

  // A machine removed while the stage waits for it is no longer worth asking.
  useEffect(() => {
    if (loaded && fallbackFrom && !machines.some((m) => m.id === fallbackFrom)) fallback.reset();
  }, [fallback, loaded, fallbackFrom, machines]);

  // A machine that answers ready: the one the stage fell back from comes back,
  // and a wait for it ends. Only a finished check counts — "checking" is not
  // an answer.
  const answeredTarget = machines.find((m) => m.id === (fallbackFrom ?? machine));
  const answeredCheck = answeredTarget ? machineStatusCheck(answeredTarget.id, workspaceRoot) : undefined;
  const answeredReady = answeredCheck?.state === "done" && answeredCheck.status.ready;
  useEffect(() => {
    if (answeredTarget && answeredReady) fallback.answered({ id: answeredTarget.id, label: machineLabel(answeredTarget) });
  }, [fallback, answeredTarget, answeredReady]);
  // A remembered machine whose helper fell behind this app is brought up to
  // date as soon as the stage learns it; a failure waits for a pick to retry.
  const chosenOutdated = !!chosen && helperOutdated(lastKnownStatus(machineStatusCheck(chosen.id, workspaceRoot)));
  useEffect(() => {
    if (chosen && chosenOutdated) void updateMachineHelper(chosen, workspaceRoot, { onOpenSettings: onOpenMachineSettings });
  }, [chosen, chosenOutdated, workspaceRoot, onOpenMachineSettings]);

  const choose = (target: Machine) => {
    setStartStageMachine(target.id, workspaceRoot);
    if (!isRemoteProvider(provider)) onProviderChange(REMOTE_PROVIDER);
  };

  const blockedReason = (m: Machine): { why: string } | null => {
    const check = machineStatusCheck(m.id, workspaceRoot);
    if (check?.state === "failed") return { why: check.error };
    const status = lastKnownStatus(check);
    if (!status) return { why: "Checking SSH connection…" };
    if (status.ready) return null;
    return { why: status.caption };
  };

  return {
    remote: !!chosen,
    setup: chosen ? lastKnownStatus(machineStatusCheck(chosen.id, workspaceRoot))?.setup ?? null : null,
    display: chosen ? machineLabel(chosen) : "This Mac",
    leading: chosen ? <MachineIcon size={13} /> : <ThisMacIcon size={13} />,
    options: [
      { label: "This Mac", value: THIS_MAC, icon: <ThisMacIcon size={14} /> },
      // A machine that can't be picked is only dimmed; the why comes as a toast.
      ...machines.map((m) => ({
        label: machineLabel(m),
        value: m.id,
        icon: <MachineIcon size={14} />,
        // Only a helper behind this app is no reason to dim: a pick updates it.
        dimmed: blockedReason(m) !== null && !helperOutdated(lastKnownStatus(machineStatusCheck(m.id, workspaceRoot))),
      })),
      { label: "Add a machine", value: "action:add-machine", icon: <NewTaskIcon size={14} />, resolve: { title: "Add an SSH machine", run: onAddMachine, showArrow: false } },
    ],
    selected: chosen ? chosen.id : THIS_MAC,
    onOpen: () => { for (const m of machines) refreshMachineStatus(m.id, workspaceRoot, { force: true }); },
    onSelect: (value) => {
      fallback.reset();
      if (value === THIS_MAC || value === undefined) {
        setStartStageMachine(null, workspaceRoot);
        return;
      }
      const target = machines.find((m) => m.id === value);
      if (!target) return;
      const blocked = blockedReason(target);
      if (helperOutdated(lastKnownStatus(machineStatusCheck(target.id, workspaceRoot)))) {
        // The helper is behind: update it and go there, unless the stage
        // moved on while it installed. One that still runs is used as it is
        // if the update fails.
        const before = startStageMachine();
        const usable = !blocked;
        void updateMachineHelper(target, workspaceRoot, { retry: true, onOpenSettings: onOpenMachineSettings }).then((status) => {
          if (startStageMachine() !== before) return;
          if (!status) { if (usable) choose(target); return; }
          if (status.ready) choose(target);
          else pushToast(`${machineLabel(target)}: ${status.caption}`, { tone: "warn", duration: 8000, action: { label: "Set up machine", run: onOpenMachineSettings } });
        });
        return;
      }
      if (blocked) {
        // Ask again so the next pick sees a fresh answer once it's fixed.
        refreshMachineStatus(target.id, workspaceRoot, { force: true });
        pushToast(`${machineLabel(target)}: ${blocked.why}`, {
          tone: "warn",
          duration: 8000,
          action: { label: "Set up machine", run: onOpenMachineSettings },
        });
        return;
      }
      choose(target);
    },
  };
}
