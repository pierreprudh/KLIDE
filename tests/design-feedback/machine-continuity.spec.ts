import { test, expect, type Page } from "@playwright/test";

async function browse(page: Page) {
  await page.getByRole("button", { name: "Where it runs", exact: true }).click();
  await page.getByRole("option", { name: "Open remote conversation…" }).click();
  const dialog = page.getByRole("dialog", { name: "Open remote conversation" });
  await expect(dialog.getByRole("button", { name: /Add PDF export.*Live/ })).toBeVisible();
  return dialog;
}

test("Focus reopens a live conversation with one copy of each message and no new turn", async ({ page }) => {
  await page.goto("/preview/where-it-runs.html?codexPair&theme=klide-light");
  const input = page.locator("textarea:visible").first();
  await input.fill("Keep my unsent draft");
  for (let i = 0; i < 2; i++) {
    const dialog = await browse(page);
    if (!i) await page.screenshot({ path: "artifacts/p02/open-remote.png" });
    await dialog.getByLabel("Search conversations").fill("pdf");
    await expect(dialog.getByRole("button", { name: /Review keyboard shortcuts/ })).toHaveCount(0);
    if (i === 0) await dialog.getByLabel("Search conversations").press("Enter");
    else await dialog.getByRole("button", { name: /Add PDF export/ }).click();
    await expect.poll(() => page.evaluate(() => (window as any).pair.opened.length)).toBe(i + 1);
    await expect(dialog).toHaveCount(0);
    await expect(input).toHaveValue("Keep my unsent draft");
  }
  const pair = await page.evaluate(() => (window as any).pair);
  expect(pair.starts).toEqual([]);
  expect(pair.placements).toEqual({ export: "build" });
  expect(pair.opened).toHaveLength(2);
  for (const conversation of pair.opened) {
    expect(conversation).toMatchObject({ id: "export", provider: "codex", model: "gpt-5.3-codex", cwd: "/Users/pierre/Documents/Private/pixel-art-editor" });
    expect(conversation.msgs.filter((m: { role: string }) => m.role !== "system").map((m: { content: string }) => m.content)).toEqual(["Add PDF export", "Added a preview."]);
  }
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("klide-conversations") ?? "[]"))).toHaveLength(1);
});

test("narrow dark picker scopes results to the machine and keeps failed opens out of history", async ({ page }) => {
  await page.setViewportSize({ width: 410, height: 660 });
  await page.goto("/preview/where-it-runs.html?codexPair&theme=dark");
  const dialog = await browse(page);
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: "artifacts/p02/open-remote-dark.png" });
  await dialog.getByLabel("Machine", { exact: true }).selectOption("studio");
  await expect(dialog.getByText("No conversations for this project on this machine.")).toBeVisible();
  await dialog.getByLabel("Machine", { exact: true }).selectOption("build");
  await page.evaluate(() => { (window as any).pair.denied = true; });
  await dialog.getByRole("button", { name: /Add PDF export/ }).click();
  await expect(dialog.getByRole("alert")).toContainText("authorization denied");
  expect(await page.evaluate(() => (window as any).pair.opened)).toEqual([]);
  expect(await page.evaluate(() => (window as any).pair.placements)).toEqual({});
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("a local-only project has no new action", async ({ page }) => {
  await page.goto("/preview/where-it-runs.html?state=empty");
  await page.getByRole("button", { name: "Where it runs", exact: true }).click();
  await expect(page.getByRole("option", { name: "Add a machine" })).toBeVisible();
  await expect(page.getByRole("option", { name: "Open remote conversation…" })).toHaveCount(0);
});

test("an older helper updates only on request, then reloads without starting a turn", async ({ page }) => {
  await page.goto("/preview/where-it-runs.html?codexPair");
  await page.getByRole("button", { name: "Where it runs", exact: true }).click();
  await page.evaluate(() => Object.assign((window as any).pair, { oldHost: true, busy: true }));
  await page.getByRole("option", { name: "Open remote conversation…" }).click();
  const dialog = page.getByRole("dialog", { name: "Open remote conversation" });
  const update = dialog.getByRole("button", { name: "Update and retry" });
  await expect(update).toBeVisible();
  expect(await page.evaluate(() => (window as any).pair.updates)).toEqual([]);
  await update.click();
  await expect(dialog.getByRole("button", { name: "Open machine settings" })).toBeVisible();
  await page.evaluate(() => { (window as any).pair.busy = false; });
  await update.click();
  await expect(dialog.getByRole("button", { name: /Add PDF export.*Live/ })).toBeVisible();
  await expect(update).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).pair)).toMatchObject({
    updates: ["build", "build"], starts: [], opened: [], placements: {},
  });
  await page.evaluate(() => { (window as any).pair.offline = true; });
  await dialog.getByRole("button", { name: "Refresh" }).click();
  await expect(dialog.getByRole("alert")).toContainText("connect to Build");
  await expect(update).toHaveCount(0);
});

test("a download without discovery leads to settings instead of another install", async ({ page }) => {
  await page.goto("/preview/where-it-runs.html?codexPair");
  await page.getByRole("button", { name: "Where it runs", exact: true }).click();
  await page.evaluate(() => Object.assign((window as any).pair, { oldHost: true, oldDownload: true }));
  await page.getByRole("option", { name: "Open remote conversation…" }).click();
  const dialog = page.getByRole("dialog", { name: "Open remote conversation" });
  const update = dialog.getByRole("button", { name: "Update and retry" });
  await update.click();
  await expect(dialog.getByRole("alert")).toContainText("newer helper");
  await expect(update).toHaveCount(0);
  await dialog.getByRole("button", { name: "Open machine settings" }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).pair.updates)).toEqual(["build"]);
});
