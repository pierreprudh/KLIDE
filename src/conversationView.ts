// One conversation, as every list shows it — the rail row, the Workspace
// strip tab, Focus's "Continue" card, App's open-conversation list.
//
// Each surface used to answer "what is this conversation called, and what is
// it doing?" on its own: three fallback titles ("Untitled", "Untitled
// conversation", "Untitled chat"), two words for a live run ("running",
// "working"), and the strip did not count a background worker as running at
// all. This module is the one answer; the surfaces only decide how it looks.

import { useSyncExternalStore } from "react";

import type { Conversation } from "./components/ai/types";
import { UNTITLED_CONVERSATION } from "./components/ai/storedConversations";
import { useConversationMachine } from "./conversationMachines";
import { relativeTime } from "./components/ai/utils";
import { conversationMark, makerMark, modelIdentity, type ConversationMark } from "./modelIdentity";
import {
  getRunningConversationIds,
  subscribeRunningConversations,
  useIsConversationRunning,
} from "./runningConversations";
import { getLiveWorkerParentIds, subscribeWorkerStatus, useHasLiveWorker } from "./workerStatus";
import {
  getUnseenEnds,
  subscribeRunAttention,
  useUnseenEnd,
  useNeedsYou,
  useNeedsYouIds,
  type UnseenEnd,
} from "./runAttention";

export { UNTITLED_CONVERSATION };

/**
 * The mark a conversation wears: the agent its first run was on (the CLI if a
 * delegate ran it, else the model's maker, else the provider that hosted it).
 * `markBy: "model"` lets the model's maker lead instead — for a list already
 * grouped under the agent's own heading.
 */
export function conversationViewMark(
  convo: Pick<Conversation, "model" | "provider">,
  markBy: "agent" | "model" = "agent",
  size = 15,
): ConversationMark | null {
  const maker = markBy === "model" ? makerMark(convo.model, convo.provider, size) : null;
  if (!maker) return conversationMark(convo.model, convo.provider, size);
  const name = modelIdentity(convo.model)?.name ?? convo.model ?? undefined;
  return { node: maker, label: name && name !== "default" ? name : "Default model" };
}

/** What a conversation is doing, from the one you act on down. */
export type ConversationStatus = "needs-you" | "running" | "finished-unseen" | "failed-unseen" | "idle";

/** The title every surface shows: the stored one, or the one fallback. */
export function conversationTitle(convo: Pick<Conversation, "title"> | null | undefined): string {
  const title = convo?.title?.trim();
  return title || UNTITLED_CONVERSATION;
}

/**
 * The one precedence: waiting on you outranks working (it is the state you
 * act on), working — its own run or a background worker it dispatched —
 * outranks an end you have not seen yet, and only then is it idle.
 */
export function conversationStatus(facts: {
  needsYou: boolean;
  running: boolean;
  liveWorker: boolean;
  unseenEnd: UnseenEnd | undefined;
}): ConversationStatus {
  if (facts.needsYou) return "needs-you";
  if (facts.running || facts.liveWorker) return "running";
  if (facts.unseenEnd) return facts.unseenEnd === "failed" ? "failed-unseen" : "finished-unseen";
  return "idle";
}

/** The status in words, for a tooltip or a screen reader. Idle says nothing. */
export function conversationStatusWord(status: ConversationStatus): string | null {
  switch (status) {
    case "needs-you":
      return "needs you";
    case "running":
      return "running";
    case "finished-unseen":
      return "finished";
    case "failed-unseen":
      return "failed";
    case "idle":
      return null;
  }
}

export type ConversationView = {
  title: string;
  /** The Remote machine it runs on, or null for this Mac. */
  machineId: string | null;
  status: ConversationStatus;
  /** "3m", "2d" — how long since it last changed. */
  age: string;
};

/** One conversation's view, kept current. For a component that shows one. */
export function useConversationView(
  convo: Pick<Conversation, "id" | "title" | "updatedAt">,
): ConversationView {
  const needsYou = useNeedsYou(convo.id);
  const running = useIsConversationRunning(convo.id);
  const liveWorker = useHasLiveWorker(convo.id);
  const unseenEnd = useUnseenEnd(convo.id);
  const machineId = useConversationMachine(convo.id);
  return {
    title: conversationTitle(convo),
    machineId,
    status: conversationStatus({ needsYou, running, liveWorker, unseenEnd }),
    age: relativeTime(convo.updatedAt),
  };
}

/** Status for many conversations at once — a list that maps over them and
 *  cannot call a hook per item. Same precedence as `useConversationView`. */
export function useConversationStatusOf(): (conversationId: string) => ConversationStatus {
  const needsYou = useNeedsYouIds();
  const running = useSyncExternalStore(subscribeRunningConversations, getRunningConversationIds);
  const workers = useSyncExternalStore(subscribeWorkerStatus, getLiveWorkerParentIds, getLiveWorkerParentIds);
  const ends = useSyncExternalStore(subscribeRunAttention, getUnseenEnds, getUnseenEnds);
  return (id) =>
    conversationStatus({
      needsYou: needsYou.has(id),
      running: running.has(id),
      liveWorker: workers.has(id),
      unseenEnd: ends.get(id),
    });
}
