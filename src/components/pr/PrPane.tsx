// A pull request beside the conversation that works on it: what it says, where
// it stands, its diff, and what happened on it. It reads GitHub through `gh`
// and never changes the code itself. What needs work goes to the conversation's
// agent as a turn you can see; what is yours to decide (ready, merge, a
// comment) is a button here.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject, type UIEvent } from "react";
import { confirmAction } from "../../confirmAction";
import { errMessage } from "../../errors";
import { openExternal } from "../../externalLink";
import { mergePrTimeline, prCheckPresentation, prCheckSummary, prTakesMerge } from "../../gitReview";
import { ChevronIcon, MoreIcon, PaneExpandIcon, PullRequestIcon } from "../../icons";
import { gitPrComment, gitPrDiff, gitPrExtras, gitPrMerge, gitPrReady, gitPrView, type PrExtras, type PrMergeMethod, type PullRequestDetails } from "../../ipc/git";
import { fixTask, lineCommentTask, pullRequestUrl, type PullRequestRef } from "../../pullRequest";
import { relativeTimeLong } from "../../time";
import { notify } from "../../toast";
import { parseRemotePatch } from "../ai/remoteChanges";
import { ContextMenu } from "../ContextMenu";
import { PaneFrame, usePaneFrame, type PanePlace } from "../design/PaneFrame";
import { DiffView, type DiffReveal } from "../diffView";
import { useFindBar } from "../FindBar";
import { SegmentedTabs } from "../SegmentedTabs";
import { SiteIcon } from "../siteIcon";
import { GithubMarkdown } from "./GithubMarkdown";
import { PrFind } from "./PrFind";
import { GhAvatar, PR_STATUS, PRActivity } from "./prParts";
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
  // The bar is part of the page until something slides under it.
  const [under, setUnder] = useState({ overview: false, changes: false });
  const slid = (which: "overview" | "changes") => (e: UIEvent<HTMLElement>) => {
    const now = e.currentTarget.scrollTop > 0;
    setUnder(before => before[which] === now ? before : { ...before, [which]: now });
  };
  const changes = useChanges(workspaceRoot, pr, detail?.headSha, open && view === "changes");
  const [reveal, setReveal] = useState<DiffReveal | null>(null);
  const card = useRef<HTMLDivElement>(null), page = useRef<HTMLDivElement>(null), diff = useRef<HTMLDivElement>(null);
  const bar = useFind(open, !!detail, card, view === "overview" ? page : diff);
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
  // While GitHub would refuse, there is no button: the facts say why.
  const ready = !!detail && prTakesMerge(detail);

  return (
    <PaneFrame pane={pane} label={`Pull request #${pr.number}`} open={open} behind={place.behind} swap={place.swap} tabs={place.tabs} card={card}>
      <div className="klide-preview-bar klide-pr-bar" data-under={under[view] || undefined} data-finding={bar.open || undefined}>
        <SegmentedTabs value={view} onChange={setView} margin="0" options={[
          { id: "overview", label: "Overview" },
          { id: "changes", label: <>Changes{detail && <span className="klide-pr-lines"><b>+{detail.additions}</b> <i>−{detail.deletions}</i></span>}</> },
        ]} />
        <span style={{ flex: 1 }} />
        <button type="button" className="klide-ws-icon" aria-label="More" title="More" onClick={e => {
          const at = e.currentTarget.getBoundingClientRect();
          setMenu({ x: at.right, y: at.bottom + 6, fromKeyboard: e.detail === 0 });
        }}><MoreIcon size={17} /></button>
        <button type="button" className="klide-ws-icon" aria-label={expanded ? "Back beside the conversation" : "Expand"} title={expanded ? "Back beside the conversation" : "Expand"}
          onClick={() => onExpanded?.(!expanded)}><PaneExpandIcon expanded={expanded} size={16} /></button>
        {detail?.badge === "draft" && mayUpdate && <button type="button" className="klide-button klide-button-primary" disabled={busy}
          onClick={() => void act("mark ready", () => gitPrReady(workspaceRoot, pr.number, pr.repo))}>Mark ready</button>}
        {ready && mayMerge && <button type="button" className="klide-button klide-button-primary" disabled={busy} onClick={() => void merge(detail)}>{MERGE[method]}</button>}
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
        <PrFind bar={bar} view={view} page={page} diff={diff} blocks={changes.patch?.blocks ?? null} reading={!changes.diff} onRow={setReveal} />
        <div ref={page} tabIndex={-1} className="klide-pr-scroll" data-finding={bar.open || undefined} hidden={view !== "overview"} onScroll={slid("overview")}>
          <article className="klide-pr-page">
            <header>
              <h1>{detail.title}</h1>
              <p>{detail.author} opened it {relativeTimeLong(detail.createdAtMs, now)}</p>
              {error && <p className="klide-pr-stale" role="status">Could not refresh: {error}</p>}
            </header>
            <Facts detail={detail} extras={extras} agent={agent} may={live && mayUpdate} onAsk={ask} pr={pr} />
            <div className="klide-pr-text">
              <section aria-label="Description">
                {detail.body.trim() ? <GithubMarkdown text={detail.body} /> : <p className="klide-pr-quiet">No description</p>}
              </section>
              <Activity detail={detail} extras={extras} now={now} />
              <Comment onSend={comment} busy={busy} />
            </div>
          </article>
        </div>
        <div ref={diff} tabIndex={-1} className="klide-pr-scroll" data-finding={bar.open || undefined} hidden={view !== "changes"} onScroll={slid("changes")}>
          <Changes read={changes} reveal={reveal} pr={pr} detail={detail} agent={agent} narrow={pane.width < 620} onAsk={ask} />
        </div>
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
  const working = !!detail && !settled && (prCheckSummary(detail.checks).tone === "quiet" || detail.mergeable === "UNKNOWN" || detail.mergeState === "UNKNOWN");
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

/** Where it stands, said once and quietly beside the text. Only what is in the
 *  way has colour, and one button hands all of that to the agent. */
function Facts({ detail, extras, agent, may, pr, onAsk }: {
  detail: PullRequestDetails; extras: PrExtras | null; agent: string; may: boolean; pr: PullRequestRef; onAsk: (task: string) => void;
}) {
  const [allChecks, setAllChecks] = useState(false);
  const status = PR_STATUS[detail.badge];
  const live = detail.badge === "open" || detail.badge === "draft";
  const conflicts = live && detail.mergeable === "CONFLICTING";
  const waits = detail.badge !== "open" || conflicts ? null
    : detail.mergeState === "BLOCKED" ? "Its rules are not met yet" : detail.mergeState === "BEHIND" ? `Behind ${detail.baseRef}`
    : detail.mergeable === "UNKNOWN" || detail.mergeState === "UNKNOWN" ? "GitHub is checking it" : null;

  const reviewers = [...new Set([...(detail.requestedReviewers ?? []), ...detail.reviewedBy])];
  const verdict = { APPROVED: "Approved", CHANGES_REQUESTED: "Changes requested" }[detail.reviewDecision] ?? (detail.requestedReviewers?.length ? "Waiting" : reviewers.length ? "Commented" : "Needs a review");
  const toResolve = extras?.threads.filter(t => !t.resolved).length ?? 0;
  const reviewed = reviewers.length > 0 || toResolve > 0 || detail.reviewDecision === "REVIEW_REQUIRED";

  const checks = [...(detail.checks ?? [])].sort((a, b) => rank(a.state) - rank(b.state));
  const failing = checks.filter(c => prCheckPresentation(c.state).tone === "attention");
  const running = checks.filter(c => prCheckPresentation(c.state).tone === "quiet");

  const trouble = { conflicts, review: live && (toResolve > 0 || detail.reviewDecision === "CHANGES_REQUESTED"), failing: failing.map(c => c.name) };
  return (
    <aside className="klide-pr-facts" aria-label="Status">
      <Fact name="Status">
        <span><PullRequestIcon size={15} style={{ color: status.color }} />{status.label}</span>
        <button type="button" title="Open on GitHub" onClick={() => void openExternal(pullRequestUrl(pr))}><SiteIcon href={pullRequestUrl(pr)} size={15} />#{pr.number}</button>
        {conflicts && <span className="klide-pr-wrong">Conflicts with {detail.baseRef}</span>}
        {waits && <span>{waits}</span>}
      </Fact>
      {reviewed ? <Fact name="Review">
        <span title={reviewers.join(", ") || undefined}>{reviewers.slice(0, 3).map(login => <GhAvatar key={login} login={login} size={15} />)}{verdict}</span>
        {toResolve > 0 && <span>{toResolve} open {toResolve === 1 ? "comment" : "comments"}</span>}
      </Fact> : <Fact name="No reviewers" />}
      {checks.length > 0 ? <Fact name="Checks">
        <button type="button" aria-expanded={allChecks} className={failing.length ? "klide-pr-wrong" : undefined} onClick={() => setAllChecks(!allChecks)}>
          {failing.length ? `${failing.length} of ${checks.length} failed` : running.length ? `${running.length} of ${checks.length} running` : `${checks.length} passed`}
          <ChevronIcon open={allChecks} size={11} />
        </button>
        {allChecks && <ul>{checks.map((check, i) => {
          const state = prCheckPresentation(check.state), name = check.name || "Unnamed check";
          const line = <><span title={name}>{name}</span><span className={state.tone === "attention" ? "klide-pr-wrong" : undefined}>{state.label}</span></>;
          return <li key={i}>{check.url ? <button type="button" title="Open its log on GitHub" onClick={() => void openExternal(check.url!)}>{line}</button> : line}</li>;
        })}</ul>}
      </Fact> : <Fact name="No checks" />}
      {may && (trouble.conflicts || trouble.review || trouble.failing.length > 0)
        && <Ask agent={agent} onClick={() => onAsk(fixTask({ ...pr, headRef: detail.headRef, baseRef: detail.baseRef }, trouble))} />}
    </aside>
  );
}
const rank = (state: string) => ["attention", "quiet", "success", "muted"].indexOf(prCheckPresentation(state).tone);

function Fact({ name, children }: { name: string; children?: ReactNode }) {
  return <section><h2>{name}</h2>{children}</section>;
}

/** Once pressed it rests a while: GitHub shows the result only after a push. */
function Ask({ agent, onClick }: { agent: string; onClick: () => void }) {
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (!asked) return;
    const timer = window.setTimeout(() => setAsked(false), 10_000);
    return () => window.clearTimeout(timer);
  }, [asked]);
  return <button type="button" className="klide-button klide-button-ghost" disabled={asked} onClick={() => { setAsked(true); onClick(); }}>{asked ? `Asked ${agent}` : `Fix with ${agent}`}</button>;
}

function Activity({ detail, extras, now }: { detail: PullRequestDetails; extras: PrExtras | null; now: number }) {
  const events = useMemo(() => mergePrTimeline({ ...detail, threads: extras?.threads }), [detail, extras]);
  if (events.length === 0) return null;
  return <section aria-label="Activity" className="klide-pr-activity">
    <h2>Activity</h2>
    <PRActivity events={events} nowMs={now} />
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
    {text.trim() && <button type="submit" className="klide-button klide-button-primary" disabled={busy}>Comment</button>}
  </form>;
}

/** ⌘F is the pull request's while it is where you last were: opened, clicked or
 *  typed in. A click in the conversation gives it back to the conversation. */
function useFind(open: boolean, ready: boolean, card: RefObject<HTMLDivElement | null>, scroller: RefObject<HTMLDivElement | null>) {
  const bar = useFindBar(useCallback(() => {}, []));
  const now = useRef({ bar, scroller, ready });
  useLayoutEffect(() => { now.current = { bar, scroller, ready }; });
  // The bar takes its own row, so nothing is found underneath it. The text
  // stays where it was, unless there is nothing above it to give.
  const was = useRef(false);
  useLayoutEffect(() => {
    if (was.current === bar.open) return;
    was.current = bar.open;
    const page = scroller.current;
    if (page && page.scrollTop > 0) page.scrollTop += bar.open ? FIND_ROW : -FIND_ROW;
  }, [bar.open, scroller]);
  useEffect(() => {
    if (!open) return;
    let here = true;
    const pane = () => card.current?.closest("aside");
    const moved = (e: Event) => { here = !!pane()?.contains(e.target as Node); };
    const key = (e: KeyboardEvent) => {
      const { bar, scroller, ready } = now.current;
      if (!here || !ready) return;
      const take = () => { e.preventDefault(); e.stopPropagation(); };
      if (e.key === "Escape") {
        // With the bar closed, Esc stays the menu's, the comment's or the wide pane's.
        const typing = (e.target as HTMLElement).closest?.("textarea");
        if (!typing && bar.dismiss()) take();
        return;
      }
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "f") return;
      take();
      // Closing the bar leaves the keys with the page it was opened on.
      if (!pane()?.contains(document.activeElement)) scroller.current?.focus({ preventScroll: true });
      bar.find();
    };
    window.addEventListener("pointerdown", moved, true);
    window.addEventListener("focusin", moved, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointerdown", moved, true);
      window.removeEventListener("focusin", moved, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [open, card]);
  return bar;
}
const FIND_ROW = 46;

/** The diff, read when first asked for and again when the branch moved. */
function useChanges(root: string, { repo, number }: PullRequestRef, head: string | undefined, on: boolean) {
  const [diff, setDiff] = useState<{ head: string; text: string } | { head: string; error: string } | null>(null);
  const [tries, setTries] = useState(0);
  const wanted = on && head !== undefined && diff?.head !== head;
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
  return { diff, patch, retry: () => { setDiff(null); setTries(tries + 1); } };
}

function Changes({ read: { diff, patch, retry }, reveal, pr: { repo, number }, detail, agent, narrow, onAsk }: {
  read: ReturnType<typeof useChanges>; reveal: DiffReveal | null; pr: PullRequestRef; detail: PullRequestDetails; agent: string; narrow: boolean; onAsk: (task: string) => void;
}) {
  const named = { repo, number, headRef: detail.headRef, baseRef: detail.baseRef };
  return patch && patch.blocks.length > 0 ? <div className="klide-pr-diff">
    <DiffView key={diff!.head} blocks={patch.blocks} limit={1500} fileCounts={patch.counts} inset={false} flush compact={narrow} stickyBackdrop="var(--bg-elevated)" reveal={reveal}
      commentActionLabel={`Send to ${agent}`} onLineComment={comment => onAsk(lineCommentTask(named, comment))} />
  </div> : <div className="klide-pr-none"><div className="klide-preview-empty" data-late={!diff || undefined}>
    {!diff ? "Reading the changes" : "error" in diff ? <>
      <b>Could not read the changes</b><p>{diff.error}</p>
      <button type="button" className="klide-button klide-button-secondary" onClick={retry}>Try again</button>
      <button type="button" className="klide-button klide-button-subtle" onClick={() => void openExternal(`${pullRequestUrl({ repo, number })}/files`)}>Open on GitHub</button>
    </> : "No changes in this pull request"}
  </div></div>;
}
