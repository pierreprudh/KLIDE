import { describe, expect, it } from "vitest";
import {
  admitDraft,
  builtinSlashCommands,
  composeSlashMenu,
  modePeekText,
  turnModeFor,
  workModeFor,
  type ComposerActions,
  type ComposerCapabilities,
} from "./composerCommands";
import type { Skill } from "../../skills";

const noop = () => {};
const allActions: ComposerActions = {
  btw: noop, plan: noop, work: noop, goal: noop, mission: noop, mode: noop,
  autoMode: noop, reviewMode: noop, start: noop, explain: noop, init: noop, interview: noop,
  design: noop, clear: noop, compact: noop, handoff: noop,
};
const { design: _d, clear: _c, compact: _k, handoff: _h, ...startStageActions } = allActions;

const caps = (over: Partial<ComposerCapabilities> = {}): ComposerCapabilities => ({
  isSideQuestion: false, hasConversation: true, delegatesWork: false, uiConversation: false, ...over,
});
const names = (c: ComposerCapabilities, a: ComposerActions = allActions) => builtinSlashCommands(c, a).map((x) => x.name);

describe("builtinSlashCommands", () => {
  it("AI panel on a native provider offers the full vocabulary", () => {
    expect(names(caps())).toEqual([
      "btw", "plan", "work", "goal", "mission", "mode", "auto-mode", "review-mode",
      "clear", "compact", "handoff", "start", "explain", "init", "interview",
    ]);
  });

  it("a UI conversation adds /design after /goal", () => {
    expect(names(caps({ uiConversation: true })).slice(0, 5)).toEqual(["btw", "plan", "work", "goal", "design"]);
  });

  it("a delegate provider hides Klide's edit-policy commands", () => {
    const list = names(caps({ delegatesWork: true }));
    expect(list).not.toContain("auto-mode");
    expect(list).not.toContain("review-mode");
    expect(list).toContain("mode");
  });

  it("a side question has no /btw", () => {
    expect(names(caps({ isSideQuestion: true }))).not.toContain("btw");
  });

  it("Focus start stage: no conversation commands, even when given", () => {
    const list = names(caps({ hasConversation: false, uiConversation: true }));
    expect(list).toEqual([
      "btw", "plan", "work", "goal", "mission", "mode", "auto-mode", "review-mode",
      "start", "explain", "init", "interview",
    ]);
  });

  it("Focus start stage on a delegate matches the panel minus conversation commands", () => {
    const focus = names(caps({ hasConversation: false, delegatesWork: true }), startStageActions);
    const panel = names(caps({ delegatesWork: true }));
    expect(focus).toEqual(panel.filter((n) => !["clear", "compact", "handoff"].includes(n)));
    expect(focus).not.toContain("auto-mode");
  });

  it("a conversation command with no action is skipped", () => {
    expect(names(caps(), startStageActions)).not.toContain("clear");
  });

  it("runs the injected action", () => {
    let ran = "";
    const cmds = builtinSlashCommands(caps(), { ...allActions, plan: () => { ran = "plan"; } });
    void cmds.find((c) => c.name === "plan")!.run();
    expect(ran).toBe("plan");
  });
});

describe("composeSlashMenu", () => {
  const skill = { name: "Visualise", description: "Draw it", enabled: true } as Skill;
  const builtins = builtinSlashCommands(caps(), allActions);

  it("is empty when the menu is shut", () => {
    expect(composeSlashMenu({ slash: null, builtins, skills: [skill], insert: noop })).toEqual([]);
  });

  it("head of the draft: built-ins, skills and CLI commands, filtered", () => {
    const rows = composeSlashMenu({
      slash: { query: "", start: 0, head: true }, builtins, skills: [skill], insert: noop,
      withCli: (cmds) => [...cmds, { name: "cli-only", desc: "", run: noop }],
    }).map((c) => c.name);
    expect(rows).toContain("plan");
    expect(rows).toContain("visualise");
    expect(rows).toContain("cli-only");
  });

  it("mid-sentence: skills only", () => {
    const rows = composeSlashMenu({ slash: { query: "", start: 5, head: false }, builtins, skills: [skill], insert: noop })
      .map((c) => c.name);
    expect(rows).toEqual(["visualise"]);
  });

  it("filters by the typed word", () => {
    const rows = composeSlashMenu({ slash: { query: "re", start: 0, head: true }, builtins, skills: [], insert: noop })
      .map((c) => c.name);
    expect(rows).toEqual(["review-mode"]);
  });
});

describe("modePeekText", () => {
  const base = { requireDiffReview: true, autoApproveCommands: false, nativePermission: undefined, liveTerminal: false };

  it("a native provider reports the rung", () => {
    expect(modePeekText({ ...base, provider: "anthropic", providerLabel: "Anthropic", effectiveMode: "plan" })).toBe("plan mode · read-only");
  });

  it("a delegate reports its native permission, not the rung", () => {
    const text = modePeekText({ ...base, provider: "claude-code", providerLabel: "Claude Code", effectiveMode: "plan" });
    expect(text.startsWith("Claude Code permissions: Default")).toBe(true);
  });

  it("a delegate in its live terminal defers to the terminal", () => {
    expect(modePeekText({ ...base, liveTerminal: true, provider: "codex", providerLabel: "Codex", effectiveMode: "goal" }))
      .toBe("Codex uses its native terminal permission controls.");
  });
});

describe("admitDraft", () => {
  const base = {
    draft: "", text: "", attachments: 0, loneSkillLede: false, isSideQuestion: false,
    busy: false, missingModel: false, textOnly: false,
  };
  const row = (over: Partial<typeof base>) => {
    const input = { ...base, ...over };
    if (over.draft !== undefined && over.text === undefined) input.text = over.draft;
    const out = admitDraft(input);
    return out.kind === "reject" ? `reject:${out.reason}` : out.kind;
  };

  it.each([
    ["plain text is a turn", { draft: "fix the test" }, "turn"],
    ["empty draft", { draft: "  " }, "reject:empty"],
    ["attachment-only turn", { draft: "", attachments: 1 }, "turn"],
    ["lone skill lede", { draft: "/visualise ", loneSkillLede: true }, "reject:lone-skill"],
    ["lone skill lede with a photo", { draft: "/visualise ", loneSkillLede: true, attachments: 1 }, "turn"],
    ["bare /goal", { draft: "/goal" }, "reject:empty-goal"],
    ["bare /goal with spaces", { draft: "/goal   " }, "reject:empty-goal"],
    ["/goal with objective", { draft: "/goal ship it" }, "turn"],
    ["bare /goal with a file", { draft: "/goal", attachments: 1 }, "turn"],
    ["bare /mission", { draft: "/mission " }, "reject:empty-mission"],
    ["/mission with objective", { draft: "/mission split the panel" }, "turn"],
    ["/btw redirects to the side", { draft: "/btw what is this?" }, "side-question"],
    ["bare /btw still opens the side", { draft: "/btw" }, "side-question"],
    ["/btw wins over busy", { draft: "/btw hi", busy: true }, "side-question"],
    ["/btw inside a side question is text", { draft: "/btw hi", isSideQuestion: true }, "turn"],
    ["busy composer", { draft: "hi", busy: true }, "reject:busy"],
    ["ollama with no model", { draft: "hi", missingModel: true }, "reject:no-model"],
    ["text-only terminal with only a photo", { draft: "", attachments: 1, textOnly: true }, "reject:text-required"],
    ["text-only terminal with text", { draft: "hi", textOnly: true }, "turn"],
  ])("%s", (_label, over, expected) => {
    expect(row(over)).toBe(expected);
  });

  it("returns the parsed directives", () => {
    const out = admitDraft({ ...base, draft: "/goal ship it", text: "/goal ship it" });
    expect(out).toEqual({ kind: "turn", goal: { objective: "ship it" }, mission: null });
  });
});

describe("turnModeFor", () => {
  const base = {
    isSideQuestion: false, goalOrMission: false, pinned: null, picked: "goal" as const,
    modelSupportsTools: true, delegatesWork: false, text: "hello",
  };
  it.each([
    ["picker wins by default", {}, "goal"],
    ["pinned mode beats the picker", { pinned: "plan" as const }, "plan"],
    ["side question only reads", { isSideQuestion: true, pinned: "goal" as const }, "plan"],
    ["subagent brings its own mode", { subagentMode: "plan" as const }, "plan"],
    ["/goal rides in Work over a Plan picker", { goalOrMission: true, picked: "plan" as const }, "goal"],
    ["Work without tools collapses to chat", { modelSupportsTools: false }, "chat"],
    ["delegate keeps Work without a tool probe", { modelSupportsTools: false, delegatesWork: true }, "goal"],
    ["chat that asks about the workspace gets Plan", { picked: "chat" as const, text: "what files are in this folder" }, "plan"],
    ["chat without tools stays chat", { modelSupportsTools: false, text: "what files are in this folder" }, "chat"],
  ])("%s", (_label, over, expected) => {
    expect(turnModeFor({ ...base, ...over })).toBe(expected);
  });
});

describe("workModeFor", () => {
  it("is Work when the model or the delegate can edit, else Plan", () => {
    expect(workModeFor({ modelSupportsTools: true, delegatesWork: false })).toBe("goal");
    expect(workModeFor({ modelSupportsTools: false, delegatesWork: true })).toBe("goal");
    expect(workModeFor({ modelSupportsTools: false, delegatesWork: false })).toBe("plan");
  });
});
