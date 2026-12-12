import { describe, expect, it } from "vitest";
import { moveBlockedReason, projectStageText } from "./MoveToMachine";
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
