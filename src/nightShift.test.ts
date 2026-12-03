import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Recap, RecapLivePr, RecapPr } from "./ipc/git";
import {
  FIRST_LOOK_WINDOW_MS, fixesRequested, lastSeenRecap, markRecapSeen, mergeablePrs, prOutcome, prStatusText,
  recapCounts, recapToNotify, recapToastText, rememberFixRequested,
} from "./nightShift";
import { memoryStorage } from "./testStorage";

function live(over: Partial<RecapLivePr> = {}): RecapLivePr {
  return { state: "open", review: "pass", reviewDescription: "", headOid: "abc", isDraft: false, author: "klide-bot", ...over };
}

function pr(number: number, over: Partial<RecapPr> = {}): RecapPr {
  return { number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, verdict: "pending", fix: "", state: "open", live: null, ...over };
}

function recap(number: number, createdAtMs: number, prs: RecapPr[] = [pr(1)], error: string | null = null): Recap {
  return { number, title: `Night ${number}`, url: "", issueState: "open", createdAtMs, updatedAtMs: createdAtMs, job: "audit", prs, error };
}

describe("row wording", () => {
  it("says what the review decided", () => {
    expect(prStatusText(pr(1, { verdict: "pass" }))).toBe("Passed review");
    expect(prStatusText(pr(1, { verdict: "fail", fix: "Handle the empty list" }))).toBe("Needs fixes — Handle the empty list");
    expect(prStatusText(pr(1, { verdict: "fail" }))).toBe("Needs fixes");
    expect(prStatusText(pr(1, { verdict: "pending" }))).toBe("Reviewing…");
    expect(prStatusText(pr(1, { state: "merged", verdict: "pass" }))).toBe("Merged");
    expect(prStatusText(pr(1, { state: "closed" }))).toBe("Closed without merging");
  });

  it("trusts GitHub's live state over a lagging recap", () => {
    expect(prOutcome(pr(1, { verdict: "pending", live: live({ review: "fail" }) }))).toBe("fail");
    expect(prOutcome(pr(1, { verdict: "pass", state: "open", live: live({ state: "merged" }) }))).toBe("merged");
    expect(prOutcome(pr(1, { verdict: "pass", live: live({ review: "none" }) }))).toBe("reviewing");
    expect(prStatusText(pr(1, { live: live({ review: "error" }) }))).toMatch(/^No verdict/);
  });

  it("offers merge only for passed open PRs", () => {
    const r = recap(9, 0, [pr(1, { verdict: "pass" }), pr(2, { verdict: "fail" }), pr(3, { verdict: "pass", live: live({ state: "merged" }) })]);
    expect(mergeablePrs(r).map(p => p.number)).toEqual([1]);
  });
});

describe("morning toast", () => {
  it("counts the night", () => {
    const r = recap(9, 0, [
      pr(1, { verdict: "pass" }), pr(2, { verdict: "pass" }), pr(3, { state: "merged" }),
      pr(4, { verdict: "fail" }), pr(5, { verdict: "fail" }),
    ]);
    expect(recapCounts(r)).toEqual({ total: 5, passed: 3, needFixes: 2, reviewing: 0 });
    expect(recapToastText(r)).toBe("Night shift: 5 PRs · 3 passed · 2 need fixes");
    expect(recapToastText(recap(9, 0, [pr(1, { verdict: "fail" })]))).toBe("Night shift: 1 PR · 1 needs fixes");
  });
});

describe("new recap since last seen", () => {
  const now = Date.UTC(2026, 11, 3, 8);
  const lastNight = now - 3 * 60 * 60 * 1000;

  it("announces a recent recap on a first look", () => {
    expect(recapToNotify([recap(7, lastNight)], null, now)?.number).toBe(7);
  });

  it("stays quiet about a stale recap on a first look", () => {
    expect(recapToNotify([recap(7, now - FIRST_LOOK_WINDOW_MS - 1)], null, now)).toBeNull();
  });

  it("announces each recap once", () => {
    const r = recap(7, lastNight);
    expect(recapToNotify([r], { number: 7, createdAtMs: lastNight }, now)).toBeNull();
    expect(recapToNotify([r, recap(8, now - 1000)], { number: 7, createdAtMs: lastNight }, now)?.number).toBe(8);
    expect(recapToNotify([recap(6, lastNight - 1)], { number: 7, createdAtMs: lastNight }, now)).toBeNull();
  });

  it("skips recaps it cannot read or that are empty", () => {
    expect(recapToNotify([recap(7, lastNight, [], "bad block"), recap(8, lastNight, [])], null, now)).toBeNull();
  });

  describe("remembered", () => {
    beforeEach(() => { vi.stubGlobal("localStorage", memoryStorage()); });

    it("keeps the newest seen recap per repository", () => {
      expect(lastSeenRecap("o/r")).toBeNull();
      markRecapSeen("o/r", recap(8, 200));
      markRecapSeen("o/r", recap(7, 100));
      expect(lastSeenRecap("o/r")).toEqual({ number: 8, createdAtMs: 200 });
      expect(lastSeenRecap("o/other")).toBeNull();
    });

    it("remembers a fix request per recap", () => {
      rememberFixRequested("o/r", 9, 712);
      rememberFixRequested("o/r", 9, 712);
      expect(fixesRequested("o/r", 9)).toEqual([712]);
      expect(fixesRequested("o/r", 10)).toEqual([]);
    });

    it("survives storage that throws", () => {
      vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } });
      expect(lastSeenRecap("o/r")).toBeNull();
      expect(() => markRecapSeen("o/r", recap(1, 1))).not.toThrow();
    });
  });
});
