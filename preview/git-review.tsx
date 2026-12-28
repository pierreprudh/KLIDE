// Throwaway page for the Git Review workbench, without launching Tauri.
//
// The real GitReview over a mocked IPC: a dirty tree (one staged, two
// changed), a short history, one stash and two pull requests. Mutations
// resolve and change nothing.
//
//   npm run dev  →  http://localhost:1420/preview/git-review.html
//   ?theme=dark | klide-light | sage-garden | …
import ReactDOM from "react-dom/client";
import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/700.css";
import "@fontsource/monaspace-neon/400.css";
import "@fontsource/monaspace-neon/700.css";
import "../src/styles/tokens.css";
import { GitReview } from "../src/components/GitReview";
import type { GitStatus } from "../src/gitTypes";

const params = new URLSearchParams(location.search);
const theme = params.get("theme") ?? "klide-light";
const reviewState = params.get("review") ?? "assigned";
const reviewDecision = ({ assigned: "REVIEW_REQUIRED", done: "APPROVED", changes: "CHANGES_REQUESTED", none: "", merged: "APPROVED" } as Record<string, string>)[reviewState] ?? "";
document.documentElement.dataset.theme = theme;

const now = Math.floor(Date.now() / 1000);
const status: GitStatus = {
  branch: "main",
  files: [
    { path: "src/auth.ts", status: "M", staged: true },
    { path: "CONTEXT.md", status: "M", staged: false },
    { path: "src/session.ts", status: "A", staged: false },
    ...(params.has("images") ? [
      { path: "assets/logo.svg", status: "M", staged: false },
      { path: "assets/new.svg", status: "??", staged: false },
      { path: "assets/old.svg", status: "D", staged: false },
      { path: "assets/broken.png", status: "M", staged: false },
    ] : []),
  ],
};
const commits = [
  ["a1b2c3d", "fix: a run parked before the window opened still says it needs you", ["HEAD -> main", "origin/main"]],
  ["b2c3d4e", "fix(toast): more room between the answers", []],
  ["c3d4e5f", "polish(diff): each file a hairline card with edge markers", []],
  ["d4e5f6a", "feat(review): Diff Comment → Agent", ["tag: v0.6.11"]],
  ...Array.from({ length: params.has("long") ? 60 : 0 }, (_, i) => [`e${String(i).padStart(6, "0")}`, `chore: filler commit ${i}`, []]),
].map(([h, subject, refs], i, all) => ({
  hash: (h as string).repeat(6).slice(0, 40), shortHash: h as string, subject: subject as string, author: "pierreprudh",
  authorEmail: "pierreprudh@users.noreply.github.com", timestamp: now - i * 5400, refs: refs as string[],
  parents: i < all.length - 1 ? [(all[i + 1][0] as string).repeat(6).slice(0, 40)] : [],
}));
const DIFF = `diff --git a/CONTEXT.md b/CONTEXT.md
--- a/CONTEXT.md
+++ b/CONTEXT.md
@@ -1,5 +1,7 @@
 # Klide
 
+TEST
+
 The domain language of Klide — a minimalist AI-first IDE. Reviews use this vocabulary; code drifts, not it.
 
 ## Core product principle: harness and model independence`;
const previewChecks = params.has("cancelled")
  ? ["SUCCESS", "SUCCESS", "CANCELLED", "SUCCESS", "SUCCESS"].map((state, index) => ({ name: ["Frontend tests and build", "Review", "Rust tests", "Rust on ubuntu-latest", "Rust on windows-latest"][index], state }))
  : [{ name: "Build", state: "SUCCESS" }, { name: "Tests", state: "FAILURE" }, { name: "Preview deployment", state: "IN_PROGRESS" }];
const pr = (n: number, title: string, badge: "open" | "draft" | "merged") => ({
  number: n, title, state: badge === "merged" ? "MERGED" : "OPEN", isDraft: badge === "draft", author: "pierreprudh", headRef: `polish/pr-${n}`, baseRef: "main",
  url: `https://github.com/pierreprudh/KLIDE/pull/${n}`, additions: 120, deletions: 34, changedFiles: 4, comments: 2,
  commentAuthors: ["pierreprudh"], updatedAtMs: Date.now() - n * 60000, badge, isCurrentBranch: false, checks: n === 321 ? previewChecks : [],
});
const replies: Record<string, unknown> = {
  git_status: status,
  git_log: { branch: "main", upstream: "origin/main", ahead: 1, behind: 0, lastFetchMs: Date.now() - 120000, commits, branches: [{ name: "main", isCurrent: true }], tags: [], defaultBranch: "main" },
  git_graph: commits,

  git_stash_list: [{ index: 0, branch: "main", message: "WIP on main", timestamp: now - 3600 }],
  git_commit_details: {
    ...commits[2], body: "", files: [{ path: "src/components/diffView.tsx", status: "M", additions: 3, deletions: 1 }, { path: "src/session.ts", status: "A", additions: 1, deletions: 0 }],
    diff: `diff --git a/src/components/diffView.tsx b/src/components/diffView.tsx
@@ -12,3 +12,5 @@ export function DiffView() {
 const rows = [];
-const ROW = "36px 36px 18px 1fr";
+const ROW_COLUMNS = "3px 34px 34px 22px 1fr";
+const GUTTER_WIDTH = 71;
 return rows;
diff --git a/src/session.ts b/src/session.ts
@@ -0,0 +1,1 @@
+export type Session = { id: string };`, additions: 4, deletions: 1,
  },
  git_pr_view: {
    ...pr(321, "Git Review on rounded cards", reviewState === "merged" ? "merged" : "open"), body: "Keep the review and delivery flow in one place.",
    mergeable: "MERGEABLE", reviewDecision,
    requestedReviewers: reviewState === "assigned" ? ["alice"] : [],
    reviewedBy: reviewState === "done" || reviewState === "changes" || reviewState === "merged" ? ["alice"] : [],
    checks: previewChecks,
    commits: [], commentThread: [], createdAtMs: Date.now() - 86400000,
  },
  git_pr_list: [pr(321, "Git Review on rounded cards", reviewState === "merged" ? "merged" : "open"), pr(318, "Commit graph density zoom", "draft")],
};
let prIndexEmpty = false;
(window as any).__TAURI_INTERNALS__ = {
  invoke: async (cmd: string, args?: { path?: string; paths?: string[]; number?: number }): Promise<unknown> => {
    if (cmd === "git_diffs") {
      const invoke = (window as any).__TAURI_INTERNALS__.invoke;
      return { diffs: await Promise.all((args?.paths ?? []).map((path) => invoke("git_diff", { path }))), failed: [] };
    }
    if (cmd === "git_status" && prIndexEmpty) return { ...status, files: status.files.map(file => ({ ...file, staged: false })) };
    if (cmd === "create_pr" && params.has("prError")) {
      prIndexEmpty = true;
      throw new Error("No staged changes — stage files before opening a PR.");
    }
    if (cmd === "git_pr_view" && args?.number === 318) {
      return { ...(replies.git_pr_view as object), ...pr(318, "Commit graph density zoom", "draft"),
        body: "Adjust the graph row spacing without changing the commit layout.",
        reviewDecision: "", requestedReviewers: [], reviewedBy: [], checks: [], commits: [], commentThread: [] };
    }
    if (cmd === "git_diff") {
      const path = args?.path ?? "";
      if (path.startsWith("assets/")) {
        const svg = (color: string) => ({ dataUri: `data:image/svg+xml;base64,${btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160"><rect x="32" y="24" width="176" height="112" rx="24" fill="${color}"/></svg>`)}`, error: null });
        return { path, diff: "", additions: 0, deletions: 0, image: {
          before: path.includes("new") ? null : svg("#7e9181"),
          after: path.includes("old") ? null : path.includes("broken") ? { dataUri: "data:image/png;base64,broken", error: null } : svg("#b19070"),
        } };
      }
      if (path === "CONTEXT.md") return { path, diff: DIFF, additions: 2, deletions: 0 };
      return {
        path,
        diff: `diff --git a/${path} b/${path}\n@@ -1,3 +1,4 @@\n export const a = 1;\n-export const b = 2;\n+export const b = 3;\n+export const c = b * 2;\n export default a;` +
          (params.has("long") ? Array.from({ length: 80 }, (_, i) => `\n+export const x${i} = ${i};`).join("") : ""),
        additions: 2,
        deletions: 1,
      };
    }
    return cmd in replies ? replies[cmd] : null;
  },
  transformCallback: () => 0,
};

ReactDOM.createRoot(document.getElementById("root")!).render(
  <div style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
    {params.has("readiness") && <nav aria-label="Preview review states" style={{ display: "flex", gap: 12, padding: "8px 16px", fontSize: 11, borderBottom: "1px solid var(--border)", color: "var(--fg-subtle)" }}>
      <span>Sample review</span>
      {["assigned", "done", "changes", "none", "merged"].map(state => <a key={state} href={`?readiness&review=${state}&theme=${theme}`} style={{ color: state === reviewState ? "var(--fg-strong)" : "var(--fg-dim)", textDecoration: "none", fontWeight: state === reviewState ? 600 : 400 }}>{state === "changes" ? "Changes requested" : state[0].toUpperCase() + state.slice(1)}</a>)}
    </nav>}
    <div style={{ flex: 1, minHeight: 0, display: "flex" }}><GitReview initialPr={params.has("readiness") ? { root: "/fixture", pr: 321, nonce: 1 } : undefined} workspaceRoot="/fixture" gitStatus={status} onRefreshGitStatus={() => {}} onOpenFile={(path) => console.log("open", path)} /></div>
  </div>
);
