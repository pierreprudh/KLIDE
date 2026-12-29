// The Workspace strip's pure parts: which conversations a group shows, how the
// arrow keys move along the strip, and what a screen reader hears.

import { describe, expect, it } from "vitest";

import type { Conversation } from "../ai/types";
import { fitRuns, hasRoomToSpare, closeLanding, groupConversations, moveTo, reorderOpen, moveKey, runStatus, stepIndex, waitingPhrase } from "./WorkspaceStrip";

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
    expect(runStatus({ current: false, split: false, status: "failed-unseen" })).toEqual(["failed"]);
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

describe("fitRuns", () => {
  const runs = (...widths: number[]) => widths.map((width) => ({ width }));

  it("leaves titles alone while they fit", () => {
    expect(fitRuns({ fixed: 100, runs: runs(150, 120) }, 400)).toEqual({ cap: 180, titled: 2 });
  });

  it("shares what is left, without touching a title already shorter", () => {
    // 400 - 100 = 300 for 80 + two long ones: 110 each.
    const fit = fitRuns({ fixed: 100, runs: runs(80, 180, 180) }, 400);
    expect(fit.titled).toBe(3);
    expect(fit.cap).toBeCloseTo(110, 0);
  });

  it("gives the open conversation more of its title", () => {
    const fit = fitRuns({ fixed: 0, runs: [{ width: 180, current: true }, { width: 180 }] }, 240);
    expect(fit.titled).toBe(1);
    expect(fit.cap).toBeCloseTo(100, 0);
  });

  it("never squeezes the open conversation to a few letters", () => {
    const open = { width: 180, current: true };
    // Its 132px and a logo are more than there is room for: the strip scrolls.
    expect(fitRuns({ fixed: 100, runs: [open, { width: 180 }] }, 200).titled).toBe(0);
    // Another title shows only in what those 132px leave.
    expect(fitRuns({ fixed: 0, runs: [open, { width: 180 }] }, 132 + 80)).toEqual({ cap: expect.closeTo(80, 0), titled: 1 });
  });

  it("keeps the titles there is room for when they do not all fit", () => {
    // Three logos would leave 98px empty; two titles share it, one stays a logo.
    const fit = fitRuns({ fixed: 0, runs: runs(180, 180, 180) }, 200);
    expect(fit.titled).toBe(2);
    expect(fit.cap).toBeCloseTo(83, 0);
  });

  it("shows only logos when there is no room for one title", () => {
    expect(fitRuns({ fixed: 500, runs: runs(180, 180) }, 100).titled).toBe(0);
  });

  it("never overflows, nor leaves room a title could use", () => {
    for (let room = 125; room < 800; room += 7) {
      const { cap, titled } = fitRuns({ fixed: 20, runs: runs(180, 180, 180) }, room);
      const total = 20 + titled * Math.min(180, cap) + (3 - titled) * 34;
      expect(total).toBeLessThanOrEqual(room);
      if (titled < 3) expect(room - total).toBeLessThan(76 - 34);
    }
  });
});

describe("room for the pull request numbers", () => {
  const strip = { fixed: 100, runs: [{ width: 180, current: true }, { width: 180 }, { width: 180 }] };
  it("is only there while no title is squeezed or hidden", () => {
    const spare = (room: number) => hasRoomToSpare(strip, fitRuns(strip, room));
    expect(spare(640)).toBe(true);
    expect(spare(600)).toBe(false);
    expect(spare(250)).toBe(false);
  });
});
