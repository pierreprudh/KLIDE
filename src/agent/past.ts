// What a Conversation's past is after a person changed it — the panel's side.
//
// Retry, Edit and Delete remove a message and what followed. The Transcript
// keeps all of it and gains one `conversation_rewound`; this reads what is
// left. Rust (`agent/past.rs`) is the authority: it writes the event and
// replays from the same reading. `past.cases.json` holds the two to one answer.

import type { AgentEvent, RemovedMessage } from "./types";

type Rewound = Extract<AgentEvent, { type: "conversation_rewound" }>;

/** How far a machine's clock may run behind the Mac's. */
const CLOCK_SKEW_MS = 120_000;

/** What the loop records ahead of a message, and removes with it. */
const OPENING: ReadonlySet<AgentEvent["type"]> = new Set([
  "context_snapshot", "context_injected", "route_resolved", "sight_started", "sight_resolved", "conversation_titled",
]);

/** Where each event still in the Conversation sits in `events`, in order. */
export function standingIndexes(events: readonly AgentEvent[]): number[] {
  let past: number[] = [];
  events.forEach((event, index) => {
    if (event.type !== "conversation_rewound") {
      past.push(index);
      return;
    }
    const message = lastWithId(events, past, event.messageId);
    if (message < 0) return;
    // A compaction written after the removed message read it: its notes go
    // too, and the turns they stood for come back as they were.
    const kept = past
      .slice(Math.max(past.length - (event.kept ?? 0), message + 1))
      .filter((i) => events[i].type !== "context_compacted");
    past = [...past.slice(0, turnStart(events, past, message)), ...kept];
  });
  return past;
}

function lastWithId(events: readonly AgentEvent[], past: number[], messageId: string): number {
  for (let at = past.length - 1; at >= 0; at -= 1) {
    const e = events[past[at]];
    if (e.type === "user_message" && e.messageId === messageId) return at;
  }
  return -1;
}

function turnStart(events: readonly AgentEvent[], past: number[], message: number): number {
  let start = message;
  while (start > 0) {
    const type = events[past[start - 1]].type;
    if (type === "run_started") return start - 1;
    if (!OPENING.has(type)) break;
    start -= 1;
  }
  return start;
}

/** The rewind `removed` asks for: before the earliest of them the Transcript
 *  holds. Null when it holds none, or an earlier rewind already took them. */
export function rewindFor(events: readonly AgentEvent[], removed: readonly RemovedMessage[]): Rewound | null {
  if (!removed.length) return null;
  const removedAt = Math.max(...removed.map((m) => m.removedAt));
  const past = standingIndexes(events);
  const found = removed.map((m) => find(events, past, m)).filter((at) => at >= 0);
  if (!found.length) return null;
  const message = Math.min(...found);
  const event = events[past[message]];
  if (event.type !== "user_message") return null;
  // A turn that ran since was not on screen when the message was removed.
  const later = past.findIndex((i, at) => {
    const e = events[i];
    return at > message && e.type === "run_started" && e.ts > removedAt;
  });
  return {
    type: "conversation_rewound",
    runId: event.runId,
    messageId: event.messageId,
    ...(later < 0 ? {} : { kept: past.length - later }),
    ts: removedAt,
  };
}

function find(events: readonly AgentEvent[], past: number[], removed: RemovedMessage): number {
  if (removed.messageId !== undefined) return lastWithId(events, past, removed.messageId);
  // Saved before messages carried their id, so recorded before any rewind:
  // the same words, once they were sent and before they were removed.
  const { text, sentAt, removedAt } = removed;
  if (text === undefined || sentAt === undefined) return -1;
  const first = events.findIndex((e) => e.type === "conversation_rewound");
  const before = first < 0 ? events.length : first;
  let last = -1;
  for (let at = 0; at < past.length; at += 1) {
    const e = events[past[at]];
    if (past[at] >= before || e.type !== "user_message" || e.text !== text) continue;
    if (e.ts < sentAt - CLOCK_SKEW_MS || e.ts > removedAt) continue;
    if (e.ts >= sentAt) return at;
    last = at;
  }
  return last;
}

/** The events still in the Conversation. `removed`: what the person took out
 *  since, that the next turn will record. */
export function standingEvents(events: AgentEvent[], removed: readonly RemovedMessage[] = []): AgentEvent[] {
  const pending = rewindFor(events, removed);
  const all = pending ? [...events, pending] : events;
  if (!all.some((e) => e.type === "conversation_rewound")) return events;
  return standingIndexes(all).map((i) => all[i]);
}
