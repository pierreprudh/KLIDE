import { beforeEach, describe, expect, it } from "vitest";
import { resetZoom, zoomBy } from "./appZoom";
import { getSetting, SETTINGS } from "./settingsStore";

const zoom = () => getSetting(SETTINGS.appZoom);

describe("app zoom", () => {
  beforeEach(resetZoom);

  it("opens one step below full size", () => {
    expect(zoom()).toBe(90);
  });

  it("moves by ten and stops at both ends", () => {
    zoomBy(1);
    expect(zoom()).toBe(100);
    for (let i = 0; i < 20; i++) zoomBy(1);
    expect(zoom()).toBe(150);
    for (let i = 0; i < 20; i++) zoomBy(-1);
    expect(zoom()).toBe(70);
  });
});
