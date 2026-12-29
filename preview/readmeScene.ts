// What the README pictures show: made-up projects, conversations and commits,
// so no real conversation title ends up on GitHub. `?readme` on workspace-app.
import { scanDraft } from "../src/nightScans";

const CODE = "/Users/pierre/Code";
export const KLIDE = `${CODE}/klide`, SITE = `${CODE}/klide-site`, COMPANION = `${CODE}/companion`;
const m = 60e3, h = 60 * m, d = 24 * h;

export const README_RUNS: readonly (readonly [string, string, string, string, string, number])[] = [
  ["r1", KLIDE, "Retry a timed-out request once", "claude-code", "claude-opus-5-5", 2 * m],
  ["r2", KLIDE, "Test the race in the write path", "codex", "gpt-5.4", 6 * m],
  ["r3", KLIDE, "Tidy the settings search", "vibe", "devstral", 24 * m],
  ["r4", KLIDE, "Explain the stream parser", "anthropic", "claude-sonnet-5-5", 1 * h],
  ["r5", KLIDE, "Faster cold start", "opencode", "openrouter/moonshotai/kimi-k3", 3 * h],
  ["r6", KLIDE, "Port the parser to Linux", "codex", "gpt-5.4", 5 * h],
  ["r7", KLIDE, "Review the release notes", "claude-code", "claude-sonnet-5-5", 1 * d],
  ["s1", SITE, "New pricing table", "claude-code", "claude-opus-5-5", 11 * m],
  ["s2", SITE, "Lighter hero image", "opencode", "openrouter/moonshotai/kimi-k3", 2 * h],
  ["s3", SITE, "Fix the menu on Safari", "codex", "gpt-5.4", 1 * d],
  ["c1", COMPANION, "Pairing screen", "claude-code", "claude-sonnet-5-5", 40 * m],
  ["c2", COMPANION, "Reconnect after sleep", "vibe", "devstral", 4 * h],
];

const commits = [
  ["a41c9e27", "Keep one retry for a timed-out request", "HEAD -> main"],
  ["7d03b58c", "Cancel the stream when a tab closes", "origin/main"],
  ["e92f417a", "Read the schedule once per window", ""],
  ["1b6ac70d", "Show which machine a run used", ""],
  ["c58d2f31", "Open links in the default browser", ""],
];

const server = { id: "build", label: "Build server", sshHost: "build.invalid" };
const scan = {
  ...scanDraft(["architecture"], ""), id: "night", provider: "codex", model: "gpt-5.4", mode: "plan", target: { kind: "remote", machine_id: server.id },
  sourceRoot: KLIDE, workspaceRoot: "/home/build/klide", dueAt: Date.now() + 9 * h, intervalMs: d, runId: "scan-1", activeRunId: null, status: "pending", error: null,
};
const report = `## Share one schedule reader

**Strong**: \`src/components/Scheduled.tsx\` and \`src/components/NightScans.tsx\`

Two views listen to the same events, and each keeps its own copy. A slow read in one can overwrite a pause made in the other.

| Before | After |
| --- | --- |
| Two listeners, two copies | One shared hook |
| A late read wins | The newest change wins |

**Check it** by replaying a late read just after a pause.`;

const lesson = (draftId: string, title: string, goal: string, filesTouched: string[], evidence: string) => ({
  draftId, title, kind: "convention", tags: [], sourceRefs: [], supersedes: null, goal, plan: [], decisions: [title],
  filesTouched, nextSteps: [], notes: goal, runId: null, provider: null, model: null, mode: null, status: null,
  createdAtMs: Date.now() - h, workspaceRoot: KLIDE, why: "Seen in two runs this week.", evidence,
});

/** The answer to a command the README scene cares about, or undefined. */
export function readmeCommand(command: string, args: Record<string, unknown> = {}): unknown {
  switch (command) {
    case "git_status": return { branch: "main", files: [{ path: "src/retry.ts", status: "M", staged: false }] };
    case "git_graph": return commits.map(([hash, subject, ref], i) => ({
      hash, shortHash: hash, subject, parents: commits[i + 1] ? [commits[i + 1][0]] : [],
      author: "Pierre", authorEmail: "", timestamp: Math.floor((Date.now() - i * 3 * h) / 1000), refs: ref ? [ref] : [],
    }));
    case "git_log": return { branch: "main", upstream: "origin/main", ahead: 1, behind: 0, lastFetchMs: Date.now() - 2 * m, commits: [], tags: [], defaultBranch: "main",
      branches: [{ name: "main", isCurrent: true, isRemote: false, ahead: 1, behind: 0, lastSubject: "" }] };
    case "ai_provider_models": return ["claude-opus-5-5", "claude-sonnet-5-5"];
    case "ai_subscription_status": return { provider: "claude-code", installed: true, connected: true, detail: "", loginOptions: [] };
    case "ai_context_window": return 200000;
    case "machines_list": return [server];
    case "machine_check": return { ...server, ready: true, checkout: scan.workspaceRoot, target: { os: "linux", arch: "x86_64" },
      setup: { host: "ready", connection: "connected", clock: "running", scheduleReports: true, apiKeys: [], agents: [{ id: "codex", version: "1", signedIn: true, models: ["gpt-5.4"] }] } };
    case "agent_schedule_list_machine": return [scan];
    case "agent_schedule_history": return args.id === scan.id ? [3, 2, 1].map(i => {
      const startedAt = scan.dueAt - i * d;
      return { runId: `scan-${2 - i}`, startedAt, finishedAt: startedAt + (35 + i * 7) * m, status: "completed", target: scan.target };
    }) : [];
    case "agent_schedule_report": return report;
    case "memory_proposals_list": return [
      lesson("p1", "Fast-forward a branch when you accept it", "Accepting a patch moves the branch forward and never adds a merge commit.", ["src/worktrees.ts"], "worktrees.ts: accept, commit, git merge --ff-only"),
      lesson("p2", "Retry a write only with the same key", "The server drops a write it has already saved.", ["src/retry.ts"], "retry.ts: Idempotency-Key"),
      lesson("p3", "Read schedules through one hook", "Two readers can undo each other.", ["src/schedules.ts"], "schedules.ts: useSchedules"),
    ];
  }
}
