import { expect, it } from "vitest";
import { between } from "./selectionFlight";

it("starts on the selection and ends on the card", () => {
  const from = { left: 10, top: 20, width: 400, height: 100 };
  const to = { left: 900, top: 600, width: 300, height: 80 };
  expect(between(from, to, 0)).toEqual(from);
  expect(between(from, to, 1)).toEqual(to);
  expect(between(from, to, 0.5)).toEqual({ left: 455, top: 310, width: 350, height: 90 });
});
