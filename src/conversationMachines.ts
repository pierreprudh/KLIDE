// Where a conversation runs — this Mac (no entry) or a Remote machine's id.
//
// A cache. Rust owns placement (`agent/placement.rs`); this store mirrors
// `agent_conversation_placements` so the rail and panel can read it
// synchronously, and is reconciled from Rust on first use and after every
// start, move and bring-back — whatever their IPC reply said. Two kinds of
// entry Rust doesn't know about stay here deliberately:
// - a legacy tmux placement (a bare string): Rust never bound those; they keep
//   their terminal attachment and only ever leave by deleting the conversation.
// - a request (`requested: true`): the first message asked for a Machine and
//   Rust hasn't placed it yet. It is what `agent_start_run` is sent; once Rust
//   has the binding the entry is confirmed, and a confirmed entry Rust no
//   longer has (brought back, or a move that never published) is dropped.
// A separate store rather than a field on the stored Conversation, for the
// reason `pinnedConversations.ts` gives — the panel persists a conversation
// whole on every snapshot.

import { useSyncExternalStore } from "react";
import { conversationPlacements } from "./ipc/placement";

const KEY = "klide.conversationMachines";
type Native = { machineId: string; transport: "native"; requested?: true };
type Placement = string | Native;

function isNative(value: unknown): value is Native {
  return !!value && typeof value === "object" && "machineId" in value && typeof value.machineId === "string" &&
    "transport" in value && value.transport === "native";
}

function read(): Record<string, Placement> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, Placement] => typeof e[1] === "string" || isNative(e[1])));
  } catch {
    return {};
  }
}

function write(map: Record<string, Placement>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(map));
  } catch {
    /* storage full / unavailable */
  }
}

const listeners = new Set<() => void>();

function announce(): void {
  for (const listener of listeners) listener();
}

/** The Remote machine id a conversation runs on, or null for this Mac. */
export function conversationMachine(conversationId: string | null | undefined): string | null {
  if (!conversationId) return null;
  const placement = read()[conversationId];
  return typeof placement === "string" ? placement : placement?.machineId ?? null;
}

/** Legacy string entries keep their tmux session; new placements are native. */
export function conversationMachineIsNative(conversationId: string): boolean {
  return isNative(read()[conversationId]);
}

/** The Machine a first message asked for that Rust hasn't placed yet — what a
 *  start sends as `machineId`. Placed and legacy conversations send null:
 *  Rust already knows where they run, or never runs them. */
export function requestedConversationMachine(conversationId: string | null | undefined): string | null {
  if (!conversationId) return null;
  const placement = read()[conversationId];
  return isNative(placement) && placement.requested ? placement.machineId : null;
}

/** A first message for `machineId`: shown at once, placed by Rust on start. */
export function requestConversationMachine(conversationId: string, machineId: string): void {
  const map = read();
  if (map[conversationId]) return;
  map[conversationId] = { machineId, transport: "native", requested: true };
  write(map);
  announce();
}

/** Drop a request Rust never placed (its start failed before the binding). */
export function cancelConversationMachineRequest(conversationId: string): void {
  const map = read();
  const placement = map[conversationId];
  if (!isNative(placement) || !placement.requested) return;
  delete map[conversationId];
  write(map);
  announce();
}

/** Reconcile the cache with Rust's placements (id → Machine id). */
export function applyConversationPlacements(placed: Record<string, string>): void {
  const map = read();
  const next: Record<string, Placement> = {};
  for (const [id, placement] of Object.entries(map)) {
    if (placed[id]) continue;
    // Legacy tmux and still-unplaced requests are the UI's own.
    if (typeof placement === "string" || placement.requested) next[id] = placement;
  }
  for (const [id, machineId] of Object.entries(placed)) {
    if (typeof machineId === "string" && machineId) next[id] = { machineId, transport: "native" };
  }
  if (JSON.stringify(next) === JSON.stringify(map)) return;
  write(next);
  announce();
}

let refreshing: Promise<void> | null = null;
let again = false;

/** Ask Rust where every conversation runs and reconcile. Never rejects: an
 *  unanswered refresh leaves the cache as it was. */
export function refreshConversationMachines(): Promise<void> {
  if (refreshing) {
    // The one in flight may have been answered before this change.
    again = true;
    return refreshing;
  }
  refreshing = (async () => {
    do {
      again = false;
      try {
        applyConversationPlacements(await conversationPlacements());
      } catch {
        /* Rust unavailable: keep the cache */
      }
    } while (again);
    refreshing = null;
  })();
  return refreshing;
}

let hydrated = false;

export function subscribeConversationMachines(listener: () => void): () => void {
  listeners.add(listener);
  // The first reader hydrates the cache from Rust.
  if (!hydrated) {
    hydrated = true;
    void refreshConversationMachines();
  }
  return () => listeners.delete(listener);
}

export function useConversationMachine(conversationId: string): string | null {
  return useSyncExternalStore(
    subscribeConversationMachines,
    () => conversationMachine(conversationId),
    () => null,
  );
}

// ── The start stage's choice ────────────────────────────────────────────────
// What the Focus start composer shows before a conversation exists, remembered
// per project like the Claude and Codex apps remember their environment: open a
// project you last ran on klide-box and the start stage is already there. App
// reads it once, when the first message is sent, and hands it to the panel as
// `hostMachine`.

const START_KEY = "klide.startMachineByProject";

function readStart(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(START_KEY) || "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}

let startMachine: string | null = null;
const startListeners = new Set<() => void>();

function announceStart(): void {
  for (const listener of startListeners) listener();
}

export function startStageMachine(): string | null {
  return startMachine;
}

/** The Machine this project last started on; null is this Mac. */
export function rememberedStartMachine(workspaceRoot: string | null): string | null {
  return workspaceRoot ? readStart()[workspaceRoot] ?? null : null;
}

/** Show `workspaceRoot`'s remembered Machine on the start stage. */
export function restoreStartStageMachine(workspaceRoot: string | null): void {
  const next = rememberedStartMachine(workspaceRoot);
  if (startMachine === next) return;
  startMachine = next;
  announceStart();
}

/** A pick on the start stage — shown now and remembered for the project. */
export function setStartStageMachine(machineId: string | null, workspaceRoot?: string | null): void {
  if (workspaceRoot) {
    const map = readStart();
    if (machineId) map[workspaceRoot] = machineId;
    else delete map[workspaceRoot];
    try {
      localStorage.setItem(START_KEY, JSON.stringify(map));
    } catch {
      /* storage full / unavailable */
    }
  }
  if (startMachine === machineId) return;
  startMachine = machineId;
  announceStart();
}

export function subscribeStartStageMachine(listener: () => void): () => void {
  startListeners.add(listener);
  return () => startListeners.delete(listener);
}
