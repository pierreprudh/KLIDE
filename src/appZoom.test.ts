import { beforeEach, describe, expect, it } from "vitest";
import { resetZoom, zoomBy } from "./appZoom";
import { getSetting, SETTINGS } from "./settingsStore";

const zoom = () => getSetting(SETTINGS.appZoom);

describe("app zoom", () => {
  beforeEach(resetZoom);

  it("opens a little under full size", () => {
    expect(SETTINGS.appZoom.fallback()).toBe(95);
  });

  it("moves by five, stops at both ends and comes back", () => {
    zoomBy(1);
    expect(zoom()).toBe(100);
    for (let i = 0; i < 20; i++) zoomBy(1);
    expect(zoom()).toBe(150);
    for (let i = 0; i < 20; i++) zoomBy(-1);
    expect(zoom()).toBe(70);
    resetZoom();
    expect(zoom()).toBe(95);
  });
});
