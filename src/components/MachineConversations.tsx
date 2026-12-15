import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CloseIcon, MachineIcon, SearchIcon } from "../icons";
import { updateMachineHelper } from "../machineHelperUpdate";
import { errMessage } from "../errors";
import { isRemoteProvider, machineLabel, type Machine } from "../ipc/machines";
import { machineConversations, openMachineConversation, type MachineConversation } from "../ipc/placement";
import { conversationMachine, conversationMachineIsNative, refreshConversationMachines } from "../conversationMachines";
import { eventsToConversation } from "./ai/replayConversation";
import { loadConversations, persistConversation } from "./ai/storedConversations";
import { relativeTime } from "./ai/utils";
import type { Conversation } from "./ai/types";
import "./machineConversations.css";

export default function MachineConversations({ machines, initial, root, onClose, onOpenSettings, onOpen }: {
  machines: Machine[];
  initial: string;
  root: string;
  onClose: () => void;
  onOpenSettings: () => void;
  onOpen: (conversation: Conversation) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [machine, setMachine] = useState(initial);
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<MachineConversation[] | null>();
  const [installed, setInstalled] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [opening, setOpening] = useState<string | null>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.querySelector("input")?.focus();
    return () => element.close();
  }, []);
  useEffect(() => {
    let current = true;
    machineConversations(machine, root).then((list) => {
      if (current) setRows(list);
    }).catch((e) => { if (current) setError(errMessage(e)); });
    return () => { current = false; };
  }, [machine, root, refresh]);

  function reload(id: string, afterInstall = false) {
    setInstalled(afterInstall);
    setRows(undefined);
    setError("");
    setMachine(id);
    setRefresh((n) => n + 1);
  }

  async function update() {
    const target = machines.find((m) => m.id === machine);
    if (!target || updating) return;
    setUpdating(true);
    setError("");
    const status = await updateMachineHelper(target, root, { retry: true });
    if (!dialog.current?.open) return;
    setUpdating(false);
    if (status) reload(machine, true);
    else setError("Couldn’t confirm the update. Check the Run host in Settings → Machines.");
  }

  async function open(row: MachineConversation) {
    if (opening) return;
    setOpening(row.id);
    setError("");
    try {
      await refreshConversationMachines();
      const previous = loadConversations<Conversation>().find((c) => c.id === row.id);
      if ((previous || conversationMachine(row.id)) &&
          (!conversationMachineIsNative(row.id) || conversationMachine(row.id) !== machine)) {
        throw new Error("Another conversation already uses this ID on this computer.");
      }
      if (!dialog.current?.open) return;
      const events = await openMachineConversation(machine, root, row.id);
      await refreshConversationMachines();
      if (!dialog.current?.open) return;
      if (!conversationMachineIsNative(row.id) || conversationMachine(row.id) !== machine) {
        throw new Error("Couldn’t confirm the remote connection. Try again.");
      }
      const turn = events.slice().reverse().find((event) => event.type === "run_started");
      if (!turn || turn.type !== "run_started" || !isRemoteProvider(turn.provider)) {
        throw new Error("This conversation needs a different agent version.");
      }
      // The remote worktree and native CLI resume ID stay on the host. The
      // local workspace is for routing the rail and the existing Focus panel.
      const snapshot = eventsToConversation(events, row.id, row.title);
      const conversation = { ...snapshot, provider: turn.provider, model: turn.model, cwd: root };
      const saved = persistConversation(conversation).find((c) => c.id === row.id);
      if (!saved) throw new Error("Couldn’t save the conversation in this computer’s history.");
      onClose();
      onOpen(saved);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setOpening(null);
    }
  }

  const matches = rows?.filter((row) => row.title.toLowerCase().includes(query.trim().toLowerCase()));
  return createPortal(
    <dialog ref={dialog} className="klide-add-machine-dialog klide-machine-history" aria-labelledby="machine-history-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <header>
        <h2 id="machine-history-title">Open remote conversation</h2>
        <button type="button" className="klide-add-machine-close" aria-label="Close" onClick={onClose}><CloseIcon size={18} /></button>
      </header>
      <div className="klide-machine-history-bar">
        <MachineIcon size={15} />
        <select aria-label="Machine" value={machine} disabled={!!opening || updating} onChange={(e) => { setQuery(""); reload(e.target.value); }}>
          {machines.map((m) => <option key={m.id} value={m.id}>{machineLabel(m)}</option>)}
        </select>
        <SearchIcon size={14} />
        <input aria-label="Search conversations" placeholder="Search this project" value={query} onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && matches?.length === 1) {
              e.preventDefault();
              e.stopPropagation();
              void open(matches[0]);
            }
          }} />
        <button type="button" disabled={!!opening || updating} onClick={() => reload(machine)}>{error ? "Retry" : "Refresh"}</button>
      </div>
      <div className="klide-machine-history-list">
        {error && <p role="alert">{error}</p>}
        {rows === null && (
          <>
            {installed && <p role="alert">This Run host still can’t list conversations. Choose a newer helper in machine settings.</p>}
            {!installed && !error && <p role="status">{updating ? "Updating the Run host…" : "Update the Run host on this machine to open its conversations."}</p>}
            {!installed && <button type="button" disabled={updating} onClick={() => void update()}>Update and retry</button>}
            {(error || installed) && <button type="button" onClick={() => { onClose(); onOpenSettings(); }}>Open machine settings</button>}
          </>
        )}
        {!error && rows === undefined && <p role="status">Looking for conversations…</p>}
        {!error && matches?.length === 0 && <p role="status">{rows?.length ? "No matching conversations." : "No conversations for this project on this machine."}</p>}
        {matches?.map((row) => (
          <button type="button" key={row.id} disabled={!!opening || updating} onClick={() => void open(row)}>
            <span>{row.title}</span>
            <small>{opening === row.id ? "Opening…" : row.active ? "Live" : relativeTime(row.updatedAt)}</small>
          </button>
        ))}
      </div>
    </dialog>, document.body,
  );
}
