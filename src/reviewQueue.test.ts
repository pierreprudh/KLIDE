import { describe, expect, it } from "vitest";
import { canMerge, groupReviewQueue, overlapsOf, reviewGroup, reviewReasons, type ReviewFeature } from "./reviewQueue";

const passed = [{ name: "Tests", state: "SUCCESS" }];
const feature = (id: string, over: Partial<ReviewFeature> = {}): ReviewFeature => ({
  id, number: 1, title: id, summary: [], provider: "claude-code", running: false, isDraft: false, updatedAtMs: 1,
  additions: 10, deletions: 2, files: [`src/${id}.ts`, `src/${id}.test.ts`], checks: passed, mergeable: "MERGEABLE", ...over,
});

describe("review queue", () => {
  it("calls a small, tested, passing change ready", () => {
    const a = feature("a");
    expect(reviewReasons(a, [a])).toEqual([]);
    expect(reviewGroup(a, [a])).toBe("ready");
  });

  it("flags both sides of a shared file, but not a shared changelog", () => {
    const a = feature("a", { files: ["src/App.tsx", "src/a.test.ts", "CHANGELOG.md"] });
    const b = feature("b", { files: ["src/App.tsx", "src/b.test.ts", "CHANGELOG.md"] });
    const c = feature("c", { files: ["src/c.ts", "src/c.test.ts", "CHANGELOG.md"] });
    const all = [a, b, c];
    expect(overlapsOf(a, all)).toEqual([{ feature: b, files: ["src/App.tsx"] }]);
    expect(all.map(f => reviewGroup(f, all))).toEqual(["look", "look", "ready"]);
  });

  it("never calls missing or unavailable checks ready, nor lets them merge", () => {
    for (const checks of [null, []]) {
      const a = feature("a", { checks });
      expect(reviewGroup(a, [a])).toBe("look");
      expect(canMerge(a)).toBe(false);
    }
  });

  it("refuses a merge on failed checks, conflicts, drafts and running work", () => {
    const bad: Partial<ReviewFeature>[] = [
      { checks: [{ name: "Tests", state: "FAILURE" }] }, { mergeable: "CONFLICTING" }, { isDraft: true }, { running: true }, { number: null },
    ];
    for (const over of bad) expect(canMerge(feature("a", over))).toBe(false);
    expect(canMerge(feature("a"))).toBe(true);
  });

  it("keeps unfinished work apart until its checks settle", () => {
    const a = feature("a", { checks: [{ name: "Tests", state: "IN_PROGRESS" }] });
    expect(reviewGroup(a, [a])).toBe("working");
  });

  it("puts ready work first, oldest first", () => {
    const all = [feature("late", { updatedAtMs: 9 }), feature("run", { running: true }), feature("early"), feature("auth", { files: ["src/auth.ts", "src/auth.test.ts"] })];
    expect(groupReviewQueue(all).map(g => [g.group, g.features.map(f => f.id)])).toEqual([
      ["ready", ["early", "late"]], ["look", ["auth"]], ["working", ["run"]],
    ]);
  });
});
