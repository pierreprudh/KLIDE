// The preview and the conversation card share the window, so they move as one:
// on the rail's own clock and curve (--rail-fold), and only when something was
// opened, closed or resized by a click. A dragged edge, a resized window and a
// folding rail place both directly, or they would trail behind the pointer.

let timer = 0;

/** Let the next change glide. `width` also moves the pane's own edge. */
export function glidePreview(what: "card" | "width" = "card") {
  const root = document.documentElement;
  root.dataset.previewGlide = what;
  window.clearTimeout(timer);
  timer = window.setTimeout(() => { delete root.dataset.previewGlide; }, 480);
}
