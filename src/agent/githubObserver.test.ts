import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { githubObserverLabel, githubObserverDetail, githubObserverDuration, githubObserverNeedsRefresh, followGithubWatch, type GithubObserver } from "./githubObserver";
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

describe("following a watch", () => {
  const listeners = new Map<string, () => void>();
  const target = (prefix: string) => ({
    addEventListener: (type: string, fn: () => void) => listeners.set(prefix + type, fn),
    removeEventListener: (type: string) => listeners.delete(prefix + type),
  });
  const page = { hidden: false, ...target("") };
  const open = { ...run, prNumber: 119 };
  const follow = (answer: () => GithubObserver, running = false) => {
    const read = vi.fn(async () => answer());
    const onError = vi.fn();
    const stop = followGithubWatch({ read, onWatch: () => {}, onError, running });
    return { read, onError, stop };
  };
  const after = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

  beforeEach(() => {
    vi.useFakeTimers();
    listeners.clear();
    page.hidden = false;
    vi.stubGlobal("document", page);
    vi.stubGlobal("window", target("window:"));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("reads running checks every eight seconds, window hidden or not", async () => {
    page.hidden = true;
    const { read, stop } = follow(() => ({ ...open, status: "in_progress" }));
    await after(24);
    expect(read).toHaveBeenCalledTimes(4);
    stop();
    expect(listeners.size).toBe(0);
  });

  it("reads finished checks once a minute, and not while the window is hidden", async () => {
    const { read, stop } = follow(() => open);
    await after(120);
    expect(read).toHaveBeenCalledTimes(3);
    page.hidden = true;
    await after(3600);
    expect(read).toHaveBeenCalledTimes(3);
    page.hidden = false;
    listeners.get("visibilitychange")?.();
    await after(0);
    expect(read).toHaveBeenCalledTimes(4);
    await after(60);
    expect(read).toHaveBeenCalledTimes(5);
    stop();
    await after(600);
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("reads on focus even if WebKit claims the window is hidden, at most every fifteen seconds", async () => {
    page.hidden = true;
    const { read, stop } = follow(() => open);
    await after(10);
    listeners.get("window:focus")?.();
    await after(0);
    expect(read).toHaveBeenCalledTimes(1);
    await after(5);
    listeners.get("window:focus")?.();
    listeners.get("window:focus")?.();
    await after(0);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
  });

  it("stops at the merge, and a later focus reads nothing", async () => {
    let state = "open";
    const { read } = follow(() => ({ ...open, prState: state }));
    await after(0);
    state = "merged";
    await after(60);
    expect(read).toHaveBeenCalledTimes(2);
    await after(600);
    listeners.get("window:focus")?.();
    await after(0);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("tries a failed read three more times", async () => {
    const { read, onError } = follow(() => { throw new Error("offline"); });
    await after(300);
    expect(read).toHaveBeenCalledTimes(4);
    expect(onError).toHaveBeenCalledTimes(4);
  });
});
