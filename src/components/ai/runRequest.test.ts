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

  it("tells every tool turn to look before it answers about the project's files", () => {
    for (const model of ["m", "claude-opus-5-5"]) {
      expect(systemPromptFor(context, { ...turn, subagent: undefined, model })).toMatch(/call list_dir first and answer only from its result|Answer questions about files, folders and git from tools/);
    }
  });
});
