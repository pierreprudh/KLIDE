// What Settings and the prompt say about a Run, decided once.
//
// Every Run a surface starts — a panel turn, a subagent named mid-message, a
// Schedule — takes its limits and its system prompt from here. A second copy
// is how a background subagent came to run with tools the person had turned
// off and without their spending cap.

import { allFavModels } from "../../favModels";
import { isAutoProvider } from "../../agent/providers";
import { providerCaps } from "../../agent/providerCatalog";
import { buildSubagentSystemPrompt, type Subagent } from "../../agent/subagents";
import { disabledToolsFor } from "../../agent/tools";
import type { AgentMode, ProviderId, StartAgentRunInput } from "../../agent/types";
import type { HarnessSettings } from "../../settingsStore";
import type { Skill } from "../../skills";
import { asksForWorkspaceInspection } from "./composerCommands";
import { contextCeiling, providerHasContextWindowSetting } from "./contextWindow";
import { eyesSettingOf } from "./sight";
import { MINIMAL_CHAT_SYSTEM_PROMPT, buildSystemPrompt } from "./system-prompt";

/** The tool-turn cap a `/goal` turn runs under when Settings asks for less.
 *  Claude Code and Codex give a goal no practical cap; 200 is a long leash
 *  that still ends a run stuck in a loop. */
export const GOAL_MIN_TURNS = 200;

const INSPECT_WORKSPACE = `

This user request requires workspace inspection. Before answering, you MUST call list_dir with path "." (or the requested relative directory) and wait for its tool result. Do not answer from memory, do not infer from prior conversation, and do not say you used list_dir unless an actual list_dir tool result appears in this turn. For folder questions, answer only from the tool result's Folders section.`;

const EDITS_APPLY_AT_ONCE = `

This run happens in the background and has no review screen: your edits are written at once, with a checkpoint the user can undo. This replaces anything above about diffs being reviewed first.`;

/** The project's side of the prompt: the same for every turn of a panel. */
export type PromptContext = {
  workspaceRoot: string | null;
  stopAfterRejection: boolean;
  skills: Skill[];
  projectRules: string;
  projectRulesFile?: string;
  settings?: HarnessSettings;
};

export function systemPromptFor(
  context: PromptContext,
  turn: {
    mode: AgentMode;
    provider: ProviderId;
    model: string;
    toolsAvailable: boolean;
    text: string;
    subagent?: Subagent;
    /** Nobody reviews this Run's edits before they are written. */
    background?: boolean;
  },
): string {
  const { workspaceRoot, settings } = context;
  const { mode, provider, model, toolsAvailable, subagent } = turn;
  let prompt = mode === "chat" && providerCaps(provider).minimalChatContext && !(workspaceRoot && toolsAvailable)
    ? MINIMAL_CHAT_SYSTEM_PROMPT
    : buildSystemPrompt(workspaceRoot, context.stopAfterRejection, context.skills, mode, toolsAvailable, context.projectRules, settings, model, provider, context.projectRulesFile);
  if (subagent) prompt = buildSubagentSystemPrompt(subagent, prompt);
  if (turn.background && mode === "goal") prompt += EDITS_APPLY_AT_ONCE;
  if (mode !== "chat" && toolsAvailable && asksForWorkspaceInspection(turn.text)) prompt += INSPECT_WORKSPACE;
  return prompt;
}

export type RunSettings = Pick<
  StartAgentRunInput,
  | "disabledTools" | "numCtx" | "numPredict" | "maxParallelTools" | "maxTurns"
  | "commandTimeoutSecs" | "runCostCapUsd" | "testAfterEditCommand" | "eyes" | "preferredModels"
>;

/** Everything Settings holds a Run to. Unset stays undefined, so Rust's own
 *  default applies. */
export function runSettings(
  settings: HarnessSettings | undefined,
  run: {
    mode: AgentMode;
    provider: ProviderId;
    model: string;
    /** The model's detected window; 0 when this pair was not inspected. */
    detectedWindow: number;
    isGoal?: boolean;
  },
): RunSettings {
  const { provider, model } = run;
  const disabledTools = disabledToolsFor(run.mode, settings?.toolOverrides);
  const parallel = settings?.maxParallelTools;
  return {
    disabledTools: disabledTools.length > 0 ? disabledTools : undefined,
    // num_ctx only matters for Ollama (other adapters ignore it). This is the
    // *ceiling* — the user's cap, else the model's trained window — and Rust
    // sizes the working window under it.
    numCtx: providerHasContextWindowSetting(provider)
      ? positive(contextCeiling(run.detectedWindow, settings?.contextWindows?.[model]))
      : undefined,
    numPredict: provider === "ollama" ? positive(settings?.effortBudgets?.[model]) : undefined,
    maxParallelTools: parallel && parallel > 1 ? parallel : undefined,
    // A goal is worked to its finish line, not to a step: the runaway guard
    // moves out to GOAL_MIN_TURNS unless Settings already allows more.
    maxTurns: run.isGoal ? Math.max(settings?.maxTurns ?? 0, GOAL_MIN_TURNS) : positive(settings?.maxTurns),
    commandTimeoutSecs: positive(settings?.commandTimeoutSecs),
    runCostCapUsd: positiveCap(settings?.runCostCapUsd),
    testAfterEditCommand: settings?.testAfterEditCommand?.trim() || undefined,
    // The Settings pair for describing photos this model can't see; absent,
    // Rust picks automatically (`agent::sight`).
    eyes: eyesSettingOf(settings),
    // Stars are the router's strongest preference and live only in this
    // renderer's storage, so an `auto` Run carries them along.
    preferredModels: isAutoProvider(provider) ? allFavModels() : undefined,
  };
}

const positive = (value: number | undefined) => (value && value > 0 ? value : undefined);

export function positiveCap(cap: number | null | undefined): number | undefined {
  return cap && Number.isFinite(cap) && cap > 0 ? cap : undefined;
}
