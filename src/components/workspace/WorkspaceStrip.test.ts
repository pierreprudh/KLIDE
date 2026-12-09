// The Workspace strip's pure parts: which conversations a group shows, how the
// arrow keys move along the strip, and what a screen reader hears.

import { describe, expect, it } from "vitest";

import type { Conversation } from "../ai/types";
import { closeLanding, groupConversations, moveKey, runStatus, stepIndex, waitingPhrase } from "./WorkspaceStrip";

const convo = (id: string, updatedAt: number) => ({ id, updatedAt }) as Conversation;

describe("groupConversations", () => {
  it("keeps a conversation that must stay visible even when it is old", () => {
    const all = [convo("a", 5), convo("b", 4), convo("c", 3), convo("d", 2), convo("old", 1)];
    const shown = groupConversations(all, (id) => id === "old", 3).map((c) => c.id);
    expect(shown).toEqual(["a", "b", "old"]);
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
