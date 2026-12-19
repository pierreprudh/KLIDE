import { beforeEach, describe, expect, it, vi } from "vitest";
import { reviewMove, resolveDestination } from "./requestedMove";

const f = vi.hoisted(() => ({
  take: vi.fn(), confirm: vi.fn(), machines: vi.fn(), check: vi.fn(), move: vi.fn(),
  native: vi.fn(), placement: vi.fn(), open: vi.fn(), saved: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: f.take }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: f.confirm }));
vi.mock("./ipc/machines", () => ({ machinesList: f.machines, machineLabel: (m: {label:string}) => m.label, isRemoteProvider: () => true }));
vi.mock("./machineStatus", () => ({ checkAtDispatch: f.check }));
vi.mock("./machineChoice", () => ({ machineChoice: () => ({ id: "box", host: "build", checkout: "/srv/app" }) }));
vi.mock("./runs", () => ({ fetchCliSessionRun: f.native }));
vi.mock("./ipc/workspaceTrust", () => ({ workspaceTrustStatus: async () => ({ trusted: true }) }));
vi.mock("./conversationMachines", () => ({ refreshConversationMachines: vi.fn(), conversationMachine: f.placement }));
vi.mock("./components/ai/MoveToMachine", () => ({ runConversationMove: f.move }));
vi.mock("./agent/providers", () => ({ providerName: () => "Codex" }));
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
  it("opens the approved native session only after confirmed placement", async () => {
    const open=vi.fn();
    await reviewMove("ticket",open);
    expect(f.move).toHaveBeenCalledWith("external-codex-s1",expect.anything(),"/app",
      { provider:"codex",session:"s1",host:"build",checkout:"/srv/app" });
    expect(f.open).toHaveBeenCalledWith("box","/app","external-codex-s1");
    expect(open).toHaveBeenCalledTimes(1);
  });
  it("uses the bound run and project for a managed conversation", async () => {
    f.take.mockResolvedValue({ machine:"box", source:{ kind:"conversation",run:"r",root:"/app" } });
    f.saved.mockReturnValue([{ id:"r",title:"Test",provider:"codex",cwd:"/app",msgs:[{}] }]);
    await reviewMove("ticket",vi.fn());
    expect(f.move).toHaveBeenCalledWith("r",expect.anything(),"/app",expect.objectContaining({ session:null }));
    expect(f.native).not.toHaveBeenCalled();
  });
});
