import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToastOptions } from "./toast";

const toasts: Array<{ id: number; message: string } & ToastOptions> = [];
const dismissed: number[] = [];
const answers: unknown[] = [];
const macNotes: Array<{ title: string; subtitle?: string; body: string }> = [];
vi.mock("./toast", () => ({
  notify: (message: string, opts: ToastOptions = {}) => { toasts.push({ id: toasts.length + 1, message, ...opts }); return toasts.length; },
  dismissToast: (id: number) => { dismissed.push(id); },
}));
vi.mock("./conversationNavigation", () => ({ canOpenConversation: () => true, openConversation: () => true }));
const rust: { status: string | null; events: unknown[] } = { status: null, events: [] };
vi.mock("./agent/client", () => ({
  resolvePermission: async (input: unknown) => { answers.push(input); },
  notifyMac: async (input: { title: string; subtitle?: string; body: string }) => { macNotes.push(input); },
  getAgentRunStatus: async () => rust.status,
  readAgentRunEvents: async () => rust.events,
}));
vi.mock("./klideConvos", () => ({ getKlideConvos: () => [{ id: "convo-1", title: "Fix the login", provider: "anthropic" }] }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
const live = new Set<string>();
const liveListeners = new Set<() => void>();
const outcomeListeners = new Set<(id: string, outcome: "complete" | "failure") => void>();
vi.mock("./sound", () => ({ playSound: vi.fn() }));
vi.mock("./runningConversations", () => ({
  getRunningConversationIds: () => live,
  subscribeRunOutcomes: (fn: (id: string, outcome: "complete" | "failure") => void) => { outcomeListeners.add(fn); return () => outcomeListeners.delete(fn); },
  subscribeRunningConversations: (fn: () => void) => { liveListeners.add(fn); return () => liveListeners.delete(fn); },
}));

import { playSound } from "./sound";
import { applyRunAttention, commandLine, macNotice, markNeedsYou, needsYouNow, needsYouSummary, resetRunAttention, showConversation, unseenEndNow, watchRunAttention } from "./runAttention";

const ask = { runId: "convo-1", state: "asking" as const, kind: "permission" as const, requestId: "perm_1", summary: "Run npm test" };

afterEach(() => {
  vi.mocked(playSound).mockClear();
  resetRunAttention(); toasts.length = 0; dismissed.length = 0; answers.length = 0; macNotes.length = 0;
  live.clear(); rust.status = null; rust.events = [];
});

it("keeps whitespace in shell arguments in the approval notification", () => {
  expect(macNotice("permission", "claude-code", "Rename files", 'The agent asks to run Bash touch "A  B.txt"', false).body)
    .toBe('touch "A  B.txt"');
  expect(commandLine("› touch A\\  B.txt")).toBe("touch A\\  B.txt");
});

describe("runAttention", () => {
  it("an approval in a conversation you are not looking at toasts, answerable, and marks the rail", () => {
    applyRunAttention(ask);
    expect(needsYouNow("convo-1")).toBe(true);
    const t = toasts[0];
    expect(t.message).toBe("Fix the login needs your approval — Run npm test");
    expect(t.provider).toBe("anthropic");
    expect(t.actions?.map((a) => a.label)).toEqual(["Deny", "Allow"]);
    t.actions![0].run();
    expect(answers).toEqual([{ runId: "convo-1", requestId: "perm_1", decision: { behavior: "deny" } }]);
    applyRunAttention({ runId: "convo-1", state: "clear" });
    expect(needsYouNow("convo-1")).toBe(false);
    expect(dismissed).toEqual([t.id]);
  });

  it("says what the conversation waits on, in its words, until it stops", () => {
    applyRunAttention(ask);
    expect(needsYouSummary("convo-1")).toBe("Run npm test");
    applyRunAttention({ runId: "convo-1", state: "clear" });
    expect(needsYouSummary("convo-1")).toBeUndefined();
    applyRunAttention({ ...ask, kind: "question", requestId: "q_1", summary: "Monthly  or\nyearly first?" });
    expect(needsYouSummary("convo-1")).toBe("Asks: Monthly or yearly first?");
  });

  it("a worker asking has no words of its own to say", () => {
    markNeedsYou("convo-1", "worker-1", true);
    expect(needsYouNow("convo-1")).toBe(true);
    expect(needsYouSummary("convo-1")).toBeUndefined();
  });

  it("the conversation on screen shows its own card: no toast, but the rail still knows", () => {
    const release = showConversation("convo-1");
    applyRunAttention(ask);
    expect(toasts).toHaveLength(0);
    expect(needsYouNow("convo-1")).toBe(true);
    release();
  });

  it("a subagent asking under the conversation on screen is its card on the row: no toast", () => {
    const release = showConversation("convo-1");
    applyRunAttention({ ...ask, runId: "child-1", parentId: "convo-1" });
    expect(toasts).toHaveLength(0);
    expect(needsYouNow("convo-1")).toBe(true);
    applyRunAttention({ runId: "child-1", parentId: "convo-1", state: "clear" });
    expect(needsYouNow("convo-1")).toBe(false);
    release();
  });

  it("a subagent asking off screen toasts as its parent, answered as itself", () => {
    applyRunAttention({ ...ask, runId: "child-1", parentId: "convo-1" });
    expect(toasts[0].message).toBe("Fix the login needs your approval — Run npm test");
    expect(needsYouNow("convo-1")).toBe(true);
    expect(needsYouNow("child-1")).toBe(false);
    toasts[0].actions![1].run();
    expect(answers).toEqual([{ runId: "child-1", requestId: "perm_1", decision: { behavior: "allow", scope: "once" } }]);
  });

  it("a question is opened, not answered, from the toast", () => {
    applyRunAttention({ ...ask, kind: "question", summary: "Which model?" });
    expect(toasts[0].message).toBe("Fix the login asks — Which model?");
    expect(toasts[0].actions).toBeUndefined();
    expect(toasts[0].action?.label).toBe("Open");
  });

  it("a run already parked when the window opened still toasts and marks the rail", async () => {
    live.add("convo-1");
    rust.status = "waiting_for_permission";
    rust.events = [{ type: "permission_requested", runId: "convo-1", request: { id: "perm_9", summary: "› sh test.sh" }, ts: 1 }];
    const stop = watchRunAttention();
    await vi.waitFor(() => expect(needsYouNow("convo-1")).toBe(true));
    expect(toasts[0].message).toBe("Fix the login needs your approval — › sh test.sh");
    stop();
  });

  it("a live run that is just working raises nothing", async () => {
    live.add("convo-1");
    rust.status = "running";
    const stop = watchRunAttention();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(needsYouNow("convo-1")).toBe(false);
    expect(toasts).toHaveLength(0);
    stop();
  });

  it("a worker asking marks its parent until it stops asking", () => {
    markNeedsYou("parent", "sub_parent_c1", true);
    markNeedsYou("parent", "sub_parent_c2", true);
    markNeedsYou("parent", "sub_parent_c1", false);
    expect(needsYouNow("parent")).toBe(true);
    markNeedsYou("parent", "sub_parent_c2", false);
    expect(needsYouNow("parent")).toBe(false);
  });

  it("a run that finishes while you are elsewhere marks the row until you open it", async () => {
    rust.status = "running";
    live.add("convo-1");
    const stop = watchRunAttention();
    live.delete("convo-1");
    for (const fn of liveListeners) fn();
    expect(unseenEndNow("convo-1")).toBe("finished");
    showConversation("convo-1")();
    expect(unseenEndNow("convo-1")).toBeUndefined();
    stop();
  });

  it("a run that fails while you are elsewhere says failed, and a later success says finished", () => {
    rust.status = "running";
    const stop = watchRunAttention();
    const turn = (outcome: "complete" | "failure") => {
      live.add("convo-1");
      for (const fn of liveListeners) fn();
      for (const fn of outcomeListeners) fn("convo-1", outcome);
      live.delete("convo-1");
      for (const fn of liveListeners) fn();
    };
    turn("failure");
    expect(unseenEndNow("convo-1")).toBe("failed");
    turn("complete");
    expect(unseenEndNow("convo-1")).toBe("finished");
    // A failure you watched leaves nothing behind for the next turn.
    const release = showConversation("convo-1");
    turn("failure");
    release();
    expect(unseenEndNow("convo-1")).toBeUndefined();
    stop();
  });

  it("a run that finishes in a shown panel while the window is behind another app leaves no dot", () => {
    rust.status = "running";
    live.add("convo-1");
    const release = showConversation("convo-1");
    const stop = watchRunAttention();
    vi.stubGlobal("document", { hasFocus: () => false, visibilityState: "visible", addEventListener() {}, removeEventListener() {} });
    try {
      live.delete("convo-1");
      for (const fn of liveListeners) fn();
      expect(unseenEndNow("convo-1")).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      release();
      stop();
    }
  });

  it("a run that finishes on screen leaves nothing to catch up on", () => {
    rust.status = "running";
    live.add("convo-1");
    const release = showConversation("convo-1");
    const stop = watchRunAttention();
    live.delete("convo-1");
    for (const fn of liveListeners) fn();
    expect(unseenEndNow("convo-1")).toBeUndefined();
    release();
    stop();
  });
});

it("requires opening the full card for an outside-folder approval, including recovery", async () => {
  live.add("convo-1");
  rust.status = "waiting_for_permission";
  rust.events = [{ type: "permission_requested", runId: "convo-1", request: {
    id: "outside", summary: "Edit test.sh", input: { externalPaths: ["/other/test.sh"] },
  }, ts: 1 }];
  const stop = watchRunAttention();
  try {
    await vi.waitFor(() => expect(toasts).toHaveLength(1));
    expect(toasts[0].message).toContain("Outside its working folder");
    expect(toasts[0].actions?.some((a) => a.label === "Allow")).not.toBe(true);
    expect(toasts[0].action?.label).toBe("Open");
  } finally { stop(); }
});

it("sounds once for an off-screen approval, and never repeats a duplicate request", () => {
  applyRunAttention(ask);
  applyRunAttention(ask);
  expect(playSound).toHaveBeenCalledExactlyOnceWith("attention");
});

it("keeps a watched conversation quiet, including completion and failure", () => {
  const release = showConversation("convo-1");
  const stop = watchRunAttention();
  applyRunAttention(ask);
  for (const fn of outcomeListeners) fn("convo-1", "complete");
  for (const fn of outcomeListeners) fn("convo-1", "failure");
  expect(playSound).not.toHaveBeenCalled();
  release();
  for (const fn of outcomeListeners) fn("convo-1", "failure");
  expect(playSound).toHaveBeenCalledExactlyOnceWith("failure");
  stop();
});

const diffAsk = { runId: "convo-1", state: "asking" as const, kind: "diff" as const, requestId: "diff_1", summary: "Edit src/session.ts" };

it("an edit waiting for review toasts with Open only, never Allow or Deny", () => {
  applyRunAttention(diffAsk);
  expect(needsYouNow("convo-1")).toBe(true);
  expect(toasts[0].message).toBe("Fix the login has an edit to review — Edit src/session.ts");
  expect(toasts[0].actions).toBeUndefined();
  expect(toasts[0].action?.label).toBe("Open");
  applyRunAttention({ runId: "convo-1", state: "clear" });
  expect(needsYouNow("convo-1")).toBe(false);
});

it("a run parked on a diff when the window opened is recovered", async () => {
  live.add("convo-1");
  rust.status = "waiting_for_diff";
  rust.events = [{ type: "diff_proposed", runId: "convo-1", proposal: { id: "diff_9", path: "src/a.ts", isCreate: true }, ts: 1 }];
  const stop = watchRunAttention();
  try {
    await vi.waitFor(() => expect(needsYouNow("convo-1")).toBe(true));
    expect(toasts[0].message).toBe("Fix the login has an edit to review — Create src/a.ts");
  } finally { stop(); }
});

it("posts one macOS notification per ask while Klide is not in front, none while it is", () => {
  vi.stubGlobal("document", { hasFocus: () => false, visibilityState: "visible" });
  try {
    applyRunAttention(diffAsk);
    applyRunAttention(diffAsk);
    expect(macNotes).toEqual([{ title: "Kit has an edit to review", subtitle: "Fix the login", body: "Edit src/session.ts" }]);
    applyRunAttention({ runId: "convo-1", state: "clear" });
    applyRunAttention(ask);
    expect(macNotes[1]).toEqual({ title: "Kit needs your approval", subtitle: "Fix the login", body: "Run npm test" });
  } finally { vi.unstubAllGlobals(); }
  vi.stubGlobal("document", { hasFocus: () => true, visibilityState: "visible" });
  try {
    applyRunAttention({ runId: "convo-1", state: "clear" });
    applyRunAttention({ ...ask, requestId: "perm_2" });
    expect(macNotes).toHaveLength(2);
  } finally { vi.unstubAllGlobals(); }
});

it("the conversation you left open behind another app gets a macOS notification, not a toast", () => {
  vi.stubGlobal("document", { hasFocus: () => false, visibilityState: "visible" });
  const release = showConversation("convo-1");
  try {
    applyRunAttention(diffAsk);
    applyRunAttention(diffAsk);
    expect(toasts).toHaveLength(0);
    expect(macNotes).toHaveLength(1);
    expect(playSound).toHaveBeenCalledExactlyOnceWith("attention");
  } finally { release(); vi.unstubAllGlobals(); }
});

it("opening the conversation takes its toast down, however you get there", () => {
  applyRunAttention(diffAsk);
  showConversation("convo-2")();
  expect(dismissed).toEqual([]);
  showConversation("convo-1")();
  expect(dismissed).toEqual([toasts[0].id]);
  expect(needsYouNow("convo-1")).toBe(true);
});

it("reads a relayed command as it would be typed, and names the agent", () => {
  // Dogfood 2026-12-09: the body was "Approval: The agent asks to run Bash
  // cd /Users/…/KIDE-scope/src-tauri/src && python3 - <<'EOF'", cut mid-path.
  expect(commandLine("The agent asks to run Bash cd /Users/p/Code/KIDE-scope/src-tauri/src && python3 - <<'EOF'\nprint(1)\nEOF"))
    .toBe("python3 - <<'EOF'\u2003in KIDE-scope/src-tauri/src");
  expect(commandLine("› npm test")).toBe("npm test");
  expect(commandLine("run_command: $ git status")).toBe("git status");
  expect(commandLine("web_fetch example.com")).toBe("web_fetch example.com");
  expect(macNotice("permission", "claude-code", "rate the hygiene of my harness /6: 1. one worker per scoped task and round, 2. precise briefs", "The agent asks to run Bash cd /a/KIDE-card && sed -n 50,80p x.rs", true))
    .toEqual({
      title: "Claude Code needs your approval",
      subtitle: "rate the hygiene of my harness /6: 1. one worker per scoped…",
      body: "sed -n 50,80p x.rs\u2003in a/KIDE-card\u2003outside its folder",
    });
  expect(macNotice("question", "codex", "Plan", "Which  branch?", false))
    .toEqual({ title: "Codex has a question", subtitle: "Plan", body: "Which branch?" });
});
