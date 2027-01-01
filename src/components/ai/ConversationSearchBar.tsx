import { forwardRef, useDeferredValue, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { FindBar, useFindBar } from "../FindBar";
import { Tooltip } from "../Tooltip";
import type { Msg } from "./types";
import { searchConversation, type ConversationMatch } from "./transcriptNavigation";

export type ConversationSearchHandle = { find: () => void; dismiss: () => boolean };
type Props = {
  messages: readonly Msg[];
  onReveal: (index: number, match?: ConversationMatch) => void;
  onCloseSearch: () => void;
  insetRight?: string;
};

/** An in-chat find bar. Dormant until the focused conversation receives Cmd+F. */
export const ConversationSearchBar = forwardRef<ConversationSearchHandle, Props>(function ConversationSearchBar({ messages, onReveal, onCloseSearch, insetRight = "12px" }, ref) {
  const bar = useFindBar(onCloseSearch);
  const { open, present, dismiss } = bar;
  const [query, setQuery] = useState("");
  const [includeReasoning, setIncludeReasoning] = useState(false);
  const deferredQuery = useDeferredValue(query);
  const [selection, setSelection] = useState(0);
  const matches = useMemo(() => present ? searchConversation(messages, deferredQuery, { includeReasoning }) : [], [messages, deferredQuery, present, includeReasoning]);
  const selected = Math.min(selection, Math.max(0, matches.length - 1));
  const pending = query !== deferredQuery;
  const find = () => { if (!open) setSelection(0); bar.find(); };
  const revealRef = useRef(onReveal);
  revealRef.current = onReveal;
  useEffect(() => {
    if (open && deferredQuery.trim() && matches[0]) revealRef.current(matches[0].index, matches[0]);
    // Query or scope changes reveal their first match. Streaming never moves the reader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deferredQuery, open, includeReasoning]);
  useImperativeHandle(ref, () => ({ find, dismiss }));
  const go = (position: number) => {
    if (!open || !matches.length || pending) return;
    const next = (position + matches.length) % matches.length;
    setSelection(next); onReveal(matches[next].index, matches[next]);
  };
  if (!present) return null;
  return <FindBar bar={bar} label="Search this conversation" what="conversation" query={query} count={matches.length} selected={selected} pending={pending} onGo={go}
    onQuery={next => { setQuery(next); setSelection(0); onCloseSearch(); }}
    style={{ top: 8, right: insetRight, maxWidth: `calc(100% - ${insetRight} - 12px)` }}>
    <Tooltip label="Include reasoning" placement="bottom" showOnClick>
      <button type="button" role="switch" aria-label="Include reasoning" aria-checked={includeReasoning}
        className="klide-switch conversation-search-reasoning" data-checked={includeReasoning}
        onClick={() => { onCloseSearch(); setSelection(0); setIncludeReasoning(value => !value); }}>
        <span className="klide-switch-knob" />
      </button>
    </Tooltip>
  </FindBar>;
});
