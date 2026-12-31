import { describe, expect, it } from "vitest";

import { columnGeometry, fitsColumn, showsVisuals, COLUMN_MAX, COLUMN_MIN } from "./canvasColumn";

const roomy = { planSlot: "none", resultUp: false, hidden: false, canvasWidth: 1210 } as const;

describe("canvas column geometry", () => {
  it("gives the canvas back when there is nothing in the corner", () => {
    const g = columnGeometry(roomy);
    expect(g.cardsUp).toBe(false);
    expect(g.inset).toBe(0);
  });

  it("reserves space for a watcher alone and gives it back when folded", () => {
    const open = columnGeometry({ ...roomy, observerUp: true });
    expect(open.cardsUp).toBe(true);
    expect(open.inset).toBe(COLUMN_MAX + 36);
    const folded = columnGeometry({ ...roomy, observerUp: true, hidden: true });
    expect(folded.planFolded).toBe(true);
    expect(columnGeometry({ ...roomy, observerUp: false }).inset).toBe(0);
  });

  it("keeps a Mission in the side column and gives the room back when folded", () => {
    const open = columnGeometry({ ...roomy, missionUp: true });
    expect(open.cardsUp).toBe(true);
    expect(open.width).toBe(280);
    expect(open.inset).toBe(316);
    expect(columnGeometry({ ...roomy, missionUp: true, hidden: true }).inset).toBe(0);
  });

  // In the tab strip the column's buttons take nothing from the canvas. A split
  // keeps them in its own corner, where the text starts below them.
  it("gives the buttons in a split's corner a band only where the text would reach them", () => {
    const at = (canvasWidth: number, controls = 1) => columnGeometry({ ...roomy, controls, canvasWidth });
    expect([1210, 876, 875, 600, 0].map(width => at(width).band)).toEqual([false, false, true, true, false]);
    expect(at(600).inset).toBe(0);
    expect(at(600, 0).band).toBe(false);
    expect(at(600, 2).lane).toBe(88);
    expect(columnGeometry({ ...roomy, controls: 2, planSlot: "card", canvasWidth: 850 }).band).toBe(false);
  });

  it("opens over the prose, moving nothing, where there is no room beside it", () => {
    const at = (canvasWidth: number) => columnGeometry({ ...roomy, planSlot: "card", resultUp: true, over: true, canvasWidth });
    expect(at(487)).toMatchObject({ width: COLUMN_MAX, cardsUp: true, inset: 0 });
    expect(at(300).width).toBe(276);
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
  });

  it("asks for nothing once the plan is folded away", () => {
    const g = columnGeometry({ ...roomy, planSlot: "mark" });
    expect(g.cardsUp).toBe(false);
    expect(g.inset).toBe(0);
  });

  it("gives the canvas back when the reader closes the column on cards", () => {
    const g = columnGeometry({ ...roomy, planSlot: "card", resultUp: true, hidden: true });
    expect(g.cardsUp).toBe(false);
    expect(g.planFolded).toBe(true);
  });

  // "On sidepanel open, each should be full width and when closed only icons."
  // The switch is the column's state, not each card's: a result on its own
  // opens the column as a window, and closing the column puts it away.
  it("gives a result the column's width while the column is open", () => {
    const g = columnGeometry({ ...roomy, resultUp: true });
    expect(g.cardsUp).toBe(true);
    expect(g.inset).toBe(COLUMN_MAX + 36);
    expect(g.planFolded).toBe(false);
  });
  it("puts a result away when the column is closed", () => {
    const g = columnGeometry({ ...roomy, resultUp: true, hidden: true });
    expect(g.cardsUp).toBe(false);
    expect(g.planFolded).toBe(true);
  });
  it("asks for nothing when a closed column is empty", () => {
    expect(columnGeometry({ ...roomy, hidden: true }).inset).toBe(0);
  });

  // The column narrows with the canvas, but its entries never become a
  // compacted line: open is a window at whatever width is left, folded is
  // gone, and there is no third state in between.
  it("shrinks with the canvas, down to its floor", () => {
    expect(columnGeometry({ ...roomy, canvasWidth: 900 }).width).toBe(304);
    expect(columnGeometry({ ...roomy, canvasWidth: 700 }).width).toBe(COLUMN_MIN);
    expect(columnGeometry({ ...roomy, canvasWidth: 400 }).width).toBe(COLUMN_MIN);
  });

  it("assumes the roomy case before the canvas has been measured", () => {
    expect(columnGeometry({ ...roomy, canvasWidth: 0 }).width).toBe(COLUMN_MAX);
  });

  it("holds the column open for a drawing, and lets go when closed", () => {
    const up = columnGeometry({ ...roomy, visualUp: true });
    expect(up.cardsUp).toBe(true);
    expect(up.inset).toBe(COLUMN_MAX + 36);
    const closed = columnGeometry({ ...roomy, visualUp: true, hidden: true });
    expect(closed.cardsUp).toBe(false);
  });

  it("shows the visuals again only where the column has its full width", () => {
    expect(showsVisuals(0)).toBe(true);
    expect(showsVisuals(560 + 36 + COLUMN_MAX)).toBe(true);
    expect(showsVisuals(560 + 36 + COLUMN_MAX - 1)).toBe(false);
  });
});
