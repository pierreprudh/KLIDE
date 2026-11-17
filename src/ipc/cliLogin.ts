// Typed frontend adapter for the CLI login PTY — one delegate CLI's own
// interactive login (`claude`, `opencode auth login`) run in a terminal
// surface inside Klide, so the CLI's browser/OAuth flow completes in place
// instead of in some other terminal.
//
// The session registers in the same native-PTY registry as a shell tab: data
// arrives on the shared `pty:data` event, input goes back through
// `pty_write`, and `pty:exit` says the login process ended. `pty_login_spawn`
// is idempotent per id — a remount adopts the login already running.

import { invoke } from "@tauri-apps/api/core";

/** Start (or adopt) one delegate CLI's interactive login under `id`. */
export function spawnCliLogin(
  id: string,
  provider: string,
  rows?: number,
  cols?: number,
): Promise<void> {
  return invoke("pty_login_spawn", { id, provider, rows: rows ?? null, cols: cols ?? null });
}

/** Send keyboard input to a login session (or any native PTY session). */
export function writeCliLogin(id: string, data: string): Promise<void> {
  return invoke("pty_write", { id, data });
}

/** Tell a login session how big its terminal surface actually is. */
export function resizeCliLogin(id: string, rows: number, cols: number): Promise<void> {
  return invoke("pty_resize", { id, rows, cols });
}
