import { describe, expect, it } from "vitest";
import { checkRepair, compareAction, isReport, pixelChange, type Look, type Repair, type Report } from "./previewComparison";

const button = (label = "Save", change = {}) => ({ tag: "button", label, rect: { x: 4, y: 4, w: 100, h: 30 }, ...change });
const report = (change: Partial<Report> = {}): Look => ({ report: {
  path: "/", viewport: { width: 390, height: 844, scrollX: 0, scrollY: 0, overflowX: 0 },
  elements: [button()], errors: [{ kind: "console", message: "Existing" }], ...change,
} });
const repair = (): Repair => ({ base: report(), attempt: 0, issues: [] });
const errors = (...messages: string[]) => ["Existing", ...messages].map(message => ({ kind: "console", message }));

describe("preview comparison", () => {
  it("measures pixels above noise", () => {
    const bytes = new Uint8ClampedArray(8);
    expect(pixelChange(bytes, new Uint8ClampedArray([10, 5, 0, 255, 42, 0, 0, 255]))).toBe(50);
    expect(pixelChange(bytes, new Uint8ClampedArray(4))).toBeUndefined();
  });

  it("tells what was already there from what is new, and what moved from what broke", () => {
    const check = repair();
    const moved = button("Save", { rect: { x: 18, y: 4, w: 100, h: 30 }, clipped: true });
    const broken = checkRepair(check, report({ elements: [moved], errors: errors("503") }));
    expect(broken).toMatchObject({ status: "review", attempt: 1, issues: ["console: 503", "New clipping: button Save"] });
    expect(broken.changes[0]).toContain("Moved");
    expect(checkRepair(check, report())).toMatchObject({ status: "clear", attempt: 2, resolved: broken.issues });
  });

  it("never calls an issue resolved because it did not fit in the result", () => {
    const check = repair();
    const eight = ["a", "b", "c", "d", "e", "f", "g", "h"];
    expect(checkRepair(check, report({ errors: errors(...eight) })).issues).toHaveLength(6);
    // Two new ones push the first two past the end of the list; all are still there.
    const more = checkRepair(check, report({ errors: errors("x", "y", ...eight) }));
    expect(more).toMatchObject({ status: "review", resolved: [] });
    expect(checkRepair(check, report({ errors: errors(...eight.slice(1)) })).resolved).toEqual(["console: x", "console: y", "console: a"]);
  });

  it("keeps an issue open when the page grew past what the report covers", () => {
    const check = repair();
    checkRepair(check, report({ elements: [button("Save", { clipped: true })] }));
    expect(checkRepair(check, report({ elements: [button("Other")], partial: true })))
      .toMatchObject({ status: "review", issues: ["New clipping: button Save"], resolved: [] });
    expect(checkRepair(check, report())).toMatchObject({ status: "clear", resolved: ["New clipping: button Save"] });
  });

  it("counts the checks of one repair, and starts again once it is clean", () => {
    const check = repair();
    const bad = report({ errors: errors("503") });
    expect([bad, bad, bad].map(look => checkRepair(check, look).attempt)).toEqual([1, 2, 3]);
    expect(checkRepair(check, report()).status).toBe("clear");
    expect(checkRepair(check, bad).attempt).toBe(1);
  });

  it("never counts what an action changed, however long the test", () => {
    const after = report({ elements: [button("Save", { clipped: true })] });
    for (let click = 0; click < 5; click++) {
      expect(compareAction(report(), after)).toMatchObject({ status: "review", attempt: 0, issues: ["New clipping: button Save"], resolved: [] });
    }
  });

  it("does not compare two views, and does not count the try", () => {
    const view = report().report.viewport;
    for (const other of [{ path: "/other" }, { viewport: { ...view, scrollY: 100 } }, { viewport: { ...view, width: 900 } }]) {
      const check = { ...repair(), issues: ["Broken"] };
      expect(checkRepair(check, report(other))).toMatchObject({ status: "incomparable", resolved: [], attempt: 0 });
      expect(check.issues).toEqual(["Broken"]);
    }
  });

  it("takes only a whole report", () => {
    expect(isReport(report().report)).toBe(true);
    for (const bad of [null, {}, { ...report().report, elements: [{ tag: "p" }] }, { ...report().report, errors: [null] }]) expect(isReport(bad)).toBe(false);
  });
});
