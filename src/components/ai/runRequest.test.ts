import { describe, expect, it, vi } from "vitest";
import { resolveSubagent } from "../../agent/subagents";
import { GOAL_MIN_TURNS, positiveCap, runSettings, systemPromptFor, type PromptContext } from "./runRequest";

vi.mock("../../favModels", () => ({ allFavModels: () => ["starred"] }));

const run = { mode: "goal" as const, provider: "anthropic" as const, model: "m", detectedWindow: 0 };

describe("runSettings", () => {
  it("holds a Run to what the person set", () => {
    expect(runSettings({
      toolOverrides: { run_command: false, "plan.grep": false },
      runCostCapUsd: 2, commandTimeoutSecs: 60, maxTurns: 12, maxParallelTools: 3, testAfterEditCommand: " npm test ",
    }, run)).toMatchObject({
      disabledTools: ["run_command"],
      runCostCapUsd: 2, commandTimeoutSecs: 60, maxTurns: 12, maxParallelTools: 3, testAfterEditCommand: "npm test",
    });
  });

  it("leaves everything unset to Rust's defaults", () => {
    expect(Object.values(runSettings({}, run)).every((value) => value === undefined)).toBe(true);
    expect(positiveCap(0)).toBeUndefined();
  });

  it("gives a goal a long leash, never a shorter one than Settings", () => {
    expect(runSettings({ maxTurns: 12 }, { ...run, isGoal: true }).maxTurns).toBe(GOAL_MIN_TURNS);
    expect(runSettings({ maxTurns: 900 }, { ...run, isGoal: true }).maxTurns).toBe(900);
  });

  it("sizes the window for Ollama only, and sends stars with auto only", () => {
    expect(runSettings({}, { ...run, provider: "ollama", detectedWindow: 32_000 }).numCtx).toBe(32_000);
    expect(runSettings({ contextWindows: { m: 8_000 } }, { ...run, provider: "ollama", detectedWindow: 32_000 }).numCtx).toBe(8_000);
    expect(runSettings({}, { ...run, detectedWindow: 32_000 }).numCtx).toBeUndefined();
    expect(runSettings({}, { ...run, provider: "auto" }).preferredModels).toEqual(["starred"]);
  });
});

describe("systemPromptFor", () => {
  const context: PromptContext = { workspaceRoot: "/w", stopAfterRejection: true, skills: [], projectRules: "" };
  const turn = { ...run, toolsAvailable: true, subagent: resolveSubagent("implementer") };

  it("tells a background subagent its edits are not reviewed, and only that one", () => {
    expect(systemPromptFor(context, { ...turn, background: true })).toContain("your edits are written at once");
    expect(systemPromptFor(context, turn)).not.toContain("your edits are written at once");
  });

  it("tells Kit to look before it answers about the project's files, in each version of its prompt", () => {
    const standard = "your first step is always list_dir";
    const frontier = "Answer questions about files, folders and git from tools";
    const prompt = (changes: Partial<Parameters<typeof systemPromptFor>[1]>) => systemPromptFor(context, { ...turn, subagent: undefined, ...changes });
    for (const mode of ["plan", "goal"] as const) {
      expect(prompt({ mode, model: "m" })).toContain(standard);
      expect(prompt({ mode, model: "claude-opus-5-5" })).toContain(frontier);
      expect(prompt({ mode, model: "claude-opus-5-5" })).not.toContain(standard);
    }
    for (const without of [{ mode: "chat" }, { toolsAvailable: false }, { provider: "claude-code" }] as const) {
      expect(prompt({ model: "m", ...without })).not.toContain(standard);
    }
  });
});
