import { LinkMark } from "../linkMark";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Observer } from "../../agent/observers";
import { githubObserverLabel, githubObserverDetail, githubObserverDuration, githubObserverNeedsRefresh, readGithubObserver, type GithubObserver } from "../../agent/githubObserver";
import { openGitPr } from "../../gitNavigation";
import { openExternal } from "../../externalLink";
import { notify } from "../../toast";
import { DotGridLoader } from "./icons";
import { readObserverCards, saveObserverCard } from "../../agent/observerCards";

/** Polls only while mounted. The native observer still owns the completion
 * notification, including when the user navigates away from this conversation. */
export type ObserverSidebar = { target: HTMLElement | null; folded: boolean; onUnfold: () => void };

export function GithubObserverCard({ observer, runId, onStop, sidebar }: { observer: Observer; runId: string; onStop: () => void; sidebar?: ObserverSidebar }) {
  return <GithubWatchCard
    cached={readObserverCards(runId).find(card => card.observer.id === observer.id)?.watch ?? null}
    read={() => readGithubObserver(runId, observer.id)}
    onRead={next => saveObserverCard(runId, observer, next)}
    running={!observer.restored && observer.status.state === "running"}
    stopped={observer.status.state === "signalled"}
    restored={!!observer.restored}
    fallbackLabel={`Run #${observer.githubWatch?.runId}`}
    onStop={onStop}
    sidebar={sidebar}
  />;
}

/** The card itself, for any watch Klide can read: Kit's own observers, and a
 *  Delegate CLI's background `gh pr checks --watch` (DelegateGithubWatches). */
export function GithubWatchCard({ cached, read, onRead, running, stopped, restored, fallbackLabel, onStop, sidebar }: {
  /** The last status this watch showed, if one was kept. */
  cached: GithubObserver | null;
  read: () => Promise<GithubObserver>;
  onRead?: (watch: GithubObserver) => void;
  running: boolean;
  stopped: boolean;
  /** Its watcher is gone: show the status that was kept, read nothing. */
  restored: boolean;
  fallbackLabel: string;
  /** Absent when this card cannot stop the watch (a Delegate's own shell). */
  onStop?: () => void;
  sidebar?: ObserverSidebar;
}) {
  const [watch, setWatch] = useState<GithubObserver | null>(cached);
  const [stale, setStale] = useState(false);
  const reader = useRef({ read, onRead });
  reader.current = { read, onRead };
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    let retries = 0;
    async function refresh() {
      try {
        const next = await reader.current.read();
        if (!alive) return;
        setWatch(next); setStale(false);
        reader.current.onRead?.(next);
        retries = 0;
        // CI completion is not PR completion: keep the same card fresh until
        // the PR is merged/closed, even after the shell watcher has exited.
        if (!stopped && (running || githubObserverNeedsRefresh(next))) timer = setTimeout(refresh, next.status === "completed" ? 15000 : 8000);
      } catch {
        if (!alive) return;
        setStale(true);
        if (!stopped && (running || retries++ < 3)) timer = setTimeout(refresh, 15000);
      }
    }
    if (!stopped && !restored) void refresh();
    return () => { alive = false; clearTimeout(timer); };
  }, [running, stopped, restored]);
  const observer = { restored };
  const label = stopped ? "Watching stopped" : stale ? "Status unavailable" : watch ? githubObserverLabel(watch) : observer.restored ? "Status unavailable" : "Checking GitHub…";
  const prLabel = watch?.prNumber ? `PR #${watch.prNumber}` : fallbackLabel;
  const detail = watch && !stale && !stopped ? githubObserverDetail(watch) : "";
  const duration = watch && !stale && !stopped ? githubObserverDuration(watch) : null;
  const state = watch?.prState === "merged" ? "PR merged" : watch?.prState === "closed" ? "PR closed" : watch?.prHeadSha && watch.prHeadSha !== watch.headSha ? "Earlier commit" : "";
  const tone = label === "Checks failed" ? "failed" : label === "Checks passed" || state === "PR merged" ? "passed" : "neutral";
  const openOnline = () => {
    if (watch) void openExternal(watch.prUrl || watch.url).catch(error => notify(String(error), { tone: "error" }));
  };
  const card = (inSidebar: boolean) => <div className="github-observer-container"><section className={`github-observer github-observer-${tone}${inSidebar ? " github-observer-sidebar" : ""}`} aria-label={inSidebar ? "GitHub Actions in side panel" : "GitHub Actions observer"}>
    <div className="github-observer-identity">
      <LinkMark site="github" size={inSidebar ? 28 : 36} />
      <span className="github-observer-pr">{prLabel}</span>
    </div>
    <div className="github-observer-content">
      {watch?.status !== "completed" && !stopped && !observer.restored
        ? <DotGridLoader size={18} label="Checking GitHub" />
        : <span className="github-observer-indicator" aria-hidden="true">{tone === "passed" ? "✓" : tone === "failed" ? "!" : ""}</span>}
      <div className="github-observer-line" role="status" aria-live="polite">
        <span className="github-observer-status">{label}{detail && <small className="github-observer-detail">{detail}</small>}</span>
        <span className="github-observer-state">{state && <span>{state}</span>}{observer.restored && <small className="github-observer-detail" title="Saved GitHub status; the original watcher is no longer running">Last known</small>}{duration && <small className="github-observer-detail" title="Checks duration, from first job started to last job finished" aria-label={`Checks took ${duration}`}>{duration}</small>}</span>
      {running && onStop && <button onClick={onStop} className="github-observer-action github-observer-stop">Stop</button>}
      </div>
    </div>
      <div className="github-observer-actions">
        {watch && <button className="github-observer-action github-observer-online" onClick={openOnline} aria-label="Open in GitHub">{inSidebar ? "GitHub" : "Open in GitHub"}<span className="github-observer-arrow" aria-hidden="true">↗</span></button>}
        {watch?.prNumber && watch.localRepo === watch.repo && <button className="github-observer-action" onClick={() => openGitPr(watch.cwd, watch.prNumber!)} aria-label="Open in Git panel">{inSidebar ? "Git panel" : "Open in Git panel"}<span className="github-observer-arrow" aria-hidden="true">↗</span></button>}
      </div>
  </section></div>;
  return <>
    {card(false)}
    {sidebar?.target && createPortal(sidebar.folded
      ? <button type="button" className="github-observer-mark" onClick={sidebar.onUnfold}
          aria-label={`Show GitHub watcher — ${label}`} title={label}><LinkMark site="github" size={22} /></button>
      : card(true), sidebar.target)}
  </>;
}
