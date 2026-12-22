import { expect, test, type Page } from "@playwright/test";
import mobility from "../../src-tauri/src/delegate/mobility.json" with { type: "json" };

// Compare all four regions while the route stays stationary.
// One changing endpoint or a shimmer in the footer cannot pass this check.
function sphere(page: Page) {
  return page.locator(".klide-move-stage canvas").evaluate((canvas: HTMLCanvasElement) => {
    const { width, height } = canvas;
    const pixels = canvas.getContext("2d")!.getImageData(0, 0, width, height).data;
    const ink = [0, 0, 0, 0];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const quadrant = (x < width / 2 ? 0 : 1) + (y < height * 0.7 ? 0 : 2);
        ink[quadrant] += pixels[(y * width + x) * 4 + 3];
      }
    }
    return ink;
  });
}

// A cold Vite server reloads the page once while it bundles dependencies.
// Let that finish first: the paused clock below would stall it.
test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage();
  await page.goto("/preview/move-card.html?state=updating");
  await expect(page.getByRole("status")).toBeVisible({ timeout: 20_000 });
  await page.close();
});

for (const provider of Object.keys(mobility)) {
  test(provider + " pulses the whole sphere during setup", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
    await page.goto("/preview/move-card.html?state=updating&provider=" + provider);
    await expect(page.getByRole("status")).toHaveText("Updating the Run host…");
    // Past the ease-in, one full breath (4.8s) in eight samples.
    await page.clock.runFor(4800);
    const samples: number[][] = [];
    for (let i = 0; i < 8; i++) {
      samples.push(await sphere(page));
      await page.clock.runFor(600);
    }
    const crests = [0, 1, 2, 3].map(q => {
      const ink = samples.map(s => s[q]);
      // Subtle by design, and the fixed route and labels dilute it. Still is 1.
      expect(Math.max(...ink)).toBeGreaterThan(Math.min(...ink) * 1.04);
      return ink.indexOf(Math.max(...ink));
    });
    // It travels up: each side crests at the bottom first, then above,
    // within half a wave.
    for (const side of [0, 1]) {
      const lag = (crests[side] - crests[side + 2] + 8) % 8;
      expect(lag).toBeGreaterThan(0);
      expect(lag).toBeLessThanOrEqual(4);
    }
  });
}

test("setup draws the route from This Mac to the machine", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
  await page.goto("/preview/move-card.html?state=updating");
  await expect(page.getByRole("status")).toBeVisible();
  // Darkest ink near a point of the route a quarter and three quarters along.
  const route = () => page.locator(".klide-move-stage canvas").evaluate((canvas: HTMLCanvasElement) => {
    const scale = canvas.width / 402;
    const ctx = canvas.getContext("2d")!;
    return [[144, 176], [220, 142]].map(([x, y]) => {
      const { data } = ctx.getImageData((x - 6) * scale, (y - 6) * scale, 12 * scale, 12 * scale);
      let ink = 0;
      for (let i = 0; i < data.length; i += 4) ink += data[i + 3] / 255 * (255 - data[i]);
      return ink;
    });
  });
  // One breath in, so the line starts over at full strength.
  await page.clock.runFor(4900);
  const start = await route();
  await page.clock.runFor(1250);
  const half = await route();
  await page.clock.runFor(1700);
  const whole = await route();
  expect(half[0]).toBeGreaterThan(start[0] * 1.3);
  expect(half[1]).toBeLessThan(start[1] * 1.2);
  expect(whole[1]).toBeGreaterThan(half[1] * 1.3);
});

test("reduced motion stops an active setup pulse and shimmer", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/preview/move-card.html?state=verifying&theme=dark");
  await expect(page.locator(".ai-working-label")).toHaveCSS("animation-name", "ai-shimmer-text");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.locator(".ai-working-label")).toHaveCSS("animation-name", "none");
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  const still = await sphere(page);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await sphere(page)).toEqual(still);
});
