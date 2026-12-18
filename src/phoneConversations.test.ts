import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "./agent/types";

const started = vi.fn();
const listed = vi.fn();
const events = vi.fn();
vi.mock("./ipc/companion", () => ({ companionStarted: () => started(), companionStartedListed: (id: string) => listed(id) }));
vi.mock("./agent/client", () => ({ readAgentRunEvents: (id: string) => events(id) }));

import { memoryStorage } from "./testStorage";
import { listPhoneConversations } from "./phoneConversations";
import { loadConversations, persistConversation, resetConversationStoreForTests } from "./components/ai/storedConversations";
import type { Conversation } from "./components/ai/types";

const note = { id: "p1", workspaceRoot: "/Users/me/Code/KIDE", provider: "claude-code", model: "sonnet" };
const turn: AgentEvent[] = [
  { type: "run_started", runId: "p1", cwd: "/Users/me/Code/KIDE", mode: "goal", provider: "claude-code", model: "sonnet", ts: 1 },
  { type: "user_message", runId: "p1", text: "Tighten the pairing sheet", ts: 2 } as AgentEvent,
];

describe("conversations started from the phone", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", memoryStorage());
    vi.stubGlobal("window", new EventTarget());
    resetConversationStoreForTests();
    vi.clearAllMocks();
    started.mockResolvedValue([note]);
    listed.mockResolvedValue(undefined);
  });

  it("files a written conversation under its project and model, then clears its note", async () => {
    events.mockResolvedValue(turn);
    await listPhoneConversations();
    const [saved] = loadConversations<Conversation>();
    expect(saved).toMatchObject({ id: "p1", title: "Tighten the pairing sheet", provider: "claude-code", model: "sonnet", cwd: "/Users/me/Code/KIDE" });
    expect(listed).toHaveBeenCalledWith("p1");
  });

  it("waits for a conversation whose first turn is not written yet", async () => {
    events.mockResolvedValue([]);
    await listPhoneConversations();
    expect(loadConversations<Conversation>()).toHaveLength(0);
    expect(listed).not.toHaveBeenCalled();
  });

  it("never refiles one the sidebar already holds", async () => {
    persistConversation({ id: "p1", title: "Renamed", msgs: [], updatedAt: 5 });
    await listPhoneConversations();
    expect(events).not.toHaveBeenCalled();
    expect(loadConversations<Conversation>()[0].title).toBe("Renamed");
    expect(listed).toHaveBeenCalledWith("p1");
  });
});
