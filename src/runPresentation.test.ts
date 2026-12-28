import { describe, expect, it } from "vitest";
import {
  presentBoardSection,
  presentLifecycle,
  presentLiveDelegate,
  presentReasonTone,
  presentRunStatus,
  presentValidation,
  toneColor,
} from "./runPresentation";

describe("the one status vocabulary", () => {
  it("keeps a board row's waiting distinct from a live delegate's", () => {
    // The overlap that looks like a bug and is not. Both surfaces are correct
    // for their own vocabulary; see the note at the top of runPresentation.ts.
    // A run parked on a gate cannot proceed → Blocked.
    expect(presentRunStatus("waiting")).toEqual({ word: "Blocked", tone: "attention" });
    // A Delegate whose turn finished is idle at its composer, output on you →
    // Waiting.
    expect(presentLiveDelegate("waiting")).toEqual({ word: "Waiting", tone: "ready" });
    // Which means they must not share a colour either.
    expect(toneColor("attention")).not.toEqual(toneColor("ready"));
  });

  it("separates blocked-on-you from ready-to-read in the lifecycle", () => {
    expect(presentLifecycle("waiting").word).toBe("Blocked");
    expect(presentLifecycle("needs_review").word).toBe("Waiting");
  });

  it("names a section the same word as the rows inside it", () => {
    // A row in the `blocked` section reads "Blocked"; the heading must agree.
    expect(presentBoardSection("blocked")).toBe(presentRunStatus("waiting").word);
    expect(presentBoardSection("running")).toBe(presentRunStatus("running").word);
    expect(presentBoardSection("done")).toBe(presentRunStatus("done").word);
    expect(presentBoardSection("ready_for_review")).toBe(
      presentLifecycle("needs_review").word
    );
  });

  it("treats the two live-delegate spellings of working as one state", () => {
    // The activity timer emits `running`, the hook layer `working`.
    expect(presentLiveDelegate("running")).toEqual(presentLiveDelegate("working"));
  });

  it("only colours a board reason when it is danger", () => {
    expect(presentReasonTone("danger")).toBe(toneColor("bad"));
    for (const tone of ["active", "warn", "accent", "success", "subtle"] as const) {
      expect(presentReasonTone(tone)).toBe(toneColor("quiet"));
    }
  });

  it("does not assert a verdict for an unknown validation status", () => {
    expect(presentValidation("passed")).toBe("settled");
    expect(presentValidation("failed")).toBe("bad");
    expect(presentValidation("unverified")).toBe("attention");
    expect(presentValidation("skipped")).toBe("quiet");
    // The parser's tolerance member: a durable log carried a word this build
    // doesn't know. Rendered, but never asserted as a verdict.
    expect(presentValidation("unknown")).toBe("quiet");
    expect(presentValidation(null)).toBe("quiet");
    expect(presentValidation(undefined)).toBe("quiet");
  });
});
