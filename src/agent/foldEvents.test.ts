import { describe, expect, it } from "vitest";
import {
  compactionMsg,
  createFold,
  extractAssistantText,
  foldAgentEvents,
  foldedRowToMsgs,
  foldedToMsgs,
  foldedToRunMessages,
} from "./foldEvents";
import type {
  AgentAttachment,
  AgentContentBlock,
  AgentEvent,
  AgentTurnTiming,
  AgentUsage,
  ProviderId,
} from "./types";
import type { Msg } from "../components/ai/types";
import { groupToolRuns } from "../components/ai/toolRuns";

// `foldAgentEvents` is the one place the AgentEvent wire format is turned into a
// conversation, and both renderers sit on it: the AI panel through
// `foldedToMsgs` (replay + fork) and Mission Control through
// `foldedToRunMessages` (every Klide run row). It had no tests.

const RUN = "run-1";
let ts = 1_000;
const at = () => (ts += 100);

function userMessage(text: string, attachments: AgentAttachment[] = []): AgentEvent {
  return {
    type: "user_message",
    runId: RUN,
    messageId: `u-${ts}`,
    text,
    attachments,
    ts: at(),
  };
}

function assistantMessage(
  text: string,
  opts: {
    thinking?: string;
    toolCalls?: { toolCallId: string; name: string; input?: unknown }[];
    usage?: AgentUsage;
    timing?: AgentTurnTiming;
  } = {},
): AgentEvent {
  const content: AgentContentBlock[] = [];
  if (opts.thinking) content.push({ type: "thinking", text: opts.thinking });
  if (text) content.push({ type: "text", text });
  for (const call of opts.toolCalls ?? []) {
    content.push({
      type: "tool_call",
      toolCallId: call.toolCallId,
      name: call.name,
      input: call.input,
    });
  }
  return {
    type: "assistant_message",
    runId: RUN,
    messageId: `a-${ts}`,
    content,
    usage: opts.usage,
    timing: opts.timing,
    ts: at(),
  };
}

function runStarted(provider: ProviderId, model: string): AgentEvent {
  return { type: "run_started", runId: RUN, cwd: null, mode: "goal", provider, model, ts: at() };
}

function toolStarted(toolCallId: string, name: string, input?: unknown): AgentEvent {
  return {
    type: "tool_call_started",
    runId: RUN,
    toolCallId,
    name,
    input,
    summary: `${name} …`,
    ts: at(),
  };
}

function toolFinished(toolCallId: string, content: string, ok = true): AgentEvent {
  return {
    type: "tool_call_finished",
    runId: RUN,
    toolCallId,
    result: { ok, content },
    ts: at(),
  };
}

function compacted(summary: string): Extract<AgentEvent, {type: "context_compacted"}> {
  return { type: "context_compacted", runId: RUN, summary, ts: at() };
}

function delta(text: string, thinking?: string): AgentEvent {
  return { type: "assistant_delta", runId: RUN, messageId: `d-${ts}`, text, thinking, ts: at() };
}

function steered(reason: string): AgentEvent {
  return { type: "steering_injected", runId: RUN, reason, ts: at() };
}

describe("foldAgentEvents", () => {
  it("pairs user and assistant turns in order", () => {
    const rows = foldAgentEvents([
      userMessage("hello"),
      assistantMessage("hi there"),
      userMessage("again"),
      assistantMessage("still here"),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(rows[0]).toMatchObject({ kind: "user", text: "hello" });
    expect(rows[1]).toMatchObject({ kind: "assistant", text: "hi there" });
  });

  it("gives run_started and context_snapshot no row of their own", () => {
    const rows = foldAgentEvents([
      runStarted("ollama", "m"),
      userMessage("go"),
      assistantMessage("done"),
    ]);
    expect(rows).toHaveLength(2);
  });

  describe("what produced each turn", () => {
    it("stamps a turn with the pair that was dispatching when it opened", () => {
      const rows = foldAgentEvents([
        runStarted("openrouter", "deepseek/deepseek-v4-flash"),
        userMessage("go"),
        assistantMessage("done"),
      ]);
      expect(rows[1]).toMatchObject({
        kind: "assistant",
        provider: "openrouter",
        model: "deepseek/deepseek-v4-flash",
      });
    });

    it("stamps a turn on OpenRouter's router with the model that answered", () => {
      const locked = { type: "route_locked", runId: RUN, provider: "openrouter", model: "deepseek/deepseek-v4-flash", ts: at() } as AgentEvent;
      const rows = foldAgentEvents([
        runStarted("openrouter", "openrouter/auto"),
        userMessage("go"),
        locked,
        assistantMessage("done"),
      ]);
      expect(rows[1]).toMatchObject({ kind: "assistant", provider: "openrouter", model: "deepseek/deepseek-v4-flash" });
    });

    it("leaves an earlier turn alone when the thread continues on another model", () => {
      const rows = foldAgentEvents([
        runStarted("openrouter", "deepseek/deepseek-v4-flash"),
        userMessage("first"),
        assistantMessage("on deepseek"),
        // Same conversation, next run, different model.
        runStarted("anthropic", "claude-sonnet-5"),
        userMessage("second"),
        assistantMessage("on sonnet"),
      ]);
      expect(rows[1]).toMatchObject({ model: "deepseek/deepseek-v4-flash" });
      expect(rows[3]).toMatchObject({ provider: "anthropic", model: "claude-sonnet-5" });
    });

    it("stamps the placeholder the live path seeds before the run starts", () => {
      const fold = createFold({ seedOpenAssistant: true });
      const step = fold.apply(runStarted("mlx", "mlx-community/gemma-4-E4B-it-qat-4bit"));
      // The seeded row already exists, so the stamp has to reach it — and the
      // caller has to know to re-project it.
      expect(step.changed).toEqual([0]);
      expect(fold.rows()[0]).toMatchObject({
        kind: "assistant",
        provider: "mlx",
        model: "mlx-community/gemma-4-E4B-it-qat-4bit",
      });
    });

    it("carries the stamp through to the rendered message", () => {
      const rows = foldAgentEvents([
        runStarted("openrouter", "sakana/fugu-ultra"),
        userMessage("go"),
        assistantMessage("done"),
      ]);
      const msgs = foldedRowToMsgs(rows[1]);
      expect(msgs[0]).toMatchObject({
        role: "assistant",
        provider: "openrouter",
        model: "sakana/fugu-ultra",
      });
    });

    it("leaves a turn from a transcript written before the stamp unmarked", () => {
      const rows = foldAgentEvents([userMessage("go"), assistantMessage("done")]);
      expect(rows[1]).toMatchObject({ kind: "assistant", provider: undefined, model: undefined });
    });
  });

  it("joins multiple text blocks and lifts thinking out of the content array", () => {
    const rows = foldAgentEvents([
      assistantMessage("", { thinking: "let me think" }),
    ]);
    expect(rows[0]).toMatchObject({ kind: "assistant", text: "", thinking: "let me think" });
  });

  describe("thinking span", () => {
    // The header says "Thought for 4.2s" from event timestamps, never a
    // stopwatch — so a live thread and its replayed transcript agree.
    it("measures from the first reasoning delta to the first visible word", () => {
      const events = [
        userMessage("hi"),
        delta("", "hmm"),
        delta("", " more"),
        delta("Hel"),
        delta("lo"),
        assistantMessage("Hello", { thinking: "hmm more" }),
      ];
      const rows = foldAgentEvents(events);
      const first = events[1];
      const firstWord = events[3];
      if (first.type !== "assistant_delta" || firstWord.type !== "assistant_delta") throw new Error("shape");
      expect(rows[1]).toMatchObject({
        kind: "assistant",
        thinkingStartedAt: first.ts,
        thinkingMs: firstWord.ts - first.ts,
      });
    });

    it("ends at the settle when the turn thought and then said nothing", () => {
      const events = [
        delta("", "plan"),
        assistantMessage("", { thinking: "plan", toolCalls: [{ toolCallId: "t1", name: "read_file" }] }),
      ];
      const rows = foldAgentEvents(events);
      const first = events[0];
      const settled = events[1];
      if (first.type !== "assistant_delta" || settled.type !== "assistant_message") throw new Error("shape");
      expect(rows[0]).toMatchObject({ kind: "assistant", thinkingMs: settled.ts - first.ts });
    });

    it("leaves the span unknown when the transcript kept no deltas", () => {
      const rows = foldAgentEvents([assistantMessage("done", { thinking: "reasoning" })]);
      if (rows[0].kind !== "assistant") throw new Error("expected assistant");
      expect(rows[0].thinkingStartedAt).toBeUndefined();
      expect(rows[0].thinkingMs).toBeUndefined();
    });

    it("carries the span onto the AI panel message", () => {
      const rows = foldAgentEvents([delta("", "t"), delta("x"), assistantMessage("x", { thinking: "t" })]);
      const msgs = foldedToMsgs(rows);
      expect(msgs[0]).toMatchObject({ role: "assistant", thinkingMs: 100 });
    });
  });

  describe("tool-call lifecycle correlation", () => {
    it("correlates a started/finished pair onto the assistant that declared it", () => {
      const rows = foldAgentEvents([
        userMessage("read it"),
        assistantMessage("reading", { toolCalls: [{ toolCallId: "t1", name: "read_file", input: { path: "a.ts" } }] }),
        toolStarted("t1", "read_file", { path: "a.ts" }),
        toolFinished("t1", "file body"),
      ]);
      const assistant = rows[1];
      if (assistant.kind !== "assistant") throw new Error("expected assistant");
      expect(assistant.toolCalls).toHaveLength(1);
      expect(assistant.toolCalls[0]).toMatchObject({
        id: "t1",
        name: "read_file",
        status: "finished",
        result: { content: "file body", ok: true },
      });
    });

    it("writes the worker the card decided onto the spawn call, over the one Kit named", () => {
      // Kit named Claude Code; the user picked OpenRouter on the card. The
      // event carries the decision; the call must say what really happened.
      const rows = foldAgentEvents([
        userMessage("test time.ts"),
        assistantMessage("delegating", { toolCalls: [{ toolCallId: "c1", name: "spawn_subagent", input: { subagent: "tester", task: "Test time.ts", worker: "claude-code" } }] }),
        toolStarted("c1", "spawn_subagent", { subagent: "tester", task: "Test time.ts", worker: "claude-code" }),
        { type: "subagent_requested", runId: RUN, requestId: `sub_${RUN}_c1`, subagent: "tester", task: "Test time.ts", worker: "openrouter", branch: "klide/worker-test-time-ts-abc", model: "z-ai/glm-5.2", ts: at() },
      ]);
      const assistant = rows[1];
      if (assistant.kind !== "assistant") throw new Error("expected assistant");
      expect(assistant.toolCalls[0].input).toMatchObject({
        subagent: "tester",
        worker: "openrouter",
        model: "z-ai/glm-5.2",
        branch: "klide/worker-test-time-ts-abc",
      });
    });

    it("writes a running call's progress onto its input as its stage", () => {
      const rows = foldAgentEvents([
        userMessage("implement it"),
        assistantMessage("dispatching", { toolCalls: [{ toolCallId: "c1", name: "spawn_subagent", input: { subagent: "implementer", task: "Do it", worker: "codex" } }] }),
        toolStarted("c1", "spawn_subagent", { subagent: "implementer", task: "Do it", worker: "codex" }),
        { type: "tool_progress", runId: RUN, toolCallId: "c1", message: "Running setup…", ts: at() },
      ]);
      const assistant = rows[1];
      if (assistant.kind !== "assistant") throw new Error("expected assistant");
      expect(assistant.toolCalls[0].input).toMatchObject({ worker: "codex", stage: "Running setup…" });
      expect(assistant.toolCalls[0].status).toBe("started");
    });

    it("marks a background dispatch on the call, and its later report opens a response of its own", () => {
      // The parent did not wait: the call settled with a receipt, the child
      // kept working, and the report was delivered at a later boundary. The
      // report row says who, and the report text stays off the rows (it is
      // on the child's transcript, one click away).
      const rows = foldedToMsgs(foldAgentEvents([
        userMessage("have claude code implement slugify"),
        assistantMessage("dispatching", { toolCalls: [{ toolCallId: "c5", name: "spawn_subagent", input: { subagent: "implementer", task: "Implement slugify", worker: "claude-code", background: true } }] }),
        toolStarted("c5", "spawn_subagent", { subagent: "implementer", task: "Implement slugify", worker: "claude-code", background: true }),
        { type: "subagent_requested", runId: RUN, requestId: `sub_${RUN}_c5`, subagent: "implementer", task: "Implement slugify", worker: "claude-code", branch: "klide/worker-slugify-1", background: true, ts: at() },
        toolFinished("c5", "Dispatched Claude Code as implementer in the background as Run `sub_run-1_c5`"),
        assistantMessage("Claude Code is on it; I'll tell you when it reports."),
        { type: "run_result", runId: RUN, result: { status: "done" }, ts: at() },
        { type: "subagent_resolved", runId: RUN, requestId: `sub_${RUN}_c5`, result: "[Worker report] Untrusted worker prose", ok: true, background: true, commit: "78c3c5bf52852449aad98062e491520e3514fc47", ts: 1792189705264 },
        assistantMessage("Claude Code finished slugify on its branch."),
        { type: "run_result", runId: RUN, result: { status: "done" }, ts: at() },
      ]));
      expect(rows.filter((r) => r.role === "user")).toHaveLength(1);
      const dispatch = rows.find((r) => r.role === "assistant" && r.toolCalls?.length);
      if (!dispatch || dispatch.role !== "assistant") throw new Error("expected the dispatching turn");
      expect(dispatch.toolCalls?.[0].args).toMatchObject({ worker: "claude-code", background: true, branch: "klide/worker-slugify-1" });
      expect(dispatch.toolCalls?.[0].childRunId).toBe(`sub_${RUN}_c5`);
      const report = rows.find((r) => r.role === "system" && r.workerReport);
      if (!report || report.role !== "system") throw new Error("expected the report row");
      expect(report.workerReport).toEqual({ childRunId: `sub_${RUN}_c5`, ok: true, worker: "claude-code", role: "implementer", commit: "78c3c5bf52852449aad98062e491520e3514fc47" });
      // The reply it opens has no user message; its clock starts here.
      expect(report.ts).toBe(1792189705264);
      expect(rows.filter((r) => r.role === "assistant").map((r) => r.content)).toEqual([
        "dispatching",
        "Claude Code is on it; I'll tell you when it reports.",
        "Claude Code finished slugify on its branch.",
      ]);
      // The report row sits between the receipt turn and the follow-up answer.
      const order = rows.map((r) => (r.role === "system" && r.workerReport ? "report" : r.role));
      expect(order.indexOf("report")).toBe(rows.length - 2);
      expect(JSON.stringify(rows)).not.toContain("Untrusted worker prose");
    });

    it("ignores a foreground child's resolution — its report is already on the tool result", () => {
      const rows = foldedToMsgs(foldAgentEvents([
        userMessage("map it"),
        assistantMessage("delegating", { toolCalls: [{ toolCallId: "c6", name: "spawn_subagent", input: { subagent: "explorer", task: "Map the repo" } }] }),
        { type: "subagent_requested", runId: RUN, requestId: `sub_${RUN}_c6`, subagent: "explorer", task: "Map the repo", ts: at() },
        { type: "subagent_resolved", runId: RUN, requestId: `sub_${RUN}_c6`, result: "The map.", ok: true, ts: at() },
        toolFinished("c6", "The map."),
        assistantMessage("Here is the map."),
        { type: "run_result", runId: RUN, result: { status: "done" }, ts: at() },
      ]));
      expect(rows.some((r) => r.role === "system" && r.workerReport)).toBe(false);
      expect(rows.filter((r) => r.role === "assistant").map((r) => r.content)).toEqual(["delegating", "Here is the map."]);
    });

    it("leaves a spawn call alone when the child ran on the parent's own model", () => {
      const rows = foldAgentEvents([
        userMessage("map it"),
        assistantMessage("delegating", { toolCalls: [{ toolCallId: "c2", name: "spawn_subagent", input: { subagent: "explorer", task: "Map the repo" } }] }),
        { type: "subagent_requested", runId: RUN, requestId: `sub_${RUN}_c2`, subagent: "explorer", task: "Map the repo", ts: at() },
      ]);
      const assistant = rows[1];
      if (assistant.kind !== "assistant") throw new Error("expected assistant");
      expect(assistant.toolCalls[0].input).toEqual({ subagent: "explorer", task: "Map the repo" });
    });

    it("records the child Run's id on the spawn call, worker or not", () => {
      // The address a surface watches the child on. It is on the call because
      // the renderer has the call and not the parent's run id — and it must
      // survive replay, so a reloaded transcript can pick a live child back up.
      const rows = foldAgentEvents([
        assistantMessage("delegating", { toolCalls: [{ toolCallId: "c3", name: "spawn_subagent", input: { subagent: "explorer", task: "Map it" } }] }),
        toolStarted("c3", "spawn_subagent", { subagent: "explorer", task: "Map it" }),
        { type: "subagent_requested", runId: RUN, requestId: `sub_${RUN}_c3`, subagent: "explorer", task: "Map it", ts: at() },
      ]);
      const assistant = rows[0];
      if (assistant.kind !== "assistant") throw new Error("expected assistant");
      expect(assistant.toolCalls[0].childRunId).toBe(`sub_${RUN}_c3`);
      const msgs = foldedRowToMsgs(assistant);
      expect(msgs[0].role === "assistant" && msgs[0].toolCalls?.[0].childRunId).toBe(`sub_${RUN}_c3`);
    });

    it("ignores a subagent_requested addressed to another run", () => {
      const rows = foldAgentEvents([
        assistantMessage("delegating", { toolCalls: [{ toolCallId: "c4", name: "spawn_subagent", input: { subagent: "explorer" } }] }),
        { type: "subagent_requested", runId: RUN, requestId: "sub_other-run_c4", subagent: "explorer", task: "Map it", ts: at() },
      ]);
      const assistant = rows[0];
      if (assistant.kind !== "assistant") throw new Error("expected assistant");
      expect(assistant.toolCalls[0].childRunId).toBeUndefined();
    });

    it("attaches a result to a NON-final assistant row", () => {
      // The reason findTool walks every assistant row rather than just the last:
      // a tool result can land after the model has already produced more text.
      const rows = foldAgentEvents([
        assistantMessage("first, a tool", { toolCalls: [{ toolCallId: "t1", name: "grep" }] }),
        assistantMessage("and some follow-up prose"),
        toolFinished("t1", "3 matches"),
      ]);
      const first = rows[0];
      if (first.kind !== "assistant") throw new Error("expected assistant");
      expect(first.toolCalls[0]).toMatchObject({ id: "t1", status: "finished" });
      const second = rows[1];
      if (second.kind !== "assistant") throw new Error("expected assistant");
      expect(second.toolCalls).toHaveLength(0);
    });

    it("synthesises an assistant row for a tool that no assistant declared", () => {
      // Small models sometimes emit tool_call_started with no preceding
      // assistant_message; the fold must not drop the call on the floor.
      const rows = foldAgentEvents([toolStarted("orphan", "list_dir"), toolFinished("orphan", "a\nb")]);
      expect(rows).toHaveLength(1);
      const only = rows[0];
      if (only.kind !== "assistant") throw new Error("expected a synthesised assistant");
      expect(only.text).toBe("");
      expect(only.toolCalls[0]).toMatchObject({ id: "orphan", name: "list_dir", status: "finished" });
    });

    it("folds a delegate's own tool work, tagged with who ran it", () => {
      // Claude Code in Focus reports the tools *it* ran. They belong in the
      // conversation, but tagged: Klide dispatched none of them, so nothing
      // downstream may treat them as calls it gated.
      const rows = foldAgentEvents([
        {
          type: "observed_tool_call",
          runId: RUN,
          toolCallId: "toolu_1",
          provider: "claude-code",
          name: "Edit",
          input: { file_path: "src/auth.ts" },
          summary: "Edit src/auth.ts",
          ts: at(),
        },
        {
          type: "observed_tool_result",
          runId: RUN,
          toolCallId: "toolu_1",
          ok: true,
          content: "applied",
          ts: at(),
        },
      ]);
      const row = rows[0];
      if (row.kind !== "assistant") throw new Error("expected a synthesised assistant");
      expect(row.toolCalls[0]).toMatchObject({
        id: "toolu_1",
        name: "Edit",
        summary: "Edit src/auth.ts",
        status: "finished",
        observedBy: "claude-code",
        result: { content: "applied", ok: true },
      });

      // …and the attribution survives into the rendered rows, which is what
      // keeps the UI from implying Klide reviewed the edit.
      const msgs = foldedRowToMsgs(row);
      const toolMsg = msgs.find((m) => m.role === "tool");
      expect(toolMsg).toMatchObject({ toolName: "Edit", observedBy: "claude-code" });
    });

    it("keeps each turn's answer when a delegate's next turn opens with a tool step", () => {
      // The exact shape of a Claude Code thread on disk: each turn starts
      // with the CLI's own ToolSearch, before any assistant row of that turn.
      const observed = (toolCallId: string): AgentEvent[] => [
        { type: "observed_tool_call", runId: RUN, toolCallId, provider: "claude-code", name: "ToolSearch", input: {}, summary: "ToolSearch", ts: at() },
        { type: "observed_tool_result", runId: RUN, toolCallId, ok: true, content: "", ts: at() },
      ];
      const msgs = foldedToMsgs(foldAgentEvents([
        userMessage("check notion tools"),
        ...observed("toolu_a"),
        assistantMessage("First answer."),
        userMessage("and now?"),
        ...observed("toolu_b"),
        assistantMessage("Second answer."),
      ]));
      const roles = msgs.map((m) => m.role);
      // The second turn's step sits after its own question, not under the first answer.
      const secondUser = msgs.findIndex((m) => m.role === "user" && m.content === "and now?");
      const stepB = msgs.findIndex((m) => m.role === "tool" && m.toolCallId === "toolu_b");
      expect(stepB).toBeGreaterThan(secondUser);
      // Neither answer is folded into a "worked for" line.
      const firstAnswer = msgs.findIndex((m) => m.role === "assistant" && m.content === "First answer.");
      // A fold covers [start, end); the row at `end` is the answer it closes.
      for (const run of groupToolRuns(msgs)) {
        expect(firstAnswer < run.start || firstAnswer >= run.end, `answer folded: ${roles.join(",")}`).toBe(true);
      }
    });

    it("keeps a delegate's sub-agent steps under the call that started them", () => {
      // Claude Code fanning out two sub-agents (2026-10-28): every step a
      // sub-agent takes names its `Agent` call. They are that sub-agent's
      // steps, not the turn's, so they ride the call rather than becoming rows.
      const observed = (toolCallId: string, name: string, parentToolCallId?: string): AgentEvent => ({
        type: "observed_tool_call", runId: RUN, toolCallId, provider: "claude-code", name, input: {}, summary: name, ts: at(), ...(parentToolCallId ? { parentToolCallId } : {}),
      });
      const done = (toolCallId: string, parentToolCallId?: string): AgentEvent => ({
        type: "observed_tool_result", runId: RUN, toolCallId, ok: true, content: "ok", ts: at(), ...(parentToolCallId ? { parentToolCallId } : {}),
      });
      const rows = foldAgentEvents([
        observed("A", "Agent"), observed("B", "Agent"),
        observed("ra", "Read", "A"), observed("rb", "Read", "B"), done("ra", "A"), done("rb", "B"),
        done("A"),
      ]);
      expect(rows).toHaveLength(1);
      const row = rows[0];
      if (row.kind !== "assistant") throw new Error("expected one assistant row");
      expect(row.toolCalls.map((t) => t.id)).toEqual(["A", "B"]);
      expect(row.toolCalls[0].nested?.map((e) => e.type)).toEqual(["observed_tool_call", "observed_tool_result"]);
      expect(row.toolCalls[0]).toMatchObject({ status: "finished" });
      expect(row.toolCalls[1]).toMatchObject({ status: "started" });

      const assistant = foldedRowToMsgs(row).find((m) => m.role === "assistant");
      if (assistant?.role !== "assistant") throw new Error("expected an assistant message");
      expect(assistant.toolCalls?.[1]).toMatchObject({ observedBy: "claude-code", nested: [{ toolCallId: "rb" }, { toolCallId: "rb" }] });
    });

    it("folds where a delegate's sub-agent is onto the call that started it", () => {
      // A background sub-agent's call returns at once ("Async agent
      // launched"); its task reports are what say it is still working.
      const rows = foldAgentEvents([
        { type: "observed_tool_call", runId: RUN, toolCallId: "A", provider: "claude-code", name: "Agent", input: {}, summary: "Agent", ts: 1000 },
        { type: "observed_subagent", runId: RUN, toolCallId: "A", status: "running", ts: 1100 },
        { type: "observed_tool_result", runId: RUN, toolCallId: "A", ok: true, content: "Async agent launched successfully.", ts: 1200 },
        { type: "observed_subagent", runId: RUN, toolCallId: "A", status: "running", activity: "Reading a.txt", tokens: 18869, steps: 1, ts: 2000 },
        { type: "observed_subagent", runId: RUN, toolCallId: "A", status: "completed", tokens: 22243, steps: 1, ts: 3700 },
      ]);
      const row = rows[0];
      if (row.kind !== "assistant") throw new Error("expected one assistant row");
      expect(row.toolCalls[0].subagent).toEqual({ status: "completed", activity: undefined, tokens: 22243, steps: 1, startedMs: 1100, endedMs: 3700 });
      const assistant = foldedRowToMsgs(row).find((m) => m.role === "assistant");
      if (assistant?.role !== "assistant") throw new Error("expected an assistant message");
      expect(assistant.toolCalls?.[0].subagent?.status).toBe("completed");
    });

    it("marks an answer the CLI ended while its Run waits on background work, until it speaks again", () => {
      // Seen 2026-12-09: Claude Code left `gh pr checks --watch` running in
      // the background, said its piece, and held the Run open on the watch.
      const events: AgentEvent[] = [
        { type: "observed_tool_call", runId: RUN, toolCallId: "S", provider: "claude-code", name: "Bash", input: { command: "gh pr checks 791 --watch", run_in_background: true }, summary: "Bash", ts: 1000 },
        { type: "observed_subagent", runId: RUN, toolCallId: "S", status: "running", ts: 1100 },
        { type: "observed_tool_result", runId: RUN, toolCallId: "S", ok: true, content: "Command running in background with ID: b6.", ts: 1200 },
        { type: "assistant_delta", runId: RUN, messageId: "m", text: "PR #791 is open; I'll merge when CI is green.", ts: 1300 },
        { type: "observed_turn_ended", runId: RUN, ts: 1400 },
      ];
      const waiting = foldedToMsgs(foldAgentEvents(events)).filter((m) => m.role === "assistant" && m.answerEnded);
      expect(waiting).toHaveLength(1);
      // The watch ends and the CLI answers again: nothing waits any more.
      const woke = foldedToMsgs(foldAgentEvents([
        ...events,
        { type: "observed_subagent", runId: RUN, toolCallId: "S", status: "completed", ts: 5000 },
        { type: "assistant_delta", runId: RUN, messageId: "m", text: " Merged.", ts: 5100 },
      ]));
      expect(woke.some((m) => m.role === "assistant" && m.answerEnded)).toBe(false);
    });

    it("keeps each sub-agent of a call that starts several apart, by its index", () => {
      // omp's `task` takes a list; one call, two sub-agents.
      const rows = foldAgentEvents([
        { type: "observed_tool_call", runId: RUN, toolCallId: "T", provider: "omp", name: "task", input: { tasks: [{}, {}] }, summary: "task", ts: 1000 },
        { type: "observed_subagent", runId: RUN, toolCallId: "T", status: "running", item: 0, ts: 1100 },
        { type: "observed_subagent", runId: RUN, toolCallId: "T", status: "running", item: 1, activity: "Reading b.txt", ts: 1200 },
        { type: "observed_subagent", runId: RUN, toolCallId: "T", status: "completed", item: 0, tokens: 54689, ts: 7400 },
      ]);
      const row = rows[0];
      if (row.kind !== "assistant") throw new Error("expected one assistant row");
      expect(row.toolCalls[0].subagent).toBeUndefined();
      expect(row.toolCalls[0].subagentItems).toEqual({
        0: { status: "completed", activity: undefined, tokens: 54689, steps: undefined, startedMs: 1100, endedMs: 7400 },
        1: { status: "running", activity: "Reading b.txt", tokens: undefined, steps: undefined, startedMs: 1200, endedMs: undefined },
      });
      const assistant = foldedRowToMsgs(row).find((m) => m.role === "assistant");
      if (assistant?.role !== "assistant") throw new Error("expected an assistant message");
      expect(assistant.toolCalls?.[0].subagentItems?.[0]?.status).toBe("completed");
    });

    it("does not repeat text the rows above a delegate's tool card already show", () => {
      // Reproduces a duplicated preamble seen in Focus with Claude Code. A
      // delegate interleaves its own tool calls with its prose inside ONE turn,
      // so the closing assistant_message carries the whole turn's text — while
      // the pre-tool sentence is already sitting in the row above the card.
      const rows = foldAgentEvents([
        delta("I'll check the actual state rather than guess."),
        {
          type: "observed_tool_call",
          runId: RUN,
          toolCallId: "toolu_1",
          provider: "claude-code",
          name: "Bash",
          input: { command: "git status --short" },
          summary: "Bash git status --short",
          ts: at(),
        },
        {
          type: "observed_tool_result",
          runId: RUN,
          toolCallId: "toolu_1",
          ok: true,
          content: "M src/App.tsx",
          ts: at(),
        },
        delta("You're on fix/attachment-guardrails."),
        assistantMessage(
          "I'll check the actual state rather than guess.You're on fix/attachment-guardrails.",
        ),
      ]);

      expect(rows).toHaveLength(2);
      const [before, after] = rows;
      if (before.kind !== "assistant" || after.kind !== "assistant") {
        throw new Error("expected two assistant rows");
      }
      expect(before.text).toBe("I'll check the actual state rather than guess.");
      expect(before.toolCalls[0]).toMatchObject({ id: "toolu_1", observedBy: "claude-code" });
      // The tail only — not the whole turn pasted under its own tool card.
      expect(after.text).toBe("You're on fix/attachment-guardrails.");
    });

    it("keeps the whole final text when it is not what was streamed", () => {
      // A provider that returns cleaned-up text rather than its own stream must
      // not have a chunk sliced off it: showing a line twice is a blemish,
      // dropping one is a lie.
      const rows = foldAgentEvents([
        delta("thinking out loud"),
        {
          type: "observed_tool_call",
          runId: RUN,
          toolCallId: "t",
          provider: "claude-code",
          name: "Read",
          input: {},
          summary: "Read",
          ts: at(),
        },
        assistantMessage("A completely rewritten answer."),
      ]);
      const last = rows[rows.length - 1];
      if (last.kind !== "assistant") throw new Error("expected an assistant row");
      expect(last.text).toBe("A completely rewritten answer.");
    });

    it("keeps observed calls distinguishable from dispatched ones", () => {
      // The whole point of the separate event: a dispatched call carries no
      // `observedBy`, so a reader can tell "Klide ran this under a capability"
      // from "the delegate did this under its own permissions".
      const rows = foldAgentEvents([
        assistantMessage("both kinds", { toolCalls: [{ toolCallId: "t1", name: "read_file" }] }),
        toolStarted("t1", "read_file"),
        toolFinished("t1", "body"),
        {
          type: "observed_tool_call",
          runId: RUN,
          toolCallId: "obs",
          provider: "claude-code",
          name: "Bash",
          input: { command: "npm test" },
          summary: "Bash npm test",
          ts: at(),
        },
      ]);
      const row = rows[0];
      if (row.kind !== "assistant") throw new Error("expected assistant");
      const dispatched = row.toolCalls.find((t) => t.id === "t1");
      const observed = row.toolCalls.find((t) => t.id === "obs");
      expect(dispatched?.observedBy).toBeUndefined();
      expect(observed?.observedBy).toBe("claude-code");
    });

    it("records a still-running call as started and an undeclared finish as finished", () => {
      const rows = foldAgentEvents([
        assistantMessage("working", { toolCalls: [{ toolCallId: "t1", name: "bash" }] }),
        toolStarted("t1", "bash"),
      ]);
      const row = rows[0];
      if (row.kind !== "assistant") throw new Error("expected assistant");
      expect(row.toolCalls[0].status).toBe("started");
      expect(row.toolCalls[0].result).toBeUndefined();
    });

    it("keeps a declared-but-never-started call as unknown", () => {
      const rows = foldAgentEvents([
        assistantMessage("planning", { toolCalls: [{ toolCallId: "t9", name: "write_file" }] }),
      ]);
      const row = rows[0];
      if (row.kind !== "assistant") throw new Error("expected assistant");
      expect(row.toolCalls[0].status).toBe("unknown");
    });

    it("carries a failed result's ok flag through", () => {
      const rows = foldAgentEvents([
        assistantMessage("try", { toolCalls: [{ toolCallId: "t1", name: "bash" }] }),
        toolFinished("t1", "command not found", false),
      ]);
      const row = rows[0];
      if (row.kind !== "assistant") throw new Error("expected assistant");
      expect(row.toolCalls[0].result).toEqual({ content: "command not found", ok: false });
    });
  });

  describe("meta: exact provider usage vs estimate", () => {
    it("prefers provider-reported completion tokens and marks them exact", () => {
      const rows = foldAgentEvents([
        userMessage("hi"),
        assistantMessage("a fairly short answer", {
          usage: { completionTokens: 7, evalDurationMs: 1_000, costUsd: 0.0012 },
        }),
      ]);
      const row = rows[1];
      if (row.kind !== "assistant") throw new Error("expected assistant");
      expect(row.meta).toMatchObject({ tokens: 7, exact: true, tps: 7, costUsd: 0.0012 });
      // With real usage there is no estimate to expose.
      expect(row.meta?.tokensEstimate).toBeUndefined();
    });

    it("falls back to a length estimate and marks it inexact", () => {
      // The estimate is `estimateTokens` (chars / 3.7), the app-wide
      // estimator — the same constant the live path and the context gauge
      // use, so an estimated count reads identically live and after reload.
      const text = "x".repeat(37);
      const rows = foldAgentEvents([userMessage("hi"), assistantMessage(text)]);
      const row = rows[1];
      if (row.kind !== "assistant") throw new Error("expected assistant");
      expect(row.meta).toMatchObject({ tokens: 10, tokensEstimate: 10, exact: false });
      expect(row.meta?.tps).toBeUndefined();
    });

    it("counts thinking text toward the estimate", () => {
      const rows = foldAgentEvents([
        assistantMessage("x".repeat(37), { thinking: "y".repeat(37) }),
      ]);
      const row = rows[0];
      if (row.kind !== "assistant") throw new Error("expected assistant");
      expect(row.meta?.tokens).toBe(20);
    });

    it("omits tps when the provider reports no eval duration", () => {
      const rows = foldAgentEvents([
        assistantMessage("answer", { usage: { completionTokens: 5 } }),
      ]);
      const row = rows[0];
      if (row.kind !== "assistant") throw new Error("expected assistant");
      expect(row.meta?.exact).toBe(true);
      expect(row.meta?.tps).toBeUndefined();
    });

    it("times each turn from its own boundary, not from the run start", () => {
      ts = 0;
      const events: AgentEvent[] = [
        { type: "user_message", runId: RUN, messageId: "u1", text: "one", attachments: [], ts: 1_000 },
        { type: "assistant_message", runId: RUN, messageId: "a1", content: [{ type: "text", text: "first" }], ts: 1_500 },
        { type: "user_message", runId: RUN, messageId: "u2", text: "two", attachments: [], ts: 5_000 },
        { type: "assistant_message", runId: RUN, messageId: "a2", content: [{ type: "text", text: "second" }], ts: 5_250 },
      ];
      const rows = foldAgentEvents(events);
      const first = rows[1];
      const second = rows[3];
      if (first.kind !== "assistant" || second.kind !== "assistant") throw new Error("expected assistants");
      expect(first.meta?.ms).toBe(500);
      // 250, not 4250 — the second turn is timed from the second user message.
      expect(second.meta?.ms).toBe(250);
    });

    it("separates the harness-measured model time from the turn's wall clock", () => {
      // The turn took 30s end to end, but 26s of that was a tool run and the
      // diff review that followed it. Only `ms` may carry the waiting.
      const events: AgentEvent[] = [
        { type: "user_message", runId: RUN, messageId: "u1", text: "edit it", attachments: [], ts: 1_000 },
        {
          type: "assistant_message",
          runId: RUN,
          messageId: "a1",
          content: [{ type: "text", text: "done" }],
          timing: { modelMs: 4_000, ttftMs: 400 },
          ts: 31_000,
        },
      ];
      const row = foldAgentEvents(events)[1];
      if (row.kind !== "assistant") throw new Error("expected assistant");
      expect(row.meta?.ms).toBe(30_000);
      expect(row.meta?.modelMs).toBe(4_000);
      expect(row.meta?.ttftMs).toBe(400);
    });

    it("derives tok/s from measured decode time when the provider reports no eval duration", () => {
      const rows = foldAgentEvents([
        assistantMessage("answer", {
          usage: { completionTokens: 40 },
          timing: { modelMs: 2_400, ttftMs: 400 },
        }),
      ]);
      const row = rows[0];
      if (row.kind !== "assistant") throw new Error("expected assistant");
      // 40 tokens over the 2s that followed the first token.
      expect(row.meta?.tps).toBe(20);
    });

    it("omits tok/s when the answer arrived in one burst at the end", () => {
      const rows = foldAgentEvents([
        assistantMessage("answer", {
          usage: { completionTokens: 1_168 },
          timing: { modelMs: 124_000, ttftMs: 123_727 },
        }),
      ]);
      const row = rows[0];
      if (row.kind !== "assistant") throw new Error("expected assistant");
      // 273ms between first and last chunk is delivery, not decode.
      expect(row.meta?.tps).toBeUndefined();
      expect(row.meta?.modelMs).toBe(124_000);
    });

    it("carries each row's event timestamp through to the messages", () => {
      const events: AgentEvent[] = [
        { type: "user_message", runId: RUN, messageId: "u1", text: "hi", attachments: [], ts: 7_000 },
        { type: "assistant_message", runId: RUN, messageId: "a1", content: [{ type: "text", text: "yo" }], ts: 7_900 },
      ];
      const msgs = foldedToMsgs(foldAgentEvents(events));
      expect(msgs[0]).toMatchObject({ role: "user", ts: 7_000 });
      expect(msgs[1]).toMatchObject({ role: "assistant", ts: 7_900 });
    });
  });

  describe("context_compacted", () => {
    it("carries retained context accounting through replay and incremental folding", () => {
      const events = [userMessage("old"), assistantMessage("recent"), {
        ...compacted("notes"), kept: 1, contextTokens: 700,
      }];
      const replay = foldAgentEvents(events);
      const fold = createFold();
      for (const event of events) fold.apply(event);
      expect(fold.rows()).toEqual(replay);
      const marker = foldedRowToMsgs(replay[2])[0];
      expect(marker.role === "system" && marker.compaction).toMatchObject({contextTokens: 700});
    });

    it("counts retained raw events on older markers without a token snapshot", () => {
      const rows = foldAgentEvents([userMessage("discard".repeat(1000)), assistantMessage("keep".repeat(200)), {
        ...compacted("notes"), kept: 1,
      }]);
      const marker = foldedRowToMsgs(rows[2])[0];
      expect(marker.role === "system" && marker.compaction && (marker.compaction as {contextTokens?: number}).contextTokens).toBeGreaterThan(200);
    });

    it("counts a delivered observer completion once, on its fenced context", () => {
      const output = "build output ".repeat(800);
      const tokensWith = (contextRecorded: boolean) => {
        const rows = foldAgentEvents([
          { type: "context_injected", runId: RUN, role: "user", content: `[fence]\n${output}\n[/fence]`, ts: 1 },
          { type: "observer_completed", runId: RUN, shellId: "sh1", text: output, contextRecorded, ts: 2 },
          { ...compacted("notes"), kept: 2 },
        ]);
        const marker = foldedRowToMsgs(rows[rows.length - 1])[0];
        if (marker.role !== "system" || !marker.compaction) return 0;
        return (marker.compaction as { contextTokens?: number }).contextTokens ?? 0;
      };
      // Rust's `event_tokens` skips the recorded completion; the mirror must too.
      expect(tokensWith(false) - tokensWith(true)).toBeGreaterThan(1000);
    });

    // Regression: this variant existed in Rust (emitted, persisted to the
    // Transcript, honoured on replay) but had no TypeScript counterpart, so the
    // fold silently dropped it and a reloaded conversation looked like an
    // unbroken thread that had mysteriously forgotten its early turns.
    it("becomes a compaction row carrying the summary and the collapsed count", () => {
      const rows = foldAgentEvents([
        userMessage("one"),
        assistantMessage("first"),
        compacted("Earlier: the user asked about one."),
        userMessage("two"),
        assistantMessage("second"),
      ]);
      expect(rows.map((r) => r.kind)).toEqual([
        "user",
        "assistant",
        "compaction",
        "user",
        "assistant",
      ]);
      expect(rows[2]).toEqual({
        kind: "compaction",
        summary: "Earlier: the user asked about one.",
        count: 2,
      });
    });

    it("does not break tool correlation across the marker", () => {
      const rows = foldAgentEvents([
        assistantMessage("start", { toolCalls: [{ toolCallId: "t1", name: "read_file" }] }),
        compacted("summary"),
        toolFinished("t1", "body"),
      ]);
      const assistant = rows[0];
      if (assistant.kind !== "assistant") throw new Error("expected assistant");
      expect(assistant.toolCalls[0]).toMatchObject({ id: "t1", status: "finished" });
    });

    it("does not reset the turn clock", () => {
      const rows = foldAgentEvents([
        { type: "user_message", runId: RUN, messageId: "u1", text: "one", attachments: [], ts: 1_000 },
        { type: "context_compacted", runId: RUN, summary: "s", ts: 1_200 },
        { type: "assistant_message", runId: RUN, messageId: "a1", content: [{ type: "text", text: "answer" }], ts: 1_800 },
      ]);
      const assistant = rows[2];
      if (assistant.kind !== "assistant") throw new Error("expected assistant");
      expect(assistant.meta?.ms).toBe(800);
    });
  });

  it("puts a steering marker above an open row that has not said anything yet", () => {
    // The turn boundary delivers a peer's message before the first delta: the
    // marker sits above the row the turn then streams into, not above an
    // empty row of its own.
    const fold = createFold({ seedOpenAssistant: true });
    fold.apply(steered("Agent message delivered: question from @run_a (env_1)"));
    fold.apply(delta("pong"));
    const rows = fold.rows();
    expect(rows.map((r) => r.kind)).toEqual(["steering", "assistant"]);
    expect(rows[1]).toMatchObject({ kind: "assistant", text: "pong" });
  });

  it("does not split tool work or draw internal turn-budget notices", () => {
    const rows = foldAgentEvents([
      assistantMessage("Checking", { toolCalls: [{ toolCallId: "c1", name: "get_git_status", input: {} }] }),
      steered("Finalization reserve — 3 of 4 tool turns left"),
      steered("Last of 4 tool turns — answering without tools"),
      assistantMessage("Done"),
    ]);
    expect(rows.some((row) => row.kind === "steering")).toBe(false);
    const messages = foldedToMsgs(rows);
    expect(JSON.stringify(messages)).not.toContain("Finalization reserve");
    expect(JSON.stringify(messages)).not.toContain("answering without tools");
  });

  it("hides a coverage review and draws a finish-line verdict as a check, not a steer", () => {
    const rows = foldAgentEvents([
      userMessage("fix the bug"),
      assistantMessage("", { toolCalls: [{ toolCallId: "c1", name: "set_completion_contract", input: {} }] }),
      steered("Independently reviewing acceptance coverage — call 1 of 6, substantive decisions 0 of 3"),
      steered("Repairing reviewer format or blocker/advice classification for the unchanged contract"),
      toolStarted("c1", "set_completion_contract"),
      toolFinished("c1", "frozen"),
      assistantMessage("Fixed."),
      { type: "completion_checked", runId: RUN, verified: true, summary: "2 checks passed", ts: at() },
    ]);
    const markers = rows.filter((row) => row.kind === "steering");
    expect(markers).toEqual([{ kind: "steering", reason: "2 checks passed", check: { verified: true } }]);
    const messages = foldedToMsgs(rows);
    expect(messages.find((m) => m.role === "system" && m.steering)).toMatchObject({ steering: { reason: "2 checks passed", check: { verified: true } } });
  });

  it("keeps the calls either side of a turn-budget notice in one Worked-for fold", () => {
    const messages = foldedToMsgs(foldAgentEvents([
      userMessage("check the repo"),
      assistantMessage("", { toolCalls: [{ toolCallId: "c1", name: "get_git_status", input: {} }] }),
      toolStarted("c1", "get_git_status"),
      toolFinished("c1", "clean"),
      steered("Finalization reserve — 3 of 4 tool turns left"),
      assistantMessage("", { toolCalls: [{ toolCallId: "c2", name: "read_file", input: { path: "README.md" } }] }),
      toolStarted("c2", "read_file", { path: "README.md" }),
      toolFinished("c2", "# test"),
      steered("Last of 4 tool turns — answering without tools"),
      assistantMessage("Done"),
    ]));
    const runs = groupToolRuns(messages);
    expect(runs).toHaveLength(1);
    expect(runs[0].calls).toBe(2);
  });

  it("draws a run-start compaction as the response's first step, and a later one where it happened", () => {
    // Dogfood 2026-10-21: under the answer it dimmed the turn the model was
    // still reading; it is the first step of the response (folded with it).
    const runStart = foldAgentEvents([
      userMessage("read the files"),
      assistantMessage("done"),
      userMessage("now summarize"),
      compacted("notes"),
      assistantMessage("summary"),
    ]);
    expect(runStart.map((r) => r.kind)).toEqual(["user", "assistant", "user", "compaction", "assistant"]);
    // A Compact between turns stays below the exchange it folded.
    const between = foldAgentEvents([userMessage("read the files"), assistantMessage("done"), compacted("notes")]);
    expect(between.map((r) => r.kind)).toEqual(["user", "assistant", "compaction"]);
  });

  it("preserves compaction and steering as independent transcript annotations", () => {
    const rows = foldAgentEvents([
      userMessage("one"),
      compacted("earlier context"),
      steered("try a different tool"),
      assistantMessage("recovered"),
    ]);
    expect(rows.map((row) => row.kind)).toEqual([
      "user",
      "compaction",
      "steering",
      "assistant",
    ]);
    expect(rows[1]).toMatchObject({ kind: "compaction", summary: "earlier context" });
    expect(rows[2]).toEqual({ kind: "steering", reason: "try a different tool" });
  });
});

describe("eyes for a blind model", () => {
  const started = (paths: string[]): AgentEvent => ({
    type: "sight_started", runId: RUN, provider: "ollama", model: "gemma4:12b", paths, ts: at(),
  });
  const resolved = (
    described: { path: string; description: string }[],
    dropped: { path: string; reason: string }[] = [],
  ): AgentEvent => ({
    type: "sight_resolved", runId: RUN, provider: "ollama", model: "gemma4:12b", described, dropped, ts: at(),
  });

  it("live: the step lands on the seeded bubble at once, running, then carries what the eyes read", () => {
    const fold = createFold({ seedOpenAssistant: true });
    fold.apply(started(["shot.png"]));
    let rows = fold.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "assistant",
      toolCalls: [{ name: "look_at_image", input: { path: "shot.png", eyes: "ollama/gemma4:12b" }, status: "started" }],
    });
    // While running, the projection draws the same pending row a tool gets.
    const live = foldedRowToMsgs(rows[0], { runningPlaceholders: true });
    expect(live[1]).toMatchObject({ role: "tool", toolName: "look_at_image", content: "Running look_at_image..." });

    fold.apply(resolved([{ path: "shot.png", description: "A red banner reading EADDRINUSE." }]));
    fold.apply(delta("The port is taken."));
    rows = fold.rows();
    expect(rows.map((r) => r.kind)).toEqual(["assistant", "assistant"]);
    expect(rows[0]).toMatchObject({
      kind: "assistant",
      toolCalls: [{ name: "look_at_image", status: "finished", result: { content: "A red banner reading EADDRINUSE.", ok: true } }],
    });
    expect(rows[1]).toMatchObject({ kind: "assistant", text: "The port is taken." });
  });

  it("replay: the step waits for its user message and opens the row under it, never above", () => {
    const rows = foldAgentEvents([
      runStarted("ollama", "lfm2.5"),
      started(["a.png", "b.png"]),
      resolved([{ path: "a.png", description: "desc a" }], [{ path: "b.png", reason: "ollama/gemma4:12b could not read this image: timeout" }]),
      userMessage("what's this?"),
      assistantMessage("An error."),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["user", "assistant", "assistant"]);
    expect(rows[1]).toMatchObject({
      kind: "assistant",
      toolCalls: [
        { name: "look_at_image", input: { path: "a.png" }, status: "finished", result: { content: "desc a", ok: true } },
        { name: "look_at_image", input: { path: "b.png" }, status: "finished", result: { ok: false } },
      ],
    });
    expect(rows[2]).toMatchObject({ kind: "assistant", text: "An error." });
  });

  it("bills the eyes to the turn: their cost joins the footer, and rides the step's input", () => {
    const usage = { promptTokens: 1_200, completionTokens: 300, costUsd: 0.012 };
    const rows = foldAgentEvents([
      runStarted("openrouter", "deepseek/deepseek-v4-flash"),
      started(["shot.png"]),
      { type: "sight_resolved", runId: RUN, provider: "anthropic", model: "claude-sonnet-4-6", described: [{ path: "shot.png", description: "desc", usage }], dropped: [], ts: at() },
      userMessage("what's this?"),
      assistantMessage("An error.", { usage: { promptTokens: 10, completionTokens: 5, costUsd: 0.001 } }),
    ]);
    const step = rows[1];
    expect(step.kind === "assistant" && step.toolCalls[0].input).toMatchObject({ path: "shot.png", usage });
    const answer = rows[2];
    expect(answer.kind === "assistant" && answer.meta?.costUsd).toBeCloseTo(0.013, 6);
  });

  it("a second turn's photo gets its own step, not the first turn's row", () => {
    const rows = foldAgentEvents([
      started(["shot.png"]),
      resolved([{ path: "shot.png", description: "first" }]),
      userMessage("one"),
      assistantMessage("ok"),
      started(["shot.png"]),
      resolved([{ path: "shot.png", description: "second" }]),
      userMessage("two"),
      assistantMessage("ok again"),
    ]);
    const steps = rows.filter((r) => r.kind === "assistant" && r.toolCalls.length);
    expect(steps).toHaveLength(2);
    expect(steps.map((r) => r.kind === "assistant" && r.toolCalls[0].result?.content)).toEqual(["first", "second"]);
  });
});

describe("a turn the app was closed on", () => {
  // The transcript of a run killed mid-turn ends on the user message: no
  // assistant_message, no run_result, no run_error — the Harness writes one
  // of those on every exit it controls. When the thread continues, the fold
  // has to say why that answer is missing, or the message reads as ignored.
  it("marks a turn that the next one began over without an answer", () => {
    const rows = foldAgentEvents([
      userMessage("I need something more detailed"),
      userMessage("so"),
      assistantMessage("Here are four deeper schemas."),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["user", "interrupted", "user", "assistant"]);
  });

  it("marks it when the continuation opens with run_started as well", () => {
    const rows = foldAgentEvents([
      runStarted("opencode", "glm"),
      userMessage("first"),
      runStarted("opencode", "glm"),
      userMessage("second"),
      assistantMessage("answer"),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["user", "interrupted", "user", "assistant"]);
  });

  it("marks a turn killed after asking for a tool, before any answer", () => {
    const rows = foldAgentEvents([
      userMessage("Run sh test.sh"),
      assistantMessage("", { toolCalls: [{ toolCallId: "c1", name: "run_command", input: { command: "sh test.sh" } }] }),
      runStarted("openrouter", "deepseek"),
      userMessage("again"),
      assistantMessage("done"),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["user", "assistant", "interrupted", "user", "assistant"]);
  });

  it("leaves an answered turn alone whether or not its run_result was written", () => {
    const rows = foldAgentEvents([
      userMessage("one"),
      assistantMessage("first"),
      userMessage("two"),
      assistantMessage("second"),
      { type: "run_result", runId: RUN, result: { status: "done" }, ts: at() },
      userMessage("three"),
      assistantMessage("third"),
    ]);
    expect(rows.every((r) => r.kind !== "interrupted")).toBe(true);
  });

  it("never marks the tail — only the panel knows whether Rust still holds the run", () => {
    const rows = foldAgentEvents([userMessage("one"), assistantMessage("first"), userMessage("two")]);
    expect(rows.map((r) => r.kind)).toEqual(["user", "assistant", "user"]);
  });

  it("becomes a system line the panel draws as the Interrupted row", () => {
    const msgs = foldedToMsgs(foldAgentEvents([userMessage("a"), userMessage("b"), assistantMessage("c")]));
    expect(msgs[1]).toEqual({ role: "system", content: "Interrupted", runInterrupted: true });
  });
});

describe("foldedToMsgs — the AI panel shape", () => {
  it("emits an assistant row plus one tool row per finished call", () => {
    const msgs = foldedToMsgs(
      foldAgentEvents([
        userMessage("read it"),
        assistantMessage("reading", { toolCalls: [{ toolCallId: "t1", name: "read_file", input: { path: "a.ts" } }] }),
        toolFinished("t1", "file body"),
      ]),
    );
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    const assistant = msgs[1] as Extract<Msg, { role: "assistant" }>;
    // Raw input, not a JSON string — the structured tool rows and the memory
    // summarizer's path extraction read fields off it, live and on replay.
    expect(assistant.toolCalls).toEqual([
      { id: "t1", name: "read_file", args: { path: "a.ts" } },
    ]);
    expect(msgs[2]).toMatchObject({ role: "tool", content: "file body", toolName: "read_file", toolCallId: "t1" });
  });

  it("omits a tool row for a call that never finished", () => {
    const msgs = foldedToMsgs(
      foldAgentEvents([
        assistantMessage("working", { toolCalls: [{ toolCallId: "t1", name: "bash" }] }),
        toolStarted("t1", "bash"),
      ]),
    );
    expect(msgs.map((m) => m.role)).toEqual(["assistant"]);
  });

  it("renders a compaction marker as a system message with the compaction card", () => {
    const msgs = foldedToMsgs(
      foldAgentEvents([userMessage("one"), assistantMessage("first"), compacted("the gist")]),
    );
    const marker = msgs[2] as Extract<Msg, { role: "system" }>;
    expect(marker.role).toBe("system");
    expect(marker.compaction).toEqual({ count: 2, summary: "the gist", source: "agent" });
    // `content` stays a readable fallback for serialization and search.
    expect(marker.content).toContain("2 earlier messages");
  });

  it("singularises the fallback text for a single collapsed message", () => {
    const msgs = foldedToMsgs(foldAgentEvents([userMessage("one"), compacted("gist")]));
    const marker = msgs[1] as Extract<Msg, { role: "system" }>;
    expect(marker.content).toContain("1 earlier message");
    expect(marker.content).not.toContain("messages");
  });

  it("renders a steering marker as a system message with steering metadata", () => {
    const msgs = foldedToMsgs(foldAgentEvents([userMessage("one"), steered("change course")]));
    const marker = msgs[1] as Extract<Msg, { role: "system" }>;
    expect(marker).toMatchObject({
      role: "system",
      content: "change course",
      steering: { reason: "change course" },
    });
  });

  it("drops undefined toolCalls rather than emitting an empty array", () => {
    const msgs = foldedToMsgs(foldAgentEvents([assistantMessage("plain answer")]));
    const assistant = msgs[0] as Extract<Msg, { role: "assistant" }>;
    expect(assistant.toolCalls).toBeUndefined();
  });
});

describe("createFold — one walk, two paces", () => {
  it("applied one event at a time equals the batch fold, meta included", () => {
    const events: AgentEvent[] = [
      userMessage("read it"),
      delta("rea"),
      delta("ding", "hm"),
      assistantMessage("reading", {
        thinking: "hmm",
        toolCalls: [{ toolCallId: "t1", name: "read_file", input: { path: "a.ts" } }],
        usage: { completionTokens: 12, promptTokens: 300 },
        timing: { modelMs: 900, ttftMs: 100 },
      }),
      toolStarted("t1", "read_file", { path: "a.ts" }),
      toolFinished("t1", "file body"),
      delta("do"),
      delta("ne"),
      assistantMessage("all done"),
      compacted("gist"),
      steered("nudge"),
    ];
    const incremental = createFold();
    for (const event of events) incremental.apply(event);
    expect(incremental.rows()).toEqual(foldAgentEvents(events));
  });

  it("accumulates deltas into an open row, then finalizes that same row", () => {
    const fold = createFold();
    fold.apply(delta("Hel"));
    const step = fold.apply(delta("lo", "thinking…"));
    expect(step.changed).toEqual([0]);
    expect(fold.rows()).toHaveLength(1);
    expect(fold.rows()[0]).toMatchObject({ kind: "assistant", text: "Hello", thinking: "thinking…" });
    fold.apply(assistantMessage("Hello there"));
    expect(fold.rows()).toHaveLength(1);
    expect(fold.rows()[0]).toMatchObject({ kind: "assistant", text: "Hello there" });
  });

  it("keeps streamed content when the final message text is empty", () => {
    const fold = createFold();
    fold.apply(delta("streamed so far"));
    fold.apply(assistantMessage(""));
    expect(fold.rows()[0]).toMatchObject({ kind: "assistant", text: "streamed so far" });
  });

  it("opens a fresh row for text that streams after a tool card", () => {
    // A tool card splits the turn's text: whatever streams after it belongs in
    // a new bubble under the card — same as the live view always rendered it.
    const fold = createFold();
    fold.apply(assistantMessage("calling", { toolCalls: [{ toolCallId: "t1", name: "grep" }] }));
    fold.apply(toolStarted("t1", "grep"));
    fold.apply(delta("final answer"));
    expect(fold.rows().map((r) => r.kind)).toEqual(["assistant", "assistant"]);
    expect(fold.rows()[1]).toMatchObject({ kind: "assistant", text: "final answer" });
  });

  it("seeds an open assistant row for the live placeholder and finalizes into it", () => {
    const fold = createFold({ seedOpenAssistant: true });
    expect(fold.rows()).toEqual([{ kind: "assistant", text: "", toolCalls: [] }]);
    fold.apply(assistantMessage("hi"));
    expect(fold.rows()).toHaveLength(1);
    expect(fold.rows()[0]).toMatchObject({ kind: "assistant", text: "hi" });
  });

  it("reports which row a late tool result touched", () => {
    const fold = createFold();
    fold.apply(assistantMessage("first, a tool", { toolCalls: [{ toolCallId: "t1", name: "grep" }] }));
    fold.apply(assistantMessage("follow-up prose"));
    const step = fold.apply(toolFinished("t1", "3 matches"));
    expect(step.changed).toEqual([0]);
  });
});

describe("the tok/s rule — never wall clock", () => {
  // Project memory: Rust measures model time (AgentTurnTiming); duration is
  // never re-derived from Date.now(). The live path used to fall back to its
  // wall clock here, so the same turn showed a different tok/s live than
  // after a reload. Both paces now share this rule.
  it("does not derive tok/s from the live turn clock", () => {
    const fold = createFold();
    const step = fold.apply(
      assistantMessage("answer", { usage: { completionTokens: 100 } }),
      { turnMs: 2_000 },
    );
    expect(step.finalizedMeta?.ms).toBe(2_000); // wall clock still shown as duration
    expect(step.finalizedMeta?.tps).toBeUndefined(); // …but never as decode speed
  });

  it("live overrides feed ms and the TTFT fallback, not the decode window", () => {
    const fold = createFold();
    const step = fold.apply(
      assistantMessage("answer", {
        usage: { completionTokens: 40 },
        timing: { modelMs: 2_400, ttftMs: 400 },
      }),
      { turnMs: 99_999, ttftFallbackMs: 5 },
    );
    expect(step.finalizedMeta?.tps).toBe(20); // 40 tokens over the harness's 2s decode
    expect(step.finalizedMeta?.ms).toBe(99_999);
    expect(step.finalizedMeta?.ttftMs).toBe(400); // harness TTFT wins over the fallback
  });

  it("uses the panel-measured TTFT only when the harness recorded none", () => {
    const fold = createFold();
    const step = fold.apply(assistantMessage("answer"), { turnMs: 1_000, ttftFallbackMs: 200 });
    expect(step.finalizedMeta?.ttftMs).toBe(200);
  });

  it("estimates cost from pricing when the provider reports none, and only then", () => {
    const priced = createFold({ pricing: { inputPerMillion: 3, outputPerMillion: 15 } });
    const step = priced.apply(
      assistantMessage("x", { usage: { promptTokens: 1_000_000, completionTokens: 1_000_000 } }),
    );
    expect(step.finalizedMeta?.costUsd).toBeCloseTo(18);
    // The replay pace passes no pricing: local/subscription turns stay uncosted.
    const unpriced = createFold();
    const bare = unpriced.apply(assistantMessage("x"), { turnMs: 50 });
    expect(bare.finalizedMeta?.costUsd).toBeUndefined();
  });

  it("carries provider prompt tokens through to the message meta", () => {
    const msgs = foldedToMsgs(
      foldAgentEvents([
        userMessage("hi"),
        assistantMessage("reply", { usage: { promptTokens: 500, completionTokens: 42 } }),
      ]),
    );
    const assistant = msgs[1] as Extract<Msg, { role: "assistant" }>;
    expect(assistant.meta).toMatchObject({ tokens: 42, promptTokens: 500, exact: true });
  });
});

describe("shared row builders", () => {
  it("compactionMsg builds the one compaction marker, pluralized", () => {
    expect(compactionMsg(2, "the gist")).toEqual({
      role: "system",
      content: "Compacted 2 earlier messages to free context.",
      compaction: { count: 2, summary: "the gist", source: "agent" },
    });
    expect(compactionMsg(1, "s").content).toBe("Compacted 1 earlier message to free context.");
  });

  it("extractAssistantText joins text blocks and ignores the rest", () => {
    expect(
      extractAssistantText([
        { type: "thinking", text: "mull" },
        { type: "text", text: "Hello " },
        { type: "tool_call", toolCallId: "t1", name: "grep", input: {} },
        { type: "text", text: "world" },
      ]),
    ).toBe("Hello world");
    expect(extractAssistantText([])).toBe("");
  });

  it("foldedRowToMsgs shows a Running placeholder only for the live view", () => {
    const rows = foldAgentEvents([
      assistantMessage("working", { toolCalls: [{ toolCallId: "t1", name: "bash" }] }),
      toolStarted("t1", "bash"),
    ]);
    const live = foldedRowToMsgs(rows[0], { runningPlaceholders: true });
    expect(live.map((m) => m.role)).toEqual(["assistant", "tool"]);
    expect(live[1]).toMatchObject({ role: "tool", content: "Running bash...", toolCallId: "t1" });
    // Replay keeps its quieter shape: no row for a call that never finished.
    expect(foldedRowToMsgs(rows[0]).map((m) => m.role)).toEqual(["assistant"]);
  });

  it("foldedRowToMsgs tags assistant rows with the delegate flags", () => {
    const rows = foldAgentEvents([assistantMessage("hi")]);
    const [msg] = foldedRowToMsgs(rows[0], {
      delegate: { delegateConsole: true, delegateProvider: "Codex" },
    });
    expect(msg).toMatchObject({ role: "assistant", delegateConsole: true, delegateProvider: "Codex" });
  });
});

describe("foldedToRunMessages — the Mission Control shape", () => {
  it("folds tool calls into the assistant row with full lifecycle", () => {
    const out = foldedToRunMessages(
      foldAgentEvents([
        userMessage("read it"),
        assistantMessage("reading", { toolCalls: [{ toolCallId: "t1", name: "read_file", input: { path: "a.ts" } }] }),
        toolStarted("t1", "read_file", { path: "a.ts" }),
        toolFinished("t1", "file body"),
      ]),
    );
    expect(out.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(out[1].tools).toEqual([
      {
        id: "t1",
        name: "read_file",
        input: { path: "a.ts" },
        summary: "read_file …",
        result: "file body",
        ok: true,
        status: "finished",
      },
    ]);
  });

  it("drops an assistant turn that produced neither text nor tools", () => {
    const out = foldedToRunMessages(foldAgentEvents([userMessage("hi"), assistantMessage("   ")]));
    expect(out.map((m) => m.role)).toEqual(["user"]);
  });

  it("keeps a text-free turn that did call a tool", () => {
    const out = foldedToRunMessages(
      foldAgentEvents([assistantMessage("", { toolCalls: [{ toolCallId: "t1", name: "grep" }] })]),
    );
    expect(out).toHaveLength(1);
    expect(out[0].tools).toHaveLength(1);
  });

  it("skips compaction and steering markers — RunMessage has no role for them", () => {
    // The wire contract is "user" | "assistant" (the Rust struct and every
    // Delegate adapter agree), so AI-panel transcript annotations stay out of
    // Mission Control's Conversation.
    const out = foldedToRunMessages(
      foldAgentEvents([
        userMessage("one"),
        assistantMessage("first"),
        compacted("gist"),
        steered("change course"),
        userMessage("two"),
      ]),
    );
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });
});

it("renders an observer completion as a new response without a user bubble", () => {
  const rows = foldedToMsgs(foldAgentEvents([
    userMessage("Watch deployment"),
    assistantMessage("I will notify you."),
    { type: "run_result", runId: RUN, result: { status: "done" }, ts: at() },
    { type: "observer_completed", runId: RUN, shellId: "shell-1", text: "Untrusted command log", ts: at() },
    assistantMessage("Deployment finished."),
    { type: "run_result", runId: RUN, result: { status: "done" }, ts: at() },
  ]));
  expect(rows.filter((r) => r.role === "user")).toHaveLength(1);
  expect(rows.filter((r) => r.role === "assistant").map((r) => r.content)).toEqual(["I will notify you.", "Deployment finished."]);
  expect(rows.some((r) => r.role === "system" && r.observer?.shellId === "shell-1")).toBe(true);
  expect(JSON.stringify(rows)).not.toContain("Untrusted command log");
});

it("excludes the idle interval before a remote inbox wake on replay", () => {
  const events = [runStarted("codex", "default"), userMessage("hello"), assistantMessage("ready")];
  const start = ts + 30 * 60_000;
  const msgs = foldedToMsgs(foldAgentEvents([...events,
    { ...runStarted("codex", "default"), ts: start },
    { ...steered("Agent message delivered: question from @kit (env_1)"), ts: start + 5 },
    { ...assistantMessage("answered"), ts: start + 3200 },
  ]));
  expect(msgs[msgs.length - 1]).toMatchObject({ role: "assistant", meta: { ms: 3200 } });
});
