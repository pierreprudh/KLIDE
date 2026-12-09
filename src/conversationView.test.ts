// The one conversation view: one fallback title, one status precedence.

import { describe, expect, it } from "vitest";

import { deriveTitle, UNTITLED_CONVERSATION } from "./components/ai/storedConversations";
import {
  conversationStatus,
  conversationStatusWord,
  conversationTitle,
  type ConversationStatus,
} from "./conversationView";

describe("conversation status precedence", () => {
  const cases: [string, Parameters<typeof conversationStatus>[0], ConversationStatus][] = [
    ["nothing going on", { needsYou: false, running: false, liveWorker: false, finishedUnseen: false }, "idle"],
    ["finished while away", { needsYou: false, running: false, liveWorker: false, finishedUnseen: true }, "finished-unseen"],
    ["its own run", { needsYou: false, running: true, liveWorker: false, finishedUnseen: false }, "running"],
    ["only a live background worker", { needsYou: false, running: false, liveWorker: true, finishedUnseen: false }, "running"],
    ["running outranks finished unseen", { needsYou: false, running: true, liveWorker: false, finishedUnseen: true }, "running"],
    ["a worker outranks finished unseen", { needsYou: false, running: false, liveWorker: true, finishedUnseen: true }, "running"],
    ["needs you outranks running", { needsYou: true, running: true, liveWorker: true, finishedUnseen: false }, "needs-you"],
    ["needs you outranks everything", { needsYou: true, running: true, liveWorker: true, finishedUnseen: true }, "needs-you"],
    ["needs you alone", { needsYou: true, running: false, liveWorker: false, finishedUnseen: false }, "needs-you"],
  ];
  it.each(cases)("%s", (_name, facts, expected) => {
    expect(conversationStatus(facts)).toBe(expected);
  });

  it("says each status in one word, and idle in none", () => {
    expect(conversationStatusWord("needs-you")).toBe("needs you");
    expect(conversationStatusWord("running")).toBe("running");
    expect(conversationStatusWord("finished-unseen")).toBe("finished");
    expect(conversationStatusWord("idle")).toBeNull();
  });
});

describe("conversation title", () => {
  it("keeps a stored title", () => {
    expect(conversationTitle({ title: "Fix the rail" })).toBe("Fix the rail");
  });

  it("falls back to the one rule for an empty, blank or missing title", () => {
    expect(conversationTitle({ title: "" })).toBe(UNTITLED_CONVERSATION);
    expect(conversationTitle({ title: "   " })).toBe(UNTITLED_CONVERSATION);
    expect(conversationTitle(null)).toBe(UNTITLED_CONVERSATION);
  });

  it("is the same fallback deriveTitle gives a conversation with no user message", () => {
    expect(UNTITLED_CONVERSATION).toBe("Untitled chat");
    expect(deriveTitle([])).toBe(conversationTitle({ title: "" }));
  });
});
