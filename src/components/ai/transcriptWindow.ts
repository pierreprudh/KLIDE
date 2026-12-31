import type { Msg } from "./types";

export const TRANSCRIPT_WINDOW_TURNS = 24;
export const TRANSCRIPT_PAGE_TURNS = 16;

export function isExchangeBoundary(message: Msg): boolean {
  return message.role === "user" ? message.queueState !== "queued"
    : message.role === "system" && (!!message.observer || !!message.workerReport);
}

/** Start on an exchange boundary, keeping tool calls and their results together.
 * Queued prompts do not push the answer still running out of the window. */
export function transcriptWindowStart(
  messages: readonly Msg[],
  turns = TRANSCRIPT_WINDOW_TURNS,
  before = messages.length,
): number {
  let remaining = turns;
  for (let i = Math.min(before, messages.length) - 1; i >= 0; i--) {
    const message = messages[i];
    if (isExchangeBoundary(message) && --remaining === 0) return i;
  }
  return 0;
}

/** Lines that fill a tall window with some to spare. */
const TAIL_LINES = 90;
const LINE_CHARS = 90;

/** Tool rows count for nothing, as they are folded into one line. */
function linesOf(message: Msg): number {
  if (message.role !== "user" && message.role !== "assistant") return 0;
  return message.content.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / LINE_CHARS)), 0);
}

/** Where the end of a thread starts: the last exchanges, as many as fill the
 * screen, and never past `from`, where the window itself starts. */
export function transcriptTailStart(messages: readonly Msg[], from: number): number {
  let lines = 0;
  for (let i = messages.length - 1; i > from; i--) {
    lines += linesOf(messages[i]);
    if (lines >= TAIL_LINES && isExchangeBoundary(messages[i])) return i;
  }
  return from;
}

/** What fills the screen from a message `at` in the middle of a thread, within
 * the part of it that is drawn. */
export function transcriptScreen(messages: readonly Msg[], at: number, from: number, to: number): { start: number; end: number } {
  let start = Math.min(at, to);
  while (start > from && !isExchangeBoundary(messages[start])) start--;
  let lines = 0;
  for (let i = at; i < to; i++) {
    if (i > at && lines >= TAIL_LINES && isExchangeBoundary(messages[i])) return { start, end: i };
    lines += linesOf(messages[i]);
  }
  return { start, end: to };
}

/** Exclusive end of a forward page; queued prompts remain with their answer. */
export function transcriptWindowEnd(messages: readonly Msg[], start: number, turns = TRANSCRIPT_WINDOW_TURNS): number {
  let remaining = turns;
  for (let i = start + 1; i < messages.length; i++) {
    if (isExchangeBoundary(messages[i]) && --remaining === 0) return i;
  }
  return messages.length;
}
