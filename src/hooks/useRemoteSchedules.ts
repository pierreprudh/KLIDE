import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { listMachineSchedules, scheduleMachine, withMachineRows, type Schedule } from "../agent/schedules";
import { errMessage } from "../errors";
import type { Machine } from "../ipc/machines";

type Read = { checking: boolean; error?: string };

// A failed SSH read says nothing about whether the clock fired. Keep the
// last good rows and retry only the read, never the action that preceded it.
export function useRemoteSchedules(machines: Machine[], setRows: Dispatch<SetStateAction<Schedule[]>>) {
  const [reads, setReads] = useState<Record<string, Read>>({});
  const pending = useRef(new Map<string, symbol>());
  const known = useRef(new Set<string>());

  const refresh = useCallback(async (id: string, afterWrite = false) => {
    if (!known.current.has(id) || (!afterWrite && pending.current.has(id))) return;
    // A read started before an edit or removal cannot win the race with
    // its replacement (even when one response contains no rows).
    const request = Symbol();
    pending.current.set(id, request);
    setReads(prev => ({ ...prev, [id]: { ...prev[id], checking: true } }));
    try {
      const rows = await listMachineSchedules(id);
      if (pending.current.get(id) !== request) return;
      setRows(prev => withMachineRows(prev, id, rows));
      setReads(prev => ({ ...prev, [id]: { checking: false } }));
    } catch (e) {
      if (pending.current.get(id) !== request) return;
      setReads(prev => ({ ...prev, [id]: { checking: false, error: errMessage(e) || "Connection failed" } }));
    } finally {
      if (pending.current.get(id) === request) pending.current.delete(id);
    }
  }, [setRows]);

  useEffect(() => {
    const ids = new Set(machines.map(machine => machine.id));
    known.current = ids;
    setRows(prev => prev.filter(row => {
      const owner = scheduleMachine(row);
      return owner === null || ids.has(owner);
    }));
    setReads(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => ids.has(id))));
    const poll = () => { for (const id of ids) void refresh(id); };
    poll();
    const timer = setInterval(poll, 60_000);
    window.addEventListener("online", poll);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", poll);
      pending.current.clear();
      known.current.clear();
    };
  }, [machines, refresh, setRows]);

  return { reads, refresh };
}
