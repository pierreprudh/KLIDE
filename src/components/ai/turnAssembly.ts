// Turning an origin into a turn.
//
// A turn can start in the composer, but also from Focus's first message, a
// follow-up typed elsewhere, a command, a card, or a message sent again. Only
// the composer may take what the person has in progress there: their draft,
// their staged files, the Mode they pinned for the next send. This module
// owns that rule, what each origin sends, and what a turn is made of. AiPanel
// gathers the facts, performs the clearing and hands the turn to the
// controller.

import type { AgentAttachment as Attachment, AgentContextPayload, AgentMode, ProviderId } from "../../agent/types";
import { extractInlineSubagentCalls, parseSubagentDirective, resolveSubagent, type Subagent } from "../../agent/subagents";
import type { Skill } from "../../skills";
import { artifactPrompt, type ArtifactOutput } from "./artifactOutput";
import { admitDraft, turnModeFor, type DraftAdmission } from "./composerCommands";
import { PARENT_SNAPSHOT } from "./sideQuestions";
import type { Msg, QueuedTurn } from "./types";

type UserMsg = Msg & { role: "user" };

export type TurnSource =
  /** Enter in this panel's composer. */
  | { origin: "composer" }
  /** Focus's start stage handed over a new conversation's first message. */
  | { origin: "first-message"; text: string; attachments: Attachment[]; mode?: AgentMode }
  /** Words typed for this conversation in another box (a race, a `/btw`). */
  | { origin: "follow-up"; text: string }
  /** A `/` command that sends a prompt of its own; the command is the draft. */
  | { origin: "command"; text: string; mode: AgentMode }
  /** A card in the conversation, or Design mode. */
  | { origin: "card"; text: string; mode?: AgentMode }
  /** Retry, or an edited message: replaces `message` and all after it. */
  | { origin: "resend"; text: string; message: UserMsg };

/** What the turn may take from the composer and the editor. */
export type TurnTakes = {
  draft: boolean;
  /** Staged files, the pinned Mode and the chosen output format. */
  staged: boolean;
  /** The open file or the selected lines (`editorContext.ts`). */
  editor: boolean;
};

const TAKES: Record<TurnSource["origin"], TurnTakes> = {
  composer: { draft: true, staged: true, editor: true },
  "first-message": { draft: false, staged: false, editor: true },
  "follow-up": { draft: false, staged: false, editor: true },
  command: { draft: true, staged: false, editor: false },
  card: { draft: false, staged: false, editor: false },
  resend: { draft: false, staged: false, editor: false },
};

/** What sits in the composer right now. */
export type LiveComposer = {
  draft: string;
  attachments: Attachment[];
  nextMode: AgentMode | null;
  output: ArtifactOutput | null;
  /** The draft is a Skill's lede with no body after it. */
  loneSkillLede: boolean;
};

export type OutgoingMessage = {
  takes: TurnTakes;
  /** As typed. */
  raw: string;
  /** As sent (output format applied). */
  text: string;
  attachments: Attachment[];
  pinnedMode?: AgentMode;
  /** The subagent a message sent again was addressed to. */
  subagent?: Subagent;
  loneSkillLede: boolean;
  /** Sent before: a file read afresh replaces the copy it carried. */
  resent: boolean;
  /** Files the message had that this Mac no longer holds. */
  missingFiles: string[];
};

export function readSource(source: TurnSource, live: LiveComposer, skills: Skill[]): OutgoingMessage {
  const takes = TAKES[source.origin];
  if (source.origin === "composer") {
    const raw = live.draft;
    return {
      takes,
      raw,
      text: raw.trim() || live.attachments.length ? artifactPrompt(raw, live.output, skills) : raw,
      attachments: live.attachments,
      pinnedMode: live.nextMode ?? undefined,
      loneSkillLede: live.loneSkillLede,
      resent: false,
      missingFiles: [],
    };
  }
  const base = { takes, raw: source.text, text: source.text, loneSkillLede: false, resent: source.origin === "resend", missingFiles: [] };
  if (source.origin === "resend") {
    const { message } = source;
    // A file the old text named goes when the edit no longer names it. A side
    // question's view of its parent is taken fresh with each request.
    const kept = (message.attachments ?? []).filter(
      (a) => a.path !== PARENT_SNAPSHOT && (mentions(source.text, a.path) || !mentions(message.content, a.path)),
    );
    const held = (a: Attachment) => !!(a.dataUri || a.content);
    return {
      ...base,
      attachments: kept.filter(held),
      missingFiles: kept.filter((a) => !held(a)).map((a) => a.path),
      pinnedMode: message.pinnedMode,
      subagent: message.subagent ? resolveSubagent(message.subagent) : undefined,
    };
  }
  return {
    ...base,
    attachments: source.origin === "first-message" ? source.attachments : [],
    pinnedMode: source.origin === "follow-up" ? undefined : source.mode,
  };
}

const mentions = (text: string, path: string) => [...text.matchAll(/@([^\s@]+)/g)].some((m) => m[1] === path);

export function admitMessage(
  message: OutgoingMessage,
  facts: { isSideQuestion: boolean; busy: boolean; missingModel: boolean; textOnly: boolean },
): DraftAdmission {
  return admitDraft({
    draft: message.raw,
    text: message.text,
    attachments: message.attachments.length,
    loneSkillLede: message.loneSkillLede,
    ...facts,
  });
}

/** What the turn runs on, and the reads it needs. */
export type TurnRuntime = {
  clientId: string;
  isSideQuestion: boolean;
  pickedMode: AgentMode;
  provider: ProviderId;
  model: string;
  modelSupportsTools: boolean;
  modelSupportsReflection: boolean;
  reflectionLevel?: string;
  delegatesWork: boolean;
  /** Reads the files `@path` names in the text. */
  mentionedFiles(text: string): Promise<Attachment[]>;
  editorFiles(staged: Attachment[]): Attachment[];
  projectContext(text: string): AgentContextPayload | undefined;
};

export type AssembledTurn = {
  turn: QueuedTurn;
  /** Subagents named *inside* the message: they run beside the answer. */
  background: { subagent: Subagent; task: string }[];
  /** The editor's selection went with the message. */
  tookEditor: boolean;
};

export async function assembleTurn(
  message: OutgoingMessage,
  admission: Extract<DraftAdmission, { kind: "turn" }>,
  runtime: TurnRuntime,
): Promise<AssembledTurn> {
  const { goal, mission } = admission;
  // `@<subagent> <task>` gives this turn a role, a Mode and maybe a model.
  // The bubble keeps only the task, so a message sent again brings its role.
  const parsed = parseSubagentDirective(message.text);
  const subagent = parsed?.subagent ?? message.subagent;
  const text = parsed ? parsed.task : message.text;
  const mode = turnModeFor({
    isSideQuestion: runtime.isSideQuestion,
    subagentMode: subagent?.mode,
    goalOrMission: !!(goal || mission),
    pinned: message.pinnedMode,
    picked: runtime.pickedMode,
    modelSupportsTools: runtime.modelSupportsTools,
    delegatesWork: runtime.delegatesWork,
    text,
  });
  // A CLI reads what follows its own slash command as arguments.
  const cliCommand = runtime.delegatesWork && text.trimStart().startsWith("/");
  const mentioned = await runtime.mentionedFiles(text);
  const carried = message.resent
    ? message.attachments.filter((a) => !mentioned.some((fresh) => fresh.path === a.path))
    : message.attachments;
  // Read last: the caller marks the selection as sent right after.
  const fromEditor = message.takes.editor && !cliCommand ? runtime.editorFiles(message.attachments) : [];
  return {
    turn: {
      clientId: runtime.clientId,
      text,
      mode,
      pinnedMode: message.pinnedMode,
      provider: runtime.provider,
      model: subagent?.model ?? runtime.model,
      modelSupportsTools: runtime.modelSupportsTools,
      modelSupportsReflection: runtime.modelSupportsReflection,
      reflectionLevel: subagent?.model ? undefined : runtime.reflectionLevel,
      // Staged photos and documents ride ahead of `@path` files.
      attachments: [...carried, ...mentioned, ...fromEditor],
      subagent: subagent?.id,
      goal: goal && !subagent ? { objective: goal.objective } : undefined,
      projectContext: runtime.projectContext(text),
    },
    background: subagent || runtime.isSideQuestion ? [] : extractInlineSubagentCalls(message.text),
    tookEditor: fromEditor.length > 0,
  };
}
