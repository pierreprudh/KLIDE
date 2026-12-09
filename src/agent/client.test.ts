import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { memoryStorage } from "../testStorage";
import { listen } from "@tauri-apps/api/event";
import { reattachAgentRun, startAgentRun } from "./client";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  Channel: class { onmessage?: (event: unknown) => void },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

beforeEach(() => { vi.stubGlobal("localStorage", memoryStorage()); vi.mocked(invoke).mockResolvedValue({ runId: "retry-run" }); });

it.each([true, undefined])("preserves explicit retry intent through IPC: %s", async (retry) => {
  await startAgentRun({
    runId: "retry-run", workspaceRoot: "/tmp/test", mode: "goal",
    provider: "codex", model: "test-model", text: "", attachments: [], retry,
  }, () => {});
  expect(invoke).toHaveBeenLastCalledWith("agent_start_run", expect.objectContaining({
    request: expect.objectContaining({ initialText: "", retry }),
  }));
});

it("sends a first message's requested machine, then learns Rust's placement", async () => {
  const machines = await import("../conversationMachines");
  machines.requestConversationMachine("remote-run", "box");
  vi.mocked(invoke).mockImplementation(async (command) => command === "agent_conversation_placements" ? { "remote-run": "box" } : { runId: "remote-run" });
  await startAgentRun({ runId: "remote-run", workspaceRoot: "/tmp/project", mode: "goal", provider: "claude-code", model: "default", text: "do work", attachments: [] }, () => {});
  expect(invoke).toHaveBeenCalledWith("agent_start_run", expect.objectContaining({ machineId: "box" }));
  await machines.refreshConversationMachines();
  expect(machines.requestedConversationMachine("remote-run")).toBeNull();
  // Placed: the next turn goes where Rust's binding says, no machine sent.
  await startAgentRun({ runId: "remote-run", workspaceRoot: "/tmp/project", mode: "goal", provider: "claude-code", model: "default", text: "more", attachments: [] }, () => {});
  expect(invoke).toHaveBeenLastCalledWith("agent_start_run", expect.objectContaining({ machineId: null }));
});

it("unregisters a reattached run's listener once, however often it is detached", async () => {
  // Tauri's own unlisten rejects on a second call; it must never reach the page.
  let calls = 0;
  const unlisten = vi.fn(() => (++calls > 1 ? Promise.reject(new TypeError("listeners[eventId] is undefined")) : Promise.resolve()));
  vi.mocked(listen).mockResolvedValue(unlisten as never);
  const attached = await reattachAgentRun("run-1", 0, () => {});
  attached.detach();
  attached.detach();
  await attached.done;
  expect(unlisten).toHaveBeenCalledTimes(1);
});

it("handles an unregister the plugin refuses instead of leaving it unhandled", async () => {
  const refused = Promise.reject(new TypeError("gone"));
  const handled = vi.spyOn(refused, "catch");
  vi.mocked(listen).mockResolvedValue((() => refused) as never);
  const attached = await reattachAgentRun("run-2", 0, () => {});
  expect(() => attached.detach()).not.toThrow();
  expect(handled).toHaveBeenCalledTimes(1);
});
