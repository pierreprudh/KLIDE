// Back and forward across the app: a browser's history, over Klide's own
// places. This file is the pure half — what a place is and how the stack moves;
// `hooks/useNavHistory.ts` binds it to React.

import type { BaseSurface, OverlayView } from "./hooks/useSurface";

/** Somewhere you can go back to. */
export type NavPlace = {
  root: string;
  /** A full-window view (Git, Mission Control…). It hides the canvas, so it is
   *  the whole place: `base` and `conversationId` are only noted. */
  overlay: OverlayView | null;
  base: BaseSurface;
  /** The conversation on the canvas; null is Focus's start stage. */
  conversationId: string | null;
};

export type NavStack = {
  places: NavPlace[];
  index: number;
  /** You stand somewhere the stack does not name (an unsent chat, Settings), so
   *  Back means the last named place, not the one before it. */
  away: boolean;
};

export const EMPTY_NAV: NavStack = { places: [], index: -1, away: true };

const MAX_PLACES = 50;

export function placeKey(place: NavPlace): string {
  if (place.overlay) return `${place.root}\n${place.overlay}`;
  const base = place.base.kind === "grid" ? `grid:${place.base.gridId}` : place.base.kind;
  return `${place.root}\n${base}\n${place.conversationId ?? ""}`;
}

/** You arrived at `place` on your own. Anything ahead is dropped, as in a
 *  browser; null marks a stop the stack cannot return to. */
export function visit(stack: NavStack, place: NavPlace | null): NavStack {
  if (!place) return stack.away ? stack : { ...stack, away: true };
  const here = stack.places[stack.index];
  if (here && placeKey(here) === placeKey(place)) {
    return stack.away ? { ...stack, away: false } : stack;
  }
  const places = [...stack.places.slice(0, stack.index + 1), place].slice(-MAX_PLACES);
  return { places, index: places.length - 1, away: false };
}

/** A step has settled. The app may have landed somewhere slightly else (a
 *  project that opens on another conversation); that is where this stop now
 *  leads, not a new stop that would drop everything ahead. */
export function landed(stack: NavStack, place: NavPlace | null): NavStack {
  const here = stack.places[stack.index];
  if (!place || !here) return visit(stack, place);
  if (placeKey(here) === placeKey(place)) return stack;
  const places = stack.places.slice();
  places[stack.index] = place;
  return { ...stack, places, away: false };
}

/** Where a step lands: the nearest place that way that still exists and is not
 *  where you already are, or null. A deleted conversation is stepped over. */
export function stepTarget(
  stack: NavStack,
  direction: -1 | 1,
  exists: (place: NavPlace) => boolean,
): number | null {
  const from = stack.away && direction === -1 ? stack.index : stack.index + direction;
  const here = stack.away ? undefined : stack.places[stack.index];
  const hereKey = here && placeKey(here);
  for (let i = from; i >= 0 && i < stack.places.length; i += direction) {
    if (placeKey(stack.places[i]) !== hereKey && exists(stack.places[i])) return i;
  }
  return null;
}
