import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import machineGithubRs from "../../../src-tauri/src/machine_github.rs?raw";
import machinesRs from "../../../src-tauri/src/machines.rs?raw";
import machinesTs from "../../ipc/machines.ts?raw";
import type { GithubBotState, Machine, MachineStatus } from "../../ipc/machines";
import { MachineGithubBot } from "./MachineGithubBot";
import { githubBotLine, parseAppId } from "./githubBotLine";

const machine: Machine = { id: "vps", label: "VPS", sshHost: "klide@vps" };
function status(githubBot: GithubBotState, os: "linux" | "macos" = "linux", githubBotRepo?: string): MachineStatus {
  return {
    id: "vps", label: "VPS", sshHost: "klide@vps", ready: true, caption: "", facts: [], checkout: null,
    target: { os, arch: "x86_64" },
    setup: { connection: "connected", host: "ready", claude: "ready", project: "notSelected", githubBot, githubBotRepo },
  };
}
const render = (s: MachineStatus | null, m: Machine = machine) =>
  renderToStaticMarkup(<MachineGithubBot machine={m} status={s} workspaceRoot="/src/klide" disabled={false} onCheck={() => {}} />);

describe("the machine row's klide-bot line", () => {
  it("says what the machine proved, quietly, and nothing when off", () => {
    expect(githubBotLine("ready")).toBe("Opens PRs as klide-bot");
    expect(githubBotLine("notInstalled", "pierreprudh/KLIDE")).toBe("GitHub: klide-bot isn’t installed on pierreprudh/KLIDE");
    expect(githubBotLine("keyMissing")).toBe("GitHub: key missing on the machine");
    expect(githubBotLine("macKeyMissing")).toBe("GitHub: add the klide-bot key on this Mac");
    expect(githubBotLine("off")).toBeNull();
    expect(githubBotLine("unknown")).toBeNull();
    expect(githubBotLine(undefined)).toBeNull();
  });
  it("covers every state Rust can send", () => {
    const body = machinesRs.slice(machinesRs.indexOf("fn github_bot_state("), machinesRs.indexOf("fn elapsed_ms("));
    const rust = [...body.matchAll(/Some\("[a-zA-Z]+"\) => "([a-zA-Z]+)"/g)].map((m) => m[1]);
    for (const state of ["unavailable", "macKeyMissing", ...rust]) {
      expect(machinesTs).toContain(`"${state}"`);
      if (state !== "unknown") expect(githubBotLine(state as GithubBotState), state).not.toBeNull();
    }
  });
  it("takes a whole positive App id only", () => {
    expect(parseAppId(" 5890720 ")).toBe(5890720);
    for (const bad of ["", "0", "-1", "12a", "1.5", "9".repeat(16)]) expect(parseAppId(bad), bad).toBeNull();
  });
});

describe("Opens PRs as klide-bot", () => {
  it("is off until the switch is on, and says so", () => {
    const html = render(status("off"));
    expect(html).toContain("Opens PRs as klide-bot");
    expect(html).not.toContain("checked=\"\"");
    expect(html).toContain(">Off<");
  });
  it("shows the verified line once on", () => {
    const html = render(status("ready"), { ...machine, githubBot: true });
    expect(html).toContain("checked=\"\"");
    expect(html).toContain("data-tone=\"ok\"");
  });
  it("names the repository klide-bot is missing from", () => {
    expect(render(status("notInstalled", "linux", "o/r"))).toContain("isn’t installed on o/r");
  });
  it("offers no switch off Linux", () => {
    const html = render(status("off", "macos"));
    expect(html).toContain("available on Linux machines");
    expect(html).not.toContain("type=\"checkbox\"");
  });
});

describe("the klide-bot wire", () => {
  it("calls only commands machine_github.rs defines", () => {
    const invoked = [...machinesTs.matchAll(/invoke(?:<[^>]*>)?\("(klide_bot_app_[a-z_]*|machine_github_bot)"/g)].map((m) => m[1]);
    expect(invoked.sort()).toEqual(["klide_bot_app_choose_key", "klide_bot_app_remove_key", "klide_bot_app_set_id", "klide_bot_app_settings", "machine_github_bot"]);
    for (const command of invoked) expect(machineGithubRs).toMatch(new RegExp(`#\\[tauri::command\\]\\s*pub async fn ${command}\\(`));
  });
});
