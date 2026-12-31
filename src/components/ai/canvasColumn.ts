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

/** Folded, the corner is one row of bare icons: 30px circles that overlap by
 *  6px (islandColumn.css). A result's mark stacks up to three documents, 11px
 *  each, then says how many more. Beside the row, the column's margin and some
 *  air before the text. */
const MARK = 30;
const MARK_STEP = 24;
const DOCUMENT_STEP = 11;
const DOCUMENTS_MORE = 26;
const MARK_ROOM = 18 + 16;
const PROSE_WIDTH = 760;

/** What the row takes from the top of the conversation where the text would
 *  reach it: the text starts below the icons and fades out before them. */
export const MARK_BAND = 34;
/** How far the column stands from the top; in a band, level with the address
 *  bar of the app preview, which is what usually makes the canvas narrow. */
export const COLUMN_TOP = 16;
export const BAND_TOP = 7;

export type ColumnInput = {
  /** What the plan is showing (TodoStrip reports it). */
  planSlot: TodoStripSlot;
  /** Whether a reviewable result the reader has not dismissed exists. What it
   *  *looks* like is the column's business, not its own: open, every entry is
   *  a full-width window; closed, every entry is its mark. */
  resultUp: boolean;
  /** How many documents the result holds; its mark is a stack of them. */
  resultDocuments?: number;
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
  /** Only marks are up: the column takes a corner, not a panel. */
  marksUp: boolean;
  /** What the row of marks needs at the right of the canvas; 0 with cards up. */
  lane: number;
  /** The text would reach that row, so the row gets a band at the top instead
   *  of a lane down the side: it is 30px tall, and a lane as long as the
   *  conversation pushed the text and the message box off centre for it. */
  band: boolean;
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

export function columnGeometry({ planSlot, resultUp, resultDocuments = 0, visualUp = false, observerUp = false, missionUp = false, previewMark = false, hidden, canvasWidth }: ColumnInput): ColumnGeometry {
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

  const marks = [planSlot !== "none", resultUp, visualUp, observerUp, missionUp, previewMark].filter(Boolean).length;
  const lane = cardsUp || marks === 0 ? 0
    : MARK + (marks - 1) * MARK_STEP + (resultUp ? Math.max(0, Math.min(3, resultDocuments) - 1) * DOCUMENT_STEP + (resultDocuments > 3 ? DOCUMENTS_MORE : 0) : 0) + MARK_ROOM;

  return {
    width,
    cardsUp,
    marksUp,
    lane,
    band: lane > 0 && canvasWidth > 0 && canvasWidth < PROSE_WIDTH + 2 * lane,
    inset: cardsUp ? width + COLUMN_MARGINS : 0,
    showClose: cardsUp,
    planFolded: closed,
  };
}
