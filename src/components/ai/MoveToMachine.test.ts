import { afterEach, describe, expect, it, vi } from "vitest";
import { moveBlockedReason, projectStageText, runConversationMove } from "./MoveToMachine";
import * as machines from "../../ipc/machines";
import * as choices from "../../machineChoice";
import type { MachineStatus } from "../../ipc/machines";

function status(setup: Partial<MachineStatus["setup"]>, ready = true): MachineStatus {
  return { ready, caption: ready ? "Ready" : "Install the Run host", setup: { ...setup } } as MachineStatus;
}

describe("moveBlockedReason", () => {
  it("waits for a check and reports a failed one", () => {
    expect(moveBlockedReason(null, null, "claude-code")).toBe("Checking the connection…");
    expect(moveBlockedReason(null, "Timed out", "claude-code")).toBe("Timed out");
    expect(moveBlockedReason(status({}, false), null, "claude-code")).toBe("Install the Run host");
  });

  it("needs the conversation's own agent installed and signed in there", () => {
    expect(moveBlockedReason(status({ agents: [{ id: "claude-code", version: "2.1", signedIn: true }] }), null, "claude-code")).toBeNull();
    expect(moveBlockedReason(status({ agents: [{ id: "claude-code", version: "2.1", signedIn: false }] }), null, "claude-code")).toMatch(/isn't signed in/);
    expect(moveBlockedReason(status({ agents: [{ id: "codex", version: null, signedIn: false }] }), null, "codex")).toMatch(/isn't installed/);
    expect(moveBlockedReason(status({ agents: [{ id: "codex", version: "1", signedIn: true }] }), null, "claude-code")).toMatch(/can't run there yet/);
    expect(moveBlockedReason(status({}), null, "claude-code")).toMatch(/can't run there yet/);
  });

  it("needs Kit's API key on the machine", () => {
    expect(moveBlockedReason(status({ apiKeys: ["openrouter"] }), null, "openrouter")).toBeNull();
    expect(moveBlockedReason(status({ apiKeys: [] }), null, "anthropic")).toMatch(/^Authorize a/);
  });

  it("lets a machine that only lacks the project through, still checking the agent", () => {
    const missing = { ...status({ agents: [{ id: "claude-code", version: "2.1", signedIn: true }] }, false), projectOnly: true };
    expect(moveBlockedReason(missing, null, "claude-code")).toBeNull();
    expect(moveBlockedReason({ ...missing, setup: { agents: [] } } as unknown as MachineStatus, null, "claude-code")).toMatch(/can't run there yet/);
  });
});

describe("projectStageText", () => {
  it("names each step of putting the project on the machine", () => {
    expect(projectStageText("folder", "klide-vps")).toBe("Setting up klide-vps…");
    expect(projectStageText("copy", "klide-vps")).toBe("Copying the project…");
    expect(projectStageText("checkout", "klide-vps")).toBe("Checking out the project…");
  });
});

describe("General move dispatch", () => {
  afterEach(() => vi.restoreAllMocks());

  it("leaves an empty checkout to the verified Rust move, even on a fresh machine", async () => {
    const root = "/isolated";
    const choice = { id: "box", host: "vps", checkout: null, root, provider: "hermes", model: "default", account: undefined };
    const prepare = vi.spyOn(machines, "prepareMachineProject").mockResolvedValue(undefined);
    vi.spyOn(machines, "machinesList").mockResolvedValue([]);
    vi.spyOn(choices, "verifyMachineChoice").mockResolvedValue({ ...status({}, false), projectOnly: true });
    const send = vi.spyOn(machines, "moveConversationToMachine").mockResolvedValue(undefined);
    await runConversationMove("external-hermes-one", choice, root, {
      host: "vps", checkout: null, provider: "hermes", session: "one", general: { cwd: "/Users/me", needsCheckout: false },
    }, { onStep: vi.fn() });
    expect(prepare).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith("external-hermes-one", "box", root, expect.objectContaining({
      general: { cwd: "/Users/me", needsCheckout: true },
    }));
  });
});
