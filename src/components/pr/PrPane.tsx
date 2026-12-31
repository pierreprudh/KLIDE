// A pull request beside the conversation that works on it: what it says, where
// it stands, its diff, and what happened on it. It reads GitHub through `gh`
// and never changes the code itself. What needs work goes to the conversation's
// agent as a turn you can see; what is yours to decide (ready, merge, a
// comment) is a button here.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { confirmAction } from "../../confirmAction";
import { errMessage } from "../../errors";
import { openExternal } from "../../externalLink";
import { mergePrTimeline, prCheckPresentation, prCheckSummary, prReadinessSignals, type PrSignalTone } from "../../gitReview";
import { ChevronIcon, MoreIcon, PaneExpandIcon } from "../../icons";
import { gitPrComment, gitPrDiff, gitPrExtras, gitPrMerge, gitPrReady, gitPrView, type PrExtras, type PrMergeMethod, type PullRequestDetails } from "../../ipc/git";
import { addressReviewTask, fixChecksTask, lineCommentTask, pullRequestUrl, resolveConflictsTask, type PullRequestRef } from "../../pullRequest";
import { relativeTimeLong } from "../../time";
import { notify } from "../../toast";
import { parseRemotePatch } from "../ai/remoteChanges";
import { ContextMenu } from "../ContextMenu";
import { PaneFrame, usePaneFrame, type PanePlace } from "../design/PaneFrame";
import { DiffView } from "../diffView";
import { SegmentedTabs } from "../SegmentedTabs";
import { GithubMarkdown } from "./GithubMarkdown";
import { GhAvatar, PRActivity, PRBadge, PRCheckResult, readinessColor, TL_ROW_GAP } from "./prParts";
import "./prPane.css";

type Props = PanePlace & {
  workspaceRoot: string;
  pr: PullRequestRef;
  /** Who answers in that conversation: "Kit", "Claude Code"… */
  agent?: string;
  /** Send a turn into the conversation this pane belongs to. */
  onSend: (task: string) => void;
  onTitle?: (title: string) => void;
};

/** How often an open pull request is read again: often while GitHub works on it. */
const SOON = 10_000, LATER = 60_000;
const MERGE: Record<PrMergeMethod, string> = { merge: "Merge", squash: "Squash and merge", rebase: "Rebase and merge" };

export function PrPane({ workspaceRoot, pr, agent = "Kit", onSend, onTitle, open, ...place }: Props) {
  const pane = usePaneFrame({ open, ...place });
  const { detail, extras, error, now, reload } = usePullRequest(workspaceRoot, pr, open);
  const [view, setView] = useState<"overview" | "changes">("overview");
  const [menu, setMenu] = useState<{ x: number; y: number; fromKeyboard: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const url = pullRequestUrl(pr);
  const title = detail?.title;
  const say = useRef(onTitle);
  say.current = onTitle;
  useEffect(() => { if (title) say.current?.(title); }, [title]);

  const { onExpanded } = place;
  const { expanded } = pane;
  useEffect(() => {
    if (!open || !expanded) return;
    const back = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || (e.target as HTMLElement)?.closest?.("input, textarea, select, [role=dialog], [role=menu]")) return;
      e.preventDefault();
      onExpanded?.(false);
    };
    window.addEventListener("keydown", back);
    return () => window.removeEventListener("keydown", back);
  }, [open, expanded, onExpanded]);

  /** The turn is in the conversation, so the conversation has to be in view. */
  const ask = useCallback((task: string) => { if (expanded) onExpanded?.(false); onSend(task); }, [expanded, onExpanded, onSend]);
  const act = async (what: string, run: () => Promise<unknown>) => {
    setBusy(true);
    try { await run(); return true; }
    catch (e) { notify(`Couldn't ${what} #${pr.number}: ${errMessage(e)}`, { tone: "error" }); return false; }
    finally { setBusy(false); void reload(); }
  };
  const method = extras?.mergeMethod ?? "merge";
  const merge = async (shown: PullRequestDetails) => {
    const checks = prCheckSummary(shown.checks);
    const warning = checks.tone === "attention" || checks.tone === "quiet" ? `Checks: ${checks.summary}. ` : "";
    if (!(await confirmAction(`${warning}It is merged into ${shown.baseRef} on GitHub now, and its branch is deleted there.`, { title: `Merge pull request #${pr.number}?`, action: "Merge" }))) return;
    if (await act("merge", () => gitPrMerge(workspaceRoot, pr.number, method, { repo: pr.repo, head: shown.headSha }))) notify(`Merged #${pr.number}`, { tone: "success" });
  };
  const comment = (body: string) => act("comment on", () => gitPrComment(workspaceRoot, pr.number, pr.repo, body));

  const live = detail?.badge === "open" || detail?.badge === "draft";
  // Without GitHub's word on it, the button stays: GitHub itself refuses.
  const mayMerge = extras?.canMerge ?? true, mayUpdate = extras?.canUpdate ?? true;
  const blocked = detail?.mergeable === "CONFLICTING" ? `It conflicts with ${detail.baseRef}`
    : detail?.mergeState === "BLOCKED" ? "This repository's rules are not met yet" : null;

  return (
    <PaneFrame pane={pane} label={`Pull request #${pr.number}`} open={open} behind={place.behind} swap={place.swap} tabs={place.tabs}>
      <div className="klide-preview-bar">
        <SegmentedTabs value={view} onChange={setView} margin="0" options={[
          { id: "overview", label: "Overview" },
          { id: "changes", label: <>Changes{detail && <span className="klide-pr-lines"><b>+{detail.additions}</b> <i>−{detail.deletions}</i></span>}</> },
        ]} />
        <span style={{ flex: 1 }} />
        {detail?.badge === "draft" && mayUpdate && <button type="button" className="klide-button klide-button-primary klide-pr-main" disabled={busy}
          onClick={() => void act("mark ready", () => gitPrReady(workspaceRoot, pr.number, pr.repo))}>Mark ready</button>}
        {detail?.badge === "open" && mayMerge && <button type="button" className="klide-button klide-button-primary klide-pr-main" disabled={busy || !!blocked}
          title={blocked ?? undefined} onClick={() => void merge(detail)}>{MERGE[method]}</button>}
        <button type="button" className="klide-ws-icon" aria-label="More" title="More" onClick={e => {
          const at = e.currentTarget.getBoundingClientRect();
          setMenu({ x: at.right, y: at.bottom + 6, fromKeyboard: e.detail === 0 });
        }}><MoreIcon size={17} /></button>
        <button type="button" className="klide-ws-icon" aria-label={expanded ? "Back beside the conversation" : "Expand"} title={expanded ? "Back beside the conversation" : "Expand"}
          onClick={() => onExpanded?.(!expanded)}><PaneExpandIcon expanded={expanded} size={16} /></button>
        <i className="klide-preview-progress" data-on={!detail && !error || busy || undefined} aria-hidden />
      </div>
      {menu && <ContextMenu {...menu} align="end" onClose={() => setMenu(null)} items={[
        { type: "item", label: "Open on GitHub", onSelect: () => void openExternal(url) },
        { type: "item", label: "Copy Link", onSelect: () => void navigator.clipboard.writeText(url) },
        { type: "item", label: "Refresh", onSelect: () => void reload() },
      ]} />}

      {!detail ? <div className="klide-preview-stage" style={{ top: 44 }}>
        {error ? <div className="klide-preview-empty" role="alert">
          <b>Could not read pull request #{pr.number}</b><p>{error}</p>
          <button type="button" className="klide-button klide-button-secondary" onClick={() => void reload()}>Try again</button>
        </div> : <div className="klide-preview-empty" data-late role="status">Reading #{pr.number}</div>}
      </div> : <>
        <div className="klide-pr-scroll" hidden={view !== "overview"}>
          <article className="klide-pr-page">
            <header>
              <h1>{detail.title}</h1>
              <p className="klide-pr-meta">
                <PRBadge badge={detail.badge} /><span>#{pr.number}</span><span>{detail.author}, {relativeTimeLong(detail.createdAtMs, now)}</span>
                <span className="klide-pr-branch" title={`${detail.headRef} into ${detail.baseRef}`}>{detail.headRef}<span aria-label="into"> → </span>{detail.baseRef}</span>
              </p>
              {error && <p className="klide-pr-stale" role="status">Could not refresh: {error}</p>}
            </header>
            <Standing detail={detail} extras={extras} agent={agent} live={live} mayUpdate={mayUpdate} onAsk={ask} pr={pr} />
            <section className="klide-pr-body" aria-label="Description">
              {detail.body.trim() ? <GithubMarkdown text={detail.body} /> : <p className="klide-pr-quiet">No description</p>}
            </section>
            <Activity detail={detail} extras={extras} now={now} />
            <Comment onSend={comment} busy={busy} />
          </article>
        </div>
        <Changes shown={view === "changes"} live={open} root={workspaceRoot} pr={pr} detail={detail} agent={agent} narrow={pane.width < 620} onAsk={ask} />
      </>}
    </PaneFrame>
  );
}

/** The pull request as GitHub has it, read again while the pane is on screen. */
function usePullRequest(root: string, { repo, number }: PullRequestRef, open: boolean) {
  const [read, setRead] = useState<{ detail: PullRequestDetails; extras: PrExtras | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const turn = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const [detail, extras] = await Promise.all([gitPrView(root, number, repo), gitPrExtras(root, number, repo).catch(() => null)]);
      if (mine !== turn.current) return;
      setRead(before => ({ detail, extras: extras ?? before?.extras ?? null }));
      setError(null);
    } catch (e) {
      if (mine === turn.current) setError(errMessage(e));
    }
    if (mine === turn.current) setNow(Date.now());
  }, [root, repo, number]);
  useEffect(() => () => { turn.current++; }, []);

  const detail = read?.detail ?? null;
  const settled = detail?.badge === "merged" || detail?.badge === "closed";
  const working = !!detail && !settled && (prCheckSummary(detail.checks).tone === "quiet" || detail.mergeable === "UNKNOWN");
  useEffect(() => {
    if (!open) return;
    void reload();
    const back = () => { if (!document.hidden) void reload(); };
    window.addEventListener("focus", back);
    return () => window.removeEventListener("focus", back);
  }, [open, reload]);
  useEffect(() => {
    if (!open || settled) return;
    const timer = window.setInterval(() => { if (!document.hidden) void reload(); }, working ? SOON : LATER);
    return () => window.clearInterval(timer);
  }, [open, settled, working, reload]);
  return { detail, extras: read?.extras ?? null, error, now, reload };
}

/** Where it stands, one line each, with the one thing to do about it. */
function Standing({ detail, extras, agent, live, mayUpdate, pr, onAsk }: {
  detail: PullRequestDetails; extras: PrExtras | null; agent: string; live: boolean; mayUpdate: boolean; pr: PullRequestRef; onAsk: (task: string) => void;
}) {
  const [checks, review] = prReadinessSignals(detail);
  const [checksOpen, setChecksOpen] = useState(false);
  const named = { ...pr, headRef: detail.headRef, baseRef: detail.baseRef };
  const failing = (detail.checks ?? []).some(c => prCheckPresentation(c.state).tone === "attention");
  const toResolve = extras?.threads.filter(t => !t.resolved).length ?? 0;
  const reviewers = [...new Set([...(detail.requestedReviewers ?? []), ...detail.reviewedBy])];
  const merging = mergeLine(detail);
  const does = live && mayUpdate;
  const list = [...(detail.checks ?? [])].sort((a, b) => rank(a.state) - rank(b.state));
  return (
    <section className="klide-pr-standing" aria-label="Status">
      <div className="klide-pr-row">
        {list.length > 0
          ? <button type="button" className="klide-pr-fold" aria-expanded={checksOpen} aria-label={`Checks: ${checks.value}`} onClick={() => setChecksOpen(!checksOpen)}>Checks <ChevronIcon open={checksOpen} size={12} /></button>
          : <span>Checks</span>}
        <PRCheckResult checks={detail.checks} />
        {does && failing && <Ask agent={agent} verb="Fix" onClick={() => onAsk(fixChecksTask(named, detail.checks))} />}
      </div>
      {checksOpen && <ul className="klide-pr-checks">{list.map((check, i) => {
        const state = prCheckPresentation(check.state);
        return <li key={i}>
          <span>{check.name || "Unnamed check"}</span>
          {check.url
            ? <button type="button" title="Open its log on GitHub" onClick={() => void openExternal(check.url!)} style={{ color: readinessColor(state.tone) }}>{state.label}</button>
            : <span style={{ color: readinessColor(state.tone) }}>{state.label}</span>}
        </li>;
      })}</ul>}
      <div className="klide-pr-row">
        <span className="klide-pr-who">Review{reviewers.length > 0 && <span title={reviewers.join(", ")}>{reviewers.slice(0, 3).map(login => <GhAvatar key={login} login={login} size={18} />)}</span>}</span>
        <Value tone={toResolve ? "attention" : review.tone}>{review.value === "Done" ? "Approved" : review.value}{toResolve > 0 && <span>{toResolve} open {toResolve === 1 ? "comment" : "comments"}</span>}</Value>
        {does && (toResolve > 0 || detail.reviewDecision === "CHANGES_REQUESTED") && <Ask agent={agent} verb="Address" onClick={() => onAsk(addressReviewTask(named))} />}
      </div>
      {live && <div className="klide-pr-row">
        <span>Merging</span>
        <Value tone={merging.tone}>{merging.value}</Value>
        {does && detail.mergeable === "CONFLICTING" && <Ask agent={agent} verb="Resolve" onClick={() => onAsk(resolveConflictsTask(named))} />}
      </div>}
    </section>
  );
}
const rank = (state: string) => ["attention", "quiet", "success", "muted"].indexOf(prCheckPresentation(state).tone);

function mergeLine({ mergeable, mergeState, baseRef, isDraft }: PullRequestDetails): { value: string; tone: PrSignalTone } {
  if (mergeable === "CONFLICTING") return { value: `Conflicts with ${baseRef}`, tone: "attention" };
  if (isDraft) return { value: "Still a draft", tone: "quiet" };
  if (mergeable !== "MERGEABLE") return { value: "GitHub is checking", tone: "quiet" };
  if (mergeState === "BLOCKED") return { value: "Waiting for this repository's rules", tone: "quiet" };
  if (mergeState === "BEHIND") return { value: `Behind ${baseRef}`, tone: "quiet" };
  return { value: "No conflicts", tone: "muted" };
}

function Value({ tone, children }: { tone: PrSignalTone; children: ReactNode }) {
  return <span className="klide-pr-value" style={{ color: readinessColor(tone) }}>{children}</span>;
}

/** Hands the row's problem to the agent, once: a second click would ask twice. */
function Ask({ agent, verb, onClick }: { agent: string; verb: string; onClick: () => void }) {
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (!asked) return;
    const timer = window.setTimeout(() => setAsked(false), 10_000);
    return () => window.clearTimeout(timer);
  }, [asked]);
  return <button type="button" className="klide-button klide-button-secondary klide-pr-ask" disabled={asked} aria-label={asked ? `Asked ${agent}` : `${verb} with ${agent}`} title={`${verb} with ${agent}`}
    onClick={() => { setAsked(true); onClick(); }}>{asked ? "Asked" : verb}<span className="klide-pr-agent">&nbsp;{asked ? agent : `with ${agent}`}</span></button>;
}

function Activity({ detail, extras, now }: { detail: PullRequestDetails; extras: PrExtras | null; now: number }) {
  const events = useMemo(() => mergePrTimeline({ ...detail, threads: extras?.threads }), [detail, extras]);
  if (events.length === 0) return null;
  return <section aria-label="Activity">
    <h2>Activity</h2>
    <div style={{ display: "flex", flexDirection: "column", gap: TL_ROW_GAP }}><PRActivity events={events} nowMs={now} /></div>
  </section>;
}

function Comment({ onSend, busy }: { onSend: (body: string) => Promise<boolean>; busy: boolean }) {
  const [text, setText] = useState("");
  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!busy && text.trim() && await onSend(text.trim())) setText("");
  };
  return <form className="klide-pr-comment" onSubmit={e => void send(e)}>
    <textarea rows={1} value={text} placeholder="Leave a comment on GitHub" aria-label="Comment on GitHub" onChange={e => setText(e.target.value)}
      onKeyDown={e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }} />
    <button type="submit" className="klide-button klide-button-secondary klide-pr-ask" disabled={busy || !text.trim()}>Comment</button>
  </form>;
}

/** The diff, read when first asked for and again when the branch moved. */
function Changes({ shown, live, root, pr: { repo, number }, detail, agent, narrow, onAsk }: {
  shown: boolean; live: boolean; root: string; pr: PullRequestRef; detail: PullRequestDetails; agent: string; narrow: boolean; onAsk: (task: string) => void;
}) {
  const [diff, setDiff] = useState<{ head: string; text: string } | { head: string; error: string } | null>(null);
  const [tries, setTries] = useState(0);
  const head = detail.headSha;
  const wanted = shown && live && diff?.head !== head;
  useEffect(() => {
    if (!wanted) return;
    let over = false;
    gitPrDiff(root, number, repo)
      .then(text => { if (!over) setDiff({ head, text }); })
      .catch(e => { if (!over) setDiff({ head, error: errMessage(e) }); });
    return () => { over = true; };
  }, [wanted, root, number, repo, head, tries]);
  const text = diff && "text" in diff ? diff.text : null;
  const patch = useMemo(() => text === null ? null : parseRemotePatch(text), [text]);
  const named = { repo, number, headRef: detail.headRef, baseRef: detail.baseRef };
  return <div className="klide-pr-scroll" hidden={!shown}>
    {patch && patch.blocks.length > 0 ? <div className="klide-pr-diff">
      <DiffView key={diff!.head} blocks={patch.blocks} limit={1500} fileCounts={patch.counts} inset={false} flush compact={narrow} stickyBackdrop="var(--bg-elevated)"
        commentActionLabel={`Send to ${agent}`} onLineComment={comment => onAsk(lineCommentTask(named, comment))} />
    </div> : <div className="klide-pr-none"><div className="klide-preview-empty" data-late={!diff || undefined}>
      {!diff ? "Reading the changes" : "error" in diff ? <>
        <b>Could not read the changes</b><p>{diff.error}</p>
        <button type="button" className="klide-button klide-button-secondary" onClick={() => { setDiff(null); setTries(tries + 1); }}>Try again</button>
        <button type="button" className="klide-button klide-button-subtle" onClick={() => void openExternal(`${pullRequestUrl({ repo, number })}/files`)}>Open on GitHub</button>
      </> : "No changes in this pull request"}
    </div></div>}
  </div>;
}
