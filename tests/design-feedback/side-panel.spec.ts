import { expect, test, type Page } from "@playwright/test";

// The Focus canvas' right-hand column: every card leaves and arrives the same way.
const CARDS = ".klide-island-column .klide-island-card", MARKS = ".klide-island-column .klide-island-mark";

async function openCorner(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/preview/workspace-app.html?corner&theme=klide-light");
  await page.getByText("Workspace view", { exact: true }).first().click();
  await expect(page.locator(CARDS)).toHaveCount(4);
  await expect(page.locator(".klide-todo-row")).toHaveCount(4);
}

test("the plan comes back with its steps, not as an empty header", async ({ page }) => {
  await openCorner(page);
  const plan = page.locator(".klide-todo-island");
  const height = await plan.evaluate(el => el.getBoundingClientRect().height);
  // The plan file is read every 3 s, which used to hide this: try at several moments in between.
  for (const wait of [200, 500, 900]) {
    await page.getByRole("button", { name: "Close the side panel" }).click();
    await expect(page.locator(MARKS)).toHaveCount(4);
    await page.waitForTimeout(wait);
    await page.getByRole("button", { name: /plan, 3 of 4 steps done/ }).click();
    await expect.poll(() => plan.evaluate(el => Math.round(el.getBoundingClientRect().height)), { timeout: 700 }).toBe(Math.round(height));
  }
});

test("closing takes every card out before any mark comes in", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await openCorner(page);
  await page.waitForTimeout(700);
  const frames = await page.evaluate(([cards, marks]) => new Promise<{ cards: number[]; marks: number }[]>(done => {
    const out: { cards: number[]; marks: number }[] = [], start = performance.now();
    document.querySelector<HTMLElement>('button[aria-label="Close the side panel"]')!.click();
    const look = () => {
      out.push({ cards: [...document.querySelectorAll(cards)].map(el => Number(getComputedStyle(el).opacity)), marks: document.querySelectorAll(marks).length });
      if (performance.now() - start < 600) requestAnimationFrame(look); else done(out);
    };
    requestAnimationFrame(look);
  }), [CARDS, MARKS] as const);
  expect(frames.some(f => f.cards.length > 0 && f.marks > 0)).toBe(false);
  const last = frames.filter(f => f.cards.length === 4).at(-1)!;
  expect(Math.max(...last.cards)).toBeLessThan(0.1);
  expect(frames.at(-1)!.marks).toBe(4);
});

test("folded, the icons are one row over a centred conversation, clear of its text", async ({ page }) => {
  await openCorner(page);
  await page.getByRole("button", { name: "Close the side panel" }).click();
  await expect(page.locator(MARKS)).toHaveCount(4);
  for (const width of [1440, 1200, 1050, 900]) {
    await page.setViewportSize({ width, height: 900 });
    const look = () => page.evaluate(marks => {
      const box = (el: Element) => el.getBoundingClientRect();
      const icons = [...document.querySelectorAll(`${marks} .klide-result-mark, ${marks}.klide-result-mark`)].map(box);
      const first = box(document.querySelector("[data-conversation-message]")!), card = box(document.querySelector(".klide-focus-main")!);
      const composer = box(document.querySelector(".klide-composer-surface")!);
      return {
        rows: new Set(icons.map(b => Math.round(b.top))).size,
        clear: Math.min(...icons.map(b => b.left)) - first.right > 8 || first.top - Math.max(...icons.map(b => b.bottom)) > 4,
        centred: Math.abs((composer.left - card.left) - (card.right - composer.right)) < 3,
      };
    }, MARKS);
    await expect.poll(look, `${width}px wide`).toEqual({ rows: 1, clear: true, centred: true });
  }
});
