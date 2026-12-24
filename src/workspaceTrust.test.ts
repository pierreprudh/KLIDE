import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const confirm = vi.hoisted(() => vi.fn());
vi.mock("./confirmAction", () => ({ confirmAction: confirm }));

import { attemptIsFor, confirmLinkedFolder, migrateTrustOnce, resetTrustMigrationForTests, restrictedFolderMessage } from "./workspaceTrust";

describe("restricted folders", () => {
  const values = new Map<string, string>();
  beforeEach(() => {
    values.clear();
    confirm.mockReset();
    resetTrustMigrationForTests();
    vi.stubGlobal("window", {});
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("trusts recents and the older consent's folders once, then never again", async () => {
    values.set("klide.trustedWorkspaces.v1", JSON.stringify(["/approved", "/repo"]));
    const grant = vi.fn().mockResolvedValue(undefined);
    await migrateTrustOnce(["/repo", "/work"], grant);
    expect(grant).toHaveBeenCalledWith(["/repo", "/work", "/approved"]);
    resetTrustMigrationForTests();
    await migrateTrustOnce(["/later"], grant);
    expect(grant).toHaveBeenCalledOnce();
  });

  it("a failed grant is retried on the next launch", async () => {
    const grant = vi.fn().mockRejectedValueOnce(new Error("disk")).mockResolvedValue(undefined);
    await migrateTrustOnce(["/repo"], grant);
    resetTrustMigrationForTests();
    await migrateTrustOnce(["/repo"], grant);
    expect(grant).toHaveBeenCalledTimes(2);
    expect(values.get("klide.trust.migrated.v1")).toBe("1");
  });

  it("a link to a trusted folder opens without asking", async () => {
    expect(await confirmLinkedFolder("/repo", async () => ({ trusted: true, gitPaused: false }))).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("a link to any other folder asks, and a no opens nothing", async () => {
    confirm.mockResolvedValue(false);
    expect(await confirmLinkedFolder("/download", async () => ({ trusted: false, gitPaused: true }))).toBe(false);
    expect(await confirmLinkedFolder("/download", async () => { throw new Error("ipc"); })).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("a reminder is about the open folder or somewhere inside it, nothing beside it", () => {
    expect(attemptIsFor("/repo", "/repo")).toBe(true);
    expect(attemptIsFor("/repo", "/repo/.klide/worktrees/a")).toBe(true);
    expect(attemptIsFor("/repo", "/repo-other")).toBe(false);
    expect(attemptIsFor("/repo/", "/repo/sub")).toBe(true);
  });

  it("says what was skipped once something tried to run", () => {
    expect(restrictedFolderMessage(false)).toContain("hooks and programs are off");
    expect(restrictedFolderMessage(false, true)).toContain("hooks were skipped");
    expect(restrictedFolderMessage(true, true)).toContain("Git is paused");
  });
});
