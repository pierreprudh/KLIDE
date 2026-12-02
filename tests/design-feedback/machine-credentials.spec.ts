import { test, expect } from "@playwright/test";

test("credentials lists all four remote agents with account status and versions", async ({ page }) => {
  await page.goto("/preview/where-it-runs.html?settings=1&multiAgents=1&apiReady=1&theme=dark");
  await page.getByRole("button", { name: "Manage", exact: true }).click();
  await page.getByRole("button", { name: "Credentials", exact: true }).click();
  const accounts = page.getByRole("region", { name: "Agent accounts", exact: true });
  for (const name of ["Claude Code", "Codex", "OpenCode", "Vibe"]) {
    await expect(accounts.getByText(name, { exact: true })).toBeVisible();
  }
  await expect(accounts.getByText("Signed in", { exact: true })).toHaveCount(2);
  await expect(accounts.getByText("Not signed in", { exact: true })).toHaveCount(2);
  await expect(accounts.getByText("codex-cli 0.172.0", { exact: true })).toBeVisible();
  const sidebar = (await page.getByRole("navigation", { name: "Machine setup", exact: true }).boundingBox())!;
  const pane = (await page.locator(".klide-machine-setup-pane").boundingBox())!;
  expect(Math.abs(sidebar.height - pane.height)).toBeLessThan(1);
  const rail = (await page.locator(".klide-machine-checklist-track").boundingBox())!;
  expect(Math.abs(rail.height - sidebar.height)).toBeLessThan(1);
  expect(pane.height).toBeLessThanOrEqual(480);
  expect(pane.x - (sidebar.x + sidebar.width)).toBeGreaterThanOrEqual(6);
  const sync = page.getByRole("checkbox", { name: "Sync this Mac’s API keys", exact: true });
  await sync.check();
  await expect(page.getByText("In sync", { exact: true })).toBeVisible();
  await sync.uncheck();
  await expect(sync).not.toBeChecked();
  await page.setViewportSize({ width: 390, height: 950 });
  const form = page.locator(".klide-machine-setup-copy > .klide-machine-credentials");
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(accounts.getByRole("button", { name: "Sign in to Codex", exact: true })).toBeVisible();
});

for (const [name, action] of [["Codex", "signInCodex"], ["OpenCode", "signInOpencode"], ["Vibe", "signInVibe"]]) {
  test(`${name} starts its own remote sign-in action`, async ({ page }) => {
    await page.goto("/preview/where-it-runs.html?settings=1&multiAgents=1&theme=dark");
    await page.getByRole("button", { name: "Manage", exact: true }).click();
    await page.getByRole("button", { name: "Credentials", exact: true }).click();
    // Vibe is signed in in the visual fixture; override only the next check.
    if (name === "Vibe") {
      await page.evaluate(() => {
        const internals = (window as any).__TAURI_INTERNALS__;
        const invoke = internals.invoke;
        internals.invoke = async (command: string, args: unknown) => {
          const result = await invoke(command, args);
          if (command === "machine_check") result.setup.agents.find((agent: any) => agent.id === "vibe").signedIn = false;
          return result;
        };
      });
      await page.getByRole("button", { name: "Check again", exact: true }).click();
    }
    await page.getByRole("button", { name: `Sign in to ${name}`, exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__MACHINE_SETUP_ACTIONS__)).toEqual([action]);
    if (name === "OpenCode") await expect(page.locator(".xterm")).toBeVisible();
  });
}

test("right content scrolls while checklist and footer stay fixed", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto("/preview/where-it-runs.html?settings=1&multiAgents=1&apiReady=1&theme=dark");
  await page.getByRole("button", { name: "Manage", exact: true }).click();
  await page.getByRole("button", { name: "Credentials", exact: true }).click();
  const scroll = page.getByRole("region", { name: "Machine setup content", exact: true });
  const checklist = page.getByRole("navigation", { name: "Machine setup", exact: true });
  const footer = page.locator(".klide-machine-setup-footer");
  const before = { checklist: await checklist.boundingBox(), footer: await footer.boundingBox() };
  await expect.poll(() => scroll.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
  expect(await scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  expect(await checklist.boundingBox()).toEqual(before.checklist);
  expect(await footer.boundingBox()).toEqual(before.footer);
  await expect(page.getByRole("checkbox", { name: "Sync this Mac’s API keys", exact: true })).toBeInViewport();
  await checklist.getByRole("button", { name: "Ready", exact: true }).click();
  await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBe(0);
});
