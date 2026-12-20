import { beforeEach, describe, expect, it, vi } from "vitest";
import { reviewMove, resolveDestination } from "./requestedMove";

const f = vi.hoisted(() => ({
  take: vi.fn(), confirm: vi.fn(), failed: vi.fn(), done: vi.fn(), step: vi.fn(), machines: vi.fn(), check: vi.fn(), move: vi.fn(),
  native: vi.fn(), placement: vi.fn(), open: vi.fn(), saved: vi.fn(),
}));
vi.mock("./components/moveCardHost", () => ({ showMoveCard: () => ({ approved: f.confirm, failed: f.failed, done: f.done, step: f.step, review: vi.fn(), close: vi.fn() }) }));
vi.mock("./ipc/machines", () => ({ takeMoveRequest: f.take, machinesList: f.machines, machineLabel: (m: {label:string}) => m.label, isRemoteProvider: () => true }));
vi.mock("./machineStatus", () => ({ checkAtDispatch: f.check }));
vi.mock("./machineChoice", () => ({ machineChoice: () => ({ id: "box", host: "build", checkout: "/srv/app" }) }));
vi.mock("./runs", () => ({ fetchCliSessionRun: f.native }));
vi.mock("./ipc/workspaceTrust", () => ({ workspaceTrustStatus: async () => ({ trusted: true }) }));
vi.mock("./conversationMachines", () => ({ refreshConversationMachines: vi.fn(), conversationMachine: f.placement }));
vi.mock("./components/ai/MoveToMachine", () => ({ runConversationMove: f.move }));
vi.mock("./agent/client", () => ({ getAgentRunStatus: async () => null, isActiveRunStatus: () => false }));
vi.mock("./components/ai/storedConversations", () => ({ loadConversations: f.saved, persistConversation: (c: unknown) => [c] }));
vi.mock("./components/ai/replayConversation", () => ({ eventsToConversation: (_: unknown,id: string) => ({ id }) }));
vi.mock("./ipc/placement", () => ({ openMachineConversation: f.open }));
vi.mock("./toast", () => ({ notify: vi.fn() }));

const box = { id: "box", label: "klide-vps", sshHost: "build" };
const request = { machine: box.label, source: { kind: "native", session: "s1", provider: "codex" } };
const run = { id: "s1", title: "Test", cwd: "/app", source: "codex", status: "done" };

describe("agent-requested moves", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    f.take.mockResolvedValue(request);
    f.machines.mockResolvedValue([box]);
    f.native.mockResolvedValue(run);
    f.check.mockResolvedValue({ state: "done", status: {} });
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
  it("cancel performs no network check or transfer", async () => {
    f.confirm.mockReset().mockResolvedValue(false);
    await reviewMove("ticket",vi.fn());
    expect(f.check).not.toHaveBeenCalled();
    expect(f.move).not.toHaveBeenCalled();
  });
  it("blocks a changed host after approval", async () => {
    f.machines.mockResolvedValueOnce([box]).mockResolvedValue([{ ...box, sshHost:"other" }]);
    await reviewMove("ticket",vi.fn());
    expect(f.failed).toHaveBeenCalledWith(expect.stringContaining("destination changed"));
    expect(f.move).not.toHaveBeenCalled();
  });
  it("opens the approved native session only after confirmed placement", async () => {
    const open=vi.fn();
    await reviewMove("ticket",open);
    expect(f.move).toHaveBeenCalledWith("external-codex-s1",expect.anything(),"/app",
      { provider:"codex",session:"s1",host:"build",checkout:"/srv/app" }, expect.anything());
    expect(f.open).toHaveBeenCalledWith("box","/app","external-codex-s1");
    expect(open).toHaveBeenCalledTimes(1);
  });
  it("opens nothing when the operator closes the landed card", async () => {
    const open=vi.fn();
    f.done.mockResolvedValue(false);
    await reviewMove("ticket",open);
    expect(f.move).toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
  it("Try again reruns the move after a failure", async () => {
    f.confirm.mockReset().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
    f.check.mockResolvedValueOnce({ state: "failed", error: "offline" }).mockResolvedValue({ state: "done", status: {} });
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
    f.open.mockRejectedValue(new Error("ssh dropped"));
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
