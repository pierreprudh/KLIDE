import { useEffect, useRef, useState } from "react";
import { mergeScheduleRows, scheduleReport, scheduleHistory, scheduleMachine, type ScheduledRun, type Schedule } from "../agent/schedules";
import { errMessage } from "../errors";
import { useScheduleRows } from "../hooks/useScheduleRows";
import { ArrowRightIcon, CheckIcon, ChevronIcon, ClockIcon, DiagramIcon, FocusLayoutIcon, NewTaskIcon, ReviewIcon, ShieldCheckIcon } from "../icons";
import { machineLabel } from "../ipc/machines";
import { isProjectScan, scanAreas, scanDraft, type ScanArea } from "../nightScans";
import { openSchedule } from "../scheduleNavigation";
import { formatDayStamp, formatSpan } from "../time";
import { renderMarkdown } from "./markdown";
import { scanRunnerLabel, ScanRunnerMark } from "./ScanRunner";
import { ScheduleEditor, type ScheduleDefaults } from "./Scheduled";

const icons = { architecture: DiagramIcon, security: ShieldCheckIcon, performance: ClockIcon, quality: ReviewIcon, ux: FocusLayoutIcon };
const states = { pending: "Scheduled", dispatching: "Starting", running: "Scanning", completed: "Completed", failed: "Failed", paused: "Paused", cancelled: "Cancelled" };

export function NightScans(props: ScheduleDefaults & { workspaceRoot: string; onDiscussReport: (report: string) => void }) {
  const { rows, setRows, applyAction, machines, unavailable, refresh, reads, error } = useScheduleRows();
  const scans = rows.filter(row => isProjectScan(row, props.workspaceRoot));
  const previous = scans.filter(row => row.runId && !row.activeRunId);
  const [id, select] = useState<string | null>(null);
  const [areas, setAreas] = useState<ScanArea[]>(["architecture"]);
  const [focus, setFocus] = useState("");
  const [editing, setEditing] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const current = scans.find(row => row.id === id);
  const owner = current && scheduleMachine(current);
  const project = props.workspaceRoot.split(/[\\/]/).filter(Boolean).pop();
  const host = (row: Schedule) => {
    const machine = scheduleMachine(row);
    return machine ? machineLabel(machines.find(m => m.id === machine) ?? { id: machine }) : "This Mac";
  };

  function saved(row: Schedule) {
    setRows(prev => mergeScheduleRows(prev, [row]));
    const machine = scheduleMachine(row);
    if (machine) void refresh(machine, true);
    select(row.id);
    setEditing(false);
    setFocus("");
    setAreas(["architecture"]);
  }

  return <>
    {error && <p className="scheduled-error" role="alert">{error}</p>}
    {unavailable.map(m => <div key={m.id} className="night-offline" role="status">
      <span>{machineLabel(m)} is offline. Its scans may be out of date.</span>
      <button className="night-shift-action" disabled={reads[m.id].checking} onClick={() => void refresh(m.id)}>Retry</button>
    </div>)}
    <div className="scheduled-body night-shift-body">
      {!!scans.length && <nav className="scheduled-pane scheduled-list" aria-label="Project scans">
        <div className="scan-picker">
          <select className="night-shift-picker" aria-label="Choose a scan" value={current?.id ?? ""} onChange={e => select(e.target.value || null)}>
            <option value="">New scan</option>
            {scans.map(row => <option key={row.id} value={row.id}>{row.name} · {states[row.status]}</option>)}
          </select>
          <ChevronIcon size={14} />
        </div>
        <div className="scheduled-pane-heading"><h2>Scans</h2><span>{scans.length}</span></div>
        <div className="scheduled-list-scroll klide-scroll-slim">
          <button type="button" className="scheduled-list-row scan-new" aria-current={!current ? "page" : undefined} onClick={() => select(null)}>
            <NewTaskIcon size={15} /> New scan
          </button>
          {scans.filter(row => !row.runId || row.activeRunId).map(scanRow)}
          {!!previous.length && <h3 className="scan-previous">Previous runs</h3>}
          {previous.map(scanRow)}
        </div>
      </nav>}
      <main className="scheduled-pane scheduled-detail">
        {current ? <ScanResult key={JSON.stringify([id, current.runId, current.activeRunId])} row={current} host={host(current)}
          offline={!!owner && !!reads[owner]?.error} onStart={() => applyAction(current, "run_now")} onOpenRun={props.onOpenRun} onDiscussReport={props.onDiscussReport} /> :
          <div className="scheduled-detail-scroll klide-scroll-slim">
            <form className="scan-setup" onSubmit={event => { event.preventDefault(); if (areas.length) setEditing(true); }}>
              <h2>Scan your codebase</h2>
              <p>Review <strong title={props.workspaceRoot}>{project}</strong> once or on a schedule. Get ranked findings, file references and before-and-after diagrams. You choose what to fix.</p>
              <fieldset>
                <legend>What should Klide check?</legend>
                <div className="scan-options">{scanAreas.map(({ id, label, detail }) => {
                  const Icon = icons[id];
                  return <label key={id} className="scan-option">
                    <Icon size={19} />
                    <span><strong>{label}</strong><small>{detail}</small></span>
                    <input type="checkbox" aria-label={label} checked={areas.includes(id)}
                      onChange={e => setAreas(e.target.checked ? [...areas, id] : areas.filter(a => a !== id))} />
                  </label>;
                })}</div>
              </fieldset>
              <label className="scan-focus">Focus <span>Optional</span>
                <input value={focus} onChange={event => setFocus(event.target.value)} placeholder="A folder, feature or problem to investigate" />
              </label>
              <p>{focus.trim() ? "Klide will start with the area you named." : "Leave blank to start with the most frequently changed code."}</p>
              <footer>
                <span>Read only · One report per run</span>
                <button ref={opener} className="night-shift-action" data-primary type="submit" disabled={!areas.length}>Choose schedule <ArrowRightIcon size={14} /></button>
              </footer>
            </form>
          </div>}
      </main>
    </div>
    {editing && <ScheduleEditor {...props} scan={scanDraft(areas, focus)} machines={machines} returnFocusTo={opener.current}
      onSaved={saved} onCancel={() => setEditing(false)} />}
  </>;

  function scanRow(row: Schedule) {
    return <button type="button" key={row.id} className="scheduled-list-row scan-row" aria-current={row.id === id ? "page" : undefined} onClick={() => select(row.id)}>
      <ScanRunnerMark provider={row.provider} />
      <strong>{row.name}</strong>
      <span className="scheduled-list-row-meta"><span data-failed={row.status === "failed" || undefined}>{states[row.status]}</span><span>{host(row)}</span></span>
    </button>;
  }
}

function ScanResult({ row, host, offline, onStart, onOpenRun, onDiscussReport }: {
  onDiscussReport: (report: string) => void;
  row: Schedule; host: string; offline: boolean; onStart: () => Promise<void>; onOpenRun: (id: string) => void;
}) {
  const [history, setHistory] = useState<ScheduledRun[]>([]);
  const [previousId, setPreviousId] = useState("");
  const [report, setReport] = useState<{ runId: string; text: string }>();
  const [error, setError] = useState<string>();
  const [retry, setRetry] = useState(0);
  const [starting, setStarting] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const machine = scheduleMachine(row);
  const { activeRunId, runId, id } = row;
  const immediate = activeRunId ?? runId;
  const selected = previousId || immediate;
  const answer = report?.runId === selected ? report?.text : undefined;
  const [historyError, setHistoryError] = useState<string>();
  useEffect(() => {
    if (!immediate || offline) return;
    let live = true;
    setHistoryError(undefined);
    void scheduleHistory(id, machine).then(runs => {
      if (live) setHistory(runs.filter(r => scheduleMachine(r) === machine && (r.runId === immediate || r.status === "completed")).reverse());
    }).catch(e => { if (live) setHistoryError(errMessage(e)); });
    return () => { live = false; };
  }, [id, machine, immediate, offline, retry]);

  // Read only the selected scan. A failed remote read never falls back to this Mac.
  useEffect(() => {
    if (!selected || selected === activeRunId || offline) return;
    let live = true;
    setError(undefined);
    void scheduleReport(id, selected, machine).then(text => {
      if (live) setReport({ runId: selected, text });
    }).catch(e => { if (live) setError(errMessage(e)); });
    return () => { live = false; };
  }, [machine, id, selected, activeRunId, offline, retry]);

  async function start() {
    setStarting(true);
    setActionError(undefined);
    try { await onStart(); }
    catch (e) { setActionError(errMessage(e)); setStarting(false); }
  }

  return <div className="scheduled-detail-scroll klide-scroll-slim">
    <div className="night-shift-heading">
      <h2>{row.name}</h2>
      <div className="night-shift-pr-actions">
        <button type="button" className="night-shift-action" onClick={() => openSchedule(id)}>Manage schedule</button>
        {!activeRunId && row.status === "pending" && <button type="button" className="night-shift-action" data-primary disabled={starting || offline} onClick={() => void start()}>
          {starting ? "Starting…" : "Run now"}
        </button>}
      </div>
    </div>
    <div className="night-shift-meta">
      <span>{states[row.status]}</span><span>{host}</span>
      <span className="scan-identity"><ScanRunnerMark provider={row.provider} />{scanRunnerLabel(row.provider, row.model)}</span>
      {row.status === "pending" && <time>Next run {formatDayStamp(row.dueAt)}</time>}
    </div>
    {actionError && <p role="alert" className="scheduled-error">{actionError}</p>}
    {row.error && <p className="scheduled-error" role="status">{row.error}</p>}
    {!immediate && row.status === "pending" && <p className="night-shift-note">Your report will appear here. You can close Klide while the scan runs.{!machine && " Keep this Mac awake and logged in."}</p>}
    {selected && <section className="scan-report">
      {immediate && history.some(run => run.runId !== immediate) && <RunHistory history={history} latest={immediate} selected={selected} running={!!activeRunId} offline={offline}
        onSelect={runId => { setPreviousId(runId === immediate ? "" : runId); setError(undefined); }} />}
      <div className="night-shift-heading">
        <h3>{selected === activeRunId ? "Scan in progress" : previousId ? "Previous report" : "Latest report"}
          {history.length === 1 && history[0].runId === immediate && <span className="scan-history-stamp">{formatDayStamp(history[0].startedAt)}{duration(history[0])}</span>}
        </h3>
        {machine ? answer && <button type="button" className="night-shift-action" data-primary onClick={() => onDiscussReport(answer)}>Discuss in new chat</button>
          : <button type="button" className="night-shift-action" data-primary onClick={() => onOpenRun(selected)}>{answer ? "Discuss findings" : "Open run"}</button>}
      </div>
      {(error || historyError) && <p className="scheduled-error" role="alert">{error || "Couldn’t load older reports. " + historyError} <button type="button" className="night-shift-action" disabled={offline} onClick={() => setRetry(n => n + 1)}>Retry</button></p>}
      {selected !== activeRunId && !offline && !error && <div className="scan-report-text">
        {answer === undefined ? "Reading report…" : answer ? renderMarkdown(answer, { visuals: true }) : "No final report was recorded."}
      </div>}
    </section>}
  </div>;
}

function duration(run: ScheduledRun) {
  return run.finishedAt == null ? "" : ` · ${formatSpan(run.finishedAt - run.startedAt)}`;
}

function RunHistory({ history, latest, selected, running, offline, onSelect }: {
  history: ScheduledRun[]; latest: string; selected: string; running: boolean; offline: boolean; onSelect: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const newest = history.find(run => run.runId === latest);
  const runs = [newest, ...history.filter(run => run.runId !== latest)];
  const chosen = runs.findIndex(run => run?.runId === selected);
  // Keep the selected report visible when collapsing a long history.
  const visible = expanded ? runs : chosen > 2 ? [newest, runs[1], runs[chosen]] : runs.slice(0, 3);
  return <section className="scan-history" aria-label="Run history">
    <div className="night-shift-heading">
      <h3>Run history</h3>
      {runs.length > 3 && <button className="scan-text-action" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "Show fewer" : `Show all ${runs.length}`}
      </button>}
    </div>
    <div className="scan-history-list klide-scroll-slim">
      {visible.map((run, index) => {
        const runId = run?.runId ?? latest;
        const active = selected === runId;
        const status = run ? states[run.status] : "Current scan";
        const latestStatus = running ? "In progress" : run?.status === "completed" ? "Latest run" : status;
        return <button type="button" key={runId} aria-pressed={active} disabled={offline}
          onClick={() => { if (!active) onSelect(runId); }}>
          <strong>{run ? formatDayStamp(run.startedAt) : "Latest run"}
            {active && <CheckIcon size={14} />}
          </strong>
          <span>{index === 0 ? latestStatus : status}{run && duration(run)}</span>
        </button>;
      })}
    </div>
  </section>;
}
