import { beforeEach, describe, expect, it, vi } from "vitest";
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
import machinesRs from "../../src-tauri/src/machines.rs?raw";
import { isRemoteProvider, REMOTE_AGENTS, machineSave, machineRemove, subscribeMachines } from "./machines";

describe("machine configuration updates", () => {
  beforeEach(() => invoke.mockReset());
  it("refreshes subscribers after a durable save or removal", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeMachines(listener);
    const machine = { id: "server", sshHost: "user@server", checkouts: { "/src/app": "~/code/app" } };
    invoke.mockResolvedValueOnce([machine]).mockResolvedValueOnce([]);
    expect(await machineSave(machine, true)).toEqual([machine]);
    expect(invoke).toHaveBeenCalledWith("machine_save", { machine, creating: true });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(await machineRemove("server")).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
  it("keeps the picker unchanged when persistence fails", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeMachines(listener);
    invoke.mockRejectedValueOnce(new Error("Invalid machine store"));
    await expect(machineSave({ id: "server", sshHost: "server" }, true)).rejects.toThrow("Invalid machine store");
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });
  it("runs its CLI agents or Kit on a hosted API remotely, never a local server or another CLI", () => {
    expect(isRemoteProvider("claude-code")).toBe(true);
    expect(isRemoteProvider("opencode")).toBe(true);
    expect(isRemoteProvider("deepseek")).toBe(true);
    expect(isRemoteProvider("openrouter")).toBe(true);
    expect(isRemoteProvider("ollama")).toBe(false);
    expect(isRemoteProvider("codex")).toBe(true);
    expect(isRemoteProvider("vibe")).toBe(true);
    expect(isRemoteProvider("amp")).toBe(false);
    expect(isRemoteProvider("azure")).toBe(false);
    expect(isRemoteProvider("google-vertex")).toBe(false);
  });
  it("lists the same CLI agents as Rust machines::REMOTE_AGENTS", () => {
    const rust = machinesRs;
    const listed = /pub const REMOTE_AGENTS: &\[&str\] = &\[([^\]]*)\]/.exec(rust)![1].match(/"([^"]+)"/g)!.map((id) => id.slice(1, -1));
    expect([...REMOTE_AGENTS].sort()).toEqual(listed.sort());
  });
});
