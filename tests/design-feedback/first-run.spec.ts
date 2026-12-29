import { test, expect, type Page } from "@playwright/test";

// Exercise Welcome alone and the full desktop flow. Only the Tauri boundary is simulated.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    let refused = false;
    let clones = 0;
    let callback = 0;
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    (window as any).__TAURI_INTERNALS__ = {
      transformCallback: () => ++callback,
      unregisterCallback() {},
      async invoke(cmd: string, args: Record<string, string>) {
        switch (cmd) {
          case "plugin:event|listen": return ++callback;
          case "plugin:event|unlisten":
          case "menu_sync_projects":
          case "conversations_write": return;
          case "agent_worker_statuses":
          case "agent_schedule_list": return [];
          case "conversations_load": return { json: "[]", skipped: 0 };
          case "git_status": return { branch: "main", files: [], ahead: 0, behind: 0 };
          case "git_graph": return [{
            hash: "b5e78ff", shortHash: "b5e78ff", parents: [], subject: "Initial commit",
            author: "Alex Morgan", authorEmail: "alex@example.com", timestamp: 1700000000, refs: ["HEAD -> main"],
          }];
          case "app_user_info": return { username: "Alex Morgan", hostname: "Mac" };
          case "github_current_user": return { login: "alex", avatarUrl: "" };
          case "github_accounts": return { active: "alex", pinned: null, logins: ["alex", "studio"] };
          case "github_set_account": return { login: args.login, avatarUrl: "" };
          case "github_repositories": return [{ full_name: args.login + "/atlas", private: true }];
          case "ai_subscription_status": return { installed: true, connected: true, detail: "Signed in" };
          case "accounts_list": return { accounts: [{ name: "Office", active: false, identity: { email: "alex@example.com" } }] };
          case "ai_local_model_options": return args.provider === "ollama"
            ? { running: true, models: ["model-A", "model-B"] } : { running: false, models: [] };
          case "ai_test_local_model":
            if (args.provider !== "ollama" || args.model !== "model-B") throw Error("No response from this model.");
            return;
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
});

async function choose(page: Page, menu: string, option: string) {
  await page.getByRole("combobox", { name: menu, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
  await expect(page.getByRole("listbox")).toHaveCount(0);
}

test("a setup menu works from the keyboard, and Escape closes only the menu", async ({ page }) => {
  await page.goto("/preview/welcome.html?first");
  const menu = page.getByRole("combobox", { name: "GitHub account" });
  await expect(menu).toContainText("@alex");
  await menu.focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(menu).toContainText("@studio");
  await expect(menu).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("option", { name: "@studio" })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Home");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Create your space" })).toBeVisible();
  await expect(menu).toContainText("@studio");
});

test("retries a refused login without cloning twice", async ({ page }) => {
  await page.goto("/preview/welcome.html?first");
  await choose(page, "GitHub account", "@studio");
  await page.getByLabel("Email").fill("alex@studio.example");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: /Codex/ }).click();
  await choose(page, "Login", "Office");
  await choose(page, "Default model", "model-B");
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
  await page.goto("/preview/welcome.html?first");
  await page.setViewportSize({ width: 390, height: 844 });
  await choose(page, "GitHub account", "Use Mac default");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: /Local models/ }).click();
  const testModel = page.getByRole("button", { name: "Test model" });
  await testModel.click();
  await expect(page.getByRole("alert")).toContainText("No response");
  await expect(page.getByRole("button", { name: "Continue" })).toHaveCount(0);
  await page.getByRole("button", { name: /model-B/ }).click();
  await testModel.click();
  await expect(page.getByText("model-B is ready to use.")).toBeVisible();
  await page.getByRole("button", { name: /model-A/ }).click();
  await expect(page.getByRole("button", { name: "Continue" })).toHaveCount(0);
  await page.getByRole("button", { name: /model-B/ }).click();
  await testModel.click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: /Choose a folder/ }).click();
  await page.getByRole("button", { name: "Open project" }).click();
  await expect(page).toHaveTitle("Opened /Code");
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("klide.spaces")!));
  expect(saved).toMatchObject([{ github: "", provider: "ollama", model: "model-B", lastRoot: "/Code" }]);

  // Reopen the saved space, try another local model, and discard that edit.
  await page.reload();
  await page.getByRole("radio", { name: /Personal/ }).click({ button: "right" });
  await page.getByText("Edit space…").click();
  const next = page.getByRole("button", { name: "Continue" });
  await next.click();
  const entry = page.getByRole("button", { name: /Local models/ });
  await expect(entry).toContainText("model-B");
  await entry.click();
  await page.getByRole("button", { name: /model-A/ }).click();
  await page.getByRole("button", { name: "Back" }).click();
  await expect(entry).toContainText("model-B");
  await next.click();
  await page.getByRole("button", { name: "Open project" }).click();
  await expect(page).toHaveTitle("Opened /Code");
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("klide.spaces")!))).toMatchObject([
    { provider: "ollama", model: "model-B" },
  ]);
});

async function openFirstProject(page: Page) {
  await page.goto("/");
  await choose(page, "GitHub account", "@studio");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: /Codex/ }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: /studio\/atlas/ }).click();
  await page.getByRole("button", { name: "Clone and open" }).click();
  await expect(page.getByRole("heading", { name: "What should we build in atlas?" })).toBeVisible();
}

test("the first project offers three editable tasks before sending", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.setViewportSize({ width: 1180, height: 800 });
  await openFirstProject(page);
  await expect(page.getByRole("button", { name: "Send task" })).toBeDisabled();
  const composer = page.getByRole("textbox", { name: /Describe a task/ });
  for (const [label, expected] of [
    [/Explain this repository/, /key files/],
    [/Help me run this project/, /prerequisites/],
    [/Start my first task/, /how to test/],
  ]) {
    const starter = page.getByRole("button", { name: label });
    await starter.click();
    await expect(starter).toHaveAttribute("aria-current", "true");
    await expect(page.locator(".klide-focus-starters [aria-current]")).toHaveCount(1);
    await expect(composer).toHaveValue(expected);
    await expect(composer).toBeFocused();
    await expect(page.getByRole("button", { name: "Send task" })).toBeEnabled();
  }
  await page.setViewportSize({ width: 780, height: 640 });
  await expect.poll(() => composer.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  await expect(page.getByRole("button", { name: /Start my first task/ })).toBeInViewport({ ratio: 1 });
  await composer.fill("My own draft");
  await expect(page.getByRole("button", { name: /Start my first task/ })).toHaveCount(0);
  await expect(page.locator(".klide-focus-starters")).toBeHidden();
  await composer.clear();
  await page.getByRole("button", { name: /Explain this repository/ }).press("Enter");
  await expect(composer).toHaveValue(/key files/);
  await expect(composer).toBeFocused();
  expect(errors).toEqual([]);
});

test("a saved project draft has priority over starters", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('klide.composer-draft.v1:["/Code/atlas","focus-start"]', JSON.stringify({
      text: "Continue my draft", attachments: [],
    }));
  });
  await openFirstProject(page);
  await expect(page.getByRole("textbox", { name: /Describe a task/ })).toHaveValue("Continue my draft");
  await expect(page.getByRole("button", { name: /Explain this repository/ })).toHaveCount(0);
});

test("an attachment-only draft stays intact", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('klide.composer-draft.v1:["/Code/atlas","focus-start"]', JSON.stringify({
      text: "", attachments: [{ path: "notes.txt", content: "Check this file" }],
    }));
  });
  await openFirstProject(page);
  await expect(page.getByText("notes.txt", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /Start my first task/ })).toHaveCount(0);
});

test("returning projects show conversations and keep Git accessible in Focus", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("klide-conversations", JSON.stringify([{
      id: "prior", title: "Trace the parser", cwd: "/Code/atlas", provider: "codex",
      updatedAt: Date.now(), msgs: [{ role: "user", content: "Trace the parser" }],
    }]));
  });
  await openFirstProject(page);
  await expect(page.getByText("Continue where you left off")).toBeVisible();
  await expect(page.locator(".klide-focus-home-card")).toContainText("Trace the parser");
  await expect(page.getByRole("button", { name: /Explain this repository/ })).toHaveCount(0);

  await page.locator(".klide-focus-home-card").click();
  await expect(page.getByText("Continue where you left off")).toBeHidden();
  const rail = page.getByRole("complementary");
  await expect(rail.getByRole("button", { name: "Explorer", exact: true })).toHaveCount(0);
  await rail.getByRole("button", { name: "Git", exact: true }).click({ timeout: 5000 });
  await expect(page.getByTitle("Switch branch", { exact: true })).toBeVisible();
});

test("GitHub sign-in keeps the code aligned with its actions and hides the terminal", async ({ page }) => {
  await page.goto("/preview/welcome.html?first");
  await page.evaluate(() => {
    const bridge = (window as any).__TAURI_INTERNALS__;
    const invoke = bridge.invoke.bind(bridge);
    const handlers = new Map<number, (event: unknown) => void>();
    let dataHandler = 0;
    let callback = 1000;
    bridge.transformCallback = (fn: (event: unknown) => void) => {
      handlers.set(++callback, fn);
      return callback;
    };
    bridge.invoke = async (command: string, args: any) => {
      if (command === "plugin:event|listen" && args.event === "pty:data") dataHandler = args.handler;
      if (command === "github_sign_in" || command === "pty_write") {
        const first = command === "github_sign_in";
        const chunk = first ? "? Authenticate Git with your GitHub credentials? (Y/n) " :
          "\r\n! One-time code (TEST-1234) copied to clipboard\r\nPress Enter to open https://github.com/login/device in your browser... ";
        handlers.get(dataHandler)!({ payload: { id: first ? args.terminalId : args.id, chunk } });
        return;
      }
      return invoke(command, args);
    };
  });
  await page.getByRole("button", { name: /Add GitHub account|Sign in to GitHub/ }).click();
  const dialog = page.getByRole("dialog", { name: "Sign in to GitHub" });
  await dialog.getByRole("button", { name: "Skip" }).click();
  await expect(dialog.getByLabel("Setup details")).toHaveCount(0);
  const code = dialog.getByLabel("Sign-in code");
  await expect(code).toContainText("TEST-1234");
  const copy = dialog.getByRole("button", { name: "Copy code" });
  const open = dialog.getByRole("button", { name: "Open GitHub" });
  await expect(open).toBeVisible();
  for (const width of [1210, 390]) {
    await page.setViewportSize({ width, height: 720 });
    const [digits, left, right] = await Promise.all([code.boundingBox(), copy.boundingBox(), open.boundingBox()]);
    expect(Math.abs(digits!.x - left!.x)).toBeLessThan(1);
    expect(Math.abs(digits!.x + digits!.width - right!.x - right!.width)).toBeLessThan(1);
    expect(left!.y).toBe(right!.y);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await dialog.getByRole("button", { name: "Show details" }).click();
  await expect(dialog.getByLabel("Setup details")).toBeVisible();
  await expect(open).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("an expired GitHub login can retry and switch accounts after a denied clone", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => {
    const bridge = (window as any).__TAURI_INTERNALS__;
    const invoke = bridge.invoke.bind(bridge);
    let expired = true;
    bridge.invoke = async (command: string, args: Record<string, string>) => {
      if (command === "github_repositories" && expired) {
        expired = false;
        throw Error("Sign in to GitHub as @alex and try again.");
      }
      if (command === "project_clone" && args.githubLogin === "alex") throw Error("Repository access denied.");
      return invoke(command, args);
    };
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await choose(page, "GitHub account", "@alex");
  await button("Continue").click();
  await button("Choose later").click();
  await expect(page.getByRole("alert")).toContainText("Sign in to GitHub as @alex");
  await button("Retry").click();
  await page.getByRole("button", { name: /alex\/atlas/ }).click();
  await button("Clone and open").click();
  await expect(page.getByRole("alert")).toContainText("Repository access denied");
  expect(await page.evaluate(() => localStorage.getItem("klide.spaces"))).toBeNull();
  await button("Back").click();
  await button("Back").click();
  await choose(page, "GitHub account", "@studio");
  await button("Continue").click();
  await button("Choose later").click();
  await expect(button("Clone and open")).toBeDisabled();
  await expect(page.getByRole("button", { name: /alex\/atlas/ })).toHaveCount(0);
  await page.getByRole("button", { name: /studio\/atlas/ }).click();
  await button("Clone and open").click();
  await expect(page.getByRole("heading", { name: "What should we build in atlas?" })).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("klide.spaces")!))).toMatchObject([
    { github: "studio", lastRoot: "/Code/atlas" },
  ]);
});

test("reopening a space resumes its project without a second clone", async ({ page }) => {
  await openFirstProject(page);
  await page.reload();
  await page.getByRole("radio", { name: /Personal.*@studio/ }).click();
  await expect(page.getByRole("heading", { name: "What should we build in atlas?" })).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("klide.spaces")!))).toMatchObject([
    { provider: "codex", github: "studio", lastRoot: "/Code/atlas" },
  ]);
});

test("the picture follows each step, back and forward, with or without motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/preview/welcome.html?first");
  const shows = (scene: string) => expect(page.locator(".art img").last()).toHaveAttribute("src", new RegExp(`/${scene}`));
  await shows("stones");
  const next = page.getByRole("button", { name: "Continue" });
  const back = page.getByRole("button", { name: "Back" });
  await next.click();
  await back.click();
  await expect(page.getByRole("heading", { name: "Create your space" })).toBeVisible();
  await shows("stones");
  await next.click();
  await shows("swell");
  await page.getByRole("button", { name: "Choose later" }).click();
  await expect(page.locator("nav [aria-current=step]")).toContainText("Projects");
  await shows("shoreline");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await back.click();
  await shows("swell");
  expect(await page.locator(".art img").last().evaluate(img => getComputedStyle(img).animationName)).toBe("none");
});

test("changing the project source moves only what is under the tabs", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 1210, height: 760 });
  await page.goto("/preview/welcome.html?first");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Choose later" }).click();
  await expect(page.getByRole("button", { name: /alex\/atlas/ })).toBeVisible();
  await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))));
  const tops = () => page.evaluate(() => ["h1", ".sources"].map(s => document.querySelector(".klide-setup " + s)!.getBoundingClientRect().top));
  const before = await tops();
  for (const source of ["Local folder", "Clone URL", "GitHub"]) {
    await page.getByRole("button", { name: source, exact: true }).click();
    expect(await tops()).toEqual(before);
    await page.waitForTimeout(400);
    expect(await tops()).toEqual(before);
  }
});

for (const running of [true, false]) {
  test(running ? "local setup prefers a running server to cached MLX weights" : "guided setup waits for consent and verifies the installed model", async ({ page }) => {
    await page.goto("/preview/welcome.html?first");
    await page.evaluate(running => {
      const bridge = (window as any).__TAURI_INTERNALS__;
      const invoke = bridge.invoke.bind(bridge);
      const calls: string[] = (window as any).localCalls = [];
      bridge.invoke = async (cmd: string, args: Record<string, string>) => {
        switch (cmd) {
          case "ai_local_model_options":
            if (args.provider === "lmstudio" && running) return { running: true, models: ["studio"] };
            if (args.provider === "mlx" && running) return { running: false, models: ["cached"] };
            return { running: false, models: args.provider === "llamacpp" ? ["recommended"] : [] };
          case "ai_llamacpp_setup_info":
            return { recommendedModel: running ? null : "recommended", models: [{ id: "recommended", label: "Recommended model", downloadGb: 4, providerRelease: true }] };
          case "ai_local_server_start": calls.push("start " + args.model); return true;
          case "ai_test_local_model": calls.push("test " + args.provider + "/" + args.model); return;
          default: return invoke(cmd, args);
        }
      };
    }, running);
    const next = page.getByRole("button", { name: "Continue" });
    await next.click();
    await page.getByRole("button", { name: /Local models/ }).click();
    await page.getByText("Advanced settings").click();
    await expect(page.getByRole("combobox", { name: "Local server" })).toContainText(running ? "LM Studio" : "llama.cpp");
    if (!running) await expect(page.getByText(/4 GB/)).toBeVisible();
    await expect(next).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).localCalls)).toEqual([]);
    await page.getByRole("button", { name: running ? "Test model" : "Download & test" }).click();
    await expect(next).toBeEnabled();
    expect(await page.evaluate(() => (window as any).localCalls)).toEqual(running
      ? ["test lmstudio/studio"] : ["start recommended", "test llamacpp/recommended"]);
  });
}


test("local setup morphs within Agents and restores the previous login and model", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/preview/welcome.html?first");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: /Codex/ }).click();
  await choose(page, "Login", "Office");
  await choose(page, "Default model", "model-B");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const entry = page.getByRole("button", { name: /Local models/ });
  const landscape = await page.locator(".art .film").elementHandle();
  for (const back of ["Back", "Escape", "Your space"]) {
    await expect(entry).toHaveCSS("view-transition-name", "setup-local-panel");
    await entry.click();
    await expect(page.getByRole("region", { name: "Local model settings" })).toHaveCSS("view-transition-name", "setup-local-panel");
    await expect(page.locator('[aria-current="step"]')).toContainText("Agents");
    await expect(entry).toHaveCount(0);
    expect(await landscape?.evaluate(el => el.isConnected)).toBe(true);
    if (back === "Back") await page.getByRole("button", { name: "Back" }).click();
    else if (back === "Escape") await page.keyboard.press("Escape");
    else {
      await page.getByRole("button", { name: "Browse all" }).click();
      await expect(page.getByRole("heading", { name: "Choose a model" })).toBeVisible();
      await page.getByRole("button", { name: /Your space/ }).click();
      await page.getByRole("button", { name: "Continue" }).click();
    }
    await expect(page.getByRole("combobox", { name: "Login" })).toContainText("Office");
    await expect(page.getByRole("combobox", { name: "Default model" })).toContainText("model-B");
  }
});

test("browsing is read-only and the chosen download must reply before continuing", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/preview/welcome.html?first");
  await page.evaluate(() => {
    const bridge = (window as any).__TAURI_INTERNALS__;
    const invoke = bridge.invoke.bind(bridge);
    const calls: string[] = (window as any).localCalls = [];
    bridge.invoke = async (cmd: string, args: Record<string, string>) => {
      switch (cmd) {
        case "ai_llamacpp_setup_info": return {
          machine: { chip: "Apple M3 Pro", memoryGb: 18 }, recommendedModel: "qwen", memoryBudgetGb: 11,
          models: [
            { id: "qwen", label: "Qwen3 8B", memoryGb: 8, downloadGb: 5, providerRelease: true },
            { id: "ministral", label: "Ministral 3 3B", memoryGb: 4.5, downloadGb: 2.15, providerRelease: true },
          ],
        };
        case "ai_llamacpp_select_model": calls.push("select " + args.model); return;
        case "ai_local_server_start":
          calls.push("start " + args.model);
          return new Promise(resolve => { (window as any).finishDownload = () => resolve(true); });
        case "ai_local_setup_progress": return { phase: "model", downloadedBytes: 40, totalBytes: 100 };
        case "ai_test_local_model": calls.push("test " + args.model); return;
        default: return invoke(cmd, args);
      }
    };
  });
  const button = (name: string | RegExp) => page.getByRole("button", { name });
  await button("Continue").click();
  await button(/Local models/).click();
  await expect(page.getByText("Recommended for your Mac")).toBeVisible();
  await button("Browse all").click();
  await expect(page.getByText(/Apple M3 Pro/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "Local model settings" })).toContainText("Qwen3 8B");
  await button("Browse all").click();
  const name = page.locator(".local-name").filter({ hasText: "Ministral 3 3B" });
  await expect(name).toBeVisible();
  const shared = await name.evaluate(el => getComputedStyle(el).viewTransitionName);
  expect(shared).toMatch(/^local-name-/);
  await button(/Ministral/).click();
  await expect(page.getByRole("region").filter({ has: name })).toBeVisible();
  await expect(name).toHaveCSS("view-transition-name", shared);
  expect(await page.evaluate(() => (window as any).localCalls)).toEqual([]);
  await button("Download & test").click();
  await expect(page.getByRole("status")).toContainText("40%");
  await expect(button("Continue")).toHaveCount(0);
  await page.evaluate(() => (window as any).finishDownload());
  await expect(button("Continue")).toBeEnabled();
  expect(await page.evaluate(() => (window as any).localCalls)).toEqual(["select ministral", "start ministral", "test ministral"]);
});
