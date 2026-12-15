import { test, expect, type Page } from "@playwright/test";

test("local Focus keeps its controls and sends immediately", async ({ page }) => {
  await page.goto("/preview/where-it-runs.html?state=empty&theme=klide-light");
  const input = page.locator("textarea:visible").first();
  await expect(input).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `artifacts/p01/local-${process.env.P01_STEP ?? "after"}.png` });
  await input.fill("Review the checkout");
  await input.press("Enter");
  await expect(input).toHaveValue("");
});

const picker = (page: Page) => page.getByRole("button", { name: "Where it runs", exact: true });
const build = (page: Page) => page.getByRole("option", { name: "Build", exact: true });
const starts = (page: Page) => page.evaluate(() => (window as any).pair.starts);
const draft = "Check exports overnight";

async function chooseBuild(page: Page) {
  await page.goto("/preview/where-it-runs.html?codexPair&theme=klide-light");
  const input = page.locator("textarea:visible").first();
  await input.fill(draft);
  await picker(page).click();
  await expect(build(page)).toContainText("ChatGPT · 12ab34cd56ef");
  await expect(page.getByRole("option", { name: "Studio" })).toContainText("isn't signed in");
  await expect(page.getByRole("option", { name: "This Mac" })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: "artifacts/p01/machine-menu.png" });
  await build(page).click();
  await expect(picker(page)).toHaveText("Build");
  await expect(page.locator(".klide-machine-detail")).toContainText("ChatGPT");
  return input;
}

test("a stale Codex account requires an explicit choice, then starts once on Build", async ({ page }) => {
  const input = await chooseBuild(page);
  await page.evaluate(() => { (window as any).pair.build.accountHint = "API key · ab9876"; });
  await input.press("Enter");
  await expect(page.locator(".klide-machine-detail")).toContainText("Account changed");
  await expect(input).toHaveValue(draft);
  await input.press("Enter");
  await expect(page.locator(".klide-machine-detail")).toContainText("Account changed");
  expect(await starts(page)).toEqual([]);
  await picker(page).click();
  await expect(build(page)).toContainText("API key");
  await build(page).click();
  await page.evaluate(() => { (window as any).pair.delay = 250; });
  await input.press("Enter");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  expect(await starts(page)).toEqual([{ text: draft, machine: "build" }]);
});

test("lost connection, login and catalog changes keep the draft on Build until recovery", async ({ page }) => {
  const input = await chooseBuild(page);
  for (const [change, blocker] of [
    [{ offline: true }, "Not reached"],
    [{ offline: false, build: { signedIn: false } }, "isn't signed in"],
    [{ build: { signedIn: true } }, "unverified"],
    [{ build: { signedIn: true, accountHint: "ChatGPT · 12ab34cd56ef", models: ["other"] } }, "catalog"],
  ] as const) {
    await page.evaluate((change) => Object.assign((window as any).pair, change), change);
    await input.press("Enter");
    await expect(page.locator(".klide-machine-detail")).toContainText(blocker);
    await expect(picker(page)).toHaveText("Build");
    await expect(input).toHaveValue(draft);
    expect(await starts(page)).toEqual([]);
  }
  await page.evaluate(() => { (window as any).pair.build.models = ["gpt-5.3-codex"]; });
  await input.press("Enter");
  await expect(input).toHaveValue("");
  expect(await starts(page)).toEqual([{ text: draft, machine: "build" }]);
});

test("edits during a remote check cancel the old submission", async ({ page }) => {
  const input = await chooseBuild(page);
  await page.evaluate(() => { (window as any).pair.delay = 400; });
  await input.press("Enter");
  await expect(page.locator(".klide-machine-detail")).toHaveText("Checking…");
  await input.fill("Keep editing");
  await expect(page.locator(".klide-machine-detail")).toContainText("ChatGPT");
  await expect(input).toHaveValue("Keep editing");
  expect(await starts(page)).toEqual([]);
});

test("a remembered offline machine stays selected until an explicit local pick", async ({ page }) => {
  await page.goto("/preview/where-it-runs.html?codexPair&pick=1&offline");
  const input = page.locator("textarea:visible").first();
  await input.fill(draft);
  await expect(picker(page)).toHaveText("Build");
  await expect(page.locator(".klide-machine-detail")).toContainText("Not reached");
  await input.press("Enter");
  await expect(page.locator(".klide-machine-detail")).toContainText("Not reached");
  await expect(input).toHaveValue(draft);
  expect(await starts(page)).toEqual([]);
  await picker(page).click();
  await page.getByRole("option", { name: "This Mac", exact: true }).click();
  await expect(picker(page)).toHaveText("This Mac");
  await input.press("Enter");
  expect(await starts(page)).toEqual([{ text: draft, machine: null }]);
});
