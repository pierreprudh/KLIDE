import { test, expect, type Page } from "@playwright/test";

// The whole app over a disk made of a Map: only the Tauri boundary is simulated.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("klide-restore-project", "true");
    localStorage.setItem("klide.lastRoot", "/code/app");
    localStorage.setItem("klide.recentFolders", JSON.stringify(["/code/app"]));
    localStorage.setItem("klide-focus-mode", "false");
    const disk = new Map([
      ["/code/app/notes.md", { text: "first line\n", mtimeMs: 1 }],
      ["/code/app/logo.png", { text: "", mtimeMs: 1 }],
    ]);
    const at = (path: string) => {
      const file = disk.get(path);
      if (!file) throw "No such file";
      return file;
    };
    const w = window as any;
    w.disk = disk;
    w.asked = [];
    w.answer = "Cancel";
    w.discarded = [];
    let callback = 0;
    w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    w.__TAURI_INTERNALS__ = {
      transformCallback: () => ++callback,
      unregisterCallback() {},
      async invoke(cmd: string, args: any) {
        switch (cmd) {
          case "plugin:event|listen": return ++callback;
          case "plugin:event|unlisten":
          case "menu_sync_projects":
          case "conversations_write": return;
          case "agent_worker_statuses":
          case "agent_schedule_list": return [];
          case "conversations_load": return { json: "[]", skipped: 0 };
          case "git_status": return { branch: "main", files: [{ path: "notes.md", status: "M", staged: false }], ahead: 0, behind: 0 };
          case "git_discard":
          case "git_discard_file": w.discarded.push(args.path); return;
          case "app_user_info": return { username: "Alex Morgan", hostname: "Mac" };
          case "github_accounts": return { active: null, pinned: null, logins: [] };
          case "accounts_list": return { accounts: [] };
          case "list_dir": return [...disk.keys()].map((path) => ({ name: path.split("/").pop(), isDirectory: false }));
          case "list_dir_batch": return Object.fromEntries(args.paths.map((dir: string) =>
            [dir, [...disk.keys()].map((path) => ({ name: path.split("/").pop(), isDirectory: false }))]));
          case "list_workspace_files": return [...disk.keys()].map((path) => path.slice("/code/app/".length));
          case "path_exists": return disk.has(args.path);
          case "read_text_file": return at(args.path).text;
          case "read_text_files_batch": return Object.fromEntries(args.paths.map((path: string) => [path, at(path).text]));
          case "read_file_data_uri": return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
          case "file_metrics": return Object.fromEntries(args.paths.map((path: string) => {
            const file = disk.get(path);
            return [path, { exists: Boolean(file), mtimeMs: file?.mtimeMs ?? 0, size: file?.text.length ?? 0 }];
          }));
          case "write_text_file":
            if (args.lastSeen && args.lastSeen.text !== (disk.get(args.path)?.text ?? null)) throw "changed, so nothing was written.";
            disk.set(args.path, { text: args.content, mtimeMs: Date.now() }); return;
          case "plugin:dialog|message": {
            w.asked.push(args.title);
            const yes = args.buttons?.OkCancelCustom?.[0];
            return w.answer === "Yes" ? yes ?? "Ok" : "Cancel";
          }
          default: throw Error(cmd);
        }
      },
    };
  });
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
});

async function openByName(page: Page, name: string) {
  // The box loads on first use: typing before it is there goes to the editor.
  const box = page.getByPlaceholder("Search files by name…");
  await page.keyboard.press("Meta+p");
  await expect(box).toBeFocused();
  await page.keyboard.type(name);
  await expect(page.locator(".klide-cmd-input")).toHaveValue(name);
  await page.keyboard.press("Enter");
  await expect(box).toHaveCount(0);
}

test("one tab per file, and what you typed survives a change on disk", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.stack || e.message));
  await page.getByText("notes.md", { exact: true }).first().click();
  await expect(page.locator(".monaco-editor .view-lines").first()).toContainText("first line");
  await openByName(page, "notes");
  await expect(page.getByRole("tab", { name: /notes\.md/ })).toHaveCount(1);

  await page.locator(".monaco-editor .view-lines").first().click();
  await page.keyboard.type("mine ");
  await page.evaluate(() => (window as any).disk.set("/code/app/notes.md", { text: "theirs\n", mtimeMs: 99 }));
  await expect(page.getByText("notes.md changed on disk").first()).toBeVisible({ timeout: 6000 });
  await expect(page.locator(".monaco-editor .view-lines").first()).toContainText("mine");

  const onDisk = () => page.evaluate(() => (window as any).disk.get("/code/app/notes.md").text);
  await page.keyboard.press("Meta+s");
  await expect.poll(() => page.evaluate(() => (window as any).asked)).toEqual(["notes.md changed on disk while you were editing"]);
  expect(await onDisk()).toBe("theirs\n");
  await page.evaluate(() => { (window as any).answer = "Yes"; });
  await page.keyboard.press("Meta+s");
  await expect.poll(onDisk).toContain("mine");

  await openByName(page, "logo");
  await expect(page.locator('img[src^="data:image/png"]')).toBeVisible();
  expect(errors).toEqual([]);
});

test("discarding a file's changes asks, and a no keeps them", async ({ page }) => {
  await page.getByRole("button", { name: "Git", exact: true }).click();
  const discard = page.getByRole("button", { name: "Discard changes" }).first();
  await discard.waitFor({ state: "attached", timeout: 8000 });
  await discard.click();
  await expect.poll(() => page.evaluate(() => (window as any).asked)).toEqual(["Discard changes to notes.md?"]);
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => (window as any).discarded)).toEqual([]);
  await page.evaluate(() => { (window as any).answer = "Yes"; });
  await discard.click();
  await expect.poll(() => page.evaluate(() => (window as any).discarded)).toHaveLength(1);
});

test("Find closes with its button, and with Esc wherever the caret is", async ({ page }) => {
  await page.getByText("notes.md", { exact: true }).first().click();
  const line = page.locator(".monaco-editor .view-line").first();
  await expect(line).toContainText("first line", { timeout: 15000 });
  const find = page.locator(".monaco-editor .find-widget.visible");
  const openFind = async () => {
    await line.click();
    await page.keyboard.press("Meta+f");
    await expect(find).toHaveCount(1);
  };

  await openFind();
  await page.keyboard.press("Escape");
  await expect(find).toHaveCount(0);

  await openFind();
  const box = page.getByPlaceholder(/^Ask anything/);
  await box.click();
  await page.keyboard.press("Escape");
  await expect(find).toHaveCount(0);
  await expect(box).toBeFocused();

  await openFind();
  await page.getByText("Explorer", { exact: true }).last().click();
  await page.keyboard.press("Escape");
  await expect(find).toHaveCount(0);

  // The button's name comes up after a moment, over the button itself.
  await openFind();
  await find.locator(".codicon-widget-close").hover();
  await page.locator(".workbench-hover-container").waitFor({ state: "attached" });
  await page.waitForTimeout(300);
  await page.mouse.down();
  await page.mouse.up();
  await expect(find).toHaveCount(0);
});

test("a project opened for the first time leaves most of the window to the code", async ({ page }) => {
  await page.getByText("notes.md", { exact: true }).first().click();
  const editor = page.locator(".monaco-editor").first();
  await expect(editor).toBeVisible({ timeout: 15000 });
  const width = async (part: string) => (await page.locator(part).first().boundingBox())!.width;
  await expect.poll(() => width(".klide-anchored-side")).toBeLessThanOrEqual(230);
  await expect.poll(() => width(".monaco-editor")).toBeGreaterThan(550);
});
