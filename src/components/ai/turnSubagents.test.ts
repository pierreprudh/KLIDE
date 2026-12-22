import { describe, expect, it } from "vitest";
import type { Msg } from "./types";
import { traySummary, turnSubagents } from "./turnSubagents";

const agent = (id: string, description: string, extra: Record<string, unknown> = {}) => ({
  id, name: "Agent", args: { description, subagent_type: "Explore" }, observedBy: "claude-code", ...extra,
});
const result = (toolCallId: string, content: string): Msg => ({ role: "tool", content, toolName: "Agent", toolCallId, observedBy: "claude-code" });

describe("the sub-agents of the turn in hand", () => {
  it("lists only this turn's, and reads where each is from the CLI's reports", () => {
    const msgs: Msg[] = [
      { role: "user", content: "earlier" },
      { role: "assistant", content: "", toolCalls: [agent("old", "Earlier work")] },
      { role: "user", content: "fan out" },
      {
        role: "assistant", content: "", toolCalls: [
          agent("A", "Map  src-tauri/src/agent", { subagent: { status: "running", activity: "Reading mod.rs", startedMs: 1 } }),
          agent("B", "Read CONTEXT.md", { subagent: { status: "completed", steps: 2, startedMs: 1, endedMs: 4 } }),
          { id: "r", name: "Read", args: { file_path: "x" }, observedBy: "claude-code" },
        ],
      },
      // A background call returns at once; that is not the sub-agent finishing.
      result("A", "Async agent launched successfully."),
      result("B", "Async agent launched successfully."),
    ];
    const rows = turnSubagents(msgs, true);
    expect(rows.map((r) => [r.id, r.kind, r.task, r.status])).toEqual([
      ["A", "Explore", "Map src-tauri/src/agent", "running"],
      ["B", "Explore", "Read CONTEXT.md", "completed"],
    ]);
    expect(traySummary(rows)).toEqual(["1 running", "1 done"]);
  });

  it("lists a shell the CLI left running in the background, even behind a queued message", () => {
    const msgs: Msg[] = [
      { role: "user", content: "open a PR" },
      { role: "assistant", content: "I'll merge when CI is green.", toolCalls: [
        { id: "S", name: "Bash", observedBy: "claude-code", args: { command: "npm run build", description: "Build the app", run_in_background: true }, subagent: { status: "running", startedMs: 1 } },
        // A GitHub watch gets the GitHub card under its message instead.
        { id: "G", name: "Bash", observedBy: "claude-code", args: { command: "gh pr checks 791 --watch", run_in_background: true }, subagent: { status: "running", startedMs: 1 } },
        // A foreground shell is a step, not something the Run waits on.
        { id: "F", name: "Bash", observedBy: "claude-code", args: { command: "git status" } },
      ] },
      { role: "tool", content: "Command running in background with ID: b6.", toolName: "Bash", toolCallId: "S", observedBy: "claude-code" },
      { role: "user", content: "done ?", queueState: "queued" },
    ];
    const rows = turnSubagents(msgs, true, "/w");
    // With no workspace there is no card to draw, so the watch stays a row.
    expect(turnSubagents(msgs, true, null).map((r) => r.id)).toEqual(["S", "G"]);
    expect(rows.map((r) => [r.id, r.kind, r.task, r.status])).toEqual([["S", "shell", "Build the app", "running"]]);
  });

  it("lists Kit's own sub-agents, but leaves workers and background dispatches to their cards", () => {
    const spawn = (id: string, args: Record<string, unknown>) => ({ id, name: "spawn_subagent", args: { subagent: "explorer", task: "Map  the fold.", ...args }, childRunId: `sub_${id}` });
    const msgs: Msg[] = [
      { role: "user", content: "look around" },
      { role: "assistant", content: "", toolCalls: [spawn("K", {}), spawn("D", {}), spawn("W", { worker: "codex" }), spawn("B", { background: true }), spawn("F", {})] },
      { role: "tool", content: "Running spawn_subagent...", toolName: "spawn_subagent", toolCallId: "K" },
      { role: "tool", content: "The fold has three stages.", toolName: "spawn_subagent", toolCallId: "D" },
      { role: "tool", content: "Dispatched Codex as explorer in the background as Run `sub_X`", toolName: "spawn_subagent", toolCallId: "F" },
    ];
    expect(turnSubagents(msgs, true).map((r) => [r.id, r.kind, r.task, r.status, r.childRunId])).toEqual([
      ["K", "explorer", "Map the fold.", "running", "sub_K"],
      ["D", "explorer", "Map the fold.", "completed", "sub_D"],
    ]);
    expect(turnSubagents(msgs, false)[0].status).toBe("ended");
  });

  it("reads a spawn the Harness refused as failed, not done", () => {
    const msgs: Msg[] = [
      { role: "user", content: "look around" },
      { role: "assistant", content: "", toolCalls: [{ id: "R", name: "spawn_subagent", args: { subagent: "explorer", task: "Map." }, failed: true }] },
      { role: "tool", content: "Register the completion contract before changing files.", toolName: "spawn_subagent", toolCallId: "R" },
    ];
    expect(turnSubagents(msgs, true).map((r) => r.status)).toEqual(["failed"]);
  });

  it("claims no outcome it was not told once the Run is over", () => {
    const msgs: Msg[] = [
      { role: "user", content: "fan out" },
      { role: "assistant", content: "", toolCalls: [agent("A", "Map", { subagent: { status: "running" } }), agent("B", "Read"), agent("C", "Find")] },
      result("B", "Agent started in background with agent_id: x."),
      // A conversation recorded before reports were read: a foreground call's
      // result is the sub-agent's own report.
      result("C", "Found three shallow modules."),
    ];
    expect(turnSubagents(msgs, false).map((r) => r.status)).toEqual(["ended", "ended", "completed"]);
  });

  it("draws each item of omp's `task` list as a sub-agent of its own", () => {
    const msgs: Msg[] = [
      { role: "user", content: "fan out" },
      { role: "assistant", content: "", toolCalls: [
        {
          id: "T", name: "task", observedBy: "omp",
          args: { agent: "explore", tasks: [{ id: "ReadA", description: "Read a.txt", assignment: "# Target…" }, { id: "ReadB", assignment: "Read  b.txt" }] },
          subagentItems: { 0: { status: "completed", tokens: 54689, startedMs: 1, endedMs: 7 }, 1: { status: "running", activity: "Reading b.txt", startedMs: 1 } },
        },
        // A call with an empty list starts nothing.
        { id: "W", name: "task", observedBy: "omp", args: { agent: "explore", tasks: [] } },
      ] },
      // The batch's call returns before its sub-agents finish.
      { role: "tool", content: "Spawned 2 background agents using explore.", toolName: "task", toolCallId: "T", observedBy: "omp" },
    ];
    const rows = turnSubagents(msgs, true);
    expect(rows.map((r) => [r.id, r.kind, r.task, r.status, r.activity])).toEqual([
      ["T#0", "explore", "Read a.txt", "completed", undefined],
      ["T#1", "explore", "Read b.txt", "running", "Reading b.txt"],
    ]);
    expect(turnSubagents(msgs.slice(0, 2).map((m) => m.role === "assistant" ? { ...m, toolCalls: m.toolCalls?.map((c) => ({ ...c, subagentItems: undefined })) } : m), false).map((r) => r.status)).toEqual(["ended", "ended"]);
  });

  it("reads OpenCode's `subagent` call: its `agent`, and the step it has open", () => {
    const step = (type: "observed_tool_call" | "observed_tool_result", toolCallId: string) =>
      type === "observed_tool_call"
        ? { type, runId: "r", toolCallId, provider: "opencode", name: "read", input: { path: "src/time.ts" }, summary: "read src/time.ts", parentToolCallId: "A", ts: 1 } as const
        : { type, runId: "r", toolCallId, ok: true, content: "…", parentToolCallId: "A", ts: 2 } as const;
    const msgs: Msg[] = [
      { role: "user", content: "fan out" },
      { role: "assistant", content: "", toolCalls: [{
        id: "A", name: "subagent", observedBy: "opencode",
        args: { agent: "explore", description: "Find the clock" },
        subagent: { status: "running", startedMs: 1 },
        nested: [step("observed_tool_call", "r1"), step("observed_tool_result", "r1"), step("observed_tool_call", "r2")],
      }] },
    ];
    expect(turnSubagents(msgs, true)).toMatchObject([{ kind: "explore", task: "Find the clock", status: "running", activity: "Reading src/time.ts" }]);
  });

  it("is empty for a turn that started none, or for calls Klide ran itself", () => {
    const own: Msg = { role: "assistant", content: "", toolCalls: [{ id: "k", name: "Agent", args: {} }] };
    expect(turnSubagents([{ role: "user", content: "hi" }, own], true)).toEqual([]);
  });
});

import type { GithubObserver } from "../../agent/githubObserver";
import { delegateGithubWatches, githubWatchCards } from "./DelegateGithubWatches";
describe("a Delegate CLI's GitHub watch card", () => {
  it("hangs under the last message of the response that started it, live only while its shell runs", () => {
    const msgs: Msg[] = [
      { role: "user", content: "open a PR" },
      { role: "assistant", content: "", toolCalls: [{ id: "G", name: "Bash", observedBy: "claude-code", args: { command: "sleep 20; gh pr checks 791 --watch", run_in_background: true }, subagent: { status: "running", startedMs: 1 } }] },
      { role: "tool", content: "Command running in background with ID: b6.", toolName: "Bash", toolCallId: "G", observedBy: "claude-code" },
      { role: "assistant", content: "I'll merge when CI is green." },
      { role: "user", content: "done ?", queueState: "queued" },
    ];
    expect(delegateGithubWatches(msgs, "/w", true)).toEqual([{ callId: "G", target: { kind: "pr", id: 791, repo: null }, running: true, anchor: 3 }]);
    expect(delegateGithubWatches(msgs, "/w", false)[0].running).toBe(false);
  });

  const watch = (callId: string, kind: "pr" | "run", id: number, repo: string | null = null, running = false) => ({ callId, target: { kind, id, repo }, running, anchor: 0 });
  const status = (repo: string, prNumber: number | null) => ({ repo, prNumber }) as GithubObserver;

  it("draws one card for a PR watched twice, live while either watch runs", () => {
    const cards = githubWatchCards([watch("A", "pr", 906, null, true), watch("B", "pr", 906, "o/r")], () => null);
    expect(cards.map((c) => [c.key, c.watch.callId, c.running])).toEqual([["A", "B", true]]);
  });

  it("folds a run into its PR's card once the run's PR is known", () => {
    const watches = [watch("A", "pr", 906), watch("B", "run", 12)];
    expect(githubWatchCards(watches, () => null)).toHaveLength(2);
    const cards = githubWatchCards(watches, () => status("o/r", 906));
    expect(cards.map((c) => c.watch.callId)).toEqual(["A"]);
  });

  it("keeps the same number in two repos apart", () => {
    expect(githubWatchCards([watch("A", "pr", 9, "o/r"), watch("B", "pr", 9, "o/other")], () => null)).toHaveLength(2);
  });
});
