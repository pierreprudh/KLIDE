// Typed frontend Adapter for `agent_conversation_placements` — where each
// Conversation runs. Rust owns the answer (`agent/placement.rs`); the UI keeps
// only a cache of it (`conversationMachines.ts`).

import type { AgentEvent } from "../agent/types";
import { invoke } from "@tauri-apps/api/core";

/** Every Conversation that runs on a Remote machine: id → Machine id. Absent
 *  ids run on this Mac (or are legacy tmux Conversations, which Rust never knew). */
export function conversationPlacements(): Promise<Record<string, string>> {
  return invoke<Record<string, string>>("agent_conversation_placements");
}

export type MachineConversation = { id: string; title: string; updatedAt: number; active: boolean };

/** null means the installed helper predates conversation discovery. */
export function machineConversations(machineId: string, workspaceRoot: string): Promise<MachineConversation[] | null> {
  return invoke("machine_conversations", { machineId, workspaceRoot });
}

/** Verifies the checkout again and publishes a local placement only after replay succeeds. */
export function openMachineConversation(machineId: string, workspaceRoot: string, runId: string): Promise<AgentEvent[]> {
  return invoke("open_machine_conversation", { machineId, workspaceRoot, runId });
}
