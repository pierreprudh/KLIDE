import { expect, test, type FrameLocator, type Page } from "@playwright/test";

const demo = "/preview/workspace-app.html?preview=1&theme=klide-light";
const frame = 'iframe[title="Your running app"]';
const mark = (page: Page) => page.getByRole("button", { name: "App preview" });
const shut = (page: Page) => page.getByRole("button", { name: "Close the preview" });
const pane = (page: Page) => page.getByRole("complementary", { name: "App preview" });
test.use({ viewport: { width: 1440, height: 920 } });

/** On a busy machine WebKit can drop a click into a frame that has only just loaded. */
const showViews = (app: FrameLocator) => expect(async () => {
  await app.getByText("Page views").click();
  await expect(app.getByText("24,108")).toBeVisible({ timeout: 1000 });
}).toPass();

test("Preview keeps the app mounted across inspection, resizing and close", async ({ page }) => {
  await page.goto(demo);
  const app = page.frameLocator(frame);
  await showViews(app);
  await page.getByRole("button", { name: /^Design mode/ }).click();
  await page.getByRole("button", { name: "Leave Design mode" }).click();
  await page.getByRole("combobox", { name: "Viewport" }).click();
  await page.getByRole("option", { name: /Phone/ }).click();
  await expect.poll(() => page.locator(frame).evaluate(el => el.clientWidth)).toBe(390);
  await expect(mark(page)).toHaveCount(0);
  await shut(page).click();
  await expect(pane(page)).toHaveCount(0);
  await mark(page).click();
  await expect(app.getByText("24,108")).toBeVisible();
  await page.getByLabel("Reload page").click();
  await expect(app.getByText("12,486")).toBeVisible();
});

test("the page takes clicks before Klide has said anything to it", async ({ page }) => {
  await page.goto("/preview/preview-sample.html");
  await page.evaluate(() => { document.body.innerHTML = '<iframe src="/preview/preview-sample.html" style="width:800px;height:800px"></iframe>'; });
  await showViews(page.frameLocator("iframe"));
});

test("a missing picker times out and retry restores the app", async ({ page }) => {
  await page.clock.install();
  await page.route("**/preview/preview-sample.html", route => route.fulfill({
    contentType: "text/html", body: "<body>Missing picker</body>",
  }), { times: 1 });
  await page.goto(demo);
  await expect(page.getByRole("status").filter({ hasText: /^Loading / })).toHaveCount(1);
  await page.clock.fastForward(21_000);
  await expect(page.getByText("The page did not load")).toBeVisible();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.frameLocator(frame).getByText("12,486")).toBeVisible();
});

test("a live native preview_open result opens the pane without clicking Preview", async ({ page }) => {
  await page.goto("/preview/workspace-app.html?preview=agent&theme=klide-light");
  await expect(page.locator('[data-agent-fixture="ready"]')).toBeVisible();
  await expect(page.locator(frame)).toHaveCount(0);
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-preview-request")));
    await expect(page.locator(frame)).toHaveCount(1, { timeout: 800 });
  }).toPass({ timeout: 7000 });
  await expect(page.frameLocator(frame).getByText("12,486")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Address" })).toHaveValue(/\?view=traffic$/);
});

test("returning to a conversation restores its live page and viewport", async ({ page }) => {
  await page.goto(demo);
  const app = page.frameLocator(frame);
  await showViews(app);
  await page.getByRole("combobox", { name: "Viewport" }).click();
  await page.getByRole("option", { name: /Phone/ }).click();
  await expect.poll(() => pane(page).locator(frame).evaluate(el => el.clientWidth), "the size was chosen").toBe(390);
  await page.getByText("Vibe thinking levels", { exact: true }).first().click();
  await expect(pane(page)).toHaveCount(0);
  await mark(page).click();
  const active = pane(page);
  await expect(active.frameLocator(frame).getByText("12,486")).toBeVisible();
  await page.getByRole("navigation", { name: "Open projects" }).getByRole("button", { name: /Claude Code.*Anthropic/ }).click();
  await expect(active).toBeVisible();
  await expect(active.frameLocator(frame).getByText("24,108")).toBeVisible();
  await expect.poll(() => active.locator(frame).evaluate(el => el.clientWidth)).toBe(390);
});

async function agentAsks(page: Page, managed: string) {
  await page.goto("/preview/workspace-app.html?preview=agent&managed=" + managed);
  // Nothing runs yet, so the mark it is set on is not shown.
  await expect(page.locator('[data-agent-fixture="ready"]')).toBeAttached();
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-preview-request")));
    await expect(pane(page)).toBeVisible({ timeout: 800 });
  }).toPass({ timeout: 7000 });
  await expect(page.getByText("Kit wants to show you the app")).toBeVisible();
}

test("an agent opens the pane, and only Run starts the server", async ({ page }) => {
  await agentAsks(page, "approve");
  await page.waitForTimeout(1500);
  await expect(page.locator(frame)).toHaveCount(0);
  await page.getByRole("button", { name: "Run npm run dev" }).click();
  await expect(page.frameLocator(frame).getByText("12,486")).toBeVisible();
  await pane(page).getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Stop npm run dev" }).click();
  await expect(page.locator(frame)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Run npm run dev" })).toBeVisible();
});

test("saying no in the macOS dialog goes back to Run, without an error", async ({ page }) => {
  await agentAsks(page, "deny");
  await page.getByRole("button", { name: "Run npm run dev" }).click();
  await expect(page.getByRole("button", { name: "Run npm run dev" })).toBeVisible();
  await expect(pane(page).getByRole("alert")).toHaveCount(0);
  await expect(page.locator(frame)).toHaveCount(0);
});

test("a server that crashes shows its last lines and runs again", async ({ page }) => {
  await page.goto(demo + "&managed=approve");
  await page.getByRole("button", { name: "Run npm run dev" }).click();
  await expect(page.frameLocator(frame).getByText("12,486")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-server-crash")));
  await expect(page.getByText(/Port 5173 is already in use/)).toBeVisible({ timeout: 9000 });
  await page.getByRole("button", { name: "Run again npm run dev" }).click();
  await expect(page.frameLocator(frame).getByText("12,486")).toBeVisible();
});

test("a second server gets a tab, and each page keeps its state", async ({ page }) => {
  await page.goto(demo + "&several=1");
  const app = pane(page).frameLocator(frame);
  await expect(app.getByText("12,486")).toBeVisible();
  const tabs = pane(page).getByRole("tab");
  await expect(tabs).toHaveText(["Fieldwork", "localhost:6006"]);
  await expect(tabs.first().locator("img")).toHaveAttribute("src", /^data:image\/svg/);
  await app.getByText("Page views").click();
  await tabs.nth(1).click();
  await expect(app.getByRole("heading", { name: "Components" })).toBeVisible();
  await expect(tabs).toHaveText(["Fieldwork", "Storybook"]);
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("textbox", { name: "Address" })).toHaveValue(/^localhost:6006/);
  await tabs.nth(1).press("ArrowLeft");
  await expect(app.getByText("24,108")).toBeVisible();
  await expect(tabs.first()).toBeFocused();
  // The × shows once the pointer has rested on the tab, as in the strip above.
  // It goes when the pointer leaves, so a hover WebKit lost is made again.
  await expect(async () => {
    await page.mouse.move(0, 0);
    await tabs.nth(1).hover();
    await pane(page).getByRole("button", { name: "Close Storybook" }).click({ timeout: 2000 });
  }).toPass();
  await expect(tabs).toHaveText(["Fieldwork"]);
  await expect(app.getByText("24,108")).toBeVisible();
});

test("closing the last tab closes the preview, which opens again where it was", async ({ page }) => {
  await page.goto(demo);
  const app = pane(page).frameLocator(frame), tab = pane(page).getByRole("tab");
  await app.getByText("Page views").click();
  await expect(tab).toHaveText(["Fieldwork"]);
  await tab.press("Delete");
  await expect(pane(page)).toHaveCount(0);
  await mark(page).click();
  await expect(app.getByText("24,108")).toBeVisible();
});

test("each card has its tabs above it, and nothing overlaps", async ({ page }) => {
  await page.goto(demo + "&several=1");
  await expect(pane(page).getByRole("tab")).toHaveCount(2);
  const strip = page.getByRole("navigation", { name: "Open projects" });
  const edges = async () => ({ strip: (await strip.boundingBox())!, card: (await page.locator(".klide-focus-main").boundingBox())!, pane: (await pane(page).boundingBox())! });
  const { strip: s, card, pane: p } = await edges();
  expect(Math.round(s.x + s.width)).toBe(Math.round(card.x + card.width));
  expect((await pane(page).getByRole("tab").first().boundingBox())!.x).toBeGreaterThan(p.x);
  // The open conversation keeps a readable name, however narrow the strip is.
  expect((await strip.locator("[aria-current=page]").boundingBox())!.width).toBeGreaterThan(125);
  // Expanded, the preview is over the conversation: its tab brings it back.
  await pane(page).getByRole("button", { name: "Expand", exact: true }).click();
  await expect.poll(async () => (await edges()).pane.width).toBeGreaterThan(p.width + 200);
  await strip.locator("[aria-current=page]").click();
  await expect.poll(async () => (await edges()).pane.width).toBe(p.width);
});

test("Esc leaves the expanded view and never closes the preview", async ({ page }) => {
  await page.goto(demo);
  await expect(page.frameLocator(frame).getByText("12,486")).toBeVisible();
  const beside = (await pane(page).boundingBox())!;
  await page.getByRole("button", { name: "Expand", exact: true }).click();
  await expect.poll(async () => (await pane(page).boundingBox())!.width).toBeGreaterThan(beside.width + 200);
  // It takes the conversation's place; the sidebar and window buttons stay free.
  const rail = (await page.getByRole("navigation", { name: "Open projects" }).boundingBox())!;
  expect((await pane(page).boundingBox())!.x).toBeGreaterThanOrEqual(rail.x - 1);
  await page.keyboard.press("Escape");
  await expect.poll(async () => (await pane(page).boundingBox())!.width).toBe(beside.width);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  await expect(pane(page)).toBeVisible();
});

test("the width is remembered, and a double-click resets it", async ({ page }) => {
  await page.goto(demo);
  await expect(page.frameLocator(frame).getByText("12,486")).toBeVisible();
  const width = async () => Math.round((await pane(page).boundingBox())!.width);
  const start = await width();
  const grip = page.getByRole("separator", { name: "Resize preview" });
  // The grip moves with the pane while it slides in, and a drag can miss it.
  await expect(async () => {
    const at = (await grip.boundingBox())!;
    await page.mouse.move(at.x + 4, at.y + 300);
    await page.mouse.down();
    await page.mouse.move(at.x + 124, at.y + 300, { steps: 6 });
    await page.mouse.up();
    await expect.poll(width, { timeout: 1000 }).toBeLessThan(start - 80);
  }).toPass();
  const dragged = await width();
  // One width for every conversation, saved with the other panel sizes.
  await page.getByText("Vibe thinking levels", { exact: true }).first().click();
  await expect(pane(page)).toHaveCount(0);
  await mark(page).click();
  await expect.poll(width).toBe(dragged);
  expect(await page.evaluate(() => localStorage.getItem("klide.previewWidth"))).toBe(String(dragged));
  await expect(async () => {
    await grip.dblclick();
    await expect.poll(width, { timeout: 1000 }).toBe(start);
  }).toPass();
});

test("the address follows a client-side route", async ({ page }) => {
  await page.goto(demo);
  const app = page.frameLocator(frame);
  await expect(app.getByText("12,486")).toBeVisible();
  await app.locator("body").evaluate(() => history.pushState(null, "", "?view=route"));
  await expect(page.getByRole("textbox", { name: "Address" })).toHaveValue(/\?view=route$/);
});

test("the shortcut shows and hides the preview", async ({ page }) => {
  await page.goto(demo);
  await expect(page.frameLocator(frame).getByText("12,486")).toBeVisible();
  await page.keyboard.press("Meta+Shift+KeyB");
  await expect(pane(page)).toHaveCount(0);
  await page.keyboard.press("Meta+Shift+KeyB");
  await expect(pane(page)).toBeVisible();
  // It also works while the app itself has the keyboard.
  await page.frameLocator(frame).getByText("Page views").click();
  await page.keyboard.press("Meta+Shift+KeyB");
  await expect(pane(page)).toHaveCount(0);
});

test("a stopped external server reconnects after verified rediscovery", async ({ page }) => {
  await page.goto(demo);
  await expect(page.frameLocator(frame).getByText("12,486")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-server-offline")));
  await expect(page.getByText(/stopped responding/)).toBeVisible({ timeout: 9000 });
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-server-online")));
  await expect(page.frameLocator(frame).getByText("12,486")).toBeVisible({ timeout: 7000 });
});

test("the preview and the conversation move as one", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(demo);
  await expect(page.locator(frame)).toBeVisible();
  const follow = (leaves: boolean) => page.evaluate(leaves => new Promise<{ card: number; pane: number }[]>(done => {
    const seen: { card: number; pane: number }[] = [], from = performance.now();
    const look = () => {
      seen.push({ card: document.querySelector(".klide-focus-main")!.getBoundingClientRect().right, pane: document.querySelector(".klide-preview-pane")!.getBoundingClientRect().left });
      if (performance.now() - from < 700) requestAnimationFrame(look); else done(seen);
    };
    document.querySelector<HTMLElement>(leaves ? ".klide-preview-pane[data-open] .klide-preview-close" : ".klide-preview-mark > button")!.click();
    requestAnimationFrame(look);
  }), leaves);
  for (const move of ["leaves", "comes"]) {
    const seen = await follow(move === "leaves");
    const cards = seen.map(s => Math.round(s.card));
    expect(new Set(cards).size, `the card glides as the preview ${move}`).toBeGreaterThan(4);
    const { card, pane } = seen[seen.length - 1];
    expect(Math.round(pane - card)).toBe(8);
    // The gap holds on the way, to a few milliseconds of travel, however busy the
    // machine is: both have one start.
    const drift = seen.slice(3).map(s => Math.abs(s.pane - s.card - 8));
    expect(Math.max(...drift)).toBeLessThan(25);
  }
});

test("expanding a preview that is still coming in glides too", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(demo);
  await expect(page.frameLocator(frame).getByText("12,486")).toBeVisible();
  await shut(page).click();
  await expect(pane(page)).toHaveCount(0);
  const widths = await page.evaluate(() => new Promise<number[]>(done => {
    const seen: number[] = [], pane = document.querySelector(".klide-preview-pane")!;
    document.querySelector<HTMLElement>(".klide-preview-mark > button")!.click();
    setTimeout(() => {
      seen.push(Math.round(pane.getBoundingClientRect().width));
      pane.querySelector<HTMLElement>('[aria-label="Expand"]')!.click();
      const from = performance.now();
      const look = () => {
        seen.push(Math.round(pane.getBoundingClientRect().width));
        if (performance.now() - from < 700) requestAnimationFrame(look); else done(seen);
      };
      requestAnimationFrame(look);
    }, 250);
  }));
  // Late into the first move, the second still starts from its own beginning.
  const from = widths[0], to = widths[widths.length - 1];
  expect(to).toBeGreaterThan(from + 200);
  expect(widths[3] - from).toBeLessThan((to - from) * 0.6);
});

test("the open tab joins the card cleanly at its corners", async ({ page }) => {
  await page.goto(demo + "&states=1");
  await expect(pane(page)).toBeVisible();
  const strip = page.getByRole("navigation", { name: "Open projects" });
  const corners = () => page.locator(".klide-focus-main").evaluate(el => [getComputedStyle(el).borderTopLeftRadius, getComputedStyle(el).borderTopRightRadius]);
  await expect.poll(corners).toEqual(["10px", "10px"]);
  await page.waitForTimeout(900); // The strip has settled in its new width.
  // Scrolled until the open tab stands on the corner, the corner is square.
  await strip.evaluate(el => { el.scrollLeft += el.querySelector("[aria-current=page]")!.getBoundingClientRect().left - el.getBoundingClientRect().left - 2; });
  await expect.poll(corners).toEqual(["0px", "10px"]);
  await strip.evaluate(el => { el.scrollLeft = 0; });
  await expect.poll(corners).toEqual(["10px", "10px"]);
});

test("the open tab is always whole in the strip", async ({ page }) => {
  await page.setViewportSize({ width: 1080, height: 800 });
  await page.goto(demo + "&states=1");
  await expect(pane(page)).toBeVisible();
  const strip = page.getByRole("navigation", { name: "Open projects" });
  const inside = () => strip.evaluate(el => {
    const box = el.getBoundingClientRect(), tab = el.querySelector("[aria-current=page]")!.getBoundingClientRect();
    return tab.left >= box.left && tab.right <= box.right;
  });
  for (const title of ["Release notes", "Build a responsive overview", "Usage stats"]) {
    await page.locator(".klide-focus-rail").getByText(title).first().click();
    if (!await pane(page).count()) await mark(page).click();
    await expect(pane(page)).toBeVisible();
    await expect.poll(inside, title).toBe(true);
  }
});

test("the strip scrolls no further than the open tab needs", async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 800 });
  await page.goto("/preview/workspace-app.html?states=1&server=1");
  const strip = page.getByRole("navigation", { name: "Open projects" });
  const scrolled = () => strip.evaluate(el => el.scrollLeft);
  await expect(strip.locator("[aria-current=page]")).toBeVisible();
  await page.waitForTimeout(700); // The widths have settled.
  expect(await scrolled()).toBe(0);
  // Scrolled by hand it stays there, also when the window changes size.
  await strip.evaluate(el => { el.scrollLeft = 100; });
  await page.waitForTimeout(300);
  await page.setViewportSize({ width: 780, height: 800 });
  await page.waitForTimeout(800);
  expect(await scrolled()).toBe(100);
});

test("closing the preview gives the strip back its place", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.goto("/preview/workspace-app.html?states=1&server=1");
  const strip = page.getByRole("navigation", { name: "Open projects" });
  const scrolled = () => strip.evaluate(el => el.scrollLeft);
  await page.locator(".klide-ws-tab > .klide-ws-run").nth(3).click();
  await mark(page).click();
  await expect(pane(page)).toBeVisible();
  await expect.poll(scrolled).toBeGreaterThan(5);
  await shut(page).click();
  await expect(pane(page)).toHaveCount(0);
  await expect.poll(scrolled).toBe(0);
});

const corner = (page: Page) => page.evaluate(() => {
  const box = (q: string) => { const r = document.querySelector(q)?.getBoundingClientRect(); return r && { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width }; };
  return { mark: box(".klide-preview-mark > button")!, result: box(".klide-result-entry .klide-result-mark")!, card: box(".klide-focus-main")!, strip: box(".klide-ws-strip")!, composer: box("textarea")!, text: box("[data-conversation-message]")! };
});

test("the preview's mark is in the conversation's corner before it was ever opened", async ({ page }) => {
  await page.goto("/preview/workspace-app.html?states=1&server=1");
  await page.locator(".klide-ws-tab > .klide-ws-run").first().click();
  await expect(mark(page)).toBeVisible();
  await expect(pane(page)).toHaveCount(0);
  const at = await corner(page);
  expect(at.mark.top - at.card.top).toBeCloseTo(16, 0);
  expect(at.card.right - at.mark.right).toBeCloseTo(18, 0);
  // Nothing comes between the tabs and their card.
  expect(Math.abs(at.card.top - at.strip.bottom)).toBeLessThanOrEqual(1.5);
});

test("the mark stands in one row with the result's, and never sits on the text", async ({ page }) => {
  await page.goto("/preview/workspace-app.html?result=1&server=1");
  await page.getByText("Workspace view", { exact: true }).first().click();
  await page.getByRole("button", { name: "Close the side panel" }).click();
  await expect.poll(async () => { const at = await corner(page); return at.result && [at.mark.right - at.result.left, at.result.top - at.mark.top].map(Math.round); }).toEqual([6, 0]);
  // Alone in the corner, it takes a band at the top only where the text would reach it.
  await page.goto("/preview/workspace-app.html?server=1");
  await page.getByText("Workspace view", { exact: true }).first().click();
  await expect(mark(page)).toBeVisible();
  for (const width of [1440, 1100, 1000, 820]) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(async () => { const at = await corner(page); return at.mark.left - at.text.right > 8 || at.text.top - at.mark.bottom > 4; }, `${width}px wide`).toBe(true);
  }
});

test("the preview takes the side panel's place, and gives it back", async ({ page }) => {
  await page.goto("/preview/workspace-app.html?preview=1&result=1");
  await expect(page.frameLocator(frame).getByText("12,486")).toBeVisible();
  const panel = page.getByRole("button", { name: "Close the side panel" }), folded = page.getByRole("button", { name: /^Open the side panel/ });
  // No room for both: the panel waits as its mark and the chat stays readable.
  await expect(folded).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expect.poll(async () => (await corner(page)).composer.width).toBeGreaterThan(300);
  await shut(page).click();
  await expect(panel).toBeVisible();
  await expect(folded).toHaveCount(0);
  // Its mark brings it back too, and the preview steps aside with its page alive.
  await mark(page).click();
  await expect(pane(page)).toBeVisible();
  await page.frameLocator(frame).getByText("Page views").click();
  await folded.click();
  await expect(pane(page)).toHaveCount(0);
  await expect(panel).toBeVisible();
  await mark(page).click();
  await expect(page.frameLocator(frame).getByText("24,108")).toBeVisible();
  // Closed by hand, it stays closed.
  await shut(page).click();
  await panel.click();
  await mark(page).click();
  await expect(pane(page)).toBeVisible();
  await shut(page).click();
  await page.waitForTimeout(700);
  await expect(folded).toBeVisible();
});

test("with room for both, the side panel stays open beside the preview", async ({ page }) => {
  await page.setViewportSize({ width: 2200, height: 920 });
  await page.goto("/preview/workspace-app.html?preview=1&result=1");
  await expect(page.frameLocator(frame).getByText("12,486")).toBeVisible();
  await expect(page.getByRole("button", { name: "Close the side panel" })).toBeVisible();
});

// At 1440 and 1200 neither half has room for its panel beside 560px of text,
// with or without a preview: the panels come back all the same.
for (const width of [1800, 1440, 1200]) test(`in a split ${width}px wide, both side panels make room for one preview`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await page.goto("/preview/workspace-app.html?states=1&result=1&server=1");
  const tabs = page.locator(".klide-ws-tab > .klide-ws-run");
  await tabs.nth(0).click();
  await expect(mark(page)).toHaveCount(1);
  await tabs.nth(1).click({ modifiers: ["Meta"] });
  await expect(mark(page)).toHaveCount(2);
  const panels = page.getByRole("button", { name: "Close the side panel" }), folded = page.getByRole("button", { name: /^Open the side panel/ });
  await expect(panels).toHaveCount(2);
  await mark(page).first().click();
  await expect(folded).toHaveCount(2);
  // There is one place for a preview: the other half's takes it.
  await mark(page).click();
  await expect(pane(page)).toHaveCount(1);
  await expect(mark(page)).toHaveCount(1);
  // Either one brings the panels back, and the preview steps aside.
  await folded.last().click();
  await expect(pane(page)).toHaveCount(0);
  await expect(panels).toHaveCount(2);
  // So does closing the preview itself.
  await mark(page).first().click();
  await expect(folded).toHaveCount(2);
  await shut(page).click();
  await expect(panels).toHaveCount(2);
  await expect(folded).toHaveCount(0);
});

test("the mark is there only while the app runs", async ({ page }) => {
  await page.goto("/preview/workspace-app.html?server=0");
  await page.getByText("Workspace view", { exact: true }).first().click();
  await expect(page.locator("textarea")).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(mark(page)).toHaveCount(0);
  // The shortcut still opens the pane, which waits for the app.
  await page.keyboard.press("Meta+Shift+KeyB");
  await expect(page.getByText("Your app is not running")).toBeVisible();
  await shut(page).click();
  await expect(pane(page)).toHaveCount(0);
  await expect(mark(page)).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-server-online")));
  await expect(mark(page)).toBeVisible({ timeout: 8000 });
  // Known for the project, so the next conversation has it at once.
  await page.getByText("Usage stats", { exact: true }).first().click();
  await expect(mark(page)).toBeVisible({ timeout: 1000 });
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-server-offline")));
  await expect(mark(page)).toHaveCount(0, { timeout: 9000 });
});

// ── an agent looks at the page, or uses it ──

type Reply = { error?: string; dispatched?: boolean; jpeg?: string; report?: any; comparison?: any };
const ask = (page: Page) => page.getByRole("dialog", { name: "Share the page" });
const allow = (page: Page) => page.getByRole("dialog", { name: "Allow an action" });
const stopSharing = (page: Page) => page.getByRole("button", { name: "Stop sharing with Kit" });

async function openForAgent(page: Page, theme = "klide-light") {
  await page.goto(`/preview/workspace-app.html?preview=agent&theme=${theme}`);
  await expect(page.locator('[data-agent-fixture="ready"]')).toBeAttached();
  const app = page.frameLocator(frame);
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-preview-request")));
    await expect(app.getByText("12,486")).toBeVisible({ timeout: 900 });
  }).toPass({ timeout: 7000 });
  return app;
}
const send = (page: Page, detail: object = {}) => page.evaluate(d => {
  delete document.body.dataset.inspection;
  window.dispatchEvent(new CustomEvent("fixture-inspect", { detail: d }));
}, detail);
async function reply(page: Page): Promise<Reply> {
  await expect(page.locator("body")).toHaveAttribute("data-inspection", /.+/, { timeout: 12_000 });
  return JSON.parse((await page.locator("body").getAttribute("data-inspection"))!);
}
const look = async (page: Page, detail: object = {}) => { await send(page, detail); return reply(page); };
const share = async (page: Page, detail: object = {}) => { await send(page, detail); await ask(page).getByRole("button", { name: "Share", exact: true }).click(); return reply(page); };
/** The picture the window would take: one plain colour. */
const paint = (page: Page, color: string) => page.evaluate(c => {
  const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d")!;
  ctx.fillStyle = c; ctx.fillRect(0, 0, canvas.width, canvas.height);
  document.body.dataset.sampleJpeg = canvas.toDataURL("image/jpeg").split(",")[1];
}, color);

test("an agent sees the page only after a yes, without what is private", async ({ page }) => {
  const app = await openForAgent(page);
  await send(page);
  await ask(page).getByRole("button", { name: "Don’t share" }).click();
  expect((await reply(page)).error).toContain("said no");

  await page.route("**/missing-api?*", route => route.fulfill({ status: 503, body: "private-body" }));
  await page.route("**/slow", () => {});
  await app.locator("body").evaluate(async () => {
    await fetch("/missing-api?token=secret-example");
    console.error("Example error token=secret-example");
    // Cancelled by the app itself, as when a search is typed over.
    const old = new XMLHttpRequest();
    old.open("GET", "/slow"); old.send(); old.abort();
    const stop = new AbortController();
    const gone = fetch("/slow", { signal: stop.signal }).catch(() => {});
    stop.abort(); await gone;
  });
  const first = await share(page);
  expect(first.jpeg).toBeUndefined();
  expect(first.report.noScreenshot).toBe("it could not be taken");
  expect(first.report.errors.map((e: { kind: string; message: string }) => `${e.kind} ${e.message}`)).toEqual(["network fetch 503 /missing-api", "console Example error token=[redacted]"]);
  expect(JSON.stringify(first)).not.toMatch(/secret-example|private-body/);

  await paint(page, "white");
  expect((await look(page)).jpeg).toBeTruthy();
  await app.getByText("12,486").evaluate(el => el.setAttribute("data-klide-private", ""));
  const hidden = await look(page);
  expect(hidden.jpeg).toBeUndefined();
  expect(JSON.stringify(hidden)).not.toContain("12,486");
  await app.locator("[data-klide-private]").evaluate(el => el.removeAttribute("data-klide-private"));

  // A picture is of the window, so nothing of Klide's may lie on the page.
  await page.locator(frame).evaluate(f => {
    const at = f.getBoundingClientRect(), tip = document.createElement("div");
    tip.id = "cover"; tip.setAttribute("role", "tooltip"); tip.textContent = "Private tooltip";
    tip.style.cssText = `position:fixed;left:${at.left + 50}px;top:${at.top + 50}px;z-index:99999;pointer-events:none`;
    document.body.append(tip);
  });
  expect((await look(page)).error).toContain("covers");
  await page.locator("#cover").evaluate(el => el.remove());

  // Behind another window nothing is drawn: it says so instead of waiting for a frame.
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    (window as unknown as { raf: unknown }).raf = window.requestAnimationFrame;
    window.requestAnimationFrame = () => 0;
  });
  expect((await look(page)).error).toContain("hidden behind another");
  await page.evaluate(() => {
    delete (document as { hidden?: boolean }).hidden;
    window.requestAnimationFrame = (window as unknown as { raf: typeof requestAnimationFrame }).raf;
  });

  await stopSharing(page).click();
  await send(page);
  await ask(page).getByRole("button", { name: "Without pictures" }).click();
  expect((await reply(page)).report.noScreenshot).toContain("measurements only");
  await expect(stopSharing(page)).toContainText("Sharing layout");
  // Closing the pane ends it.
  await shut(page).click();
  await mark(page).click();
  await expect(app.getByText("12,486")).toBeVisible();
  await send(page);
  await expect(ask(page)).toBeVisible();
});

test("an error stays in the report until the page loads again", async ({ page }) => {
  const app = await openForAgent(page);
  await page.clock.install();
  await share(page, { verification: "baseline" });
  await app.locator("body").evaluate(() => console.error("Still broken"));
  const broken = await look(page, { verification: "compare" });
  expect(broken.comparison).toMatchObject({ status: "review", attempt: 1, issues: ["console: Still broken"] });
  await page.clock.fastForward(5 * 60_000);
  expect((await look(page, { verification: "compare" })).comparison).toMatchObject({ status: "review", attempt: 2, resolved: [] });
  await send(page, { action: { action: "navigate", path: "/preview/preview-sample.html?view=traffic" } });
  await allow(page).getByRole("button", { name: "Allow once" }).click();
  expect((await reply(page)).dispatched).toBe(true);
  await expect.poll(async () => (await look(page)).report?.errors?.length).toBe(0);
  expect((await look(page, { verification: "compare" })).comparison).toMatchObject({ status: "clear", resolved: ["console: Still broken"] });
});

test("an action waits for its yes as long as it takes, and only then acts, once", async ({ page }) => {
  const app = await openForAgent(page);
  await page.clock.install();
  const tab = (await share(page)).report.elements.find((e: { label: string }) => e.label === "Page views").target;
  const click = { action: { action: "click", target: tab } };
  await send(page, click);
  await expect(allow(page)).toContainText("Click “Page views”");
  const before = await page.evaluate(() => (window as unknown as { fixtureAsked: number }).fixtureAsked);
  for (let minute = 0; minute < 10; minute++) await page.clock.runFor(60_000);
  await expect(allow(page)).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { fixtureAsked: number }).fixtureAsked)).toBeGreaterThan(before + 60);
  await expect(app.getByText("12,486")).toBeVisible();
  await allow(page).getByRole("button", { name: "Allow once" }).click();
  expect(await reply(page)).toEqual({ dispatched: true });
  await expect(app.getByText("24,108")).toBeVisible();

  // The next look says what it changed, and that is no attempt at a repair.
  const after = (await look(page)).comparison;
  expect(after).toMatchObject({ status: "clear", attempt: 0 });
  expect(after.changes.join()).toContain("24,108");
  expect((await look(page)).comparison).toBeUndefined();
  // A spent target is no target.
  expect((await look(page, click)).error).toContain("preview_inspect first");
});

test("a question goes away with the run that asked, and a late yes does nothing", async ({ page }) => {
  await openForAgent(page);
  await share(page);
  const scroll = { action: { action: "scroll", deltaY: 200 } };
  await send(page, scroll);
  await expect(allow(page)).toBeVisible();
  await page.evaluate(() => { document.body.dataset.runStopped = "true"; });
  await expect(allow(page)).toHaveCount(0, { timeout: 8000 });
  await page.evaluate(() => { delete document.body.dataset.runStopped; document.body.dataset.cancelled = "true"; });
  await send(page, scroll);
  await allow(page).getByRole("button", { name: "Allow once" }).click();
  expect((await reply(page)).error).toContain("nothing was done");
});

test("an agent fills, sizes and scrolls the page it saw, not one that changed", async ({ page }) => {
  const app = await openForAgent(page);
  const act = async (action: object) => {
    await send(page, { action });
    await allow(page).getByRole("button", { name: "Allow once" }).click();
    return reply(page);
  };
  await share(page);
  expect(await act({ action: "viewport", size: "phone" })).toEqual({ dispatched: true });
  expect((await look(page)).report.viewport.width).toBe(390);
  await app.locator("body").evaluate(body => {
    body.style.minHeight = "2000px";
    const field = document.createElement("input");
    field.placeholder = "Find a page";
    field.style.cssText = "position:fixed;top:10px;left:8px;z-index:5";
    field.addEventListener("input", () => { field.dataset.changed = "yes"; });
    body.append(field);
  });
  const field = app.getByPlaceholder("Find a page");
  const target = async () => (await look(page)).report.elements.find((e: { action?: string }) => e.action === "fill").target;
  expect(await act({ action: "fill", target: await target(), value: "Test phrase" })).toEqual({ dispatched: true });
  await expect(field).toHaveValue("Test phrase");
  await expect(field).toHaveAttribute("data-changed", "yes");
  expect(JSON.stringify(await look(page))).not.toContain("Test phrase");

  await send(page, { action: { action: "fill", target: await target(), value: "Other" } });
  await expect(allow(page)).toBeVisible();
  await field.evaluate(el => el.setAttribute("type", "password"));
  await allow(page).getByRole("button", { name: "Allow once" }).click();
  expect((await reply(page)).error).toContain("nothing was done");
  await field.evaluate(el => el.remove());
  await look(page);
  expect(await act({ action: "scroll", deltaY: 200 })).toEqual({ dispatched: true });
  expect((await look(page)).report.viewport.scrollY).toBe(200);
});

test("a change is held against its baseline until sharing stops", async ({ page }) => {
  const app = await openForAgent(page);
  await paint(page, "white");
  expect((await share(page, { verification: "baseline" })).jpeg).toBeTruthy();
  await app.locator("body").evaluate(el => { el.style.minWidth = "1300px"; });
  await paint(page, "black");
  const broken = (await look(page, { verification: "compare" })).comparison;
  expect(broken).toMatchObject({ status: "review", attempt: 1, changedPercent: 100 });
  expect(broken.issues).toContain("The page is wider than its view");
  expect(broken.images).toHaveLength(2);
  await app.locator("body").evaluate(el => { el.style.minWidth = ""; });
  await paint(page, "white");
  const fixed = (await look(page, { verification: "compare" })).comparison;
  expect(fixed).toMatchObject({ status: "clear", attempt: 2, changedPercent: 0 });
  expect(fixed.resolved).toEqual(broken.issues);
  const measured = await look(page, { verification: "compare", screenshot: false });
  expect(measured.jpeg).toBeUndefined();
  expect(measured.comparison.images).toBeUndefined();
  await stopSharing(page).click();
  expect((await share(page, { verification: "compare" })).error).toContain("no baseline");
});
