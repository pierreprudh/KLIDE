// The review queue: every feature your agents have in flight, ordered by what
// needs you. Pure — it decides which group a feature is in, why it deserves a
// look, and which other features it would collide with. It never says a change
// is correct, only what was checked and what was not.

import { prCheckSummary } from "./gitReview";
import type { PullRequest } from "./ipc/git";
import type { ProviderId } from "./agent/types";

export type ReviewFeature = {
  /** The pull request, or null while the agent has not opened one. */
  number: number | null;
  id: string;
  title: string;
  /** What changed, in the agent's own plain words. */
  summary: string[];
  provider: ProviderId;
  model?: string | null;
  running: boolean;
  isDraft: boolean;
  updatedAtMs: number;
  additions: number;
  deletions: number;
  files: string[];
  checks: PullRequest["checks"];
  mergeable: string;
};

export type ReviewGroup = "look" | "ready" | "working";
export const reviewGroupLabels: Record<ReviewGroup, string> = {
  look: "Needs a look",
  ready: "Ready",
  working: "Still working",
};

/** Files nearly every feature adds a line to: sharing one says nothing. */
const SHARED_NOTES = new Set(["CHANGELOG.md", "TODO.md"]);
const LARGE_CHANGE = 600;

const isCode = (path: string) => /\.(rs|tsx?|jsx?|py|go|swift)$/.test(path);
const isTest = (path: string) => /(^|\/)tests?\/|\.(test|spec)\.\w+$/.test(path);

export type Overlap = { feature: ReviewFeature; files: string[] };

export function overlapsOf(feature: ReviewFeature, all: readonly ReviewFeature[]): Overlap[] {
  const mine = new Set(feature.files.filter(path => !SHARED_NOTES.has(path)));
  return all.flatMap(other => {
    if (other.id === feature.id) return [];
    const files = other.files.filter(path => mine.has(path));
    return files.length ? [{ feature: other, files }] : [];
  });
}

/** Reasons to read this one before merging, worst first. */
export function reviewReasons(feature: ReviewFeature, all: readonly ReviewFeature[]): string[] {
  const reasons: string[] = [];
  const checks = prCheckSummary(feature.checks);
  if (feature.mergeable === "CONFLICTING") reasons.push("Conflicts with main");
  if (checks.tone === "attention") reasons.push(`Checks: ${checks.summary}`);
  else if (!checks.total) reasons.push("No checks have run");
  if (feature.files.some(path => /secret|permission|sandbox|auth|credential|keychain/i.test(path))) {
    reasons.push("Touches permissions or secrets");
  }
  if (feature.files.some(path => path.startsWith(".github/workflows/"))) reasons.push("Changes what CI runs");
  if (feature.files.some(path => /(^|\/)(package\.json|Cargo\.toml)$/.test(path))) reasons.push("Changes dependencies or build settings");
  if (feature.files.some(isCode) && !feature.files.some(isTest)) reasons.push("Code changed, no test file did");
  if (feature.additions + feature.deletions > LARGE_CHANGE) reasons.push(`Large change, ${feature.files.length} files`);
  for (const { feature: other, files } of overlapsOf(feature, all)) {
    reasons.push(`Shares ${files.length === 1 ? "a file" : `${files.length} files`} with “${other.title}”`);
  }
  return reasons;
}

export function reviewGroup(feature: ReviewFeature, all: readonly ReviewFeature[]): ReviewGroup {
  const pending = prCheckSummary(feature.checks).tone === "quiet";
  if (feature.running || feature.isDraft || feature.number === null || pending || feature.mergeable === "UNKNOWN") return "working";
  return reviewReasons(feature, all).length ? "look" : "ready";
}

export function canMerge(feature: ReviewFeature): boolean {
  return feature.number !== null && !feature.running && !feature.isDraft
    && feature.mergeable === "MERGEABLE" && prCheckSummary(feature.checks).tone === "success";
}

/** Ready first (quick wins), then the ones to read, oldest first in each. */
export function groupReviewQueue(all: readonly ReviewFeature[]): { group: ReviewGroup; features: ReviewFeature[] }[] {
  return (["ready", "look", "working"] as const).flatMap(group => {
    const features = all.filter(f => reviewGroup(f, all) === group).sort((a, b) => a.updatedAtMs - b.updatedAtMs);
    return features.length ? [{ group, features }] : [];
  });
}
