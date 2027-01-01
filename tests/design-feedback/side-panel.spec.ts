import { expect, test, type Page } from "@playwright/test";

// The Focus conversation's side panel: one button in its corner, one sheet beside the text or over it.
const CARDS = ".klide-island-column .klide-island-card:visible";
const close = (page: Page) => page.getByRole("button", { name: "Close the side panel" }), open = (page: Page) => page.getByRole("button", { name: "Open the side panel" });

async function openCorner(page: Page, width = 1440) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto("/preview/workspace-app.html?corner&theme=klide-light");
  await page.getByText("Workspace view", { exact: true }).first().click();
}

test("the plan comes back with its steps, not as an empty header", async ({ page }) => {
  await openCorner(page);
  await expect(page.locator(".klide-todo-row")).toHaveCount(4);
  const plan = page.locator(".klide-todo-island");
  const height = await plan.evaluate(el => el.getBoundingClientRect().height);
  // The plan file is read every 3 s, which used to hide this: try at several moments in between.
  for (const wait of [200, 500, 900]) {
    await close(page).click();
    await expect(page.locator(CARDS)).toHaveCount(0);
    await page.waitForTimeout(wait);
    await open(page).click();
    await expect.poll(() => plan.evaluate(el => Math.round(el.getBoundingClientRect().height)), { timeout: 700 }).toBe(Math.round(height));
  }
});

test("a folded plan keeps its title row, and stays folded", async ({ page }) => {
  await openCorner(page);
  const plan = page.getByRole("button", { name: "Collapse agent todo panel" });
  await plan.click();
  const folded = page.getByRole("button", { name: "Expand agent todo panel" });
  await expect(folded).toContainText("3 of 4");
  await close(page).click();
  await open(page).click();
  await expect(folded).toBeVisible();
  await folded.click();
  await expect(plan).toBeVisible();
});

const text = (page: Page) => page.evaluate(() => {
  const r = document.querySelector(".klide-composer-surface")!.getBoundingClientRect(), card = document.querySelector(".klide-focus-main")!.getBoundingClientRect();
  return { left: Math.round(r.left), width: Math.round(r.width), centred: Math.abs((r.left - card.left) - (card.right - r.right)) < 3 };
});

test("without room beside the text, the cards open over it and nothing moves", async ({ page }) => {
  await openCorner(page, 1000);
  await expect(open(page)).toBeVisible();
  await page.waitForTimeout(600);
  const before = await text(page);
  expect(before.centred).toBe(true);
  await open(page).click();
  await expect(page.locator(CARDS)).toHaveCount(3);
  expect(await text(page)).toEqual(before);
  await page.keyboard.press("Escape");
  await expect(page.locator(CARDS)).toHaveCount(0);
  await open(page).click();
  await page.mouse.click(400, 600);
  await expect(page.locator(CARDS)).toHaveCount(0);
  // With the room, the same cards stand beside the text again.
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator(CARDS)).toHaveCount(4);
  await expect.poll(async () => (await text(page)).centred).toBe(false);
});
