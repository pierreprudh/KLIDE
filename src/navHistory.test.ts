import { describe, expect, it } from "vitest";
import { EMPTY_NAV, landed, stepTarget, visit, type NavPlace, type NavStack } from "./navHistory";

const chat = (conversationId: string | null, root = "/a"): NavPlace => ({
  root, overlay: null, base: { kind: "focus" }, conversationId,
});
const git: NavPlace = { ...chat("x"), overlay: "git-review" };
const walk = (...places: (NavPlace | null)[]) => places.reduce<NavStack>(visit, EMPTY_NAV);
const all = () => true;

describe("navigation history", () => {
  it("records each new place once", () => {
    const stack = walk(chat(null), chat("x"), chat("x"), git);
    expect(stack.places).toHaveLength(3);
    expect(stack.index).toBe(2);
  });

  it("treats a full-window view as one place, whatever it covers", () => {
    expect(walk(git, { ...git, conversationId: "y" }).places).toHaveLength(1);
  });

  it("drops what was ahead when you go somewhere new", () => {
    const stack = visit({ ...walk(chat("x"), chat("y"), git), index: 0 }, chat("z"));
    expect(stack.places.map((p) => p.conversationId)).toEqual(["x", "z"]);
  });

  it("goes back to the last named place from an unnamed one", () => {
    const stack = walk(chat("x"), chat("y"), null);
    expect(stepTarget(stack, -1, all)).toBe(1);
    expect(stepTarget(walk(chat("x"), chat("y")), -1, all)).toBe(0);
  });

  it("steps over a deleted conversation", () => {
    const stack = walk(chat("x"), chat("gone"), chat("y"));
    expect(stepTarget(stack, -1, (p) => p.conversationId !== "gone")).toBe(0);
    expect(stepTarget(walk(chat("gone"), chat("y")), -1, (p) => p.conversationId !== "gone")).toBeNull();
  });

  it("has nowhere to go at either end", () => {
    const stack = walk(chat("x"));
    expect(stepTarget(stack, -1, all)).toBeNull();
    expect(stepTarget(stack, 1, all)).toBeNull();
    expect(stepTarget(EMPTY_NAV, -1, all)).toBeNull();
  });

  it("keeps what is ahead when a step lands slightly elsewhere", () => {
    const stack = landed({ ...walk(chat("x"), chat("y"), git), index: 1 }, chat("z"));
    expect(stack.places.map((p) => p.conversationId)).toEqual(["x", "z", "x"]);
    expect(stack.index).toBe(1);
  });

  it("keeps the last fifty places", () => {
    const stack = walk(...Array.from({ length: 60 }, (_, i) => chat(String(i))));
    expect(stack.places).toHaveLength(50);
    expect(stack.places[stack.index].conversationId).toBe("59");
  });
});
