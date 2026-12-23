// The Run a saved trigger starts from — what a conversation in that
// Workspace would send: system prompt, skills, project rules and harness
// settings. Shared by Scheduled and the CI watch so both start the same Run.

import type { AgentMode, ProviderId, StartAgentRunInput } from "./types";
import type { HarnessSettings } from "../settingsStore";
import { buildSystemPrompt } from "../components/ai/system-prompt";
import { positiveCap, runSettings } from "../components/ai/runRequest";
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
    skills: enabledRunSkills(skills),
    requireDiffReview: true,
    ...runSettings(settings, { mode, provider, model, detectedWindow: 0 }),
    ...(costCap === undefined ? {} : { runCostCapUsd: positiveCap(costCap) }),
    reflectionLevel: settings.reflectionLevels?.[model],
  };
}
