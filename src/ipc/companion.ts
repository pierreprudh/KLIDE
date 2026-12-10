// Typed frontend Adapter for the `companion_*` commands — Settings › Phone.
// Rust owns the phone session (`klide companion serve`, companion.rs): it
// runs outside the app so the phone keeps working after Klide quits.

import { invoke } from "@tauri-apps/api/core";

export type CompanionDevice = { id: string; expiresAt: number };
export type CompanionConversation = { id: string; title: string };
export type CompanionState = {
  devices: CompanionDevice[];
  /** The conversation the running session serves, if one runs. */
  serving: string | null;
  /** Live Claude Code conversations the phone can follow. */
  conversations: CompanionConversation[];
};
/** A one-time pairing link and its QR modules, one "0"/"1" string per row. */
export type CompanionOffer = { url: string; qr: string[] };

export function companionState(): Promise<CompanionState> {
  return invoke<CompanionState>("companion_state");
}

/** Starts (or restarts) the session for `run` and returns a fresh code. */
export function startCompanion(run: string): Promise<CompanionOffer> {
  return invoke<CompanionOffer>("companion_start", { run });
}

export function stopCompanion(): Promise<void> {
  return invoke("companion_stop");
}

export function revokeCompanionDevice(id: string): Promise<void> {
  return invoke("companion_revoke", { id });
}
