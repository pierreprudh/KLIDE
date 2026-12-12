import { test, expect } from "@playwright/test";

// Render Welcome itself. Only the Tauri boundary is simulated.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    let refused = false;
    let clones = 0;
    (window as any).__TAURI_INTERNALS__ = {
      async invoke(cmd: string, args: Record<string, string>) {
        switch (cmd) {
          case "app_user_info": return { username: "Alex Morgan", hostname: "Mac" };
          case "github_current_user": return { login: "alex", avatarUrl: "" };
          case "github_accounts": return { active: "alex", pinned: null, logins: ["alex", "studio"] };
          case "github_set_account": return { login: args.login, avatarUrl: "" };
          case "github_repositories": return [{ full_name: args.login + "/atlas", private: true }];
          case "ai_subscription_status": return { installed: true, connected: true, detail: "Signed in" };
          case "accounts_list": return { accounts: [{ name: "Office", active: false, identity: { email: "alex@example.com" } }] };
          case "ai_provider_models": return ["model-A", "model-B"];
          case "plugin:dialog|open": return "/Code";
          case "project_clone":
            if (++clones > 1 || args.githubLogin !== "studio") throw Error("Unexpected clone");
            return "/Code/atlas";
          case "account_activate":
            if (!refused) {
              refused = true;
              throw Error("A session is live");
            }
            return;
          case "list_dir": return [];
          default: throw Error(cmd);
        }
      },
    };
  });
  await page.goto("/preview/welcome.html?first");
});

test("retries a refused login without cloning twice", async ({ page }) => {
  await page.getByLabel("GitHub account").selectOption("studio");
  await page.getByLabel("Email").fill("alex@studio.example");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: /Codex/ }).click();
  await page.getByLabel("Login", { exact: true }).selectOption("Office");
  await page.getByLabel("Default model").selectOption("model-B");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: /studio\/atlas/ }).click();
  await page.getByRole("button", { name: "Clone and open" }).click();
  await expect(page.getByRole("alert")).toContainText("session is live");
  await page.getByRole("button", { name: "Open project" }).click();
  await expect(page).toHaveTitle("Opened /Code/atlas");
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("klide.spaces")!));
  expect(saved).toMatchObject([{ github: "studio", account: "Office", provider: "codex", model: "model-B", lastRoot: "/Code/atlas" }]);
});

test("a local folder and model need no GitHub account", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel("GitHub account").selectOption("");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: /Local models/ }).click();
  await page.getByLabel("Default model").selectOption("model-B");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: /Choose a folder/ }).click();
  await page.getByRole("button", { name: "Open project" }).click();
  await expect(page).toHaveTitle("Opened /Code");
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("klide.spaces")!));
  expect(saved).toMatchObject([{ github: "", provider: "ollama", model: "model-B", lastRoot: "/Code" }]);
});
