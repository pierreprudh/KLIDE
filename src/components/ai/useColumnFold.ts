import { useEffect, useState } from "react";

/** How long each side plays its exit before the other takes the corner.
 *  The curves are in islandColumn.css. */
export const CARDS_OUT_MS = 180;
export const MARKS_OUT_MS = 90;

export type ColumnFold = {
  /** What the column renders: marks when true, cards when false. */
  folded: boolean;
  /** Who is on the way out, while the exit plays. */
  leaving?: "cards" | "marks";
};

/** The column's cards and marks trade places with a handoff, not a swap.
 *  `hidden` is what the reader asked for; `folded` follows once the exit has
 *  played. Asking again mid-exit turns it around. */
export function useColumnFold(hidden: boolean): ColumnFold {
  const [folded, setFolded] = useState(hidden);
  useEffect(() => {
    if (hidden === folded) return;
    const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = setTimeout(() => setFolded(hidden), still ? 0 : hidden ? CARDS_OUT_MS : MARKS_OUT_MS);
    return () => clearTimeout(timer);
  }, [hidden, folded]);
  return { folded, leaving: hidden === folded ? undefined : hidden ? "cards" : "marks" };
}
