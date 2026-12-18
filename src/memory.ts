// Project Memory — durable notes that survive across sessions. A memory
// entry is one markdown file in `<workspace>/.klide/memory/`, written by
// the AI panel's "Summarize and hand off" action (or any future automatic
// summarizer). The goal is that a future agent — yours or Klide's — can
// pick up exactly where the last one stopped without rereading the whole
// transcript.
//
// Frontend consumers: the MemoryPanel sidebar (lists entries, opens them
// in the editor) and the AiPanel "Summarize" action (writes a new entry).
// Future: auto-inject recent entries into the harness system prompt.

import { invoke } from "@tauri-apps/api/core";

/** Three kinds a person can tell apart: how the project does things
 *  (decision), what is true here, including what went wrong (fact), and
 *  where a piece of work stopped (handoff). Rust reads older names into these. */
export type MemoryKind = "handoff" | "decision" | "fact";

/** Older notes and drafts used seven kinds; map them onto the three. */
export function normalizeMemoryKind(value: unknown): MemoryKind | null {
  switch (typeof value === "string" ? value.trim().toLowerCase() : "") {
    case "handoff": case "run": return "handoff";
    case "decision": case "convention": case "pattern": return "decision";
    case "fact": case "failure": return "fact";
    default: return null;
  }
}

export type MemoryReviewState = "proposed" | "reviewed" | "superseded" | "stale";

export type MemorySourceType = "run" | "transcript" | "commit" | "file";

export type MemorySourceRef = {
  sourceType: MemorySourceType;
  id: string;
  label?: string;
  path?: string;
  lineStart?: number;
  lineEnd?: number;
};

export type MemoryEntry = {
  schemaVersion: number;
  id: string;
  path: string;
  relPath: string;
  createdAtMs: number;
  dateIso: string;
  title: string;
  kind: MemoryKind;
  reviewState: MemoryReviewState;
  tags: string[];
  sourceRefs: MemorySourceRef[];
  supersedes: string | null;
  /** The rule this note became in the rules file, as written there. */
  rule?: string | null;
  /** The rules file it went into (AGENTS.md or CLAUDE.md). */
  promotedTo?: string | null;
  /** Its lines are still in that file (computed on listing). */
  ruleActive?: boolean;
  goal: string;
  plan: string[];
  decisions: string[];
  filesTouched: string[];
  nextSteps: string[];
  notes: string;
  runId: string | null;
  provider: string | null;
  model: string | null;
  mode: string | null;
  status: string | null;
};

export type MemoryInput = Omit<
  MemoryEntry,
  | "schemaVersion"
  | "id"
  | "path"
  | "relPath"
  | "createdAtMs"
  | "dateIso"
  | "reviewState"
  | "rule"
  | "promotedTo"
  | "ruleActive"
>;

// Read the most-recent memory entries (newest first). Empty when the
// workspace has no `.klide/memory/` yet — callers should treat that as
// the "first session" state.
export async function listMemory(
  workspaceRoot: string,
  limit = 50
): Promise<MemoryEntry[]> {
  return invoke<MemoryEntry[]>("memory_list", { workspaceRoot, limit });
}

// Durable memory changed (a note was written). Surfaces let across-surface
// listeners — e.g. Mission Control's "memory saved" chip — refresh without
// each one polling. `writeMemory` is the single write chokepoint, so firing
// here covers every path (manual Summarize, draft accept, MC "Save memory").
const memoryChangeListeners = new Set<() => void>();
export function subscribeMemoryChanged(fn: () => void): () => void {
  memoryChangeListeners.add(fn);
  return () => {
    memoryChangeListeners.delete(fn);
  };
}

// Persist a structured memory note. Returns the saved entry (the Rust side
// fills in id, path, dates). Throws if the workspace isn't open.
export async function writeMemory(
  workspaceRoot: string,
  input: MemoryInput
): Promise<MemoryEntry> {
  const entry = await invoke<MemoryEntry>("memory_write", { workspaceRoot, input });
  for (const fn of memoryChangeListeners) fn();
  return entry;
}

// Make a kept note a project rule: Rust adds its lines to Klide's section of
// the rules file (AGENTS.md, else CLAUDE.md) and records it on the note.
// Nothing is committed; the edit shows in Changes.
export async function promoteToRule(workspaceRoot: string, memoryId: string, rule: string): Promise<MemoryEntry> {
  const entry = await invoke<MemoryEntry>("memory_promote", { workspaceRoot, memoryId, rule });
  for (const fn of memoryChangeListeners) fn();
  return entry;
}

// Read the raw markdown for a given relative path. Used by the editor
// when the user clicks "Open" on a memory entry.
export async function readMemory(
  workspaceRoot: string,
  relPath: string
): Promise<string> {
  return invoke<string>("memory_read", { workspaceRoot, relPath });
}

/** Kept under its own name for the Memory surface's call sites; the rule is the
 *  shared one. */
export { relativeTime as relativeMemoryTime } from "./time";

export type MemoryProposal = MemoryInput & {
  draftId: string;
  createdAtMs: number;
  workspaceRoot: string;
  why: string;
  evidence: string;
  evidenceHash: string;
};

export function listMemoryProposals(workspaceRoot: string): Promise<MemoryProposal[]> {
  return invoke("memory_proposals_list", { workspaceRoot });
}

/** A lesson Klide drafted after a run, with a quote from that conversation.
 *  It joins the one review inbox agents propose into; `null` when it is
 *  already known, was dismissed, or the inbox is full. */
export type ConversationLesson = {
  title: string;
  kind: MemoryKind;
  notes: string;
  why: string;
  quote: string;
  runId: string;
  provider?: string | null;
  model?: string | null;
  mode?: string | null;
};
export function proposeFromConversation(workspaceRoot: string, lesson: ConversationLesson): Promise<MemoryProposal | null> {
  return invoke("memory_propose_from_conversation", { workspaceRoot, lesson });
}

/** Drafts used to wait in this browser's storage, apart from the inbox. Move
 *  any left there into the inbox once, then forget the old keys. */
const LEGACY_DRAFTS_KEY = "klide.memoryDrafts";
let legacyMoved = false;
export async function moveLegacyDrafts(): Promise<void> {
  if (legacyMoved) return;
  legacyMoved = true;
  let raw: string | null = null;
  try { raw = localStorage.getItem(LEGACY_DRAFTS_KEY); } catch { return; }
  if (!raw) return;
  let drafts: unknown = [];
  try { drafts = JSON.parse(raw); } catch { /* unreadable: just forget it */ }
  // A draft the inbox could not take now (an IPC error, a closed project)
  // stays for the next start; one it settled (kept, already known or
  // dismissed) or that can never fit is let go.
  const left: unknown[] = [];
  for (const d of Array.isArray(drafts) ? drafts : []) {
    const kind = normalizeMemoryKind(d?.kind);
    if (!d || typeof d.workspaceRoot !== "string" || typeof d.title !== "string" || typeof d.notes !== "string" || !d.notes.trim() || !kind || kind === "handoff") continue;
    try {
      await proposeFromConversation(d.workspaceRoot, {
        title: d.title.slice(0, 160), kind, notes: d.notes.slice(0, 4000),
        why: (typeof d.why === "string" && d.why.trim() ? d.why : "Drafted after an earlier run.").slice(0, 1000),
        quote: (typeof d.evidence === "string" && d.evidence.trim() ? d.evidence : d.notes).slice(0, 2000),
        runId: typeof d.runId === "string" && d.runId ? d.runId : String(d.draftId ?? "earlier-run"),
        provider: d.provider ?? null, model: d.model ?? null, mode: d.mode ?? null,
      });
    } catch {
      left.push(d);
    }
  }
  try {
    if (left.length) {
      localStorage.setItem(LEGACY_DRAFTS_KEY, JSON.stringify(left));
      legacyMoved = false;
      return;
    }
    localStorage.removeItem(LEGACY_DRAFTS_KEY);
    localStorage.removeItem("klide.dismissedMemoryLessons");
  } catch { /* private mode */ }
}

/** Only the operator's review UI calls this; agents have no publication tool. */
export async function reviewMemoryProposal(
  workspaceRoot: string,
  draftId: string,
  edits: Pick<MemoryInput, "title" | "notes" | "goal" | "decisions"> | null,
): Promise<MemoryEntry | null> {
  const entry = await invoke<MemoryEntry | null>("memory_proposal_review", { workspaceRoot, draftId, edits });
  if (entry) for (const fn of memoryChangeListeners) fn();
  return entry;
}

/** A Tidy up suggestion (src-tauri/src/memory/tidy.rs). Nothing changes until
 *  the person applies one. */
export type TidySuggestion =
  | { action: "merge"; ids: string[]; title: string; notes: string; why: string }
  | { action: "retire"; id: string; why: string }
  /** A note that is a rule: reword its lines in the rules file. */
  | { action: "updateRule"; id: string; rule: string; why: string }
  /** A note that is a rule: take its lines out; the note is recalled again. */
  | { action: "removeRule"; id: string; why: string };

/** Read the workspace's notes and suggest merges and retirements, using one
 *  call to `provider`/`model`. Changes nothing. */
export function tidyMemory(workspaceRoot: string, provider: string, model: string): Promise<TidySuggestion[]> {
  return invoke("memory_tidy", { workspaceRoot, provider, model });
}

/** Carry out one accepted suggestion. A merge returns the note it wrote. */
export async function applyTidySuggestion(workspaceRoot: string, suggestion: TidySuggestion): Promise<MemoryEntry | null> {
  const entry = await invoke<MemoryEntry | null>("memory_tidy_apply", { workspaceRoot, suggestion });
  for (const fn of memoryChangeListeners) fn();
  return entry;
}
