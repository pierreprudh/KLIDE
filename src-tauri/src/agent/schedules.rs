//! Durable clock triggers. Execution still enters the ordinary Run host.
//! A claim is synced before admission: ambiguous crash windows fail visibly,
//! never replay automatically. Repeats coalesce missed ticks and never overlap.

use super::{
    transcripts,
    types::{AgentEvent, StartRunRequest},
};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{Emitter, Manager};

// Cancellation and dispatch share this gate, so a successful Cancel cannot
// be followed by a launch that was still being prepared.
static DISPATCH_GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const MIN_INTERVAL: i64 = 60_000;
const MAX_SCHEDULES: usize = 100;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ExecutionTarget {
    #[default]
    Local,
    Remote {
        machine_id: String,
    },
}

impl ExecutionTarget {
    fn available(&self) -> Result<(), String> {
        match self {
            Self::Local => Ok(()),
            Self::Remote { .. } => {
                Err("This schedule belongs to a machine, not available to this Mac's clock".into())
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Pending,
    Dispatching,
    Running,
    Completed,
    Failed,
    Paused,
    Cancelled,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Schedule {
    id: String,
    #[serde(default)]
    revision: u64,
    #[serde(default)]
    name: String,
    request: StartRunRequest,
    due_at: i64,
    interval_ms: Option<i64>,
    status: Status,
    from_seq: usize,
    error: Option<String>,
    #[serde(default)]
    history: Vec<ScheduledRun>,
    #[serde(default)]
    run_now: bool,
    #[serde(default)]
    target: ExecutionTarget,
    /// On a machine: the Mac workspace it was made from. An edit rebuilds the
    /// Run's project context there, then maps it to this machine's checkout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_root: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledRun {
    run_id: String,
    scheduled_at: i64,
    started_at: i64,
    finished_at: Option<i64>,
    status: Status,
    error: Option<String>,
    #[serde(default)]
    target: ExecutionTarget,
    #[serde(default)]
    runs_dir: Option<PathBuf>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleInfo {
    id: String,
    revision: u64,
    name: String,
    run_id: Option<String>,
    active_run_id: Option<String>,
    text: String,
    provider: String,
    model: String,
    mode: super::types::AgentMode,
    workspace_root: Option<String>,
    due_at: i64,
    interval_ms: Option<i64>,
    status: Status,
    error: Option<String>,
    target: ExecutionTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_root: Option<String>,
    /// The spend ceiling each occurrence carries, if the schedule set one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    run_cost_cap_usd: Option<f64>,
}

impl Schedule {
    fn active(&self) -> Option<&ScheduledRun> {
        self.history
            .last()
            .filter(|r| matches!(r.status, Status::Running | Status::Dispatching))
    }

    fn info(&self) -> ScheduleInfo {
        ScheduleInfo {
            id: self.id.clone(),
            revision: self.revision,
            name: if self.name.is_empty() {
                self.request.initial_text.chars().take(80).collect()
            } else {
                self.name.clone()
            },
            run_id: self.history.last().map(|r| r.run_id.clone()),
            active_run_id: self.active().map(|r| r.run_id.clone()),
            text: self.request.initial_text.clone(),
            due_at: if self.run_now {
                self.due_at.min(transcripts::now_ms())
            } else {
                self.due_at
            },
            provider: self.request.provider.clone(),
            model: self.request.model.clone(),
            mode: self.request.mode.clone(),
            workspace_root: self.request.workspace_root.clone(),
            interval_ms: self.interval_ms,
            status: self.status.clone(),
            error: self.error.clone(),
            target: self.target.clone(),
            source_root: self.source_root.clone(),
            run_cost_cap_usd: self.request.run_cost_cap_usd,
        }
    }
}

// Preserve an occurrence launched by the original conversation-bound version.
// Future occurrences always get fresh ids, independent of that conversation.
fn decode(body: &str) -> Result<Schedule, String> {
    let mut s: Schedule = serde_json::from_str(body).map_err(|e| e.to_string())?;
    if s.history.is_empty() && matches!(s.status, Status::Running | Status::Dispatching) {
        if let Some(id) = s.request.run_id.clone() {
            s.history.push(ScheduledRun {
                run_id: id,
                scheduled_at: s.due_at,
                started_at: s.due_at,
                finished_at: None,
                status: s.status.clone(),
                error: None,
                target: s.target.clone(),
                runs_dir: None,
            });
        }
    }
    Ok(s)
}

fn db_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.join("schedules.sqlite3"))
        .map_err(|e| e.to_string())
}

fn open(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    crate::durable::set_private(path);
    conn.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(|e| e.to_string())?;
    conn.execute_batch(
        "PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, body TEXT NOT NULL);",
    )
    .map_err(|e| e.to_string())?;
    Ok(conn)
}

fn list(path: &Path) -> Result<Vec<Schedule>, String> {
    let conn = open(path)?;
    let mut stmt = conn
        .prepare("SELECT body FROM schedules ORDER BY id")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    rows.map(|r| decode(&r.map_err(|e| e.to_string())?))
        .collect()
}

fn update(
    path: &Path,
    id: &str,
    change: impl FnOnce(&mut Schedule) -> Result<(), String>,
) -> Result<Schedule, String> {
    let mut conn = open(path)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let body: String = tx
        .query_row("SELECT body FROM schedules WHERE id=?1", [id], |r| r.get(0))
        .map_err(|_| "Schedule not found".to_string())?;
    let mut schedule = decode(&body)?;
    change(&mut schedule)?;
    schedule.revision = schedule.revision.saturating_add(1);
    tx.execute(
        "UPDATE schedules SET body=?2 WHERE id=?1",
        params![
            id,
            serde_json::to_string(&schedule).map_err(|e| e.to_string())?
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(schedule)
}

fn prepare_request(
    mut request: StartRunRequest,
    due_at: i64,
    interval_ms: Option<i64>,
    now: i64,
) -> Result<StartRunRequest, String> {
    if request.initial_text.trim().is_empty() {
        return Err("Write a message to schedule".into());
    }
    if due_at <= now {
        return Err("Choose a future time".into());
    }
    if interval_ms.is_some_and(|ms| ms < MIN_INTERVAL) {
        return Err("Repeats must be at least one minute apart".into());
    }
    if request.parent_id.is_some()
        || request.mission_id.is_some()
        || request.mission_task_id.is_some()
        || request.side_question_of.is_some()
    {
        return Err("Schedule a standalone conversation".into());
    }
    let root = request
        .workspace_root
        .as_deref()
        .ok_or("Choose a workspace before scheduling")?;
    crate::workspace::Workspace::new(root)?;
    // A saved trigger cannot preserve temporary command authority or a CLI's
    // stale resume pointer. The Run reads its own latest transcript/session.
    super::admission::scrub(super::admission::RunKind::Schedule, &mut request);
    request.run_id = None;
    Ok(request)
}

#[cfg(test)]
fn create(
    path: &Path,
    request: StartRunRequest,
    name: String,
    due_at: i64,
    interval_ms: Option<i64>,
    now: i64,
) -> Result<Schedule, String> {
    create_at_target(
        path,
        request,
        name,
        due_at,
        interval_ms,
        now,
        ExecutionTarget::Local,
    )
}

fn create_at_target(
    path: &Path,
    request: StartRunRequest,
    name: String,
    due_at: i64,
    interval_ms: Option<i64>,
    now: i64,
    target: ExecutionTarget,
) -> Result<Schedule, String> {
    target.available()?;
    let request = prepare_request(request, due_at, interval_ms, now)?;
    let schedule = Schedule {
        id: transcripts::run_id(),
        revision: 0,
        name,
        request,
        due_at,
        interval_ms,
        status: Status::Pending,
        from_seq: 0,
        error: None,
        history: Vec::new(),
        run_now: false,
        target,
        source_root: None,
    };
    let mut conn = open(path)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let count: i64 = tx
        .query_row("SELECT count(*) FROM schedules", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if count >= MAX_SCHEDULES as i64 {
        return Err("Remove an old schedule before adding another (limit 100)".into());
    }
    tx.execute(
        "INSERT INTO schedules (id, body) VALUES (?1, ?2)",
        params![
            schedule.id,
            serde_json::to_string(&schedule).map_err(|e| e.to_string())?
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(schedule)
}

fn next_due(due: i64, interval: i64, now: i64) -> Option<i64> {
    if due > now {
        return Some(due);
    }
    let missed = now.saturating_sub(due).max(0) / interval;
    due.checked_add(missed.checked_add(1)?.checked_mul(interval)?)
}

fn claim(path: &Path, id: &str, from_seq: usize, now: i64) -> Result<Schedule, String> {
    update(path, id, |s| {
        if s.status != Status::Pending || s.due_at > now && !s.run_now || s.active().is_some() {
            return Err("Schedule changed before dispatch".into());
        }
        s.status = Status::Dispatching;
        s.from_seq = from_seq;
        s.history.push(ScheduledRun {
            run_id: format!("{}-occurrence-{}", s.id, s.history.len() + 1),
            scheduled_at: if s.run_now { now } else { s.due_at },
            started_at: now,
            finished_at: None,
            status: Status::Dispatching,
            error: None,
            target: s.target.clone(),
            runs_dir: None,
        });
        s.run_now = false;
        Ok(())
    })
}

fn recovered_outcome(events: &[AgentEvent], from: usize, ambiguous: bool) -> Result<(), String> {
    if ambiguous {
        return Err("Dispatch confirmation was interrupted. Review the conversation before retrying; work may have started.".into());
    }
    completed_turn(&events[from.min(events.len())..]).map(|_| ())
}

fn completed_turn(events: &[AgentEvent]) -> Result<&[AgentEvent], String> {
    // Take the first terminal event of the admitted turn, not the latest
    // reply: a user may already have continued this conversation.
    let mut started = false;
    for (index, event) in events.iter().enumerate() {
        match event {
            AgentEvent::RunStarted { .. } => {
                if started {
                    return Err("Scheduled turn was interrupted before a later turn began. Review the conversation before retrying.".into());
                }
                started = true;
            }
            AgentEvent::RunResult { result, .. } => {
                let status = result
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown");
                return if status == "done" {
                    Ok(&events[..index])
                } else {
                    Err(format!("Run ended: {status}"))
                };
            }
            AgentEvent::RunError { error, .. } => return Err(error.message.clone()),
            _ => {}
        }
    }
    Err(
        "Dispatch interrupted. Review the conversation before retrying; work may have started."
            .into(),
    )
}

fn settle(schedule: &mut Schedule, result: Result<(), String>, now: i64) {
    match result {
        Err(error) => {
            schedule.status = Status::Failed;
            schedule.error = Some(error);
        }
        Ok(()) => {
            schedule.error = None;
            if let Some(interval) = schedule.interval_ms {
                if let Some(due) = next_due(schedule.due_at, interval, now) {
                    schedule.due_at = due;
                    schedule.status = Status::Pending;
                } else {
                    schedule.status = Status::Failed;
                    schedule.error = Some("Repeat time is out of range".into());
                }
            } else {
                schedule.status = Status::Completed;
            }
        }
    }
}

fn finish_occurrence(schedule: &mut Schedule, result: Result<(), String>, now: i64) {
    if let Some(run) = schedule.history.last_mut() {
        run.finished_at = Some(now);
        run.status = if result.is_ok() {
            Status::Completed
        } else {
            Status::Failed
        };
        run.error = result.as_ref().err().cloned();
    }
    if matches!(schedule.status, Status::Running | Status::Dispatching) {
        settle(schedule, result, now);
    }
}

/// Replace a schedule's settings (Edit schedule), here or on a machine.
fn edit(
    path: &Path,
    id: &str,
    name: String,
    request: StartRunRequest,
    due_at: i64,
    interval_ms: Option<i64>,
    target: ExecutionTarget,
) -> Result<Schedule, String> {
    let request = prepare_request(request, due_at, interval_ms, transcripts::now_ms())?;
    update(path, id, |s| {
        if s.active().is_some() {
            return Err("Wait for or stop the active Run before editing".into());
        }
        s.name = name;
        s.target = target;
        s.request = request;
        s.due_at = due_at;
        s.interval_ms = interval_ms;
        s.status = Status::Pending;
        s.error = None;
        s.run_now = false;
        Ok(())
    })
}

/// Pause, resume, run now, cancel or remove. `None` once removed. The caller
/// holds the dispatch lease.
fn apply_action(path: &Path, id: &str, action: &str) -> Result<Option<Schedule>, String> {
    if action == "remove" {
        // Active occurrences must be stopped through the normal Run door.
        update(path, id, |s| {
            if s.active().is_some() {
                Err("Stop the active Run before removing its schedule".into())
            } else {
                Ok(())
            }
        })?;
        open(path)?
            .execute("DELETE FROM schedules WHERE id=?1", [id])
            .map_err(|e| e.to_string())?;
        return Ok(None);
    }
    update(path, id, |s| {
        match action {
            "cancel" => {
                s.status = Status::Cancelled;
                s.error = None;
            }
            "pause"
                if matches!(
                    s.status,
                    Status::Pending | Status::Running | Status::Dispatching
                ) =>
            {
                s.status = Status::Paused
            }
            "resume" | "run_now" if s.active().is_none() => {
                s.status = Status::Pending;
                s.error = None;
                // Resume is explicit retry authority; do not backfill missed runs.
                s.run_now = true;
            }
            _ => return Err("This schedule cannot perform that action".into()),
        }
        Ok(())
    })
    .map(Some)
}

/// What a Mac asks a machine about the schedules it owns
/// (`klide ptyd schedules`, one SSH round trip; docs/SCHEDULED_RUNS.md ›
/// Remote machine target). The machine stores them as its own (`Local`): its
/// clock runs them; the Mac only edits and reads.
#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub(crate) enum MachineOp {
    List,
    History { id: String },
    Report { id: String, run_id: String },
    Create { request: StartRunRequest, name: String, due_at: i64, interval_ms: Option<i64>, #[serde(default)] source_root: Option<String> },
    Update { id: String, name: String, request: StartRunRequest, due_at: i64, interval_ms: Option<i64>, #[serde(default)] source_root: Option<String> },
    Action { id: String, action: String },
}

#[derive(Serialize, Deserialize)]
enum MachineReply {
    Ok(serde_json::Value),
    Err(String),
}

/// A schedule a machine's clock can't keep would wait forever: refuse it.
/// Only Linux machines keep one (`machine_clock.rs`).
fn machine_clock_ready() -> Result<(), String> {
    if !cfg!(target_os = "linux") {
        return Err("Scheduled runs on a machine need Linux for now".into());
    }
    if crate::machine_clock::status() != crate::machine_clock::RUNNING {
        return Err("Scheduled runs aren't running on this machine yet. Check it in Settings › Machines".into());
    }
    Ok(())
}

/// `~/code/x` (a mapped checkout) is a path on this machine.
fn machine_root(mut request: StartRunRequest) -> StartRunRequest {
    if let (Some(root), Some(home)) = (request.workspace_root.as_deref(), crate::cli::home_dir_path()) {
        if let Some(rest) = root.strip_prefix("~/") {
            request.workspace_root = Some(home.join(rest).to_string_lossy().into_owned());
        }
    }
    request
}

fn remember_source(path: &Path, schedule: Schedule, source_root: Option<String>) -> Result<Schedule, String> {
    match source_root {
        Some(root) if schedule.source_root.as_deref() != Some(root.as_str()) => update(path, &schedule.id, |s| { s.source_root = Some(root); Ok(()) }),
        _ => Ok(schedule),
    }
}

// Read only the original scheduled answer on the owning machine. Follow-up
// conversations, private reasoning and raw tool output stay in the transcript.
fn schedule_report(path: &Path, id: &str, run_id: &str) -> Result<String, String> {
    transcripts::validate_run_id(run_id)?;
    let run = list(path)?
        .into_iter()
        .find(|schedule| schedule.id == id)
        .and_then(|s| s.history.into_iter().find(|run| run.run_id == run_id))
        .ok_or("Run does not belong to this schedule")?;
    if run.status != Status::Completed {
        return Err(run.error.unwrap_or_else(|| "No completed report for this run".into()));
    }
    let dir = run.runs_dir.ok_or("This run has no recorded transcript location")?;
    let events = transcripts::read_events(&dir, run_id)?;
    super::assistant_text_in(completed_turn(&events)?).ok_or("This run returned no report".into())
}

fn machine_op(data: &Path, op: MachineOp, clock_ready: fn() -> Result<(), String>) -> Result<serde_json::Value, String> {
    let path = data.join("schedules.sqlite3");
    let lease = || crate::process_lock::exclusive(&data.join("schedule-dispatch.lock"));
    let value = match op {
        MachineOp::Report { id, run_id } => serde_json::to_value(schedule_report(&path, &id, &run_id)?),
        MachineOp::List => serde_json::to_value(list(&path)?.iter().map(Schedule::info).collect::<Vec<_>>()),
        MachineOp::History { id } => serde_json::to_value(
            list(&path)?.into_iter().find(|s| s.id == id).map(|s| s.history).ok_or("Schedule not found")?,
        ),
        MachineOp::Create { request, name, due_at, interval_ms, source_root } => {
            clock_ready()?;
            let _lease = lease()?;
            let schedule = create_at_target(&path, machine_root(request), name, due_at, interval_ms, transcripts::now_ms(), ExecutionTarget::Local)?;
            serde_json::to_value(remember_source(&path, schedule, source_root)?.info())
        }
        MachineOp::Update { id, name, request, due_at, interval_ms, source_root } => {
            clock_ready()?;
            let _lease = lease()?;
            let schedule = edit(&path, &id, name, machine_root(request), due_at, interval_ms, ExecutionTarget::Local)?;
            serde_json::to_value(remember_source(&path, schedule, source_root)?.info())
        }
        MachineOp::Action { id, action } => {
            if matches!(action.as_str(), "resume" | "run_now") {
                clock_ready()?;
            }
            let _lease = lease()?;
            serde_json::to_value(apply_action(&path, &id, &action)?.map(|s| s.info()))
        }
    };
    value.map_err(|e| e.to_string())
}

/// `klide ptyd schedules --data-dir <dir>`: one [`MachineOp`] on stdin, one
/// [`MachineReply`] line on stdout. Always exits 0 once it has read the op,
/// so an SSH failure and a refused op stay apart.
pub(crate) fn machine_main(data: &Path) -> i32 {
    use std::io::Read;
    let mut input = Vec::new();
    const CAP: u64 = 4 << 20;
    if std::io::stdin().take(CAP + 1).read_to_end(&mut input).is_err() {
        return 1;
    }
    let reply = if input.len() as u64 > CAP {
        MachineReply::Err("This schedule is too large to send (over 4 MB); shorten its instructions".into())
    } else { match serde_json::from_slice::<MachineOp>(&input) {
        Ok(op) => match machine_op(data, op, machine_clock_ready) {
            Ok(value) => MachineReply::Ok(value),
            Err(error) => MachineReply::Err(error),
        },
        Err(error) => MachineReply::Err(format!("This machine's helper can't read the request ({error}); update it in Settings › Machines")),
    } };
    let line = serde_json::to_string(&reply)
        .unwrap_or_else(|error| serde_json::to_string(&MachineReply::Err(format!("This machine couldn't write its answer: {error}"))).unwrap_or_default());
    println!("{line}");
    0
}

/// Send `op` to the machine that owns the schedule. Workspace roots of this
/// Mac become that machine's checkout (`Machine::remote_checkout`).
fn on_machine(machine_id: &str, mut op: MachineOp) -> Result<serde_json::Value, String> {
    let machine = crate::machines::get(machine_id).ok_or("This machine was removed")?;
    if let MachineOp::Create { request, source_root, .. } | MachineOp::Update { request, source_root, .. } = &mut op {
        if let Some(root) = request.workspace_root.clone() {
            if machine.checkouts.contains_key(root.trim_end_matches('/')) || Path::new(&root).is_dir() {
                request.workspace_root = Some(machine.remote_checkout(&root));
                *source_root = Some(root);
            }
        }
    }
    let command = schedules_command();
    let input = serde_json::to_vec(&op).map_err(|e| e.to_string())?;
    let out = crate::machine_connection::run_input(&machine.ssh_host, &command, input).map_err(|error| {
        if error.contains(OLD_HELPER) {
            format!("Update the helper on {} to schedule runs there (Settings › Machines)", machine.label())
        } else {
            format!("Couldn't reach {}: {error}", machine.label())
        }
    })?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let last = stdout.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("");
    match serde_json::from_str::<MachineReply>(last.trim()) {
        Ok(MachineReply::Ok(value)) => Ok(value),
        Ok(MachineReply::Err(error)) => Err(error),
        Err(_) => Err(format!("{} did not answer about its schedules", machine.label())),
    }
}

const OLD_HELPER: &str = "klide-helper-without-schedules";

/// Ask the helper first: an older one would take `ptyd schedules --data-dir`
/// for `ptyd --data-dir` and start a Run host instead of answering.
fn schedules_command() -> String {
    format!(
        r#"h={helper}; "$h" ptyd capabilities 2>/dev/null | grep -qw {cap} || {{ echo {OLD_HELPER} >&2; exit 98; }}; exec "$h" ptyd schedules --data-dir "$HOME/.klide""#,
        helper = crate::remote_platform::UNIX_HELPER,
        cap = crate::machine_clock::CAPABILITY,
    )
}

/// A machine's rows as this Mac shows them: owned by that machine.
fn owned_by(machine_id: &str, value: serde_json::Value) -> Result<Vec<ScheduleInfo>, String> {
    let mut rows: Vec<ScheduleInfo> = serde_json::from_value(value).map_err(|e| e.to_string())?;
    for row in &mut rows {
        row.target = ExecutionTarget::Remote { machine_id: machine_id.to_string() };
    }
    Ok(rows)
}

fn one_owned_by(machine_id: &str, value: serde_json::Value) -> Result<ScheduleInfo, String> {
    owned_by(machine_id, serde_json::Value::Array(vec![value]))?.pop().ok_or("No schedule".into())
}

#[tauri::command]
pub async fn agent_schedule_list_machine(machine_id: String) -> Result<Vec<ScheduleInfo>, String> {
    crate::blocking::run(move || owned_by(&machine_id, on_machine(&machine_id, MachineOp::List)?)).await
}

#[tauri::command]
pub async fn agent_schedule_report(
    app: tauri::AppHandle,
    id: String,
    run_id: String,
    machine_id: Option<String>,
) -> Result<String, String> {
    crate::blocking::run(move || match machine_id {
        Some(machine) => {
            let reply = on_machine(&machine, MachineOp::Report { id, run_id })?;
            serde_json::from_value(reply).map_err(|e| e.to_string())
        }
        None => schedule_report(&db_path(&app)?, &id, &run_id),
    }).await
}

#[tauri::command]
pub async fn agent_schedule_history(
    app: tauri::AppHandle,
    id: String,
    machine_id: Option<String>,
) -> Result<Vec<ScheduledRun>, String> {
    if let Some(machine_id) = machine_id {
        return crate::blocking::run(move || {
            let value = on_machine(&machine_id, MachineOp::History { id })?;
            let mut runs: Vec<ScheduledRun> = serde_json::from_value(value).map_err(|e| e.to_string())?;
            for run in &mut runs {
                run.target = ExecutionTarget::Remote { machine_id: machine_id.clone() };
                run.runs_dir = None;
            }
            Ok(runs)
        })
        .await;
    }
    let path = db_path(&app)?;
    crate::blocking::run(move || {
        list(&path)?
            .into_iter()
            .find(|s| s.id == id)
            .map(|s| s.history)
            .ok_or("Schedule not found".into())
    })
    .await
}

fn changed(app: &tauri::AppHandle, schedule: &Schedule) {
    let _ = app.emit("schedule:changed", schedule.info());
}

#[tauri::command]
pub async fn agent_schedule_create(
    app: tauri::AppHandle,
    request: StartRunRequest,
    name: Option<String>,
    due_at: i64,
    interval_ms: Option<i64>,
    target: Option<ExecutionTarget>,
) -> Result<ScheduleInfo, String> {
    let target = target.unwrap_or_default();
    if let ExecutionTarget::Remote { machine_id } = target {
        let op = MachineOp::Create { request, name: name.unwrap_or_default(), due_at, interval_ms, source_root: None };
        let row = crate::blocking::run(move || one_owned_by(&machine_id, on_machine(&machine_id, op)?)).await?;
        let _ = app.emit("schedule:changed", &row);
        return Ok(row);
    }
    target.available()?;
    let checked = request.clone();
    crate::blocking::run(move || {
        prepare_request(checked, due_at, interval_ms, transcripts::now_ms())
    })
    .await?;
    crate::scheduled_service::ensure_for_app(&app).await?;
    let path = db_path(&app)?;
    let schedule = crate::blocking::run(move || {
        create_at_target(
            &path,
            request,
            name.unwrap_or_default(),
            due_at,
            interval_ms,
            transcripts::now_ms(),
            target,
        )
    })
    .await?;
    changed(&app, &schedule);
    Ok(schedule.info())
}

#[tauri::command]
pub async fn agent_schedule_update(
    app: tauri::AppHandle,
    id: String,
    name: String,
    request: StartRunRequest,
    due_at: i64,
    interval_ms: Option<i64>,
    target: Option<ExecutionTarget>,
) -> Result<ScheduleInfo, String> {
    let target = target.unwrap_or_default();
    if let ExecutionTarget::Remote { machine_id } = target {
        let op = MachineOp::Update { id, name, request, due_at, interval_ms, source_root: None };
        let row = crate::blocking::run(move || one_owned_by(&machine_id, on_machine(&machine_id, op)?)).await?;
        let _ = app.emit("schedule:changed", &row);
        return Ok(row);
    }
    target.available()?;
    crate::scheduled_service::ensure_for_app(&app).await?;
    let _gate = DISPATCH_GATE.lock().await;
    let path = db_path(&app)?;
    let _lease = dispatch_lease(path.parent().unwrap().to_path_buf()).await?;
    let schedule = crate::blocking::run(move || {
        edit(&path, &id, name, request, due_at, interval_ms, target)
    })
    .await?;
    changed(&app, &schedule);
    Ok(schedule.info())
}

#[tauri::command]
pub async fn agent_schedule_list(
    app: tauri::AppHandle,
    run_id: Option<String>,
) -> Result<Vec<ScheduleInfo>, String> {
    let path = db_path(&app)?;
    crate::blocking::run(move || {
        Ok(list(&path)?
            .iter()
            .filter(|s| {
                run_id
                    .as_ref()
                    .is_none_or(|id| s.history.iter().any(|run| &run.run_id == id))
            })
            .map(Schedule::info)
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn agent_schedule_action(
    app: tauri::AppHandle,
    id: String,
    action: String,
    machine_id: Option<String>,
) -> Result<(), String> {
    if let Some(machine_id) = machine_id {
        let removed = action == "remove";
        let gone = serde_json::json!({ "id": id, "target": ExecutionTarget::Remote { machine_id: machine_id.clone() } });
        let op = MachineOp::Action { id, action };
        let row = crate::blocking::run(move || {
            let value = on_machine(&machine_id, op)?;
            if value.is_null() {
                return Ok(None);
            }
            one_owned_by(&machine_id, value).map(Some)
        })
        .await?;
        match row {
            Some(row) if removed => { let _ = app.emit("schedule:removed", &row); }
            Some(row) => { let _ = app.emit("schedule:changed", &row); }
            None if removed => { let _ = app.emit("schedule:removed", gone); }
            None => {}
        }
        return Ok(());
    }
    if matches!(action.as_str(), "resume" | "run_now") {
        crate::scheduled_service::ensure_for_app(&app).await?;
    }
    let _gate = DISPATCH_GATE.lock().await;
    let path = db_path(&app)?;
    let _lease = dispatch_lease(path.parent().unwrap().to_path_buf()).await?;
    let removing = action == "remove";
    let before = if removing {
        let (path, id) = (path.clone(), id.clone());
        crate::blocking::run(move || Ok(list(&path)?.into_iter().find(|s| s.id == id))).await?
    } else {
        None
    };
    let schedule = crate::blocking::run(move || apply_action(&path, &id, &action)).await?;
    match (schedule, before) {
        (Some(schedule), _) => changed(&app, &schedule),
        (None, Some(removed)) => { let _ = app.emit("schedule:removed", removed.info()); }
        (None, None) => {}
    }
    Ok(())
}

async fn dispatch_lease(data: PathBuf) -> Result<crate::process_lock::Lease, String> {
    crate::blocking::run(move || {
        crate::process_lock::exclusive(&data.join("schedule-dispatch.lock"))
    })
    .await
}

pub(crate) fn has_active(data: &Path) -> Result<bool, String> {
    let path = data.join("schedules.sqlite3");
    if !path.exists() {
        return Ok(false);
    }
    Ok(list(&path)?.iter().any(|s| s.active().is_some()))
}

#[cfg(unix)]
async fn owner_status(
    data: PathBuf,
    host: std::sync::Arc<super::daemon::RunHost>,
    target: ExecutionTarget,
    id: String,
) -> Result<Option<String>, String> {
    target.available()?;
    if let Some(status) = host.status(&id).0 {
        return Ok(Some(status));
    }
    // A legacy occurrence may still belong to the original background host.
    crate::blocking::run(move || {
        for dir in crate::pty_client::chat_host_dirs(&data).into_iter().take(2) {
            match crate::pty_client::request(
                &dir,
                &crate::pty_wire::Request::ChatStatus { run_id: id.clone() },
            ) {
                Ok(crate::pty_wire::Response::ChatStatus {
                    status: Some(status),
                    ..
                }) => return Ok(Some(status)),
                Ok(crate::pty_wire::Response::ChatStatus { status: None, .. }) => {}
                Err(error) if error.starts_with("connect:") => {}
                Err(error) => return Err(error),
                _ => return Err("Cannot determine the owner of this scheduled Run".into()),
            }
        }
        Ok(None)
    })
    .await
}

#[cfg(unix)]
async fn tick_service(
    data: &Path,
    host: &std::sync::Arc<super::daemon::RunHost>,
) -> Result<(), String> {
    let path = data.join("schedules.sqlite3");
    let p = path.clone();
    let ids =
        crate::blocking::run(move || Ok(list(&p)?.into_iter().map(|s| s.id).collect::<Vec<_>>()))
            .await?;
    for id in ids {
        let _gate = DISPATCH_GATE.lock().await;
        let _cross_process = dispatch_lease(data.to_path_buf()).await?;
        let p = path.clone();
        // Controls may have changed/deleted it while this tick waited.
        let schedule =
            crate::blocking::run(move || Ok(list(&p)?.into_iter().find(|s| s.id == id))).await?;
        let Some(schedule) = schedule else { continue };
        if let Some(active) = schedule.active() {
            let id = active.run_id.clone();
            if owner_status(
                data.to_path_buf(),
                host.clone(),
                active.target.clone(),
                id.clone(),
            )
            .await?
            .is_some()
            {
                continue;
            }
            let runs = match active.runs_dir.clone() {
                Some(path) => path,
                None => {
                    let data = data.to_path_buf();
                    crate::blocking::run(move || crate::storage::runs_dir_for_data(&data)).await?
                }
            };
            let from = schedule.from_seq;
            let ambiguous = active.status == Status::Dispatching;
            let p = path.clone();
            crate::blocking::run(move || {
                let events = if transcripts::transcript_path(&runs, &id).exists() {
                    transcripts::read_events(&runs, &id)?
                } else {
                    Vec::new()
                };
                let outcome = recovered_outcome(&events, from, ambiguous);
                update(&p, &schedule.id, |s| {
                    finish_occurrence(s, outcome, transcripts::now_ms());
                    Ok(())
                })?;
                Ok(())
            })
            .await?;
        } else if schedule.status == Status::Pending
            && (schedule.run_now || schedule.due_at <= transcripts::now_ms())
        {
            let data = data.to_path_buf();
            let _storage_lease = crate::blocking::run({
                let data = data.clone();
                move || crate::process_lock::exclusive(&data.join("run-storage.lock"))
            })
            .await?;
            let p = path.clone();
            let claimed = crate::blocking::run(move || {
                let runs = crate::storage::runs_dir_for_data(&data)?;
                let mut claimed = claim(&p, &schedule.id, 0, transcripts::now_ms())?;
                claimed = update(&p, &claimed.id, |s| {
                    s.history.last_mut().unwrap().runs_dir = Some(runs);
                    Ok(())
                })?;
                Ok(claimed)
            })
            .await?;
            let mut request = claimed.request.clone();
            request.run_id = claimed.history.last().map(|r| r.run_id.clone());
            let runs = claimed.history.last().unwrap().runs_dir.clone().unwrap();
            let result = match claimed.target.available() {
                Ok(()) => host.start_standalone(super::admission::RunKind::Schedule, request, runs).await,
                Err(error) => Err(error),
            };
            let p = path.clone();
            crate::blocking::run(move || {
                update(&p, &claimed.id, |s| {
                    match result {
                        Ok(from) => {
                            s.status = Status::Running;
                            s.from_seq = from as usize;
                            if let Some(run) = s.history.last_mut() {
                                run.status = Status::Running;
                            }
                        }
                        Err(error) => finish_occurrence(s, Err(error), transcripts::now_ms()),
                    }
                    Ok(())
                })?;
                Ok(())
            })
            .await?;
        }
    }
    Ok(())
}

#[cfg(unix)]
pub(crate) fn start_service(data: PathBuf, host: std::sync::Arc<super::daemon::RunHost>) {
    super::ci_watch::start_service(data.clone(), host.clone());
    tauri::async_runtime::spawn(async move {
        loop {
            if let Err(error) = tick_service(&data, &host).await {
                eprintln!("klide scheduled service: {error}");
            }
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
    });
}

/// The desktop only observes durable state; it never launches occurrences.
/// This also restores notifications for work done while every UI was closed.
pub fn start(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let Ok(data) = app.path().app_data_dir() else {
            return;
        };
        let mut previous = std::collections::HashMap::<String, String>::new();
        let mut last_ensure = std::time::Instant::now() - std::time::Duration::from_secs(30);
        loop {
            let p = data.join("schedules.sqlite3");
            match crate::blocking::run(move || list(&p)).await {
                Ok(rows) => {
                    if !rows.is_empty() && last_ensure.elapsed().as_secs() >= 30 {
                        last_ensure = std::time::Instant::now();
                        let info = match crate::scheduled_service::ensure_for_app(&app).await {
                            Ok(info) => info,
                            Err(error) => {
                                let d = data.clone();
                                let info = crate::blocking::run(move || {
                                    Ok(crate::scheduled_service::status(&d))
                                })
                                .await;
                                let Ok(mut info) = info else { continue };
                                info.error = Some(error);
                                info
                            }
                        };
                        let _ = app.emit("schedule:service", info);
                    }
                    let mut current = std::collections::HashMap::new();
                    for row in rows {
                        let json = serde_json::to_string(&row.info()).unwrap_or_default();
                        if previous.get(&row.id) != Some(&json) {
                            changed(&app, &row);
                        }
                        current.insert(row.id.clone(), json);
                    }
                    for (id, body) in &previous {
                        if !current.contains_key(id) {
                            if let Ok(info) = serde_json::from_str::<serde_json::Value>(body) {
                                let _ = app.emit("schedule:removed", info);
                            }
                        }
                    }
                    previous = current;
                }
                Err(error) => eprintln!("klide: cannot observe schedules: {error}"),
            }
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    fn setup() -> (PathBuf, StartRunRequest) {
        static SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "klide-schedule-{}-{}",
            transcripts::run_id(),
            SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let request = serde_json::from_value(serde_json::json!({
            "runId": "conversation", "workspaceRoot": dir, "mode": "plan",
            "provider": "ollama", "model": "test", "initialText": "Inspect changes", "autoApproveCommands": true
        })).unwrap();
        (dir.join("schedules.sqlite3"), request)
    }

    #[test]
    fn saved_trigger_survives_reopen_without_temporary_trust() {
        crate::durable::wait_for_disk_here();
        let (path, mut request) = setup();
        request.native_permission_mode = Some("full-access".into());
        create(
            &path,
            request,
            String::new(),
            2000,
            Some(MIN_INTERVAL),
            1000,
        )
        .unwrap();
        let saved = list(&path).unwrap().pop().unwrap();
        assert_eq!(saved.status, Status::Pending);
        assert_eq!(saved.request.auto_approve_commands, None);
        assert_eq!(saved.request.native_permission_mode, None);
        assert_eq!(saved.due_at, 2000);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn due_claim_is_atomic_and_never_claimed_twice() {
        let (path, request) = setup();
        let saved = create(&path, request, String::new(), 2000, None, 1000).unwrap();
        let attempts: Vec<_> = (0..2)
            .map(|_| {
                let path = path.clone();
                let id = saved.id.clone();
                std::thread::spawn(move || claim(&path, &id, 7, 2000).is_ok())
            })
            .collect();
        assert_eq!(
            attempts
                .into_iter()
                .map(|attempt| attempt.join().unwrap())
                .filter(|succeeded| *succeeded)
                .count(),
            1
        );
        assert_eq!(list(&path).unwrap()[0].status, Status::Dispatching);
        assert_eq!(list(&path).unwrap()[0].from_seq, 7);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn repeats_skip_backlog_and_failures_stop_repeating() {
        let (path, request) = setup();
        let mut s = create(
            &path,
            request,
            String::new(),
            2000,
            Some(MIN_INTERVAL),
            1000,
        )
        .unwrap();
        settle(&mut s, Ok(()), 182_001);
        assert_eq!(s.due_at, 242_000);
        assert_eq!(s.status, Status::Pending);
        settle(&mut s, Err("interrupted".into()), 250_000);
        assert_eq!(s.status, Status::Failed);
        assert_eq!(s.error.as_deref(), Some("interrupted"));
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn invalid_time_and_nested_runs_are_rejected() {
        let (path, mut request) = setup();
        assert!(create(&path, request.clone(), String::new(), 1000, None, 1000).is_err());
        assert!(create(&path, request.clone(), String::new(), 2000, Some(0), 1000).is_err());
        request.parent_id = Some("parent".into());
        assert!(create(&path, request, String::new(), 2000, None, 1000).is_err());
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn cancelled_and_paused_schedules_cannot_be_claimed_from_a_stale_snapshot() {
        let (path, request) = setup();
        let saved = create(&path, request, String::new(), 2000, None, 1000).unwrap();
        assert!(claim(&path, &saved.id, 0, 1999).is_err());
        for status in [Status::Paused, Status::Cancelled] {
            update(&path, &saved.id, |s| {
                s.status = status;
                Ok(())
            })
            .unwrap();
            assert!(claim(&path, &saved.id, 0, 3000).is_err());
        }
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn recovery_uses_the_admitted_turn_and_never_replays_an_uncertain_claim() {
        let done = |status| AgentEvent::RunResult {
            run_id: "conversation".into(),
            result: serde_json::json!({"status": status}),
            ts: 1,
        };
        let events = vec![done("done"), done("cancelled"), done("done")];
        assert!(recovered_outcome(&events, 1, false)
            .unwrap_err()
            .contains("cancelled"));
        assert!(recovered_outcome(&events, 2, false).is_ok());
        assert!(recovered_outcome(&events, 2, true)
            .unwrap_err()
            .contains("confirmation"));
        assert!(recovered_outcome(&[], 0, false)
            .unwrap_err()
            .contains("interrupted"));
        let started = || AgentEvent::RunStarted {
            run_id: "conversation".into(),
            cwd: None,
            mode: super::super::types::AgentMode::Plan,
            provider: "ollama".into(),
            model: "test".into(),
            ts: 0,
        };
        let events = vec![started(), started(), done("done")];
        assert!(recovered_outcome(&events, 0, false)
            .unwrap_err()
            .contains("interrupted"));
        assert!(recovered_outcome(&events, 1, false).is_ok());
    }

    #[test]
    fn each_occurrence_has_a_fresh_run_and_keeps_its_result_after_reopening() {
        let (path, request) = setup();
        let saved = create(
            &path,
            request,
            "Review".into(),
            2000,
            Some(MIN_INTERVAL),
            1000,
        )
        .unwrap();
        assert!(saved.request.run_id.is_none());
        assert!(saved.request.conversation_history.is_none());
        let first = claim(&path, &saved.id, 0, 2000).unwrap();
        assert_ne!(first.history[0].run_id, "conversation");
        update(&path, &saved.id, |s| {
            finish_occurrence(s, Ok(()), 2500);
            Ok(())
        })
        .unwrap();
        let second = claim(&path, &saved.id, 0, 62_000).unwrap();
        assert_ne!(second.history[0].run_id, second.history[1].run_id);
        assert_eq!(second.history[0].status, Status::Completed);
        assert_eq!(second.history[0].finished_at, Some(2500));
        assert!(second.active().is_some());
        let restored = list(&path).unwrap().pop().unwrap();
        assert_eq!(restored.history.len(), 2);
        assert_eq!(restored.history[1].status, Status::Dispatching);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn cancellation_keeps_recording_the_active_occurrence_without_repeating_it() {
        let (path, request) = setup();
        let saved = create(
            &path,
            request,
            "Review".into(),
            2000,
            Some(MIN_INTERVAL),
            1000,
        )
        .unwrap();
        claim(&path, &saved.id, 0, 2000).unwrap();
        let stopped = update(&path, &saved.id, |s| {
            s.status = Status::Cancelled;
            finish_occurrence(s, Ok(()), 3000);
            Ok(())
        })
        .unwrap();
        assert_eq!(stopped.status, Status::Cancelled);
        assert_eq!(stopped.history[0].status, Status::Completed);
        assert!(stopped.active().is_none());
        assert!(claim(&path, &saved.id, 0, 100_000).is_err());
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn legacy_in_flight_schedule_keeps_its_original_run_for_recovery() {
        let (path, mut request) = setup();
        request.run_id = Some("legacy-conversation".into());
        let legacy = serde_json::json!({"id":"old", "request":request, "dueAt":2000,
            "intervalMs":null,"status":"running","fromSeq":7,"error":null});
        let migrated = decode(&legacy.to_string()).unwrap();
        assert_eq!(migrated.active().unwrap().run_id, "legacy-conversation");
        assert_eq!(migrated.from_seq, 7);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn manual_occurrence_keeps_a_future_repeat_due_and_refuses_overlap() {
        let (path, request) = setup();
        let saved = create(
            &path,
            request,
            "Review".into(),
            100_000,
            Some(MIN_INTERVAL),
            1000,
        )
        .unwrap();
        update(&path, &saved.id, |s| {
            s.run_now = true;
            Ok(())
        })
        .unwrap();
        let manual = claim(&path, &saved.id, 0, 2000).unwrap();
        assert_eq!(manual.history[0].scheduled_at, 2000);
        assert_eq!(manual.due_at, 100_000);
        assert!(claim(&path, &saved.id, 0, 100_001).is_err());
        let completed = update(&path, &saved.id, |s| {
            finish_occurrence(s, Ok(()), 3000);
            Ok(())
        })
        .unwrap();
        assert_eq!(completed.due_at, 100_000);
        assert_eq!(completed.status, Status::Pending);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_mac_edits_the_schedules_a_machine_owns_and_they_stay_the_machines() {
        let (path, request) = setup();
        let data = path.parent().unwrap().to_path_buf();
        let due = transcripts::now_ms() + 3_600_000;
        let ask = |op: MachineOp| machine_op(&data, serde_json::from_value(serde_json::to_value(op).unwrap()).unwrap(), || Ok(()));
        let made: ScheduleInfo = serde_json::from_value(ask(MachineOp::Create { request: request.clone(), name: "Nightly".into(), due_at: due, interval_ms: Some(86_400_000), source_root: Some("/Users/me/app".into()) }).unwrap()).unwrap();
        assert_eq!(made.target, ExecutionTarget::Local, "the machine's own clock runs it");
        assert_eq!(made.source_root.as_deref(), Some("/Users/me/app"), "an edit rebuilds from the Mac's workspace");
        let rows = owned_by("vps", ask(MachineOp::List).unwrap()).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].target, ExecutionTarget::Remote { machine_id: "vps".into() }, "shown here as the machine's");
        let paused: ScheduleInfo = serde_json::from_value(ask(MachineOp::Action { id: made.id.clone(), action: "pause".into() }).unwrap()).unwrap();
        assert_eq!(paused.status, Status::Paused);
        let edited: ScheduleInfo = serde_json::from_value(ask(MachineOp::Update { id: made.id.clone(), name: "Renamed".into(), request, due_at: due, interval_ms: None, source_root: None }).unwrap()).unwrap();
        assert_eq!((edited.name.as_str(), edited.status, edited.interval_ms), ("Renamed", Status::Pending, None));
        assert_eq!(edited.source_root.as_deref(), Some("/Users/me/app"));
        assert!(ask(MachineOp::History { id: made.id.clone() }).unwrap().as_array().unwrap().is_empty());
        assert!(ask(MachineOp::Action { id: made.id.clone(), action: "remove".into() }).unwrap().is_null());
        assert!(ask(MachineOp::List).unwrap().as_array().unwrap().is_empty());
        std::fs::remove_dir_all(&data).unwrap();
    }

    #[test]
    fn report_reads_only_the_requested_occurrences_first_completed_answer() {
        let (path, request) = setup();
        let data = path.parent().unwrap();
        let saved = create(&path, request, "Scan".into(), 2000, None, 1000).unwrap();
        let claimed = claim(&path, &saved.id, 0, 2000).unwrap();
        let id = claimed.history[0].run_id.clone();
        let report = || machine_op(data, MachineOp::Report {
            id: saved.id.clone(), run_id: id.clone(),
        }, || Ok(()));
        assert!(report().is_err());
        let say = |text: &str| AgentEvent::AssistantMessage {
            run_id: id.clone(), message_id: "m".into(),
            content: vec![super::super::types::AgentContentBlock::Text { text: text.into() }],
            usage: None, timing: None, ts: 1,
        };
        let done = || AgentEvent::RunResult {
            run_id: id.clone(), result: serde_json::json!({"status":"done"}), ts: 2,
        };
        for (i, event) in [say("Progress"), say("Findings"), done(), say("Later reply"), done()].iter().enumerate() {
            transcripts::append_event(data, &id, i as u64, event).unwrap();
        }
        update(&path, &saved.id, |s| {
            s.history[0].runs_dir = Some(data.to_owned());
            finish_occurrence(s, Ok(()), 3000);
            Ok(())
        }).unwrap();
        assert_eq!(report().unwrap(), "Findings");
        assert!(schedule_report(&path, "other", &id).is_err());
        assert!(schedule_report(&path, &saved.id, "../other").is_err());
        assert!(schedule_report(&path, &saved.id, "wrong-run").is_err());
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn an_older_helper_is_asked_before_it_could_start_a_run_host() {
        let command = schedules_command();
        let check = command.find("ptyd capabilities").unwrap();
        assert!(check < command.find("ptyd schedules").unwrap());
        assert!(command.contains("grep -qw machine-schedules") && command.contains("exec \"$h\" ptyd schedules"));
    }

    #[test]
    fn a_mapped_home_checkout_is_a_path_on_the_machine() {
        let request: StartRunRequest = serde_json::from_value(serde_json::json!({
            "workspaceRoot": "~/code/app", "mode": "plan", "provider": "ollama", "model": "m", "initialText": "x"
        })).unwrap();
        let root = machine_root(request).workspace_root.unwrap();
        assert!(!root.starts_with('~') && root.ends_with("/code/app"), "{root}");
    }

    #[test]
    fn local_target_migrates_by_default_and_remote_is_never_a_local_fallback() {
        assert!(ExecutionTarget::Local.available().is_ok());
        assert!(ExecutionTarget::Remote {
            machine_id: "future-vps".into()
        }
        .available()
        .unwrap_err()
        .contains("not available"));
        let (path, request) = setup();
        let schedule = create(&path, request, "Local".into(), 2000, None, 1000).unwrap();
        assert_eq!(schedule.target, ExecutionTarget::Local);
        let claimed = claim(&path, &schedule.id, 0, 2000).unwrap();
        assert_eq!(claimed.history[0].target, ExecutionTarget::Local);
        assert!(claimed.revision > schedule.revision);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
}
