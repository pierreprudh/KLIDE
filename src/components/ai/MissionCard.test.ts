import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { parsePlanMissionReceipt, missionRouteHasSameBrand, editChain, flipEdit } from "./MissionCard";

vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke: vi.fn() }));

describe("parsePlanMissionReceipt", () => {
  it("reads a plan receipt and its route", () => {
    const receipt = parsePlanMissionReceipt(JSON.stringify({
      schemaVersion: 1, action: "plan", missionId: "ship-mission-1", title: "Ship /mission",
      route: { workerKind: "harness", provider: "anthropic", model: "claude-sonnet-5-5", requireDiffReview: true },
    }));
    expect(receipt).toEqual({
      missionId: "ship-mission-1", title: "Ship /mission",
      route: { workerKind: "harness", provider: "anthropic", model: "claude-sonnet-5-5", requireDiffReview: true },
    });
  });
  it("is null for other receipts, errors and prose", () => {
    expect(parsePlanMissionReceipt(JSON.stringify({ action: "list", missions: [] }))).toBeNull();
    expect(parsePlanMissionReceipt("Mission orchestration requires Goal mode.")).toBeNull();
    expect(parsePlanMissionReceipt(JSON.stringify({ action: "plan" }))).toBeNull();
  });
  it("drops a malformed route rather than offering it", () => {
    expect(parsePlanMissionReceipt(JSON.stringify({ action: "plan", missionId: "m", title: "t", route: { provider: 1 } }))?.route).toBeUndefined();
  });
});

describe("Mission worker marks", () => {
  it("merges provider and model maker when they share a brand", () => {
    expect(missionRouteHasSameBrand("anthropic", "claude-sonnet-5")).toBe(true);
    expect(missionRouteHasSameBrand("openai", "gpt-5")).toBe(true);
    expect(missionRouteHasSameBrand("openrouter", "anthropic/claude-sonnet-5")).toBe(false);
    expect(missionRouteHasSameBrand("anthropic", "unknown-model")).toBe(false);
  });
});

describe("editChain", () => {
  const e = (id: string, path = "a.ts", workspaceRoot = "/w") => ({ id, path, workspaceRoot });
  const [a1, b1, a2, a3] = [e("a1"), e("b1", "b.ts"), e("a2"), e("a3")];
  const other = e("a-other", "a.ts", "/other-worktree");
  const edits = [a1, b1, other, a2, a3];
  const none = () => false;

  it("reverting an earlier edit first reverts the later ones to the same file, newest first", () => {
    expect(editChain(edits, a1, none, "revert").map((x) => x.id)).toEqual(["a3", "a2", "a1"]);
  });
  it("skips edits already reverted and files in another worktree", () => {
    const reverted = (x: { id: string }) => x.id === "a3";
    expect(editChain(edits, a2, reverted, "revert").map((x) => x.id)).toEqual(["a2"]);
  });
  it("applying a later edit first applies the earlier reverted ones, oldest first", () => {
    const reverted = (x: { id: string }) => ["a1", "a2", "a3"].includes(x.id);
    expect(editChain(edits, a2, reverted, "apply").map((x) => x.id)).toEqual(["a1", "a2"]);
  });
  it("an edit not in the list moves nothing", () => {
    expect(editChain(edits, e("ghost"), none, "revert")).toEqual([]);
  });
});

describe("flipEdit", () => {
  const edit = { workspaceRoot: "/w", path: "a.ts", oldContent: "a", newContent: "b", isCreate: false };
  const created = { ...edit, oldContent: "", isCreate: true };
  let disk: string | null;
  // Rust's side of the four commands, over one file.
  beforeEach(() => {
    vi.mocked(invoke).mockReset().mockImplementation(async (command, args) => {
      const { content, lastSeen } = (args ?? {}) as { content: string; lastSeen?: { text: string | null } };
      if (command === "path_exists") return disk !== null;
      if (command === "read_text_file") return disk;
      if (command === "delete_entry") { disk = null; return; }
      if (command !== "write_text_file") throw new Error(`unexpected ${command}`);
      if (lastSeen && lastSeen.text !== disk) throw "a.ts changed on disk since it was read, so nothing was written.";
      disk = content;
    });
  });
  const flipped = async (which: typeof edit, content: "old" | "new", live: string | null) => {
    disk = live;
    await flipEdit(which, content);
    return disk;
  };

  it("flips an untouched file either way", async () => {
    expect(await flipped(edit, "old", "b")).toBe("a");
    expect(await flipped(edit, "new", "a")).toBe("b");
    expect(await flipped(created, "new", null)).toBe("b");
    expect(await flipped(created, "old", "b")).toBeNull();
  });
  it("leaves a file somebody changed since, and says why", async () => {
    for (const [which, content, live] of [
      [edit, "old", "b and more"], [edit, "new", "a and more"], [created, "new", "theirs"], [created, "old", "b and more"],
    ] as const) {
      await expect(flipped(which, content, live)).rejects.toThrow("it has newer changes, so it was left as it is");
      expect(disk).toBe(live);
    }
  });
  it("brings back a file that is gone, and has nothing to undo for a created one", async () => {
    expect(await flipped(edit, "old", null)).toBe("a");
    expect(await flipped(created, "old", null)).toBeNull();
  });
});
