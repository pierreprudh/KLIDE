import { expect, test } from "vitest";
import { verdict } from "./pr-wait.mjs";

const view = (checks, more = {}) => ({ state: "OPEN", isDraft: false, headRefOid: "abc123", statusCheckRollup: checks, ...more });
const ci = (conclusion, name = "Rust tests") => ({ name, conclusion, status: conclusion ? "COMPLETED" : "IN_PROGRESS" });
const review = (state) => ({ context: "review", state });

test("no checks yet, a running check or a missing review is not an answer", () => {
  expect(verdict(view([])).done).toBe(false);
  expect(verdict(view([ci(""), review("SUCCESS")])).text).toBe("waiting for Rust tests");
  expect(verdict(view([ci("SUCCESS")])).text).toBe("waiting for review");
  expect(verdict(view([ci("SUCCESS"), review("PENDING")])).done).toBe(false);
});

test("the first failure ends the wait while others still run", () => {
  expect(verdict(view([ci(""), ci("FAILURE", "Frontend")]))).toMatchObject({ done: true, ok: false, text: "failed: Frontend" });
});

test("green needs every check, and a draft does not wait for its review", () => {
  expect(verdict(view([ci("SUCCESS"), ci("SKIPPED", "publish"), review("SUCCESS")]))).toMatchObject({ done: true, ok: true });
  for (const checks of [[ci("SUCCESS")], [ci("SUCCESS"), review("PENDING")]]) {
    expect(verdict(view(checks, { isDraft: true }))).toMatchObject({ done: true, ok: true });
  }
});

test("the checks of an older commit do not count", () => {
  expect(verdict(view([ci("SUCCESS"), review("SUCCESS")]), "def456").done).toBe(false);
  expect(verdict(view([ci("SUCCESS"), review("SUCCESS")]), "abc1").ok).toBe(true);
});

test("a merged pull request is done, a closed one is not a success", () => {
  expect(verdict(view([], { state: "MERGED" })).ok).toBe(true);
  expect(verdict(view([], { state: "CLOSED" }))).toMatchObject({ done: true, ok: false });
});

test("a check that was cancelled and run again counts by its latest run", () => {
  const old = { ...ci("CANCELLED"), startedAt: "2026-01-01T10:00:00Z" };
  const again = { ...ci("SUCCESS"), startedAt: "2026-01-01T10:05:00Z" };
  for (const runs of [[old, again], [again, old]]) expect(verdict(view([...runs, review("SUCCESS")])).ok).toBe(true);
});
