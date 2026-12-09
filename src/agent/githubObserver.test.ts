import { describe, expect, it } from "vitest";
import { githubObserverLabel, githubObserverDetail, githubObserverDuration, githubObserverNeedsRefresh, type GithubObserver } from "./githubObserver";
const run = { status: "completed", conclusion: "success", prState: "open" } as GithubObserver;
it("keeps completed CI fresh until its PR merges or closes", () => {
  expect(githubObserverNeedsRefresh({ ...run, prNumber: 119 })).toBe(true);
  expect(githubObserverNeedsRefresh({ ...run, prNumber: 119, prState: "merged" })).toBe(false);
  expect(githubObserverNeedsRefresh({ ...run, prNumber: 119, prState: "closed" })).toBe(false);
  expect(githubObserverNeedsRefresh({ ...run, prNumber: null })).toBe(false);
  expect(githubObserverNeedsRefresh({ ...run, prNumber: null, status: "in_progress" })).toBe(true);
});
it("uses the elapsed span of parallel checks and hides unavailable durations", () => {
  const job = { name: "test", status: "completed", conclusion: "success", startedAt: "2026-09-24T10:00:00Z", completedAt: "2026-09-24T10:02:43Z" };
  const watch = { ...run, jobs: [job, { ...job, completedAt: "2026-09-24T10:01:00Z" }] };
  expect(githubObserverDuration(watch)).toBe("2m 43s");
  expect(githubObserverDuration({ ...watch, status: "in_progress" })).toBeNull();
  expect(githubObserverDuration({ ...run, jobs: [{ ...job, completedAt: null }] })).toBeNull();
  expect(githubObserverDuration({ ...run, jobs: [] })).toBeNull();
});
describe("GitHub observer outcomes", () => {
  it("never treats a cancelled, skipped, or neutral run as a pass", () => {
    expect(githubObserverLabel({ ...run, conclusion: "cancelled" })).toBe("Checks cancelled");
    expect(githubObserverLabel({ ...run, conclusion: "skipped" })).toBe("Checks skipped");
    expect(githubObserverLabel({ ...run, conclusion: "neutral" })).toBe("Checks neutral");
  });
  it("does not confuse CI success with PR merge or deployment", () => {
    expect(githubObserverLabel(run)).toBe("Checks passed");
    expect(githubObserverLabel({ ...run, prState: "merged", status: "in_progress" })).toBe("Checks running");
    expect(githubObserverLabel({ ...run, conclusion: "timed_out" })).toBe("Checks failed");
  });
});

it("names failed checks instead of displaying a completed count as success", () => {
  expect(githubObserverDetail({ ...run, jobs: [{name: "Rust tests", status: "completed", conclusion: "failure"}] })).toBe("Rust tests");
  expect(githubObserverDetail({ ...run, jobs: [] })).toBe("");
});

import { delegateWatchTarget } from "./githubObserver";
describe("a Delegate CLI's background GitHub watch", () => {
  const cwd = "/Users/me/KIDE";
  it("reads the PR Claude Code watched, through its sleep, redirects and second look", () => {
    const command = `cd ${cwd} && sleep 20; gh pr checks 791 --watch --interval 30 >/dev/null 2>&1; gh pr checks 791 2>&1 | awk -F'\\t' '{print $1": "$2}'`;
    expect(delegateWatchTarget(command, cwd)).toEqual({ kind: "pr", id: 791, repo: null });
  });
  it("reads runs, pinned repos and PR URLs, and skips flag values", () => {
    expect(delegateWatchTarget("gh run watch 123 --exit-status -R owner/repo", cwd)).toEqual({ kind: "run", id: 123, repo: "owner/repo" });
    expect(delegateWatchTarget("gh pr checks --watch --interval 30 42", cwd)).toEqual({ kind: "pr", id: 42, repo: null });
    expect(delegateWatchTarget("gh pr checks https://github.com/o/r/pull/7 --watch", cwd)).toEqual({ kind: "pr", id: 7, repo: "o/r" });
  });
  it("guesses nothing", () => {
    for (const command of ["gh pr checks --watch", "cd /elsewhere && gh pr checks 1", "gh pr checks 1; gh pr checks 2", "npm test", "gh pr view 3", "gh pr checks 1 -R ../x"]) {
      expect(delegateWatchTarget(command, cwd), command).toBeNull();
    }
  });
});
