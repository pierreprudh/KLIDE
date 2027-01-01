// Find (⌘F) in the pull request on screen. Its page is searched as it is drawn,
// folded sections included. The diff is searched in its lines: a long one is
// drawn only in part, and a match further down opens the rest.
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { findText, markMatch, placesOf } from "../../findText";
import { Z } from "../../zLayers";
import type { DiffBlock, DiffReveal } from "../diffView";
import { FindBar, type useFindBar } from "../FindBar";

/** Typed and pressed things are not the page's words; the facts' own links are. */
const NOT_TEXT = "script, style, textarea, .klide-button, [inert]";
/** The match keeps this much above it: a file's header sticks there. */
const ABOVE = 56, BELOW = 24;

/** Each match in a diff: its row, and which one it is on that row. */
export function findInDiff(blocks: readonly DiffBlock[], query: string): { row: number; nth: number }[] {
  return blocks.flatMap((block, row) =>
    placesOf(block.kind === "file" ? block.path : block.kind === "hunk" ? block.text : block.code, query).map((_, nth) => ({ row, nth })));
}

export function PrFind({ bar, view, page, diff, blocks, reading, onRow }: {
  bar: ReturnType<typeof useFindBar>;
  view: "overview" | "changes";
  /** The two scrollers. */
  page: RefObject<HTMLDivElement | null>;
  diff: RefObject<HTMLDivElement | null>;
  blocks: DiffBlock[] | null;
  /** The diff is on its way. */
  reading: boolean;
  /** Have the diff draw this row, whatever hides it. */
  onRow: (reveal: DiffReveal) => void;
}) {
  const { open, present } = bar;
  const [query, setQuery] = useState("");
  const typed = useDeferredValue(query), words = typed.trim();
  const [selection, setSelection] = useState(0);
  const inPage = view === "overview";

  const rows = useMemo(() => present && !inPage && blocks && words ? findInDiff(blocks, words) : [], [present, inPage, blocks, words]);
  const [onPage, setOnPage] = useState(0);
  useLayoutEffect(() => {
    const root = page.current;
    if (!present || !inPage || !root) return;
    const count = () => setOnPage(findText(root, words, NOT_TEXT).count);
    count();
    // GitHub is read again now and then, and the checks fold out.
    const changed = new MutationObserver(count);
    changed.observe(root, { childList: true, characterData: true, subtree: true });
    return () => changed.disconnect();
  }, [present, inPage, page, words]);
  const count = inPage ? onPage : rows.length;
  const selected = Math.min(selection, Math.max(0, count - 1));

  const [target, setTarget] = useState<{ view: typeof view; nth: number; words: string; row?: number } | null>(null);
  const show = (at: number) => {
    setSelection(at);
    const row = inPage ? undefined : rows[at];
    if (row) onRow({ row: row.row });
    setTarget(inPage ? { view, nth: at, words } : row ? { view, words, ...row } : null);
  };
  const first = useRef(show);
  first.current = show;
  const arrived = !!blocks;
  useEffect(() => {
    if (open && words) first.current(0);
    else setTarget(null);
    // New words, or the other half of the pull request: start at its first match.
    // What GitHub changes meanwhile never moves the reader.
  }, [open, words, view, arrived]);

  useLayoutEffect(() => {
    const scroller = (target?.view === "overview" ? page : diff).current;
    if (!target || target.view !== view || !scroller) return;
    let unmark: (() => void) | undefined;
    // A frame later, so a row the diff had folded is there.
    const frame = requestAnimationFrame(() => {
      const root = target.row === undefined ? scroller : scroller.querySelector<HTMLElement>(`[data-diff-row="${target.row}"]`);
      const range = root ? findText(root, target.words, NOT_TEXT).range(target.nth) : undefined;
      if (!range) return;
      bringIntoView(range, scroller);
      unmark = markMatch(scroller, range, Z.dock + 1);
    });
    return () => { cancelAnimationFrame(frame); unmark?.(); };
  }, [target, view, page, diff]);

  if (!present) return null;
  const pending = query !== typed || (!inPage && reading);
  return <FindBar bar={bar} label="Search this pull request" what="pull request" query={query} count={count} selected={selected} pending={pending}
    onQuery={next => { setQuery(next); setSelection(0); }}
    onGo={to => { if (open && count && !pending) show((to + count) % count); }}
    style={{ top: 44, right: 12, maxWidth: "calc(100% - 24px)" }} />;
}

/** Unfold what holds it, then move only as far as it takes. */
function bringIntoView(range: Range, scroller: HTMLElement) {
  const from = range.startContainer.parentElement;
  for (let up = from; up && up !== scroller; up = up.parentElement) if (up instanceof HTMLDetailsElement) up.open = true;
  for (let up = from; up && up !== scroller; up = up.parentElement) {
    if (up.scrollWidth <= up.clientWidth || getComputedStyle(up).overflowX === "visible") continue;
    const match = range.getBoundingClientRect(), box = up.getBoundingClientRect();
    if (match.left < box.left || match.right > box.right) up.scrollLeft += match.left - box.left - box.width / 3;
  }
  const match = range.getBoundingClientRect(), box = scroller.getBoundingClientRect();
  if (match.top < box.top + ABOVE || match.bottom > box.bottom - BELOW) scroller.scrollTop += match.top - box.top - box.height / 3;
}
