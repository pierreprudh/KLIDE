import { describe, expect, it } from "vitest";
import { openPr, runOutcomeLabel, runOutcomesLabel } from "./runOutcomes";

describe("runOutcomeLabel", () => {
  it("says what became of the run's PR", () => {
    expect(runOutcomeLabel({ prNumber: 822, prUrl: "u", state: "merged", settledMs: 1 })).toBe("PR #822\u2003merged");
    expect(runOutcomeLabel({ prNumber: 9, prUrl: "u", state: "open" })).toBe("PR #9\u2003open");
    expect(runOutcomeLabel({ prNumber: 8, prUrl: "u", state: "closed", settledMs: 1 })).toBe("PR #8\u2003closed unmerged");
  });
});

describe("runOutcomesLabel", () => {
  const pr = (prNumber: number, state: "open" | "merged" | "closed") => ({ prNumber, prUrl: "u", state });
  it("names a single PR and counts several", () => {
    expect(runOutcomesLabel([pr(9, "open")])).toBe("PR #9\u2003open");
    expect(runOutcomesLabel([pr(9, "merged"), pr(8, "open"), pr(7, "merged")])).toBe("3 PRs\u20031 open, 2 merged");
    expect(runOutcomesLabel([pr(9, "closed"), pr(8, "merged")])).toBe("2 PRs\u20031 merged, 1 closed unmerged");
  });
});

describe("openPr", () => {
  const pr = (prNumber: number, state: "open" | "merged" | "closed") => ({ prNumber, prUrl: "u", state });
  it("names the last touched PR still open, and none once all are settled", () => {
    expect(openPr([pr(9, "merged"), pr(8, "open"), pr(7, "open")])?.prNumber).toBe(8);
    expect(openPr([pr(9, "merged"), pr(8, "closed")])).toBeNull();
    expect(openPr(undefined)).toBeNull();
  });
});
