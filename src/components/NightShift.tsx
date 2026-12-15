// Night shift starts with a scan. Email links and notifications land directly
// on a specific GitHub recap, independently of local scan schedules.

import { useCallback, useEffect, useRef, useState } from "react";
import type { RecapTarget } from "../ipc/deepLink";
import { githubRecapMerge, githubRecapRequestFix, githubRecaps, type Recap, type RecapList, type RecapPr } from "../ipc/git";
import { fixesRequested, mergeablePrs, newestRecap, outcomeLabels, prOutcome, type PrOutcome, prStatusText, recapSummaryText, rememberFixRequested } from "../nightShift";
import { MissionViewTabs, type MissionNavigation } from "./missionControl/MissionViewTabs";
import { ClockIcon, ErrorIcon, GitIcon, InfoIcon, OpenInEditorIcon, ReviewIcon, SuccessIcon, CloseIcon } from "../icons";
import { openExternal } from "../externalLink";
import { errMessage } from "../errors";
import { relativeTime } from "../time";
import { notify } from "../toast";
import { NightScans } from "./NightScans";
import type { ScheduleDefaults } from "./Scheduled";
import "./scheduled.css";
import "./nightShift.css";

const outcomeIcons = {
  fail: ErrorIcon, pass: SuccessIcon, "no-verdict": InfoIcon,
  reviewing: ClockIcon, merged: GitIcon, closed: CloseIcon,
} satisfies Record<PrOutcome, typeof SuccessIcon>;

function groupChanges(recap: Recap) {
  const groups: Partial<Record<PrOutcome, RecapPr[]>> = {};
  for (const pr of recap.prs) (groups[prOutcome(pr)] ??= []).push(pr);
  return (Object.keys(outcomeLabels) as PrOutcome[]).flatMap(outcome => {
    const changes = groups[outcome];
    return changes ? [{ outcome, changes, Icon: outcomeIcons[outcome] }] : [];
  });
}

function recapName(recap: Recap) {
  return recap.job || recap.title || "Night shift";
}

type RowState =
  | { kind: "merging" }
  | { kind: "requested"; head: string }
  | { kind: "fixing" }
  | { kind: "error"; text: string };

function mergeRequested(pr: RecapPr, state?: RowState) {
  return state?.kind === "requested" && state.head === pr.live?.mergeHead;
}

export type NightShiftProps = ScheduleDefaults & {
  onDiscussReport: (report: string) => void;
  navigation: MissionNavigation;
  request: RecapTarget | null;
};

export function NightShift(props: NightShiftProps) {
  const [recaps, setRecaps] = useState(!!props.request);
  useEffect(() => { if (props.request) setRecaps(true); }, [props.request]);
  return <section className="scheduled-page night-shift-page shell-enter" aria-label="Night shift">
    <header className="scheduled-header">
      <h1 className="scheduled-mission-title">Mission Control</h1>
      <MissionViewTabs value="night-shift" {...props.navigation} />
      <button type="button" className="scheduled-new" onClick={() => setRecaps(!recaps)}>
        {recaps ? "Scans" : "PR recaps"}
      </button>
    </header>
    {!props.workspaceRoot ? <main className="scheduled-empty">Open a project to see its night shifts.</main>
      : recaps ? <Recaps {...props} onScan={() => setRecaps(false)} />
      : <NightScans {...props} workspaceRoot={props.workspaceRoot} />}
  </section>;
}

function Recaps(props: NightShiftProps & { onScan: () => void }) {
  const { workspaceRoot } = props;
  const [list, setList] = useState<RecapList | null>(null);
  const [loading, setLoading] = useState(!!workspaceRoot);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState(props.request);
  const [rows, setRows] = useState<Record<number, RowState>>({});
  const [confirm, setConfirm] = useState<number | "all" | null>(null);
  const latest = useRef(0);

  const load = useCallback(async () => {
    if (!workspaceRoot) return;
    const id = ++latest.current;
    setLoading(true);
    setError(null);
    setConfirm(null);
    try {
      const next = await githubRecaps(workspaceRoot);
      if (id !== latest.current) return;
      setList(next);
    } catch (e) {
      if (id === latest.current) setError(errMessage(e));
    } finally {
      if (id === latest.current) setLoading(false);
    }
  }, [workspaceRoot]);

  useEffect(() => {
    setTarget(props.request);
    void load();
    return () => { latest.current++; };
  }, [load, props.request]);

  const wrongRepo = target?.repo && list && target.repo.toLowerCase() !== list.repo.toLowerCase();
  const recap = !list || wrongRepo ? null : target?.recap != null
    ? list.recaps.find(r => r.number === target.recap)
    : newestRecap(list.recaps) ?? list.recaps[0];
  const requested = new Set(list && recap ? fixesRequested(list.repo, recap.number) : []);
  const setRow = (n: number, state: RowState | null) => setRows(current => {
    const next = { ...current };
    if (state) next[n] = state; else delete next[n];
    return next;
  });

  async function merge(changes: RecapPr[]) {
    if (!workspaceRoot || !list) return;
    setConfirm(null);
    let submitted = 0;
    for (const pr of changes) {
      if (!pr.live?.mergeHead) continue;
      setRow(pr.number, { kind: "merging" });
      try {
        await githubRecapMerge(workspaceRoot, list.repo, pr.number, pr.live.mergeHead);
        setRow(pr.number, { kind: "requested", head: pr.live.mergeHead });
        submitted++;
      } catch (e) { setRow(pr.number, { kind: "error", text: errMessage(e) }); }
    }
    if (submitted > 0) void load();
  }

  async function requestFix(target: Recap, pr: RecapPr) {
    if (!workspaceRoot || !list) return;
    setRow(pr.number, { kind: "fixing" });
    try {
      await githubRecapRequestFix(workspaceRoot, list.repo, target.number, pr.number);
      rememberFixRequested(list.repo, target.number, pr.number);
      setRow(pr.number, null);
    } catch (e) { setRow(pr.number, { kind: "error", text: errMessage(e) }); }
  }

  function selectRecap(number: number) {
    if (list) setTarget({ repo: list.repo, recap: number });
    setConfirm(null);
  }

  const open = (url: string) => void openExternal(url).catch(e => notify(errMessage(e), { tone: "error" }));
  const passed = recap ? mergeablePrs(recap).filter(pr => !mergeRequested(pr, rows[pr.number])) : [];
  const busy = loading || Object.values(rows).some(row => row.kind === "merging" || row.kind === "fixing");

  return <>
    <div className="night-recap-tools">
      <span>Pull requests from klide-bot</span>
      <button type="button" className="night-shift-action" disabled={busy} onClick={() => void load()}>
        {loading ? "Checking…" : "Refresh"}
      </button>
    </div>
    {error ? <p className="scheduled-error" role="alert">{error}</p> : null}
    <div className="scheduled-body night-shift-body">
      {list?.recaps.length ? <nav className="scheduled-pane scheduled-list" aria-label="Recaps">
        <div className="scheduled-pane-heading"><h2>Recaps</h2><span>{list.recaps.length}</span></div>
        <select className="night-shift-picker" aria-label="Choose a recap" value={recap?.number ?? ""}
          onChange={event => selectRecap(Number(event.target.value))}>
          {!recap && <option value="" disabled>Choose a recap</option>}
          {list.recaps.map(r => <option key={r.number} value={r.number}>#{r.number} · {recapName(r)}</option>)}
        </select>
        <div className="scheduled-list-scroll klide-scroll-slim">
          {list.recaps.map(r => <button type="button" key={r.number} className="scheduled-list-row"
            aria-current={r.number === recap?.number ? "page" : undefined} onClick={() => selectRecap(r.number)}>
            <strong>{recapName(r)}</strong>
            <span className="scheduled-list-row-meta">
              <span>#{r.number} · {r.error ? <span data-failed>Unreadable</span> : `${r.prs.length} ${r.prs.length === 1 ? "PR" : "PRs"}`}</span>
              <time dateTime={new Date(r.createdAtMs).toISOString()} title={new Date(r.createdAtMs).toLocaleString()}>{relativeTime(r.createdAtMs)}</time>
            </span>
          </button>)}
        </div>
      </nav> : null}
      <main className="scheduled-pane scheduled-detail">
        {recap ? <>
          <div key={recap.number} className="scheduled-detail-scroll klide-scroll-slim">
            <div className="night-shift-heading">
              <h2>{recapName(recap)}</h2>
              <button type="button" className="night-shift-link" onClick={() => open(recap.url)} title="Open recap on GitHub">Recap #{recap.number} <OpenInEditorIcon size={14} /></button>
            </div>
            <div className="night-shift-meta">
              <span>{list?.repo}</span>
              {!recap.error && <span>{recap.prs.length} {recap.prs.length === 1 ? "pull request" : "pull requests"}</span>}
              <time dateTime={new Date(recap.createdAtMs).toISOString()}>{new Date(recap.createdAtMs).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time>
            </div>
            {recap.error ? <p className="scheduled-error" role="status">{recap.error}</p> : null}
            {list?.liveError ? <p className="night-shift-note" role="status">Showing the saved recap. GitHub’s live status is unavailable. {list.liveError}</p> : null}
            {!recap.error && !recap.prs.length && <p className="night-shift-note">This run opened no pull requests.</p>}
            {recap.prs.length > 0 && <div role="group" aria-label={recapSummaryText(recap)}>
              {groupChanges(recap).map(({ outcome, changes, Icon }) =>
                <section key={outcome} className="night-shift-group" data-outcome={outcome} aria-label={outcomeLabels[outcome]}>
                  <div className="night-shift-group-head">
                    <h3><Icon size={17} />{outcomeLabels[outcome]} <span>{changes.length}</span></h3>
                    {outcome === "pass" && passed.length > 1 && (confirm === "all" ?
                      <div className="night-shift-confirm" role="group" aria-label="Confirm merge all">
                        <span>Approve and squash-merge {passed.length} as you?</span>
                        <button type="button" className="night-shift-action" data-primary disabled={busy} onClick={() => void merge(passed)}>Merge {passed.length}</button>
                        <button type="button" className="night-shift-action" onClick={() => setConfirm(null)}>Cancel</button>
                      </div> :
                      <button type="button" className="night-shift-action" data-primary disabled={busy}
                        onClick={() => setConfirm("all")}>Merge all passed ({passed.length})</button>)}
                  </div>
                  <ol className="night-shift-prs">
                    {changes.map(pr => <PrRow key={pr.number} pr={pr} state={rows[pr.number]} fixRequested={requested.has(pr.number)} busy={busy}
                      confirming={confirm === pr.number} onConfirm={() => setConfirm(pr.number)}
                      onCancel={() => setConfirm(null)} onMerge={() => void merge([pr])}
                      onFix={() => void requestFix(recap, pr)} onOpen={() => open(pr.url)} />)}
                  </ol>
                </section>)}
            </div>}
          </div>
        </> : <div className="scheduled-empty">
          {loading ? <p>Reading recaps…</p> : error ? null
            : wrongRepo ? <p>Open {target?.repo} to see this recap. This project is {list?.repo}.</p>
            : target?.recap ? <p>Recap #{target.recap} isn’t in the recent recaps for {list?.repo}.</p>
            : <><ReviewIcon size={28} /><h2>No pull request recaps yet</h2>
              <p>When klide-bot opens a recap, you can review its changes here and ask for fixes.</p>
              <button type="button" className="night-shift-action" onClick={() => props.onScan()}>Set up a scan</button></>}
        </div>}
      </main>
    </div>
  </>;
}

function PrRow({ confirming, pr, state, fixRequested, busy, onConfirm, onCancel, onMerge, onFix, onOpen }: {
  confirming: boolean; pr: RecapPr; state: RowState | undefined; fixRequested: boolean; busy: boolean;
  onConfirm: () => void; onCancel: () => void; onMerge: () => void; onFix: () => void; onOpen: () => void;
}) {
  const outcome = prOutcome(pr);
  return <li className="night-shift-pr" data-confirming={confirming || undefined}>
    <div className="night-shift-pr-text">
      <button type="button" className="night-shift-pr-title" aria-description={prStatusText(pr)} onClick={onOpen} title="Open on GitHub">
        <strong>{pr.title || "Pull request"}</strong><span>#{pr.number} <OpenInEditorIcon size={12} /></span>
      </button>
      {outcome === "fail" && pr.fix && <p className="night-shift-pr-status">{pr.fix}</p>}
      {outcome === "no-verdict" && <p className="night-shift-pr-status">Comment <code>/review</code> on GitHub to try again.</p>}
      {state?.kind === "error" ? <p className="night-shift-pr-error" role="alert">{state.text}</p> : null}
    </div>
    <div className="night-shift-pr-actions">
      {confirming && pr.live?.mergeHead ? <>
        <span className="night-shift-confirm-text">Approve and squash-merge {pr.live.mergeHead.slice(0, 7)} as you?</span>
        <button type="button" className="night-shift-action" data-primary disabled={busy} onClick={onMerge}>Merge</button>
        <button type="button" className="night-shift-action" onClick={onCancel}>Cancel</button>
      </> : <>
        {mergeRequested(pr, state) ? <span className="night-shift-done">Merge requested</span> : pr.live?.mergeHead ? <button type="button" className="night-shift-action" disabled={busy} aria-description={`Review and merge #${pr.number}`} onClick={onConfirm}>
          {state?.kind === "merging" ? "Merging…" : "Merge"}</button> : null}
        {outcome === "fail" ? fixRequested
          ? <span className="night-shift-done">Fix requested</span>
          : <button type="button" className="night-shift-action" disabled={busy} aria-description={`Ask klide-bot to fix #${pr.number}`} onClick={onFix}>{state?.kind === "fixing" ? "Asking…" : "Ask for fix"}</button>
          : null}
      </>}
    </div>
  </li>;
}
