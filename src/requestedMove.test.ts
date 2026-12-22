import { beforeEach, describe, expect, it, vi } from "vitest";
import mobility from "../src-tauri/src/delegate/mobility.json";
import { reviewMove, resolveDestination } from "./requestedMove";

const f = vi.hoisted(() => ({
  already: vi.fn(), close: vi.fn(), setup: vi.fn(), install: vi.fn(), update: vi.fn(), review: vi.fn(),
  workspace: vi.fn(), take: vi.fn(), confirm: vi.fn(), failed: vi.fn(), done: vi.fn(), step: vi.fn(), machines: vi.fn(), check: vi.fn(), move: vi.fn(),
  notify: vi.fn(), placements: vi.fn(), trust: vi.fn(),
  card: vi.fn(), native: vi.fn(), placement: vi.fn(), read: vi.fn(), saved: vi.fn(),
}));
vi.mock("./components/moveCardHost", () => ({
  showMoveCard: (fields: unknown) => {
    f.card(fields);
    return { approved: f.confirm, setup: f.setup, install: f.install, failed: f.failed, done: f.done, step: f.step, review: f.review, already: f.already, close: f.close };
  },
}));
vi.mock("./machineHelperUpdate", async (actual) => ({
  ...await actual<typeof import("./machineHelperUpdate")>(), updateMachineHelper: f.update,
}));
vi.mock("./ipc/machines", async (actual) => ({ ...await actual<typeof import("./ipc/machines")>(), nativeMoveWorkspace: f.workspace, takeMoveRequest: f.take, machinesList: f.machines, machineLabel: (m: {label:string}) => m.label, isRemoteProvider: () => true }));
vi.mock("./machineStatus", () => ({ checkAtDispatch: f.check }));
vi.mock("./machineChoice", () => ({ machineChoice: () => ({ id: "box", host: "build", checkout: null }) }));
vi.mock("./runs", () => ({ fetchCliSessionRun: f.native }));
vi.mock("./ipc/workspaceTrust", () => ({ workspaceTrustStatus: f.trust }));
vi.mock("./ipc/placement", () => ({ conversationPlacements: f.placements }));
vi.mock("./conversationMachines", () => ({ refreshConversationMachines: vi.fn(), conversationMachine: f.placement }));
vi.mock("./components/ai/MoveToMachine", () => ({ runConversationMove: f.move }));
vi.mock("./agent/providers", () => ({ providerName: () => "Codex" }));
vi.mock("./agent/client", () => ({ getAgentRunStatus: async () => null, isActiveRunStatus: () => false, readAgentRunEvents: f.read }));
vi.mock("./components/ai/storedConversations", () => ({ loadConversations: f.saved, persistConversation: (c: unknown) => [c] }));
vi.mock("./components/ai/replayConversation", () => ({ eventsToConversation: (_: unknown,id: string) => ({ id }) }));
vi.mock("./toast", () => ({ notify: f.notify }));

const box = { id: "box", label: "klide-vps", sshHost: "build" };
const status = (setup = {}, os = "linux") => ({ state: "done", status: {
  ...box, target: { os }, setup: { host: "ready", connection: "connected", ...setup },
} });
const missing = (id: string) => ({ id, version: null, signedIn: false, state: "missing" });
const request = { machine: box.label, source: { kind: "native", session: "s1", provider: "codex" } };
const run = { id: "s1", title: "Test", cwd: "/app", source: "codex", status: "done" };

describe("agent-requested moves", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    f.read.mockResolvedValue([{ type: "run_started", runId: "external-codex-s1", provider: "codex" }]);
    f.trust.mockResolvedValue({ trusted: true });
    f.placements.mockResolvedValue({ "external-codex-s1": "box", "external-claude-code-s1": "box",
      "external-omp-s1": "box", "external-copilot-s1": "box", "external-hermes-s1": "box", "external-antigravity-s1": "box",
      "external-vibe-s1": "box", "external-opencode-s1": "box" });
    f.take.mockResolvedValue(request);
    f.machines.mockResolvedValue([box]);
    f.native.mockResolvedValue(run);
    f.workspace.mockResolvedValue({ project: true, general: "/isolated" });
    f.check.mockResolvedValue(status());
    f.confirm.mockResolvedValueOnce(true).mockResolvedValue(false);
    f.done.mockResolvedValue(true);
    f.move.mockResolvedValue(true);
    f.placement.mockReturnValueOnce(null).mockReturnValue("box");
  });
  it("does not guess between machines or sessions", async () => {
    expect(() => resolveDestination([box, { ...box, id: "b" }], box.label)).toThrow();
    f.native.mockResolvedValue({ ...run, id: "s2" });
    f.confirm.mockReset().mockResolvedValue(false);
    await reviewMove("ticket",vi.fn());
    expect(f.failed).toHaveBeenCalledWith(expect.stringContaining("exact"));
    expect(f.check).not.toHaveBeenCalled();
    expect(f.move).not.toHaveBeenCalled();
  });
  it.each([47, undefined])("shows the Codex exchange count (%s) without using raw records", async exchanges => {
    f.native.mockResolvedValue({ ...run, messageCount: 2261, exchanges, contextTokens: 3000 });
    f.confirm.mockReset().mockResolvedValue(false);
    await reviewMove("ticket", vi.fn());
    expect(f.card).toHaveBeenCalledWith(expect.objectContaining({ stats: { messages: exchanges, context: 3000 } }));
  });
  describe("a conversation that already moved", () => {
    const here = { id: "external-codex-s1", title: "Test", provider: "codex", cwd: "/app", msgs: [{}] };
    beforeEach(() => {
      f.placement.mockReset().mockReturnValue("box");
      f.already.mockResolvedValue(true);
      f.saved.mockReturnValue([here]);
    });
    it("says where it is and opens it, without waiting for its turn or moving it", async () => {
      const open = vi.fn();
      await reviewMove("ticket", open);
      expect(f.already).toHaveBeenCalledWith(expect.objectContaining({ machine: "klide-vps", title: "Test", project: "/app" }));
      expect(open).toHaveBeenCalledWith(here);
      expect(f.native).not.toHaveBeenCalled();
      expect(f.failed).not.toHaveBeenCalled();
      expect(f.move).not.toHaveBeenCalled();
    });
    it("Close opens nothing", async () => {
      f.already.mockResolvedValue(false);
      const open = vi.fn();
      await reviewMove("ticket", open);
      expect(open).not.toHaveBeenCalled();
    });
    it("replays it from the machine when this Mac has no copy, and can try again", async () => {
      f.saved.mockReturnValue([]);
      f.read.mockRejectedValueOnce(new Error("SSH unavailable"));
      const open = vi.fn();
      await reviewMove("ticket", open);
      expect(f.failed).toHaveBeenCalledWith("SSH unavailable");
      expect(f.read).toHaveBeenCalledTimes(2);
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: here.id, cwd: "/app" }));
      expect(f.move).not.toHaveBeenCalled();
    });
    it("a failed attempt that did land offers to open instead of moving twice", async () => {
      f.placement.mockReset().mockReturnValueOnce(null).mockReturnValue("box");
      f.confirm.mockReset().mockResolvedValue(true);
      f.move.mockRejectedValue(new Error("ssh dropped"));
      const open = vi.fn();
      await reviewMove("ticket", open);
      expect(f.failed).toHaveBeenCalledWith("ssh dropped");
      expect(f.move).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith(here);
    });
    it("still opens when its machine was removed from Settings", async () => {
      f.machines.mockResolvedValue([]);
      const open = vi.fn();
      await reviewMove("ticket", open);
      expect(f.already).toHaveBeenCalledWith(expect.objectContaining({ machine: "another machine" }));
      expect(open).toHaveBeenCalledWith(here);
    });
  });
  it("cancel performs no network check or transfer", async () => {
    f.confirm.mockReset().mockResolvedValue(false);
    await reviewMove("ticket",vi.fn());
    expect(f.check).not.toHaveBeenCalled();
    expect(f.move).not.toHaveBeenCalled();
  });
  it.each(Object.keys(mobility))("offers only the missing %s CLI and stops on Cancel", async provider => {
    f.take.mockResolvedValue({ ...request, source: { ...request.source, provider } });
    f.native.mockResolvedValue({ ...run, source: provider });
    f.check.mockResolvedValue(status({ agents: [missing(provider)] }));
    f.install.mockResolvedValue(false);
    await reviewMove("ticket", vi.fn());
    const actions: Record<string, string> = { "claude-code": "installClaude", codex: "installCodex", vibe: "installVibe",
      opencode: "installOpencode", hermes: "installHermes", omp: "installOmp", copilot: "installCopilot", antigravity: "installAntigravity" };
    expect(f.install).toHaveBeenCalledWith(expect.objectContaining({ action: actions[provider], machineId: "box", expectedHost: "build" }));
    expect(f.move).not.toHaveBeenCalled();
    expect(f.failed).not.toHaveBeenCalled();
  });
  it("updates the four-agent host, checks Hermes, verifies installation and waits for Move again", async () => {
    f.take.mockResolvedValue({ ...request, source: { ...request.source, provider: "hermes" } });
    f.native.mockResolvedValue({ ...run, source: "hermes" });
    f.check.mockResolvedValueOnce(status({ hostBehind: true, agents: ["codex", "claude-code", "opencode", "vibe"].map(missing) }))
      .mockResolvedValueOnce(status({ agents: [missing("hermes")] }))
      .mockResolvedValue(status({ agents: [{ id: "hermes", state: "ready", version: "1", signedIn: true }] }));
    f.install.mockResolvedValue(true);
    await reviewMove("ticket", vi.fn());
    expect(f.setup.mock.calls.flat()).toEqual(["checking", "updating", "verifying"]);
    expect(f.update).toHaveBeenCalledWith(box, "/app", { expectedHost: "build", retry: true });
    expect(f.install).toHaveBeenCalledWith(expect.objectContaining({ label: "Hermes", action: "installHermes" }));
    expect(f.check).toHaveBeenCalledTimes(3);
    expect(f.review).toHaveBeenCalledTimes(1);
    expect(f.confirm).toHaveBeenCalledTimes(2);
    expect(f.move).not.toHaveBeenCalled();
  });
  it("continues after an automatic update when the CLI is already present", async () => {
    f.check.mockResolvedValueOnce(status({ host: "outdated" }));
    await reviewMove("ticket", vi.fn());
    expect(f.update).toHaveBeenCalledTimes(1);
    expect(f.install).not.toHaveBeenCalled();
    expect(f.move).toHaveBeenCalledTimes(1);
  });
  it("stops on an unsuccessful update without looping", async () => {
    f.check.mockResolvedValue(status({ hostBehind: true, agents: [missing("codex")] }));
    await reviewMove("ticket", vi.fn());
    expect(f.update).toHaveBeenCalledTimes(1);
    expect(f.failed).toHaveBeenCalledWith(expect.stringContaining("Run host"));
    expect(f.install).not.toHaveBeenCalled();
    expect(f.move).not.toHaveBeenCalled();
  });
  it("stops if the configured host changes during an update", async () => {
    f.check.mockResolvedValueOnce(status({ host: "outdated" }));
    f.update.mockImplementation(() => f.machines.mockResolvedValue([{ ...box, sshHost: "other" }]));
    await reviewMove("ticket", vi.fn());
    expect(f.failed).toHaveBeenCalledWith(expect.stringContaining("destination changed"));
    expect(f.install).not.toHaveBeenCalled();
    expect(f.move).not.toHaveBeenCalled();
  });
  it("does not mistake an installer exit for a verified CLI", async () => {
    f.check.mockResolvedValue(status({ agents: [missing("codex")] }));
    f.install.mockResolvedValue(true);
    await reviewMove("ticket", vi.fn());
    expect(f.failed).toHaveBeenCalledWith(expect.stringContaining("verify Codex"));
    expect(f.move).not.toHaveBeenCalled();
  });
  it.each(["unknown", "needsLogin", "ready"])("does not reinstall when the account state is %s", async state => {
    f.check.mockResolvedValue(status({ agents: [{ ...missing("codex"), state }] }));
    await reviewMove("ticket", vi.fn());
    expect(f.install).not.toHaveBeenCalled();
  });
  it("blocks a changed host after approval", async () => {
    f.machines.mockResolvedValueOnce([box]).mockResolvedValue([{ ...box, sshHost:"other" }]);
    await reviewMove("ticket",vi.fn());
    expect(f.failed).toHaveBeenCalledWith(expect.stringContaining("destination changed"));
    expect(f.move).not.toHaveBeenCalled();
  });
  it.each(Object.keys(mobility))("opens the bound %s run without a checkout mapping", async provider => {
    const id = `external-${provider}-s1`;
    f.take.mockResolvedValue({ ...request, source: { ...request.source, provider } });
    f.native.mockResolvedValue({ ...run, source: provider });
    f.read.mockResolvedValue([{ type: "run_started", runId: id, provider }]);
    const open = vi.fn();
    await reviewMove("ticket", open);
    expect(f.move).toHaveBeenCalledWith(id, expect.anything(), "/app",
      { provider, session: "s1", host: "build", checkout: null }, expect.anything());
    expect(f.read).toHaveBeenCalledWith(id);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ id, cwd: "/app", provider }));
  });
  it.each(Object.keys(mobility))("moves a projectless %s conversation into its own General folder", async provider => {
    const id = `external-${provider}-s1`;
    f.take.mockResolvedValue({ ...request, source: { ...request.source, provider } });
    f.native.mockResolvedValue({ ...run, source: provider, cwd: null });
    f.workspace.mockResolvedValue({ project: false, general: "/isolated" });
    f.read.mockResolvedValue([{ type: "run_started", runId: id, provider }]);
    const open = vi.fn();
    await reviewMove("ticket", open);
    expect(f.card).toHaveBeenCalledWith(expect.objectContaining({ project: "General", general: true, onToggleGeneral: undefined }));
    expect(f.trust).not.toHaveBeenCalled();
    expect(f.check).toHaveBeenCalledWith("box", "/isolated");
    expect(f.move).toHaveBeenCalledWith(id, expect.anything(), "/isolated",
      expect.objectContaining({ provider, session: "s1", general: expect.objectContaining({ cwd: null }) }), expect.anything());
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ id, cwd: "/isolated" }));
  });
  it("lets a project chat move without its files and keeps this choice on retry", async () => {
    f.confirm.mockReset().mockImplementationOnce(async () => {
      f.card.mock.calls[0][0].onToggleGeneral();
      return true;
    }).mockResolvedValueOnce(true).mockResolvedValue(false);
    f.placement.mockReset().mockReturnValueOnce(null).mockReturnValueOnce(null).mockReturnValue("box");
    f.check.mockResolvedValueOnce({ state: "failed", error: "offline" });
    await reviewMove("ticket", vi.fn());
    expect(f.trust).not.toHaveBeenCalled();
    expect(f.check.mock.calls.map(c => c[1])).toEqual(["/isolated", "/isolated"]);
    expect(f.move).toHaveBeenCalledWith("external-codex-s1", expect.anything(), "/isolated",
      expect.objectContaining({ general: expect.objectContaining({ cwd: "/app" }) }), expect.anything());
  });
  it("never substitutes a project on retry after General approval", async () => {
    f.workspace.mockResolvedValueOnce({ project: false, general: "/isolated" });
    f.confirm.mockReset().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
    f.placement.mockReset().mockReturnValue(null);
    f.check.mockResolvedValueOnce({ state: "failed", error: "offline" });
    await reviewMove("ticket",vi.fn());
    expect(f.failed).toHaveBeenLastCalledWith(expect.stringContaining("changed"));
    expect(f.move).not.toHaveBeenCalled();
  });
  it("a project still requires trust", async () => {
    f.trust.mockResolvedValue({trusted:false});
    await reviewMove("ticket",vi.fn());
    expect(f.move).not.toHaveBeenCalled();
    expect(f.check).not.toHaveBeenCalled();
  });
  it("does not read a run whose placement could not be verified", async () => {
    f.placement.mockReturnValue("another-machine");
    await reviewMove("ticket", vi.fn());
    expect(f.notify).toHaveBeenCalledWith(expect.stringContaining("verify the new placement"), expect.anything());
    expect(f.read).not.toHaveBeenCalled();
  });
  it("retries opening after a connection failure without moving twice", async () => {
    const open = vi.fn();
    f.read.mockRejectedValueOnce(new Error("SSH unavailable"))
      .mockResolvedValue([{ type: "run_started", runId: "external-codex-s1", provider: "codex" }]);
    await reviewMove("ticket", open);
    const [message, options] = f.notify.mock.calls[0];
    expect(message).toMatch(/Moved to klide-vps.*SSH unavailable/);
    expect(options.action.label).toBe("Retry opening");
    expect(open).not.toHaveBeenCalled();
    await options.action.run();
    expect(open).toHaveBeenCalledOnce();
    expect(f.move).toHaveBeenCalledOnce();
    expect(f.take).toHaveBeenCalledOnce();
  });
  it.each(["host", "trust", "placement"])("blocks a retry after a change in %s", async change => {
    const open = vi.fn();
    f.read.mockRejectedValueOnce(new Error("SSH unavailable"));
    await reviewMove("ticket", open);
    if (change === "host") f.machines.mockResolvedValue([{ ...box, sshHost: "other" }]);
    if (change === "trust") f.trust.mockResolvedValue({ trusted: false });
    if (change === "placement") f.placements.mockResolvedValue({});
    await f.notify.mock.calls[0][1].action.run();
    expect(f.read).toHaveBeenCalledOnce();
    expect(f.move).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
  });
  it.each([
    { reason: "empty history", events: [] },
    { reason: "another session", events: [{ type: "run_started", runId: "other", provider: "codex" }] },
    { reason: "another provider", events: [{ type: "run_started", runId: "external-codex-s1", provider: "claude-code" }] },
  ])("rejects $reason after transfer", async ({ events }) => {
    const open = vi.fn();
    f.read.mockResolvedValue(events);
    await reviewMove("ticket", open);
    expect(f.notify).toHaveBeenCalledWith(expect.stringContaining("verify the transferred history"), expect.anything());
    expect(open).not.toHaveBeenCalled();
  });
  it("opens nothing when the operator closes the landed card", async () => {
    const open=vi.fn();
    f.done.mockResolvedValue(false);
    await reviewMove("ticket",open);
    expect(f.move).toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
  it("explains an invisible Tailscale destination before starting the transfer", async () => {
    f.check.mockResolvedValueOnce({ state: "done", status: {
      label: box.label, caption: "Offline", setup: { connection: "offline", tailscaleIssue: "notVisible" },
    } });
    await reviewMove("ticket", vi.fn());
    expect(f.failed).toHaveBeenCalledWith("Switch to the Tailscale network for klide-vps.");
    expect(f.move).not.toHaveBeenCalled();
  });
  it("Try again rechecks Tailscale and sends once when the machine returns", async () => {
    f.confirm.mockReset().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
    f.check.mockResolvedValueOnce({ state: "done", status: {
      label: box.label, caption: "Offline", setup: { connection: "offline", tailscaleIssue: "disconnected" },
    } });
    f.placement.mockReset().mockReturnValueOnce(null).mockReturnValueOnce(null).mockReturnValue("box");
    await reviewMove("ticket", vi.fn());
    expect(f.failed).toHaveBeenCalledWith("Connect this Mac to Tailscale to reach klide-vps.");
    expect(f.check).toHaveBeenCalledTimes(2);
    expect(f.move).toHaveBeenCalledTimes(1);
  });
  it("Try again reruns the move after a failure", async () => {
    f.confirm.mockReset().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
    f.check.mockResolvedValueOnce({ state: "failed", error: "offline" });
    // Still on this Mac when Try again re-checks; on the machine once moved.
    f.placement.mockReset().mockReturnValueOnce(null).mockReturnValueOnce(null).mockReturnValue("box");
    await reviewMove("ticket",vi.fn());
    expect(f.failed).toHaveBeenCalledWith("offline");
    expect(f.move).toHaveBeenCalledTimes(1);
  });
  it("a landed move that can't be opened here offers Close only", async () => {
    f.take.mockResolvedValue({ machine:"box", source:{ kind:"conversation",run:"r",root:"/app" } });
    f.saved.mockReturnValueOnce([{ id:"r",title:"Test",provider:"codex",cwd:"/app",msgs:[{}] }]).mockReturnValue([]);
    const open=vi.fn();
    await reviewMove("ticket",open);
    expect(f.done).toHaveBeenCalledWith(false);
    expect(open).not.toHaveBeenCalled();
  });
  it("a step failing after the move landed never offers to move again", async () => {
    f.confirm.mockReset().mockResolvedValue(true);
    f.read.mockRejectedValue(new Error("ssh dropped"));
    const open=vi.fn();
    await reviewMove("ticket",open);
    expect(f.move).toHaveBeenCalledTimes(1);
    expect(f.failed).not.toHaveBeenCalled();
    expect(f.done).toHaveBeenCalledWith(false);
    expect(open).not.toHaveBeenCalled();
  });
  it("uses the bound run and project for a managed conversation", async () => {
    f.take.mockResolvedValue({ machine:"box", source:{ kind:"conversation",run:"r",root:"/app" } });
    f.saved.mockReturnValue([{ id:"r",title:"Test",provider:"codex",cwd:"/app",msgs:[{}] }]);
    await reviewMove("ticket",vi.fn());
    expect(f.move).toHaveBeenCalledWith("r",expect.anything(),"/app",expect.objectContaining({ session:null }), expect.anything());
    expect(f.native).not.toHaveBeenCalled();
  });
});
