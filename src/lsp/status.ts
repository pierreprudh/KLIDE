// What the status bar says about code intelligence. Kept apart from the
// Monaco half so the status bar never pulls the editor core in.

import { useSyncExternalStore } from "react";

export type LanguageStatus =
  | { state: "starting" }
  | { state: "ready"; errors: number; warnings: number }
  /** Its files went unused for a while; touching one starts it again. */
  | { state: "paused" }
  /** `reason` is a sentence for a person. */
  | { state: "off"; reason: string };

let current: LanguageStatus | null = null;
const listeners = new Set<() => void>();

/** The active file's status, or `null` when no server covers it. */
export function setLanguageStatus(next: LanguageStatus | null) {
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  current = next;
  for (const listener of [...listeners]) listener();
}

export function useLanguageStatus(): LanguageStatus | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
}

/** The few words shown beside the language name; empty when all is well. */
export function languageStatusLabel(status: LanguageStatus | null): string {
  if (!status) return "";
  if (status.state === "starting") return "starting";
  if (status.state === "paused") return "paused";
  if (status.state === "off") return "basic";
  const count = (n: number, one: string) => (n === 0 ? "" : `${n} ${one}${n === 1 ? "" : "s"}`);
  return [count(status.errors, "error"), count(status.warnings, "warning")].filter(Boolean).join(", ");
}

/** What the pointer says about it; `null` when the few words are enough. */
export function languageStatusHint(status: LanguageStatus | null): string | null {
  if (status?.state === "off") return status.reason;
  if (status?.state === "paused") return "Unused for 30 minutes. Click in the file to check it again";
  return null;
}
