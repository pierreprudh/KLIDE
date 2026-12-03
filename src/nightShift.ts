// Night shift — what klide-bot did overnight, in words. Pure: the recap
// arrives from Rust (src-tauri/src/git/recaps.rs) already parsed and joined
// with each PR's live state; this module decides what a row says, what the
// morning toast says, and whether a recap is new since the last one seen.
// The two remembered things (last recap seen, fixes requested) live in
// localStorage behind try/catch — losing them costs one repeated toast.

import type { Recap, RecapPr } from "./ipc/git";

export type PrOutcome = "pass" | "fail" | "reviewing" | "no-verdict" | "merged" | "closed";

/** What a PR is now: GitHub's live answer wins over the recap, which can lag. */
export function prOutcome(pr: RecapPr): PrOutcome {
  const state = pr.live?.state ?? pr.state;
  if (state === "merged") return "merged";
  if (state === "closed") return "closed";
  const review = pr.live ? pr.live.review : pr.verdict;
  if (review === "pass") return "pass";
  if (review === "fail") return "fail";
  if (review === "error") return "no-verdict";
  return "reviewing";
}

/** The row's one line of state. */
export function prStatusText(pr: RecapPr): string {
  switch (prOutcome(pr)) {
    case "merged": return "Merged";
    case "closed": return "Closed without merging";
    case "pass": return "Passed review";
    case "fail": return pr.fix ? `Needs fixes — ${pr.fix}` : "Needs fixes";
    case "no-verdict": return "No verdict — comment /review on the PR to retry";
    case "reviewing": return "Reviewing…";
  }
}

/** The PRs the panel may merge: passed and still open. Rust rechecks. */
export function mergeablePrs(recap: Recap): RecapPr[] {
  return recap.prs.filter(pr => prOutcome(pr) === "pass");
}

export type RecapCounts = { total: number; passed: number; needFixes: number; reviewing: number };

export function recapCounts(recap: Recap): RecapCounts {
  const counts: RecapCounts = { total: recap.prs.length, passed: 0, needFixes: 0, reviewing: 0 };
  for (const pr of recap.prs) {
    const outcome = prOutcome(pr);
    // A merged PR passed: the morning count is about the night's work.
    if (outcome === "pass" || outcome === "merged") counts.passed++;
    else if (outcome === "fail") counts.needFixes++;
    else if (outcome === "reviewing" || outcome === "no-verdict") counts.reviewing++;
  }
  return counts;
}

/** "5 PRs · 3 passed · 2 need fixes" — zero counts are left out. */
export function recapSummaryText(recap: Recap): string {
  const c = recapCounts(recap);
  const parts = [`${c.total} ${c.total === 1 ? "PR" : "PRs"}`];
  if (c.passed) parts.push(`${c.passed} passed`);
  if (c.needFixes) parts.push(`${c.needFixes} ${c.needFixes === 1 ? "needs" : "need"} fixes`);
  if (c.reviewing) parts.push(`${c.reviewing} reviewing`);
  return parts.join(" · ");
}

export function recapToastText(recap: Recap): string {
  return `Night shift: ${recapSummaryText(recap)}`;
}

export type SeenRecap = { number: number; createdAtMs: number };

/** A first look at a repository announces nothing older than this. */
export const FIRST_LOOK_WINDOW_MS = 36 * 60 * 60 * 1000;

/** The recap to announce, or null. Only the newest readable recap counts, and
 *  only when it is newer than the last one seen — once per recap, however
 *  often its body is edited. With nothing seen yet, a stale recap stays quiet. */
export function recapToNotify(recaps: Recap[], lastSeen: SeenRecap | null, now: number): Recap | null {
  const newest = newestRecap(recaps);
  if (!newest) return null;
  if (lastSeen) {
    if (newest.number === lastSeen.number || newest.createdAtMs <= lastSeen.createdAtMs) return null;
    return newest;
  }
  return now - newest.createdAtMs <= FIRST_LOOK_WINDOW_MS ? newest : null;
}

export function newestRecap(recaps: Recap[]): Recap | null {
  let newest: Recap | null = null;
  for (const recap of recaps) {
    if (recap.error || recap.prs.length === 0) continue;
    if (!newest || recap.createdAtMs > newest.createdAtMs) newest = recap;
  }
  return newest;
}

// ── Remembered per repository ────────────────────────────────────────────────

const SEEN_KEY = "klide.nightShift.seen";
const FIX_KEY = "klide.nightShift.fixRequested";

function readMap<T>(key: string): Record<string, T> {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function writeMap<T>(key: string, map: Record<string, T>): void {
  try { localStorage.setItem(key, JSON.stringify(map)); } catch { /* private window: a repeat toast at worst */ }
}

export function lastSeenRecap(repo: string): SeenRecap | null {
  const seen = readMap<SeenRecap>(SEEN_KEY)[repo];
  return seen && typeof seen.number === "number" && typeof seen.createdAtMs === "number" ? seen : null;
}

export function markRecapSeen(repo: string, recap: Recap): void {
  const map = readMap<SeenRecap>(SEEN_KEY);
  const current = map[repo];
  if (current && current.createdAtMs >= recap.createdAtMs) return;
  map[repo] = { number: recap.number, createdAtMs: recap.createdAtMs };
  writeMap(SEEN_KEY, map);
}

export function fixesRequested(repo: string, issue: number): number[] {
  const list = readMap<number[]>(FIX_KEY)[`${repo}#${issue}`];
  return Array.isArray(list) ? list.filter(n => typeof n === "number") : [];
}

export function rememberFixRequested(repo: string, issue: number, pr: number): void {
  const map = readMap<number[]>(FIX_KEY);
  const key = `${repo}#${issue}`;
  const list = Array.isArray(map[key]) ? map[key] : [];
  if (!list.includes(pr)) map[key] = [...list, pr];
  writeMap(FIX_KEY, map);
}
