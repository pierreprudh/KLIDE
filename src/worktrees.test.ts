import { describe, expect, it } from "vitest";
import { findLinkedWorktree } from "./worktrees";

const checkout = { path: "/project", branch: "main", bootstrapped: [] };
const linked = { path: "/elsewhere/work", branch: "feature", bootstrapped: [] };
const worktrees = [checkout, linked];

describe("Git Review worktree routing", () => {
  it("finds linked worktrees even outside the project folder", () => {
    expect(findLinkedWorktree(worktrees, "/elsewhere/work/")).toBe(linked);
  });

  it("ignores the primary checkout and unregistered conversation folders", () => {
    for (const path of [checkout.path, "/project/nested-repo", "/another-repo"]) {
      expect(findLinkedWorktree(worktrees, path)).toBeUndefined();
    }
  });
});
