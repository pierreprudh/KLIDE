import { useEffect, useState } from "react";
import { listDurableMissions, type DurableMissionBundle } from "../../agent/durableMissions";
import { MissionCard } from "../ai/MissionCard";
import { errMessage } from "../../errors";

/** The Missions a conversation's Run coordinates, read back from disk for its side panel. */
export function MissionLibrary({ workspaceRoot, onOpenRun, coordinatorRunId }: { workspaceRoot: string | null; onOpenRun?: (runId: string) => void; coordinatorRunId?: string | null }) {
  const [bundles, setBundles] = useState<DurableMissionBundle[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setBundles([]);
    if (!workspaceRoot || !coordinatorRunId) return;
    let live = true;
    const read = async () => {
      try {
        const all = await listDurableMissions(workspaceRoot);
        if (live) { setBundles(all.filter((bundle) => bundle.mission.coordinatorRunId === coordinatorRunId)); setError(null); }
      } catch (error) { if (live) setError(errMessage(error)); }
    };
    void read();
    const timer = window.setInterval(() => void read(), 5000);
    return () => { live = false; window.clearInterval(timer); };
  }, [workspaceRoot, coordinatorRunId]);
  if (!bundles.length && !error) return null;
  return <section aria-label="Mission side panel" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
    {error && <div role="alert">Couldn’t read Missions — {error}</div>}
    {bundles.map(bundle => <MissionCard key={bundle.mission.id} variant="sidebar" workspaceRoot={workspaceRoot} onOpenRun={onOpenRun} receipt={{ missionId: bundle.mission.id, title: bundle.mission.title, route: bundle.tasks.find(task => task.dispatch)?.dispatch }} />)}
  </section>;
}
