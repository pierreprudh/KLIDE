import { beforeEach, describe, expect, it, vi } from "vitest";
import { memoryStorage } from "./testStorage";
import type { ToastOptions } from "./toast";

const pushToast = vi.fn<(message: string, opts?: ToastOptions) => number>(() => 1);
vi.mock("./toast", () => ({ pushToast: (message: string, opts?: ToastOptions) => pushToast(message, opts) }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string) => command === "agent_conversation_placements" ? {} : { runId: "started" }),
  Channel: class { onmessage?: (event: unknown) => void },
}));

const ROOT = "/src/app";
const BOX = { id: "klide-box", label: "klide-box" };

async function fresh() {
  vi.resetModules();
  vi.stubGlobal("localStorage", memoryStorage());
  const machines = await import("./conversationMachines");
  const { createStageFallback } = await import("./startStageFallback");
  machines.setStartStageMachine(BOX.id, ROOT);
  return { machines, fallback: createStageFallback() };
}

describe("a new conversation's fallback to This Mac", () => {
  beforeEach(() => pushToast.mockClear());

  it("falls back once, says so once, and keeps the machine remembered", async () => {
    const { machines, fallback } = await fresh();
    fallback.unreachable(BOX);
    expect(machines.startStageMachine()).toBeNull();
    expect(machines.rememberedStartMachine(ROOT)).toBe(BOX.id);
    expect(fallback.from()).toBe(BOX.id);
    expect(pushToast).toHaveBeenCalledTimes(1);
    expect(pushToast.mock.calls[0][0]).toBe("klide-box isn't answering — this conversation will run on This Mac");
    // The retry probe fails again (and passes through "checking" on the way): no second toast.
    fallback.unreachable(BOX);
    fallback.unreachable(BOX);
    expect(pushToast).toHaveBeenCalledTimes(1);
  });

  it("waits for the machine when asked, and never falls back again while it waits", async () => {
    const { machines, fallback } = await fresh();
    fallback.unreachable(BOX);
    const wait = pushToast.mock.calls[0][1]?.action;
    expect(wait?.label).toBe("Wait for klide-box");
    wait!.run();
    expect(machines.startStageMachine()).toBe(BOX.id);
    expect(fallback.from()).toBeNull();
    fallback.unreachable(BOX);
    expect(machines.startStageMachine()).toBe(BOX.id);
    expect(pushToast).toHaveBeenCalledTimes(1);
  });

  it("a wait offered before the person picked This Mac does nothing", async () => {
    const { machines, fallback } = await fresh();
    fallback.unreachable(BOX);
    const wait = pushToast.mock.calls[0][1]!.action!;
    fallback.reset();
    machines.setStartStageMachine(null, ROOT);
    wait.run();
    expect(machines.startStageMachine()).toBeNull();
  });

  it("switches back when the machine answers, and announces a later outage again", async () => {
    const { machines, fallback } = await fresh();
    fallback.unreachable(BOX);
    fallback.answered(BOX);
    expect(machines.startStageMachine()).toBe(BOX.id);
    expect(pushToast.mock.calls[1][0]).toBe("klide-box is back");
    fallback.unreachable(BOX);
    expect(machines.startStageMachine()).toBeNull();
    expect(pushToast).toHaveBeenCalledTimes(3);
  });

  it("does not switch back over the person's own pick", async () => {
    const { machines, fallback } = await fresh();
    fallback.unreachable(BOX);
    machines.setStartStageMachine("other-box", ROOT);
    fallback.answered(BOX);
    expect(machines.startStageMachine()).toBe("other-box");
  });
});

describe("a conversation that already started on a machine", () => {
  beforeEach(() => pushToast.mockClear());

  it("never moves to This Mac when the machine stops answering", async () => {
    const { machines, fallback } = await fresh();
    // Its first start never reached the machine, so Rust hasn't placed it yet.
    machines.requestConversationMachine("started", BOX.id);
    // The stage falls back for the next new conversation…
    fallback.unreachable(BOX);
    expect(machines.startStageMachine()).toBeNull();
    // …but the started one keeps its machine, and its next turn is sent there.
    expect(machines.conversationMachine("started")).toBe(BOX.id);
    const { invoke } = await import("@tauri-apps/api/core");
    const { startAgentRun } = await import("./agent/client");
    await startAgentRun({ runId: "started", workspaceRoot: ROOT, mode: "goal", provider: "claude-code", model: "default", text: "next", attachments: [] }, () => {});
    expect(invoke).toHaveBeenCalledWith("agent_start_run", expect.objectContaining({ machineId: BOX.id }));
  });
});
