import { useEffect, useState, useSyncExternalStore } from "react";
import { scheduleMachine } from "../agent/schedules";
import type { useScheduleRows } from "../hooks/useScheduleRows";
import { ChevronIcon } from "../icons";
import { machineLabel } from "../ipc/machines";
import { lastKnownStatus, machineStatusCheck, machineStatusVersion, refreshMachineStatus, subscribeMachineStatus } from "../machineStatus";

type Sources = Pick<ReturnType<typeof useScheduleRows>, "machines" | "reads" | "rows">;

// A Mac without machine-schedules and an older Linux helper give the same
// answer. Use the existing machine check to tell them apart. Don't run a
// second SSH probe on a timeout or when a machine already returned its rows.
function needsPlatform(error: string) {
  return /^Update the helper on |not recognized as (?:a|an)|ParserError/i.test(error);
}

function reason(error: string, os?: string) {
  if (/host key verification failed|host identification has changed/i.test(error)) return "Check the host key in Settings → Machines.";
  if (/permission denied \(|authentication failed/i.test(error)) return "Check SSH access in Settings → Machines.";
  if (/timed out|no route to host|network is unreachable|could not resolve hostname|connection refused/i.test(error)) return "Can’t connect. Check your network.";
  if (error.startsWith("Update the helper on ")) return os === "linux"
    ? "Update the helper in Settings → Machines." : "Check scan support in Settings → Machines.";
  return "Couldn’t read scan history.";
}

export function useScanSources({ machines, reads, rows }: Sources, root: string | null) {
  useSyncExternalStore(subscribeMachineStatus, machineStatusVersion, machineStatusVersion);
  useEffect(() => {
    for (const m of machines) {
      const read = reads[m.id];
      if (!read?.error || read.checking || !needsPlatform(read.error)) continue;
      const status = lastKnownStatus(machineStatusCheck(m.id, null));
      if (status?.sshHost !== m.sshHost || !status.target) refreshMachineStatus(m.id, null);
    }
  }, [machines, reads]);

  return machines.flatMap(m => {
    const read = reads[m.id];
    if (!read?.error) return [];
    const check = machineStatusCheck(m.id, null);
    const status = [check, machineStatusCheck(m.id, root)].map(lastKnownStatus)
      .find(s => s?.sshHost === m.sshHost && s.target);
    const os = status?.target?.os;
    // Never hide a failed refresh for a machine that supplied saved rows.
    const skipped = (os === "macos" || os === "windows") && !rows.some(row => scheduleMachine(row) === m.id);
    const checking = read.checking || (!os && needsPlatform(read.error) && (!check || check.state === "checking"));
    const detail = skipped ? "Remote scans require Linux." : checking ? "Checking…" : reason(read.error, os);
    return [{ id: m.id, label: machineLabel(m), skipped, checking, detail }];
  });
}

export function ScanSources({ sources, retry }: {
  sources: ReturnType<typeof useScanSources>;
  retry: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const missing = sources.filter(s => !s.skipped);
  const checking = missing.some(s => s.checking);
  return <div className="scan-sources">
    <div className="scan-sources-bar">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <ChevronIcon size={13} /><span aria-live="polite">{missing.length ? "History incomplete" : "Skipped machines"}</span>
      </button>
      {!!missing.length && <button type="button" className="scan-text-action" disabled={checking}
        onClick={() => missing.forEach(s => retry(s.id))}>{checking ? "Checking…" : "Retry"}</button>}
    </div>
    {expanded && <ul className="klide-scroll-slim">
      {sources.map(s => <li key={s.id}><strong>{s.label}</strong>{s.detail}</li>)}
    </ul>}
  </div>;
}
