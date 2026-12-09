// Typed frontend Adapter for `agent_conversation_placements` — where each
// Conversation runs. Rust owns the answer (`agent/placement.rs`); the UI keeps
// only a cache of it (`conversationMachines.ts`).

import { invoke } from "@tauri-apps/api/core";

/** Every Conversation that runs on a Remote machine: id → Machine id. Absent
 *  ids run on this Mac (or are legacy tmux Conversations, which Rust never knew). */
export function conversationPlacements(): Promise<Record<string, string>> {
  return invoke<Record<string, string>>("agent_conversation_placements");
}
