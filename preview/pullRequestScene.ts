// A pull request for the preview pages: a draft with a failing check, an open
// comment and GitHub's own Markdown. `?pr=draft|open|conflict|merged|error`.
const ago = (minutes: number) => Date.now() - minutes * 60e3;
export const PR_URL = "https://github.com/pierreprudh/fieldwork/pull/936";
const BODY = `<!-- Thanks for the pull request! -->
The weekly chart had a fixed minimum width of 600 pixels, so a phone cut off the last three days. It now scales with the page and keeps its labels at their own size.

## Validation

**248 tests passed.** The layout test now runs at 390 px too.

<details>
<summary>How the widths were compared</summary>

| Width | Before | After |
|---|---|---|
| 390 px | 4 days | 7 days |
| 1440 px | 7 days | 7 days |

</details>

## Checklist

- [x] The change is described, with its effect on phones
- [ ] I have looked at it on a real phone
- [ ] Documentation updated where needed
`;
const DIFF = `diff --git a/src/analytics/TrafficChart.tsx b/src/analytics/TrafficChart.tsx
index 1234567..89abcde 100644
--- a/src/analytics/TrafficChart.tsx
+++ b/src/analytics/TrafficChart.tsx
@@ -18,8 +18,9 @@ export function TrafficChart({ days }: Props) {
   return (
     <section className="traffic">
-      <svg width="600" height="190">
+      <svg viewBox="0 0 600 190" role="img" aria-label="Visitors this week">
         <path d={area} fill={fill} />
-        <path d={line} stroke={stroke} />
+        <path d={line} stroke={stroke}
+          vectorEffect="non-scaling-stroke" />
       </svg>
     </section>
diff --git a/src/analytics/traffic.css b/src/analytics/traffic.css
index 1111111..2222222 100644
--- a/src/analytics/traffic.css
+++ b/src/analytics/traffic.css
@@ -1,3 +1,8 @@
 .traffic {
-  min-width: 600px;
+  min-width: 0;
 }
+.traffic svg {
+  display: block;
+  width: 100%;
+  height: auto;
+}
diff --git a/tests/analytics.spec.ts b/tests/analytics.spec.ts
new file mode 100644
--- /dev/null
+++ b/tests/analytics.spec.ts
@@ -0,0 +1,5 @@
+test("the whole week fits on a phone", async ({ page }) => {
+  await page.setViewportSize({ width: 390, height: 844 });
+  await page.goto("/analytics");
+  await expect(page.getByText("Sun")).toBeInViewport();
+});
`;

/** `&long=1`: more lines than the diff draws at first. */
const LONG = `diff --git a/src/days.ts b/src/days.ts
new file mode 100644
--- /dev/null
+++ b/src/days.ts
@@ -0,0 +1,1800 @@
${Array.from({ length: 1800 }, (_, i) => `+export const day${i + 1} = ${i + 1};`).join("\n")}
`;

export function pullRequestCommand(kind: string, command: string, args: Record<string, unknown>): unknown {
  const said = document.body.dataset;
  const merged = kind === "merged" || said.prMerged, draft = kind === "draft" && !said.prReady;
  if (command === "run_outcomes") return { k1: [{ prNumber: 936, prUrl: PR_URL, state: merged ? "merged" : "open" }] };
  if (command === "git_pr_view") {
    if (kind === "error") throw new Error("HTTP 502: Bad gateway (https://api.github.com/graphql)");
    const failing = kind === "draft" || kind === "conflict";
    return {
      number: 936, title: "Fit the weekly chart on small screens", body: BODY, state: merged ? "MERGED" : "OPEN", isDraft: draft,
      badge: merged ? "merged" : draft ? "draft" : "open", author: "pierreprudh", headRef: "fix/mobile-chart", baseRef: "main", url: PR_URL,
      additions: 16, deletions: 3, changedFiles: 3, comments: said.prComment ? 1 : 0,
      commentThread: said.prComment ? [{ author: "pierreprudh", body: said.prComment, createdAtMs: ago(0) }] : [],
      commits: [
        { shortHash: "a41c09e", headline: "Fit the weekly chart on small screens", author: "pierreprudh", createdAtMs: ago(64) },
        { shortHash: "d2616f4", headline: "Test the last weekday at 390 px", author: "pierreprudh", createdAtMs: ago(22) },
      ],
      mergeable: kind === "conflict" ? "CONFLICTING" : "MERGEABLE", mergeState: kind === "conflict" ? "DIRTY" : "CLEAN", headSha: "d2616f4aa",
      reviewDecision: kind === "open" || merged ? "APPROVED" : "CHANGES_REQUESTED", requestedReviewers: [], reviewedBy: ["octocat"],
      reviews: [{ author: "octocat", state: kind === "open" || merged ? "APPROVED" : "CHANGES_REQUESTED", body: "One thing on the line weight, the rest reads well.", createdAtMs: ago(31) }],
      checks: [
        { name: "TypeScript", state: "SUCCESS", url: "https://github.com/pierreprudh/fieldwork/actions/runs/1" },
        { name: "Unit tests", state: "SUCCESS", url: "https://github.com/pierreprudh/fieldwork/actions/runs/2" },
        { name: "Mobile layout", state: failing ? "FAILURE" : "SUCCESS", url: "https://github.com/pierreprudh/fieldwork/actions/runs/3" },
      ],
      createdAtMs: ago(66), updatedAtMs: ago(20),
    };
  }
  if (command === "git_pr_extras") return {
    canMerge: true, canUpdate: true, mergeMethod: "merge",
    threads: [{ path: "src/analytics/TrafficChart.tsx", line: 23, resolved: kind === "open" || !!merged, comments: [
      { author: "octocat", body: "Does the line keep its weight when the chart shrinks? `stroke-width` scales with the `viewBox`.", createdAtMs: ago(30) },
    ] }],
  };
  if (command === "git_pr_diff") return new URLSearchParams(location.search).has("long") ? DIFF + LONG : DIFF;
  if (command === "git_pr_ready") { said.prReady = "1"; return null; }
  if (command === "git_pr_comment") { said.prComment = String(args.body); return null; }
  if (command === "git_pr_merge") { said.prMerged = String(args.head); return ""; }
  if (command === "plugin:dialog|message") return (args as { buttons?: { OkCancelCustom?: string[] } }).buttons?.OkCancelCustom?.[0] ?? "Ok";
  return undefined;
}
