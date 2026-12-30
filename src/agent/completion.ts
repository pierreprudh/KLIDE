/** Evidence for one completed attempt, captured by the shared transcript fold.
 * Commands are execution evidence, not a claim that tests or the task passed. */
import type { PreviewEvidence } from "./previewEvidence";
import { isSpreadsheetPath } from "../spreadsheets/paths";
import { GAP } from "../gap";

export type RunCompletion = {
  runId: string;
  completedAt: number;
  outcome: string;
  files: string[];
  commands: { id: string; label: string; status: "passed" | "failed" | "unknown"; output?: string }[];
  warnings: string[];
  preview?: PreviewEvidence;
  /** Files a command left behind — a deck, a PDF, a generated report. Kept
   *  apart from `files` on purpose: these went through no diff review and have
   *  no checkpoint, so they can be opened and read but never reverted, and
   *  presenting them as changes would promise a rollback that does not exist. */
  artifacts?: { path: string; bytes: number; created: boolean }[];
  /** True when the attempt ended without finishing — cancelled, turn cap, or
   *  a provider/harness failure. The edits it applied before stopping are
   *  real files on disk, so the card still opens; it just never presents them
   *  as a result. */
  stopped?: boolean;
  /** Existing files referenced by an older run; no creation or rollback claim. */
  references?: { path: string; bytes: number }[];
  /** Files in `files` whose every edit the operator approved in an edit card.
   *  The result card keeps their diffs folded — they were already read once.
   *  An edit applied by policy (`via: "auto"`) keeps its file out of here. */
  reviewed?: string[];
};

/** Routine replies and successful read-only work do not need a review entry. */
export function completionDocumentCount(completion: RunCompletion): number {
  return completionDocuments(completion).length;
}

/** Previewable files written by an edit tool are also readable documents.
 * Keep their original change evidence; this is only the document projection. */
export function completionDocuments(completion: RunCompletion) {
  const documents = new Map((completion.artifacts ?? []).map(artifact => [artifact.path, artifact]));
  for (const path of completion.files) if ((isSpreadsheetPath(path) || /\.(docx?|pptx?|xlsx?|pdf|odt|odp|ods|rtf|png|jpe?g|webp|svg|html?)$/i.test(path)) && !documents.has(path)) documents.set(path, { path, bytes: 0, created: false });
  for (const reference of completion.references ?? []) if (!documents.has(reference.path)) documents.set(reference.path, { ...reference, created: false });
  return [...documents.values()];
}

export function hasCompletionReview(completion: RunCompletion): boolean {
  return !!completion.preview || completion.files.length > 0 || completion.warnings.length > 0 ||
    (completion.artifacts?.length ?? 0) > 0 || (completion.references?.length ?? 0) > 0 ||
    completion.commands.some((command) => command.status !== "passed");
}

/** Completed command history is not a deliverable or an assessment of success.
 * Keep failures intact; a later, different command is not proof of recovery. */
export function isCommandHistory(completion: RunCompletion): boolean {
  return !completion.preview && !completion.stopped && completion.files.length === 0 &&
    completionDocuments(completion).length === 0 && completion.warnings.length === 0 &&
    completion.commands.length > 0;
}

export function commandStatusSummary(completion: RunCompletion): string {
  const counts = { passed: 0, failed: 0, unknown: 0 };
  for (const command of completion.commands) counts[command.status]++;
  return [
    counts.passed ? `${counts.passed} passed` : "",
    counts.failed ? `${counts.failed} failed` : "",
    counts.unknown ? `${counts.unknown} without a result` : "",
  ].filter(Boolean).join(GAP);
}

/** Recovery belongs to the view, not the replay-owned transcript. */
export function latestReviewCompletion(
  messages: readonly {role: string; completion?: RunCompletion}[],
  recovered: {runId: string; references: {path: string; bytes: number}[]} | null,
  conversationId?: string,
): RunCompletion | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const original = messages[i].role === "system" ? messages[i].completion : undefined;
    const candidate = original && recovered?.runId === original.runId
      ? {...original, references: recovered.references} : original;
    if (candidate && hasCompletionReview(candidate)) return candidate;
  }
  // Older saved conversations can contain the transcript without a completion
  // row. Verified references still deserve a document entry in that view.
  if (recovered && recovered.runId === conversationId && recovered.references.length > 0) {
    return {runId: recovered.runId, completedAt: 0, outcome: "Referenced documents",
      files: [], commands: [], warnings: [], references: recovered.references};
  }
  return undefined;
}

/** What a run did to each file, from its checkpoints: the file as it was
 *  before the run's first write and as the run's last write left it. A run
 *  that edits one file three times is one change, not three. Accepted runs
 *  have no checkpoints left, so an empty map is a normal answer. */
export type NetFileChange = { path: string; before: string; after: string; created: boolean };

export function netFileChanges(entries: readonly { path: string; oldContent: string; newContent: string; isCreate: boolean; ts: number }[]): Map<string, NetFileChange> {
  const changes = new Map<string, NetFileChange>();
  for (const entry of [...entries].sort((a, b) => a.ts - b.ts)) {
    const seen = changes.get(entry.path);
    if (seen) seen.after = entry.newContent;
    else changes.set(entry.path, { path: entry.path, before: entry.isCreate ? "" : entry.oldContent, after: entry.newContent, created: entry.isCreate });
  }
  return changes;
}
