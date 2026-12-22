import { expect, it } from "vitest";
import { clampRect, PANEL_CONSTRAINTS, withBottomEdgeFixed, withRightEdgeFixed } from "./panelLayout";

it("a docked panel can be made bigger, not only smaller", () => {
  const ai = withRightEdgeFixed({ x: 640, y: 0, w: 360, h: 800 }, 420);
  expect(clampRect(ai, 1000, 800, PANEL_CONSTRAINTS.ai)).toEqual({ x: 580, y: 0, w: 420, h: 800 });
  const terminal = withBottomEdgeFixed({ x: 0, y: 600, w: 1000, h: 200 }, 260);
  expect(clampRect(terminal, 1000, 800, PANEL_CONSTRAINTS.terminal)).toEqual({ x: 0, y: 540, w: 1000, h: 260 });
});
