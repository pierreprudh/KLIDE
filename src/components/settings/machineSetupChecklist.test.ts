import { describe, expect, it } from "vitest";
import type { MachineStatus } from "../../ipc/machines";
import { machineSetupChecklist } from "./machineChecklistState";
const ready: MachineStatus = { id: "mini", label: "Mini", sshHost: "mini", ready: true, facts: [], caption: "Ready", checkout: "~/code/app", setup: { connection: "connected", host: "ready", claude: "ready", github: "needsLogin", project: "ready" } };
describe("live setup checklist", () => {
  it("names Vibe credentials and tracks their sign-in action", () => {
    const vibe: MachineStatus = { ...ready, setup: { ...ready.setup, claude: "missing", credentials: "ready", agents: [{ id: "vibe", version: "3.1.5", signedIn: true }] } };
    expect(machineSetupChecklist(vibe, true, null).find((row) => row.step === "signIn")).toMatchObject({ caption: "Vibe, signed in", state: "done" });
    const unsigned = { ...vibe, ready: false, setup: { ...vibe.setup, credentials: "needsLogin" as const, agents: [{ id: "vibe", version: "3.1.5", signedIn: false }] } };
    expect(machineSetupChecklist(unsigned, true, "signInVibe").find((row) => row.step === "signIn")?.state).toBe("active");
  });
  it("shows validated components and distinguishes GitHub installation from sign-in", () => {
    const rows = machineSetupChecklist(ready, true, null);
    expect(rows.find((row) => row.step === "signIn")).toMatchObject({ caption: "Claude, signed in", state: "done" });
    expect(rows.find((row) => row.step === "github")).toMatchObject({ caption: "Installed, sign in", state: "needed" });
    expect(rows.find((row) => row.step === "ready")?.state).toBe("done");
  });
  it("only checks off verified facts and keeps an active clone unfinished", () => {
    expect(machineSetupChecklist(null, true, null).some((row) => row.state === "done")).toBe(false);
    expect(machineSetupChecklist(ready, true, "clone").find((row) => row.step === "project")).toMatchObject({ state: "active", caption: "Cloning…" });
    expect(machineSetupChecklist(ready, true, "clone").find((row) => row.step === "ready")?.state).toBe("active");
  });
  it("counts an API key as credentials without a Claude login", () => {
    const api: MachineStatus = { ...ready, setup: { ...ready.setup, claude: "needsLogin", apiKeys: ["deepseek"], credentials: "ready" } };
    expect(machineSetupChecklist(api, true, null).find((row) => row.step === "signIn")).toMatchObject({ label: "Credentials", caption: "1 API key", state: "done" });
    expect(machineSetupChecklist({ ...api, setup: { ...api.setup, apiKeys: ["custom:lab", "deepseek"] } }, true, null).find((row) => row.step === "signIn")?.caption).toBe("1 API key\u20031 self-hosted model");
    expect(machineSetupChecklist({ ...api, setup: { ...api.setup, apiKeys: [], credentials: "needsLogin" } }, true, null).find((row) => row.step === "signIn")?.state).toBe("needed");
  });
});
