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

/** What is marked, and whether it can be seen in the pane below the find bar. */
const marked = (page: Page) => page.evaluate(() => {
  const mark = (CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights.get("klide-conversation-match");
  const range = mark && [...mark][0];
  if (!range) return null;
  const at = range.getBoundingClientRect(), bar = document.querySelector("[role=search]")!.getBoundingClientRect();
  const pane = document.querySelector(".klide-preview-pane:not([inert]) .klide-preview-card")!.getBoundingClientRect();
  return { text: range.toString(), seen: at.height > 0 && at.top >= bar.bottom && at.bottom <= pane.bottom && at.left >= pane.left && at.right <= pane.right };
});
const find = (page: Page) => page.getByRole("searchbox", { name: "Find in pull request" });

test("⌘F finds in the page, folded parts too, and Esc gives it back", async ({ page }) => {
  await start(page, "pr=open");
  await page.keyboard.press("ControlOrMeta+f");
  await expect(find(page)).toBeFocused();
  await find(page).fill("FIT THE WEEKLY");
  await expect(pane(page).getByText("1 / 2")).toBeVisible();
  await expect.poll(() => marked(page)).toEqual({ text: "Fit the weekly", seen: true });
  await find(page).fill("1440 px");
  await expect.poll(() => marked(page)).toEqual({ text: "1440 px", seen: true });
  await find(page).fill("nowhere");
  await expect(pane(page).getByText("No matches")).toBeVisible();
  await expect.poll(() => marked(page)).toBeNull();
  await page.keyboard.press("Escape");
  await expect(find(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+f");
  await expect(find(page)).toBeFocused();
});

test("⌘F finds in the changes: round, in a folded file, and past what is drawn", async ({ page }) => {
  await start(page, "pr=open&long=1");
  await page.keyboard.press("ControlOrMeta+f");
  await find(page).fill("traffic.css");
  await expect(pane(page).getByText("No matches")).toBeVisible();
  await pane(page).getByRole("tab", { name: /^Changes/ }).click();
  await expect(pane(page).getByText("1 / 1", { exact: true })).toBeVisible();
  await expect.poll(() => marked(page)).toEqual({ text: "traffic.css", seen: true });
  await pane(page).getByTitle("Collapse file").nth(1).click();
  await expect(pane(page).getByText("min-width: 600px;")).toHaveCount(0);
  await find(page).fill("min-width");
  await expect(pane(page).getByText("1 / 2")).toBeVisible();
  await expect.poll(() => marked(page)).toEqual({ text: "min-width", seen: true });
  await find(page).press("Shift+Enter");
  await expect(pane(page).getByText("2 / 2")).toBeVisible();
  await find(page).press("Enter");
  await expect(pane(page).getByText("1 / 2")).toBeVisible();
  await find(page).fill("day1799");
  await expect.poll(() => marked(page)).toEqual({ text: "day1799", seen: true });
});

test("⌘F belongs to the side last clicked", async ({ page }) => {
  await start(page, "pr=open");
  await page.getByRole("textbox", { name: /^Ask anything/ }).click();
  await page.keyboard.press("ControlOrMeta+f");
  const chat = page.getByRole("searchbox", { name: "Find in conversation" });
  await expect(chat).toBeFocused();
  await expect(find(page)).toHaveCount(0);
  await chat.fill("PR #936");
  await expect(page.getByText(/^1 \/ \d+$/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(chat).toHaveCount(0);
  await pane(page).getByText("The weekly chart had a fixed minimum width").click();
  await page.keyboard.press("ControlOrMeta+f");
  await expect(find(page)).toBeFocused();
});

test("Esc closes the find bar first, then the menu or the wide pane as before", async ({ page }) => {
  await start(page, "pr=open");
  await pane(page).getByRole("button", { name: "More" }).click();
  await expect(page.getByRole("menuitem", { name: "Copy Link" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem", { name: "Copy Link" })).toHaveCount(0);
  await pane(page).getByRole("button", { name: "Expand" }).click();
  const back = pane(page).getByRole("button", { name: "Back beside the conversation" });
  await expect(back).toBeVisible();
  await page.keyboard.press("ControlOrMeta+f");
  await expect(find(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(find(page)).toHaveCount(0);
  await expect(back).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(pane(page).getByRole("button", { name: "Expand" })).toBeVisible();
});
