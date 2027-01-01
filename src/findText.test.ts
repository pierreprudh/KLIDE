import { describe, expect, it } from "vitest";
import { findInDiff } from "./components/pr/PrFind";
import { parseDiffBlocks } from "./components/diffView";
import { placesOf } from "./findText";

describe("finding words", () => {
  it("is literal and blind to capitals", () => {
    expect(placesOf("a.b A.B axb", "a.b")).toEqual([{ at: 0, length: 3 }, { at: 4, length: 3 }]);
    expect(placesOf("f(x) [y]", "(x) [")).toEqual([{ at: 1, length: 5 }]);
    expect(placesOf("anything", "")).toEqual([]);
  });

  it("keeps its place after a letter whose small form is longer", () => {
    expect(placesOf("İİ chart", "chart")).toEqual([{ at: 3, length: 5 }]);
  });
});

describe("finding in a diff", () => {
  const blocks = parseDiffBlocks(["diff --git a/src/chart.ts b/src/chart.ts", "@@ -12,2 +12,2 @@ function chart() {", "-chart(chart);", "+draw(12);"]);

  it("reads paths, bands and code, and says which match on the row", () => {
    expect(findInDiff(blocks, "chart")).toEqual([{ row: 0, nth: 0 }, { row: 1, nth: 0 }, { row: 2, nth: 0 }, { row: 2, nth: 1 }]);
  });

  it("leaves line numbers and signs out", () => {
    expect(findInDiff(blocks, "12")).toEqual([{ row: 3, nth: 0 }]);
    expect(findInDiff(blocks, "+draw")).toEqual([]);
  });
});
