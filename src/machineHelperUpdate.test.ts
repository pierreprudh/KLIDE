import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineStatus } from "./ipc/machines";

const machineCheck = vi.fn<(id: string, root: string | null) => Promise<MachineStatus>>();
const machineInstallHost = vi.fn<(id: string) => Promise<boolean>>();
vi.mock("./ipc/machines", () => ({
  machineCheck: (id: string, root: string | null) => machineCheck(id, root),
  machineInstallHost: (id: string) => machineInstallHost(id),
  machineLabel: (m: { id: string; label?: string }) => m.label ?? m.id,
}));

const status = (host: MachineStatus["setup"]["host"], connection: MachineStatus["setup"]["connection"] = "connected"): MachineStatus => ({
  id: "mini", label: "dev mini", sshHost: "mini", ready: host === "ready",
  caption: host === "ready" ? "Keeps going when this Mac sleeps" : "Klide helper is outdated", facts: [], checkout: null,
  setup: { connection, host, claude: "ready", project: "ready" },
});

async function fresh() {
  vi.resetModules();
  const toast = await import("./toast");
  const update = await import("./machineHelperUpdate");
  const seen: string[] = [];
  toast.subscribeToasts((all) => { for (const t of all) if (!seen.includes(t.message)) seen.push(t.message); });
  return { ...update, seen };
}

const mini = { id: "mini", label: "dev mini" };

describe("a machine's helper follows the app", () => {
  beforeEach(() => { machineCheck.mockReset(); machineInstallHost.mockReset(); });

  it("updates only a reached machine whose helper is behind", async () => {
    const { helperOutdated } = await fresh();
    expect(helperOutdated(status("outdated"))).toBe(true);
    expect(helperOutdated(status("missing"))).toBe(false);
    expect(helperOutdated(status("ready"))).toBe(false);
    expect(helperOutdated(status("outdated", "offline"))).toBe(false);
    expect(helperOutdated(null)).toBe(false);
    const behind = status("ready");
    behind.setup.hostBehind = true;
    expect(helperOutdated(behind)).toBe(true);
  });

  it("installs once for concurrent asks and answers with the fresh status", async () => {
    const { updateMachineHelper, seen } = await fresh();
    machineInstallHost.mockResolvedValue(true);
    machineCheck.mockResolvedValue(status("ready"));
    const [a, b] = await Promise.all([updateMachineHelper(mini, "/src/app"), updateMachineHelper(mini, "/src/app")]);
    expect(machineInstallHost).toHaveBeenCalledTimes(1);
    expect(a?.ready).toBe(true);
    expect(b).toBe(a);
    expect(seen).toEqual(["Updating Klide on dev mini…", "dev mini is up to date"]);
  });

  it("does not claim a cancelled install succeeded", async () => {
    const { updateMachineHelper, seen } = await fresh();
    machineInstallHost.mockResolvedValueOnce(false);
    expect(await updateMachineHelper(mini, null)).toBeNull();
    expect(machineCheck).not.toHaveBeenCalled();
    expect(seen).toEqual(["Updating Klide on dev mini…"]);
  });

  it("says a failure once and retries it only when a person picks the machine", async () => {
    const { updateMachineHelper, seen } = await fresh();
    machineInstallHost.mockRejectedValueOnce(new Error("a Run is live there"));
    expect(await updateMachineHelper(mini, null)).toBeNull();
    expect(seen).toContain("Couldn't update Klide on dev mini: a Run is live there");
    expect(await updateMachineHelper(mini, null)).toBeNull();
    expect(machineInstallHost).toHaveBeenCalledTimes(1);
    machineInstallHost.mockResolvedValueOnce(true);
    machineCheck.mockResolvedValue(status("ready"));
    expect((await updateMachineHelper(mini, null, { retry: true }))?.ready).toBe(true);
    expect(machineInstallHost).toHaveBeenCalledTimes(2);
  });
});
