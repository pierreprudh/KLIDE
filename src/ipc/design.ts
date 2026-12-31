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

/** One thing an agent may do in the page, after the user's yes. */
export type PreviewAction =
  | { action: "click"; target: string }
  | { action: "fill"; target: string; value: string }
  | { action: "navigate"; path: string }
  | { action: "scroll"; deltaY: number }
  | { action: "viewport"; size: "fit" | "phone" | "tablet" | "desktop" };

/** What `preview_inspect` or `preview_act` asks of this window
 *  (src-tauri/src/agent/preview_inspect.rs). With an action, it acts; without
 *  one, it looks. */
export type PreviewInspection = { workspaceRoot: string; requestId: string; screenshot: boolean; verification?: "baseline" | "compare"; action?: PreviewAction };

/** The question is on screen. `false`: nobody waits for the answer any more. */
export const previewAsking = (runId: string, requestId: string) => invoke<boolean>("agent_preview_asking", { runId, requestId });
/** The user said yes. Good once, and only while the agent still waits. */
export const claimPreviewAction = (runId: string, requestId: string) => invoke<boolean>("agent_preview_claim", { runId, requestId });
export const previewReply = (runId: string, requestId: string, answer: object) => invoke<void>("agent_preview_reply", { runId, requestId, answer: JSON.stringify(answer) });

/** A JPEG of `rect` in this window, base64. */
export const previewSnapshot = (token: string, rect: DOMRect) => invoke<string>("preview_snapshot", {
  token, rect: [rect.left, rect.top, rect.width, rect.height], viewport: [window.innerWidth, window.innerHeight],
});
