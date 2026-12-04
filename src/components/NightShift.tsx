// Mission Control › Night shift — what klide-bot did overnight. A Remote
// machine opens one pull request per finding as klide-bot, the review passes
// or fails each, and klide-bot opens one recap issue. This view lists those
// recaps (newest first) and, for the one selected, every PR with what GitHub
// says about it now: merge the passed ones (your approval, then a squash of the
// commit that passed), ask klide-bot to fix a failed one, or open it.
// Reads and writes go through src/ipc/git.ts → src-tauri/src/git/recaps.rs.

import { useCallback, useEffect, useRef, useState } from "react";
import { githubRecapMerge, githubRecapRequestFix, githubRecaps, type Recap, type RecapList, type RecapPr } from "../ipc/git";
import { fixesRequested, mergeablePrs, prOutcome, prStatusText, recapSummaryText, rememberFixRequested } from "../nightShift";
import { MissionViewTabs } from "./missionControl/MissionViewTabs";
import { KlideMark } from "./ai/icons";
import { openExternal } from "../externalLink";
import { errMessage } from "../errors";
import { relativeTime } from "../time";
import { notify } from "../toast";
import "./scheduled.css";
import "./nightShift.css";

type RowState =
  | { kind: "confirm" }
  | { kind: "merging" }
  | { kind: "merged"; text: string }
  | { kind: "fixing" }
  | { kind: "error"; text: string };

export type NightShiftProps = {
  workspaceRoot: string | null;
  onShowRuns: () => void;
  onShowScheduled: () => void;
  scheduledNote?: string;
  nightShiftNote?: string;
  /** A recap to select (a `klide://night-shift?recap=` link), once the list
   *  holds it; a new `selectionVersion` asks again. */
  initialRecap?: number | null;
  selectionVersion?: number;
};

export function NightShift(props: NightShiftProps) {
  const { workspaceRoot } = props;
  const [list, setList] = useState<RecapList | null>(null);
  const [loading, setLoading] = useState(!!workspaceRoot);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [rows, setRows] = useState<Record<number, RowState>>({});
  const [mergeAll, setMergeAll] = useState<"idle" | "confirm" | "running">("idle");
  const [fixVersion, setFixVersion] = useState(0);
  // The recap a link asked for, until a loaded list has had a chance to hold it.
  const wantedRef = useRef<number | null>(props.initialRecap ?? null);

  const load = useCallback(async () => {
    if (!workspaceRoot) return;
    setLoading(true); setError(null);
    try {
      const next = await githubRecaps(workspaceRoot);
      setList(next);
      const wanted = wantedRef.current;
      wantedRef.current = null;
      setSelected(current => wanted !== null && next.recaps.some(r => r.number === wanted) ? wanted
        : current !== null && next.recaps.some(r => r.number === current) ? current : next.recaps[0]?.number ?? null);
    } catch (e) { setError(errMessage(e)); }
    finally { setLoading(false); }
  }, [workspaceRoot]);

  useEffect(() => {
    setList(null); setRows({}); setSelected(null); setMergeAll("idle");
    void load();
  }, [load]);

  // A link while the view is open: select it now if the list holds it, else
  // reload (it may be a recap opened since).
  useEffect(() => {
    const wanted = props.initialRecap ?? null;
    if (wanted === null || props.selectionVersion === undefined) return;
    if (list?.recaps.some(r => r.number === wanted)) { setSelected(wanted); setMergeAll("idle"); return; }
    if (list) { wantedRef.current = wanted; void load(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.initialRecap, props.selectionVersion]);

  const recap = list?.recaps.find(r => r.number === selected) ?? null;
  // Read on each render (a few bytes); `fixVersion` re-renders after a request.
  void fixVersion;
  const requested = new Set(list && recap ? fixesRequested(list.repo, recap.number) : []);
  const setRow = (n: number, state: RowState | null) => setRows(current => {
    const next = { ...current };
    if (state) next[n] = state; else delete next[n];
    return next;
  });

  async function merge(pr: RecapPr): Promise<boolean> {
    if (!workspaceRoot) return false;
    setRow(pr.number, { kind: "merging" });
    try {
      const out = await githubRecapMerge(workspaceRoot, pr.number);
      setRow(pr.number, { kind: "merged", text: out.approved ? "Approved and merged" : "Merged" });
      return true;
    } catch (e) {
      setRow(pr.number, { kind: "error", text: errMessage(e) });
      return false;
    }
  }

  async function mergeAllPassed(target: Recap) {
    setMergeAll("running");
    const todo = mergeablePrs(target).filter(pr => rows[pr.number]?.kind !== "merged");
    let merged = 0;
    for (const pr of todo) if (await merge(pr)) merged++;
    setMergeAll("idle");
    notify(merged === todo.length ? `Merged ${merged} ${merged === 1 ? "pull request" : "pull requests"}` : `Merged ${merged} of ${todo.length} — see the rows for why`,
      { tone: merged === todo.length ? "success" : "warn" });
    void load();
  }

  async function requestFix(target: Recap, pr: RecapPr) {
    if (!workspaceRoot || !list) return;
    setRow(pr.number, { kind: "fixing" });
    try {
      await githubRecapRequestFix(workspaceRoot, target.number, pr.number);
      rememberFixRequested(list.repo, target.number, pr.number);
      setFixVersion(v => v + 1);
      setRow(pr.number, null);
    } catch (e) { setRow(pr.number, { kind: "error", text: errMessage(e) }); }
  }

  const open = (url: string) => void openExternal(url).catch(e => notify(errMessage(e), { tone: "error" }));
  const passed = recap ? mergeablePrs(recap).filter(pr => rows[pr.number]?.kind !== "merged") : [];
  const busy = mergeAll === "running";

  return <section className="scheduled-page shell-enter" aria-label="Night shift">
    <header className="scheduled-header">
      <h1 className="scheduled-mission-title">Mission Control</h1>
      <MissionViewTabs value="night-shift" scheduledNote={props.scheduledNote} nightShiftNote={props.nightShiftNote}
        onChange={view => { if (view === "runs") props.onShowRuns(); else if (view === "scheduled") props.onShowScheduled(); }} />
      <span style={{ flex: 1 }} />
      <button type="button" className="scheduled-new" disabled={loading || busy || !workspaceRoot} onClick={() => void load()}>
        {loading ? "Checking…" : "Refresh"}
      </button>
    </header>
    {error ? <p className="scheduled-error" role="alert">{error}</p> : null}
    <div className="scheduled-body night-shift-body">
      <nav className="scheduled-pane scheduled-list" aria-label="Recaps">
        <div className="scheduled-pane-heading"><h2>Recaps</h2>{list?.recaps.length ? <span>{list.recaps.length}</span> : null}</div>
        <div className="scheduled-list-scroll klide-scroll-slim">
          {!workspaceRoot ? <p className="scheduled-pane-empty">Open a project to see its night shifts.</p> : null}
          {loading && !list ? <p className="scheduled-pane-empty">Reading recaps…</p> : null}
          {list?.recaps.map(r => <button type="button" key={r.number} className="scheduled-list-row"
            aria-current={r.number === selected ? "page" : undefined}
            onClick={() => { setSelected(r.number); setMergeAll("idle"); }}>
            <span className="klide-bot-mark" aria-hidden="true"><KlideMark size={16} /></span>
            <span className="scheduled-list-row-top"><strong>{r.title || `Recap #${r.number}`}</strong>
              <time dateTime={new Date(r.createdAtMs).toISOString()} title={new Date(r.createdAtMs).toLocaleString()}>{relativeTime(r.createdAtMs)}</time></span>
            <span className="scheduled-list-row-meta" data-failed={r.error ? true : undefined}>{r.error ? "Unreadable recap" : recapSummaryText(r)}</span>
          </button>)}
        </div>
      </nav>
      <main className="scheduled-pane scheduled-detail">
        {recap ? <>
          <div className="scheduled-detail-heading">
            <h2>{recap.title || `Recap #${recap.number}`}</h2>
            <div className="scheduled-toolbar">
              {mergeAll === "confirm" ? <span className="night-shift-confirm" role="group" aria-label="Confirm merge all">
                <span>Approve and squash-merge {passed.length} as you?</span>
                <button type="button" className="night-shift-action" data-primary onClick={() => void mergeAllPassed(recap)}>Merge {passed.length}</button>
                <button type="button" className="night-shift-action" onClick={() => setMergeAll("idle")}>Cancel</button>
              </span> : passed.length > 0 ? <button type="button" className="night-shift-action" disabled={busy}
                onClick={() => setMergeAll("confirm")}>{busy ? "Merging…" : `Merge all passed (${passed.length})`}</button> : null}
              <button type="button" className="night-shift-action" onClick={() => open(recap.url)}>Recap on GitHub</button>
            </div>
          </div>
          <div className="scheduled-detail-scroll klide-scroll-slim">
            <div className="scheduled-timing">
              <span>{recap.error ? "Unreadable" : recapSummaryText(recap)}</span>
              <time dateTime={new Date(recap.createdAtMs).toISOString()} title={new Date(recap.createdAtMs).toLocaleString()}>{new Date(recap.createdAtMs).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}</time>
              {recap.job ? <span className="scheduled-cadence">{recap.job}</span> : null}
            </div>
            {recap.error ? <p className="scheduled-error" role="status">{recap.error}</p> : null}
            {list?.liveError ? <p className="night-shift-note" role="status">Couldn't read GitHub's live state, so rows show what the recap says: {list.liveError}</p> : null}
            <ol className="night-shift-prs">
              {recap.prs.map(pr => <PrRow key={pr.number} pr={pr} state={rows[pr.number]} fixRequested={requested.has(pr.number)} busy={busy}
                onConfirm={() => setRow(pr.number, { kind: "confirm" })}
                onCancel={() => setRow(pr.number, null)}
                onMerge={() => void merge(pr).then(ok => { if (ok) void load(); })}
                onFix={() => void requestFix(recap, pr)}
                onOpen={() => open(pr.url)} />)}
            </ol>
          </div>
        </> : <div className="scheduled-empty">
          {loading ? <p>Reading recaps…</p> : <p>No night shifts yet. When one finishes, klide-bot opens a recap issue on {list?.repo ?? "this repository"} and it shows up here.</p>}
        </div>}
      </main>
    </div>
  </section>;
}

function PrRow({ pr, state, fixRequested, busy, onConfirm, onCancel, onMerge, onFix, onOpen }: {
  pr: RecapPr; state: RowState | undefined; fixRequested: boolean; busy: boolean;
  onConfirm: () => void; onCancel: () => void; onMerge: () => void; onFix: () => void; onOpen: () => void;
}) {
  const outcome = state?.kind === "merged" ? "merged" : prOutcome(pr);
  const status = state?.kind === "merged" ? state.text : prStatusText(pr);
  return <li className="night-shift-pr">
    <div className="night-shift-pr-text">
      <div className="night-shift-pr-title"><strong>{pr.title || `Pull request #${pr.number}`}</strong><span>#{pr.number}</span></div>
      <p className="night-shift-pr-status" data-outcome={outcome} data-failed={outcome === "fail" || undefined}>{status}</p>
      {state?.kind === "error" ? <p className="night-shift-pr-error" role="alert">{state.text}</p> : null}
    </div>
    <div className="night-shift-pr-actions">
      {state?.kind === "confirm" ? <>
        <span className="night-shift-confirm-text">Approve and squash-merge as you?</span>
        <button type="button" className="night-shift-action" data-primary onClick={onMerge}>Merge</button>
        <button type="button" className="night-shift-action" onClick={onCancel}>Cancel</button>
      </> : <>
        {outcome === "pass" ? <button type="button" className="night-shift-action" disabled={busy || state?.kind === "merging"} onClick={onConfirm}>
          {state?.kind === "merging" ? "Merging…" : "Merge"}</button> : null}
        {outcome === "fail" ? fixRequested
          ? <span className="night-shift-done">Fix requested</span>
          : <button type="button" className="night-shift-action" disabled={busy || state?.kind === "fixing"} onClick={onFix}>{state?.kind === "fixing" ? "Asking…" : "Fix"}</button>
          : null}
        <button type="button" className="night-shift-action" onClick={onOpen}>Open on GitHub</button>
      </>}
    </div>
  </li>;
}
