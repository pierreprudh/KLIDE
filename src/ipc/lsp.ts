// Typed frontend Adapter for the language server commands (`src-tauri/src/lsp.rs`).

import { Channel, invoke } from "@tauri-apps/api/core";

export type LspServer = "typescript" | "rust";

export type LspEvent = { type: "message"; body: string } | { type: "exit"; detail: string };

export type LspStart =
  | { status: "started"; id: number; projectDir: string; processId: number; initializationOptions: unknown }
  | { status: "untrusted" }
  | { status: "unavailable"; reason: string };

/** Start the server for `path`, an absolute path inside the open folder. */
export function lspStart(
  root: string,
  path: string,
  server: LspServer,
  onEvent: (event: LspEvent) => void,
): Promise<LspStart> {
  const channel = new Channel<LspEvent>();
  channel.onmessage = onEvent;
  return invoke<LspStart>("lsp_start", { root, path, server, onEvent: channel });
}

/** Send messages in order. Await one call before the next. */
export function lspSend(id: number, messages: string[]): Promise<void> {
  return invoke("lsp_send", { id, messages });
}

export function lspStop(id: number): Promise<void> {
  return invoke("lsp_stop", { id });
}
