import { expect, it } from "vitest";
import { botActivityLabel, botActivitySummary, botActivityThreads } from "./botActivity";
import type { BotMention } from "../ipc/klideBot";

it("labels each event as who did what", () => {
  expect(botActivityLabel({ kind: "mention", author: "pierre" })).toBe("@pierre asked");
  expect(botActivityLabel({ kind: "review_request", author: "pierre" })).toBe("Review requested");
  expect(botActivityLabel({ kind: "reply", author: "klide-bot[bot]" })).toBe("klide-bot replied");
  expect(botActivityLabel({ kind: "review", verdict: "pass", author: "b" })).toBe("Review passed");
  expect(botActivityLabel({ kind: "review", verdict: "fail", author: "b" })).toBe("Review found issues");
  expect(botActivityLabel({ kind: "review", verdict: null, author: "b" })).toBe("Review didn't finish");
});

it("sums a review up in counts, never its findings", () => {
  const review = '<!-- klide-review --> verdict=pass sha=abc\n**Review** · `model` · abc\n\n### Non-blocking\n\n- `ci.yml:87` — long text\n  continued\n- `cli_run.rs:112` — more\n\nThe cache-key scheme checks out.\n\nVERDICT: PASS\n\n<sub>Run details</sub>';
  expect(botActivitySummary({ author: "b", kind: "review", verdict: "pass", body: review })).toBe("2 notes");
  expect(botActivitySummary({ author: "b", kind: "review", verdict: "fail", body: "### Blocking\n- a\n### Non-blocking\n- b" })).toBe("1 blocking, 1 note");
  expect(botActivitySummary({ author: "b", kind: "review", verdict: "pass", body: '<!-- klide-review --> verdict=pass\n**Review** · `m` · a\n\nEverything looks sound.\n\nVERDICT: PASS' })).toBe("No findings");
  const stuck = "<!-- klide-review --> verdict=none\n**Review** · `m` · a\n\nI'm stuck: Gave up — `read_file` failed 4× this run without recovering, even after steering. Rather than repeat it, I stopped.";
  expect(botActivitySummary({ author: "b", kind: "review", verdict: null, body: stuck })).toBe("Gave up — read_file failed 4× this run without recovering, even after steering.");
});

it("shows a reply as its lead sentence", () => {
  const old = "<!-- klide-bot -->\n**Two lines:**\n\n1. A broken review now says why: the status reads the error (`.github/workflows/review.yml:158`). More here.\n2. Lockfiles skip it.";
  expect(botActivitySummary({ author: "b", kind: "reply", body: old })).toBe("Two lines: A broken review now says why: the status reads the error.");
  const shaped = "<!-- klide-bot -->\n**It makes broken reviews say why.**\n\n<details><summary>Details</summary>\n\nlots\n</details>";
  expect(botActivitySummary({ author: "b", kind: "reply", body: shaped })).toBe("It makes broken reviews say why.");
  expect(botActivitySummary({ kind: "mention", body: "@klide-bot why?", author: "p" })).toBe("why?");
  expect(botActivitySummary({ kind: "review_request", body: "/review model=x", author: "pierre" })).toBe("by @pierre · model=x");
});

it("keeps questions and replies together, with reviews in their own filter", () => {
  const event = (id: number, kind: BotMention["kind"], pr = 603, repo = "o/r"): BotMention => ({ workspaceRoot: "/w", repo, prNumber: pr, commentId: id, commentUrl: "u", author: "p", body: "b", at: id, kind });
  const items = [event(1, "mention"), event(4, "review_request", 624), event(2, "reply"), event(5, "mention", 603, "other/r"), event(3, "review")];
  expect(botActivityThreads(items, "mentions").map(t => [t.key, t.events.map(e => e.commentId)])).toEqual([["other/r#603", [5]], ["o/r#603", [2, 1]]]);
  expect(botActivityThreads(items, "reviews").map(t => t.events.map(e => e.commentId))).toEqual([[4], [3]]);
  expect(botActivityThreads(items, "all").map(t => t.events.map(e => e.commentId))).toEqual([[5], [4], [3, 2, 1]]);
  expect(items.map(e => e.commentId)).toEqual([1, 4, 2, 5, 3]);
});
