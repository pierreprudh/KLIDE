import { describe, expect, it } from "vitest";
import { runOutcomeLabel } from "./runOutcomes";

describe("runOutcomeLabel", () => {
  it("says what became of the run's PR", () => {
    expect(runOutcomeLabel({ prNumber: 822, prUrl: "u", state: "merged", settledMs: 1 })).toBe("PR #822 · merged");
    expect(runOutcomeLabel({ prNumber: 9, prUrl: "u", state: "open" })).toBe("PR #9 · open");
    expect(runOutcomeLabel({ prNumber: 8, prUrl: "u", state: "closed", settledMs: 1 })).toBe("PR #8 · closed unmerged");
  });
});
