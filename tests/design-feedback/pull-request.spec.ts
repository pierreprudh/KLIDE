import { expect, test, type Page } from "@playwright/test";

// The pull request pane beside a conversation, on the real app with GitHub mocked.
const URL = "/preview/workspace-app.html";
const pane = (page: Page) => page.getByRole("complementary", { name: "Pull request #936" });
async function open(page: Page, query: string) {
  await page.goto(`${URL}?${query}`);
  await page.getByText("Workspace view", { exact: true }).first().click();
  await page.getByRole("link", { name: /PR #936/ }).click();
}
async function start(page: Page, query: string) {
  await open(page, query);
  await expect(pane(page).getByRole("heading", { name: "Fit the weekly chart on small screens" })).toBeVisible();
}

test("a pull request link opens beside the conversation", async ({ page }) => {
  await start(page, "pr=draft");
  await expect(page.getByRole("tab", { name: "Fit the weekly chart on small screens" })).toHaveAttribute("aria-selected", "true");
  const chat = await page.getByRole("link", { name: /PR #936/ }).boundingBox(), card = await pane(page).boundingBox();
  expect(chat!.x + chat!.width).toBeLessThan(card!.x);
  await pane(page).getByRole("button", { name: "1 of 3 failed" }).click();
  await expect(pane(page).getByText("Mobile layout")).toBeVisible();
  await pane(page).getByRole("tab", { name: /^Changes/ }).click();
  await expect(pane(page).getByText("src/analytics/traffic.css")).toBeVisible();
});

test("a draft is marked ready, then merged at the commit on screen", async ({ page }) => {
  await start(page, "pr=draft");
  await pane(page).getByRole("button", { name: "Mark ready" }).click();
  await pane(page).getByRole("button", { name: "Merge", exact: true }).click();
  await expect(pane(page).getByText("Merged", { exact: true }).first()).toBeVisible();
  expect(await page.evaluate(() => document.body.dataset.prMerged)).toBe("d2616f4aa");
});

test("a comment goes to GitHub and into the activity", async ({ page }) => {
  await start(page, "pr=open");
  const box = pane(page).getByRole("textbox");
  await box.fill("Looks right on my phone.");
  await pane(page).getByRole("button", { name: "Comment" }).click();
  await expect(box).toHaveValue("");
  await expect(pane(page).getByText("Looks right on my phone.")).toBeVisible();
});

test("the app and the pull request share one pane", async ({ page }) => {
  await start(page, "pr=open&server=1");
  await page.getByRole("button", { name: "App preview" }).click();
  await expect(page.getByRole("tab", { name: "Fieldwork" })).toHaveAttribute("aria-selected", "true");
  await expect(pane(page)).toBeHidden();
  await page.getByRole("button", { name: "Pull request #936" }).click();
  await expect(pane(page)).toBeVisible();
});

test("everything in the way is one turn, and Merge waits for it", async ({ page }) => {
  await start(page, "pr=conflict");
  await expect(pane(page).getByText("Conflicts with main")).toBeVisible();
  await expect(pane(page).getByRole("button", { name: "Merge", exact: true })).toHaveCount(0);
  await expect(pane(page).getByRole("button", { name: /^Fix with/ })).toHaveCount(1);
});

for (const width of [900, 1000, 1440]) test(`no fact is cut at ${width} px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 });
  await start(page, "pr=conflict");
  const broken = await pane(page).locator(".klide-pr-facts section > *, .klide-pr-facts > button").evaluateAll(parts => parts.filter(el => {
    const all = el.closest(".klide-pr-facts")!.getBoundingClientRect(), box = el.getBoundingClientRect();
    return box.height > 32 || box.left < all.left - 1 || box.right > all.right + 1 || el.scrollWidth > el.clientWidth + 1;
  }).map(el => el.textContent));
  expect(broken).toEqual([]);
});

test("a failed read says why and offers another try", async ({ page }) => {
  await open(page, "pr=error");
  await expect(pane(page).getByText(/502/)).toBeVisible();
  await expect(pane(page).getByRole("button", { name: /Try again/i })).toBeVisible();
});
