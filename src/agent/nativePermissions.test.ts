import { describe, expect, it } from "vitest";
import { DELEGATES } from "../delegates";
import { KLIDE_FULL_AUTO, launchPermissions, nativePermissionMode, nativePermissionModes, normalizeNativePermissions } from "./nativePermissions";
import { toStartRunRequest } from "./client";
import type { StartAgentRunInput } from "./types";

describe("native agent permissions", () => {
  it("offers a default for each built-in agent and no native modes for model endpoints", () => {
    for (const agent of DELEGATES) expect(nativePermissionModes(agent.id)[0].id).toBe("");
    for (const provider of ["openai", "ollama", "auto", "cli:custom"]) expect(nativePermissionModes(provider)).toEqual([]);
  });
  it("keeps provider-specific authority from crossing to another agent", () => {
    expect(nativePermissionMode("claude-code", "bypassPermissions")).toBe("bypassPermissions");
    expect(nativePermissionMode("codex", "bypassPermissions")).toBeUndefined();
    expect(nativePermissionMode("codex", "auto-review")).toBe("auto-review");
    expect(nativePermissionMode("amp", "full-access")).toBeUndefined();
  });
  it("carries the native selection through the run request", () => {
    const input = { provider: "codex", model: "default", mode: "goal", text: "test", workspaceRoot: null, attachments: [], nativePermissionMode: "auto-review" } satisfies StartAgentRunInput;
    expect(toStartRunRequest(input).nativePermissionMode).toBe("auto-review");
    expect(toStartRunRequest({ ...input, nativePermissionMode: undefined }).nativePermissionMode).toBeUndefined();
  });
  it("offers KLIDE's full auto to Claude Code only, saved like a native mode", () => {
    const ids = nativePermissionModes("claude-code").map(mode => mode.id);
    expect(ids.indexOf(KLIDE_FULL_AUTO)).toBe(ids.indexOf("acceptEdits") + 1);
    expect(nativePermissionMode("codex", KLIDE_FULL_AUTO)).toBeUndefined();
    expect(normalizeNativePermissions({ "claude-code": KLIDE_FULL_AUTO })).toEqual({ "claude-code": KLIDE_FULL_AUTO });
  });
  it("launches full auto as the default CLI mode with KLIDE answering commands", () => {
    expect(launchPermissions(KLIDE_FULL_AUTO, false)).toEqual({ nativePermissionMode: undefined, autoApproveCommands: true });
    expect(launchPermissions("manual", true)).toEqual({ nativePermissionMode: "manual", autoApproveCommands: false });
    expect(launchPermissions(undefined, true)).toEqual({ nativePermissionMode: undefined, autoApproveCommands: true });
    expect(launchPermissions(undefined, false)).toEqual({ nativePermissionMode: undefined, autoApproveCommands: false });
  });
});
