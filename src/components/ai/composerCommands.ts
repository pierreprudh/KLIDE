// The composer's rules, written once for both composers.
//
// Two composers take a draft and turn it into a turn: the AI panel's (a live
// Conversation) and Focus's start stage (no Conversation yet, its first turn
// handed to the panel). They used to keep their own `/` list and their own
// "is this a turn?" check, and the two drifted — Focus offered /auto-mode to
// Claude Code, reported the Plan/Work rung for a delegate's /mode, and let a
// bare `/goal` leave the start stage. This module owns those decisions as
// plain data and functions; each host injects what a command *does* (the
// closures flip its own state) and keeps the UI.
//
// - `builtinSlashCommands` — the built-in `/` list, from what the surface can
//   do (a Conversation? a delegate? a side question?).
// - `composeSlashMenu` — built-ins + Skills + CLI commands, filtered for the
//   word under the caret.
// - `admitDraft` — a draft in, a turn or a rejection reason out.
// - `turnModeFor` — the Mode a turn rides in, downgraded when the model has
//   no tools.

import type { AgentMode } from "../../agent/types";
import { nativePermissionModes } from "../../agent/nativePermissions";
import { isDelegateId } from "../../delegates";
import type { Skill } from "../../skills";
import { initialMode } from "./autonomyLadder";
import { sideQuestionDirective } from "./sideQuestions";
import {
  SLASH_DESC,
  currentModeText,
  filterSlashCommands,
  goalDirectiveOf,
  missionDirectiveOf,
  skillSlashCommands,
  type GoalDirective,
  type SlashCommand,
  type SlashQuery,
} from "./slashCommands";

// ─── Mode persistence ───────────────────────────────────────────────────────

/** Where the picker's Mode is remembered, shared by both composers. */
export const AGENT_MODE_KEY = "klide.agentMode";

export function loadAgentMode(): AgentMode {
  return initialMode(localStorage.getItem(AGENT_MODE_KEY));
}

export function saveAgentMode(mode: AgentMode): void {
  localStorage.setItem(AGENT_MODE_KEY, mode);
}

/** What `/work` (and the edit-policy commands) switch to: Work, unless the
 *  model cannot call tools — then the only rung with a meaning is Plan. */
export function workModeFor(opts: { modelSupportsTools: boolean; delegatesWork: boolean }): AgentMode {
  return opts.modelSupportsTools || opts.delegatesWork ? "goal" : "plan";
}

// ─── The `/` vocabulary ─────────────────────────────────────────────────────

/** What the surface the composer sits on can do. The command list is a
 *  function of these facts and nothing else. */
export type ComposerCapabilities = {
  /** This composer IS a side question: no `/btw` inside one. */
  isSideQuestion: boolean;
  /** A Conversation exists to clear, compact or hand off. */
  hasConversation: boolean;
  /** The Provider is a delegate CLI: it owns its edit policy, so Klide's
   *  /auto-mode and /review-mode would flip flags it never reads. */
  delegatesWork: boolean;
  /** The Conversation is about the running UI, so /design has a target. */
  uiConversation: boolean;
};

type Run = SlashCommand["run"];

/** What each built-in does, injected by the host. The Conversation-only
 *  commands are optional: a host without a Conversation has none to give. */
export type ComposerActions = {
  btw: Run;
  plan: Run;
  work: Run;
  goal: Run;
  mission: Run;
  mode: Run;
  autoMode: Run;
  reviewMode: Run;
  start: Run;
  explain: Run;
  init: Run;
  interview: Run;
  design?: Run;
  clear?: Run;
  compact?: Run;
  handoff?: Run;
};

export function builtinSlashCommands(caps: ComposerCapabilities, actions: ComposerActions): SlashCommand[] {
  const out: SlashCommand[] = [];
  const add = (name: string, desc: string, run: Run | undefined) => {
    if (run) out.push({ name, desc, run });
  };
  if (!caps.isSideQuestion) add("btw", SLASH_DESC.btw, actions.btw);
  add("plan", SLASH_DESC.plan, actions.plan);
  add("work", SLASH_DESC.work, actions.work);
  add("goal", SLASH_DESC.goal, actions.goal);
  if (caps.hasConversation && caps.uiConversation) add("design", SLASH_DESC.design, actions.design);
  add("mission", SLASH_DESC.mission, actions.mission);
  add("mode", SLASH_DESC.mode, actions.mode);
  if (!caps.delegatesWork) {
    add("auto-mode", SLASH_DESC.autoMode, actions.autoMode);
    add("review-mode", SLASH_DESC.reviewMode, actions.reviewMode);
  }
  if (caps.hasConversation) {
    add("clear", SLASH_DESC.clear, actions.clear);
    add("compact", SLASH_DESC.compact, actions.compact);
    add("handoff", SLASH_DESC.handoff, actions.handoff);
  }
  add("start", SLASH_DESC.start, actions.start);
  add("explain", SLASH_DESC.explain, actions.explain);
  add("init", SLASH_DESC.init, actions.init);
  add("interview", SLASH_DESC.interview, actions.interview);
  return out;
}

/** The rows the `/` menu shows for the word under the caret.
 *
 *  The enabled Skills follow the built-ins. At the head of the draft the
 *  CLI's own commands join too (`withCli`, a Claude Code conversation only).
 *  Mid-sentence only the Skills are on offer: a built-in owns the whole draft
 *  (`/clear` empties it, `/plan` flips a mode and clears), so listing one
 *  under a half-written sentence would offer to delete the sentence. */
export function composeSlashMenu(opts: {
  slash: SlashQuery | null;
  builtins: SlashCommand[];
  skills: readonly Skill[];
  insert: (prefix: string) => void;
  withCli?: (commands: SlashCommand[]) => SlashCommand[];
}): SlashCommand[] {
  const { slash, builtins } = opts;
  if (slash === null) return [];
  const skillCommands = skillSlashCommands(opts.skills, builtins, opts.insert);
  const all = [...builtins, ...skillCommands];
  const vocabulary = slash.head ? (opts.withCli ? opts.withCli(all) : all) : skillCommands;
  return filterSlashCommands(vocabulary, slash.query);
}

/** The mode in words, for `/mode`. A delegate CLI runs under its own native
 *  permission controls, so that is what it reports — the Plan/Work rung and
 *  Klide's edit policy are facts the CLI never reads. */
export function modePeekText(opts: {
  provider: string;
  providerLabel: string;
  /** The conversation is the CLI's interactive terminal session. */
  liveTerminal: boolean;
  /** The native permission mode picked for this delegate, if any. */
  nativePermission: string | undefined;
  effectiveMode: AgentMode;
  requireDiffReview: boolean;
  autoApproveCommands: boolean;
}): string {
  if (isDelegateId(opts.provider)) {
    if (opts.liveTerminal) return `${opts.providerLabel} uses its native terminal permission controls.`;
    const choices = nativePermissionModes(opts.provider);
    const choice = choices.find((item) => item.id === (opts.nativePermission ?? "")) ?? choices[0];
    return `${opts.providerLabel} permissions: ${choice.label}. ${choice.description}`;
  }
  return currentModeText(opts);
}

// ─── Admission ──────────────────────────────────────────────────────────────

export type AdmissionRejection =
  /** The composer can't take a turn right now (server warming, terminal mid-turn). */
  | "busy"
  /** Ollama with no model picked. */
  | "no-model"
  /** Nothing typed, nothing attached. */
  | "empty"
  /** A Skill's lede with nothing for the skill to act on. */
  | "lone-skill"
  /** `/goal` with no objective. */
  | "empty-goal"
  /** `/mission` with nothing to plan. */
  | "empty-mission"
  /** The CLI's terminal takes text only, and there is none. */
  | "text-required";

export type DraftAdmission =
  | { kind: "reject"; reason: AdmissionRejection }
  /** `/btw …` — ask on the side; the question may be empty (the side panel
   *  opens and waits for it). */
  | { kind: "side-question"; question: string }
  | { kind: "turn"; goal: GoalDirective | null; mission: GoalDirective | null };

/** Whether a draft is a turn. Pure: the host gathers the facts and acts on
 *  the answer.
 *
 *  `/btw` is read first, on the draft as typed — a side question goes to the
 *  side, whatever else holds. Everything after reads `text`, the message as
 *  it would be sent. */
export function admitDraft(input: {
  /** The draft as typed. */
  draft: string;
  /** The message as it would go out (artifact wrapping applied). */
  text: string;
  attachments: number;
  /** The draft is a Skill's lede with no body after it. */
  loneSkillLede: boolean;
  /** This composer IS a side question, so `/btw` is just text. */
  isSideQuestion: boolean;
  busy: boolean;
  /** The Provider needs a model and none is picked. */
  missingModel: boolean;
  /** The turn goes to a terminal that takes text only. */
  textOnly: boolean;
}): DraftAdmission {
  if (!input.isSideQuestion) {
    const question = sideQuestionDirective(input.draft);
    if (question !== null) return { kind: "side-question", question };
  }
  if (input.busy) return { kind: "reject", reason: "busy" };
  if (input.missingModel) return { kind: "reject", reason: "no-model" };
  const hasText = input.text.trim().length > 0;
  const hasFiles = input.attachments > 0;
  if (!hasText && !hasFiles) return { kind: "reject", reason: "empty" };
  if (input.loneSkillLede && !hasFiles) return { kind: "reject", reason: "lone-skill" };
  const goal = goalDirectiveOf(input.text);
  if (goal && !goal.objective && !hasFiles) return { kind: "reject", reason: "empty-goal" };
  const mission = missionDirectiveOf(input.text);
  if (mission && !mission.objective && !hasFiles) return { kind: "reject", reason: "empty-mission" };
  if (input.textOnly && !hasText) return { kind: "reject", reason: "text-required" };
  return { kind: "turn", goal, mission };
}

/** The Mode a turn rides in.
 *
 *  A side question only reads. A leading `@subagent` brings its own Mode. A
 *  `/goal` or `/mission` rides in Work whatever the picker says. Otherwise the
 *  command's pinned Mode, then the picker. Work collapses to `chat` when the
 *  model can't call tools — unless the message plainly asks to look at the
 *  workspace and the model can, which Plan's read-only tools answer. */
export function turnModeFor(opts: {
  isSideQuestion: boolean;
  subagentMode?: AgentMode;
  goalOrMission: boolean;
  pinned?: AgentMode | null;
  picked: AgentMode;
  modelSupportsTools: boolean;
  delegatesWork: boolean;
  text: string;
}): AgentMode {
  const requested: AgentMode = opts.isSideQuestion
    ? "plan"
    : opts.subagentMode
      ?? (opts.goalOrMission ? "goal" : opts.pinned ?? opts.picked);
  const available: AgentMode =
    !opts.modelSupportsTools && !opts.delegatesWork && requested === "goal" ? "chat" : requested;
  return available === "chat" && opts.modelSupportsTools && asksForWorkspaceInspection(opts.text)
    ? "plan"
    : available;
}

/** A message that asks to look at the workspace (`what's in this folder?`). */
export function asksForWorkspaceInspection(text: string): boolean {
  const normalized = text.toLowerCase();
  const mentionsWorkspace =
    /\b(current|this|project|workspace|repo|repository|root)\b/.test(normalized) ||
    /\b(folder|folders|directory|directories|dir|files|tree)\b/.test(normalized) ||
    /(^|\s)\.(\s|$)/.test(normalized);
  const asksToInspect =
    /\b(what|which|show|list|ls|read|open|inspect|look|scan|contents?)\b/.test(normalized) ||
    /\b(folder|folders|directory|directories|files)\b/.test(normalized);
  return mentionsWorkspace && asksToInspect;
}
