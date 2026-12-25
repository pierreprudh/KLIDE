import { describe, expect, it } from "vitest";
import cases from "./past.cases.json";
import { rewindFor, standingEvents, standingIndexes } from "./past";
import type { AgentEvent, RemovedMessage } from "./types";

/** `user:<id>[:<text>]`, `compact:<kept>`, `rewind:<id>[:<kept>]`; an event's
 *  time is its place. `past.rs` reads the same notation. */
function eventOf(token: string, ts: number): AgentEvent {
  const [kind, id = "", rest] = token.split(":");
  const base = { runId: "r", ts };
  switch (kind) {
    case "start": return { type: "run_started", cwd: null, mode: "chat", provider: "openai", model: "m", ...base } as AgentEvent;
    case "injected": return { type: "context_injected", role: "system", content: "c", ...base };
    case "title": return { type: "conversation_titled", title: "t", ...base };
    case "user": return { type: "user_message", messageId: id, text: rest ?? id, attachments: [], ...base };
    case "answer": return { type: "assistant_message", messageId: `m${ts}`, content: [{ type: "text", text: `answer ${ts}` }], ...base } as AgentEvent;
    case "done": return { type: "run_result", result: { status: "done" }, ...base } as AgentEvent;
    case "compact": return { type: "context_compacted", summary: `notes ${ts}`, kept: Number(id), ...base };
    case "rewind": return { type: "conversation_rewound", messageId: id, ...(rest ? { kept: Number(rest) } : {}), ...base };
    default: throw new Error(token);
  }
}
const eventsOf = (tokens: string[]) => tokens.map(eventOf);

describe("a Conversation's past", () => {
  it.each(cases.standing)("$name", ({ events, stands }) => {
    expect(standingIndexes(eventsOf(events))).toEqual(stands);
  });

  it.each(cases.rewind)("rewind: $name", ({ events, removed, rewind }) => {
    const found = rewindFor(eventsOf(events), removed as RemovedMessage[]);
    expect(found && ["rewind", found.messageId, ...(found.kept === undefined ? [] : [found.kept])].join(":")).toBe(rewind);
  });

  it("is the Transcript itself until something is removed", () => {
    const events = eventsOf(["start", "user:a", "done"]);
    expect(standingEvents(events)).toBe(events);
    expect(standingEvents(events, [{ messageId: "never-sent", removedAt: 9 }])).toBe(events);
    expect(standingEvents(events, [{ messageId: "a", removedAt: 9 }])).toEqual([]);
  });
});
