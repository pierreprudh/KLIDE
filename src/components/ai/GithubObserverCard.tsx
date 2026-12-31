import { LinkMark } from "../linkMark";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Observer } from "../../agent/observers";
import { githubObserverLabel, githubObserverDetail, githubObserverDuration, followGithubWatch, readGithubObserver, type GithubObserver } from "../../agent/githubObserver";
import { openGitPr } from "../../gitNavigation";
import { openExternal } from "../../externalLink";
import { notify } from "../../toast";
import { CheckIcon } from "../../icons";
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
    if (stopped || restored) return;
    return followGithubWatch({
      read: () => reader.current.read(),
      onWatch: (next) => { setWatch(next); setStale(false); reader.current.onRead?.(next); },
      onError: () => setStale(true),
      running,
    });
  }, [running, stopped, restored]);
  const label = stopped ? "Watching stopped" : stale ? "Status unavailable" : watch ? githubObserverLabel(watch) : restored ? "Status unavailable" : "Checking GitHub…";
  const prLabel = watch?.prNumber ? `PR #${watch.prNumber}` : fallbackLabel;
  const detail = watch && !stale && !stopped ? githubObserverDetail(watch) : "";
  const duration = watch && !stale && !stopped ? githubObserverDuration(watch) : null;
  const state = watch?.prState === "merged" ? "PR merged" : watch?.prState === "closed" ? "PR closed" : watch?.prHeadSha && watch.prHeadSha !== watch.headSha ? "Earlier commit" : "";
  const tone = label === "Checks failed" ? "failed" : label === "Checks passed" || state === "PR merged" ? "passed" : "neutral";
  const openOnline = () => {
    if (watch) void openExternal(watch.prUrl || watch.url).catch(error => notify(String(error), { tone: "error" }));
  };
  const online = watch && <button className="github-observer-action github-observer-online" onClick={openOnline} aria-label="Open in GitHub">GitHub</button>;
  const gitPanel = watch?.prNumber && watch.localRepo === watch.repo && <button className="github-observer-action" onClick={() => openGitPr(watch.cwd, watch.prNumber!)} aria-label="Open in Git panel">Git panel</button>;
  // A pull request that is over says so; its checks no longer matter.
  const over = watch?.prState === "merged" ? "Merged" : watch?.prState === "closed" ? "Closed" : "";
  const section = <div className="klide-island-card"><section className={`klide-island-surface klide-sheet-github github-observer-${tone}`} aria-label="GitHub Actions in side panel">
    <LinkMark site="github" size={16} />
    <span className="klide-result-island-title">{prLabel}</span>
    <span className="klide-sheet-swap">
      <span className="klide-sheet-status" role="status" aria-live="polite" title={restored ? "Saved GitHub status; the original watcher is no longer running" : state || undefined}>
        {over ? tone === "passed" && <CheckIcon size={14} /> : watch?.status !== "completed" && !stopped && !restored
          ? <DotGridLoader size={14} label="Checking GitHub" />
          : tone === "passed" && <CheckIcon size={14} />}
        <span>{over || label}</span>
        {!over && (detail || duration) && <span className="klide-sheet-figure">{detail.replace(/^(\d+)\/(\d+)$/, "$1 of $2") || duration}</span>}
      </span>
      <span className="klide-sheet-actions">
        {running && onStop && <button onClick={onStop} className="github-observer-action">Stop</button>}
        {online}{gitPanel}
      </span>
    </span>
  </section></div>;
  const card = <div className="github-observer-container"><section className={`github-observer github-observer-${tone}`} aria-label="GitHub Actions observer">
    <div className="github-observer-identity">
      <LinkMark site="github" size={36} />
      <span className="github-observer-pr">{prLabel}</span>
    </div>
    <div className="github-observer-content">
      {watch?.status !== "completed" && !stopped && !restored
        ? <DotGridLoader size={18} label="Checking GitHub" />
        : <span className="github-observer-indicator" aria-hidden="true">{tone === "passed" ? "✓" : tone === "failed" ? "!" : ""}</span>}
      <div className="github-observer-line" role="status" aria-live="polite">
        <span className="github-observer-status">{label}{detail && <small className="github-observer-detail">{detail}</small>}</span>
        <span className="github-observer-state">{state && <span>{state}</span>}{restored && <small className="github-observer-detail" title="Saved GitHub status; the original watcher is no longer running">Last known</small>}{duration && <small className="github-observer-detail" title="Checks duration, from first job started to last job finished" aria-label={`Checks took ${duration}`}>{duration}</small>}</span>
      {running && onStop && <button onClick={onStop} className="github-observer-action github-observer-stop">Stop</button>}
      </div>
    </div>
      <div className="github-observer-actions">
        {watch && <button className="github-observer-action github-observer-online" onClick={openOnline} aria-label="Open in GitHub">Open in GitHub<span className="github-observer-arrow" aria-hidden="true">↗</span></button>}
        {watch?.prNumber && watch.localRepo === watch.repo && <button className="github-observer-action" onClick={() => openGitPr(watch.cwd, watch.prNumber!)} aria-label="Open in Git panel">Open in Git panel<span className="github-observer-arrow" aria-hidden="true">↗</span></button>}
      </div>
  </section></div>;
  return <>
    {card}
    {sidebar?.target && createPortal(sidebar.folded
      ? <button type="button" className="klide-result-mark klide-island-mark" onClick={sidebar.onUnfold}
          aria-label={`Show GitHub watcher — ${label}`} title={label}><LinkMark site="github" size={16} /></button>
      : section, sidebar.target)}
  </>;
}
