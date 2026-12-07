import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import type { Machine, MachineStatus } from "../../ipc/machines";
import { KeySync } from "./MachineCredentials";

const machine: Machine = { id: "mini", label: "Mini", sshHost: "dev@mini", syncKeys: true };
function status(os: "linux" | "macos" | "windows", wall: "ready" | "unsupported" | "needsSetup"): MachineStatus {
  return {
    id: "mini", label: "Mini", sshHost: "dev@mini", ready: true, caption: "", facts: [], checkout: null,
    target: { os, arch: "aarch64" },
    setup: { connection: "connected", host: "ready", claude: "ready", project: "notSelected", wall, keySync: "inSync", apiKeys: [] },
  } as MachineStatus;
}
const render = (s: MachineStatus) => renderToStaticMarkup(<KeySync machine={machine} status={s} disabled={false} onProtect={() => {}} onCheck={() => {}} />);

describe("API key sync on a machine", () => {
  it("offers sync on a Mac whose helper holds keys in memory, and says where they live", () => {
    const html = render(status("macos", "ready"));
    expect(html).toContain("Sync this Mac’s API keys");
    expect(html).toContain("Kept in the helper’s memory only; after the machine restarts, Klide sends them again when you next use it.");
  });
  it("asks an older Mac helper to update rather than offering sync", () => {
    const html = render(status("macos", "unsupported"));
    expect(html).not.toContain("Sync this Mac’s API keys");
    expect(html).toContain("Update the Klide helper on Mini to sync API keys.");
  });
  it("keeps Linux as it was and Windows unsupported", () => {
    const linux = render(status("linux", "ready"));
    expect(linux).toContain("Sync this Mac’s API keys");
    expect(linux).not.toContain("helper’s memory");
    expect(render(status("windows", "unsupported"))).toContain("Key sync is available on Linux and macOS machines.");
  });
});
