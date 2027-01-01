import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Msg } from "./types";
import type { ConversationMatch } from "./transcriptNavigation";
import { findText, markMatch } from "../../findText";

/** The caller prepares the range and opens controlled tool groups in the same
 * event. After commit, reveal native disclosures and scroll only on an explicit
 * request. Token updates refresh highlights without moving the reader. */
export function useConversationReveal(conversationId: string, messages: readonly Msg[], root: RefObject<HTMLDivElement | null>, enabled = true) {
  const [request, setRequest] = useState<{ id: string; index: number; match?: ConversationMatch; serial: number } | null>(null);
  const lastScroll = useRef(0);
  const serial = useRef(0);
  useLayoutEffect(() => {
    const panel = root.current;
    if (!enabled || !panel || request?.id !== conversationId) return;
    let target: HTMLElement | null = null;
    let frame = 0;
    let unmark: (() => void) | undefined;
    const reveal = () => {
      target = (request.match?.field === "Reasoning"
        ? panel.querySelector<HTMLElement>(`[data-conversation-thinking="${request.index}"]`) : null)
        ?? panel.querySelector<HTMLElement>(`[data-conversation-message="${request.index}"]`);
      if (!target) return;
      panel.classList.add("conversation-revealing");
      target.classList.add("conversation-message-target");
      if (request.match) target.querySelectorAll("details").forEach(details => { details.open = true; });
      const query = request.match?.text.slice(request.match.offset, request.match.offset + request.match.length) ?? "";
      const searchRoot = request.match?.field === "Reasoning" ? target.querySelector<HTMLElement>(".klide-think") ?? target : target;
      const found = findText(searchRoot, query);
      const selectedRange = found.range(Math.min(request.match?.occurrence ?? 0, found.count - 1));
      if (lastScroll.current !== request.serial) {
        lastScroll.current = request.serial;
        // Scroll this chat only; scrollIntoView can move the surrounding canvas.
        const box = selectedRange?.getBoundingClientRect();
        const top = box && box.height ? box.top : target.getBoundingClientRect().top;
        panel.scrollTop += top - panel.getBoundingClientRect().top - (request.match ? 100 : 24);
      }
      if (selectedRange) unmark = markMatch(panel, selectedRange);
    };
    frame = requestAnimationFrame(reveal);
    return () => {
      cancelAnimationFrame(frame);
      target?.classList.remove("conversation-message-target");
      panel.classList.remove("conversation-revealing");
      unmark?.();
    };
  }, [conversationId, messages, request, root, enabled]);
  return {
    reasoningIndex: request?.id === conversationId && request.match?.field === "Reasoning" ? request.index : undefined,
    reveal: (index: number, match?: ConversationMatch) => setRequest({ id: conversationId, index, match, serial: ++serial.current }),
    clear: () => setRequest(null),
  };
}
