import { test, expect } from "@playwright/test";

// Only the desktop bridge is simulated. The notice, routing and views are real.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("klide-restore-project", "true");
    localStorage.setItem("klide.lastRoot", "/Code/atlas");
    const params = new URLSearchParams(location.search);
    let id = 0;
    let pending = params.has("repo");
    const now = Date.now();
    const recaps = [734, 733].map(number => ({
      number, title: "Night " + number, url: "", job: "", issueState: "open",
      createdAtMs: now + number - 1000, updatedAtMs: now,
      error: number === 734 ? "Unknown format" : null,
      prs: number === 734 ? [] : [{
        number: 731, title: "Restore tabs", url: "", state: "open", verdict: "pass", fix: "", live: params.has("live") ? { state: "open", review: "pass", mergeHead: "abc" } : null,
      }],
    }));
    Object.assign(window, {
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => ++id, unregisterCallback() {},
        async invoke(cmd: string, args: Record<string, unknown>) {
          switch (cmd) {
            case "plugin:event|listen": return ++id;
            case "plugin:event|unlisten": case "menu_sync_projects": return;
            case "deep_link_take":
              if (!pending) return [];
              pending = false;
              return [{ kind: "nightShift", repo: params.get("repo"), recap: params.has("recap") ? Number(params.get("recap")) : null }];
            case "github_recaps": return { repo: "studio/atlas", recaps, liveError: params.has("live") ? null : "Offline" };
            case "github_recap_merge":
              if (args.repo !== "studio/atlas" || args.number !== 731 || args.head !== "abc") throw Error("Wrong target");
              throw Error("The pull request changed. Refresh and review the new commit.");
            case "agent_schedule_list": return params.has("otherScan") ? [{
              id: "local", target: { kind: "local" }, name: "Architecture scan", mode: "plan",
              text: "Night shift scan · Architecture", provider: "codex", model: "default",
              workspaceRoot: "/Code/KIDE", runId: "local-occurrence-1", status: "completed", dueAt: now,
            }] : [];
            case "workspace_trust_status": return { trusted: true, gitPaused: false };
            case "agent_schedule_report": return "Local findings";
            case "agent_read_run": return [{ type: "user_message", text: "Review KIDE architecture", ts: now }];
            case "agent_schedule_history": case "machines_list": case "list_dir": case "agent_worker_statuses": return [];
            case "conversations_load": return { json: "[]", skipped: 0 };
            case "app_user_info": return { username: "Alex", hostname: "Mac" };
            case "git_status": return { branch: "main", files: [], ahead: 0, behind: 0 };
            default: throw Error(cmd);
          }
        },
      },
    });
  });
});

test("Open follows the announced recap, even with a newer unreadable issue", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("region", { name: "Notifications" }).getByRole("button", { name: "Open", exact: true }).click({ timeout: 8000 });
  await expect(page.getByRole("main").getByRole("heading", { name: "Night 733" })).toBeVisible();
  await expect(page.getByText("Restore tabs")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Merge/ })).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(3);
  await page.getByRole("tab", { name: "Scheduled" }).click();
  await expect(page.getByRole("tab", { name: "Scheduled", selected: true })).toBeVisible();
  await page.getByRole("tab", { name: "Runs" }).click();
  await expect(page.getByRole("tab", { name: "Runs", selected: true })).toBeVisible();
  await page.getByRole("tab", { name: "Night shift" }).click();
  await expect(page.getByRole("heading", { name: "Scan your codebase" })).toBeVisible();
  await page.getByRole("button", { name: "PR recaps" }).click();
  await expect(page.getByText("Restore tabs")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("complementary").getByRole("button", { name: "atlas", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open", exact: true })).toHaveCount(0);
});

test("a recap link without an open project asks for a project", async ({ page }) => {
  await page.goto("/preview/night-shift.html?no-workspace&recaps");
  await expect(page.getByRole("main")).toHaveText("Open a project to see its night shifts.");
  await expect(page.getByRole("button", { name: "Choose schedule" })).toHaveCount(0);
});

test("discussing a local scan switches to the original workspace before resuming the run", async ({ page }) => {
  await page.setViewportSize({ width: 1370, height: 900 });
  await page.goto("/?repo=studio/atlas&recap=733&otherScan");
  await expect(page.getByRole("main").getByRole("heading", { name: "Night 733" })).toBeVisible();
  await page.getByRole("button", { name: "Scans", exact: true }).click();
  await page.getByRole("button", { name: /Architecture scan KIDE/ }).click();
  await page.getByRole("button", { name: "Discuss findings" }).click();
  await expect(page.getByRole("complementary").getByRole("button", { name: "KIDE", exact: true })).toBeVisible();
  await expect(page.getByText("Review KIDE architecture", { exact: true }).first()).toBeVisible();
});

test("global history shows the VPS scan from a different folder and discusses it in the source project", async ({ page }) => {
  await page.goto("/preview/night-shift.html?global&report&local&kit");
  const project = page.getByRole("button", { name: /^Project:/ });
  const remote = page.getByRole("button", { name: /Architecture scan KIDE/ });
  const local = page.getByRole("button", { name: /Architecture scan token-usage-island/ });
  await expect(project).toHaveText("All projects");
  await expect(remote).toBeVisible();
  await expect(local).toBeVisible();
  await remote.click();
  await expect(page.getByRole("main")).toContainText("One shared hook");
  await page.getByRole("button", { name: "Discuss in new chat" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-discuss-project", "/Users/pierre/KIDE");
  await project.click();
  await page.getByRole("option", { name: "token-usage-island" }).click();
  await expect(remote).toHaveCount(0);
  await expect(page.getByRole("main")).not.toContainText("One shared hook");
  await local.click();
  await expect(page.getByRole("main")).toContainText("Local findings");
  await project.click();
  await page.getByRole("option", { name: "All projects" }).click();
  await expect(remote).toBeVisible();
  await expect(local).toHaveAttribute("aria-current", "page");
});

test("filtering history never changes where a new scan is saved", async ({ page }) => {
  await page.goto("/preview/night-shift.html?global&report");
  await page.getByRole("button", { name: /Architecture scan KIDE/ }).waitFor();
  const project = page.getByRole("button", { name: /^Project:/ });
  await project.click();
  await page.getByRole("option", { name: "token-usage-island" }).click();
  await expect(page.getByText("No scans for this project.")).toBeVisible();
  await page.getByRole("button", { name: "Show all projects" }).click();
  await project.click();
  await page.getByRole("option", { name: "KIDE" }).click();
  await page.getByRole("button", { name: "Choose schedule" }).click();
  await expect(page.getByRole("dialog")).toContainText("token-usage-island");
  await page.getByRole("button", { name: "Schedule scan" }).click();
  await expect(page.getByRole("main")).toContainText("Your report will appear here");
  await expect(project).toHaveText("All projects");
  await expect(page.getByRole("button", { name: /Architecture scan token-usage-island/ })).toHaveAttribute("aria-current", "page");
});

test("a machine-only report asks for a local folder and respects cancellation", async ({ page }) => {
  for (const cancel of [true, false]) {
    await page.goto("/preview/night-shift.html?global&unmapped&report" + (cancel ? "&cancel" : ""));
    await page.getByRole("button", { name: /Architecture scan/ }).click();
    await page.getByRole("button", { name: "Discuss in new chat" }).click();
    if (cancel) {
      await expect(page.locator("html")).not.toHaveAttribute("data-discuss-project");
      await expect(page.getByRole("main")).toContainText("One shared hook");
    } else {
      await expect(page.locator("html")).toHaveAttribute("data-discuss-project", "/Users/pierre/checkout");
    }
  }
});

test("narrow global history works without an open folder", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/preview/night-shift.html?no-workspace&report&global&local");
  const scans = page.getByRole("combobox", { name: "Choose a scan" });
  await expect(scans.locator("option")).toHaveCount(3);
  await page.getByRole("button", { name: "Project: All projects" }).click();
  await page.getByRole("option", { name: "KIDE", exact: true }).click();
  await expect(scans.locator("option")).toHaveCount(2);
  await scans.selectOption("night");
  await expect(page.getByRole("main")).toContainText("One shared hook");
  await expect(page.getByRole("button", { name: "Choose schedule" })).toHaveCount(0);
  expect(await page.locator(".scan-filters").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("an email link cannot silently substitute another repository or another night", async ({ page }) => {
  await page.goto("/?repo=other/atlas&recap=733");
  await expect(page.getByRole("main")).toContainText("Open other/atlas");
  await expect(page.getByText("Restore tabs")).toHaveCount(0);
  await page.goto("/?repo=other/atlas");
  await expect(page.getByRole("main")).toContainText("Open other/atlas");
  await page.goto("/?repo=studio/atlas&recap=999");
  await expect(page.getByRole("main")).toContainText("Recap #999");
  await expect(page.getByText("Restore tabs")).toHaveCount(0);
});

test("a single change has one merge action and uses the commit shown", async ({ page }) => {
  await page.goto("/?repo=studio/atlas&recap=733&live");
  const merge = page.getByRole("button", { name: /^Merge/ });
  await expect(merge).toHaveCount(1);
  await merge.click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await merge.click();
  await merge.click();
  await expect(page.getByRole("alert")).toContainText("The pull request changed");
});

test("a merge request can be queued while another lands", async ({ page }) => {
  await page.goto("/preview/night-shift.html?batch");
  await page.getByRole("button", { name: "Merge all passed (2)" }).click();
  await page.getByRole("button", { name: "Merge 2" }).click();
  await expect(page.getByRole("button", { name: "Choose schedule" })).toHaveCount(0);
  await expect(page.getByRole("group", { name: "5 PRs · 2 need fixes · 1 passed · 2 merged" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Merged" }).getByRole("listitem")).toHaveCount(2);
  await expect(page.getByRole("region", { name: "Passed review" }).getByRole("listitem")).toHaveCount(1);
  await expect(page.getByText("Merge requested", { exact: true })).toBeVisible({ timeout: 2000 });
  await expect(page.getByRole("button", { name: /^Merge/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Ask for fix" }).first().click();
  await expect(page.getByText("Fix requested")).toBeVisible();
});

test("recap labels and merge confirmation fit narrow and wide views", async ({ page }) => {
  await page.goto("/preview/night-shift.html?recaps");
  await page.getByRole("button", { name: "Merge", exact: true }).click();
  for (const width of [390, 700, 960, 1440]) {
    await page.setViewportSize({ width, height: 820 });
    const clipped = await page.locator(".night-shift-picker, .night-shift-group-head, .scheduled-list-scroll, .scheduled-list-row, .scheduled-list-row-meta, .night-shift-pr, .night-shift-pr-title, .night-shift-pr-actions, .scheduled-header").evaluateAll(nodes =>
      nodes.filter(n => n.clientWidth && (n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1)).map(n => n.textContent));
    expect(clipped, `at ${width}px`).toEqual([]);
  }
});

test("the narrow preview can switch recaps and reach both other views", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/preview/night-shift.html?recaps");
  await expect(page.getByRole("main").getByRole("heading").first()).toHaveText("Nightly audit");
  await expect(page.getByRole("main").getByRole("heading").nth(1)).toHaveText(/Needs fixes/);
  const picker = page.getByRole("combobox", { name: "Choose a recap" });
  await picker.selectOption("706");
  await expect(page.getByRole("heading", { name: "Workspace cleanup" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Ask for fix" })).toHaveCount(0);
  await picker.selectOption("690");
  await expect(page.getByRole("status")).toContainText("format version");
  for (const name of ["Scheduled", "Runs", "Night shift"]) {
    await page.getByRole("tab", { name }).click();
    await expect(page.getByRole("tab", { name, selected: true })).toBeVisible();
    const header = page.locator("header:has(.mission-view-tabs)");
    expect(await header.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
  await page.getByRole("tab", { name: "Runs" }).hover();
  await expect(page.getByText("Follow active work and reopen past runs")).toBeVisible();
});

test("schedule a focused scan once without starting work on selection", async ({ page }) => {
  await page.goto("/preview/night-shift.html?scans");
  await expect(page.getByRole("checkbox", { name: "Architecture" })).toBeChecked();
  await page.getByRole("checkbox", { name: "Architecture" }).uncheck();
  const next = page.getByRole("button", { name: "Choose schedule" });
  await expect(next).toBeDisabled();
  await page.getByRole("checkbox", { name: "Performance" }).check();
  await page.getByRole("checkbox", { name: "Security" }).check();
  await page.getByPlaceholder("A folder, feature or problem to investigate").fill("Workspace startup");
  await next.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Read-only report in Night shift")).toBeVisible();
  await expect(dialog.locator('input[type="time"]')).toHaveValue("02:00");
  await dialog.getByRole("button", { name: "Review scan instructions" }).click();
  await expect(dialog.locator(".scan-instructions")).toBeVisible();
  await expect(dialog.locator(".scan-instructions")).toContainText("Workspace startup");
  await dialog.getByRole("button", { name: "Hide instructions" }).click();
  await expect(dialog.locator(".scan-instructions")).toBeHidden();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await next.click();
  await dialog.getByRole("button", { name: "Schedule scan" }).click();
  await expect(page.getByText(/Your report will appear here/)).toBeVisible();
  const created = await page.evaluate(() => (window as any).scanCalls.filter((call: {cmd: string}) => call.cmd === "agent_schedule_create"));
  expect(created).toHaveLength(1);
  expect(created[0].args).toMatchObject({ target: { kind: "local" }, intervalMs: null, request: {
    workspaceRoot: "/Users/pierre/KLIDE", provider: "codex", model: "gpt-5.4", mode: "plan", requireDiffReview: true,
  } });
  expect(created[0].args.request.initialText).toContain("Night shift scan · Security, Performance");
  expect(created[0].args.request.initialText).toContain("Workspace startup");
  expect(created[0].args.request.autoApproveCommands).toBeFalsy();
  await page.getByRole("button", { name: "Run now" }).click();
  await expect(page.getByRole("heading", { name: "Scan in progress" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Run now" })).toHaveCount(0);
});

test("read a selected remote report and discuss that occurrence", async ({ page }) => {
  await page.goto("/preview/night-shift.html?report");
  const row = page.getByRole("button", { name: /Architecture scan/ });
  await expect(row).toBeVisible();
  expect(await page.evaluate(() => (window as any).scanCalls.some((c: {cmd: string}) => c.cmd === "agent_schedule_report"))).toBe(false);
  await row.click();
  await expect(page.getByText("Share one schedule reader", { exact: true })).toBeVisible();
  await expect(page.getByRole("table")).toContainText("One shared hook");
  await page.getByRole("button", { name: "Discuss in new chat" }).click();
  await expect(page).toHaveTitle("Discuss report-1");
  const history = page.getByRole("region", { name: "Run history" });
  const latest = history.getByRole("button", { name: /Latest run/ });
  await expect(latest).toHaveAttribute("aria-pressed", "true");
  const older = history.getByRole("button", { name: /Completed · 49m/ });
  await older.press("Enter");
  await expect(older).toHaveAttribute("aria-pressed", "true");
  await expect(latest).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByText("Previous findings")).toBeVisible();
  await expect(page.getByText("Share one schedule reader")).toHaveCount(0);
  await page.getByRole("button", { name: "Discuss in new chat" }).click();
  await expect(page).toHaveTitle("Previous findings");
  await latest.click();
  await expect(page.getByText("Share one schedule reader")).toBeVisible();
});

test("a previous report stays highlighted after collapsing history on a narrow screen", async ({ page }) => {
  await page.goto("/preview/night-shift.html?report&kit&many&theme=sage-garden-dark");
  await expect(page.getByRole("heading", { name: "Previous runs" })).toBeVisible();
  await page.getByRole("button", { name: /Architecture scan/ }).click();
  await expect(page.locator('.scan-identity img[src="/klide-logo-dark.svg"]')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 800 });
  const history = page.getByRole("region", { name: "Run history" });
  await history.getByRole("button", { name: "Show all 16" }).click();
  await history.getByRole("button", { name: /Completed/ }).last().click();
  await expect(page.getByText("Archived findings 14")).toBeVisible();
  await history.getByRole("button", { name: "Show fewer" }).click();
  await expect(history.getByRole("button", { pressed: true })).toContainText("2h 27m");
  await expect(history.getByRole("button", { pressed: true })).toBeInViewport();
  expect(await history.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("completed reports remain available during an active scan without reading partial output", async ({ page }) => {
  await page.goto("/preview/night-shift.html?report&running");
  await page.getByRole("button", { name: /Architecture scan/ }).click();
  await page.getByRole("button", { name: /Completed · 49m/ }).click();
  await expect(page.getByText("Previous findings")).toBeVisible();
  await page.getByRole("button", { name: /In progress/ }).click();
  await expect(page.getByRole("heading", { name: "Scan in progress" })).toBeVisible();
  expect(await page.evaluate(() => (window as any).scanCalls.filter((c: any) => c.cmd === "agent_schedule_report").map((c: any) => c.args.runId))).toEqual(["report-0"]);
});

test("scans stay available separately from GitHub recaps and fit narrow windows", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/preview/night-shift.html?scans");
  await expect(page.getByRole("heading", { name: "Scan your codebase" })).toBeVisible();
  await expect(page.getByRole("checkbox")).toHaveCount(5);
  for (const width of [390, 700, 960, 1440]) {
    await page.setViewportSize({ width, height: 820 });
    expect(await page.locator(".scheduled-header, .scan-setup, .scan-option, .scan-setup footer").evaluateAll(els =>
      els.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.textContent))).toEqual([]);
  }
  await page.getByRole("button", { name: "PR recaps" }).click();
  await expect(page.getByRole("heading", { name: "Nightly audit" })).toBeVisible();
  await page.getByRole("button", { name: "Scans", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Architecture" })).toBeChecked();
});

test("schedule a weekly architecture scan on a remote machine", async ({ page }) => {
  await page.goto("/preview/night-shift.html?scans");
  await page.getByRole("button", { name: "Choose schedule" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /Repeat: Once/ }).click();
  await page.getByRole("option", { name: /Every 7 days/ }).click();
  await dialog.getByRole("button", { name: /Run on: This Mac/ }).click();
  await page.getByRole("option", { name: /Build server/ }).click();
  await dialog.getByRole("button", { name: "Schedule scan" }).click();
  await expect(dialog).toHaveCount(0);
  const call = await page.evaluate(() => (window as any).scanCalls.find((c: {cmd: string}) => c.cmd === "agent_schedule_create"));
  expect(call.args).toMatchObject({ intervalMs: 604800000, target: { kind: "remote", machine_id: "linux" }, request: { mode: "plan" } });
  expect(call.args.request.initialText).toContain("deletion test");
  expect(call.args.request.autoApproveCommands).toBeFalsy();
});

test("an interrupted scan never promotes partial notes to findings", async ({ page }) => {
  await page.goto("/preview/night-shift.html?report&interrupted");
  await page.getByRole("button", { name: /Architecture scan/ }).click();
  await expect(page.getByRole("alert")).toContainText("The scan was interrupted.");
  await expect(page.getByText("Unfinished notes")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Discuss in new chat" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open run" })).toHaveCount(0);
});

test("local reports reopen the original run", async ({ page }) => {
  await page.goto("/preview/night-shift.html?local");
  await page.getByRole("button", { name: /Architecture scan/ }).click();
  await page.getByRole("button", { name: "Discuss findings" }).click();
  await expect(page).toHaveTitle("Opened local-report");
});

async function openRemoteScan(page: import("@playwright/test").Page, scenario = "") {
  await page.goto("/preview/night-shift.html?scans&" + scenario);
  await page.getByRole("button", { name: "Choose schedule" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /Run on: This Mac/ }).click();
  await page.getByRole("option", { name: /Build server/ }).click();
  return dialog;
}

test("VPS runner lists only supported CLIs and saves the machine's CLI default", async ({ page }) => {
  const dialog = await openRemoteScan(page);
  await dialog.getByRole("button", { name: "Runner: Codex" }).click();
  await expect(page.getByRole("option", { name: /OpenCode/ })).toBeDisabled();
  await expect(page.getByRole("option", { name: /Hermes/ })).toHaveCount(0);
  await page.getByRole("option", { name: /Claude Code/ }).click();
  await dialog.getByRole("button", { name: "Schedule scan" }).click();
  await expect(page.getByText("Claude Code CLI", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).scanCalls.find((c: any) => c.cmd === "agent_schedule_create").args))
    .toMatchObject({ target: { kind: "remote", machine_id: "linux" }, request: { provider: "claude-code", model: "default", mode: "plan" } });
});

test("Kit uses a selected model and only the VPS's authorized providers", async ({ page }) => {
  const dialog = await openRemoteScan(page);
  await dialog.getByRole("button", { name: "Runner: Codex" }).click();
  const kit = page.getByRole("option", { name: /Kit/ });
  const logo = 'img[src="/klide-logo-light.svg"]';
  await expect(kit.locator(logo)).toBeVisible();
  await kit.click();
  await expect(dialog.getByRole("button", { name: "Runner: Kit" }).locator(logo)).toBeVisible();
  await dialog.getByRole("button", { name: "Enter a model ID" }).click();
  await expect(dialog.getByRole("textbox", { name: "Model ID" })).toBeFocused();
  await dialog.getByRole("button", { name: "Browse models" }).click();
  await dialog.getByRole("button", { name: /^Provider:/ }).click();
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.getByRole("option", { name: /OpenAI/ }).click();
  await dialog.getByRole("group", { name: "Model", exact: true }).getByRole("button").click();
  await dialog.getByText("gpt-4.1-mini", { exact: true }).click();
  await dialog.getByRole("button", { name: "Schedule scan" }).click();
  await expect(page.getByText("Kit · OpenAI · gpt-4.1-mini")).toBeVisible();
  expect(await page.evaluate(() => (window as any).scanCalls.find((c: any) => c.cmd === "agent_schedule_create").args))
    .toMatchObject({ target: { kind: "remote", machine_id: "linux" }, request: { provider: "openai", model: "gpt-4.1-mini", mode: "plan" } });
});

test("a changed CLI account blocks saving until the user checks it again", async ({ page }) => {
  const dialog = await openRemoteScan(page, "changed");
  await dialog.getByRole("button", { name: "CLI model: CLI default" }).click();
  await page.getByRole("option", { name: "gpt-5.3-codex" }).click();
  await dialog.getByRole("button", { name: "Schedule scan" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Account changed");
  expect(await page.evaluate(() => (window as any).scanCalls.some((c: any) => c.cmd === "agent_schedule_create"))).toBe(false);
  await dialog.getByRole("button", { name: "Recheck" }).click();
  await expect(dialog.getByRole("status")).toContainText("Different account");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Schedule scan" }).click();
  await expect(page.getByText("Codex CLI · gpt-5.3-codex")).toBeVisible();
});

test("Kit cannot use a Mac key for an overnight scan on a machine without keys", async ({ page }) => {
  const dialog = await openRemoteScan(page, "no-keys");
  await dialog.getByRole("button", { name: "Runner: Codex" }).click();
  await expect(page.getByRole("option", { name: /Kit/ })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("button", { name: "Runner: Codex" })).toBeVisible();
});

test("offline, stopped and older helpers explain why a scan cannot be saved", async ({ page }) => {
  for (const [scenario, hint] of [["offline", "machine is offline"], ["stopped", "scheduler is unavailable"], ["old", "Update the helper"]]) {
    const dialog = await openRemoteScan(page, scenario);
    await expect(dialog.getByRole("status")).toContainText(hint);
    await expect(dialog.getByRole("button", { name: "Schedule scan" })).toBeDisabled();
  }
});

test("failed history is not empty and Retry only reads the missing Linux source", async ({ page }) => {
  await page.goto("/preview/night-shift.html?mini&readError=timeout&report");
  const history = page.getByRole("navigation", { name: "Project scans" });
  await history.getByRole("button", { name: "History incomplete" }).click();
  await expect(history).toContainText("Remote scans require Linux");
  await expect(history).toContainText("Can’t connect");
  await expect(history).not.toContainText(/offline|No scans yet|Update the helper/i);
  const commands = () => page.evaluate(() => (window as unknown as {
    scanCalls: { cmd: string; args: { machineId?: string } }[];
  }).scanCalls.map(c => [c.cmd, c.args.machineId]));
  const before = await commands();
  await page.evaluate(() => { document.documentElement.dataset.readError = ""; });
  await history.getByRole("button", { name: "Retry" }).click();
  await expect(history.getByRole("button", { name: /Architecture scan/ })).toBeVisible();
  await expect(history).not.toContainText("History incomplete");
  await expect(history.getByRole("button", { name: "Retry" })).toHaveCount(0);
  expect((await commands()).slice(before.length)).toEqual([["agent_schedule_list_machine", "linux"]]);
});

test("a dropped connection keeps the selected report readable and recovers on reconnect", async ({ page }) => {
  await page.goto("/preview/night-shift.html?report");
  await page.getByRole("button", { name: /Architecture scan/ }).click();
  await expect(page.getByRole("main")).toContainText("One shared hook");
  await page.evaluate(() => {
    document.documentElement.dataset.readError = "timeout";
    window.dispatchEvent(new Event("online"));
  });
  await expect(page.getByRole("main")).toContainText("Showing the last report loaded");
  await expect(page.getByRole("main")).toContainText("One shared hook");
  await expect(page.getByRole("button", { name: "Run now" })).toBeDisabled();
  await page.evaluate(() => {
    document.documentElement.dataset.readError = "";
    window.dispatchEvent(new Event("online"));
  });
  await expect(page.getByRole("main")).not.toContainText("Showing the last report loaded");
  await expect(page.getByRole("main")).toContainText("One shared hook");
  await expect(page.getByRole("button", { name: "Run now" })).toBeEnabled();
});

test("narrow history distinguishes a helper issue, a failed read and an empty Linux machine", async ({ page }) => {
  await page.setViewportSize({ width: 470, height: 630 });
  for (const [problem, message] of [["helper", "Update the helper"], ["reply", "Couldn’t read scan history"]]) {
    await page.goto("/preview/night-shift.html?mini&readError=" + problem);
    await page.getByRole("button", { name: "History incomplete" }).click();
    await expect(page.getByText(message, { exact: false }).first()).toBeVisible();
    await expect(page.getByText("No scans yet.")).toHaveCount(0);
  }
  await page.goto("/preview/night-shift.html?mini");
  await expect(page.getByRole("button", { name: "Skipped machines" })).toBeVisible();
  await expect(page.getByText("No scans yet.")).toBeVisible();
});
