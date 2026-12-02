import { describe, expect, it } from "vitest";
import { moveBlockedReason } from "./MoveToMachine";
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
});
