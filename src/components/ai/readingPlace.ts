import type { Msg } from "./types";

/** Where a reader left a conversation: the message at the top of the view, how
 *  far above that edge it starts, and the part of the thread that was drawn. */
export type ReadingPlace = {
  message: number;
  offset: number;
  start: number;
  /** Exclusive; null is the end of the thread. */
  end: number | null;
};

/** For as long as the app runs. Not kept at the end of a thread: that is where
 *  a conversation opens anyway. */
const places = new Map<string, ReadingPlace & { seen: string }>();
const KEPT = 100;

/** Changes whenever the thread has something the reader has not seen. */
function seen(messages: readonly Msg[]): string {
  return `${messages.length}:${messages[messages.length - 1]?.content.length ?? 0}`;
}

export function keepReadingPlace(id: string, messages: readonly Msg[], place: ReadingPlace | null): void {
  places.delete(id);
  if (!place) return;
  places.set(id, { ...place, seen: seen(messages) });
  for (const oldest of places.keys()) {
    if (places.size <= KEPT) break;
    places.delete(oldest);
  }
}

/** Null when there is none, or when messages came in since: those are at the end. */
export function readingPlace(id: string, messages: readonly Msg[]): ReadingPlace | null {
  const place = places.get(id);
  if (!place || place.seen !== seen(messages) || place.message >= messages.length) return null;
  const { message, offset, start, end } = place;
  return { message, offset, start, end };
}
