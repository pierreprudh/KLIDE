// Which conversations are waiting on you — and the toast that says so when
// you are looking at another one.
//
// A Run that asks (a permission card, a question) shows its card inline, but
// only to a mounted conversation. Walk away and it waited on nobody: no toast,
// nothing in the rail. Rust now emits every Run's asking and clearing app-wide
// (`run:attention`, agent/attention.rs); a background worker's asking comes
// through `worker:status` and marks its parent here (src/workerStatus.ts).
//
// The toast is for a conversation you are NOT looking at: the one on screen
// already shows its card, and a second copy of it in a toast is noise. A
// foreground subagent's card is drawn on its parent's row, so Rust names the
// parent (`parentId`) and the parent is the conversation that asks.

import { useSyncExternalStore } from "react";
import { listen } from "./tauriEvents";
import { dismissToast, notify, type ToastAction } from "./toast";
import { canOpenConversation, openConversation } from "./conversationNavigation";
import { getAgentRunStatus, notifyMac, readAgentRunEvents, resolvePermission } from "./agent/client";
import { pendingGatesFromEvents } from "./agent/pendingGates";
import type { AgentEvent } from "./agent/types";
import { getRunningConversationIds, subscribeRunningConversations, subscribeRunOutcomes } from "./runningConversations";
import { getKlideConvos } from "./klideConvos";
import { errMessage } from "./errors";
import { delegateLabel, isDelegateId } from "./delegates";
import { playSound } from "./sound";
import { GAP } from "./gap";

export type RunAttention =
  | { runId: string; parentId?: string; state: "asking"; kind: "permission" | "question" | "diff"; requestId: string; summary: string; externalPaths?: string[] }
  | { runId: string; parentId?: string; state: "clear" };

/** conversation id → the things it waits on (its own run, or a worker's). */
const waiting = new Map<string, Set<string>>();
let needsYou: ReadonlySet<string> = new Set();
/** conversation id → what its own run last asked, in its words. A worker's
 *  asking has no words here (it comes through `worker:status`). */
const askedFor = new Map<string, string>();
const listeners = new Set<() => void>();
/** conversation id → how many mounted, visible panels show it. */
const onScreen = new Map<string, number>();
/** run id → the toast still up for its question, and whose it is. */
const toastFor = new Map<string, { toast: number; conversationId: string }>();
/** run id → the request a macOS notification already went out for. One per
 *  asking edge: a replayed or repeated event for the same request is quiet. */
const notifiedFor = new Map<string, string>();
/** How a run ended while nobody was looking. */
export type UnseenEnd = "finished" | "failed";
/** Conversations whose run ended while nobody was looking — until opened. */
let unseenEnds: ReadonlyMap<string, UnseenEnd> = new Map();

function publish() {
  needsYou = new Set(waiting.keys());
  for (const id of [...askedFor.keys()]) if (!needsYou.has(id)) askedFor.delete(id);
  for (const fn of listeners) fn();
}

/** Mark (or clear) one reason a conversation waits on you. `key` tells the
 *  reasons apart: the run's own id, or a worker's run id. */
export function markNeedsYou(conversationId: string, key: string, on: boolean): void {
  const reasons = waiting.get(conversationId);
  if (on) {
    if (reasons?.has(key)) return;
    waiting.set(conversationId, new Set([...(reasons ?? []), key]));
  } else {
    if (!reasons?.has(key)) return;
    const next = new Set(reasons);
    next.delete(key);
    if (next.size) waiting.set(conversationId, next);
    else waiting.delete(conversationId);
  }
  publish();
}

export function needsYouNow(conversationId: string): boolean {
  return needsYou.has(conversationId);
}

/** Does this conversation wait on you right now? For the rail. */
export function useNeedsYou(conversationId: string): boolean {
  return useSyncExternalStore(
    (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    () => needsYouNow(conversationId),
    () => false,
  );
}

/** Every conversation waiting on you, as one set — the rail's Needs you
 *  section. A new set on every change, so it can key a memo. */
export function useNeedsYouIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    () => needsYou,
    () => needsYou,
  );
}

/** What the conversation is waiting on, in a line — "Edit src/session.ts",
 *  or the question it asked. Absent when only a worker of it asks. */
export function needsYouSummary(conversationId: string): string | undefined {
  return askedFor.get(conversationId);
}

/** How this conversation ended while you were elsewhere, if it did. Cleared
 *  when it is shown. */
export function useUnseenEnd(conversationId: string): UnseenEnd | undefined {
  return useSyncExternalStore(
    (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    () => unseenEnds.get(conversationId),
    () => undefined,
  );
}

/** Every conversation that ended while you were elsewhere, as one map. A new
 *  map on every change, so it can serve `useSyncExternalStore`. */
export function getUnseenEnds(): ReadonlyMap<string, UnseenEnd> {
  return unseenEnds;
}

export function subscribeRunAttention(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function unseenEndNow(conversationId: string): UnseenEnd | undefined {
  return unseenEnds.get(conversationId);
}

function setUnseenEnd(conversationId: string, end: UnseenEnd | undefined): void {
  if (unseenEnds.get(conversationId) === end) return;
  const next = new Map(unseenEnds);
  if (end) next.set(conversationId, end);
  else next.delete(conversationId);
  unseenEnds = next;
  for (const fn of listeners) fn();
}

const whenShown = new Set<(conversationId: string) => void>();

/** Be told when a panel starts showing a conversation: a toast about it is
 *  then a second copy of what the panel shows. */
export function onConversationShown(fn: (conversationId: string) => void): () => void {
  whenShown.add(fn);
  return () => whenShown.delete(fn);
}

/** A panel showing this conversation, visibly. Returns the release. */
export function showConversation(conversationId: string): () => void {
  setUnseenEnd(conversationId, undefined);
  onScreen.set(conversationId, (onScreen.get(conversationId) ?? 0) + 1);
  // Its card is in front of you now, however you got here.
  for (const [runId, up] of [...toastFor]) {
    if (up.conversationId !== conversationId) continue;
    dismissToast(up.toast);
    toastFor.delete(runId);
  }
  for (const fn of whenShown) fn(conversationId);
  return () => {
    const n = (onScreen.get(conversationId) ?? 1) - 1;
    if (n > 0) onScreen.set(conversationId, n);
    else onScreen.delete(conversationId);
  };
}

/** A panel shows it, even if the window is behind another app: its card is
 *  there when you come back, and macOS has told you meanwhile. */
export function isShown(conversationId: string): boolean {
  return onScreen.has(conversationId);
}

/** Shown, in the window you are in: you are looking at it. */
export function isOnScreen(conversationId: string): boolean {
  return onScreen.has(conversationId) && (typeof document === "undefined" || (document.hasFocus() && document.visibilityState !== "hidden"));
}

/** Apply one attention change from Rust. A Klide conversation's id is its
 *  run id, so the run names the conversation — or, for a subagent, its
 *  parent does. */
export function applyRunAttention(attention: RunAttention): void {
  const { runId } = attention;
  const conversationId = attention.parentId ?? runId;
  if (attention.state === "clear") {
    markNeedsYou(conversationId, runId, false);
    const up = toastFor.get(runId);
    if (up) dismissToast(up.toast);
    toastFor.delete(runId);
    notifiedFor.delete(runId);
    return;
  }
  const summary = attention.summary?.replace(/\s+/g, " ").trim();
  if (summary) askedFor.set(conversationId, attention.kind === "question" ? `Asks: ${summary}` : summary);
  markNeedsYou(conversationId, runId, true);
  const convo = getKlideConvos().find((c) => c.id === conversationId);
  const title = convo?.title?.trim() || "A conversation";
  // Klide is not the window you are in: say so where you are, once per ask.
  // A repeated event for the same ask stays quiet, sound included, as it
  // does below while its toast is up.
  const newWhileAway = !windowFocused() && notifiedFor.get(runId) !== attention.requestId;
  if (newWhileAway) {
    notifiedFor.set(runId, attention.requestId);
    void notifyMac(macNotice(attention.kind, convo?.provider ?? undefined, title, attention.summary, !!attention.externalPaths?.length)).catch(() => {});
  }
  if (isShown(conversationId)) {
    if (newWhileAway) playSound("attention");
    return;
  }
  if (toastFor.has(runId)) return;
  playSound("attention");
  const open: ToastAction | undefined = canOpenConversation()
    ? { label: "Open", run: () => openConversation(conversationId) }
    : undefined;
  const { requestId } = attention;
  const outside = !!attention.externalPaths?.length;
  const answer = (decision: Parameters<typeof resolvePermission>[0]["decision"]) =>
    void resolvePermission({ runId, requestId, decision }).catch((error) =>
      notify(`Couldn't answer ${title}: ${errMessage(error)}`, { tone: "error" }),
    );
  toastFor.set(runId, { conversationId, toast: notify(
    outside
      ? `Outside its working folder: ${title} needs approval — Open to review ${attention.externalPaths!.join(", ")}`
      : attention.kind === "permission"
      ? `${title} needs your approval — ${attention.summary}`
      : attention.kind === "diff"
      ? `${title} has an edit to review — ${attention.summary}`
      : `${title} asks — ${attention.summary}`,
    {
      tone: "warn",
      provider: convo?.provider ?? undefined,
      duration: 0,
      // A question is answered in its card (it may want words), an edit is
      // reviewed in its diff; a permission is a yes or a no, so it can be
      // given from here.
      actions: attention.kind === "permission" && !outside
        ? [
            { label: "Deny", run: () => answer({ behavior: "deny" }) },
            { label: "Allow", run: () => answer({ behavior: "allow", scope: "once" }), primary: true },
          ]
        : undefined,
      action: open,
    },
  ) });
}

/** Is the Klide window the one in front? Without a document (tests, SSR) it
 *  counts as focused, so nothing is posted. */
function windowFocused(): boolean {
  return typeof document === "undefined" || (document.hasFocus() && document.visibilityState !== "hidden");
}

/** A macOS notification is read in a glance, so each line has one job: who
 *  wants what (title), which conversation (subtitle), and the thing itself
 *  (body) — the bare command, not the card's sentence around it. */
export function macNotice(
  kind: "permission" | "question" | "diff",
  provider: string | undefined,
  conversation: string,
  summary: string | undefined,
  outside: boolean,
): { title: string; subtitle: string; body: string } {
  const agent = provider && isDelegateId(provider) ? delegateLabel(provider) : "Kit";
  const title = kind === "permission"
    ? `${agent} needs your approval`
    : kind === "question" ? `${agent} has a question` : `${agent} has an edit to review`;
  const subtitle = clip(conversation.split("\n")[0], 60);
  let body = kind === "permission" ? commandLine(summary ?? "") : (summary ?? "").replace(/\s+/g, " ").trim();
  if (outside) body = body ? `${body}${GAP}outside its folder` : "Outside its folder";
  return { title, subtitle, body: clip(body, 140) };
}

/** The command a permission card is about, as it would be typed: the card's
 *  wording ("The agent asks to run Bash …", "› …", "tool: $ …") and leading
 *  `cd <dir> &&` hops dropped, only its first line, and the folder it runs in
 *  said once at the end, by its last three parts, when it moved there. */
export function commandLine(summary: string): string {
  let text = summary.trim()
    .replace(/^The agent asks to run (Bash )?/, "")
    .replace(/^› /, "")
    .replace(/^[\w.-]+: \$ /, "");
  text = text.split("\n")[0].trim();
  let dir: string | undefined;
  for (let hop = text.match(/^cd\s+("[^"]+"|'[^']+'|\S+)\s*&&\s*/); hop; hop = text.match(/^cd\s+("[^"]+"|'[^']+'|\S+)\s*&&\s*/)) {
    dir = hop[1].replace(/^["']|["']$/g, "");
    text = text.slice(hop[0].length);
  }
  // The tail of the path, enough to tell one checkout from another
  // (KIDE-scope/src-tauri/src), never the home-folder prefix.
  const where = dir?.replace(/\/+$/, "").split("/").filter(Boolean).slice(-3).join("/");
  return where ? `${text}${GAP}in ${where}` : text;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** What a transcript says its run is asking right now, if anything — a
 *  permission card, a question, or an edit waiting for review. */
export function attentionFromEvents(runId: string, events: readonly AgentEvent[]): RunAttention | null {
  const { permission, question, diff } = pendingGatesFromEvents(events);
  if (permission) {
    const paths = (permission.input as { externalPaths?: unknown } | null)?.externalPaths;
    const externalPaths = Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string") : [];
    return { runId, state: "asking", kind: "permission", requestId: permission.id, summary: permission.summary, externalPaths };
  }
  if (question) return { runId, state: "asking", kind: "question", requestId: question.requestId, summary: question.question };
  if (diff) return { runId, state: "asking", kind: "diff", requestId: diff.id, summary: `${diff.isCreate ? "Create" : "Edit"} ${diff.path}` };
  return null;
}

/** A run that was already asking before this webview loaded (the window was
 *  reopened, the page reloaded) sent its `run:attention` to nobody. Ask Rust
 *  whether it is parked, and if so read what on from its transcript. */
async function recoverRunAttention(runId: string): Promise<void> {
  const parked = async () => {
    const status = await getAgentRunStatus(runId).catch(() => null);
    return status === "waiting_for_permission" || status === "waiting_for_diff";
  };
  if (!(await parked())) return;
  const events = await readAgentRunEvents(runId).catch(() => null);
  const attention = events && attentionFromEvents(runId, events);
  // Answered while we read: the live `clear` already went by, so check again
  // rather than raise a card nobody is waiting on.
  if (attention && (await parked())) applyRunAttention(attention);
}

/** Start the app-wide watcher. One, at the App root (ToastHost). */
export function watchRunAttention(): () => void {
  let unlisten: (() => void) | null = null;
  let stopped = false;
  // An outcome arrives just before its run leaves the live set.
  const failed = new Set<string>();
  const stopOutcomes = subscribeRunOutcomes((id, outcome) => {
    if (outcome === "failure") failed.add(id);
    else failed.delete(id);
    if (!isOnScreen(id)) playSound(outcome);
  });
  void listen<RunAttention>("run:attention", (e) => applyRunAttention(e.payload)).then((fn) => {
    if (stopped) fn();
    else unlisten = fn;
  });
  // Each run confirmed live is checked once for a request it made before we
  // were listening; after that the live events carry it.
  const checked = new Set<string>();
  const sweep = () => {
    const live = getRunningConversationIds();
    // A run that left the live set while no panel showed its conversation
    // finished without you: the rail says so until you open it. Shown in a
    // panel counts as seen even while the window is behind another app —
    // the conversation is right there when you come back, and a dot on the
    // row you are reading would ask you to leave it and return to clear it.
    for (const id of checked) {
      if (live.has(id)) continue;
      checked.delete(id);
      const end = failed.delete(id) ? "failed" : "finished";
      if (!onScreen.has(id)) setUnseenEnd(id, end);
    }
    for (const id of live) {
      if (checked.has(id)) continue;
      checked.add(id);
      void recoverRunAttention(id);
    }
  };
  const stopSweep = subscribeRunningConversations(sweep);
  sweep();
  // Coming back to the window settles what is on screen: anything marked
  // finished that a panel is showing has now been seen.
  const seen = () => { for (const id of onScreen.keys()) setUnseenEnd(id, undefined); };
  const onVisibility = () => { if (document.visibilityState === "visible") seen(); };
  if (typeof window !== "undefined") window.addEventListener("focus", seen);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  return () => {
    stopped = true;
    unlisten?.();
    stopSweep();
    stopOutcomes();
    if (typeof window !== "undefined") window.removeEventListener("focus", seen);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
  };
}

/** Test seam. */
export function resetRunAttention(): void {
  waiting.clear();
  onScreen.clear();
  toastFor.clear();
  notifiedFor.clear();
  unseenEnds = new Map();
  publish();
}
