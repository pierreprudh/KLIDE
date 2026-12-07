// A conversation switch, handed from the click to the chat that renders it —
// a Workspace strip tab (sideways), a rail row (up or down), anything else
// that opens a conversation in place of the one on screen.
//
// The switch itself is instant — no snapshot morph, so input is never held.
// What you see is a push: at the click the outgoing conversation is copied
// (a plain DOM clone of what is on screen, ~1 ms), and when the new one
// commits the copy slides away and softens while the new conversation slides
// in from the side its tab sits on. Transform, opacity and blur only — the
// compositor runs it while the page stays live.

export type TabSwitchDirection = "left" | "right" | "up" | "down";

type Pending = {
  direction: TabSwitchDirection;
  at: number;
  ghost: HTMLElement | null;
  scrollTop: number;
};

let pending: Pending | null = null;

const EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const DURATION = 460;
const SHIFT = 56;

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

/** At the click: remember the direction and copy the conversation leaving. */
export function noteTabSwitch(direction: TabSwitchDirection, leaving: HTMLElement | null): void {
  let ghost: HTMLElement | null = null;
  if (leaving && !reduceMotion()) {
    ghost = leaving.cloneNode(true) as HTMLElement;
    ghost.removeAttribute("data-transcript-scroller");
    ghost.removeAttribute("data-conversation-id");
    ghost.removeAttribute("id");
    ghost.setAttribute("aria-hidden", "true");
    ghost.inert = true;
  }
  pending = { direction, at: performance.now(), ghost, scrollTop: leaving?.scrollTop ?? 0 };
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
    if (getComputedStyle(host).position === "static") host.style.position = "relative";
    Object.assign(ghost.style, {
      position: "absolute",
      left: `${entering.offsetLeft}px`,
      top: `${entering.offsetTop}px`,
      width: `${entering.offsetWidth}px`,
      height: `${entering.offsetHeight}px`,
      overflow: "hidden",
      pointerEvents: "none",
      zIndex: "0",
      willChange: "transform, opacity, filter",
    });
    host.insertBefore(ghost, entering);
    ghost.scrollTop = next.scrollTop;
    ghost
      .animate(
        [
          { opacity: 1, transform: `translate${axis}(0) scale(1)`, filter: "blur(0px)" },
          { opacity: 0, transform: `translate${axis}(${-dir * shift * 0.6}px) scale(0.985)`, filter: "blur(6px)" },
        ],
        { duration: DURATION * 0.7, easing: EASE, fill: "forwards" },
      )
      .finished.catch(() => undefined)
      .finally(() => ghost.remove());
  }

  entering.animate(
    [
      { opacity: 0, transform: `translate${axis}(${dir * shift}px) scale(0.985)`, filter: "blur(6px)" },
      { opacity: 1, transform: `translate${axis}(0) scale(1)`, filter: "blur(0px)" },
    ],
    { duration: DURATION, easing: EASE },
  );
}
