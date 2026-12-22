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
    const start = await sphere(page);
    await page.clock.runFor(1400);
    const peak = await sphere(page);
    for (const [i, amount] of peak.entries()) expect(amount).toBeGreaterThan(start[i] * 1.05);
    await page.clock.runFor(1400);
    const end = await sphere(page);
    for (const [i, amount] of end.entries()) expect(amount).toBeLessThan(peak[i] * 0.96);
  });
}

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
