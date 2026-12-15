import { useEffect, useRef, useState } from "react";
import { machinesList, subscribeMachines, type Machine } from "../ipc/machines";
import { createListenerScope, listen } from "../tauriEvents";
import { listSchedules, mergeScheduleRows, scheduleAction, scheduleMachine, type Schedule } from "../agent/schedules";
import { useRemoteSchedules } from "./useRemoteSchedules";
import { errMessage } from "../errors";

/** Machines this Mac knows, kept fresh when Settings changes them. */
function useMachines(onError: (message: string) => void) {
  const [ready, setReady] = useState(false);
  const [machines, setMachines] = useState<Machine[]>([]);
  const report = useRef(onError);
  report.current = onError;
  useEffect(() => {
    let disposed = false;
    const load = () => void machinesList()
      .then(list => { if (!disposed) setMachines(list); })
      .catch(e => { if (!disposed) report.current(`Couldn't read your machines: ${errMessage(e)}`); })
      .finally(() => { if (!disposed) setReady(true); });
    load();
    const unsubscribe = subscribeMachines(load);
    return () => { disposed = true; unsubscribe(); };
  }, []);
  return { machines, ready };
}

// Scheduled and Night shift observe the same local events and remote clocks.
export function useScheduleRows() {
  const [rows, setRows] = useState<Schedule[]>([]);
  const [error, setError] = useState<string | null>(null);
  const { machines, ready } = useMachines(setError);
  const { reads, refresh } = useRemoteSchedules(machines, setRows);
  const unavailable = machines.filter(m => reads[m.id]?.error);
  const checking = !ready || machines.some(m => !reads[m.id] || reads[m.id].checking);
  const [loading, setLoading] = useState(true);
  const [historyVersion, setHistoryVersion] = useState(0);
  useEffect(() => {
    let disposed = false;
    const scope = createListenerScope();
    const removed = new Set<string>();
    const changes = listen<Schedule>("schedule:changed", ({ payload }) => {
      if (disposed) return;
      setRows(current => mergeScheduleRows(current, [payload]));
      setHistoryVersion(value => value + 1);
    });
    const removals = listen<Schedule>("schedule:removed", ({ payload }) => {
      if (disposed) return;
      removed.add(payload.id);
      setRows(current => current.filter(row => row.id !== payload.id));
    });
    scope.add(changes); scope.add(removals);
    void Promise.all([changes, removals]).then(() => listSchedules()).then(saved => {
      if (!disposed) setRows(current => mergeScheduleRows(saved, current).filter(row => !removed.has(row.id)));
    }).catch(e => { if (!disposed) setError(errMessage(e)); }).finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; scope.dispose(); };
  }, []);
  async function applyAction(row: Schedule, action: Parameters<typeof scheduleAction>[1]) {
    const owner = scheduleMachine(row);
    await scheduleAction(row.id, action, owner);
    if (owner) {
      await refresh(owner, true);
    } else {
      const saved = await listSchedules();
      setRows(current => mergeScheduleRows(current.filter(r => action !== "remove" || r.id !== row.id), saved));
    }
    setHistoryVersion(value => value + 1);
  }

  return { rows, setRows, applyAction, error, setError, machines, reads, refresh, unavailable, checking, loading, historyVersion };
}
