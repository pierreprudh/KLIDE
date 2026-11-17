// Typed frontend adapter for the `cli_version*` / `cli_update` family — which
// version of each delegate CLI this machine has, and running the CLI's own
// updater.
//
// Klide never updates a CLI on its own: an update mid-fleet changes what every
// live delegate session is running. Everything here is something the user
// asked for.

import { Channel, invoke } from "@tauri-apps/api/core";

/** What one delegate's CLI reports about itself (mirrors `cli_update::CliVersion`). */
export type CliVersion = {
  /** Klide's provider id — `claude-code`, `codex`, `opencode`, `omp`. */
  provider: string;
  binary: string;
  installed: boolean;
  /** The number alone, when the CLI's line yielded one. */
  version: string | null;
  /** The CLI's own line, verbatim. */
  raw: string | null;
  commandPath: string | null;
  /** The updater Klide would run, spelled as you'd type it. `null` hides the action. */
  updateCommand: string | null;
  /** The CLI's own installer, spelled as you'd type it — the Install action,
   *  offered only while the CLI is missing. `null` hides it. */
  installCommand: string | null;
  /** Why there is no version, when there is none. */
  detail: string | null;
  /** The newest published release — only after a check asked for it. */
  latest: string | null;
  /** True only when both versions were read and compared. */
  updateAvailable: boolean;
  /** Why the check couldn't answer, when it couldn't. */
  latestError: string | null;
};

type CliUpdateEvent = { kind: "output"; chunk: string };

export function cliVersions(): Promise<CliVersion[]> {
  return invoke<CliVersion[]>("cli_versions");
}

/**
 * The same rows, with the registry's answer folded in — what "check for
 * updates" means. One network call per CLI, so it is something the user asks
 * for, never something opening Settings does.
 */
export function checkCliUpdates(): Promise<CliVersion[]> {
  return invoke<CliVersion[]>("cli_check_updates");
}

export function cliVersion(provider: string): Promise<CliVersion> {
  return invoke<CliVersion>("cli_version", { provider });
}

/**
 * Run one CLI's own updater, streaming its terminal output as it arrives.
 * Resolves with the version left behind — an updater that installed something
 * and one that said "already up to date" both land here, and the caller
 * compares for itself.
 */
export function runCliUpdate(
  provider: string,
  onOutput: (chunk: string) => void,
): Promise<CliVersion> {
  const channel = new Channel<CliUpdateEvent>();
  channel.onmessage = (event) => {
    if (event.kind === "output") onOutput(event.chunk);
  };
  return invoke<CliVersion>("cli_update", { provider, onEvent: channel });
}

/**
 * Run one CLI's own official installer, streaming its terminal output as it
 * arrives. Resolves with the row the install left behind. Like an update,
 * only ever something the user asked for, with the command shown first.
 */
export function runCliInstall(
  provider: string,
  onOutput: (chunk: string) => void,
): Promise<CliVersion> {
  const channel = new Channel<CliUpdateEvent>();
  channel.onmessage = (event) => {
    if (event.kind === "output") onOutput(event.chunk);
  };
  return invoke<CliVersion>("cli_install", { provider, onEvent: channel });
}
