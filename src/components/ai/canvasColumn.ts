// The Focus canvas' right-hand column, as a rule rather than a render.
//
// Several things can sit there — the plan, a run's result, the visuals the
// latest answer drew — and each can be a *card* (a window) or a *mark* (the pill a
// folded one leaves behind). Mixing those two up is what put a close button in
// an empty corner and let a folded plan's mark sit over the prose: the column
// knew whether the plan was "visible", which answers neither question.
//
// So the geometry is decided here, in one place, from what each slot is
// actually showing.

import type { TodoStripSlot } from "../TodoStrip";

/** The column's own width range. Narrower than this and it is a corner. */
export const COLUMN_MAX = 320;
export const COLUMN_MIN = 232;

/** Prose keeps at least this much before the column takes any of the canvas. */
const PROSE_MIN = 560;

/** The column's margins, left and right of it (18px each). */
const COLUMN_MARGINS = 36;

/** A folded corner still needs a lane of its own, or marks sit over the text. */
const MARK_LANE = 76;

/** What the preview's mark needs beside the prose. It comes and goes with the
 *  app, so it moves the text only where the text would reach it. */
const PREVIEW_ROOM = 64;
const PROSE_WIDTH = 760;
const PROSE_GUTTER = 20;
/** The pull request's mark stands beside the preview's, as wide. */
const SECOND_MARK = 36;
function previewLane(canvasWidth: number, both: boolean): number {
  if (canvasWidth === 0) return 0;
  const room = PREVIEW_ROOM + (both ? SECOND_MARK : 0);
  return Math.max(0, Math.min(room - PROSE_GUTTER, PROSE_WIDTH + 2 * room - canvasWidth));
}

export type ColumnInput = {
  /** What the plan is showing (TodoStrip reports it). */
  planSlot: TodoStripSlot;
  /** Whether a reviewable result the reader has not dismissed exists. What it
   *  *looks* like is the column's business, not its own: open, every entry is
   *  a full-width window; closed, every entry is its mark. */
  resultUp: boolean;
  /** The latest answer drew something — a diagram, a page — shown here again
   *  beside the prose that holds it. Absent in older callers: nothing drawn.
   *  The caller gates it on `showsVisuals`: a narrow canvas keeps the drawing
   *  in the chat alone. */
  visualUp?: boolean;
  /** A conversation-owned GitHub observer remains reachable as chat scrolls. */
  observerUp?: boolean;
  missionUp?: boolean;
  /** The project's app is running and its preview is closed. This is always a
   *  mark: open, the preview is a card of its own beside the conversation. */
  previewMark?: boolean;
  /** The conversation has an open pull request that is not on screen. */
  pullRequestMark?: boolean;
  /** The reader closed the column. */
  hidden: boolean;
  /** Measured canvas width; 0 means "not measured yet", so assume roomy. */
  canvasWidth: number;
};

export type ColumnGeometry = {
  /** Column width in px — a share of the canvas, clamped to its range. */
  width: number;
  /** A window is up: the column takes its full width. */
  cardsUp: boolean;
  /** Only marks are up: the column takes a lane, not a panel. */
  marksUp: boolean;
  /** What the conversation gives up on its right. */
  inset: number;
  /** Whether to draw the column's close control. It belongs to cards: with
   *  nothing but marks left there is nothing for it to close. */
  showClose: boolean;
  /** Whether the entries render folded to their marks (plan and result alike). */
  planFolded: boolean;
};

/** Whether the canvas is wide enough for the visuals to be shown again in the
 *  column. The drawing is already in the chat; the island is a second look at
 *  it, and a second look at a third of its size on a corner-width column is
 *  noise. So it appears only where the column has its full width — the plan
 *  and the result keep the corner regardless. Unmeasured (0) means roomy. */
export function showsVisuals(canvasWidth: number): boolean {
  return canvasWidth === 0 || canvasWidth - PROSE_MIN - COLUMN_MARGINS >= COLUMN_MAX;
}

/** Whether the column's cards and readable prose fit side by side in a canvas
 *  this wide. The app preview asks before it shares the canvas with them. */
export function fitsColumn(canvasWidth: number): boolean {
  return canvasWidth === 0 || canvasWidth >= PROSE_MIN + COLUMN_MIN + COLUMN_MARGINS;
}

export function columnGeometry({ planSlot, resultUp, visualUp = false, observerUp = false, missionUp = false, previewMark = false, pullRequestMark = false, hidden, canvasWidth }: ColumnInput): ColumnGeometry {
  const closed = hidden;
  const maxWidth = missionUp && planSlot === "none" && !resultUp && !visualUp && !observerUp ? 280 : COLUMN_MAX;
  const width = canvasWidth === 0
    ? maxWidth
    : Math.max(COLUMN_MIN, Math.min(maxWidth, canvasWidth - PROSE_MIN - COLUMN_MARGINS));

  // Open, every entry in the column is a full-width window; closed, every one
  // is its mark. So the column is "open" whenever it holds anything the reader
  // has not folded away, and the corner keeps the marks either way — a
  // finished run never vanishes from the top right.
  const cardsUp = !closed && (planSlot === "card" || resultUp || visualUp || observerUp || missionUp);
  const marksUp = !cardsUp && (planSlot !== "none" || resultUp || visualUp || observerUp || missionUp);

  return {
    width,
    cardsUp,
    marksUp,
    inset: cardsUp ? width + COLUMN_MARGINS : marksUp ? MARK_LANE : previewMark || pullRequestMark ? previewLane(canvasWidth, previewMark && pullRequestMark) : 0,
    showClose: cardsUp,
    planFolded: closed,
  };
}
