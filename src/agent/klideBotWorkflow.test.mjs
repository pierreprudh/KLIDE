import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// Exercise the actual Actions shell with local substitutes for GitHub and the
// model, including a streaming diff large enough to expose a broken pipe.
const workflow = readFileSync(new URL("../../.github/workflows/klide-bot.yml", import.meta.url), "utf8");
const answer = workflow.split("      - name: Answer\n")[1]
  .split("        run: |\n")[1].split("\n      - name: Report")[0]
  .split("\n").map(line => line.slice(10)).join("\n");
const mocks = `
npm() { :; }
gh() {
  if [ "$1 $2" = 'issue view' ]; then printf '# Test\\n';
  elif [ "$1 $2" = 'pr diff' ]; then
    if [ "$DIFF_FAIL" = true ]; then return 42; fi
    dd if=/dev/zero bs="$DIFF_SIZE" count=1 2>/dev/null
  elif [ "$1" = api ] && [[ "$*" == *--paginate* ]]; then printf 'thread\\n';
  elif [ "$1" = api ]; then
    local bodyFile="\${!#}"
    cp "\${bodyFile#body=@}" "$RUNNER_TEMP/posted.md"
  else return 2; fi
}
opencode() { printf '{"type":"text","part":{"text":"MODEL ANSWER"}}\\n'; }
`;
const folders = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

function runAnswer(isPr, head, diffSize = 100, diffFail = false) {
  const folder = mkdtempSync(join(tmpdir(), "klide-bot-workflow-"));
  folders.push(folder);
  for (const name of ["base", "pr"]) mkdirSync(join(folder, name));
  const result = spawnSync("bash", ["-c", `${mocks}\n${answer}`], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_WORKSPACE: folder, RUNNER_TEMP: folder,
      HEAD_SHA: head, IS_PR: String(isPr), DIFF_SIZE: String(diffSize), DIFF_FAIL: String(diffFail),
      NUMBER: "1", REPO: "owner/repo", COMMENT: "@klide-bot why?", AUTHOR: "owner",
      MODEL: "test", MARKER: "<!-- klide-bot -->", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "1" },
  });
  return { result, folder, context: join(folder, head ? "pr" : "base", ".klide-bot") };
}

describe("klide-bot Actions answer", () => {
  it.each([
    ["issue", false, "", 100],
    ["fork PR", true, "", 100],
    ["same-repository PR", true, "abcdef12", 100],
    ["large PR", true, "abcdef12", 1_000_000],
  ])("posts the model's answer for a %s", (_name, isPr, head, size) => {
    const { result, folder, context } = runAnswer(isPr, head, size);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(folder, "posted.md"), "utf8")).toContain("MODEL ANSWER");
    if (isPr) expect(readFileSync(join(context, "diff.patch")).length).toBe(Math.min(size, 60_000));
  });

  it("still fails when fetching the diff fails", () => {
    const { result } = runAnswer(true, "abcdef12", 100, true);
    expect(result.status).toBe(42);
  });
});
