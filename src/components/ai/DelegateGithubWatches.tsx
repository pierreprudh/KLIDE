// A Delegate CLI's own background GitHub watch — Claude Code's
// `gh pr checks 791 --watch` in a `run_in_background` shell — drawn as the
// same GitHub card Kit's observers get, under the message that started it.
//
// Klide does not own that shell (it runs inside the CLI), so the card reads
// GitHub itself from the PR or run number in the command; the command is never
// run here. While the shell runs the card stays live; afterwards it keeps the
// last status it read (localStorage, per call) and reads again only while the
// PR can still change.

import { useMemo } from "react";
import { createPortal } from "react-dom";
import { delegateWatchTarget, githubObserverNeedsRefresh, readDelegateWatch, type DelegateWatchTarget, type GithubObserver } from "../../agent/githubObserver";
import { GithubWatchCard } from "./GithubObserverCard";
import { isBackgroundShell } from "./toolRuns";
import type { Msg } from "./types";

type Watch = { callId: string; target: DelegateWatchTarget; running: boolean; anchor: number };

const key = (callId: string) => `klide.delegate-watch.${callId}`;
function readKept(callId: string): GithubObserver | null {
  try { return JSON.parse(localStorage.getItem(key(callId)) ?? "null"); } catch { return null; }
}
function keep(callId: string, watch: GithubObserver) {
  try { localStorage.setItem(key(callId), JSON.stringify(watch)); } catch { /* Storage may be unavailable. */ }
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

export function DelegateGithubWatches({ msgs, cwd, live, messageRoot }: { msgs: Msg[]; cwd: string | null; live: boolean; messageRoot: HTMLElement | null }) {
  const watches = useMemo(() => delegateGithubWatches(msgs, cwd, live), [msgs, cwd, live]);
  if (!cwd || watches.length === 0) return null;
  return <>{watches.map((w) => {
    const target = messageRoot?.querySelector<HTMLElement>(`[data-observer-slot="${w.anchor}"]`);
    if (!target) return null;
    const kept = readKept(w.callId);
    const card = <GithubWatchCard
      key={w.callId}
      cached={kept}
      read={() => readDelegateWatch(cwd, w.target)}
      onRead={(next) => keep(w.callId, next)}
      running={w.running}
      stopped={false}
      // A finished watch whose PR can no longer change shows what was kept.
      restored={!w.running && kept !== null && !githubObserverNeedsRefresh(kept)}
      fallbackLabel={w.target.kind === "pr" ? `PR #${w.target.id}` : `Run #${w.target.id}`}
    />;
    return createPortal(card, target, w.callId);
  })}</>;
}
