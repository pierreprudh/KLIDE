import { describe, expect, it } from "vitest";
import cases from "./machineReadiness.cases.json";
import { remoteNeed, remoteRunBlocked } from "./machineReadiness";
import { moveBlockedReason } from "./components/ai/MoveToMachine";
import { buildProviderOptions } from "./components/FocusMode";
import type { MachineStatus } from "./ipc/machines";

type Setup = MachineStatus["setup"];
const routed = (api: string, model: string) => `harness-source:${JSON.stringify({ provider: api, model })}`;

function setup(over: Partial<Setup>): Setup {
  return { connection: "connected", host: "ready", claude: "unknown", project: "ready", ...over } as Setup;
}

describe("remoteNeed agrees with Rust machines::remote_need", () => {
  // The same file drives `remote_need_matches_the_frontend_cases` in machines.rs.
  for (const c of cases as { provider: string; model: string; need: string; api?: string }[]) {
    it(`${c.provider} / ${c.model}`, () => {
      const need = remoteNeed(c.provider, c.model);
      expect(need.kind).toBe(c.need);
      expect("api" in need ? need.api : undefined).toBe(c.api);
    });
  }
});

describe("remoteRunBlocked", () => {
  const signedOut = setup({ agents: [{ id: "claude-code", version: "2.1", signedIn: false }], apiKeys: ["openrouter"] });

  it("waits for a status", () => {
    expect(remoteRunBlocked(null, "claude-code")).toBeNull();
  });

  it("needs a CLI on its login installed and signed in", () => {
    expect(remoteRunBlocked(setup({ agents: [{ id: "claude-code", version: "2.1", signedIn: true }] }), "claude-code")).toBeNull();
    expect(remoteRunBlocked(signedOut, "claude-code")).toEqual({ why: "Claude Code isn't signed in there", fix: "signIn" });
    expect(remoteRunBlocked(setup({ agents: [{ id: "hermes", version: "1", signedIn: false, state: "needsLogin" }] }), "hermes", "default")).toMatchObject({ fix: "signIn", why: expect.stringContaining("no model key") });
    expect(remoteRunBlocked(setup({ agents: [{ id: "codex", version: null, signedIn: false }] }), "codex")?.fix).toBe("install");
    const older = setup({ agents: (["claude-code", "codex", "opencode", "vibe"] as const).map(id => ({ id, version: "2", signedIn: true })) });
    expect(remoteRunBlocked(older, "hermes")?.why).toMatch(/Update the Run host/);
    expect(remoteRunBlocked(setup({ agents: [] }), "vibe")?.why).toMatch(/can't run there yet/);
  });

  it("runs a CLI routed to a key without its login, as Rust admits it", () => {
    expect(remoteRunBlocked(signedOut, "claude-code", routed("openrouter", "anthropic/claude-sonnet-4.5"))).toBeNull();
    expect(remoteRunBlocked(signedOut, "claude-code", routed("deepseek", "deepseek-chat"))?.fix).toBe("key");
    expect(remoteRunBlocked(setup({ agents: [{ id: "claude-code", version: null, signedIn: false }], apiKeys: ["openrouter"] }), "claude-code", routed("openrouter", "x"))?.fix).toBe("install");
  });

  it("needs Kit's key on the machine and refuses what can't run there", () => {
    expect(remoteRunBlocked(setup({ apiKeys: ["deepseek"] }), "deepseek")).toBeNull();
    expect(remoteRunBlocked(setup({ apiKeys: [] }), "deepseek")?.why).toMatch(/^Authorize a .* key for this machine$/);
    expect(remoteRunBlocked(setup({ apiKeys: [] }), "ollama")?.fix).toBe("unsupported");
    expect(remoteRunBlocked(setup({ agents: [{ id: "claude-code", version: "2.1", signedIn: true }] }), "claude-code", routed("ollama", "qwen3"))?.fix).toBe("unsupported");
  });
});

describe("the Focus picker and Move read one rule", () => {
  // The drift this rule closed: Focus offered a signed-out CLI that Move refused.
  const status = { ready: true, caption: "Ready", setup: setup({ agents: [{ id: "claude-code", version: "2.1", signedIn: false }], apiKeys: [] }) } as MachineStatus;
  const row = (model?: string) => buildProviderOptions([], new Set(), () => {}, "klide", new Set(),
    { setup: status.setup, provider: "claude-code", model, onAuthorize: () => {} }).find((o) => o.value === "claude-code");

  it("both refuse a signed-out CLI on its login", () => {
    expect(moveBlockedReason(status, null, "claude-code")).toBe("Claude Code isn't signed in there");
    expect(row()?.dimmed).toBe(true);
    expect(row()?.resolve?.title).toBe("Claude Code isn't signed in there — open Machines");
  });

  it("both accept it routed to a key the machine holds", () => {
    const withKey = { ...status, setup: { ...status.setup, apiKeys: ["openrouter"] } };
    const model = routed("openrouter", "anthropic/claude-sonnet-4.5");
    expect(moveBlockedReason(withKey, null, "claude-code", model)).toBeNull();
    const option = buildProviderOptions([], new Set(), () => {}, "klide", new Set(),
      { setup: withKey.setup, provider: "claude-code", model, onAuthorize: () => {} }).find((o) => o.value === "claude-code");
    expect(option?.dimmed).toBe(false);
  });
});

describe("a self-hosted endpoint on a machine", () => {
  const routed = 'harness-source:{"provider":"custom:lab","model":"qwen3"}';
  it("runs Kit, or a CLI agent routed to it, once the machine holds it", () => {
    expect(remoteNeed("claude-code", routed)).toEqual({ kind: "routedAgent", agent: "claude-code", api: "custom:lab" });
    expect(remoteRunBlocked({ apiKeys: ["custom:lab"] }, "custom:lab", "qwen3")).toBeNull();
  });
  it("says to choose it for the machine when it isn't there", () => {
    expect(remoteRunBlocked({ apiKeys: ["openrouter"] }, "custom:lab", "qwen3")).toEqual({ why: "Choose custom:lab for this machine", fix: "key" });
  });
});
