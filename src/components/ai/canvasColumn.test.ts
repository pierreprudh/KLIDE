import { describe, expect, it } from "vitest";

import { columnGeometry, fitsColumn, showsVisuals, COLUMN_MAX, COLUMN_MIN } from "./canvasColumn";

const roomy = { planSlot: "none", resultUp: false, hidden: false, canvasWidth: 1210 } as const;

describe("canvas column geometry", () => {
  it("gives the canvas back when there is nothing in the corner", () => {
    const g = columnGeometry(roomy);
    expect(g.cardsUp).toBe(false);
    expect(g.marksUp).toBe(false);
    expect(g.inset).toBe(0);
    expect(g.showClose).toBe(false);
  });

  it("reserves space for a watcher alone and keeps its reopen mark when folded", () => {
    const open = columnGeometry({ ...roomy, observerUp: true });
    expect(open.cardsUp).toBe(true);
    expect(open.inset).toBe(COLUMN_MAX + 36);
    expect(open.showClose).toBe(true);
    const folded = columnGeometry({ ...roomy, observerUp: true, hidden: true });
    expect(folded.planFolded).toBe(true);
    expect(folded.marksUp).toBe(true);
    expect(folded.inset).toBe(76);
    expect(columnGeometry({ ...roomy, observerUp: false }).inset).toBe(0);
  });

  it("keeps a Mission in the side column and leaves a reopen control when folded", () => {
    const open = columnGeometry({ ...roomy, missionUp: true });
    expect(open.cardsUp).toBe(true);
    expect(open.width).toBe(280);
    expect(open.inset).toBe(316);
    const folded = columnGeometry({ ...roomy, missionUp: true, hidden: true });
    expect(folded.marksUp).toBe(true);
    expect(folded.inset).toBe(76);
  });

  // The preview's mark comes and goes with the app, so on its own it must not
  // push the text about: 64px beside 760px of prose is free from 888px.
  it("moves the text for the preview's mark only where the text would reach it", () => {
    const at = (canvasWidth: number) => columnGeometry({ ...roomy, previewMark: true, canvasWidth }).inset;
    expect(at(1210)).toBe(0);
    expect(at(888)).toBe(0);
    expect(at(870)).toBe(18);
    expect(at(600)).toBe(44);
    expect(at(0)).toBe(0);
    // Beside another mark or a card, their own room is enough.
    expect(columnGeometry({ ...roomy, previewMark: true, planSlot: "mark" }).inset).toBe(76);
    expect(columnGeometry({ ...roomy, previewMark: true, planSlot: "card" }).inset).toBe(COLUMN_MAX + 36);
    expect(columnGeometry({ ...roomy, previewMark: true }).showClose).toBe(false);
  });

  it("gives the pull request's mark the same room, and more to the two of them", () => {
    const at = (canvasWidth: number, previewMark: boolean) => columnGeometry({ ...roomy, previewMark, pullRequestMark: true, canvasWidth }).inset;
    expect([at(1210, false), at(870, false), at(600, false)]).toEqual([0, 18, 44]);
    expect([at(1210, true), at(870, true), at(600, true)]).toEqual([0, 80, 80]);
  });

  it("says when its cards and the prose fit side by side", () => {
    expect(fitsColumn(828)).toBe(true);
    expect(fitsColumn(827)).toBe(false);
    expect(fitsColumn(0)).toBe(true);
  });

  it("takes the column's width for a card", () => {
    const g = columnGeometry({ ...roomy, planSlot: "card" });
    expect(g.cardsUp).toBe(true);
    expect(g.inset).toBe(COLUMN_MAX + 36);
    expect(g.showClose).toBe(true);
  });

  // The bug this module exists for: closing the plan left the column's own
  // close button standing in a corner that had nothing left to close, and the
  // mark the plan folded to had no lane, so prose ran under it.
  it("keeps a lane for a folded plan's mark and hides the close with it", () => {
    const g = columnGeometry({ ...roomy, planSlot: "mark" });
    expect(g.cardsUp).toBe(false);
    expect(g.marksUp).toBe(true);
    expect(g.inset).toBe(76);
    expect(g.showClose).toBe(false);
  });

  it("keeps that lane when the reader closes the column on cards", () => {
    const g = columnGeometry({ ...roomy, planSlot: "card", resultUp: true, hidden: true });
    expect(g.cardsUp).toBe(false);
    expect(g.marksUp).toBe(true);
    expect(g.inset).toBe(76);
    expect(g.planFolded).toBe(true);
  });

  // "On sidepanel open, each should be full width and when closed only icons."
  // The switch is the column's state, not each card's: a result on its own
  // opens the column as a window, and closing the column turns it into a mark.
  it("gives a result the column's width while the column is open", () => {
    const g = columnGeometry({ ...roomy, resultUp: true });
    expect(g.cardsUp).toBe(true);
    expect(g.inset).toBe(COLUMN_MAX + 36);
    expect(g.showClose).toBe(true);
    expect(g.planFolded).toBe(false);
  });
  it("folds a result to its mark when the column is closed", () => {
    const g = columnGeometry({ ...roomy, resultUp: true, hidden: true });
    expect(g.cardsUp).toBe(false);
    expect(g.marksUp).toBe(true);
    expect(g.inset).toBe(76);
    expect(g.showClose).toBe(false);
    expect(g.planFolded).toBe(true);
  });
  it("asks for nothing when a closed column has nothing to mark", () => {
    expect(columnGeometry({ ...roomy, hidden: true }).inset).toBe(0);
  });

  // The column narrows with the canvas, but its entries never become a
  // compacted line: open is a window at whatever width is left, folded is a
  // mark, and there is no third state in between.
  it("shrinks with the canvas, down to its floor", () => {
    expect(columnGeometry({ ...roomy, canvasWidth: 900 }).width).toBe(304);
    expect(columnGeometry({ ...roomy, canvasWidth: 700 }).width).toBe(COLUMN_MIN);
    expect(columnGeometry({ ...roomy, canvasWidth: 400 }).width).toBe(COLUMN_MIN);
  });

  it("assumes the roomy case before the canvas has been measured", () => {
    expect(columnGeometry({ ...roomy, canvasWidth: 0 }).width).toBe(COLUMN_MAX);
  });

  it("holds the column open for a drawing, and keeps its mark when closed", () => {
    const up = columnGeometry({ ...roomy, visualUp: true });
    expect(up.cardsUp).toBe(true);
    expect(up.inset).toBe(COLUMN_MAX + 36);
    const closed = columnGeometry({ ...roomy, visualUp: true, hidden: true });
    expect(closed.cardsUp).toBe(false);
    expect(closed.marksUp).toBe(true);
    expect(closed.inset).toBe(76);
  });

  it("shows the visuals again only where the column has its full width", () => {
    expect(showsVisuals(0)).toBe(true);
    expect(showsVisuals(560 + 36 + COLUMN_MAX)).toBe(true);
    expect(showsVisuals(560 + 36 + COLUMN_MAX - 1)).toBe(false);
  });
});
