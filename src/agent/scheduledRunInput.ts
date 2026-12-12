// The Run a saved trigger starts from — what a conversation in that
// Workspace would send: system prompt, skills, project rules and harness
// settings. Shared by Scheduled and the CI watch so both start the same Run.

import type { AgentMode, ProviderId, StartAgentRunInput } from "./types";
import type { HarnessSettings } from "../settingsStore";
import { isAutoProvider } from "./providers";
import { buildSystemPrompt } from "../components/ai/system-prompt";
import { allFavModels } from "../favModels";
import { enabledRunSkills, loadFilesystemSkills, loadSkills, mergeFilesystemSkills } from "../skills";
import { readWorkspaceTextFile } from "../workspaceFs";

/** `costCap`: the schedule's own spend ceiling; `null` = none, omitted = Settings'. */
export async function scheduledRunInput({ root, provider, model, mode, text, settings, costCap }: { root: string; provider: ProviderId; model: string; mode: AgentMode; text: string; settings: HarnessSettings; costCap?: number | null }): Promise<StartAgentRunInput> {
  const [skills, rules] = await Promise.all([
    loadFilesystemSkills(root).then(scanned => mergeFilesystemSkills(loadSkills(), scanned)),
    (async () => {
      for (const name of ["AGENTS.md", "CLAUDE.md"]) {
        try { return { file: name, text: (await readWorkspaceTextFile(root, name)).slice(0, 6000).trim() }; } catch { /* Try the next convention. */ }
      }
      return { file: undefined, text: "" };
    })(),
  ]);
  return {
    workspaceRoot: root, provider, model, mode, text, attachments: [],
    systemPrompt: buildSystemPrompt(root, true, skills, mode, mode !== "chat", rules.text, settings, model, provider, rules.file),
    skills: enabledRunSkills(skills), maxParallelTools: settings.maxParallelTools,
    requireDiffReview: true, maxTurns: settings.maxTurns, commandTimeoutSecs: settings.commandTimeoutSecs,
    runCostCapUsd: positiveCap(costCap === undefined ? settings.runCostCapUsd : costCap),
    testAfterEditCommand: settings.testAfterEditCommand,
    numCtx: settings.contextWindows?.[model], reflectionLevel: settings.reflectionLevels?.[model],
    preferredModels: isAutoProvider(provider) ? allFavModels() : undefined,
  };
}

export function positiveCap(cap: number | null | undefined): number | undefined {
  return cap && Number.isFinite(cap) && cap > 0 ? cap : undefined;
}
