import { beforeEach, describe, expect, it, vi } from "vitest";
import { memoryStorage } from "./testStorage";

const placements = vi.fn<() => Promise<Record<string, string>>>(async () => ({}));
vi.mock("./ipc/placement", () => ({ conversationPlacements: () => placements() }));

async function fresh() {
  vi.resetModules();
  vi.stubGlobal("localStorage", memoryStorage());
  return import("./conversationMachines");
}

describe("where a conversation runs", () => {
  beforeEach(() => { vi.unstubAllGlobals(); placements.mockReset(); placements.mockResolvedValue({}); });

  it("a first message's machine is requested until Rust places it", async () => {
    const m = await fresh();
    expect(m.conversationMachine("c1")).toBeNull();
    m.requestConversationMachine("c1", "klide-box");
    expect(m.conversationMachine("c1")).toBe("klide-box");
    expect(m.conversationMachineIsNative("c1")).toBe(true);
    expect(m.requestedConversationMachine("c1")).toBe("klide-box");
    // Rust hasn't placed it yet (a start that failed before the binding): kept.
    m.applyConversationPlacements({});
    expect(m.requestedConversationMachine("c1")).toBe("klide-box");
    // Placed: confirmed, and no longer sent with a start.
    m.applyConversationPlacements({ c1: "klide-box" });
    expect(m.conversationMachine("c1")).toBe("klide-box");
    expect(m.requestedConversationMachine("c1")).toBeNull();
  });

  it("follows Rust when a move or bring-back reply was lost", async () => {
    const m = await fresh();
    // Moved in Rust, the UI never heard: it learns the machine.
    m.applyConversationPlacements({ moved: "klide-box" });
    expect(m.conversationMachine("moved")).toBe("klide-box");
    expect(m.conversationMachineIsNative("moved")).toBe(true);
    // Brought back in Rust, the UI never heard: it runs here again.
    m.applyConversationPlacements({});
    expect(m.conversationMachine("moved")).toBeNull();
  });

  it("a cancelled request runs here; a placed conversation can't be cancelled", async () => {
    const m = await fresh();
    m.requestConversationMachine("c1", "klide-box");
    m.cancelConversationMachineRequest("c1");
    expect(m.conversationMachine("c1")).toBeNull();
    m.applyConversationPlacements({ c2: "klide-box" });
    m.cancelConversationMachineRequest("c2");
    expect(m.conversationMachine("c2")).toBe("klide-box");
  });

  it("hydrates from Rust on first subscribe and tells subscribers", async () => {
    placements.mockResolvedValue({ remote: "klide-box" });
    const m = await fresh();
    const seen: Array<string | null> = [];
    m.subscribeConversationMachines(() => seen.push(m.conversationMachine("remote")));
    await m.refreshConversationMachines();
    expect(seen).toEqual(["klide-box"]);
    // An unanswered refresh keeps the cache.
    placements.mockRejectedValue(new Error("no app"));
    await m.refreshConversationMachines();
    expect(m.conversationMachine("remote")).toBe("klide-box");
  });

  it("keeps existing tmux placements on the terminal path", async () => {
    const m = await fresh();
    localStorage.setItem("klide.conversationMachines", JSON.stringify({ old: "klide-box" }));
    expect(m.conversationMachine("old")).toBe("klide-box");
    expect(m.conversationMachineIsNative("old")).toBe(false);
    // Rust never bound tmux conversations: reconciling keeps them, unsent.
    m.applyConversationPlacements({});
    m.requestConversationMachine("old", "klide-box");
    expect(m.conversationMachineIsNative("old")).toBe(false);
    expect(m.requestedConversationMachine("old")).toBeNull();
  });

  it("each project remembers the machine it last started on", async () => {
    const m = await fresh();
    m.setStartStageMachine("klide-box", "/src/app");
    m.setStartStageMachine(null, "/src/other");
    m.restoreStartStageMachine("/src/other");
    expect(m.startStageMachine()).toBeNull();
    m.restoreStartStageMachine("/src/app");
    expect(m.startStageMachine()).toBe("klide-box");
  });

  it("picking this Mac forgets the project's machine", async () => {
    const m = await fresh();
    m.setStartStageMachine("klide-box", "/src/app");
    m.setStartStageMachine(null, "/src/app");
    expect(m.rememberedStartMachine("/src/app")).toBeNull();
  });

  it("tells subscribers when the start stage changes", async () => {
    const m = await fresh();
    const seen: Array<string | null> = [];
    m.subscribeStartStageMachine(() => seen.push(m.startStageMachine()));
    m.setStartStageMachine("klide-box", "/src/app");
    m.restoreStartStageMachine("/src/none");
    expect(seen).toEqual(["klide-box", null]);
  });
});
