// run_outcomes — what happened to a Run's work after it finished
// (src-tauri/src/git/outcomes.rs): the PRs it worked on, and whether each is
// still open, merged or closed.

import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { GAP } from "../gap";

export type RunOutcome = {
  prNumber: number;
  prUrl: string;
  state: "open" | "merged" | "closed";
  /** When it was merged or closed; absent while open. */
  settledMs?: number | null;
};

type OutcomeQuery = { id: string; cwd: string; branch: string; createdMs: number; prUrls?: string[] };

/** Each Run's PRs, last touched first. */
export function readRunOutcomes(runs: OutcomeQuery[]): Promise<Record<string, RunOutcome[]>> {
  return invoke("run_outcomes", { runs });
}

/** "PR #822 · merged" — the value Mission Control shows. */
export function runOutcomeLabel(outcome: RunOutcome): string {
  return `PR #${outcome.prNumber}${GAP}${outcome.state === "closed" ? "closed unmerged" : outcome.state}`;
}

/** Every PR of a Run in one line: "3 PRs · 2 merged, 1 open". */
export function runOutcomesLabel(outcomes: RunOutcome[]): string {
  if (outcomes.length === 1) return runOutcomeLabel(outcomes[0]);
  const counts = (["open", "merged", "closed"] as const)
    .map(state => [outcomes.filter(o => o.state === state).length, state === "closed" ? "closed unmerged" : state] as const)
    .filter(([count]) => count > 0);
  return `${outcomes.length} PRs${GAP}${counts.map(([count, state]) => `${count} ${state}`).join(", ")}`;
}

/** One line per PR, for the tooltip. */
export function runOutcomesDetail(outcomes: RunOutcome[]): string {
  return outcomes
    .map(o => `${runOutcomeLabel(o)}${o.settledMs ? ` ${new Date(o.settledMs).toLocaleString()}` : ""}\n${o.prUrl}`)
    .join("\n");
}

/** One Run's PRs, read when it is shown. Empty while unknown or when it has
 *  none; errors (no gh, offline) read as none. */
export function useRunOutcomes(
  run: { id: string; cwd: string | null; branch: string | null; createdMs: number; prUrls?: string[] },
): RunOutcome[] {
  const [outcomes, setOutcomes] = useState<RunOutcome[]>([]);
  const { id, cwd, branch, createdMs } = run;
  const recorded = run.prUrls?.join("\n") ?? "";
  useEffect(() => {
    setOutcomes([]);
    if (!recorded && (!cwd || !branch)) return;
    let live = true;
    readRunOutcomes([{ id, cwd: cwd ?? "", branch: branch ?? "", createdMs, prUrls: recorded ? recorded.split("\n") : [] }])
      .then(found => { if (live) setOutcomes(found[id] ?? []); })
      .catch(() => {});
    return () => { live = false; };
  }, [id, cwd, branch, createdMs, recorded]);
  return outcomes;
}

/** The PRs of several conversations, by id: the Workspace tabs. Read again
 *  when the list or `version` changes (a run ended) and when the window comes
 *  back, which is when a PR may have been merged elsewhere. What is known
 *  stays up while it reads. */
export function useOutcomesOf(queries: OutcomeQuery[], version: string): Record<string, RunOutcome[]> {
  const [outcomes, setOutcomes] = useState<Record<string, RunOutcome[]>>({});
  const key = JSON.stringify(queries);
  useEffect(() => {
    const asked = JSON.parse(key) as OutcomeQuery[];
    if (asked.length === 0) return;
    let live = true;
    const read = () => void readRunOutcomes(asked).then(found => { if (live) setOutcomes(found ?? {}); }).catch(() => {});
    read();
    window.addEventListener("focus", read);
    return () => { live = false; window.removeEventListener("focus", read); };
  }, [key, version]);
  return outcomes;
}

/** The PR a tab names: the last touched one still open. A merged or closed one
 *  asks nothing of you, so it stays in the tooltip. */
export function openPr(outcomes: RunOutcome[] | undefined): RunOutcome | null {
  return outcomes?.find(o => o.state === "open") ?? null;
}
