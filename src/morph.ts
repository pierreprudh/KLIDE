import { flushSync } from "react-dom";

/**
 * One layout change, animated as a morph.
 *
 * The browser's View Transitions API snapshots the page, runs the change, and
 * animates every element carrying a `view-transition-name` from where it was
 * to where it landed — the sidebar giving up its project card, a strip group
 * growing around its conversations, the current conversation's tab sliding to
 * the one you picked. `flushSync` makes React commit inside the callback, so
 * the "after" snapshot is the new layout rather than the old one.
 *
 * The curve and timing live in tokens.css (`::view-transition-*`), one place,
 * so every morph in the app moves alike. Without the API (an older WebKit) or
 * with Reduce Motion on, the change simply happens.
 */
export function morph(change: () => void): void {
  const doc = document as Document & {
    startViewTransition?: (update: () => void) => unknown;
  };
  const reduce =
    typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!doc.startViewTransition || reduce) {
    change();
    return;
  }
  doc.startViewTransition(() => flushSync(change));
}
