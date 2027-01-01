import { useEffect, useState } from "react";

/** How long the panel plays its exit before it is gone (islandColumn.css). */
export const PANEL_OUT_MS = 180;

/** `hidden` is what the reader asked for; `folded` follows once the exit has
 *  played. Asking again mid-exit turns it around. */
export function useColumnFold(hidden: boolean): { folded: boolean; leaving: boolean } {
  const [gone, setGone] = useState(hidden);
  if (!hidden && gone) setGone(false);
  useEffect(() => {
    if (!hidden || gone) return;
    const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = setTimeout(() => setGone(true), still ? 0 : PANEL_OUT_MS);
    return () => clearTimeout(timer);
  }, [hidden, gone]);
  return { folded: hidden && gone, leaving: hidden && !gone };
}
