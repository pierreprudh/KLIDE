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

/** Display order puts work needing a decision ahead of settled changes. */
export const outcomeLabels = {
  fail: "Needs fixes",
  pass: "Passed review",
  "no-verdict": "No verdict",
  reviewing: "Reviewing",
  merged: "Merged",
  closed: "Closed without merging",
} satisfies Record<PrOutcome, string>;

export function prStatusText(pr: RecapPr): string {
  const outcome = prOutcome(pr);
  const label = outcomeLabels[outcome];
  if (outcome === "fail" && pr.fix) return `${label} — ${pr.fix}`;
  if (outcome === "no-verdict") return `${label} — comment /review on the PR to retry`;
  return outcome === "reviewing" ? `${label}…` : label;
}

/** Show only the actions the host can verify. It checks the commit again on click. */
export function mergeablePrs(recap: Recap): RecapPr[] {
  return recap.prs.filter(pr => pr.live?.mergeHead);
}

export function recapCounts(recap: Recap): Record<PrOutcome, number> {
  const counts = { pass: 0, fail: 0, reviewing: 0, "no-verdict": 0, merged: 0, closed: 0 };
  for (const pr of recap.prs) counts[prOutcome(pr)]++;
  return counts;
}

export function fixesText(count: number): string {
  return count === 1 ? "1 needs a fix" : `${count} need fixes`;
}

export function recapSummaryText(recap: Recap): string {
  const n = recap.prs.length;
  const c = recapCounts(recap);
  const parts = [`${n} ${n === 1 ? "PR" : "PRs"}`];
  if (c.fail) parts.push(fixesText(c.fail));
  if (c.pass) parts.push(`${c.pass} passed`);
  if (c.reviewing) parts.push(`${c.reviewing} reviewing`);
  if (c["no-verdict"]) parts.push(`${c["no-verdict"]} no verdict`);
  if (c.merged) parts.push(`${c.merged} merged`);
  if (c.closed) parts.push(`${c.closed} closed`);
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
