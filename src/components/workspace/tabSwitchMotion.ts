// A strip tab switch, handed from the click to the chat that renders it.
//
// The switch itself is instant (no snapshot morph, so input is never held);
// the incoming conversation then eases in from the side the tab sits on —
// a transform + opacity animation the compositor runs while the page stays
// live. The strip notes the direction; the panel whose conversation changes
// next takes it, once, within a short window so a later unrelated load never
// replays it.

export type TabSwitchDirection = "left" | "right";

let pending: { direction: TabSwitchDirection; at: number } | null = null;

export function noteTabSwitch(direction: TabSwitchDirection): void {
  pending = { direction, at: performance.now() };
}

export function takeTabSwitch(): TabSwitchDirection | null {
  const next = pending;
  pending = null;
  return next && performance.now() - next.at < 400 ? next.direction : null;
}

/** Ease `el` in from the side the tab sits on. */
export function playTabSwitch(el: HTMLElement, direction: TabSwitchDirection): void {
  if (typeof el.animate !== "function") return;
  if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const from = direction === "right" ? 18 : -18;
  el.animate(
    [
      { opacity: 0, transform: `translateX(${from}px)` },
      { opacity: 1, transform: "translateX(0)" },
    ],
    { duration: 320, easing: "cubic-bezier(0.32, 0.72, 0, 1)" },
  );
}
