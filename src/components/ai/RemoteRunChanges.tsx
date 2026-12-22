import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { errMessage } from "../../errors";
import { machineRunChanges, machinesList, subscribeMachines, type Machine, type RemoteChanges } from "../../ipc/machines";
import { ChevronIcon, CloseIcon, MachineIcon, ReplayIcon } from "../../icons";
import { Z } from "../../zLayers";
import { usePresence } from "../../hooks/usePresence";
import { DiffView, DiffStat } from "../diffView";
import { parseRemotePatch } from "./remoteChanges";
import "./remoteRunControls.css";

/** The connection note: the Working row's sweep through the text while Klide
 * retries, easing in and out so the row's other controls slide, not jump. */
function Reconnecting({ error }: { error?: string | null }) {
  const { mounted, leaving } = usePresence(!!error, 260);
  if (!mounted) return null;
  return <span role="status" className="klide-remote-reconnecting" data-leaving={leaving || undefined} title={error || undefined}><span className="ai-working-label">Reconnecting…</span></span>;
}

/** `showMachine={false}` when the status row already names the machine — the
 * move menu reads "On klide-vps ⌄" — so it is not said twice. The
 * reconnecting note still shows: it is news, not the name. */
export function RemoteRunChanges({ runId, machineId, connectionError, showMachine = true }: { runId?: string; machineId: string; connectionError?: string | null; showMachine?: boolean }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [machine, setMachine] = useState<Machine | null>(null);
  const [changes, setChanges] = useState<RemoteChanges | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [position, setPosition] = useState({ left: 16, bottom: 50, width: 640 });
  // Where the trigger sits inside the panel — the panel grows out of it.
  const [origin, setOrigin] = useState({ left: 0, right: 0, height: 28 });
  const presence = usePresence(open, 240);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const request = useRef(0);
  const panelId = useId();
  useEffect(() => {
    let live = true;
    let revision = 0;
    const reload = () => {
      const current = ++revision;
      void machinesList().then((list) => { if (live && current === revision) setMachine(list.find((item) => item.id === machineId) ?? null); }).catch(() => {});
    };
    reload();
    const unsubscribe = subscribeMachines(reload);
    return () => { live = false; unsubscribe(); ++request.current; };
  }, [machineId]);
  useEffect(() => {
    if (!open) return;
    const close = () => { setOpen(false); trigger.current?.focus(); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); close(); } };
    const outside = (event: PointerEvent) => { if (!panel.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setOpen(false); };
    panel.current?.focus();
    document.addEventListener("keydown", key);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", close);
    return () => { document.removeEventListener("keydown", key); document.removeEventListener("pointerdown", outside); window.removeEventListener("resize", close); };
  }, [open]);
  async function refresh() {
    if (!runId) return;
    const current = ++request.current;
    setLoading(true); setError(null);
    try { const result = await machineRunChanges(runId); if (current === request.current) setChanges(result); }
    catch (reason) { if (current === request.current) setError(errMessage(reason)); }
    finally { if (current === request.current) setLoading(false); }
  }
  const label = machine?.label?.trim() || machine?.sshHost || "Remote machine";
  const patch = useMemo(() => parseRemotePatch(changes?.diff ?? ""), [changes]);
  const totals = useMemo(() => [...patch.counts.values()].reduce((sum, f) => ({ additions: sum.additions + f.additions, deletions: sum.deletions + f.deletions }), { additions: 0, deletions: 0 }), [patch]);
  return <div className="klide-remote-controls klide-remote-task" aria-label="Remote task">
    {showMachine ? <span className="klide-remote-controls-machine" title={connectionError || (machine?.sshHost ? `Runs on ${machine.sshHost}. Keeps going when this Mac sleeps.` : "Runs on a remote machine.")}>
      <MachineIcon size={13} /><span>{label}</span>
      <Reconnecting error={connectionError} />
    </span> : <Reconnecting error={connectionError} />}
    {runId && <button ref={trigger} type="button" className="klide-remote-changes-trigger" aria-expanded={open} aria-controls={open ? panelId : undefined} aria-haspopup="dialog" onClick={() => {
      if (open) { setOpen(false); return; }
      const rect = trigger.current!.getBoundingClientRect();
      const width = Math.min(640, window.innerWidth - 32);
      const left = Math.max(16, Math.min(rect.right - width, window.innerWidth - width - 16));
      setPosition({ width, left, bottom: window.innerHeight - rect.top + 8 });
      setOrigin({ left: Math.max(0, rect.left - left), right: Math.max(0, left + width - rect.right), height: rect.height });
      setOpen(true); void refresh();
    }}>View changes<ChevronIcon size={11} open={open} /></button>}
    {presence.mounted && createPortal(<div ref={panel} id={panelId} role="dialog" aria-label="Remote changes" tabIndex={-1} className="klide-remote-changes-panel" data-leaving={presence.leaving || undefined} style={{ ...position, zIndex: Z.popover, ["--from-l" as string]: `${origin.left}px`, ["--from-r" as string]: `${origin.right}px`, ["--from-h" as string]: `${origin.height}px`, ["--from-y" as string]: `${origin.height + 8}px` }}>
      <header><div><strong>Changes</strong><span>{label}</span>{patch.counts.size > 0 && <span className="klide-remote-changes-count">{patch.counts.size} file{patch.counts.size === 1 ? "" : "s"}</span>}{patch.counts.size > 0 && <DiffStat additions={totals.additions} deletions={totals.deletions} />}</div><div>
        <button type="button" aria-label="Refresh remote changes" title="Refresh" disabled={loading} onClick={() => { void refresh(); }}><ReplayIcon size={15} /></button>
        <button type="button" aria-label="Close remote changes" onClick={() => { setOpen(false); trigger.current?.focus(); }}><CloseIcon size={15} /></button>
      </div></header>
      {loading && <p role="status">Reading changes…</p>}
      {error && <p role="alert">{error}</p>}
      {changes && <>
        {patch.blocks.length > 0
          ? <div className="klide-remote-changes-diff"><DiffView key={changes.diff.length} blocks={patch.blocks} limit={1800} fileCounts={patch.counts} flush stickyBackdrop="var(--bg-elevated)" /></div>
          : changes.status ? <pre>{changes.status}</pre>
          : <div className="klide-remote-changes-empty"><strong>No changes yet</strong><p>Edits from this task will appear here.</p></div>}
        {patch.notes.map((note) => <p key={note} className="klide-remote-changes-note">{note}</p>)}
        <details><summary><ChevronIcon size={11} />Working folder</summary><code>{changes.worktree}</code></details>
      </>}
    </div>, document.body)}
  </div>;
}
