import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation, Msg } from "./types";
import { memoryStorage } from "../../testStorage";
import { historyBefore, withCarriedHistory } from "./carriedHistory";
import {
  applyConversationSessionTransition,
  displayedConversationBranch,
  conversationSessionReducer,
  restoreConversationSession,
  snapshotConversationSession,
  type ConversationSession,
  type ConversationSessionAction,
} from "./conversationSession";
import type { PanelSession } from "./storedConversations";

const userMessage: Msg = { role: "user", content: "Inspect the workspace" };

function session(overrides: Partial<ConversationSession> = {}): ConversationSession {
  return {
    conversationId: "conversation-a",
    messages: [userMessage, { role: "assistant", content: "Working" }],
    provider: "ollama",
    model: "qwen3",
    workspaceRoot: "/workspace",
    branch: "feature/a",
    worktree: "a",
    delegateSession: null,
    carriedHistory: null,
    forkedFrom: null,
    run: { active: false, activity: null },
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("restoreConversationSession", () => {
  it("hydrates identity, messages, provider, model, lineage, and Git metadata atomically", () => {
    const saved: Conversation = {
      id: "saved-run",
      title: "Saved",
      msgs: [userMessage],
      updatedAt: 42,
      provider: "openai",
      model: "gpt-5.4",
      cwd: "/workspace",
      branch: "feature/saved",
      worktree: "saved-tree",
      forkedFrom: {
        conversationId: "parent",
        title: "Parent",
        messageIndex: 2,
        createdAt: 10,
        mode: "chat",
      },
    };
    localStorage.setItem("klide-conversations", JSON.stringify([saved]));
    localStorage.setItem(
      "klide.panelSession.ai-main",
      JSON.stringify({ convoId: saved.id, active: false }),
    );

    expect(
      restoreConversationSession({
        panelId: "ai-main",
        provider: "ollama",
        model: "qwen3",
        workspaceRoot: "/workspace",
        workspaceBranch: "main",
      }),
    ).toEqual({
      conversationId: saved.id,
      messages: saved.msgs,
      provider: "openai",
      model: "gpt-5.4",
      originProvider: "openai",
      originModel: "gpt-5.4",
      workspaceRoot: "/workspace",
      branch: "feature/saved",
      worktree: "saved-tree",
      delegateSession: null,
      carriedHistory: null,
      forkedFrom: saved.forkedFrom,
      run: { active: false, activity: null },
    });
  });

  it("does not carry a hosted panel binding into another Workspace", () => {
    localStorage.setItem(
      "klide-conversations",
      JSON.stringify([
        {
          id: "other-workspace",
          title: "Other",
          msgs: [userMessage],
          updatedAt: 10,
          provider: "openai",
          model: "gpt-5.4",
          cwd: "/other",
        },
      ]),
    );
    localStorage.setItem(
      "klide.panelSession.ai-main",
      JSON.stringify({ convoId: "other-workspace", active: false }),
    );

    const restored = restoreConversationSession({
      panelId: "ai-main",
      provider: "openai",
      model: "gpt-5.4",
      workspaceRoot: "/workspace",
      createId: () => "fresh",
    });

    expect(restored.conversationId).toBe("fresh");
    expect(restored.messages).toEqual([]);
  });

  it("captures the Workspace branch for a brand-new conversation", () => {
    const restored = restoreConversationSession({
      panelId: "ai-main",
      provider: "openai",
      model: "gpt-5.4",
      workspaceRoot: "/workspace",
      workspaceBranch: "feature/current",
      startFresh: true,
      createId: () => "fresh",
    });

    expect(restored.branch).toBe("feature/current");
  });

  it("does not assign the current Workspace branch to an older conversation without branch metadata", () => {
    const saved: Conversation = {
      id: "older-conversation",
      title: "Older conversation",
      msgs: [userMessage],
      updatedAt: 42,
      provider: "openai",
      model: "gpt-5.4",
      cwd: "/workspace",
    };
    localStorage.setItem("klide-conversations", JSON.stringify([saved]));

    const restored = restoreConversationSession({
      initialConversationId: saved.id,
      provider: "openai",
      model: "gpt-5.4",
      workspaceRoot: "/workspace",
      workspaceBranch: "feature/current",
    });

    expect(restored.branch).toBeNull();
  });

  it("restores a scoped empty hosted Conversation before its first Run", () => {
    localStorage.setItem(
      "klide.panelSession.ai-main",
      JSON.stringify({
        convoId: "empty-conversation",
        provider: "openai",
        workspaceRoot: "/workspace",
      }),
    );

    const restored = restoreConversationSession({
      panelId: "ai-main",
      provider: "openai",
      model: "gpt-5.4",
      workspaceRoot: "/workspace",
      createId: () => "fresh",
    });

    expect(restored.conversationId).toBe("empty-conversation");
    expect(restored.messages).toEqual([]);
  });

  it("starts a Focus hero submission from the selected Provider/model instead of a restored panel binding", () => {
    localStorage.setItem(
      "klide-conversations",
      JSON.stringify([
        {
          id: "failed-openrouter-run",
          title: "Failed",
          msgs: [],
          updatedAt: 10,
          provider: "openrouter",
          model: "sakana/fugu-ultra",
          cwd: "/workspace",
        },
      ]),
    );
    localStorage.setItem(
      "klide.panelSession.ai-main",
      JSON.stringify({
        convoId: "failed-openrouter-run",
        provider: "openrouter",
        workspaceRoot: "/workspace",
      }),
    );

    const restored = restoreConversationSession({
      panelId: "ai-main",
      provider: "custom:ontraak-prod",
      model: "qwen3.6:latest",
      workspaceRoot: "/workspace",
      startFresh: true,
      createId: () => "fresh-prod-run",
    });

    expect(restored).toMatchObject({
      conversationId: "fresh-prod-run",
      messages: [],
      provider: "custom:ontraak-prod",
      model: "qwen3.6:latest",
    });
  });

  it("keeps a Delegate panel binding even before it has renderable messages", () => {
    localStorage.setItem(
      "klide.panelSession.delegate-panel",
      JSON.stringify({ convoId: "live-delegate", active: true }),
    );

    const restored = restoreConversationSession({
      panelId: "delegate-panel",
      provider: "codex",
      model: "",
      workspaceRoot: "/workspace",
      createId: () => "fresh",
    });

    expect(restored.conversationId).toBe("live-delegate");
  });

  it("does not reconnect a Delegate binding recorded for another Workspace", () => {
    localStorage.setItem(
      "klide.panelSession.delegate-panel",
      JSON.stringify({
        convoId: "other-delegate",
        provider: "codex",
        workspaceRoot: "/other",
      }),
    );

    const restored = restoreConversationSession({
      panelId: "delegate-panel",
      provider: "codex",
      model: "",
      workspaceRoot: "/workspace",
      createId: () => "fresh",
    });

    expect(restored.conversationId).toBe("fresh");
  });
});

describe("displayedConversationBranch", () => {
  it("prefers the branch recorded by the conversation", () => {
    expect(displayedConversationBranch("feature/conversation")).toBe("feature/conversation");
  });

  it("does not display the current Workspace branch when the conversation has none", () => {
    expect(displayedConversationBranch(null)).toBeNull();
  });
});

describe("conversationSessionReducer", () => {
  it("switches Provider and model without changing Conversation identity or messages", () => {
    const current = session({ run: { active: true, activity: "thinking" } });
    const next = conversationSessionReducer(current, {
      type: "configured",
      provider: "openai",
      model: "gpt-5.4",
    });

    expect(next).toEqual({
      ...current,
      provider: "openai",
      model: "gpt-5.4",
    });
  });

  it("starts fresh without leaking lineage, Git metadata, messages, or Run activity", () => {
    const next = conversationSessionReducer(
      session({
        forkedFrom: {
          conversationId: "parent",
          title: "Parent",
          messageIndex: 1,
          createdAt: 1,
          mode: "chat",
        },
        run: { active: true, activity: "thinking" },
      }),
      { type: "fresh-started", conversationId: "conversation-b" },
    );

    expect(next).toMatchObject({
      conversationId: "conversation-b",
      messages: [],
      branch: null,
      worktree: null,
      forkedFrom: null,
      run: { active: false, activity: null },
      provider: "ollama",
      model: "qwen3",
      workspaceRoot: "/workspace",
    });
  });

  it("branches identity, messages, and lineage in one transition", () => {
    const next = conversationSessionReducer(session(), {
      type: "branched",
      conversationId: "branch-b",
      messageIndex: 0,
      mode: "chat",
      createdAt: 99,
    });

    expect(next.conversationId).toBe("branch-b");
    expect(next.messages).toEqual([userMessage]);
    expect(next.forkedFrom).toEqual({
      conversationId: "conversation-a",
      title: "Inspect the workspace",
      messageIndex: 0,
      createdAt: 99,
      mode: "chat",
    });
  });

  it("owns the Run activity transition", () => {
    const running = conversationSessionReducer(session(), {
      type: "run-started",
      activity: "thinking",
    });
    const settled = conversationSessionReducer(running, { type: "run-settled" });

    expect(running.run).toEqual({ active: true, activity: "thinking" });
    expect(settled.run).toEqual({ active: false, activity: null });
  });
});

describe("applyConversationSessionTransition — transitions carry their persist", () => {
  function fakeStore() {
    const writes: Array<{ panelId: string; binding: PanelSession }> = [];
    return {
      writes,
      write: (panelId: string, binding: PanelSession) => writes.push({ panelId, binding }),
    };
  }

  it("persists the fresh identity in the same transition that adopts it", () => {
    const store = fakeStore();

    const next = applyConversationSessionTransition(
      session(),
      { type: "fresh-started", conversationId: "fresh-b" },
      "ai-main",
      store.write,
    );

    expect(next.conversationId).toBe("fresh-b");
    expect(store.writes).toEqual([
      {
        panelId: "ai-main",
        binding: { convoId: "fresh-b", provider: "ollama", workspaceRoot: "/workspace" },
      },
    ]);
  });

  it("persists a resume with the resumed Conversation's own Provider", () => {
    const store = fakeStore();
    const saved: Conversation = {
      id: "saved-run",
      title: "Saved",
      msgs: [userMessage],
      updatedAt: 42,
      provider: "openai",
      model: "gpt-5.4",
      cwd: "/workspace",
    };

    applyConversationSessionTransition(
      session(),
      { type: "resumed", conversation: saved },
      "ai-main",
      store.write,
    );

    expect(store.writes).toEqual([
      {
        panelId: "ai-main",
        binding: { convoId: "saved-run", provider: "openai", workspaceRoot: "/workspace" },
      },
    ]);
  });

  it("persists a branch under its new identity", () => {
    const store = fakeStore();

    applyConversationSessionTransition(
      session(),
      { type: "branched", conversationId: "branch-b", messageIndex: 0, mode: "chat", createdAt: 9 },
      "ai-main",
      store.write,
    );

    expect(store.writes.map((w) => w.binding.convoId)).toEqual(["branch-b"]);
  });

  it("re-asserts the binding when a Run starts, so a mid-run view switch reattaches", () => {
    const store = fakeStore();

    applyConversationSessionTransition(
      session(),
      { type: "run-started", activity: "thinking" },
      "ai-main",
      store.write,
    );

    expect(store.writes.map((w) => w.binding.convoId)).toEqual(["conversation-a"]);
  });

  it("does not write for message streaming, Run settle, or a model-only configure", () => {
    const store = fakeStore();
    const current = session();

    applyConversationSessionTransition(
      current,
      { type: "messages-replaced", messages: [userMessage] },
      "ai-main",
      store.write,
    );
    applyConversationSessionTransition(current, { type: "run-settled" }, "ai-main", store.write);
    applyConversationSessionTransition(
      current,
      { type: "configured", model: "qwen3.5" },
      "ai-main",
      store.write,
    );

    expect(store.writes).toEqual([]);
  });

  it("persists a Provider change under the same Conversation identity", () => {
    const store = fakeStore();

    applyConversationSessionTransition(
      session(),
      { type: "configured", provider: "openai", model: "gpt-5.4" },
      "ai-main",
      store.write,
    );

    expect(store.writes).toEqual([
      {
        panelId: "ai-main",
        binding: { convoId: "conversation-a", provider: "openai", workspaceRoot: "/workspace" },
      },
    ]);
  });

  it("skips the durable write for a panel without an identity, but still transitions", () => {
    const store = fakeStore();

    const next = applyConversationSessionTransition(
      session(),
      { type: "fresh-started", conversationId: "fresh-b" },
      undefined,
      store.write,
    );

    expect(next.conversationId).toBe("fresh-b");
    expect(store.writes).toEqual([]);
  });

  it("writes the real panel binding when no store is injected", () => {
    applyConversationSessionTransition(
      session(),
      { type: "fresh-started", conversationId: "fresh-durable" },
      "ai-main",
    );

    expect(JSON.parse(localStorage.getItem("klide.panelSession.ai-main") ?? "null")).toEqual({
      convoId: "fresh-durable",
      provider: "ollama",
      workspaceRoot: "/workspace",
    });
  });
});

describe("snapshotConversationSession", () => {
  it("keeps an unsent conversation discoverable without inventing a user message", () => {
    const empty = session({ messages: [] });
    expect(snapshotConversationSession(empty, 5)).toBeNull();
    const draft = snapshotConversationSession(empty, 5, "Finish this later")!;
    expect(draft.title).toBe("Finish this later");
    expect(draft.msgs).toEqual([]);
    expect(draft.id).toBe(empty.conversationId);
  });

  it("persists one coherent Conversation and removes a trailing empty assistant placeholder", () => {
    const snapshot = snapshotConversationSession(
      session({ messages: [userMessage, { role: "assistant", content: "" }] }),
      123,
    );

    expect(snapshot).toEqual({
      id: "conversation-a",
      title: "Inspect the workspace",
      msgs: [userMessage],
      updatedAt: 123,
      // `userMessage` carries no `ts` (it predates per-message timestamps), so
      // the snapshot falls back to the save time for the conversation's start.
      createdAt: 123,
      provider: "ollama",
      model: "qwen3",
      cwd: "/workspace",
      branch: "feature/a",
      worktree: "a",
      delegateSession: null,
      carriedHistory: null,
      forkedFrom: null,
    });
  });
});

describe("a thread records the Provider that produced it, not the picker", () => {
  it("keeps the first dispatched pair while each later message keeps its own stamp", () => {
    const started = conversationSessionReducer(
      session({ provider: "claude-code", model: "default" }),
      { type: "run-started", activity: "thinking", provider: "claude-code", model: "default" },
    );
    expect(started.originProvider).toBe("claude-code");

    // A second Run on another Provider continues the thread as a turn of
    // it; the thread is still the one that began on Claude Code.
    const switched = conversationSessionReducer(started, {
      type: "configured",
      provider: "openrouter",
      model: "deepseek/deepseek-v4",
    });
    const secondRun = conversationSessionReducer(switched, {
      type: "run-started",
      provider: "openrouter",
      model: "deepseek/deepseek-v4",
    });
    expect(secondRun.provider).toBe("openrouter");
    expect(secondRun.originProvider).toBe("claude-code");
    expect(secondRun.originModel).toBe("default");
  });

  it("reopens a mixed-provider thread with its first answer's pair, healing a record refiled by its latest", () => {
    const saved: Conversation = {
      id: "mixed", title: "Count", cwd: "/workspace", updatedAt: 100,
      provider: "opencode", model: "opencode-go/glm-5.3-flash",
      msgs: [userMessage,
        { role: "assistant", content: "error", provider: "openrouter", model: "opencode-go/glm-5.3" },
        { role: "assistant", content: "1\n2", provider: "opencode", model: "opencode-go/glm-5.3-flash" }],
    };
    localStorage.setItem("klide-conversations", JSON.stringify([saved]));
    localStorage.setItem("klide.panelSession.ai-main", JSON.stringify({ convoId: saved.id, provider: "openrouter", workspaceRoot: "/workspace" }));
    const restored = restoreConversationSession({ panelId: "ai-main", initialConversationId: saved.id, provider: "openrouter", model: "gpt-4o", workspaceRoot: "/workspace" });
    expect(restored.provider).toBe("openrouter");
    expect(restored.model).toBe("opencode-go/glm-5.3");
    expect(snapshotConversationSession(restored)?.provider).toBe("openrouter");
    expect(restored.messages).toEqual(saved.msgs);
  });

  it("persists the origin, so moving the picker cannot relabel history", () => {
    const ran = conversationSessionReducer(
      session({ provider: "claude-code", model: "default" }),
      { type: "run-started", provider: "claude-code", model: "default" },
    );
    const switched = conversationSessionReducer(ran, {
      type: "configured",
      provider: "openrouter",
      model: "deepseek/deepseek-v4",
    });
    const snapshot = snapshotConversationSession(switched, 100);
    expect(snapshot?.provider).toBe("claude-code");
    expect(snapshot?.model).toBe("default");
  });

  it("an Auto thread is filed under the pair the router picked, not under `auto`", () => {
    const dispatched = conversationSessionReducer(
      session({ provider: "auto", model: "auto" }),
      { type: "run-started", activity: "thinking", provider: "auto", model: "auto" },
    );
    expect(dispatched.originProvider).toBeUndefined();
    const routed = conversationSessionReducer(dispatched, {
      type: "origin-resolved",
      provider: "openrouter",
      model: "moonshotai/kimi-k2.7-code",
    });
    expect(snapshotConversationSession(routed, 100)?.provider).toBe("openrouter");
    expect(snapshotConversationSession(routed, 100)?.model).toBe("moonshotai/kimi-k2.7-code");
    // The next turn's `run_started` names the locked pair again; nothing moves.
    const again = conversationSessionReducer(
      conversationSessionReducer(routed, { type: "run-started", provider: "auto", model: "auto" }),
      { type: "origin-resolved", provider: "openrouter", model: "moonshotai/kimi-k2.7-code" },
    );
    expect(again.originProvider).toBe("openrouter");
  });

  it("a thread on OpenRouter's router is filed under the model that answered", () => {
    const routed = [
      { type: "run-started", provider: "auto", model: "auto" },
      { type: "origin-resolved", provider: "openrouter", model: "openrouter/auto" },
      { type: "origin-resolved", provider: "openrouter", model: "deepseek/deepseek-v4-flash" },
      // The next turn's run_started names the locked model; nothing moves.
      { type: "origin-resolved", provider: "openrouter", model: "deepseek/deepseek-v4-flash" },
    ].reduce(
      (s, a) => conversationSessionReducer(s, a as ConversationSessionAction),
      session({ provider: "auto", model: "auto" }),
    );
    expect(snapshotConversationSession(routed, 100)?.model).toBe("deepseek/deepseek-v4-flash");
  });

  it("a thread's origin is not moved by a later Run's resolved pair", () => {
    const ran = conversationSessionReducer(
      session({ provider: "claude-code", model: "default" }),
      { type: "run-started", provider: "claude-code", model: "default" },
    );
    const later = conversationSessionReducer(ran, { type: "origin-resolved", provider: "openrouter", model: "x" });
    expect(later.originProvider).toBe("claude-code");
  });

  it("a fresh identity is unstamped until its own Run", () => {
    const ran = conversationSessionReducer(session(), {
      type: "run-started",
      provider: "ollama",
      model: "qwen3",
    });
    const fresh = conversationSessionReducer(ran, {
      type: "fresh-started",
      conversationId: "conversation-b",
    });
    expect(fresh.originProvider).toBeUndefined();
    expect(
      conversationSessionReducer(fresh, {
        type: "run-started",
        provider: "openrouter",
        model: "deepseek/deepseek-v4",
      }).originProvider,
    ).toBe("openrouter");
  });

  it("keeps a mid-thread Provider switch as the dispatch target across a remount", () => {
    const stored: Conversation = {
      id: "delegate-thread",
      title: "Saved",
      msgs: [userMessage, { role: "assistant", content: "Working" }],
      updatedAt: 42,
      provider: "claude-code",
      model: "default",
      cwd: "/workspace",
    };
    localStorage.setItem("klide-conversations", JSON.stringify([stored]));
    const binding: PanelSession = {
      convoId: stored.id,
      workspaceRoot: "/workspace",
      provider: "openrouter",
    };
    localStorage.setItem("klide.panelSession.ai-main", JSON.stringify(binding));

    const restored = restoreConversationSession({
      panelId: "ai-main",
      provider: "ollama",
      model: "qwen3",
      workspaceRoot: "/workspace",
    });
    // Next turn goes where the panel was left…
    expect(restored.provider).toBe("openrouter");
    // …while the thread still says what produced its turns.
    expect(restored.originProvider).toBe("claude-code");
    expect(snapshotConversationSession(restored, 50)?.provider).toBe("claude-code");
  });
});

describe("delegateSession", () => {
  it("is carried in by a resume, kept in the snapshot, and dropped by a fresh start or a branch", () => {
    const resumed = conversationSessionReducer(session(), {
      type: "resumed",
      conversation: { id: "cli-thread", title: "t", msgs: [userMessage], updatedAt: 1, provider: "claude-code", delegateSession: "abc-123" },
    });
    expect(resumed.delegateSession).toBe("abc-123");
    expect(snapshotConversationSession(resumed, 5)?.delegateSession).toBe("abc-123");
    expect(conversationSessionReducer(resumed, { type: "fresh-started", conversationId: "n" }).delegateSession).toBeNull();
    expect(
      conversationSessionReducer(resumed, { type: "branched", conversationId: "b", messageIndex: 0, createdAt: 2, mode: "chat" }).delegateSession,
    ).toBeNull();
  });
});

describe("resumed onto another Provider", () => {
  it("never keeps the old Provider's model when the thread recorded none", () => {
    const fromDeepSeek = session({ provider: "openrouter", model: "deepseek/deepseek-v4.1-flash" });
    const carriedIn = conversationSessionReducer(fromDeepSeek, {
      type: "resumed",
      conversation: { id: "cli-thread", title: "t", msgs: [userMessage], updatedAt: 1, provider: "claude-code", model: null },
    });
    expect(carriedIn.provider).toBe("claude-code");
    expect(carriedIn.model).not.toBe("deepseek/deepseek-v4.1-flash");
    expect(carriedIn.model).toBe("default");
    // Same Provider, no recorded model: the panel's own still stands.
    const same = conversationSessionReducer(fromDeepSeek, {
      type: "resumed",
      conversation: { id: "t2", title: "t", msgs: [userMessage], updatedAt: 1, provider: "openrouter", model: null },
    });
    expect(same.model).toBe("deepseek/deepseek-v4.1-flash");
  });
});

describe("resumed with a foreign recorded model", () => {
  it("treats a CLI thread's other-Provider model as none", () => {
    const fromDeepSeek = session({ provider: "openrouter", model: "deepseek/deepseek-v4.1-flash" });
    const carriedIn = conversationSessionReducer(fromDeepSeek, {
      type: "resumed",
      conversation: { id: "cli-thread", title: "t", msgs: [userMessage], updatedAt: 1, provider: "claude-code", model: "deepseek/deepseek-v4.1-flash" },
    });
    expect(carriedIn.model).toBe("default");
  });
});


describe("side conversation persistence", () => {
  it("restores the read-only parent link from history and retains it through a follow-up", () => {
    const saved: Conversation = { id: "side", title: "Side question", msgs: [userMessage], updatedAt: 1,
      provider: "ollama", model: "local", cwd: "/workspace", sideQuestionOf: "parent" };
    localStorage.setItem("klide-conversations", JSON.stringify([saved]));
    const restored = restoreConversationSession({ initialConversationId: "side", provider: "ollama", model: "local", workspaceRoot: "/workspace" });
    expect(restored.sideQuestionOf).toBe("parent");
    const continued = conversationSessionReducer(restored, { type: "messages-replaced", messages: [...restored.messages, { role: "user", content: "another question" }] });
    expect(snapshotConversationSession(continued)?.sideQuestionOf).toBe("parent");
  });
});

describe("carried history awaiting its first turn", () => {
  it("survives save and restore before sending, then is consumed once", () => {
    const resumed = conversationSessionReducer(session(), {
      type: "resumed",
      conversation: { id: "cross-agent", title: "t", msgs: [userMessage], updatedAt: 1, provider: "opencode", carriedHistory: "Claude Code" },
    });
    const saved = snapshotConversationSession(resumed, 5)!;
    expect(saved.carriedHistory).toBe("Claude Code");
    localStorage.setItem("klide-conversations", JSON.stringify([saved]));
    const restored = restoreConversationSession({ initialConversationId: saved.id, provider: "opencode", model: "default", workspaceRoot: "/workspace" });
    expect(restored.carriedHistory).toBe("Claude Code");
    const sent = conversationSessionReducer(restored, { type: "turn-accepted", messageId: "first" });
    expect(snapshotConversationSession(sent, 6)?.carriedHistory).toBeNull();
    expect(conversationSessionReducer(restored, { type: "fresh-started", conversationId: "n" }).carriedHistory).toBeNull();
    expect(conversationSessionReducer(sent, { type: "resumed", conversation: { ...saved, id: "other", carriedHistory: null } }).carriedHistory).toBeNull();
  });
});

describe("what a person removed", () => {
  const user = (id: string, more: Partial<Extract<Msg, { role: "user" }>> = {}): Msg => ({ role: "user", content: `ask ${id}`, messageId: id, ...more });
  const reply = (id: string): Msg => ({ role: "assistant", content: `reply ${id}` });
  const thread = [user("a"), reply("a"), user("b"), reply("b"), user("c"), reply("c")];
  const remove = (from: ConversationSession, messageIndex: number, at = 50) =>
    conversationSessionReducer(from, { type: "rewound", messageIndex, at });

  it("waits for the next accepted turn, across a save and a restore", () => {
    const cut = remove(session({ messages: thread }), 2);
    expect(cut.messages).toEqual(thread.slice(0, 2));
    expect(cut.rewind).toEqual([{ messageId: "b", removedAt: 50 }, { messageId: "c", removedAt: 50 }]);
    // Harness turns replay from the Transcript: nothing to carry.
    expect(cut.carriedHistory).toBeNull();

    localStorage.setItem("klide-conversations", JSON.stringify([snapshotConversationSession(cut, 60)]));
    const restored = restoreConversationSession({ initialConversationId: cut.conversationId, provider: "ollama", model: "qwen3", workspaceRoot: "/workspace" });
    expect(restored.rewind).toEqual(cut.rewind);

    // Something else is removed while the turn that says so is starting.
    const again = remove(restored, 0, 70);
    const accepted = conversationSessionReducer(again, { type: "turn-accepted", messageId: "d", rewind: restored.rewind! });
    expect(accepted.rewind).toEqual([{ messageId: "a", removedAt: 70 }]);
    expect(conversationSessionReducer(accepted, { type: "turn-accepted", messageId: "e", rewind: accepted.rewind! }).rewind).toBeNull();
    expect(conversationSessionReducer(cut, { type: "fresh-started", conversationId: "n" }).rewind).toBeNull();
  });

  it("names a message saved without an id by its words and time, and skips one no Run took", () => {
    const messages: Msg[] = [{ role: "user", content: "old", ts: 7 }, reply("x"), user("lost", { unsent: true }), reply("y")];
    expect(remove(session({ messages }), 0).rewind).toEqual([{ text: "old", sentAt: 7, removedAt: 50 }]);
    const unsent = remove(session({ messages, delegateSession: "cli-1" }), 2);
    expect(unsent.rewind).toBeUndefined();
    expect(unsent.delegateSession).toBe("cli-1");
  });

  it("stops continuing a CLI's own session, and carries what that session held", () => {
    const cut = remove(session({ messages: thread, provider: "codex", originProvider: "claude-code", delegateSession: "cli-1" }), 4);
    expect(cut.delegateSession).toBeNull();
    expect(cut.carriedHistory).toBe("Claude Code");
  });

  it("carries imported history again once the message that took it is removed", () => {
    const imported = session({ messages: [user("a"), reply("a"), user("b"), reply("b"), user("c")], carriedHistory: "Codex" });
    const sent = conversationSessionReducer(imported, { type: "turn-accepted", messageId: "b" });
    expect(sent.carriedHistory).toBeNull();
    expect(snapshotConversationSession(sent)?.carriedBy).toEqual({ from: "Codex", messageId: "b" });
    expect(remove(sent, 4).carriedHistory).toBeNull();
    const cut = remove(sent, 2);
    expect(cut.carriedHistory).toBe("Codex");
    expect(cut.carriedBy).toBeNull();
  });

  it("leaves a Branch, which carries exactly the messages it kept", () => {
    const pending = remove(session({ messages: thread, originProvider: "claude-code" }), 4);
    const branch = conversationSessionReducer(pending, { type: "branched", conversationId: "n", messageIndex: 1, mode: "chat", createdAt: 1 });
    expect(branch.rewind).toBeNull();
    expect(branch.carriedHistory).toBe("Claude Code");
    const turn = withCarriedHistory(historyBefore([...branch.messages, user("next")], "ask next"), "ask next", branch.carriedHistory!);
    expect(turn.conversationHistory).toEqual({ source: "Claude Code", messages: [{ role: "user", text: "ask a" }, { role: "assistant", text: "reply a" }] });
    expect(turn.attachments[0].content).toContain("reply a");
    expect(turn.attachments[0].content).not.toContain("ask b");
    // A Kit conversation's branch is a new id too.
    expect(conversationSessionReducer(session(), { type: "branched", conversationId: "n", messageIndex: 0, mode: "chat", createdAt: 1 }).carriedHistory).toBe("Klide");
  });
});
