// The find bar (⌘F) of a conversation and of a pull request. It holds the words
// and the arrows; what a match is, and how to get to it, is up to its host.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronIcon, CloseIcon, SearchIcon } from "../icons";
import { Tooltip } from "./Tooltip";
import "./ai/conversationSearch.css";

const actionStyle: CSSProperties = {
  display: "grid", placeItems: "center", width: 26, height: 26, flexShrink: 0,
  border: "none", borderRadius: "var(--radius-full, 999px)",
};

/** Open or not, and the focus it takes and gives back. */
export function useFindBar(onClose: () => void) {
  const [open, setOpen] = useState(false);
  const [present, setPresent] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open || !present) return;
    const timer = window.setTimeout(() => setPresent(false), 180);
    return () => window.clearTimeout(timer);
  }, [open, present]);
  const find = () => {
    if (!open) previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPresent(true);
    setOpen(true);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.select(); });
  };
  const dismiss = () => {
    if (!open) return false;
    setOpen(false);
    onClose();
    if (previousFocus.current?.isConnected) previousFocus.current.focus({ preventScroll: true });
    return true;
  };
  return { open, present, input, find, dismiss };
}

export function FindBar({ bar, label, what, query, onQuery, count, selected, pending, onGo, style, children }: {
  bar: ReturnType<typeof useFindBar>;
  label: string;
  /** "conversation", "pull request": for the field and the close button. */
  what: string;
  query: string;
  onQuery: (query: string) => void;
  count: number;
  selected: number;
  pending: boolean;
  onGo: (position: number) => void;
  style?: CSSProperties;
  children?: ReactNode;
}) {
  const still = !count || pending;
  return <div role="search" aria-label={label} className="conversation-search-bar" data-open={bar.open} inert={!bar.open} aria-hidden={!bar.open || undefined}
    style={{ position: "absolute", zIndex: 3, width: 360,
      display: "flex", flexDirection: "column", gap: 8, padding: "6px 8px 6px 12px", boxSizing: "border-box",
      border: "none", borderRadius: "var(--radius-xl)", background: "var(--bg-float)",
      boxShadow: "0 0 0 var(--line-w) var(--panel-border), var(--panel-shadow)",
      color: "var(--fg)", fontFamily: "var(--font-ui)", fontSize: "var(--fs-base)", ...style }}
    onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); bar.dismiss(); }
    }}>
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 8px", width: "100%", minWidth: 0 }}>
    <SearchIcon size={16} style={{ flexShrink: 0, color: "var(--fg-subtle)" }} />
    <input ref={bar.input} type="search" className="conversation-search-input klide-bare-filter" aria-label={`Find in ${what}`} placeholder={`Find in ${what}…`} value={query}
      onChange={event => onQuery(event.target.value)}
      onKeyDown={event => {
        if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); onGo(event.shiftKey ? selected - 1 : selected + 1); }
      }} />
    <span role="status" className="conversation-search-count" style={{ color: "var(--fg-subtle)", fontSize: "var(--fs-xs)", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
      {pending ? "…" : count ? `${selected + 1} / ${count}` : query.trim() ? "No matches" : ""}
    </span>
    <div style={{ display: "flex", alignItems: "center", flexShrink: 0, gap: 2, marginLeft: "auto" }}>
      <Tooltip label="Previous match"><button type="button" className="conversation-search-action" style={actionStyle} aria-label="Previous match" disabled={still} onClick={() => onGo(selected - 1)}><ChevronIcon size={14} open /></button></Tooltip>
      <Tooltip label="Next match"><button type="button" className="conversation-search-action" style={actionStyle} aria-label="Next match" disabled={still} onClick={() => onGo(selected + 1)}><ChevronIcon size={14} /></button></Tooltip>
      {children}
      <Tooltip label="Close search"><button type="button" className="conversation-search-action" style={actionStyle} aria-label={`Close ${what} search`} onClick={bar.dismiss}><CloseIcon size={14} /></button></Tooltip>
    </div>
    </div>
  </div>;
}
