// A Delegate CLI's own background GitHub watch — Claude Code's
// `gh pr checks 791 --watch` in a `run_in_background` shell — drawn as the
// same GitHub card Kit's observers get, right above the composer.
//
// Klide does not own that shell (it runs inside the CLI), so the card reads
// GitHub itself from the PR or run number in the command; the command is never
// run here. While the shell runs the card stays live; afterwards it keeps the
// last status it read (localStorage, per call) and reads again only while the
// PR can still change.

import { useMemo, useState } from "react";
import { delegateWatchTarget, githubObserverNeedsRefresh, readDelegateWatch, type DelegateWatchTarget, type GithubObserver } from "../../agent/githubObserver";
import { GithubWatchCard } from "./GithubObserverCard";
import { isBackgroundShell } from "./toolRuns";
import { turnStart } from "./turnSubagents";
import type { Msg } from "./types";

type Watch = { callId: string; target: DelegateWatchTarget; running: boolean; anchor: number };

const key = (callId: string) => `klide.delegate-watch.${callId}`;
function readKept(callId: string): GithubObserver | null {
  try { return JSON.parse(localStorage.getItem(key(callId)) ?? "null"); } catch { return null; }
}
/** The most recent watches keep their status; older ones are let go. */
const KEPT_MAX = 50;
const INDEX = "klide.delegate-watch.index";
function keep(callId: string, watch: GithubObserver) {
  try {
    localStorage.setItem(key(callId), JSON.stringify(watch));
    const ids: string[] = JSON.parse(localStorage.getItem(INDEX) ?? "[]");
    const next = [...ids.filter((id) => id !== callId), callId];
    for (const old of next.slice(0, Math.max(0, next.length - KEPT_MAX))) localStorage.removeItem(key(old));
    localStorage.setItem(INDEX, JSON.stringify(next.slice(-KEPT_MAX)));
  } catch { /* Storage may be unavailable. */ }
}

/** Every background GitHub watch a Delegate CLI started in `msgs`, and the
 *  assistant message its card hangs under (the last one of that response). */
export function delegateGithubWatches(msgs: Msg[], cwd: string | null, live: boolean): Watch[] {
  const out: Watch[] = [];
  msgs.forEach((m, index) => {
    if (m.role !== "assistant") return;
    for (const call of m.toolCalls ?? []) {
      if (!call.id || !isBackgroundShell(call)) continue;
      const command = (call.args as { command?: unknown } | undefined)?.command;
      const target = typeof command === "string" ? delegateWatchTarget(command, cwd) : null;
      if (!target) continue;
      let anchor = index;
      for (let i = index + 1; i < msgs.length; i++) {
        if (msgs[i].role === "user" || msgs[i].role === "system") break;
        if (msgs[i].role === "assistant") anchor = i;
      }
      out.push({ callId: call.id, target, running: live && call.subagent?.status === "running", anchor });
    }
  });
  return out;
}

/** The turn in hand's watches (see `turnStart`). */
export function turnGithubWatches(msgs: Msg[], cwd: string | null, live: boolean): Watch[] {
  return delegateGithubWatches(msgs.slice(turnStart(msgs)), cwd, live);
}

export type WatchCard = { key: string; watch: Watch; running: boolean; kept: GithubObserver | null };

/** One card per thing watched. A CLI often watches the same PR twice — it
 *  pushed again, or its first shell timed out — and once a run's status has
 *  been read it can turn out to belong to a PR that already has a card. The
 *  PR's own watch speaks for the group, then the latest one; the card stays
 *  live while any of them runs, and keeps its place (the first one's key). */
export function githubWatchCards(watches: Watch[], kept: (callId: string) => GithubObserver | null): WatchCard[] {
  const groups: { kind: string; id: number; repo: string | null; watches: Watch[] }[] = [];
  for (const w of watches) {
    const status = kept(w.callId);
    const kind = status?.prNumber ? "pr" : w.target.kind;
    const id = status?.prNumber || w.target.id;
    const repo = status?.repo ?? w.target.repo;
    // A command that names no repo joins its number's card until it is read.
    const group = groups.find((g) => g.kind === kind && g.id === id && (!g.repo || !repo || g.repo.toLowerCase() === repo.toLowerCase()));
    if (group) { group.watches.push(w); group.repo ??= repo; }
    else groups.push({ kind, id, repo, watches: [w] });
  }
  return groups.map((g) => {
    const watch = g.watches.filter((w) => w.target.kind === "pr").pop() ?? g.watches[g.watches.length - 1];
    return { key: g.watches[0].callId, watch, running: g.watches.some((w) => w.running), kept: kept(watch.callId) };
  });
}

/** The watches of the turn in hand — since the person last sent something
 *  (a message still queued behind the Run does not count) — drawn right above
 *  the composer, where the turn's sub-agents wait too. */
export function DelegateGithubWatches({ msgs, cwd, live }: { msgs: Msg[]; cwd: string | null; live: boolean }) {
  const watches = useMemo(() => turnGithubWatches(msgs, cwd, live), [msgs, cwd, live]);
  // A first read can reveal that two watches share a PR: group them again.
  const [, regroup] = useState(0);
  if (!cwd || watches.length === 0) return null;
  return <div className="klide-delegate-watches">{githubWatchCards(watches, readKept).map(({ key: cardKey, watch: w, running, kept }) => <GithubWatchCard
      key={cardKey}
      cached={kept}
      read={() => readDelegateWatch(cwd, w.target)}
      onRead={(next) => { keep(w.callId, next); if (!kept) regroup((n) => n + 1); }}
      running={running}
      stopped={false}
      // A finished watch whose PR can no longer change shows what was kept.
      restored={!running && kept !== null && !githubObserverNeedsRefresh(kept)}
      fallbackLabel={w.target.kind === "pr" ? `PR #${w.target.id}` : `Run #${w.target.id}`}
    />)}</div>;
}
