import { test, expect, type Page } from "@playwright/test";

const composer = (page: Page) => page.locator('textarea[data-ai-composer="true"]');
const turns = (page: Page) => page.evaluate(() => (window as any).__turns);
const userTurn = (page: Page) => page.getByText("check the diff", { exact: true });

async function edit(page: Page, text: string) {
  await userTurn(page).hover();
  await page.getByRole("button", { name: /^Edit/ }).first().click();
  const box = page.locator('textarea:not([data-ai-composer="true"])').first();
  await box.fill(text);
  await box.press("Meta+Enter");
}

test("an edited message replaces the old one and leaves the draft alone", async ({ page }) => {
  await page.goto("/preview/turn-origins.html");
  await composer(page).fill("half a thought");
  await edit(page, "check only the tests");
  await expect(page.getByText("Answer 1", { exact: true })).toBeVisible();
  await expect(page.getByText("check only the tests", { exact: true })).toHaveCount(1);
  await expect(userTurn(page)).toHaveCount(0);
  await expect(composer(page)).toHaveValue("half a thought");
  expect(await turns(page)).toHaveLength(1);
});

test("a retry keeps the role and files, and the draft", async ({ page }) => {
  await page.goto("/preview/turn-origins.html");
  await composer(page).fill("half a thought");
  await userTurn(page).hover();
  await page.getByRole("button", { name: "Retry from here" }).first().click();
  await expect(page.getByText("Answer 1", { exact: true })).toBeVisible();
  const [request] = await turns(page);
  expect(request.systemPrompt).toContain('delegated subagent ("reviewer")');
  expect(JSON.stringify(request)).toContain("notes.md");
  await expect(userTurn(page)).toHaveCount(1);
  await expect(composer(page)).toHaveValue("half a thought");
});

test("a subagent named inside a message keeps the limits from Settings", async ({ page }) => {
  await page.goto("/preview/turn-origins.html");
  await composer(page).fill("Fix it, then @tester run the tests");
  await composer(page).press("Enter");
  await expect.poll(async () => (await turns(page)).length).toBe(2);
  for (const request of await turns(page)) {
    expect(request).toMatchObject({ disabledTools: ["run_command"], runCostCapUsd: 2 });
  }
  await expect(composer(page)).toHaveValue("");
});

test("a server that does not start loses nothing", async ({ page }) => {
  await page.goto("/preview/turn-origins.html?server=down&first=1");
  await expect(composer(page)).toHaveValue("Explain this project");
  await page.goto("/preview/turn-origins.html?server=down");
  await edit(page, "check only the tests");
  await expect(page.locator('textarea:not([data-ai-composer="true"])').first()).toHaveValue("check only the tests");
  await expect(page.getByText("The diff looks fine.")).toBeVisible();
  expect(await turns(page)).toHaveLength(0);
});
