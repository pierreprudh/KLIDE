// The Workspace strip's pure parts: which conversations a group shows, how the
// arrow keys move along the strip, and what a screen reader hears.

import { describe, expect, it } from "vitest";

import type { Conversation } from "../ai/types";
import { capFor, closeLanding, groupConversations, moveTo, reorderOpen, moveKey, runStatus, stepIndex, waitingPhrase } from "./WorkspaceStrip";

const convo = (id: string, updatedAt: number) => ({ id, updatedAt }) as Conversation;

describe("groupConversations", () => {
  it("shows only open conversations, in tab order, plus any that needs you", () => {
    const all = [convo("a", 5), convo("b", 4), convo("c", 3), convo("ask", 2), convo("old", 1)];
    const shown = groupConversations(all, ["old", "b", "gone"], (id) => id === "ask").map((c) => c.id);
    expect(shown).toEqual(["old", "b", "ask"]);
  });

  it("shows nothing for a project with no open tabs", () => {
    expect(groupConversations([convo("a", 1)], [], () => false)).toEqual([]);
  });
});

describe("tab order", () => {

  it("writes a group's dragged order back without touching other groups", () => {
    expect(reorderOpen(["x", "a", "y", "b"], ["b", "a"])).toEqual(["x", "y", "b", "a"]);
  });

  it("keeps a needs-you tab the drag passed out of the open list", () => {
    expect(reorderOpen(["a", "b"], ["b", "ask", "a"], "a")).toEqual(["b", "a"]);
    // Dragging the needs-you tab itself keeps it, where it was dropped.
    expect(reorderOpen(["a", "b"], ["ask", "a", "b"], "ask")).toEqual(["ask", "a", "b"]);
  });

  it("moves a tab to the slot it was dropped on", () => {
    expect(moveTo(["a", "b", "c", "d"], "a", 3)).toEqual(["b", "c", "a", "d"]);
    expect(moveTo(["a", "b", "c", "d"], "d", 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveTo(["a", "b", "c", "d"], "b", 4)).toEqual(["a", "c", "d", "b"]);
    expect(moveTo(["a", "b", "c", "d"], "b", 2)).toEqual(["a", "b", "c", "d"]);
  });
});

describe("strip keyboard", () => {
  it("maps arrows, Home and End and ignores the rest", () => {
    expect(moveKey("ArrowLeft")).toBe("prev");
    expect(moveKey("ArrowRight")).toBe("next");
    expect(moveKey("Home")).toBe("first");
    expect(moveKey("End")).toBe("last");
    expect(moveKey("ArrowDown")).toBeNull();
  });

  it("wraps at both ends and starts from an edge when nothing is focused", () => {
    expect(stepIndex(4, 5, "next")).toBe(0);
    expect(stepIndex(0, 5, "prev")).toBe(4);
    expect(stepIndex(-1, 5, "next")).toBe(0);
    expect(stepIndex(-1, 5, "prev")).toBe(4);
    expect(stepIndex(2, 5, "first")).toBe(0);
    expect(stepIndex(2, 5, "last")).toBe(4);
    expect(stepIndex(0, 0, "next")).toBe(-1);
  });
});

describe("what a screen reader hears", () => {
  it("names where a conversation is and what it waits on", () => {
    expect(runStatus({ current: true, split: false, status: "needs-you" })).toEqual(["open", "needs you"]);
    expect(runStatus({ current: false, split: true, status: "running" })).toEqual(["open beside", "running"]);
    expect(runStatus({ current: false, split: false, status: "finished-unseen" })).toEqual(["finished"]);
    expect(runStatus({ current: false, split: false, status: "idle" })).toEqual([]);
  });

  it("counts waiting conversations in words", () => {
    expect(waitingPhrase(1)).toBe("1 conversation needs you");
    expect(waitingPhrase(3)).toBe("3 conversations need you");
  });
});

describe("closeLanding", () => {
  const tabs = [{ id: "a" }, { id: "b" }, { id: "c" }];
  it("lands on the tab to the right, else the left, else nowhere", () => {
    expect(closeLanding(tabs, "b")?.id).toBe("c");
    expect(closeLanding(tabs, "c")?.id).toBe("b");
    expect(closeLanding([{ id: "a" }], "a")).toBeNull();
    expect(closeLanding(tabs, "missing")).toBeNull();
  });
});

describe("capFor", () => {
  const runs = (...widths: number[]) => widths.map((width) => ({ width, extra: 0 }));

  it("leaves titles alone while they fit", () => {
    expect(capFor({ fixed: 100, runs: runs(150, 120) }, 400)).toBe(180);
  });

  it("shares what is left, without touching a title already shorter", () => {
    // 400 - 100 = 300 for 80 + two long ones: 110 each.
    expect(capFor({ fixed: 100, runs: runs(80, 180, 180) }, 400)).toBeCloseTo(110, 0);
  });

  it("counts the open conversation's extra width", () => {
    const cap = capFor({ fixed: 0, runs: [{ width: 180, extra: 40 }, { width: 180, extra: 0 }] }, 240);
    expect(cap).toBeCloseTo(100, 0);
  });

  it("spreads logos over the room there is, rather than show a letter or two", () => {
    expect(capFor({ fixed: 0, runs: runs(180, 180, 180) }, 200)).toBeCloseTo(66.6, 0);
    // A short title is a logo as wide as the others.
    expect(capFor({ fixed: 0, runs: runs(50, 180, 180, 180) }, 200)).toBeCloseTo(50, 0);
  });

  it("stops at the logo itself when even that does not fit", () => {
    expect(capFor({ fixed: 500, runs: runs(180) }, 100)).toBe(34);
  });

  it("never overflows the room it was given", () => {
    for (let room = 240; room < 800; room += 7) {
      const cap = capFor({ fixed: 20, runs: runs(180, 180, 95) }, room);
      const total = 20 + [180, 180, 95].reduce((sum, w) => sum + Math.min(w, cap), 0);
      expect(total).toBeLessThanOrEqual(room);
    }
  });
});
