// @ts-expect-error node:fs is a nodejs module, and src is typed for the browser
import { existsSync, statSync } from "node:fs";
import { expect, it } from "vitest";
import { BRAND_SCENES, dealScenes, sceneSrc, type BrandScene } from "./brandScenes";

it("ships a picture and a thumbnail for every scene, small enough to load at once", () => {
  for (const scene of BRAND_SCENES as readonly BrandScene[]) {
    for (const name of [scene.id, scene.night].filter(Boolean)) {
      expect(statSync(`public/scenes/${name}.webp`).size, name).toBeLessThan(700_000);
      expect(existsSync(`public/scenes/${name}-thumb.webp`), name).toBe(true);
    }
  }
});

it("shows the night picture on dark themes only where there is one", () => {
  expect(sceneSrc("stones", true)).toBe("/scenes/stones-night.webp");
  expect(sceneSrc("stones", false, true)).toBe("/scenes/stones-thumb.webp");
  expect(sceneSrc("signal", true)).toBe("/scenes/signal.webp");
});

it("deals every scene once", () => {
  expect([...dealScenes()].sort()).toEqual(BRAND_SCENES.map((scene) => scene.id).sort());
});
