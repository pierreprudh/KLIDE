// Project marks the person chose — the colour of a project's glass orb and,
// once shuffled, the seed its pixels are laid out from — set from the mark
// picker in the rail.
//
// A project with no choice wears the mark its name hashes to
// (`projectMarkTint`); a choice overrides it. Keyed by the project's root
// path, not its name, so two folders that share a name can still be told
// apart. One persisted map, read through like `pinnedConversations.ts`, so
// every mounted rail agrees without a shared in-memory copy.

import { useSyncExternalStore } from "react";

export type ProjectMarkChoice = { tint?: string; seed?: string };

const KEY = "klide.projectMarks";

function read(): Record<string, ProjectMarkChoice> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, ProjectMarkChoice> = {};
    for (const [root, value] of Object.entries(raw)) {
      const v = value as Partial<ProjectMarkChoice> | null;
      if (!v || typeof v !== "object") continue;
      const choice: ProjectMarkChoice = {};
      if (typeof v.tint === "string") choice.tint = v.tint;
      if (typeof v.seed === "string") choice.seed = v.seed;
      if (choice.tint || choice.seed) out[root] = choice;
    }
    return out;
  } catch {
    return {};
  }
}

const listeners = new Set<() => void>();
// useSyncExternalStore needs a stable snapshot between changes.
let snapshot = read();

function publish(next: Record<string, ProjectMarkChoice>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* storage full / unavailable */
  }
  snapshot = next;
  for (const listener of listeners) listener();
}

export function projectMarkChoice(root: string): ProjectMarkChoice | undefined {
  return snapshot[root];
}

/** Merge into the project's choice: setting the colour keeps a shuffled
 *  layout, and a shuffle keeps the chosen colour. */
export function setProjectMarkChoice(root: string, choice: ProjectMarkChoice): void {
  const all = read();
  publish({ ...all, [root]: { ...all[root], ...choice } });
}

/** Back to the mark the project's name gives it. */
export function clearProjectMarkChoice(root: string): void {
  const next = read();
  if (!(root in next)) return;
  delete next[root];
  publish(next);
}

export function subscribeProjectMarks(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useProjectMarkChoice(root: string | undefined): ProjectMarkChoice | undefined {
  const all = useSyncExternalStore(subscribeProjectMarks, () => snapshot);
  return root ? all[root] : undefined;
}
