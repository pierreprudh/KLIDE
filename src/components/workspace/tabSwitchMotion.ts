// A conversation switch, handed from the click to the chat that renders it —
// a Workspace strip tab (sideways), a rail row (up or down), anything else
// that opens a conversation in place of the one on screen.
//
// The switch itself is instant — no snapshot morph, so input is never held.
// What you see is a push: at the click the messages on screen are copied (those
// alone, not the thread above them), and when the new conversation commits the
// copy slides away while the new one slides in from the side its tab sits on.
// Transform and opacity only, never a filter: the compositor moves two finished
// pictures and nothing is drawn again while they move.

export type TabSwitchDirection = "left" | "right" | "up" | "down";

type Pending = {
  direction: TabSwitchDirection;
  at: number;
  ghost: HTMLElement | null;
};

let pending: Pending | null = null;

/** How long a switch moves. The strip's tab shape shares it. */
export const SWITCH_MS = 240;
export const SWITCH_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const SHIFT = 40;

function reduceMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** A switch was noted just now (the strip notes its own before the shared
 *  open path would note a default one). */
export function hasPendingTabSwitch(): boolean {
  return pending !== null && performance.now() - pending.at < 50;
}

/** The transcript on screen for a conversation, if one is. */
export function transcriptFor(conversationId: string | null | undefined): HTMLElement | null {
  if (!conversationId) return null;
  return document.querySelector<HTMLElement>(
    `[data-transcript-scroller][data-conversation-id="${CSS.escape(conversationId)}"]`,
  );
}

/** A first child's top margin falls outside its parent in the flow, and inside it
 *  once the parent is pinned, where it would push the text down. */
function dropCollapsedMargins(block: Element, copy: Element, top: number): void {
  let from = block.firstElementChild, to = copy.firstElementChild;
  while (from && to instanceof HTMLElement && Math.abs(from.getBoundingClientRect().top - top) < 0.5) {
    if (parseFloat(getComputedStyle(from).marginTop) > 0) to.style.marginTop = "0";
    from = from.firstElementChild;
    to = to.firstElementChild;
  }
}

/** A copy of what a transcript shows right now: each block in view, pinned where
 *  it stands. Everything is read here, at the click, while the layout is clean. */
function copyOnScreen(transcript: HTMLElement): HTMLElement {
  const view = transcript.getBoundingClientRect();
  const ghost = transcript.cloneNode(false) as HTMLElement;
  for (const name of ["data-transcript-scroller", "data-conversation-id", "id"]) ghost.removeAttribute(name);
  ghost.dataset.leaving = "";
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  Object.assign(ghost.style, {
    position: "absolute",
    left: `${transcript.offsetLeft}px`,
    top: `${transcript.offsetTop}px`,
    width: `${transcript.offsetWidth}px`,
    height: `${transcript.offsetHeight}px`,
    display: "block",
    padding: "0",
    overflow: "hidden",
    pointerEvents: "none",
    zIndex: "0",
  });
  // The page may be zoomed, which rects count and lengths do not.
  const zoom = view.width / transcript.offsetWidth || 1;
  const blocks = [...transcript.children].flatMap((el) =>
    el.querySelector(":scope > [data-conversation-message]") ? [...el.children] : [el]);
  // From the end, where a conversation is usually read.
  for (let i = blocks.length - 1; i >= 0; i--) {
    const box = blocks[i].getBoundingClientRect();
    if (box.height === 0 || box.top >= view.bottom) continue;
    if (box.bottom <= view.top) break;
    const copy = blocks[i].cloneNode(true) as HTMLElement | SVGElement;
    Object.assign(copy.style, {
      position: "absolute",
      margin: "0",
      left: `${(box.left - view.left) / zoom}px`,
      top: `${(box.top - view.top) / zoom}px`,
      width: `${box.width / zoom}px`,
      height: `${box.height / zoom}px`,
    });
    dropCollapsedMargins(blocks[i], copy, box.top);
    ghost.prepend(copy);
  }
  return ghost;
}

/** At the click: remember the direction and copy the conversation leaving. */
export function noteTabSwitch(direction: TabSwitchDirection, leaving: HTMLElement | null): void {
  const ghost = leaving && !reduceMotion() ? copyOnScreen(leaving) : null;
  pending = { direction, at: performance.now(), ghost };
}

/** When the new conversation commits (before paint): play the push. */
export function playTabSwitch(entering: HTMLElement | null): void {
  const next = pending;
  pending = null;
  if (!next || !entering || performance.now() - next.at > 500) return;
  if (reduceMotion() || typeof entering.animate !== "function") return;
  const dir = next.direction === "right" || next.direction === "down" ? 1 : -1;
  const axis = next.direction === "up" || next.direction === "down" ? "Y" : "X";
  // Vertical moves travel less: a list step is a smaller gesture than a tab.
  const shift = axis === "Y" ? SHIFT * 0.5 : SHIFT;

  const host = entering.parentElement;
  if (next.ghost && host) {
    const ghost = next.ghost;
    // A second switch before the first has settled: one copy leaves at a time.
    host.querySelectorAll(":scope > [data-leaving]").forEach((el) => el.remove());
    host.insertBefore(ghost, entering);
    ghost
      .animate(
        [
          { opacity: 1, transform: "none" },
          { opacity: 0, transform: `translate${axis}(${-dir * shift * 0.6}px)` },
        ],
        { duration: SWITCH_MS * 0.6, easing: SWITCH_EASE, fill: "forwards" },
      )
      .finished.catch(() => undefined)
      .finally(() => ghost.remove());
  }

  entering.animate(
    [
      { opacity: 0, transform: `translate${axis}(${dir * shift}px)` },
      { opacity: 1, transform: "none" },
    ],
    { duration: SWITCH_MS, easing: SWITCH_EASE },
  );
}
