// run_outcomes — what happened to a Run's work after it finished
// (src-tauri/src/git/outcomes.rs). Slice 1: the PR opened from the Run's
// branch, and whether it is still open, merged or closed.

import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

export type RunOutcome = {
  prNumber: number;
  prUrl: string;
  state: "open" | "merged" | "closed";
  /** When it was merged or closed; absent while open. */
  settledMs?: number | null;
};

type OutcomeQuery = { id: string; cwd: string; branch: string; createdMs: number };

export function readRunOutcomes(runs: OutcomeQuery[]): Promise<Record<string, RunOutcome>> {
  return invoke("run_outcomes", { runs });
}

/** "PR #822 · merged" — the value Mission Control shows. */
export function runOutcomeLabel(outcome: RunOutcome): string {
  return `PR #${outcome.prNumber} · ${outcome.state === "closed" ? "closed unmerged" : outcome.state}`;
}

/** One Run's outcome, read when it is shown. `null` while unknown or when the
 *  Run has no PR; errors (no gh, offline) read as no outcome. */
export function useRunOutcome(run: { id: string; cwd: string | null; branch: string | null; createdMs: number }): RunOutcome | null {
  const [outcome, setOutcome] = useState<RunOutcome | null>(null);
  const { id, cwd, branch, createdMs } = run;
  useEffect(() => {
    setOutcome(null);
    if (!cwd || !branch) return;
    let live = true;
    readRunOutcomes([{ id, cwd, branch, createdMs }])
      .then(found => { if (live) setOutcome(found[id] ?? null); })
      .catch(() => {});
    return () => { live = false; };
  }, [id, cwd, branch, createdMs]);
  return outcome;
}
