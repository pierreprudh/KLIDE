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

/** The column's own buttons (its toggle, and the app preview's). They stand in
 *  the tab strip; in a split each half keeps its own in its corner, and the
 *  text starts below them where it would reach them. */
const CONTROL = 30;
const CONTROL_ROOM = 12 + 16;
const PROSE_WIDTH = 760;
export const CONTROL_BAND = 34;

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
  /** Buttons standing in this canvas' corner; 0 while the tab strip has them. */
  controls?: number;
  /** No room beside the prose: the cards open over it, as a pop-up. */
  over?: boolean;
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
  /** What the corner's buttons need at the right of the canvas. */
  lane: number;
  /** The text would reach those buttons, so it starts below them. */
  band: boolean;
  /** What the conversation gives up on its right. */
  inset: number;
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

export function columnGeometry({ planSlot, resultUp, visualUp = false, observerUp = false, missionUp = false, controls = 0, over = false, hidden, canvasWidth }: ColumnInput): ColumnGeometry {
  const closed = hidden;
  const maxWidth = missionUp && planSlot === "none" && !resultUp && !visualUp && !observerUp ? 280 : COLUMN_MAX;
  const width = canvasWidth === 0
    ? maxWidth
    : over ? Math.min(maxWidth, canvasWidth - 24)
    : Math.max(COLUMN_MIN, Math.min(maxWidth, canvasWidth - PROSE_MIN - COLUMN_MARGINS));

  // Open, every entry in the column is a full-width window; closed, every one
  // is its mark. So the column is "open" whenever it holds anything the reader
  // has not folded away, and the corner keeps the marks either way — a
  // finished run never vanishes from the top right.
  const cardsUp = !closed && (planSlot === "card" || resultUp || visualUp || observerUp || missionUp);
  const beside = cardsUp && !over;
  const lane = beside || controls === 0 ? 0 : controls * CONTROL + CONTROL_ROOM;

  return {
    width,
    cardsUp,
    lane,
    band: lane > 0 && canvasWidth > 0 && canvasWidth < PROSE_WIDTH + 2 * lane,
    inset: beside ? width + COLUMN_MARGINS : 0,
    planFolded: closed,
  };
}
