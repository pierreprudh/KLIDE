// Finding words in what is on screen, and marking the one you are at. It reads
// the text nodes React owns and never changes them: the mark is a CSS highlight.

/** Where a query stands in a text: literal, and blind to capitals. */
export function placesOf(text: string, query: string): { at: number; length: number }[] {
  if (!query) return [];
  const words = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  return Array.from(text.matchAll(words), found => ({ at: found.index, length: found[0].length }));
}

/** Two of these hold two texts: a word never runs from one into the next. */
const BLOCK = "p, li, h1, h2, h3, h4, h5, h6, td, th, pre, summary, blockquote, section, header, div";

/** Every match under `root`, with a range made only for the one asked for. */
export function findText(root: HTMLElement, query: string, skip = "script, style, button, [inert]"): { count: number; range: (nth: number) => Range | undefined } {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: node => node.parentElement && !node.parentElement.closest(skip) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
  });
  const pieces: { node: Text; at: number }[] = [];
  let text = "", block: Element | null = null;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const home = node.parentElement!.closest(BLOCK);
    if (block && home !== block) text += "\n";
    block = home;
    pieces.push({ node, at: text.length });
    text += node.data;
  }
  const places = placesOf(text, query);
  return {
    count: places.length,
    range(nth) {
      const place = places[nth];
      const first = place && pieces.find(p => p.at + p.node.length > place.at);
      const last = place && pieces.find(p => p.at + p.node.length >= place.at + place.length);
      if (!first || !last) return undefined;
      const range = document.createRange();
      range.setStart(first.node, place.at - first.at);
      range.setEnd(last.node, place.at + place.length - last.at);
      return range;
    },
  };
}

// Each panel marks its own match, so closing one cannot clear another's.
const marks = new Set<Range>();
type Registry = { set: (name: string, value: unknown) => void; delete: (name: string) => void };
function publish(): boolean {
  const registry = (globalThis.CSS as (typeof CSS & { highlights?: Registry }) | undefined)?.highlights;
  const HighlightClass = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!registry || !HighlightClass) return false;
  if (marks.size) registry.set("klide-conversation-match", new HighlightClass(...marks));
  else registry.delete("klide-conversation-match");
  return true;
}

/** Mark a match inside `panel`, its scroller, until the returned function runs. */
export function markMatch(panel: HTMLElement, range: Range, zIndex = 100): () => void {
  marks.add(range);
  const painted = publish();
  const clear = () => { marks.delete(range); publish(); };
  if (painted) return clear;
  // Older WebKit has the range's place but no highlights: paint above the text.
  const overlay = document.createElement("div");
  overlay.setAttribute("aria-hidden", "true");
  overlay.className = "conversation-match-overlay";
  Object.assign(overlay.style, { position: "fixed", inset: "0", pointerEvents: "none", zIndex: String(zIndex) });
  document.body.append(overlay);
  const draw = () => {
    overlay.replaceChildren();
    const clip = panel.getBoundingClientRect();
    for (const rect of Array.from(range.getClientRects())) {
      const left = Math.max(rect.left, clip.left), top = Math.max(rect.top, clip.top);
      const right = Math.min(rect.right, clip.right), bottom = Math.min(rect.bottom, clip.bottom);
      if (right <= left || bottom <= top) continue;
      const mark = document.createElement("div");
      Object.assign(mark.style, { position: "fixed", left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px`, background: getComputedStyle(panel).getPropertyValue("--accent-soft"), borderRadius: "2px" });
      overlay.append(mark);
    }
  };
  panel.addEventListener("scroll", draw, { passive: true });
  window.addEventListener("resize", draw);
  const resized = new ResizeObserver(draw);
  resized.observe(panel);
  draw();
  return () => {
    clear();
    panel.removeEventListener("scroll", draw);
    window.removeEventListener("resize", draw);
    resized.disconnect();
    overlay.remove();
  };
}
