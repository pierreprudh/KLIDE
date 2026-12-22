import { describe, expect, it } from "vitest";
import { pairLetters } from "./LetterMorph";

describe("letters of a morphing label", () => {
  it("pairs letters by place and leaves the longer label's tail alone", () => {
    expect(pairLetters("On", "One…")).toEqual([{ from: "O", to: "O" }, { from: "n", to: "n" }, { from: undefined, to: "e" }, { from: undefined, to: "…" }]);
    expect(pairLetters("ab", "")).toEqual([{ from: "a", to: undefined }, { from: "b", to: undefined }]);
  });
});
