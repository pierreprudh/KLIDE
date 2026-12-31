import { describe, expect, it } from "vitest";
import { createFold, foldedToMsgs } from "./foldEvents";
import { completionDocuments, hasCompletionReview, latestReviewCompletion, netFileChanges } from "./completion";
import type { AgentEvent, AgentMode } from "./types";
import { createTurnDriver } from "../components/ai/turnDriver";
import type { Msg } from "../components/ai/types";

const start = (mode: AgentMode = "goal"): AgentEvent => ({ type: "run_started", runId: "r", cwd: "/workspace", mode, provider: "ollama", model: "local", ts: 1 });
const answer: AgentEvent = { type: "assistant_message", runId: "r", messageId: "a", content: [{ type: "text", text: "Updated the settings form." }], ts: 4 };
const done: AgentEvent = { type: "run_result", runId: "r", result: { status: "done" }, ts: 5 };
const changed: AgentEvent = { type: "file_changed", runId: "r", path: "src/settings.tsx", oldHash: "a", newHash: "b", ts: 2 };
const produced = (path: string, bytes: number, created: boolean): AgentEvent => ({ type: "artifact_produced", runId: "r", path, bytes, created, ts: 3 });
const command: AgentEvent = { type: "tool_call_started", runId: "r", toolCallId: "c", capability: "run_command", name: "project_check", input: { command: "npm test" }, summary: "Run tests", ts: 2 };
const result: AgentEvent = { type: "tool_call_finished", runId: "r", toolCallId: "c", result: { ok: false, content: "One test failed" }, ts: 3 };

function cards(messages: Msg[]) {
  return messages.flatMap((message) => message.role === "system" && message.completion ? [message.completion] : []);
}

describe("which changed files the operator already reviewed", () => {
  const proposed = (id: string, path: string): AgentEvent => ({ type: "diff_proposed", runId: "r", proposal: { id, runId: "r", toolCallId: id, path, oldContent: "a", newContent: "b", oldHash: "a", newHash: "b", unifiedDiff: "", isCreate: false }, ts: 2 });
  const applied = (id: string, via?: "auto"): AgentEvent => ({ type: "diff_resolved", runId: "r", proposalId: id, decision: via ? { behavior: "apply", via } : { behavior: "apply" }, ts: 2 });
  const file = (path: string): AgentEvent => ({ ...changed, path });
  const run = (events: AgentEvent[]) => {
    const fold = createFold();
    [start(), ...events, answer, done].forEach((event) => fold.apply(event));
    return cards(foldedToMsgs(fold.rows()))[0];
  };

  it("counts a file as reviewed only when a person approved its edit", () => {
    const card = run([proposed("p1", "a.ts"), applied("p1"), file("a.ts"), proposed("p2", "b.ts"), applied("p2", "auto"), file("b.ts")]);
    expect(card.files).toEqual(["a.ts", "b.ts"]);
    expect(card.reviewed).toEqual(["a.ts"]);
  });

  it("drops a reviewed file once a later edit to it was applied by policy", () => {
    const card = run([proposed("p1", "a.ts"), applied("p1"), file("a.ts"), proposed("p2", "a.ts"), applied("p2", "auto"), file("a.ts")]);
    expect(card.reviewed).toBeUndefined();
  });

  it("an accepted edit that did not land changes nothing about the file", () => {
    const missed = (id: string, via?: "auto"): AgentEvent => ({ type: "diff_resolved", runId: "r", proposalId: id, decision: { behavior: "apply", via, notApplied: "it changed on disk" }, ts: 2 });
    // Alone, no file was edited.
    expect(run([proposed("p1", "a.ts"), missed("p1")]).files).toEqual([]);
    // A person's approval that did not land does not vouch for another change.
    expect(run([proposed("p1", "a.ts"), missed("p1"), file("a.ts")]).reviewed).toBeUndefined();
    // One applied by policy that did not land leaves the reviewed edit reviewed.
    expect(run([proposed("p1", "a.ts"), applied("p1"), file("a.ts"), proposed("p2", "a.ts"), missed("p2", "auto")]).reviewed).toEqual(["a.ts"]);
  });

  it("treats an older transcript's apply (no via) as reviewed", () => {
    expect(run([proposed("p1", "a.ts"), applied("p1"), file("a.ts")]).reviewed).toEqual(["a.ts"]);
  });
});

describe("completed run evidence", () => {
  it("surfaces a spreadsheet written by an edit tool as a document without losing change evidence", () => {
    const fold = createFold();
    [start(), { ...changed, path: "budget.sheet.json" }, answer, done].forEach(event => fold.apply(event));
    const [card] = cards(foldedToMsgs(fold.rows()));
    expect(card.files).toEqual(["budget.sheet.json"]);
    expect(completionDocuments(card).map(document => document.path)).toEqual(["budget.sheet.json"]);
  });
  it.each(["budget.xlsx", "report.docx", "deck.pptx", "report.pdf"])("puts a modified %s back in Documents", (path) => {
    const fold = createFold();
    [start(), {...changed, path}, answer, done].forEach(event => fold.apply(event));
    const [card] = cards(foldedToMsgs(fold.rows()));
    expect(completionDocuments(card).map(document => document.path)).toEqual([path]);
  });
  it("shows an existing file recovered from a legacy run without claiming a file edit", () => {
    const completion = {runId: "legacy", completedAt: 1, outcome: "Saved", files: [], commands: [], warnings: [], references: [{path: "/Users/test/Documents/budget.xlsx", bytes: 5926}]};
    expect(hasCompletionReview(completion)).toBe(true);
    expect(completionDocuments(completion)).toEqual([{path: "/Users/test/Documents/budget.xlsx", bytes: 5926, created: false}]);
    expect(completion.files).toEqual([]);
  });
  it("only appears after a clean terminal event, deduplicates files and preserves failures", () => {
    const fold = createFold();
    [start(), changed, changed, command, result, answer].forEach((event) => fold.apply(event));
    expect(cards(foldedToMsgs(fold.rows()))).toEqual([]);
    fold.apply(done);
    fold.apply(done);
    expect(cards(foldedToMsgs(fold.rows()))).toEqual([{
      runId: "r", completedAt: 5, outcome: "Updated the settings form.", files: ["src/settings.tsx"],
      commands: [{ id: "c", label: "npm test", status: "failed", output: "One test failed" }], warnings: [],
      artifacts: [],
    }]);
  });

  it("does not label read tools as checks or an unfinished command as passed", () => {
    const fold = createFold();
    [start(), { ...command, toolCallId: "read", capability: "read_workspace", name: "read_file" } as AgentEvent,
      command, answer, done].forEach((event) => fold.apply(event));
    expect(cards(foldedToMsgs(fold.rows()))[0].commands).toEqual([{ id: "c", label: "npm test", status: "unknown" }]);
  });

  it.each(["chat", "plan"] as const)("does not add coding completion cards to %s", (mode) => {
    const fold = createFold();
    [start(mode), answer, done].forEach((event) => fold.apply(event));
    expect(cards(foldedToMsgs(fold.rows()))).toEqual([]);
  });

  it.each(["cancelled", "max_turns"] as const)("does not claim completion for %s", (status) => {
    const fold = createFold();
    [start(), answer, { ...done, result: { status } } as AgentEvent].forEach((event) => fold.apply(event));
    expect(cards(foldedToMsgs(fold.rows()))).toEqual([]);
  });

  it.each(["cancelled", "max_turns"] as const)("hands over the files %s left behind, marked partial", (status) => {
    const fold = createFold();
    [start(), changed, answer, { ...done, result: { status } } as AgentEvent].forEach((event) => fold.apply(event));
    const [card] = cards(foldedToMsgs(fold.rows()));
    expect(card.stopped).toBe(true);
    expect(card.files).toEqual(["src/settings.tsx"]);
    expect(card.warnings[0]).toContain("stopped before finishing");
  });

  it("keeps each attempt's evidence separate when the conversation continues", () => {
    const fold = createFold();
    [start(), changed, command, result, answer, done, start(), answer, done].forEach((event) => fold.apply(event));
    const completed = cards(foldedToMsgs(fold.rows()));
    expect(completed).toHaveLength(2);
    expect(completed[0].files).toHaveLength(1);
    expect(completed[1].files).toEqual([]);
    expect(completed[1].commands).toEqual([]);
  });

  const failed: AgentEvent = { type: "run_error", runId: "r", error: { code: "provider_unavailable", message: "Disconnected", retryable: true }, ts: 5 };

  it("does not add a completion card for a terminal error that changed nothing", () => {
    const fold = createFold();
    [start(), answer, failed].forEach((event) => fold.apply(event));
    expect(cards(foldedToMsgs(fold.rows()))).toEqual([]);
  });

  it("opens the work a failed run had already applied", () => {
    // The API-key regression: a run wrote two files, then died on a key it
    // could no longer resolve. The edits were on disk with no way to review
    // them as a set.
    const fold = createFold();
    [start(), changed, command, result, answer, failed].forEach((event) => fold.apply(event));
    expect(cards(foldedToMsgs(fold.rows()))).toEqual([{
      runId: "r", completedAt: 5, outcome: "Disconnected", files: ["src/settings.tsx"],
      commands: [{ id: "c", label: "npm test", status: "failed", output: "One test failed" }],
      warnings: ["The run stopped before finishing — this work is partial."], stopped: true, artifacts: [],
    }]);
  });

  it("does not add a second card when the run already reported a result", () => {
    const fold = createFold();
    [start(), changed, answer, done, failed].forEach((event) => fold.apply(event));
    expect(cards(foldedToMsgs(fold.rows()))).toHaveLength(1);
  });

  it("carries what a command left behind, apart from the edits it reviewed", () => {
    // A deck a script wrote has no diff and no checkpoint: it can be opened,
    // never reverted, so it must not arrive as a change.
    const fold = createFold();
    [start(), changed, produced("decks/Q3.pptx", 40_960, true), answer, done].forEach((event) => fold.apply(event));
    const [card] = cards(foldedToMsgs(fold.rows()));
    expect(card.files).toEqual(["src/settings.tsx"]);
    expect(card.artifacts).toEqual([{ path: "decks/Q3.pptx", bytes: 40_960, created: true }]);
  });

  it("keeps a reviewed edit in Changes even when a command touched it after", () => {
    const fold = createFold();
    [start(), changed, produced("src/settings.tsx", 120, false), answer, done].forEach((event) => fold.apply(event));
    const [card] = cards(foldedToMsgs(fold.rows()));
    expect(card.files).toEqual(["src/settings.tsx"]);
    expect(card.artifacts).toEqual([]);
  });

  it("takes the last size but remembers the run made the file", () => {
    const fold = createFold();
    [start(), produced("out.pdf", 10, true), produced("out.pdf", 2_048, false), answer, done]
      .forEach((event) => fold.apply(event));
    expect(cards(foldedToMsgs(fold.rows()))[0].artifacts)
      .toEqual([{ path: "out.pdf", bytes: 2_048, created: true }]);
  });

  it("earns a card for a run whose only evidence is the document it produced", () => {
    // Nothing was edited and the command passed, so without the artifact this
    // run would report itself as a routine reply.
    const fold = createFold();
    [start(), command, { ...result, result: { ok: true, content: "built" } } as AgentEvent,
      produced("decks/Q3.pptx", 40_960, true), answer, done].forEach((event) => fold.apply(event));
    const [card] = cards(foldedToMsgs(fold.rows()));
    expect(hasCompletionReview(card)).toBe(true);
  });

  it("does not carry one attempt's documents into the next", () => {
    const fold = createFold();
    [start(), produced("decks/Q3.pptx", 40_960, true), answer, done, start(), answer, done]
      .forEach((event) => fold.apply(event));
    const completed = cards(foldedToMsgs(fold.rows()));
    expect(completed[0].artifacts).toHaveLength(1);
    expect(completed[1].artifacts).toEqual([]);
  });

  it("renders the same evidence live and on replay, retaining queued messages", () => {
    const queued: Msg = { role: "user", content: "Next task", queueState: "queued" };
    let messages: Msg[] = [{ role: "assistant", content: "" }, queued];
    const driver = createTurnDriver({ assistantIndex: 0, delegate: {}, pricing: null, read: () => messages, commit: (next) => { messages = next; } });
    const fold = createFold();
    // Every evidence event has to reach the fold through the driver as well:
    // one missing from its switch lands on disk, replays after a reload, and
    // is invisible while the run is happening — which is when it matters.
    for (const event of [start(), changed, produced("decks/Q3.pptx", 40_960, true), command, result, answer, done]) {
      const handled = driver.handleEvent(event);
      if (event.type === "run_result" || event.type === "file_changed" || event.type === "artifact_produced") {
        expect(handled).toBe(false);
      }
      fold.apply(event);
    }
    driver.finish();
    expect(cards(messages)).toEqual(cards(foldedToMsgs(fold.rows())));
    expect(messages[messages.length - 1]).toBe(queued);
  });
});


it("keeps recovered previews through transcript replay without leaking into another conversation", () => {
  const fold = createFold();
  [start(), command, {...result, result: {ok: true, content: "built"}} as AgentEvent, answer, done]
    .forEach(event => fold.apply(event));
  const original = foldedToMsgs(fold.rows());
  const completion = cards(original)[0];
  const recovered = {runId: completion.runId, references: [{path: "/Users/test/Documents/budget.xlsx", bytes: 6025}]};
  expect(latestReviewCompletion(original, null)).toBeUndefined();
  expect(completionDocuments(latestReviewCompletion(original, recovered)!)).toHaveLength(1);
  const replay = foldedToMsgs(fold.rows());
  expect(completionDocuments(latestReviewCompletion(replay, recovered)!)[0].path).toBe(recovered.references[0].path);
  expect(cards(replay)[0].references).toBeUndefined();
  expect(latestReviewCompletion(replay, {...recovered, runId: "another-conversation"})).toBeUndefined();
});

it("shows verified documents for legacy conversations without completion rows", () => {
  const recovered = {runId: "legacy", references: [{path: "/Users/test/Documents/budget.xlsx", bytes: 6025}]};
  const messages = [{role: "assistant", content: "Saved the workbook."}];
  expect(completionDocuments(latestReviewCompletion(messages, recovered, "legacy")!)).toHaveLength(1);
  expect(latestReviewCompletion(messages, recovered, "other")).toBeUndefined();
});

describe("netFileChanges", () => {
  it("folds a file's writes into its first before and last after", () => {
    const changes = netFileChanges([
      { path: "a.ts", oldContent: "two", newContent: "three", isCreate: false, ts: 2 },
      { path: "a.ts", oldContent: "one", newContent: "two", isCreate: false, ts: 1 },
      { path: "b.ts", oldContent: "", newContent: "new", isCreate: true, ts: 3 },
    ]);
    expect(changes.get("a.ts")).toEqual({ path: "a.ts", before: "one", after: "three", created: false });
    expect(changes.get("b.ts")).toMatchObject({ before: "", after: "new", created: true });
  });
});

it("retains the last authenticated preview comparison per attempt on replay", () => {
  const fold = createFold();
  const check: AgentEvent = { ...command, name: "preview_inspect", capability: "inspect_preview", input: {verification:"compare"} };
  const comparison = { status:"review", path:"/", width:390, height:844, attempt:1, issues:["Clipping"], changes:[], resolved:[] };
  const receipt: AgentEvent = { ...result, result:{ok:true,content:"",metadata:{previewComparison: comparison}} };
  for (const event of [start(),check,receipt,changed,done,start(),receipt,done]) fold.apply(event);
  const [one,two] = cards(foldedToMsgs(fold.rows()));
  expect(one.preview).toEqual(comparison);
  expect(one.warnings.join(" ")).toContain("Files changed after the last comparison");
  expect(two.preview).toBeUndefined();
});
