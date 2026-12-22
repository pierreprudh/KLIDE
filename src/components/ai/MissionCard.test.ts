import { describe, expect, it } from "vitest";
import { parsePlanMissionReceipt, missionRouteHasSameBrand, editChain, holdsNewerText } from "./MissionCard";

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

describe("holdsNewerText", () => {
  const edit = { oldContent: "a", newContent: "b", isCreate: false };
  it("lets an untouched file flip either way", () => {
    expect(holdsNewerText(edit, "old", "b")).toBe(false);
    expect(holdsNewerText(edit, "new", "a")).toBe(false);
    expect(holdsNewerText({ ...edit, isCreate: true }, "new", null)).toBe(false);
  });
  it("keeps a file somebody changed since", () => {
    expect(holdsNewerText(edit, "old", "b and more")).toBe(true);
    expect(holdsNewerText(edit, "new", "a and more")).toBe(true);
    expect(holdsNewerText({ ...edit, isCreate: true }, "new", "theirs")).toBe(true);
  });
});
