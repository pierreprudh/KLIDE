import catalog from "./nativePermissionModes.json";
import { isDelegateId } from "../delegates";
import { GAP } from "../gap";

export type NativePermissionMode = { id: string; label: string; description: string };

const DEFAULTS: Record<keyof typeof catalog, string> = {
  "claude-code": "Accept edits",
  codex: "Workspace access",
  opencode: "Auto approve",
  omp: "Auto approve",
  amp: "Native permissions",
  cursor: "Configured permissions",
  factory: "Read only",
  copilot: "Pre-approved tools",
  hermes: "Configured permissions",
  vibe: "Configured agent",
  antigravity: "Accept edits",
};

/** KLIDE's own rung, offered beside Claude Code's native modes. Claude Code
 * launches as it does by default (accept edits) and every command prompt it
 * relays to KLIDE is answered yes by the full-auto rung: no card, no
 * notification, a "full auto" line in the transcript. It never reaches the
 * CLI as a `--permission-mode`, so it is not in the shared JSON catalog. */
export const KLIDE_FULL_AUTO = "klide-full-auto";

const FULL_AUTO_MODE: NativePermissionMode = {
  id: KLIDE_FULL_AUTO,
  label: "Full auto",
  description: "Edits apply, and KLIDE says yes to every command Claude Code asks about, without a card or a notification. Each one is still in the transcript.",
};

/** The runner and menu share one catalog. An empty id preserves the existing
 * adapter invocation; explicit overrides are validated for their agent. */
export function nativePermissionModes(provider: string): NativePermissionMode[] {
  if (!isDelegateId(provider)) return [];
  const native: NativePermissionMode[] = catalog[provider];
  // Only Claude Code relays its prompts to KLIDE (`--permission-prompt-tool`),
  // so only there can KLIDE's rung answer them. Listed after Accept edits,
  // the step it builds on.
  const modes = provider === "claude-code"
    ? native.flatMap(mode => mode.id === "acceptEdits" ? [mode, FULL_AUTO_MODE] : [mode])
    : native;
  return [{ id: "", label: `Default${GAP}${DEFAULTS[provider]}`, description: provider === "amp"
    ? "Amp manages its own native permissions. This integration has no per-turn permission override."
    : "Use KLIDE’s existing launch settings for this agent. No global agent settings are changed." }, ...modes];
}

/** What a turn launches with for a menu selection: the CLI's own mode (none
 * for KLIDE's full auto, which keeps the default launch) and whether KLIDE's
 * full-auto rung answers the commands. `panelFullAuto` is the in-memory rung
 * a command card's Full auto sets; a native mode overrides it. */
export function launchPermissions(selected: string | undefined, panelFullAuto: boolean): {
  nativePermissionMode: string | undefined; autoApproveCommands: boolean;
} {
  if (selected === KLIDE_FULL_AUTO) return { nativePermissionMode: undefined, autoApproveCommands: true };
  return { nativePermissionMode: selected, autoApproveCommands: selected ? false : panelFullAuto };
}

export function nativePermissionMode(provider: string, selected: string | undefined): string | undefined {
  return selected && nativePermissionModes(provider).some(mode => mode.id === selected) ? selected : undefined;
}

/** Persist only modes that still exist for the agent that owns them. */
export function normalizeNativePermissions(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([provider, mode]) =>
    typeof mode === "string" && nativePermissionMode(provider, mode) !== undefined));
}
