import { invoke } from "@tauri-apps/api/core";
import { onPageReturn, pageHidden } from "../gitStatus";
export type GithubObserver = {
  runId: number; attempt: number; url: string; status: string; conclusion: string | null;
  headSha: string; repo: string; cwd: string; localRepo: string | null;
  prHeadSha: string | null; prNumber: number | null; prUrl: string | null; prState: string | null;
  jobs: { name: string; status: string; conclusion: string | null; startedAt?: string | null; completedAt?: string | null }[];
};
export const readGithubObserver = (runId: string, shellId: string): Promise<GithubObserver> => invoke("agent_observer_github", { runId, shellId });
export function githubObserverNeedsRefresh(watch: GithubObserver): boolean {
  return watch.status !== "completed" || (watch.prNumber !== null && watch.prState !== "merged" && watch.prState !== "closed");
}
const RUNNING_POLL_MS = 8_000;
const RETRY_POLL_MS = 15_000;
/** Checks that are done only move again with a push or a merge. */
const SETTLED_POLL_MS = 60_000;

/** Read a watch now, then for as long as it can change. One read is four `gh`
 *  processes, so once its checks are done the watch is read slowly, not at all
 *  while the window is hidden, and at once when the person comes back to it.
 *  Returns the function that stops it. */
export function followGithubWatch({ read, onWatch, onError, running }: {
  read: () => Promise<GithubObserver>;
  onWatch: (watch: GithubObserver) => void;
  onError: () => void;
  /** The shell that watches is still alive, whatever GitHub answers. */
  running: boolean;
}): () => void {
  let alive = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;
  let settled = false;
  let settledAt = 0;
  async function refresh() {
    clearTimeout(timer);
    settled = false;
    try {
      const next = await read();
      if (!alive) return;
      onWatch(next);
      retries = 0;
      // CI completion is not PR completion: keep the same card fresh until
      // the PR is merged/closed, even after the shell watcher has exited.
      if (!running && !githubObserverNeedsRefresh(next)) return;
      settled = next.status === "completed";
      settledAt = Date.now();
      timer = setTimeout(tick, settled ? SETTLED_POLL_MS : RUNNING_POLL_MS);
    } catch {
      if (!alive) return;
      onError();
      if (running || retries++ < 3) timer = setTimeout(refresh, RETRY_POLL_MS);
    }
  }
  function tick() {
    if (settled && pageHidden()) timer = setTimeout(tick, SETTLED_POLL_MS);
    else void refresh();
  }
  const stopWake = onPageReturn(() => {
    if (settled && Date.now() - settledAt >= RETRY_POLL_MS) void refresh();
  });
  void refresh();
  return () => { alive = false; clearTimeout(timer); stopWake(); };
}

/** Wall-clock span of this attempt's jobs; parallel jobs are not summed. */
export function githubObserverDuration(watch: GithubObserver): string | null {
  if (watch.status !== "completed" || !watch.jobs.length) return null;
  const jobs = watch.jobs.filter(job => job.conclusion !== "skipped");
  if (!jobs.length) return null;
  const starts = jobs.map(job => Date.parse(job.startedAt ?? ""));
  const ends = jobs.map(job => Date.parse(job.completedAt ?? ""));
  if (starts.some((start, i) => !Number.isFinite(start) || !Number.isFinite(ends[i]) || ends[i] < start)) return null;
  const seconds = Math.floor((Math.max(...ends) - Math.min(...starts)) / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
}
export function githubObserverLabel(watch: GithubObserver): string {
  if (watch.status !== "completed") return "Checks running";
  if (Array.isArray(watch.jobs) && watch.jobs.length === 0) return "No checks";
  switch (watch.conclusion) {
    case "success": return "Checks passed";
    case "cancelled": return "Checks cancelled";
    case "skipped": return "Checks skipped";
    case "neutral": return "Checks neutral";
    case "failure": case "timed_out": case "startup_failure": return "Checks failed";
    case "action_required": return "Action required";
    default: return "Checks finished";
  }
}

export function githubObserverDetail(watch: GithubObserver): string {
  const failed = watch.jobs.filter(job => ["failure", "timed_out", "action_required", "startup_failure"].includes(job.conclusion ?? ""));
  if (failed.length) return failed.length === 1 ? failed[0].name : `${failed.length} failed checks`;
  if (!watch.jobs.length) return "";
  const complete = watch.jobs.filter(job => job.status === "completed").length;
  return `${complete}/${watch.jobs.length}`;
}

/** What a Delegate CLI's own background shell watches on GitHub, read from
 *  its command: `gh pr checks 791 --watch`, `gh run watch 123`, a PR's URL.
 *  Only ever read — the command is never run by Klide. A `cd` elsewhere, or
 *  two different targets in one command, is not something to guess at. */
export type DelegateWatchTarget = { kind: "pr" | "run"; id: number; repo: string | null };

const VALUE_FLAGS = new Set(["-i", "--interval", "-q", "--jq", "-t", "--template", "--json", "-R", "--repo"]);

export function delegateWatchTarget(command: string, cwd: string | null): DelegateWatchTarget | null {
  let found = null as DelegateWatchTarget | null;
  for (const segment of command.split(/&&|\|\||;|\n|\|/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    if (words[0] === "cd") {
      const dir = words.slice(1).join(" ").replace(/^["']|["']$/g, "").replace(/\/+$/, "");
      if (!cwd || dir !== cwd.replace(/\/+$/, "")) return null;
      continue;
    }
    if (words[0].split("/").pop() !== "gh") continue;
    const kind = words[1] === "pr" && words[2] === "checks" ? "pr" : words[1] === "run" && words[2] === "watch" ? "run" : null;
    if (!kind) continue;
    let id: number | null = null;
    let repo: string | null = null;
    for (let i = 3; i < words.length; i++) {
      const word = words[i];
      if (word === "-R" || word === "--repo") { repo = words[i + 1] ?? null; i++; continue; }
      if (word.startsWith("--repo=")) { repo = word.slice(7); continue; }
      if (VALUE_FLAGS.has(word)) { i++; continue; }
      const url = kind === "pr" ? /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/.exec(word) : null;
      if (url && id === null) { repo = url[1]; id = Number(url[2]); continue; }
      if (/^#?\d+$/.test(word) && id === null) id = Number(word.replace("#", ""));
    }
    if (id === null || !Number.isSafeInteger(id)) continue;
    if (repo !== null && (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split("/").some((part) => part === "." || part === ".."))) return null;
    const prev: DelegateWatchTarget | null = found;
    if (prev && (prev.kind !== kind || prev.id !== id || (repo ?? prev.repo) !== prev.repo)) return null;
    found = { kind, id, repo: repo ?? prev?.repo ?? null };
  }
  return found;
}

export const readDelegateWatch = (cwd: string, target: DelegateWatchTarget): Promise<GithubObserver> =>
  invoke("agent_delegate_github_watch", { cwd, kind: target.kind, id: target.id, repo: target.repo });
