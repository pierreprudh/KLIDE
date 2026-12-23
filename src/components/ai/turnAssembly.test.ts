import { describe, expect, it, vi } from "vitest";
import { admitMessage, assembleTurn, readSource, type LiveComposer, type TurnRuntime, type TurnSource } from "./turnAssembly";
import type { Msg } from "./types";

const live: LiveComposer = {
  draft: "half a thought",
  attachments: [{ path: "staged.txt", content: "staged" }],
  nextMode: "plan",
  output: null,
  loneSkillLede: false,
};
const userMsg = (extra: Partial<Msg & { role: "user" }> = {}): Msg & { role: "user" } => ({ role: "user", content: "look at this", ...extra });

const runtime = (extra: Partial<TurnRuntime> = {}): TurnRuntime => ({
  clientId: "t1", isSideQuestion: false, pickedMode: "goal", provider: "anthropic", model: "m",
  modelSupportsTools: true, modelSupportsReflection: true, reflectionLevel: "high", delegatesWork: false,
  mentionedFiles: async (text) => (text.includes("@a.ts") ? [{ path: "a.ts", content: "fresh" }] : []),
  editorFiles: () => [{ path: "open.ts", content: "editor" }],
  projectContext: () => undefined,
  ...extra,
});

async function assemble(source: TurnSource, over: Partial<TurnRuntime> = {}) {
  const message = readSource(source, live, []);
  const admission = admitMessage(message, { isSideQuestion: false, busy: false, missingModel: false, textOnly: false });
  if (admission.kind !== "turn") throw new Error(admission.kind);
  return { message, ...(await assembleTurn(message, admission, runtime(over))) };
}
const paths = (turn: { attachments: { path: string }[] }) => turn.attachments.map((a) => a.path);

describe("what an origin takes", () => {
  it("the composer sends its draft, files, pinned mode and the editor's context", async () => {
    const { turn, message, tookEditor } = await assemble({ origin: "composer" });
    expect(turn).toMatchObject({ text: "half a thought", mode: "plan" });
    expect(paths(turn)).toEqual(["staged.txt", "open.ts"]);
    expect(message.takes).toEqual({ draft: true, staged: true, editor: true });
    expect(tookEditor).toBe(true);
  });

  it.each<TurnSource>([
    { origin: "resend", text: "again", message: userMsg() },
    { origin: "card", text: "/config theme=dark" },
    { origin: "follow-up", text: "and then?" },
    { origin: "first-message", text: "hello", attachments: [] },
  ])("$origin leaves the draft, staged files and pinned mode alone", async (source) => {
    const { turn, message } = await assemble(source);
    expect(message.takes).toMatchObject({ draft: false, staged: false });
    expect(turn.mode).toBe("goal");
    expect(paths(turn)).not.toContain("staged.txt");
  });

  it("a command takes the draft it was typed in, but not the files beside it", async () => {
    const { turn, message } = await assemble({ origin: "command", text: "Interview me", mode: "plan" });
    expect(message.takes).toEqual({ draft: true, staged: false, editor: false });
    expect(turn).toMatchObject({ mode: "plan", pinnedMode: "plan", attachments: [] });
  });

  it("reads the editor only for origins that take it, never for a CLI's own command", async () => {
    const editorFiles = vi.fn(() => []);
    await assemble({ origin: "resend", text: "again", message: userMsg() }, { editorFiles });
    await assemble({ origin: "follow-up", text: "/compact" }, { editorFiles, delegatesWork: true });
    expect(editorFiles).not.toHaveBeenCalled();
  });
});

describe("a message sent again", () => {
  it("keeps the subagent and mode it was sent with", async () => {
    const first = await assemble({ origin: "follow-up", text: "@reviewer check the diff" });
    expect(first.turn).toMatchObject({ text: "check the diff", subagent: "reviewer" });
    const message = userMsg({ content: first.turn.text, subagent: first.turn.subagent });
    const again = await assemble({ origin: "resend", text: message.content, message });
    expect(again.turn).toMatchObject({ text: "check the diff", subagent: "reviewer", mode: first.turn.mode });

    const interview = await assemble({ origin: "resend", text: "x", message: userMsg({ pinnedMode: "plan" }) });
    expect(interview.turn).toMatchObject({ mode: "plan", pinnedMode: "plan" });
  });

  it("an edit that names another subagent goes to that one", async () => {
    const { turn } = await assemble({ origin: "resend", text: "@tester run them", message: userMsg({ subagent: "reviewer" }) });
    expect(turn).toMatchObject({ text: "run them", subagent: "tester" });
  });

  it("carries its own files, reads named ones afresh, and says which are gone", async () => {
    const message = userMsg({
      content: "compare @a.ts",
      attachments: [
        { path: "a.ts", content: "old" },
        { path: "notes.md", content: "notes" },
        { path: "photo.png", content: "", mime: "image/png" },
        { path: "Parent conversation snapshot", content: "old view" },
      ],
    });
    const same = await assemble({ origin: "resend", text: message.content, message });
    expect(same.turn.attachments).toEqual([{ path: "notes.md", content: "notes" }, { path: "a.ts", content: "fresh" }]);
    expect(same.message.missingFiles).toEqual(["photo.png"]);
    const edited = await assemble({ origin: "resend", text: "just the notes", message });
    expect(paths(edited.turn)).toEqual(["notes.md"]);
  });

  it("sends a file once when an edit names one it already carried", async () => {
    const message = userMsg({ attachments: [{ path: "a.ts", content: "old" }] });
    const read = await assemble({ origin: "resend", text: "check @a.ts", message });
    expect(read.turn.attachments).toEqual([{ path: "a.ts", content: "fresh" }]);
    const unreadable = await assemble({ origin: "resend", text: "check @a.ts", message }, { mentionedFiles: async () => [] });
    expect(unreadable.turn.attachments).toEqual([{ path: "a.ts", content: "old" }]);
  });
});

describe("subagents named inside a message", () => {
  it("run beside the answer, except in a side question or a subagent's own turn", async () => {
    const text = "Fix it, then @tester run the tests";
    expect((await assemble({ origin: "follow-up", text })).background.map((c) => c.subagent.id)).toEqual(["tester"]);
    expect((await assemble({ origin: "follow-up", text }, { isSideQuestion: true })).background).toEqual([]);
    expect((await assemble({ origin: "follow-up", text: `@reviewer ${text}` })).background).toEqual([]);
  });
});
