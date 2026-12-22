import { beforeEach, describe, expect, it } from "vitest";
import {
  addSelectionToChat, excerpt, selectedText, spendSelection, editorAttachments, editorPlace, leaveOutEditorContext, setEditorContext, takePinnedSelection, terminalReference, type EditorContext,
} from "./editorContext";

const open = (over: Partial<EditorContext> = {}): EditorContext => ({
  root: "/p", path: "src/a.ts", dirty: false, shared: true, selection: null,
  read: () => ({ text: "const a = 1;", errors: [{ line: 3, message: "Cannot find name 'b'." }] }),
  ...over,
});
const none = { staged: [], sent: [], canReadFiles: true };
const selection = { startLine: 2, endLine: 4, text: "let x = b;" };

describe("what a message carries from the editor", () => {
  beforeEach(() => setEditorContext(null));

  it("names the open file and its errors, without its text", () => {
    setEditorContext(open());
    const [note] = editorAttachments("/p", none);
    expect(note.path).toBe("src/a.ts");
    expect(note.content).toContain("line 3: Cannot find name 'b'.");
    expect(note.content).not.toContain("const a");
  });

  it("includes the text when the agent could not read it: unsaved edits, or no tools", () => {
    setEditorContext(open({ dirty: true }));
    expect(editorAttachments("/p", none)[0].content).toContain("const a = 1;");
    setEditorContext(open());
    expect(editorAttachments("/p", { ...none, canReadFiles: false })[0].content).toContain("const a = 1;");
  });

  it("carries the selected lines, each time", () => {
    setEditorContext(open({ selection }));
    const [first] = editorAttachments("/p", none);
    expect(first.path).toBe("src/a.ts:2-4");
    expect(first.content).toContain("let x = b;");
    expect(editorAttachments("/p", { ...none, sent: [first] })).toHaveLength(1);
  });

  it("does not repeat the same file note, nor a staged selection", () => {
    setEditorContext(open());
    const sent = editorAttachments("/p", none);
    expect(editorAttachments("/p", { ...none, sent })).toEqual([]);
    setEditorContext(open({ selection }));
    const staged = editorAttachments("/p", none);
    setEditorContext(open());
    expect(editorAttachments("/p", { ...none, sent: [...sent, ...staged] })).toEqual([]);
    setEditorContext(open({ selection }));
    expect(editorAttachments("/p", { ...none, staged })).toEqual([]);
  });

  it("stays out of another project's chat, and out when left out", () => {
    setEditorContext(open());
    expect(editorAttachments("/other", none)).toEqual([]);
    leaveOutEditorContext();
    expect(editorAttachments("/p", none)).toEqual([]);
    setEditorContext(open({ selection }));
    expect(editorAttachments("/p", none)).toHaveLength(1);
  });

  it("never sends a secret file's text by itself, only on ⌘L", () => {
    setEditorContext(open({ path: ".env.local", dirty: true }));
    expect(editorAttachments("/p", none)[0].content).not.toContain("const a");
    setEditorContext(open({ path: ".env.local", selection }));
    expect(editorAttachments("/p", none)[0].content).not.toContain("let x");
    addSelectionToChat();
    expect(takePinnedSelection("/other")).toBeNull();
    expect(takePinnedSelection("/p")?.attachment?.content).toContain("let x");
    expect(takePinnedSelection("/p")).toBeNull();
  });

  it.each([".envrc", "certs/apple.p8", "gcp/service-account-prod.json", "config/secrets.yml"])("holds back the text of %s", (path) => {
    setEditorContext(open({ path, dirty: true }));
    expect(editorAttachments("/p", none)[0].content).not.toContain("const a");
  });

  it("sends only what ⌘L adds when sharing is off", () => {
    setEditorContext(open({ shared: false, selection }));
    expect(editorAttachments("/p", none)).toEqual([]);
    addSelectionToChat();
    expect(takePinnedSelection("/p")?.attachment?.path).toBe("src/a.ts:2-4");
  });

  it("types a reference into a CLI's prompt", () => {
    expect(terminalReference("src/a.ts:2-4", "claude-code")).toBe("@src/a.ts#L2-4 ");
    expect(terminalReference("src/a.ts:7", "claude-code")).toBe("@src/a.ts#L7 ");
    expect(terminalReference("src/a.ts:2-4", "codex")).toBe("src/a.ts:2-4 ");
  });

  it("sends a selection once: the same lines count again when selected again", () => {
    setEditorContext(open({ selection }));
    spendSelection();
    expect(editorAttachments("/p", none)[0].path).toBe("src/a.ts");
    setEditorContext(open({ selection, dirty: true }));
    expect(editorAttachments("/p", none)[0].path).toBe("src/a.ts");
    setEditorContext(open());
    setEditorContext(open({ selection }));
    expect(editorAttachments("/p", none)[0].path).toBe("src/a.ts:2-4");
  });

  it("gives the selected text back for its card", () => {
    setEditorContext(open({ selection: { ...selection, text: "    if (a) {\n\n      b();\n    }\n  }" } }));
    const [a] = editorAttachments("/p", none);
    expect(a.content).toContain("line 3:");
    expect(excerpt(selectedText(a))).toBe("if (a) {\n  b();\n}");
    expect(selectedText({ ...a, content: "" })).toBe("");
  });

  it("reads a place back", () => {
    expect(editorPlace("src/a.ts:2-4")).toEqual({ path: "src/a.ts", startLine: 2, endLine: 4 });
    expect(editorPlace("src/a.ts:7")).toEqual({ path: "src/a.ts", startLine: 7, endLine: 7 });
    expect(editorPlace("src/a.ts")).toEqual({ path: "src/a.ts" });
  });
});
