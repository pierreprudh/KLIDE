import { test, expect, type Page } from "@playwright/test";

// Someone who chose "Choose later" in setup: nothing installed, no key, no
// local model. Only the Tauri boundary is simulated.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    let callback = 0;
    let key = false;
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    (window as any).__TAURI_INTERNALS__ = {
      transformCallback: () => ++callback,
      unregisterCallback() {},
      async invoke(cmd: string, args: Record<string, any>) {
        switch (cmd) {
          case "plugin:event|listen": return ++callback;
          case "plugin:event|unlisten":
          case "menu_sync_projects":
          case "conversations_write": return;
          case "agent_worker_statuses":
          case "agent_schedule_list":
          case "list_dir": return [];
          case "conversations_load": return { json: "[]", skipped: 0 };
          case "git_status": return { branch: "main", files: [], ahead: 0, behind: 0 };
          case "app_user_info": return { username: "Alex Morgan", hostname: "Mac" };
          case "github_accounts": return { active: null, pinned: null, logins: [] };
          case "accounts_list": return { accounts: [] };
          case "ai_subscription_status": return {
            provider: args.provider, installed: false, connected: false, loginOptions: [],
            installable: args.provider === "claude-code", detail: "Not installed",
          };
          case "ai_local_model_options": return args.provider === "ollama"
            ? { running: true, models: ["model-A"] } : { running: false, models: [] };
          case "ai_test_local_model": return;
          case "ai_provider_key_status": return { hasKey: key && args.provider === "openrouter" };
          case "provider_keys_add": key = true; return { keys: [{ id: "1", label: "Personal" }], main: "1" };
          case "ai_provider_models":
            if (key && args.provider === "openrouter") return ["model-A", "model-B"];
            throw "Could not reach the server";
          case "plugin:dialog|open": return "/Code/atlas";
          default: throw Error(cmd);
        }
      },
    };
  });
});

async function skipSetup(page: Page) {
  await page.setViewportSize({ width: 1180, height: 800 });
  await page.goto("/");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Choose later" }).click();
  await page.getByRole("button", { name: /Choose a folder/ }).click();
  await page.getByRole("button", { name: "Open project" }).click();
  await page.getByRole("textbox", { name: /Describe a task/ }).fill("Explain this repository");
}

test("a skipped model says why the message cannot go, and connects one in place", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.stack || e.message));
  await skipSetup(page);
  const send = page.getByRole("button", { name: "Send task" });
  await expect(page.getByText("Ollama has no model ready.")).toBeVisible();
  await expect(send).toBeDisabled();

  await page.getByRole("button", { name: "Connect a model" }).click();
  const dialog = page.getByRole("dialog", { name: "Connect a model" });
  const use = dialog.getByRole("button", { name: "Use this model" });
  await expect(use).toBeDisabled();
  await dialog.getByRole("button", { name: /API key/ }).click();
  await dialog.getByRole("textbox", { name: "API key" }).fill("test-key");
  await dialog.getByRole("button", { name: "Save key" }).click();
  await dialog.getByRole("combobox", { name: "Default model" }).click();
  await page.getByRole("option", { name: "model-B" }).click();
  await use.click();

  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".klide-composer-blocker")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: /Describe a task/ })).toHaveValue("Explain this repository");
  await expect(page.locator(".klide-focus-composer-footer")).toContainText("OpenRouter");
  await expect(page.locator(".klide-focus-composer-footer")).toContainText(/model-B/i);
  await expect(send).toBeEnabled();
  expect(errors).toEqual([]);
});

test("Escape closes one layer at a time", async ({ page }) => {
  await skipSetup(page);
  await page.getByRole("button", { name: "Connect a model" }).click();
  const dialog = page.getByRole("dialog", { name: "Connect a model" });
  await dialog.getByRole("button", { name: /API key/ }).click();
  await dialog.getByRole("combobox", { name: "Provider" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(dialog).toBeVisible();

  await dialog.getByRole("button", { name: "Install", exact: true }).click();
  const install = page.getByRole("dialog", { name: "Install Claude Code" });
  await expect(install).toBeVisible();
  // Focus stays in the window on top, not the one under it.
  await install.getByRole("button", { name: "Cancel" }).focus();
  await expect(install.getByRole("button", { name: "Cancel" })).toBeFocused();
  await install.getByRole("button", { name: "Cancel" }).press("Escape");
  await expect(install).toHaveCount(0);
  await expect(dialog).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("local setup can be revisited after skipping onboarding", async ({ page }) => {
  await skipSetup(page);
  await page.getByRole("button", { name: "Connect a model" }).click();
  const entry = page.getByRole("button", { name: /Local models/ });
  await entry.click();
  const panel = page.getByRole("dialog", { name: "Local models" });
  await panel.getByText("Advanced settings").click();
  await panel.getByRole("combobox", { name: "Local server" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await entry.click();
  await expect(panel).toBeVisible();
  await page.mouse.click(5, 5);
  await entry.click();
  await panel.getByRole("button", { name: "Test model" }).click();
  await panel.getByRole("button", { name: "Use this model" }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.locator(".klide-focus-composer-footer")).toContainText(/model-A/i);
});
