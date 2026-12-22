import { beforeEach, describe, expect, it, vi } from "vitest";
import { runConversationMove } from "./components/ai/MoveToMachine";
import { machineCheck, moveConversationToMachine, prepareMachineProject, type MachineStatus } from "./ipc/machines";
import { machineBlock, machineChoice, machinePickerCaption, machineSource, verifyMachineChoice } from "./machineChoice";
import { machineStatusCheck, refreshMachineStatus } from "./machineStatus";

vi.mock("./ipc/machines", async (original) => ({
  ...await original<typeof import("./ipc/machines")>(),
  machineCheck: vi.fn(),
  machinesList: async () => [{ id: "build", sshHost: "build" }],
  prepareMachineProject: vi.fn(),
  moveConversationToMachine: vi.fn(),
}));
vi.mock("./toast", () => ({ pushToast: vi.fn() }));

const root = "/src/app";
const model = "gpt-5.3-codex";
const agent = { id: "codex", signedIn: true, version: "1", accountHint: "ChatGPT · 12ab34cd56ef", models: [model] };
const ready: MachineStatus = {
  id: "build", label: "Build", sshHost: "build", checkout: "/srv/app", ready: true, caption: "Ready", facts: [],
  setup: { connection: "connected", host: "ready", agents: [agent], claude: "missing", project: "ready" },
};
const choice = machineChoice(ready, root, "codex", model);
const changed = { ...ready, setup: { ...ready.setup, agents: [{ ...agent, accountHint: "API key · 9933" }] } };
const missing = { ...ready, ready: false, projectOnly: true, caption: "No checkout" };
const probe = vi.mocked(machineCheck);

describe("machine choice at dispatch", () => {
  beforeEach(() => vi.resetAllMocks());

  it("shows availability and system in the picker while preserving blockers", () => {
    const linux = { ...ready, target: { os: "linux", arch: "x86_64" } as const };
    expect(machinePickerCaption(linux, "codex", model)).toBe("Online Linux");
    expect(machinePickerCaption(ready, "codex", model)).toBe("Online");
    expect(machinePickerCaption(missing, "codex", model)).toBe("No checkout");
  });

  it("waits out a background probe and checks again after Send", async () => {
    let finish!: (status: MachineStatus) => void;
    probe.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValueOnce(changed);
    refreshMachineStatus("build", root, { force: true });
    const check = verifyMachineChoice(choice);
    expect(probe).toHaveBeenCalledTimes(1);
    finish(ready);
    await expect(check).rejects.toThrow("Account changed");
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("only gives Tailscale advice for a diagnosed offline move", async () => {
    const offline = { ...ready, ready: false, caption: "Offline", setup: { ...ready.setup, connection: "offline" as const } };
    const peer = { ...offline, setup: { ...offline.setup, tailscaleIssue: "peerOffline" as const } };
    expect(machineBlock(offline, "codex", model, true)).toBe("Offline");
    expect(machineBlock(peer, "codex", model)).toBe("Offline");
    expect(machineBlock(peer, "codex", model, true)).toContain("Build is offline on Tailscale");
    const auth = { ...peer, caption: "SSH sign-in needed", setup: { ...peer.setup, connection: "needsAuthentication" as const } };
    expect(machineBlock(auth, "codex", model, true)).toBe("SSH sign-in needed");
    probe.mockResolvedValueOnce(peer);
    await expect(verifyMachineChoice(choice, true)).rejects.toThrow("Build is offline on Tailscale.");
  });

  it("labels an unknown catalog and blocks an unknown login or account", () => {
    const old = { ...ready, setup: { ...ready.setup, agents: [{ ...agent, accountHint: undefined }] } };
    expect(machineBlock(old, "codex", model)).toContain("account unverified");
    const unknown = { ...ready, setup: { ...ready.setup, agents: [{ ...agent, state: "unknown" as const }] } };
    expect(machineBlock(unknown, "codex", model)).toContain("login unverified");
    const noCache = { ...ready, setup: { ...ready.setup, agents: [{ ...agent, models: undefined }] } };
    expect(machineSource(noCache, "codex", model)).toContain("Model unverified");
    expect(machineBlock(ready, "codex", "default")).toBeNull();
    expect(machineBlock(ready, "codex", "not-listed")).toContain("catalog");
  });

  it("checks routed Codex against the selected API even without a native login", () => {
    const routed = 'harness-source:{"provider":"openrouter","model":"openai/gpt-4.1"}';
    const api = { ...ready, setup: { ...ready.setup, agents: [{ ...agent, signedIn: false }], apiKeys: ["openrouter"] } };
    expect(machineSource(api, "codex", routed)).toMatch(/openrouter api/i);
    expect(machineBlock(api, "codex", routed)).toBeNull();
    expect(machineChoice(api, root, "codex", routed).account).toBeUndefined();
  });

  it.each([changed, { ...ready, sshHost: "other" }, { ...ready, checkout: "/srv/other" },
    { ...ready, ready: false, caption: "Offline" }])("refuses a stale queued Move (#%#)", async (status) => {
    probe.mockResolvedValueOnce(status);
    expect(await runConversationMove("thread", choice, root)).toBe(false);
    expect(prepareMachineProject).not.toHaveBeenCalled();
    expect(moveConversationToMachine).not.toHaveBeenCalled();
  });

  it("refuses an old parent folder and uses the refreshed project on the next pick", async () => {
    const old = machineChoice({ ...ready, checkout: "~/code" }, root, "codex", model);
    const project = { ...missing, checkout: "~/code/app" };
    probe.mockResolvedValueOnce(project).mockResolvedValueOnce(project)
      .mockResolvedValueOnce({ ...ready, checkout: project.checkout });
    expect(await runConversationMove("thread", old, root)).toBe(false);
    expect(prepareMachineProject).not.toHaveBeenCalled();
    const refreshed = machineStatusCheck("build", root);
    if (refreshed?.state !== "done") throw new Error("Missing refreshed destination");
    const retry = machineChoice(refreshed.status, root, "codex", model);
    expect(retry.checkout).toBe("~/code/app");
    expect(await runConversationMove("thread", retry, root)).toBe(true);
    expect(prepareMachineProject).toHaveBeenCalledTimes(1);
    expect(moveConversationToMachine).toHaveBeenCalledExactlyOnceWith("thread", "build", root);
  });

  it("keeps the original conversation when the machine disappears, then retries there", async () => {
    probe.mockRejectedValueOnce(new Error("SSH timed out")).mockResolvedValueOnce(ready);
    expect(await runConversationMove("thread", choice, root)).toBe(false);
    expect(moveConversationToMachine).not.toHaveBeenCalled();
    expect(await runConversationMove("thread", choice, root)).toBe(true);
    expect(moveConversationToMachine).toHaveBeenCalledExactlyOnceWith("thread", "build", root);
  });

  it("rechecks the original account after copying a missing project", async () => {
    probe.mockResolvedValueOnce(missing).mockResolvedValueOnce(changed);
    expect(await runConversationMove("thread", choice, root)).toBe(false);
    expect(prepareMachineProject).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(moveConversationToMachine).not.toHaveBeenCalled();
  });
});
