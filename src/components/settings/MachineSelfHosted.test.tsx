import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import type { Machine, MachineStatus } from "../../ipc/machines";
import { SelfHosted } from "./MachineCredentials";

const machine: Machine = { id: "vps", label: "VPS", sshHost: "me@vps" };
const lab = { id: "custom:lab", label: "Lab", baseUrl: "https://lab.example/v1", defaultModel: "qwen" };
function render(setup: Partial<MachineStatus["setup"]>, custom = [lab], os = "linux") {
  const status = { id: "vps", target: { os, arch: "x86_64" }, setup: { wall: "ready", endpoints: [], endpointSync: "off", ...setup } } as unknown as MachineStatus;
  return renderToStaticMarkup(<SelfHosted machine={machine} status={status} custom={custom} onCheck={() => {}} />);
}

describe("self-hosted models on a machine", () => {
  it("shows nothing until this Mac has an endpoint, or where a machine can't hold one", () => {
    expect(render({}, [])).toBe("");
    expect(render({}, [lab], "windows")).toBe("");
  });
  it("offers each endpoint with the address it will send to, off by default", () => {
    const html = render({});
    expect(html).toContain("https://lab.example/v1");
    expect(html).not.toContain("checked");
    expect(html).toContain(">Off<");
  });
  it("shows a chosen endpoint, and a change on this Mac waiting to be sent", () => {
    expect(render({ endpoints: ["custom:lab"], endpointSync: "inSync" })).toMatch(/checked.*Lab/);
    expect(render({ endpoints: ["custom:lab"], endpointSync: "pending" })).toContain("Send the update");
  });
  it("asks for protected storage before a choice can be made", () => {
    const html = render({ wall: "needsSetup" });
    expect(html).toContain("disabled");
    expect(html).toContain("Protect this machine’s key storage first");
  });
});
