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
            case "deep_link_take":
              if (!pending) return [];
              pending = false;
              return [{ kind: "nightShift", repo: params.get("repo"), recap: params.has("recap") ? Number(params.get("recap")) : null }];
            case "github_recaps": return { repo: "studio/atlas", recaps, liveError: params.has("live") ? null : "Offline" };
            case "github_recap_merge":
              if (args.repo !== "studio/atlas" || args.number !== 731 || args.head !== "abc") throw Error("Wrong target");
              throw Error("The pull request changed. Refresh and review the new commit.");
            case "list_dir": case "agent_worker_statuses": case "agent_schedule_list": return [];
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
  await expect(page.getByText("Restore tabs")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("complementary").getByRole("button", { name: "atlas", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open", exact: true })).toHaveCount(0);
});

test("a recap link without an open project asks for a project", async ({ page }) => {
  await page.goto("/preview/night-shift.html?no-workspace");
  await expect(page.getByRole("main")).toHaveText("Open a project to see its night shifts.");
  await expect(page.getByRole("button", { name: "Refresh" })).toBeDisabled();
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
  await expect(page.getByRole("button", { name: "Refresh" })).toBeDisabled();
  await expect(page.getByRole("group", { name: "5 PRs · 2 need fixes · 1 passed · 2 merged" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Merged" }).getByRole("listitem")).toHaveCount(2);
  await expect(page.getByRole("region", { name: "Passed review" }).getByRole("listitem")).toHaveCount(1);
  await expect(page.getByText("Merge requested", { exact: true })).toBeVisible({ timeout: 2000 });
  await expect(page.getByRole("button", { name: /^Merge/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Ask for fix" }).first().click();
  await expect(page.getByText("Fix requested")).toBeVisible();
});

test("recap labels and merge confirmation fit narrow and wide views", async ({ page }) => {
  await page.goto("/preview/night-shift.html");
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
  await page.goto("/preview/night-shift.html");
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
