import { expect, test, type Page } from "@playwright/test";

// What moves is what is tested, so motion is on here.
test.use({ viewport: { width: 1440, height: 920 }, reducedMotion: "no-preference" });

const tab = (page: Page, name: string) => page.locator(".klide-ws-tab > .klide-ws-run", { hasText: name });
const rows = (page: Page) => page.locator("[data-transcript-scroller] [data-conversation-message]");
const transcript = (page: Page) => page.locator("[data-transcript-scroller]");

async function open(page: Page, more = "") {
  await page.goto(`/preview/workspace-app.html?states=1&msgs=60&theme=klide-light${more}`);
  await tab(page, "Workspace view").click();
  await expect(rows(page)).toHaveCount(48);
}

/** The first message in view, how far down it stands, and how far from the end. */
const reading = (page: Page) => transcript(page).evaluate((el) => {
  const top = el.getBoundingClientRect().top;
  const row = [...el.querySelectorAll<HTMLElement>("[data-conversation-message]")].find((r) => r.getBoundingClientRect().bottom > top + 1)!;
  return { message: row.dataset.conversationMessage, at: Math.round(row.getBoundingClientRect().top - top), left: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight) };
});
const readUp = async (page: Page, by: number) => {
  await transcript(page).evaluate((el, by) => { el.scrollTop -= by; }, by);
  await page.waitForTimeout(100);
};

/** Click a tab and look at the first frame that shows its conversation. */
const switchTo = (page: Page, name: string) => page.evaluate(async (name) => {
  const el = () => document.querySelector<HTMLElement>("[data-transcript-scroller]")!;
  [...document.querySelectorAll<HTMLElement>(".klide-ws-tab > .klide-ws-run")].find((e) => e.textContent!.includes(name))!.click();
  while (!el()?.textContent!.includes(`in ${name}`)) await new Promise(requestAnimationFrame);
  const top = el().getBoundingClientRect().top;
  const row = [...el().querySelectorAll<HTMLElement>("[data-conversation-message]")].find((r) => r.getBoundingClientRect().bottom > top + 1)!;
  const moving = document.getAnimations().filter((a) => a.playState === "running" && a.effect instanceof KeyframeEffect && a.effect.target)
    .map((a) => ({ target: (a.effect as KeyframeEffect).target as HTMLElement, ends: Number(a.effect!.getComputedTiming().endTime) }))
    // What never ends is a sign of work.
    .filter(({ ends }) => ends !== Infinity);
  const panel = el().parentElement!.parentElement!;
  return {
    skeleton: !!el().querySelector(".klide-transcript-skeleton"),
    rows: el().querySelectorAll("[data-conversation-message]").length,
    message: row.dataset.conversationMessage,
    at: Math.round(row.getBoundingClientRect().top - top),
    inConversation: moving.filter(({ target }) => panel.contains(target)).map(({ target }) => target.className || target.tagName),
    glides: moving.filter(({ target }) => target.classList.contains("klide-ws-shape")).map(({ ends }) => ends),
  };
}, name);

test("a switch is there at once, and only the tab moves", async ({ page }) => {
  await open(page);
  const first = await switchTo(page, "Usage stats");
  expect(first.skeleton).toBe(false);
  expect(first.rows).toBeLessThan(30);
  expect(first.inConversation).toEqual([]);
  expect(first.glides).toEqual([150]);
  // The rest of the thread comes in without moving what is on screen.
  await expect(rows(page)).toHaveCount(48);
  const settled = await reading(page);
  expect(settled.message).toBe(first.message);
  expect(Math.abs(settled.at - first.at)).toBeLessThanOrEqual(1);
  expect(settled.left).toBeLessThan(5);
});

test("a conversation opens where it was left", async ({ page }) => {
  await open(page);
  await readUp(page, 2600);
  const left = await reading(page);
  await switchTo(page, "Usage stats");
  await expect(rows(page)).toHaveCount(48);
  expect((await reading(page)).left).toBeLessThan(5);

  const back = await switchTo(page, "Workspace view");
  expect(back.rows).toBeLessThan(40);
  expect(back.message).toBe(left.message);
  expect(Math.abs(back.at - left.at)).toBeLessThanOrEqual(1);
  await expect(rows(page)).toHaveCount(48);
  const settled = await reading(page);
  expect(settled.message).toBe(left.message);
  expect(Math.abs(settled.at - left.at)).toBeLessThanOrEqual(1);
  await expect(page.getByRole("button", { name: "Jump to latest message" })).toBeVisible();

  // The one left at its end opens at its end.
  await switchTo(page, "Usage stats");
  await expect(rows(page)).toHaveCount(48);
  expect((await reading(page)).left).toBeLessThan(5);
});

for (const [way, end] of [
  ["Jump to latest", (page: Page) => page.getByRole("button", { name: "Jump to latest message" }).click()],
  ["its row in the sidebar", (page: Page) => page.locator(".klide-focus-rail .klide-focus-convo-open", { hasText: "Workspace view" }).click()],
] as const) {
  test(`going back to its end by ${way} forgets the place`, async ({ page }) => {
    await open(page);
    await readUp(page, 2600);
    await switchTo(page, "Usage stats");
    await switchTo(page, "Workspace view");
    await expect(rows(page)).toHaveCount(48);
    expect((await reading(page)).left).toBeGreaterThan(1000);
    await end(page);
    await expect.poll(async () => (await reading(page)).left).toBeLessThan(5);
    await switchTo(page, "Usage stats");
    await expect(rows(page)).toHaveCount(48);
    await switchTo(page, "Workspace view");
    await expect(rows(page)).toHaveCount(48);
    expect((await reading(page)).left).toBeLessThan(5);
  });
}

test("its side panel and text are in place at once too", async ({ page }) => {
  await open(page, "&result=1");
  const text = () => transcript(page).evaluate((el) => Math.round(el.querySelector("pre")!.getBoundingClientRect().left));
  await page.getByRole("button", { name: "New task in KIDE" }).click();
  await expect(transcript(page)).toHaveCount(0);
  const first = await switchTo(page, "Usage stats");
  expect(first.inConversation).toEqual([]);
  const at = await text();
  await expect(page.getByRole("button", { name: "Close the side panel" })).toBeVisible();
  await page.waitForTimeout(500);
  expect(await text()).toBe(at);
});

test("it also opens there after New task", async ({ page }) => {
  await open(page);
  await readUp(page, 1500);
  const left = await reading(page);
  await page.getByRole("button", { name: "New task in KIDE" }).click();
  await expect(transcript(page)).toHaveCount(0);
  const first = await switchTo(page, "Workspace view");
  expect(first.message).toBe(left.message);
  expect(Math.abs(first.at - left.at)).toBeLessThanOrEqual(1);
  // It does not rise into place: that is for a task just sent.
  await expect(page.locator(".klide-focus-chat-in")).toHaveCount(0);
  await expect(rows(page)).toHaveCount(48);
  const back = await reading(page);
  expect(back.message).toBe(left.message);
  expect(Math.abs(back.at - left.at)).toBeLessThanOrEqual(1);
});

test("scrolling before the rest is drawn is not undone", async ({ page }) => {
  await open(page);
  const during = await page.evaluate(async () => {
    const el = () => document.querySelector<HTMLElement>("[data-transcript-scroller]")!;
    [...document.querySelectorAll<HTMLElement>(".klide-ws-tab > .klide-ws-run")].find((e) => e.textContent!.includes("Usage stats"))!.click();
    while (!el().textContent!.includes("in Usage stats")) await new Promise(requestAnimationFrame);
    el().scrollTop -= 200;
    await new Promise(requestAnimationFrame);
    const top = el().getBoundingClientRect().top;
    const rows = [...el().querySelectorAll<HTMLElement>("[data-conversation-message]")];
    const row = rows.find((r) => r.getBoundingClientRect().bottom > top + 1)!;
    return { rows: rows.length, message: row.dataset.conversationMessage, at: Math.round(row.getBoundingClientRect().top - top) };
  });
  expect(during.rows).toBeLessThan(30);
  await expect(rows(page)).toHaveCount(48);
  const after = await reading(page);
  expect(after.message).toBe(during.message);
  expect(Math.abs(after.at - during.at)).toBeLessThanOrEqual(1);
});
