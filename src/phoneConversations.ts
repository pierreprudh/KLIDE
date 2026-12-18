// Conversations started from the phone, into this Mac's sidebar.
//
// The sidebar index is written here, by the app (`storedConversations.ts`), so
// a conversation the phone starts in the background host is invisible until
// the app lists it. The host leaves one note per such conversation
// (`companion_started`); this rebuilds each from its Transcript, files it, and
// clears the note, so a conversation deleted later never comes back.

import { isTauri } from "@tauri-apps/api/core";
import { readAgentRunEvents } from "./agent/client";
import type { AgentEvent } from "./agent/types";
import { isProviderId } from "./agent/providers";
import { companionStarted, companionStartedListed } from "./ipc/companion";
import { eventsToConversation } from "./components/ai/replayConversation";
import { deriveTitle, loadConversations, persistConversation } from "./components/ai/storedConversations";
import type { Conversation } from "./components/ai/types";

const EVERY_MS = 20_000;
let busy = false;

export async function listPhoneConversations(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    for (const started of await companionStarted()) {
      if (loadConversations<Conversation>().some((c) => c.id === started.id)) {
        await companionStartedListed(started.id);
        continue;
      }
      const events: AgentEvent[] = await readAgentRunEvents(started.id).catch(() => []);
      // Not written yet: the next pass files it.
      if (!events.some((event) => event.type === "run_started")) continue;
      const named = events.slice().reverse().find((event) => event.type === "conversation_titled");
      const snapshot = eventsToConversation(events, started.id, "");
      const title = named?.type === "conversation_titled" ? named.title : deriveTitle(snapshot.msgs);
      persistConversation({
        ...snapshot,
        title,
        provider: isProviderId(started.provider) ? started.provider : "claude-code", // the phone runs Claude Code
        model: started.model,
        cwd: started.workspaceRoot,
      });
      await companionStartedListed(started.id);
    }
  } catch {
    // An older backend, or none: nothing the phone started can be listed yet.
  } finally {
    busy = false;
  }
}

/** Lists them now, whenever Klide comes to the front, and every 20 s. */
export function followPhoneConversations(): void {
  if (!isTauri()) return;
  void listPhoneConversations();
  window.addEventListener("focus", () => void listPhoneConversations());
  window.setInterval(() => {
    if (document.visibilityState === "visible") void listPhoneConversations();
  }, EVERY_MS);
}
