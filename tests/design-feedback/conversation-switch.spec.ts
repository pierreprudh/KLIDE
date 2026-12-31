import { expect, test, type Page } from "@playwright/test";

// The slide is what is tested, so motion is on here.
test.use({ viewport: { width: 1440, height: 920 }, reducedMotion: "no-preference" });

/** Long threads, and every animation a switch starts held at its first frame. */
async function open(page: Page, msgs = 60) {
  await page.addInitScript(() => {
    const real = Element.prototype.animate;
    const held: Animation[] = [];
    Object.assign(window, { hold: false, held });
    Element.prototype.animate = function (...args) {
      const animation = real.apply(this, args);
      if ((window as unknown as { hold: boolean }).hold) { animation.pause(); held.push(animation); }
      return animation;
    };
  });
  await page.goto(`/preview/workspace-app.html?states=1&msgs=${msgs}&theme=klide-light`);
  await tab(page, "Workspace view").click();
  await expect(rows(page)).toHaveCount(48);
  await expect(page.locator("[data-leaving]")).toHaveCount(0);
}
const tab = (page: Page, name: string) => page.locator(".klide-ws-tab > .klide-ws-run", { hasText: name });
const rows = (page: Page) => page.locator("[data-transcript-scroller] [data-conversation-message]");
/** The first message in view, and how far down it stands. */
const reading = (page: Page) => page.locator("[data-transcript-scroller]").evaluate((el) => {
  const top = el.getBoundingClientRect().top;
  const row = [...el.querySelectorAll<HTMLElement>("[data-conversation-message]")].find((r) => r.getBoundingClientRect().bottom > top + 1)!;
  return { message: row.dataset.conversationMessage, at: Math.round(row.getBoundingClientRect().top - top) };
});

test("a switch slides the end of the thread, and only pictures move", async ({ page }) => {
  await open(page);
  const first = await page.evaluate(async () => {
    [...document.querySelectorAll<HTMLElement>(".klide-ws-tab > .klide-ws-run")].find((e) => e.textContent!.includes("Vibe thinking"))!.click();
    const transcript = () => document.querySelector<HTMLElement>("[data-transcript-scroller]")!;
    while (!transcript().textContent!.includes("in Vibe thinking levels")) await new Promise(requestAnimationFrame);
    const running = document.getAnimations().filter((a) => a.effect instanceof KeyframeEffect && transcript().parentElement!.contains(a.effect.target));
    return {
      skeleton: !!transcript().querySelector(".klide-transcript-skeleton"),
      rows: transcript().querySelectorAll("[data-conversation-message]").length,
      copied: document.querySelector("[data-leaving]")!.children.length,
      entrances: running.filter((a) => a instanceof CSSAnimation && a.animationName.startsWith("ai-")).length,
      moved: [...new Set(running.filter((a) => !(a instanceof CSSAnimation) && !(a instanceof CSSTransition))
        .flatMap((a) => (a.effect as KeyframeEffect).getKeyframes().flatMap((k) => Object.keys(k))))]
        .filter((k) => !["offset", "computedOffset", "easing", "composite"].includes(k)).sort(),
    };
  });
  expect(first.skeleton).toBe(false);
  expect(first.rows).toBeLessThan(30);
  expect(first.copied).toBeLessThan(12);
  expect(first.entrances).toBe(0);
  expect(first.moved).toEqual(["opacity", "transform"]);
  await expect(rows(page)).toHaveCount(48);
  await expect(page.locator("[data-leaving]")).toHaveCount(0);
});

test("the conversation leaving starts exactly where it stood", async ({ page }) => {
  await open(page);
  await page.locator("[data-transcript-scroller]").evaluate((el) => { el.scrollTop -= 333; });
  await page.waitForTimeout(200);
  const places = (root: string) => page.locator(root).evaluate((el) => {
    const view = el.getBoundingClientRect();
    return [...el.querySelectorAll("pre, .ai-msg-actions")].map((n) => n.getBoundingClientRect())
      .filter((r) => r.bottom > view.top && r.top < view.bottom).map((r) => [Math.round(r.left), Math.round(r.top), Math.round(r.width)]);
  });
  const before = await places("[data-transcript-scroller]");
  expect(before.length).toBeGreaterThan(2);
  await page.evaluate(() => { (window as unknown as { hold: boolean }).hold = true; });
  await tab(page, "Vibe thinking").click();
  await expect(page.locator("[data-leaving]")).toHaveCount(1);
  expect(await places("[data-leaving]")).toEqual(before);
});

test("drawing the rest of the thread moves nothing, at its end or further up", async ({ page }) => {
  await open(page);
  for (const [name, up] of [["Vibe thinking", 0], ["Usage stats", 200]] as const) {
    const during = await page.evaluate(async ([name, up]) => {
      [...document.querySelectorAll<HTMLElement>(".klide-ws-tab > .klide-ws-run")].find((e) => e.textContent!.includes(name))!.click();
      const transcript = () => document.querySelector<HTMLElement>("[data-transcript-scroller]")!;
      while (!transcript().textContent!.includes(`in ${name}`)) await new Promise(requestAnimationFrame);
      transcript().scrollTop -= up;
      await new Promise(requestAnimationFrame);
      return transcript().querySelectorAll("[data-conversation-message]").length;
    }, [name, up] as const);
    expect(during).toBeLessThan(30);
    const at = await reading(page);
    await expect(rows(page)).toHaveCount(48);
    const after = await reading(page);
    expect(after.message).toBe(at.message);
    expect(Math.abs(after.at - at.at)).toBeLessThanOrEqual(1);
  }
});
