// The preview and the conversation card share the window, so they move as one:
// on the rail's own clock and curve (--rail-fold), and only when something was
// opened, closed or resized by a click. A dragged edge, a resized window and a
// folding rail place both directly, or they would trail behind the pointer.

let timer = 0;
let frame = 0;
/** When the move under way began, on the clock transitions use. */
let since = 0;

/** Let the next change glide. `width` also moves the pane's own edge. */
export function glidePreview(what: "card" | "width" = "card") {
  const root = document.documentElement;
  root.dataset.previewGlide = what;
  since = Number(document.timeline.currentTime);
  window.clearTimeout(timer);
  timer = window.setTimeout(() => { delete root.dataset.previewGlide; }, 480);
  alignPreview();
}

/** One start for everything in this move: the card, the strip and the pane change
 *  in different renders, and a frame between them shows as a gap that breathes.
 *  What an earlier move left running keeps its own. */
export function alignPreview() {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    const moving = [...document.querySelectorAll(".klide-focus-shell > :is(.klide-focus-main, .klide-ws-strip), .klide-preview-pane")]
      .flatMap(el => el.getAnimations?.() ?? [])
      .filter(a => a instanceof CSSTransition && ["margin-right", "transform", "width"].includes(a.transitionProperty))
      .filter(a => a.startTime === null || Number(a.startTime) >= since);
    const starts = moving.flatMap(a => typeof a.startTime === "number" ? [a.startTime] : []);
    const start = starts.length ? Math.min(...starts) : document.timeline.currentTime;
    for (const a of moving) a.startTime = start;
  });
}
