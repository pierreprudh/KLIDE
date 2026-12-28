import { test, expect, type Page } from "@playwright/test";

async function credentials(page: Page, query = "") {
  await page.goto(`/preview/where-it-runs.html?settings=1&multiAgents=1&apiReady=1${query}`);
  await page.getByRole("button", { name: "Manage", exact: true }).click();
  await page.getByRole("button", { name: "Credentials", exact: true }).click();
  await expect(page.getByRole("region", { name: "API key sync", exact: true })).toBeVisible();
}

test("a machine is given one self-hosted model at a time, and a refusal says why", async ({ page }) => {
  await credentials(page, "&selfHosted=1&theme=dark");
  const card = page.getByRole("region", { name: "Self-hosted models", exact: true });
  const lab = card.getByRole("checkbox", { name: /^Lab/ });
  await expect(lab).not.toBeChecked();
  await lab.click();
  await expect(lab).toBeChecked();
  await expect(card.getByText("In sync", { exact: true })).toBeVisible();
  await card.getByRole("checkbox", { name: /^Laptop only/ }).click();
  await expect(card.getByRole("alert")).toContainText("an address only this Mac can reach");
  await expect(card.getByRole("checkbox", { name: /^Laptop only/ })).not.toBeChecked();
  await expect(lab).toBeChecked();
  await lab.click();
  await expect(lab).not.toBeChecked();
  await page.setViewportSize({ width: 390, height: 950 });
  expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("without a self-hosted endpoint the card is not there", async ({ page }) => {
  await credentials(page);
  await expect(page.getByRole("region", { name: "Self-hosted models", exact: true })).toHaveCount(0);
});
