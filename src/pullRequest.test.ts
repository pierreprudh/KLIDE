import { describe, expect, it } from "vitest";
import { addressReviewTask, fixChecksTask, pullRequestOf, pullRequestUrl, resolveConflictsTask, samePullRequest } from "./pullRequest";

describe("a pull request's address", () => {
  it("is read from any page of it", () => {
    for (const tail of ["", "/", "/files", "/changes#diff-1", "?w=1", "#issuecomment-2"])
      expect(pullRequestOf(`https://github.com/openai/codex/pull/1778${tail}`)).toEqual({ repo: "openai/codex", number: 1778 });
  });
  it("is nothing else", () => {
    for (const url of ["https://github.com/openai/codex/issues/1778", "https://github.com/openai/codex/pull/new", "https://github.com.evil.dev/o/r/pull/1", "https://gitlab.com/o/r/pull/1", "javascript:alert(1)", "o/r#1"])
      expect(pullRequestOf(url)).toBeNull();
  });
  it("survives a round trip, whatever its case", () => {
    const pr = { repo: "OpenAI/Codex", number: 7 };
    expect(pullRequestOf(pullRequestUrl(pr))).toEqual(pr);
    expect(samePullRequest(pr, { repo: "openai/codex", number: 7 })).toBe(true);
    expect(samePullRequest(pr, { repo: "openai/codex", number: 8 })).toBe(false);
  });
});

describe("what the agent is asked", () => {
  const pr = { repo: "o/r", number: 7, headRef: "fix/chart", baseRef: "main" };
  it("names the pull request and leaves the words of others on GitHub", () => {
    for (const task of [fixChecksTask(pr, [{ name: "Unit tests", state: "FAILURE" }]), addressReviewTask(pr), resolveConflictsTask(pr)])
      expect(task).toContain("https://github.com/o/r/pull/7");
    expect(fixChecksTask(pr, [{ name: "Unit tests", state: "FAILURE" }, { name: "Lint", state: "SUCCESS" }])).toMatch(/^(?=.*Unit tests)(?!.*Lint)/s);
    expect(resolveConflictsTask(pr)).toContain("main");
  });
});
