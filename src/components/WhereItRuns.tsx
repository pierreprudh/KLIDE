// "Where it runs" — which Machine a new Focus conversation starts on
// (docs/REMOTE_MACHINES.md, Q6). The menu itself is Focus's own InlineMenu, the
// same dropdown as the agent picker beside it: This Mac, then each Remote
// machine from ~/.klide/machines.json, plus an Add a machine action.
// Background checks update availability. Only the user changes destination.
import { useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { ClockIcon, MachineIcon, NewTaskIcon, ThisMacIcon } from "../icons";
import { machineLabel, machinesList, subscribeMachines, type Machine, type MachineStatus } from "../ipc/machines";
import { restoreStartStageMachine, setStartStageMachine, startStageMachine, subscribeStartStageMachine } from "../conversationMachines";
import { lastKnownStatus, machineStatusCheck, machineStatusVersion, machineUnreachable, refreshMachineStatus, subscribeMachineStatus } from "../machineStatus";
import { pushToast } from "../toast";
import { helperOutdated, updateMachineHelper } from "../machineHelperUpdate";
import { remoteNeed } from "../machineReadiness";
import { choiceChanged, machineBlock, machineChoice, machinePickerCaption, verifyMachineChoice, type MachineChoice } from "../machineChoice";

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
  detail: string | null;
  verify: () => Promise<void>;
  display: string;
  leading: ReactNode;
  options: { label: string; value: string; icon: ReactNode; caption?: string; dimmed?: boolean; resolve?: { title: string; run: () => void; showArrow?: boolean } }[];
  selected: string;
  onOpen: () => void;
  onSelect: (value: string | number | undefined) => void;
};

/** Always available, including the first connection before any machines exist. */
export function useWhereItRuns({
  workspaceRoot,
  provider,
  model,
  onAddMachine,
  onOpenMachineSettings,
  onBrowse,
}: {
  workspaceRoot: string | null;
  provider: string;
  model?: string | null;
  onAddMachine: () => void;
  onOpenMachineSettings: () => void;
  onBrowse?: (machines: Machine[], initial: string) => void;
}): WhereItRunsMenu {
  const machine = useStartStageMachine();
  const [pin, setPin] = useState<MachineChoice | null>(null);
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

  useLayoutEffect(() => {
    restoreStartStageMachine(workspaceRoot);
  }, [workspaceRoot]);

  // Readiness ahead of time, so the menu never waits on SSH.
  useEffect(() => {
    for (const m of machines) refreshMachineStatus(m.id, workspaceRoot);
  }, [machines, workspaceRoot]);

  const chosen = machines.find((m) => m.id === machine);

  const check = machine ? machineStatusCheck(machine, workspaceRoot) : undefined;
  const status = lastKnownStatus(check);
  const retry = machineUnreachable(check);
  const watchedId = chosen?.id;
  useEffect(() => {
    if (!watchedId) return;
    const probe = () => {
      if (!document.hidden) refreshMachineStatus(watchedId, workspaceRoot, { force: true });
    };
    const timer = setInterval(probe, retry ? RETRY_MS : WATCH_MS);
    window.addEventListener("focus", probe);
    document.addEventListener("visibilitychange", probe);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", probe);
      document.removeEventListener("visibilitychange", probe);
    };
  }, [watchedId, workspaceRoot, retry]);

  // A restored choice binds to the first usable answer. Hold that identity
  // through reconnects, including background refreshes while editing.
  // Switching models on the same CLI login cannot authorize an account change.
  const sameLogin = pin?.account && remoteNeed(provider, model).kind === "agentLogin";
  const pinned = pin?.id === machine && pin.root === workspaceRoot && pin.provider === provider &&
    (pin.model === model || sameLogin) ? pin : null;
  useEffect(() => {
    if (!pinned && status && !machineBlock(status, provider, model)) {
      setPin(machineChoice(status, workspaceRoot, provider, model));
    }
  }, [pinned, status, workspaceRoot, provider, model]);

  // A remembered machine whose helper fell behind this app is brought up to
  // date as soon as the stage learns it; a failure waits for a pick to retry.
  const chosenOutdated = !!chosen && helperOutdated(status);
  useEffect(() => {
    if (chosen && chosenOutdated) void updateMachineHelper(chosen, workspaceRoot, { onOpenSettings: onOpenMachineSettings });
  }, [chosen, chosenOutdated, workspaceRoot, onOpenMachineSettings]);

  const choose = (target: Machine, selected: MachineStatus | null) => {
    setStartStageMachine(target.id, workspaceRoot);
    setPin(selected && !machineBlock(selected, provider, model) ? machineChoice(selected, workspaceRoot, provider, model) : null);
  };

  // The caption and click share the same answer, even as the menu refreshes.
  const rows = machines.map((target) => {
    const current = machineStatusCheck(target.id, workspaceRoot);
    const answer = lastKnownStatus(current);
    const detail = answer ? machineBlock(answer, provider, model)
      : current?.state === "failed" ? current.error : "Checking SSH connection…";
    const caption = detail ?? (answer && machinePickerCaption(answer, provider, model));
    return { target, answer, detail, caption, outdated: helperOutdated(answer) };
  });
  const selected = rows.find((row) => row.target.id === machine);
  const removed = loaded && machine && !chosen;
  const changed = pinned && status && !machineBlock(status, provider, model) ? choiceChanged(pinned, status) : null;
  return {
    remote: !!machine,
    setup: status?.setup ?? null,
    detail: removed ? "Machine removed. Choose another destination." : machine ? changed ?? (selected ? selected.detail : "Checking SSH connection…") : null,
    verify: async () => {
      if (!machine || !chosen) throw new Error("Choose an available machine.");
      // First usable answer must be visible before the user can approve it.
      if (!pinned) {
        refreshMachineStatus(machine, workspaceRoot, { force: true });
        throw new Error(selected?.caption ?? "Check the selected machine.");
      }
      await verifyMachineChoice({ ...pinned, model });
      if (startStageMachine() !== machine) throw new Error("Destination changed.");
    },
    display: chosen ? machineLabel(chosen) : machine ?? "This Mac",
    leading: machine ? <MachineIcon size={13} /> : <ThisMacIcon size={13} />,
    options: [
      { label: "This Mac", value: THIS_MAC, icon: <ThisMacIcon size={14} /> },
      ...rows.map(({ target, answer, caption, outdated }) => ({
        label: machineLabel(target),
        value: target.id,
        caption: caption ?? undefined,
        icon: <MachineIcon size={14} />,
        // A reachable machine may support a different agent in the same composer.
        dimmed: !answer?.ready && !outdated,
      })),
      ...(onBrowse && workspaceRoot && machines.length ? [{
        label: "Open remote conversation…", value: "action:conversations", icon: <ClockIcon size={14} />,
        resolve: { title: "Browse this project on a connected machine", run: () => onBrowse(machines, chosen?.id ?? machines[0].id), showArrow: false },
      }] : []),
      { label: "Add a machine", value: "action:add-machine", icon: <NewTaskIcon size={14} />, resolve: { title: "Add an SSH machine", run: onAddMachine, showArrow: false } },
    ],
    selected: machine ?? THIS_MAC,
    onOpen: () => { for (const m of machines) refreshMachineStatus(m.id, workspaceRoot, { force: true }); },
    onSelect: (value) => {
      if (value === THIS_MAC || value === undefined) {
        setPin(null);
        setStartStageMachine(null, workspaceRoot);
        return;
      }
      const row = rows.find((item) => item.target.id === value);
      if (!row) return;
      const { target, answer, caption, outdated } = row;
      if (outdated) {
        // The helper is behind: update it and go there, unless the stage
        // moved on while it installed. One that still runs is used as it is
        // if the update fails.
        const before = startStageMachine();
        void updateMachineHelper(target, workspaceRoot, { retry: true, onOpenSettings: onOpenMachineSettings }).then((status) => {
          if (startStageMachine() !== before) return;
          if (!status) { if (answer?.ready) choose(target, answer); return; }
          if (status.ready) choose(target, status);
          else pushToast(`${machineLabel(target)}: ${status.caption}`, { tone: "warn", duration: 8000, action: { label: "Set up machine", run: onOpenMachineSettings } });
        });
        return;
      }
      if (!answer?.ready) {
        // Ask again so the next pick sees a fresh answer once it's fixed.
        refreshMachineStatus(target.id, workspaceRoot, { force: true });
        pushToast(`${machineLabel(target)}: ${caption}`, {
          tone: "warn",
          duration: 8000,
          action: { label: "Set up machine", run: onOpenMachineSettings },
        });
        return;
      }
      choose(target, answer);
    },
  };
}
