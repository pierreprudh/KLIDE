// Typed frontend Adapter for the `companion_*` commands — Settings › Phone.
// Rust owns the phone session (`klide companion serve`, companion.rs): it
// runs outside the app so the phone keeps working after Klide quits.

import { invoke } from "@tauri-apps/api/core";

export type CompanionDevice = { id: string; expiresAt: number };
export type CompanionConversation = { id: string; title: string };
export type CompanionState = {
  devices: CompanionDevice[];
  /** A session runs: the phone can reach this Mac. */
  serving: boolean;
  /** Claude Code conversations the phone can open. */
  conversations: CompanionConversation[];
};
/** A one-time pairing link and its QR modules, one "0"/"1" string per row. */
export type CompanionOffer = { url: string; qr: string[] };

export function companionState(): Promise<CompanionState> {
  return invoke<CompanionState>("companion_state");
}

/** Starts (or restarts) the phone session and returns a fresh code. */
export function startCompanion(): Promise<CompanionOffer> {
  return invoke<CompanionOffer>("companion_start");
}

export function stopCompanion(): Promise<void> {
  return invoke("companion_stop");
}

/** "Continue on phone": a session on a Remote machine, so the phone reaches
 *  the conversation there with this Mac asleep. This Mac draws the code. */
export function startCompanionOnMachine(machineId: string, runId: string): Promise<CompanionOffer> {
  return invoke<CompanionOffer>("companion_start_on_machine", { machineId, runId });
}

export function stopCompanionOnMachine(machineId: string): Promise<void> {
  return invoke("companion_stop_on_machine", { machineId });
}

export function revokeCompanionDevice(id: string): Promise<void> {
  return invoke("companion_revoke", { id });
}

/** A conversation a paired phone started, not yet in this Mac's sidebar. */
export type StartedConversation = {
  id: string;
  workspaceRoot: string | null;
  provider: string;
  model: string;
};

export function companionStarted(): Promise<StartedConversation[]> {
  return invoke<StartedConversation[]>("companion_started");
}

/** The sidebar lists `id` now: the backend stops offering it. */
export function companionStartedListed(id: string): Promise<void> {
  return invoke("companion_started_listed", { id });
}

/** What phone access needs from Tailscale, checked before it starts. */
export type CompanionReadiness = {
  installed: boolean;
  running: boolean;
  magicDns: boolean;
  https: boolean;
  /** An iPhone of the same owner online in the tailnet now. */
  phone: string | null;
  /** This Mac's phone service is registered, even between restarts. */
  service: boolean;
};

export function companionReadiness(): Promise<CompanionReadiness> {
  return invoke<CompanionReadiness>("companion_readiness");
}
