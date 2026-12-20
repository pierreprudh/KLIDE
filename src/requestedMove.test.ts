import { beforeEach, describe, expect, it, vi } from "vitest";
import { reviewMove, resolveDestination } from "./requestedMove";

const f = vi.hoisted(() => ({
  take: vi.fn(), confirm: vi.fn(), machines: vi.fn(), check: vi.fn(), move: vi.fn(),
  notify: vi.fn(), placements: vi.fn(), trust: vi.fn(),
  native: vi.fn(), placement: vi.fn(), read: vi.fn(), saved: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: f.confirm }));
vi.mock("./ipc/machines", () => ({ takeMoveRequest: f.take, machinesList: f.machines, machineLabel: (m: {label:string}) => m.label, isRemoteProvider: () => true }));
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
const request = { machine: box.label, source: { kind: "native", session: "s1", provider: "codex" } };
const run = { id: "s1", title: "Test", cwd: "/app", source: "codex", status: "done" };

describe("agent-requested moves", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    f.trust.mockResolvedValue({ trusted: true });
    f.placements.mockResolvedValue({ "external-codex-s1": "box", "external-claude-code-s1": "box" });
    f.take.mockResolvedValue(request);
    f.machines.mockResolvedValue([box]);
    f.native.mockResolvedValue(run);
    f.check.mockResolvedValue({ state: "done", status: {} });
    f.confirm.mockResolvedValue(true);
    f.move.mockResolvedValue(true);
    f.placement.mockReturnValueOnce(null).mockReturnValue("box");
  });
  it("does not guess between machines or sessions", async () => {
    expect(() => resolveDestination([box, { ...box, id: "b" }], box.label)).toThrow();
    f.native.mockResolvedValue({ ...run, id: "s2" });
    await expect(reviewMove("ticket",vi.fn())).rejects.toThrow("exact");
    expect(f.confirm).not.toHaveBeenCalled();
  });
  it("cancel performs no network check or transfer", async () => {
    f.confirm.mockResolvedValue(false);
    await reviewMove("ticket",vi.fn());
    expect(f.check).not.toHaveBeenCalled();
    expect(f.move).not.toHaveBeenCalled();
  });
  it("blocks a changed host after approval", async () => {
    f.machines.mockResolvedValueOnce([box]).mockResolvedValue([{ ...box, sshHost:"other" }]);
    await expect(reviewMove("ticket",vi.fn())).rejects.toThrow("destination changed");
    expect(f.move).not.toHaveBeenCalled();
  });
  it.each(["codex", "claude-code"])("opens the bound %s run without a checkout mapping", async provider => {
    const id = `external-${provider}-s1`;
    f.take.mockResolvedValue({ ...request, source: { ...request.source, provider } });
    f.native.mockResolvedValue({ ...run, source: provider });
    f.read.mockResolvedValue([{ type: "run_started", runId: id, provider }]);
    const open = vi.fn();
    await reviewMove("ticket", open);
    expect(f.move).toHaveBeenCalledWith(id, expect.anything(), "/app",
      { provider, session: "s1", host: "build", checkout: null });
    expect(f.read).toHaveBeenCalledWith(id);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ id, cwd: "/app", provider }));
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
  it("uses the bound run and project for a managed conversation", async () => {
    f.take.mockResolvedValue({ machine:"box", source:{ kind:"conversation",run:"r",root:"/app" } });
    f.saved.mockReturnValue([{ id:"r",title:"Test",provider:"codex",cwd:"/app",msgs:[{}] }]);
    await reviewMove("ticket",vi.fn());
    expect(f.move).toHaveBeenCalledWith("r",expect.anything(),"/app",expect.objectContaining({ session:null }));
    expect(f.native).not.toHaveBeenCalled();
  });
});
