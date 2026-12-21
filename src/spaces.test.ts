import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeSpace, loadSpaces, rememberSpaceProject, saveSpace, spaceAuthor, withProject, type Space } from "./spaces";
import { activateSpace, findSpaceProject, spaceLoginsMatch } from "./activateSpace";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./hooks/useUserInfo", () => ({ setGitHubUserInfo: vi.fn() }));

const work: Space = { id: "work", name: "Work", github: "work", author: "A", email: "a@example.org", folders: ["/code/work"], provider: "codex", account: "client" };
const personal: Space = { id: "home", name: "Home", github: "", email: "", folders: ["/code/home"] };

describe("spaces", () => {
  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
    vi.stubGlobal("window", new EventTarget());
    invoke.mockReset().mockImplementation(async (name, args) => {
      if (name === "github_accounts") return { pinned: "home" };
      if (name === "github_set_account") return { login: args.login };
      if (name === "accounts_list") return { accounts: [{ name: "client", active: false }] };
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("opens the next project that still exists when the last one is gone", async () => {
    const space = { ...personal, lastRoot: "/code/gone", folders: ["/code/gone", "/code/old", "/code/home"] };
    const missing = "Invalid workspace root: No such file or directory (os error 2)";
    invoke.mockImplementation(async (_name, args) => {
      if (args.workspaceRoot !== "/code/home") throw missing;
      return [];
    });
    expect(await findSpaceProject(space)).toEqual({ root: "/code/home", gone: "/code/gone" });
    invoke.mockRejectedValue(missing);
    expect(await findSpaceProject(space)).toEqual({ root: undefined, gone: "/code/gone" });
    expect(await findSpaceProject({ ...personal, folders: [] })).toEqual({ root: undefined, gone: undefined });
  });

  it("keeps a project it can't read, so the reason is shown", async () => {
    invoke.mockRejectedValue("Permission denied (os error 13)");
    expect(await findSpaceProject(personal)).toEqual({ root: "/code/home", gone: undefined });
  });

  it("only updates the chosen space's project and author", () => {
    saveSpace(personal);
    saveSpace(work);
    rememberSpaceProject("/code/new");
    expect(activeSpace()?.lastRoot).toBe("/code/new");
    expect(loadSpaces()[0]).toEqual(personal);
    expect(spaceAuthor("/code/work-worktrees/feature")).toEqual({ name: "A", email: work.email });
    expect(spaceAuthor("/code/work2")).toBeNull();
    saveSpace(withProject(personal, "/code/home"));
    expect(spaceAuthor("/code/work")).toBeNull();
  });
  it("preserves old spaces without guessing an author or login", () => {
    localStorage.setItem("klide.spaces", JSON.stringify([null, personal]));
    expect(loadSpaces()).toEqual([personal]);
    expect(activeSpace()).toBeUndefined();
  });
  it("activates a saved CLI account and pins GitHub before opening", async () => {
    await activateSpace(work, "/code/work");
    expect(invoke).toHaveBeenCalledWith("account_activate", { provider: "codex", name: "client" });
    expect(invoke).toHaveBeenCalledWith("github_set_account", { login: "work" });
    expect(activeSpace()?.id).toBe("work");
  });
  it("restores the GitHub pin on a refused live-session switch", async () => {
    saveSpace(personal);
    invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "accounts_list") return { accounts: [{ name: "client", active: false }] };
      if (cmd === "github_accounts") return { pinned: "home" };
      if (cmd === "github_set_account") return { login: args.login };
      if (cmd === "account_activate") throw new Error("Live session");
    });
    await expect(activateSpace(work, "/code/work")).rejects.toThrow("Live session");
    expect(invoke).toHaveBeenLastCalledWith("github_set_account", { login: "home" });
    expect(activeSpace()?.id).toBe("home");
  });
  it("leaves an unsaved CLI login intact", async () => {
    invoke.mockResolvedValueOnce([]).mockResolvedValueOnce({ accounts: [{ name: "client" }], currentUnsaved: { email: "alex@example.com" } });
    await expect(activateSpace(work, "/code/work")).rejects.toThrow("Save the current CLI login");
    expect(invoke.mock.calls.map(c => c[0])).toEqual(["list_dir", "accounts_list"]);
  });
  it("never switches accounts during boot restore", async () => {
    invoke.mockImplementation(async cmd => {
      if (cmd === "github_accounts") return { pinned: "work" };
      if (cmd === "github_current_user") return { login: "work" };
      if (cmd === "accounts_list") return { accounts: [{ name: "client", active: false }] };
    });
    expect(await spaceLoginsMatch(work)).toBe(false);
    expect(invoke.mock.calls.map(c => c[0])).toEqual(["github_accounts", "github_current_user", "accounts_list"]);
  });
  it("stops before touching logins if the project directory is gone", async () => {
    invoke.mockRejectedValueOnce(new Error("Missing directory"));
    await expect(activateSpace(work, "/code/work")).rejects.toThrow("Missing directory");
    expect(invoke.mock.calls).toEqual([["list_dir", { workspaceRoot: "/code/work", path: "/code/work/." }]]);
    expect(activeSpace()).toBeUndefined();
  });
  it("rejects a missing snapshot before switching GitHub", async () => {
    await expect(activateSpace({ ...work, account: "gone" }, "/code/work")).rejects.toThrow("missing");
    expect(invoke.mock.calls.map(c => c[0])).toEqual(["list_dir", "accounts_list"]);
  });
});
