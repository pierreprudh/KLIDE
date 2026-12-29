// Typed frontend Adapter for the `design_canvas_*` command family — the
// loopback proxy that puts a project's own dev server on Design mode's canvas
// with the element picker injected (src-tauri/src/design_canvas.rs).

import { invoke } from "@tauri-apps/api/core";

export type DesignCanvas = {
  /** The page to load in the canvas iframe, through the proxy. */
  url: string;
  /** Carried by every message the injected picker posts. */
  token: string;
  /** The proxy's origin; messages from any other origin are ignored. */
  origin: string;
};

/** Put `url` (a dev server on this machine) on the canvas. */
export const openDesignCanvas = (url: string, previous?: string) => invoke<DesignCanvas>("design_canvas_open", { url, previous });

export const designCanvasAlive = (token: string) => invoke<boolean>("design_canvas_alive", { token });

/** Stop the canvas proxy. */
export const closeDesignCanvas = (token: string) => invoke<void>("design_canvas_close", { token });

/** Only verified project listeners may reconnect automatically. */
export const designCanvasCandidates = (workspace: string) => invoke<{ project: string[]; other: string[] }>("design_canvas_candidates", { workspace });

/** The project's dev server as Design mode started it. */
export type DevServerStatus = {
  running: boolean;
  command: string | null;
  /** The first local address the server printed. */
  url: string | null;
  /** The end of its output. */
  tail: string;
  exitCode: number | null;
};

/** Start `command` (the project's dev script) in the project folder. The first
 *  launch asks in a macOS dialog; `false` means the user said no there. */
export const runDevServer = (workspace: string, command: string) => invoke<boolean>("design_dev_run", { workspace, command });
export const devServerStatus = (workspace: string) => invoke<DevServerStatus>("design_dev_status", { workspace });
export const stopDevServer = (workspace: string) => invoke<void>("design_dev_stop", { workspace });
