//! Durable Missions.
//!
//! A Mission is workspace state, not React state. Rust owns the files under
//! `.klide/missions/<mission-id>/`, appends the runtime event log, and judges a
//! Harness attempt from the Harness' persisted validation summary. TypeScript
//! receives the authored specs plus events and folds them into the UI view.
//!
//! The authored/runtime split is deliberate:
//! - `mission.md` and `tasks/*.md` are human/agent editable specifications.
//! - `events.jsonl` is append-only execution history.
//! - Harness transcripts remain the evidence source and are referenced by run
//!   id; report.json snapshots only the accepted final answers at completion.

use crate::agent::transcripts::{app_runs_dir, now_ms, read_summary, run_id, validate_run_id};
use crate::agent::types::{
    AgentContextSnapshot, AgentMode, AgentValidationCheckSummary, AgentValidationSummary,
    StartRunRequest,
};
use crate::pty_host::{PtyExitOutcome, ScrollbackMeta};
use crate::workspace::Workspace;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use tauri::{Emitter, Manager};

pub(crate) mod isolation;
pub(crate) mod orchestration;

const MISSION_SCHEMA_VERSION: u8 = 1;

/// Mission file/event writes are small. One process-wide gate gives append
/// ordering a single writer without making React or a background task own the
/// durable loop. Different app launches reconstruct solely from disk.
#[derive(Default)]
pub struct MissionStoreState {
    write_gate: Mutex<()>,
    /// Per-Mission single-flight loop. `false` means running; `true` means a
    /// validation/approval signal arrived while running and one more decision
    /// pass is owed before releasing the claim.
    driving: Mutex<HashMap<String, bool>>,
    /// An operator's "run this task" is a request, never a second dispatcher.
    /// Keyed like `driving`; the supervisor takes it out of the slot on its
    /// next decision pass and honours it only if the gate still holds.
    requested: Mutex<HashMap<String, String>>,
    /// Workspace activation can fire more than once in one desktop session.
    /// Restart reconciliation is a launch-time repair pass, not a poll.
    reconciled_workspaces: Mutex<HashSet<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MissionMode {
    Plan,
    Goal,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MissionTaskRisk {
    Low,
    Medium,
    High,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum MissionTaskPhase {
    Understand,
    Build,
    Verify,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MissionWorkerKind {
    Harness,
    Delegate,
}

/// The execution choice frozen when the user approves a plan. Routing may be
/// compiled in TypeScript, but the durable supervisor never consults React or
/// localStorage after approval.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MissionTaskDispatch {
    pub worker_kind: MissionWorkerKind,
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub require_diff_review: bool,
    #[serde(default)]
    pub auto_approve_commands: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionSpec {
    pub schema_version: u8,
    pub id: String,
    pub title: String,
    pub intent: String,
    pub mode: MissionMode,
    pub task_ids: Vec<String>,
    /// Authenticated planning Run; subsequent workers are its children.
    #[serde(default)]
    pub coordinator_run_id: Option<String>,
    pub created_ms: i64,
    pub updated_ms: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionTaskSpec {
    pub schema_version: u8,
    pub id: String,
    pub mission_id: String,
    pub title: String,
    #[serde(default)]
    pub body_markdown: String,
    pub phase: MissionTaskPhase,
    pub mode: MissionMode,
    pub risk: MissionTaskRisk,
    #[serde(default)]
    pub writes_files: bool,
    #[serde(default)]
    pub dependencies: Vec<String>,
    #[serde(default)]
    pub acceptance_criteria: Vec<String>,
    #[serde(default)]
    pub needs_repo_wide_context: bool,
    #[serde(default)]
    pub needs_strong_reasoning: bool,
    #[serde(default)]
    pub needs_delegate_cli: bool,
    #[serde(default)]
    pub needs_visual_review: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch: Option<MissionTaskDispatch>,
    pub created_ms: i64,
    pub updated_ms: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMissionInput {
    #[serde(default)]
    pub id: Option<String>,
    pub title: String,
    pub intent: String,
    pub mode: MissionMode,
    #[serde(default)]
    pub tasks: Vec<CreateMissionTaskInput>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMissionTaskInput {
    #[serde(default)]
    pub id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub body_markdown: String,
    pub phase: MissionTaskPhase,
    pub mode: MissionMode,
    pub risk: MissionTaskRisk,
    #[serde(default)]
    pub writes_files: bool,
    #[serde(default)]
    pub dependencies: Vec<String>,
    #[serde(default)]
    pub acceptance_criteria: Vec<String>,
    #[serde(default)]
    pub needs_repo_wide_context: bool,
    #[serde(default)]
    pub needs_strong_reasoning: bool,
    #[serde(default)]
    pub needs_delegate_cli: bool,
    #[serde(default)]
    pub needs_visual_review: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveMissionTaskInput {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub body_markdown: String,
    pub phase: MissionTaskPhase,
    pub mode: MissionMode,
    pub risk: MissionTaskRisk,
    #[serde(default)]
    pub writes_files: bool,
    #[serde(default)]
    pub dependencies: Vec<String>,
    #[serde(default)]
    pub acceptance_criteria: Vec<String>,
    #[serde(default)]
    pub needs_repo_wide_context: bool,
    #[serde(default)]
    pub needs_strong_reasoning: bool,
    #[serde(default)]
    pub needs_delegate_cli: bool,
    #[serde(default)]
    pub needs_visual_review: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionApprovalInput {
    #[serde(default)]
    pub tasks: Vec<MissionTaskApprovalInput>,
    #[serde(default)]
    pub auto_start: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionTaskApprovalInput {
    pub task_id: String,
    pub worker_kind: MissionWorkerKind,
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub require_diff_review: bool,
    #[serde(default)]
    pub auto_approve_commands: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewMissionAttemptInput {
    pub task_id: String,
    pub run_id: String,
    pub accepted: bool,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum MissionEvent {
    MissionCreated,
    TaskCreated {
        task_id: String,
    },
    TaskUpdated {
        task_id: String,
    },
    PlanApproved,
    AttemptAttached {
        task_id: String,
        run_id: String,
    },
    AttemptDispatchFailed {
        task_id: String,
        run_id: String,
        message: String,
    },
    /// The attempt's own worktree, made before it launched
    /// (`missions/isolation.rs`).
    AttemptCheckoutPrepared {
        task_id: String,
        run_id: String,
        path: String,
        branch: String,
        mission_branch: String,
        base_commit: String,
    },
    /// An accepted attempt's work, now the Mission branch's tip.
    AttemptIntegrated {
        task_id: String,
        run_id: String,
        mission_branch: String,
        commit: String,
    },
    AttemptInterrupted {
        task_id: String,
        run_id: String,
        reason: String,
    },
    AttemptSettled {
        task_id: String,
        run_id: String,
        exit_code: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        signal: Option<String>,
    },
    AttemptValidationRecorded {
        task_id: String,
        run_id: String,
        accepted: bool,
        validation: AgentValidationSummary,
    },
    MissionCompleted,
    MissionParked {
        reason: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionEventLine {
    pub schema_version: u8,
    pub mission_id: String,
    pub seq: u64,
    pub ts: i64,
    pub event: MissionEvent,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DurableMissionReport {
    pub markdown: String,
    pub completed_ms: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DurableMissionBundle {
    pub mission: MissionSpec,
    pub tasks: Vec<MissionTaskSpec>,
    pub events: Vec<MissionEventLine>,
    pub report: Option<DurableMissionReport>,
}

/// A Mission directory that would not load. Reported, never skipped silently:
/// a corrupt Mission that vanishes from the board is also uncreatable, since
/// `do_create`'s `dir.exists()` guard refuses its id.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreadableMission {
    pub dir: String,
    pub error: String,
}

#[derive(Clone, Default)]
struct FoldedTaskRuntime {
    attempts: Vec<String>,
    active: HashSet<String>,
    reviewing: HashSet<String>,
    accepted_run_id: Option<String>,
}

#[derive(Default)]
struct FoldedMissionRuntime {
    approved: bool,
    tasks: HashMap<String, FoldedTaskRuntime>,
}

fn validate_id(id: &str, label: &str) -> Result<(), String> {
    if id.trim().is_empty() || id.contains('\\') {
        return Err(format!("Invalid {label} id."));
    }
    let mut components = Path::new(id).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Ok(()),
        _ => Err(format!("Invalid {label} id.")),
    }
}

fn clean_title(title: &str, label: &str) -> Result<String, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err(format!("{label} title cannot be empty."));
    }
    Ok(title.chars().take(160).collect())
}

fn slugify(input: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for ch in input.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            dash = false;
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out.truncate(48);
    if out.is_empty() {
        out.push_str("mission");
    }
    out
}

fn generated_mission_id(title: &str) -> String {
    format!("{}-{}", slugify(title), now_ms())
}

fn generated_task_id(index: usize, title: &str) -> String {
    format!("t{}-{}", index + 1, slugify(title))
}

fn missions_root(workspace_root: &str) -> Result<PathBuf, String> {
    let workspace = Workspace::new(workspace_root)?;
    let root = workspace.resolve_new(".klide/missions")?;
    std::fs::create_dir_all(&root)
        .map_err(|e| format!("Unable to create .klide/missions directory: {e}"))?;
    Ok(root)
}

fn mission_dir(workspace_root: &str, mission_id: &str, existing: bool) -> Result<PathBuf, String> {
    validate_id(mission_id, "mission")?;
    let workspace = Workspace::new(workspace_root)?;
    let rel = format!(".klide/missions/{mission_id}");
    if existing {
        workspace.resolve_existing(&rel)
    } else {
        workspace.resolve_new(&rel)
    }
}

fn task_path(dir: &Path, task_id: &str) -> Result<PathBuf, String> {
    validate_id(task_id, "task")?;
    Ok(dir.join("tasks").join(format!("{task_id}.md")))
}

fn json<T: Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|e| format!("Unable to encode mission Markdown: {e}"))
}

fn render_mission_markdown(spec: &MissionSpec) -> Result<String, String> {
    Ok(format!(
        "---\nschemaVersion: {}\nid: {}\ntitle: {}\nmode: {}\ntaskIds: {}\ncoordinatorRunId: {}\ncreatedMs: {}\nupdatedMs: {}\n---\n\n# Intent\n\n{}\n",
        spec.schema_version,
        json(&spec.id)?,
        json(&spec.title)?,
        json(&spec.mode)?,
        json(&spec.task_ids)?,
        json(&spec.coordinator_run_id)?,
        spec.created_ms,
        spec.updated_ms,
        spec.intent.trim()
    ))
}

fn render_task_markdown(spec: &MissionTaskSpec) -> Result<String, String> {
    Ok(format!(
        "---\nschemaVersion: {}\nid: {}\nmissionId: {}\ntitle: {}\nphase: {}\nmode: {}\nrisk: {}\nwritesFiles: {}\ndependencies: {}\nacceptanceCriteria: {}\nneedsRepoWideContext: {}\nneedsStrongReasoning: {}\nneedsDelegateCli: {}\nneedsVisualReview: {}\ndispatch: {}\ncreatedMs: {}\nupdatedMs: {}\n---\n\n{}\n",
        spec.schema_version,
        json(&spec.id)?,
        json(&spec.mission_id)?,
        json(&spec.title)?,
        json(&spec.phase)?,
        json(&spec.mode)?,
        json(&spec.risk)?,
        spec.writes_files,
        json(&spec.dependencies)?,
        json(&spec.acceptance_criteria)?,
        spec.needs_repo_wide_context,
        spec.needs_strong_reasoning,
        spec.needs_delegate_cli,
        spec.needs_visual_review,
        json(&spec.dispatch)?,
        spec.created_ms,
        spec.updated_ms,
        spec.body_markdown.trim()
    ))
}

fn split_frontmatter(text: &str) -> Result<(HashMap<String, String>, String), String> {
    let normalized = text.replace("\r\n", "\n");
    let mut lines = normalized.lines();
    if lines.next() != Some("---") {
        return Err("Mission Markdown is missing frontmatter.".to_string());
    }
    let mut fields = HashMap::new();
    let mut found_end = false;
    let mut body = Vec::new();
    for line in lines {
        if !found_end {
            if line == "---" {
                found_end = true;
                continue;
            }
            if let Some((key, value)) = line.split_once(':') {
                fields.insert(key.trim().to_string(), value.trim().to_string());
            }
        } else {
            body.push(line);
        }
    }
    if !found_end {
        return Err("Mission Markdown has unterminated frontmatter.".to_string());
    }
    Ok((fields, body.join("\n").trim().to_string()))
}

fn required_json<T: for<'de> Deserialize<'de>>(
    fields: &HashMap<String, String>,
    key: &str,
) -> Result<T, String> {
    let raw = fields
        .get(key)
        .ok_or_else(|| format!("Mission Markdown is missing `{key}`."))?;
    serde_json::from_str(raw).map_err(|e| format!("Invalid `{key}` in Mission Markdown: {e}"))
}

fn required_i64(fields: &HashMap<String, String>, key: &str) -> Result<i64, String> {
    fields
        .get(key)
        .ok_or_else(|| format!("Mission Markdown is missing `{key}`."))?
        .parse::<i64>()
        .map_err(|e| format!("Invalid `{key}` in Mission Markdown: {e}"))
}

fn required_u8(fields: &HashMap<String, String>, key: &str) -> Result<u8, String> {
    fields
        .get(key)
        .ok_or_else(|| format!("Mission Markdown is missing `{key}`."))?
        .parse::<u8>()
        .map_err(|e| format!("Invalid `{key}` in Mission Markdown: {e}"))
}

fn required_bool(fields: &HashMap<String, String>, key: &str) -> Result<bool, String> {
    fields
        .get(key)
        .ok_or_else(|| format!("Mission Markdown is missing `{key}`."))?
        .parse::<bool>()
        .map_err(|e| format!("Invalid `{key}` in Mission Markdown: {e}"))
}

fn optional_json<T: for<'de> Deserialize<'de>>(
    fields: &HashMap<String, String>,
    key: &str,
) -> Result<Option<T>, String> {
    let Some(raw) = fields.get(key) else {
        return Ok(None);
    };
    serde_json::from_str(raw).map_err(|e| format!("Invalid `{key}` in Mission Markdown: {e}"))
}

fn parse_mission_markdown(text: &str) -> Result<MissionSpec, String> {
    let (fields, body) = split_frontmatter(text)?;
    let intent = body
        .strip_prefix("# Intent")
        .unwrap_or(&body)
        .trim()
        .to_string();
    let spec = MissionSpec {
        schema_version: required_u8(&fields, "schemaVersion")?,
        id: required_json(&fields, "id")?,
        title: required_json(&fields, "title")?,
        intent,
        mode: required_json(&fields, "mode")?,
        task_ids: required_json(&fields, "taskIds")?,
        coordinator_run_id: optional_json(&fields, "coordinatorRunId")?,
        created_ms: required_i64(&fields, "createdMs")?,
        updated_ms: required_i64(&fields, "updatedMs")?,
    };
    if spec.schema_version != MISSION_SCHEMA_VERSION {
        return Err(format!(
            "Unsupported Mission schema version {}.",
            spec.schema_version
        ));
    }
    validate_id(&spec.id, "mission")?;
    Ok(spec)
}

fn parse_task_markdown(text: &str) -> Result<MissionTaskSpec, String> {
    let (fields, body_markdown) = split_frontmatter(text)?;
    let spec = MissionTaskSpec {
        schema_version: required_u8(&fields, "schemaVersion")?,
        id: required_json(&fields, "id")?,
        mission_id: required_json(&fields, "missionId")?,
        title: required_json(&fields, "title")?,
        body_markdown,
        phase: required_json(&fields, "phase")?,
        mode: required_json(&fields, "mode")?,
        risk: required_json(&fields, "risk")?,
        writes_files: required_bool(&fields, "writesFiles")?,
        dependencies: required_json(&fields, "dependencies")?,
        acceptance_criteria: required_json(&fields, "acceptanceCriteria")?,
        needs_repo_wide_context: required_bool(&fields, "needsRepoWideContext")?,
        needs_strong_reasoning: required_bool(&fields, "needsStrongReasoning")?,
        needs_delegate_cli: required_bool(&fields, "needsDelegateCli")?,
        needs_visual_review: required_bool(&fields, "needsVisualReview")?,
        dispatch: optional_json(&fields, "dispatch")?,
        created_ms: required_i64(&fields, "createdMs")?,
        updated_ms: required_i64(&fields, "updatedMs")?,
    };
    if spec.schema_version != MISSION_SCHEMA_VERSION {
        return Err(format!(
            "Unsupported Mission task schema version {}.",
            spec.schema_version
        ));
    }
    validate_id(&spec.id, "task")?;
    validate_id(&spec.mission_id, "mission")?;
    Ok(spec)
}

fn events_path(dir: &Path) -> PathBuf {
    dir.join("events.jsonl")
}

/// Read the Mission event log.
///
/// This reader is deliberately strict. ADR-0002 makes `events.jsonl` the
/// authority for what a Mission has done and `seq` monotonic (invariant 8), so
/// a line we cannot parse is not something to skip — skipping it used to make
/// the next `append_event` reuse a `seq` that was already taken, which silently
/// reorders the projection's fold. A malformed line, a mission-id mismatch, a
/// future `schemaVersion`, or a non-increasing `seq` all mean "this log is not
/// what I think it is", and the caller gets to say so out loud.
///
/// The two Markdown parsers already reject a schema-version mismatch; this
/// brings the event log up to the same standard.
fn read_events(dir: &Path) -> Result<Vec<MissionEventLine>, String> {
    let path = events_path(dir);
    let text = std::fs::read_to_string(&path)
        .map_err(|e| format!("Unable to read Mission events: {e}"))?;

    let mut lines: Vec<MissionEventLine> = Vec::new();
    for (index, raw) in text.lines().enumerate() {
        // A trailing newline yields one empty final entry; genuinely blank
        // interior lines are harmless padding either way.
        if raw.trim().is_empty() {
            continue;
        }
        let line: MissionEventLine = serde_json::from_str(raw).map_err(|e| {
            format!(
                "Mission event log {path:?} is corrupt at line {}: {e}. \
                 The log is the record of what this Mission did, so Klide will \
                 not guess past it.",
                index + 1
            )
        })?;
        if line.schema_version > MISSION_SCHEMA_VERSION {
            return Err(format!(
                "Mission event log {path:?} line {} was written by a newer Klide \
                 (schemaVersion {} > {MISSION_SCHEMA_VERSION}).",
                index + 1,
                line.schema_version
            ));
        }
        if let Some(previous) = lines.last() {
            if line.seq <= previous.seq {
                return Err(format!(
                    "Mission event log {path:?} line {} breaks sequence ordering \
                     (seq {} follows seq {}).",
                    index + 1,
                    line.seq,
                    previous.seq
                ));
            }
        }
        lines.push(line);
    }
    Ok(lines)
}

fn append_event(dir: &Path, mission_id: &str, event: MissionEvent) -> Result<(), String> {
    // Propagate a read failure instead of defaulting to an empty log. The old
    // `unwrap_or_default()` turned an unreadable log into `seq: 0` appended to
    // a file that already had events.
    let prior = read_events(dir)?;
    let line = MissionEventLine {
        schema_version: MISSION_SCHEMA_VERSION,
        mission_id: mission_id.to_string(),
        seq: prior.last().map(|line| line.seq + 1).unwrap_or(0),
        ts: now_ms(),
        event,
    };
    let encoded =
        serde_json::to_string(&line).map_err(|e| format!("Unable to encode Mission event: {e}"))?;
    crate::durable::append_line(&events_path(dir), &encoded)
        .map_err(|e| format!("Unable to append Mission event: {e}"))
}

fn read_mission_report(dir: &Path) -> Result<Option<DurableMissionReport>, String> {
    match std::fs::read(dir.join("report.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes).map(Some)
            .map_err(|e| format!("Unable to decode Mission report: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Unable to read Mission report: {e}")),
    }
}

fn finalize_mission_report(dir: &Path, bundle: &DurableMissionBundle, runs_dir: &Path) -> Result<(), String> {
    if read_mission_report(dir)?.is_some() { return Ok(()); }
    let runtime = fold_runtime(bundle);
    let mut markdown = format!("## Mission completed: {}\n", bundle.mission.title);
    if let Some(branch) = isolation::recorded_mission_branch(&bundle.events) {
        markdown.push_str(&format!(
            "\nThe accepted work is on branch `{branch}`; your checkout is unchanged. Merge the branch when you want it.\n"
        ));
    }
    for task in &bundle.tasks {
        let run = runtime.tasks.get(&task.id).and_then(|task| task.accepted_run_id.as_deref())
            .ok_or_else(|| format!("Task `{}` has no accepted attempt for its report.", task.id))?;
        let transcript = if crate::agent::transcripts::transcript_path(runs_dir, run).exists() {
            crate::agent::transcripts::read_events(runs_dir, run)?
        } else { vec![] };
        let answer = crate::agent::last_assistant_text(runs_dir, run)
            .unwrap_or_else(|| "No written result is available. Open the worker transcript for details.".into());
        markdown.push_str(&format!("\n### {}\n\n{}\n\nWorker: `{}`", task.title, answer, run));
        if let Some(route) = &task.dispatch {
            markdown.push_str(&format!(" · {} / {}", route.provider, route.model));
        }
        if let Some(validation) = bundle.events.iter().rev().find_map(|line| match &line.event {
            MissionEvent::AttemptValidationRecorded { run_id, validation, .. } if run_id == run => Some(validation),
            _ => None,
        }) {
            markdown.push_str(&format!("\n\nVerification: {} · {} files changed · {} commands run · {} failed.\n", validation.status, validation.files_changed, validation.commands_run, validation.commands_failed));
            for check in &validation.checks {
                markdown.push_str(&format!("- {}: {}\n", check.label, check.status));
            }
            for warning in &validation.warnings { markdown.push_str(&format!("- Warning: {}\n", warning)); }
        }
        let files: std::collections::BTreeSet<_> = transcript.iter().filter_map(|event| match event {
            crate::agent::types::AgentEvent::FileChanged { path, .. } => Some(path),
            _ => None,
        }).collect();
        if !files.is_empty() {
            markdown.push_str("\nChanged files:\n");
            for path in files { markdown.push_str(&format!("- `{path}`\n")); }
        }
        markdown.push('\n');
    }
    let report = DurableMissionReport { markdown, completed_ms: now_ms() };
    let bytes = serde_json::to_vec_pretty(&report).map_err(|e| e.to_string())?;
    crate::durable::write_atomic(&dir.join("report.json"), &bytes)
        .map_err(|e| format!("Unable to save Mission report: {e}"))
}

fn load_bundle_from_dir(dir: &Path) -> Result<DurableMissionBundle, String> {
    let mission_text = std::fs::read_to_string(dir.join("mission.md"))
        .map_err(|e| format!("Unable to read mission.md: {e}"))?;
    let mission = parse_mission_markdown(&mission_text)?;
    let mut tasks = Vec::with_capacity(mission.task_ids.len());
    for task_id in &mission.task_ids {
        let path = task_path(dir, task_id)?;
        let text = std::fs::read_to_string(&path)
            .map_err(|e| format!("Unable to read task `{task_id}`: {e}"))?;
        let task = parse_task_markdown(&text)?;
        if task.mission_id != mission.id {
            return Err(format!("Task `{task_id}` belongs to a different Mission."));
        }
        tasks.push(task);
    }
    Ok(DurableMissionBundle {
        mission,
        tasks,
        events: read_events(dir)?,
        report: read_mission_report(dir)?,
    })
}

fn load_bundle(workspace_root: &str, mission_id: &str) -> Result<DurableMissionBundle, String> {
    let dir = mission_dir(workspace_root, mission_id, true)?;
    load_bundle_from_dir(&dir)
}

fn fold_runtime(bundle: &DurableMissionBundle) -> FoldedMissionRuntime {
    let mut runtime = FoldedMissionRuntime::default();
    for task in &bundle.tasks {
        runtime.tasks.entry(task.id.clone()).or_default();
    }
    for line in &bundle.events {
        match &line.event {
            MissionEvent::PlanApproved => runtime.approved = true,
            MissionEvent::AttemptAttached { task_id, run_id } => {
                let task = runtime.tasks.entry(task_id.clone()).or_default();
                if !task.attempts.iter().any(|id| id == run_id) {
                    task.attempts.push(run_id.clone());
                }
                task.active.insert(run_id.clone());
            }
            MissionEvent::AttemptDispatchFailed {
                task_id, run_id, ..
            }
            | MissionEvent::AttemptInterrupted {
                task_id, run_id, ..
            } => {
                runtime
                    .tasks
                    .entry(task_id.clone())
                    .or_default()
                    .active
                    .remove(run_id);
            }
            MissionEvent::AttemptSettled {
                task_id, run_id, ..
            } => {
                let task = runtime.tasks.entry(task_id.clone()).or_default();
                task.active.remove(run_id);
                task.reviewing.insert(run_id.clone());
            }
            MissionEvent::AttemptValidationRecorded {
                task_id,
                run_id,
                accepted,
                ..
            } => {
                let task = runtime.tasks.entry(task_id.clone()).or_default();
                task.active.remove(run_id);
                task.reviewing.remove(run_id);
                if *accepted {
                    task.accepted_run_id = Some(run_id.clone());
                }
            }
            _ => {}
        }
    }
    runtime
}

fn task_is_ready(
    bundle: &DurableMissionBundle,
    runtime: &FoldedMissionRuntime,
    task_id: &str,
) -> Result<bool, String> {
    if !runtime.approved {
        return Ok(false);
    }
    let task = bundle
        .tasks
        .iter()
        .find(|task| task.id == task_id)
        .ok_or_else(|| format!("Unknown Mission task `{task_id}`."))?;
    let task_runtime = runtime.tasks.get(task_id).cloned().unwrap_or_default();
    if task_runtime.accepted_run_id.is_some()
        || !task_runtime.active.is_empty()
        || !task_runtime.reviewing.is_empty()
    {
        return Ok(false);
    }
    for dependency in &task.dependencies {
        let Some(dep_runtime) = runtime.tasks.get(dependency) else {
            return Err(format!(
                "Task `{task_id}` depends on missing task `{dependency}`."
            ));
        };
        if dep_runtime.accepted_run_id.is_none() {
            return Ok(false);
        }
    }
    Ok(true)
}

#[derive(Debug, PartialEq, Eq)]
enum SupervisorDecision {
    Wait,
    /// Every task that can start now, in plan order — the workers run side
    /// by side, each in its own worktree.
    Dispatch(Vec<String>),
    Complete,
    Park(String),
}

/// Some attempt of this Mission is running or waiting on operator review.
/// Not a gate any more — tasks run side by side — but what tells "waiting on
/// work in flight" from "stuck" when nothing new can start.
fn mission_in_flight(runtime: &FoldedMissionRuntime) -> bool {
    runtime.tasks.values().any(|task| !task.reviewing.is_empty() || !task.active.is_empty())
}

/// A model on this machine (Ollama, MLX, LM Studio) shares one machine's
/// memory, so it works one task at a time; hosted APIs and CLI subscriptions
/// take as many as the plan has ready.
fn runs_locally(task: &MissionTaskSpec) -> bool {
    task.dispatch.as_ref().is_some_and(|route| {
        crate::providers::lookup(&route.provider)
            .is_some_and(|entry| matches!(entry.group, crate::providers::ProviderGroup::Local))
    })
}

/// Whether `task` may start beside what is already running: a local model
/// waits while another task on the same provider is active.
/// Checked when the supervisor picks a batch, when an operator asks, and again
/// where an attempt is attached — whoever dispatches.
fn has_room(
    bundle: &DurableMissionBundle,
    runtime: &FoldedMissionRuntime,
    task: &MissionTaskSpec,
    starting: &[&MissionTaskSpec],
) -> bool {
    let Some(provider) = task.dispatch.as_ref().map(|route| route.provider.as_str()) else {
        return true;
    };
    if !runs_locally(task) {
        return true;
    }
    let same = |other: &MissionTaskSpec| {
        other.dispatch.as_ref().is_some_and(|route| route.provider == provider)
    };
    let active = bundle.tasks.iter().any(|other| {
        same(other) && runtime.tasks.get(&other.id).is_some_and(|t| !t.active.is_empty())
    });
    !active && !starting.iter().any(|other| same(other))
}

/// Whether an operator may ask the supervisor to run `task_id` now. The same
/// readiness as automatic dispatch, minus the no-prior-attempt rule: an
/// explicit request is how a rejected, failed or interrupted Task is retried
/// (invariant 6). Other tasks may be running; this one may not have an
/// attempt in flight, which `task_is_ready` already refuses.
fn operator_request_gate(
    bundle: &DurableMissionBundle,
    runtime: &FoldedMissionRuntime,
    task_id: &str,
) -> Result<(), String> {
    if !runtime.approved {
        return Err("Approve the plan before running a task.".to_string());
    }
    let task_runtime = runtime
        .tasks
        .get(task_id)
        .ok_or_else(|| format!("Unknown Mission task `{task_id}`."))?;
    if !task_runtime.active.is_empty() || !task_runtime.reviewing.is_empty() {
        return Err(format!("Task `{task_id}` has an attempt running or awaiting review."));
    }
    if task_runtime.accepted_run_id.is_some() {
        return Err(format!("Task `{task_id}` already has an accepted Run."));
    }
    if !task_is_ready(bundle, runtime, task_id)? {
        return Err(format!(
            "Task `{task_id}` is not ready. Every dependency must be accepted first."
        ));
    }
    if let Some(task) = bundle.tasks.iter().find(|task| task.id == task_id) {
        if !has_room(bundle, runtime, task, &[]) {
            return Err(local_busy(task));
        }
    }
    Ok(())
}

fn local_busy(task: &MissionTaskSpec) -> String {
    let provider = task.dispatch.as_ref().map(|route| route.provider.as_str()).unwrap_or("this model");
    format!("Another task is running on {provider}, which works one task at a time on this machine. Run it when that one settles.")
}

/// Every task whose dependencies are accepted starts at once, each in its own
/// worktree; a dependent task starts when its last dependency is accepted. The
/// decision is pure so the accept-not-exit edge and no-automatic-retry rule are
/// independently testable from Tauri/provider plumbing. `requested` is an
/// operator's explicit request, taken out of its slot for this pass: it goes
/// first when its gate still holds, and a stale one falls through to the scan.
fn supervisor_decision(
    bundle: &DurableMissionBundle,
    runtime: &FoldedMissionRuntime,
    requested: Option<&str>,
) -> Result<SupervisorDecision, String> {
    if !runtime.approved {
        return Ok(SupervisorDecision::Wait);
    }
    let mut starting: Vec<&MissionTaskSpec> = Vec::new();
    if let Some(task_id) = requested {
        // The gate already holds the local-model rule, so a request it
        // passes is never dropped here.
        if operator_request_gate(bundle, runtime, task_id).is_ok() {
            if let Some(task) = bundle.tasks.iter().find(|task| task.id == task_id) {
                starting.push(task);
            }
        }
    }
    for task in &bundle.tasks {
        if starting.iter().any(|picked| picked.id == task.id) {
            continue;
        }
        let task_runtime = runtime.tasks.get(&task.id).cloned().unwrap_or_default();
        if task_runtime.attempts.is_empty()
            && task_is_ready(bundle, runtime, &task.id)?
            && has_room(bundle, runtime, task, &starting)
        {
            starting.push(task);
        }
    }
    if !starting.is_empty() {
        return Ok(SupervisorDecision::Dispatch(starting.iter().map(|task| task.id.clone()).collect()));
    }
    if mission_in_flight(runtime) {
        return Ok(SupervisorDecision::Wait);
    }
    if bundle.tasks.iter().all(|task| {
        runtime
            .tasks
            .get(&task.id)
            .and_then(|runtime| runtime.accepted_run_id.as_ref())
            .is_some()
    }) {
        return Ok(SupervisorDecision::Complete);
    }
    Ok(SupervisorDecision::Park(
        "No unattempted task is ready. Retry a stopped task or revise the plan.".to_string(),
    ))
}

/// A failed `dispatch_task` only parks the mission when the failure was
/// actually recorded as an `AttemptDispatchFailed` for this task. A transient
/// "not ready" — the dispatch race where another actor (a manual dispatch, or a
/// second supervisor loop) attached this task first — records nothing, so the
/// mission is running normally and must not be parked. Pure so the accept vs
/// spurious-park edge is testable without the Tauri/harness plumbing.
fn dispatch_failure_should_park(bundle: &DurableMissionBundle, task_id: &str) -> bool {
    matches!(
        bundle.events.last().map(|line| &line.event),
        Some(MissionEvent::AttemptDispatchFailed { task_id: failed_task, .. })
            if failed_task == task_id
    )
}

fn agent_mode(mode: &MissionMode) -> AgentMode {
    match mode {
        MissionMode::Plan => AgentMode::Plan,
        MissionMode::Goal => AgentMode::Goal,
    }
}

fn task_prompt(bundle: &DurableMissionBundle, task: &MissionTaskSpec) -> String {
    let criteria = if task.acceptance_criteria.is_empty() {
        "- Satisfy the task description.".to_string()
    } else {
        task.acceptance_criteria
            .iter()
            .map(|criterion| format!("- {criterion}"))
            .collect::<Vec<_>>()
            .join("\n")
    };
    format!(
        "Mission: {}\n\nUser story: {}\n\nTask: {}\n\n{}\n\nAcceptance criteria:\n{}",
        bundle.mission.title,
        bundle.mission.intent,
        task.title,
        task.body_markdown.trim(),
        criteria
    )
}

fn start_request_for(
    workspace_root: &str,
    bundle: &DurableMissionBundle,
    task: &MissionTaskSpec,
    attempt_run_id: &str,
) -> Result<StartRunRequest, String> {
    let dispatch = task.dispatch.as_ref().ok_or_else(|| {
        format!(
            "Task `{}` has no approved execution snapshot. Approve its provider and model first.",
            task.id
        )
    })?;
    if dispatch.provider.trim().is_empty() || dispatch.model.trim().is_empty() {
        return Err(format!(
            "Task `{}` has an incomplete provider/model execution snapshot.",
            task.id
        ));
    }
    let prompt = task_prompt(bundle, task);
    Ok(StartRunRequest {
        conversation_history: None,
        message_id: None,
        rewind: vec![],
        side_question_of: None,
        run_id: Some(attempt_run_id.to_string()),
        workspace_root: Some(workspace_root.to_string()),
        mode: agent_mode(&task.mode),
        provider: dispatch.provider.clone(),
        model: dispatch.model.clone(),
        initial_text: prompt,
        retry: false,
        attachments: vec![],
        context: Some(AgentContextSnapshot {
            memory: None,
            workspace_root: Some(workspace_root.to_string()),
            attachments: vec![],
            lens_items: vec![],
            estimated_tokens: 0,
            omitted: vec![],
        }),
        system_prompt: None,
        skills: vec![],
        // A headless run cannot service interactive questions, nested agents,
        // or advisor callbacks. Permission and optional diff-review pauses stay
        // enabled because they have durable supervisor state and may be
        // resolved after a surface reattaches.
        //
        // Derived from the Tool registry, never hand-listed: a fourth Pause
        // tool added to the registry would otherwise stay silently callable
        // here, in a run with nothing attached to answer it.
        disabled_tools: crate::agent::tools::interactive_tool_names(),
        num_ctx: None,
        num_predict: None,
        reflection_level: None,
        max_parallel_tools: None,
        max_turns: None,
        command_timeout_secs: None,
        run_timeout_secs: None,
        finalization_reserve_secs: None,
        run_cost_cap_usd: None,
        execution_budget: None,
        reply_policy: Default::default(),
        test_after_edit_command: None,
        check_edits: None,
        goal: None,
        require_completion_verification: None,
        attended: false,
        delegate_session: None,
        command_allowlist: vec![],
        require_diff_review: Some(dispatch.require_diff_review),
        auto_approve_commands: Some(dispatch.auto_approve_commands),
        native_permission_mode: None,
        parent_id: bundle.mission.coordinator_run_id.clone(),
        mission_id: Some(bundle.mission.id.clone()),
        mission_task_id: Some(task.id.clone()),
        mission_root: None,
        // Approval froze a concrete provider and model into the task file, so a
        // Mission attempt never arrives as `auto` and has no stars to carry.
        preferred_models: vec![],
        eyes: None,
        naming: None,
        routed: None,
    })
}

enum MissionLaunch {
    Harness(StartRunRequest),
    Delegate {
        provider: String,
        model: String,
        prompt: String,
    },
}

fn launch_for(
    workspace_root: &str,
    bundle: &DurableMissionBundle,
    task: &MissionTaskSpec,
    attempt_run_id: &str,
) -> Result<MissionLaunch, String> {
    let dispatch = task.dispatch.as_ref().ok_or_else(|| {
        format!(
            "Task `{}` has no approved execution snapshot. Approve its provider and model first.",
            task.id
        )
    })?;
    match dispatch.worker_kind {
        MissionWorkerKind::Harness => {
            start_request_for(workspace_root, bundle, task, attempt_run_id)
                .map(MissionLaunch::Harness)
        }
        MissionWorkerKind::Delegate => {
            if dispatch.provider.trim().is_empty() || dispatch.model.trim().is_empty() {
                return Err(format!(
                    "Task `{}` has an incomplete Delegate provider/model snapshot.",
                    task.id
                ));
            }
            if crate::delegate::lookup(&dispatch.provider).is_none() {
                return Err(format!(
                    "Delegate `{}` does not support durable Mission dispatch.",
                    dispatch.provider
                ));
            }
            Ok(MissionLaunch::Delegate {
                provider: dispatch.provider.clone(),
                model: dispatch.model.clone(),
                prompt: task_prompt(bundle, task),
            })
        }
    }
}

fn validation_accepts(summary_status: &str, validation: &AgentValidationSummary) -> bool {
    summary_status == "done"
        && matches!(validation.status.as_str(), "passed" | "skipped")
        && !validation
            .checks
            .iter()
            .any(|check| check.required && check.status == "failed")
}

/// The first dependency cycle in an id→dependencies graph, as the ids on the
/// cycle in traversal order (with the closing id repeated), or `None` when the
/// graph is acyclic. Missing dependency ids are skipped — callers reject those
/// separately with a clearer message. Kept pure so the acyclic invariant is
/// unit-testable away from Tauri; the frontend mirrors it in `missionGraph.ts`
/// for pre-write feedback, but this Rust check is the durable authority — a
/// cyclic plan can never reach disk, so `task_is_ready` always terminates.
fn first_dependency_cycle(deps_by_id: &HashMap<String, Vec<String>>) -> Option<Vec<String>> {
    #[derive(Clone, Copy, PartialEq)]
    enum Mark {
        Visiting,
        Done,
    }
    fn walk<'a>(
        node: &'a str,
        deps_by_id: &'a HashMap<String, Vec<String>>,
        mark: &mut HashMap<&'a str, Mark>,
        stack: &mut Vec<&'a str>,
    ) -> Option<Vec<String>> {
        mark.insert(node, Mark::Visiting);
        stack.push(node);
        if let Some(deps) = deps_by_id.get(node) {
            for dep in deps {
                let dep = dep.as_str();
                if !deps_by_id.contains_key(dep) {
                    continue; // missing dependency — reported by the caller
                }
                match mark.get(dep) {
                    Some(Mark::Done) => {}
                    Some(Mark::Visiting) => {
                        let start = stack.iter().position(|n| *n == dep).unwrap_or(0);
                        let mut cycle: Vec<String> =
                            stack[start..].iter().map(|n| n.to_string()).collect();
                        cycle.push(dep.to_string());
                        return Some(cycle);
                    }
                    None => {
                        if let Some(found) = walk(dep, deps_by_id, mark, stack) {
                            return Some(found);
                        }
                    }
                }
            }
        }
        stack.pop();
        mark.insert(node, Mark::Done);
        None
    }
    let mut mark: HashMap<&str, Mark> = HashMap::new();
    for id in deps_by_id.keys() {
        if !mark.contains_key(id.as_str()) {
            let mut stack: Vec<&str> = Vec::new();
            if let Some(cycle) = walk(id.as_str(), deps_by_id, &mut mark, &mut stack) {
                return Some(cycle);
            }
        }
    }
    None
}

fn do_create(workspace_root: &str, input: CreateMissionInput) -> Result<DurableMissionBundle, String> {
    do_create_for_run(workspace_root, input, None)
}

fn do_create_for_run(
    workspace_root: &str,
    input: CreateMissionInput,
    coordinator_run_id: Option<String>,
) -> Result<DurableMissionBundle, String> {
    let title = clean_title(&input.title, "Mission")?;
    let mission_id = input.id.unwrap_or_else(|| generated_mission_id(&title));
    validate_id(&mission_id, "mission")?;
    let root = missions_root(workspace_root)?;
    let dir = root.join(&mission_id);
    if dir.exists() {
        return Err(format!("Mission `{mission_id}` already exists."));
    }

    let now = now_ms();
    let mut seen = HashSet::new();
    let mut tasks = Vec::with_capacity(input.tasks.len());
    for (index, task) in input.tasks.into_iter().enumerate() {
        let task_title = clean_title(&task.title, "Task")?;
        let id = task
            .id
            .unwrap_or_else(|| generated_task_id(index, &task_title));
        validate_id(&id, "task")?;
        if !seen.insert(id.clone()) {
            return Err(format!("Duplicate Mission task id `{id}`."));
        }
        tasks.push(MissionTaskSpec {
            schema_version: MISSION_SCHEMA_VERSION,
            id,
            mission_id: mission_id.clone(),
            title: task_title,
            body_markdown: task.body_markdown,
            phase: task.phase,
            mode: task.mode,
            risk: task.risk,
            writes_files: task.writes_files,
            dependencies: task.dependencies,
            acceptance_criteria: task.acceptance_criteria,
            needs_repo_wide_context: task.needs_repo_wide_context,
            needs_strong_reasoning: task.needs_strong_reasoning,
            needs_delegate_cli: task.needs_delegate_cli,
            needs_visual_review: task.needs_visual_review,
            dispatch: None,
            created_ms: now,
            updated_ms: now,
        });
    }
    for task in &tasks {
        for dependency in &task.dependencies {
            if !seen.contains(dependency) {
                return Err(format!(
                    "Task `{}` depends on missing task `{dependency}`.",
                    task.id
                ));
            }
        }
    }
    let deps_by_id: HashMap<String, Vec<String>> = tasks
        .iter()
        .map(|task| (task.id.clone(), task.dependencies.clone()))
        .collect();
    if let Some(cycle) = first_dependency_cycle(&deps_by_id) {
        return Err(format!(
            "Task dependencies form a cycle: {}.",
            cycle.join(" → ")
        ));
    }

    let mission = MissionSpec {
        schema_version: MISSION_SCHEMA_VERSION,
        id: mission_id.clone(),
        title,
        intent: input.intent.trim().to_string(),
        mode: input.mode,
        task_ids: tasks.iter().map(|task| task.id.clone()).collect(),
        coordinator_run_id,
        created_ms: now,
        updated_ms: now,
    };

    std::fs::create_dir_all(dir.join("tasks"))
        .map_err(|e| format!("Unable to create Mission directory: {e}"))?;
    crate::durable::write_atomic(
        &dir.join("mission.md"),
        render_mission_markdown(&mission)?.as_bytes(),
    )
    .map_err(|e| format!("Unable to write mission.md: {e}"))?;
    for task in &tasks {
        crate::durable::write_atomic(
            &task_path(&dir, &task.id)?,
            render_task_markdown(task)?.as_bytes(),
        )
        .map_err(|e| format!("Unable to write task `{}`: {e}", task.id))?;
    }
    crate::durable::write_atomic(&events_path(&dir), b"")
        .map_err(|e| format!("Unable to create Mission event log: {e}"))?;
    append_event(&dir, &mission_id, MissionEvent::MissionCreated)?;
    for task in &tasks {
        append_event(
            &dir,
            &mission_id,
            MissionEvent::TaskCreated {
                task_id: task.id.clone(),
            },
        )?;
    }
    load_bundle_from_dir(&dir)
}

#[tauri::command]
pub async fn mission_create(
    app: tauri::AppHandle,
    workspace_root: String,
    input: CreateMissionInput,
) -> Result<DurableMissionBundle, String> {
    // Creation is a directory, a Markdown file per task and the event log —
    // real disk work, so it belongs on the blocking pool with the store's
    // write gate taken inside the closure (the supervisor's Complete branch
    // already proves the gate is holdable there).
    crate::blocking::run(move || {
        let state = app.state::<MissionStoreState>();
        let _guard = state
            .write_gate
            .lock()
            .map_err(|_| "Mission store is unavailable.".to_string())?;
        do_create(&workspace_root, input)
    })
    .await
}

#[tauri::command]
pub async fn mission_list(app: tauri::AppHandle, workspace_root: String) -> Result<Vec<DurableMissionBundle>, String> {
    // One Markdown + events read per Mission, on the board's tick — off the
    // main thread (blocking.rs).
    crate::blocking::run(move || {
        let state = app.state::<MissionStoreState>();
        let _guard = state.write_gate.lock().map_err(|_| "Mission store is unavailable.")?;
        let mut bundles = list_missions(&workspace_root)?;
        let runs_dir = app_runs_dir(&app)?;
        for bundle in &mut bundles {
            if bundle.report.is_none() && matches!(bundle.events.last().map(|line| &line.event), Some(MissionEvent::MissionCompleted)) {
                let dir = mission_dir(&workspace_root, &bundle.mission.id, true)?;
                finalize_mission_report(&dir, bundle, &runs_dir)?;
                bundle.report = read_mission_report(&dir)?;
            }
        }
        Ok(bundles)
    }).await
}

/// List only the missions owned by a specific coordinator run. The AiPanel
/// polled `mission_list` every 1.5 s to find its own missions — reading every
/// mission's full bundle (mission.md + tasks + events + report) from disk and
/// transferring them all across IPC, just to filter on the frontend.
///
/// This command reads only `mission.md` per directory to check the
/// `coordinatorRunId`, then loads full bundles exclusively for matches.
#[tauri::command]
pub async fn mission_list_for_coordinator(
    app: tauri::AppHandle,
    workspace_root: String,
    coordinator_run_id: String,
) -> Result<Vec<DurableMissionBundle>, String> {
    crate::blocking::run(move || {
        let state = app.state::<MissionStoreState>();
        let _guard = state.write_gate.lock().map_err(|_| "Mission store is unavailable.")?;
        let root = missions_root(&workspace_root)?;
        let runs_dir = app_runs_dir(&app)?;
        let mut bundles = Vec::new();
        let Ok(entries) = std::fs::read_dir(&root) else {
            return Ok(bundles);
        };
        for entry in entries.flatten() {
            if !entry.file_type().map(|k| k.is_dir()).unwrap_or(false) {
                continue;
            }
            let dir = entry.path();
            // Read only mission.md to check ownership before loading the
            // full bundle (tasks, events, report).
            let Ok(mission_text) = std::fs::read_to_string(dir.join("mission.md")) else {
                continue;
            };
            let Ok(mission) = parse_mission_markdown(&mission_text) else {
                continue;
            };
            if mission.coordinator_run_id.as_deref() != Some(coordinator_run_id.as_str()) {
                continue;
            }
            match load_bundle_from_dir(&dir) {
                Ok(mut bundle) => {
                    if bundle.report.is_none()
                        && matches!(bundle.events.last().map(|line| &line.event), Some(MissionEvent::MissionCompleted))
                    {
                        if let Ok(()) = finalize_mission_report(&dir, &mut bundle, &runs_dir) {
                            bundle.report = read_mission_report(&dir)?;
                        }
                    }
                    bundles.push(bundle);
                }
                Err(_) => continue,
            }
        }
        bundles.sort_by(|a, b| {
            let a_updated = a.events.last().map(|e| e.ts).unwrap_or(a.mission.updated_ms).max(a.mission.updated_ms);
            let b_updated = b.events.last().map(|e| e.ts).unwrap_or(b.mission.updated_ms).max(b.mission.updated_ms);
            b_updated.cmp(&a_updated)
        });
        Ok(bundles)
    }).await
}

/// Synchronous body of `mission_list` — the interface the tests use.
pub fn list_missions(workspace_root: &str) -> Result<Vec<DurableMissionBundle>, String> {
    let (mut bundles, unreadable) = scan_missions(&missions_root(workspace_root)?)?;
    // The board polls this list, so it logs; the operator hears about an
    // unreadable Mission once, from restart reconciliation's toast.
    for mission in unreadable {
        eprintln!(
            "klide: skipping unreadable Mission at {}: {}",
            mission.dir, mission.error
        );
    }
    bundles.sort_by(|a, b| {
        let a_updated = a
            .events
            .last()
            .map(|event| event.ts)
            .unwrap_or(a.mission.updated_ms)
            .max(a.mission.updated_ms);
        let b_updated = b
            .events
            .last()
            .map(|event| event.ts)
            .unwrap_or(b.mission.updated_ms)
            .max(b.mission.updated_ms);
        b_updated.cmp(&a_updated)
    });
    Ok(bundles)
}

/// Every Mission directory under `root`: the ones that load, and the ones that
/// do not. A Mission that will not load is set aside so one bad directory
/// cannot blank the whole board or stop recovery of the others — but it is
/// returned, never dropped (see [`UnreadableMission`]).
fn scan_missions(
    root: &Path,
) -> Result<(Vec<DurableMissionBundle>, Vec<UnreadableMission>), String> {
    let mut bundles = Vec::new();
    let mut unreadable = Vec::new();
    for entry in std::fs::read_dir(root).map_err(|e| format!("Unable to list Missions: {e}"))? {
        let entry = entry.map_err(|e| format!("Unable to read Mission entry: {e}"))?;
        if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            continue;
        }
        match load_bundle_from_dir(&entry.path()) {
            Ok(bundle) => bundles.push(bundle),
            Err(error) => unreadable.push(UnreadableMission {
                dir: entry.path().to_string_lossy().to_string(),
                error,
            }),
        }
    }
    Ok((bundles, unreadable))
}

#[tauri::command]
pub async fn mission_save_task(
    app: tauri::AppHandle,
    workspace_root: String,
    mission_id: String,
    input: SaveMissionTaskInput,
) -> Result<DurableMissionBundle, String> {
    // Task edits rewrite two Markdown files and append an event — disk work
    // under the write gate, off the main thread (blocking.rs).
    crate::blocking::run(move || {
        let state = app.state::<MissionStoreState>();
        do_save_task(&state, &workspace_root, &mission_id, input)
    })
    .await
}

fn do_save_task(
    state: &MissionStoreState,
    workspace_root: &str,
    mission_id: &str,
    input: SaveMissionTaskInput,
) -> Result<DurableMissionBundle, String> {
    let _guard = state
        .write_gate
        .lock()
        .map_err(|_| "Mission store is unavailable.".to_string())?;
    validate_id(&input.id, "task")?;
    let dir = mission_dir(workspace_root, mission_id, true)?;
    let mut bundle = load_bundle_from_dir(&dir)?;
    if fold_runtime(&bundle).approved {
        return Err(
            "This Mission plan is approved. Editing a running plan requires a revision event (lands in a later slice)."
                .to_string(),
        );
    }
    let existing = bundle
        .tasks
        .iter()
        .find(|task| task.id == input.id)
        .cloned()
        .ok_or_else(|| format!("Unknown Mission task `{}`.", input.id))?;
    let ids = bundle
        .tasks
        .iter()
        .map(|task| task.id.as_str())
        .collect::<HashSet<_>>();
    for dependency in &input.dependencies {
        if !ids.contains(dependency.as_str()) {
            return Err(format!(
                "Task `{}` depends on missing task `{dependency}`.",
                input.id
            ));
        }
        if dependency == &input.id {
            return Err("A task cannot depend on itself.".to_string());
        }
    }
    let deps_by_id: HashMap<String, Vec<String>> = bundle
        .tasks
        .iter()
        .map(|task| {
            let dependencies = if task.id == input.id {
                input.dependencies.clone()
            } else {
                task.dependencies.clone()
            };
            (task.id.clone(), dependencies)
        })
        .collect();
    if let Some(cycle) = first_dependency_cycle(&deps_by_id) {
        return Err(format!(
            "Task dependencies form a cycle: {}.",
            cycle.join(" → ")
        ));
    }
    let now = now_ms();
    let updated = MissionTaskSpec {
        schema_version: MISSION_SCHEMA_VERSION,
        id: input.id.clone(),
        mission_id: mission_id.to_string(),
        title: clean_title(&input.title, "Task")?,
        body_markdown: input.body_markdown,
        phase: input.phase,
        mode: input.mode,
        risk: input.risk,
        writes_files: input.writes_files,
        dependencies: input.dependencies,
        acceptance_criteria: input.acceptance_criteria,
        needs_repo_wide_context: input.needs_repo_wide_context,
        needs_strong_reasoning: input.needs_strong_reasoning,
        needs_delegate_cli: input.needs_delegate_cli,
        needs_visual_review: input.needs_visual_review,
        dispatch: existing.dispatch,
        created_ms: existing.created_ms,
        updated_ms: now,
    };
    crate::durable::write_atomic(
        &task_path(&dir, &updated.id)?,
        render_task_markdown(&updated)?.as_bytes(),
    )
    .map_err(|e| format!("Unable to update task `{}`: {e}", updated.id))?;
    bundle.mission.updated_ms = now;
    crate::durable::write_atomic(
        &dir.join("mission.md"),
        render_mission_markdown(&bundle.mission)?.as_bytes(),
    )
    .map_err(|e| format!("Unable to update mission.md: {e}"))?;
    append_event(
        &dir,
        mission_id,
        MissionEvent::TaskUpdated {
            task_id: updated.id,
        },
    )?;
    load_bundle_from_dir(&dir)
}

fn snapshot_approval(
    dir: &Path,
    bundle: &DurableMissionBundle,
    input: MissionApprovalInput,
) -> Result<(), String> {
    let mut by_task = HashMap::new();
    for route in input.tasks {
        validate_id(&route.task_id, "task")?;
        if by_task.insert(route.task_id.clone(), route).is_some() {
            return Err("A task has more than one execution snapshot.".to_string());
        }
    }
    if let Some(unknown) = by_task
        .keys()
        .find(|task_id| !bundle.tasks.iter().any(|task| &task.id == *task_id))
    {
        return Err(format!(
            "Execution snapshot contains unknown task `{unknown}`."
        ));
    }
    let mut updates = Vec::new();
    for task in &bundle.tasks {
        let route = by_task.remove(&task.id);
        if task.dispatch.is_some() {
            continue;
        }
        let route =
            route.ok_or_else(|| format!("Task `{}` has no execution snapshot.", task.id))?;
        if route.provider.trim().is_empty() || route.model.trim().is_empty() {
            return Err(format!(
                "Task `{}` needs both a provider and model before approval.",
                task.id
            ));
        }
        let mut updated = task.clone();
        updated.dispatch = Some(MissionTaskDispatch {
            worker_kind: route.worker_kind,
            provider: route.provider.trim().to_string(),
            model: route.model.trim().to_string(),
            require_diff_review: route.require_diff_review,
            auto_approve_commands: route.auto_approve_commands,
        });
        updated.updated_ms = now_ms();
        updates.push(updated);
    }
    for updated in updates {
        crate::durable::write_atomic(
            &task_path(dir, &updated.id)?,
            render_task_markdown(&updated)?.as_bytes(),
        )
        .map_err(|e| format!("Unable to save task execution snapshot: {e}"))?;
        append_event(
            dir,
            &bundle.mission.id,
            MissionEvent::TaskUpdated {
                task_id: updated.id,
            },
        )?;
    }
    Ok(())
}

fn append_lifecycle_event(dir: &Path, mission_id: &str, event: MissionEvent) -> Result<(), String> {
    let prior = read_events(dir)?;
    let duplicate = matches!(
        (prior.last().map(|line| &line.event), &event),
        (
            Some(MissionEvent::MissionCompleted),
            MissionEvent::MissionCompleted
        ) | (
            Some(MissionEvent::MissionParked { .. }),
            MissionEvent::MissionParked { .. }
        )
    );
    if duplicate {
        return Ok(());
    }
    append_event(dir, mission_id, event)
}

fn record_dispatch_failure(
    app: &tauri::AppHandle,
    workspace_root: &str,
    mission_id: &str,
    task_id: &str,
    run_id: &str,
    message: &str,
) -> Result<(), String> {
    let state = app.state::<MissionStoreState>();
    let _guard = state
        .write_gate
        .lock()
        .map_err(|_| "Mission store is unavailable.".to_string())?;
    let dir = mission_dir(workspace_root, mission_id, true)?;
    append_event(
        &dir,
        mission_id,
        MissionEvent::AttemptDispatchFailed {
            task_id: task_id.to_string(),
            run_id: run_id.to_string(),
            message: message.chars().take(500).collect(),
        },
    )
}

fn record_checkout(
    app: &tauri::AppHandle,
    workspace_root: &str,
    mission_id: &str,
    task_id: &str,
    run_id: &str,
    checkout: &isolation::AttemptCheckout,
) -> Result<(), String> {
    let state = app.state::<MissionStoreState>();
    let _guard = state
        .write_gate
        .lock()
        .map_err(|_| "Mission store is unavailable.".to_string())?;
    let dir = mission_dir(workspace_root, mission_id, true)?;
    append_event(
        &dir,
        mission_id,
        MissionEvent::AttemptCheckoutPrepared {
            task_id: task_id.to_string(),
            run_id: run_id.to_string(),
            path: checkout.path.clone(),
            branch: checkout.branch.clone(),
            mission_branch: checkout.mission_branch.clone(),
            base_commit: checkout.base_commit.clone(),
        },
    )
}

/// Before an acceptance is recorded, an isolated attempt's work moves onto
/// the Mission branch. When it cannot, the attempt is not accepted, and the
/// validation says why — acceptance never claims work the branch lacks.
fn integrate_accepted(
    dir: &Path,
    workspace_root: &str,
    mission_id: &str,
    bundle: &DurableMissionBundle,
    task_id: &str,
    run_id: &str,
    validation: &mut AgentValidationSummary,
) -> Result<bool, String> {
    let Some(checkout) = isolation::checkout_for(&bundle.events, run_id) else {
        return Ok(true);
    };
    let check = |status: &str, evidence: String| AgentValidationCheckSummary {
        id: "mission-integration".into(),
        label: format!("Integrated into {}", checkout.mission_branch),
        status: status.into(),
        required: true,
        evidence: Some(evidence),
    };
    match isolation::integrate(workspace_root, &checkout, run_id) {
        Ok(commit) => {
            validation.checks.push(check("passed", commit.clone()));
            append_event(
                dir,
                mission_id,
                MissionEvent::AttemptIntegrated {
                    task_id: task_id.to_string(),
                    run_id: run_id.to_string(),
                    mission_branch: checkout.mission_branch.clone(),
                    commit,
                },
            )?;
            Ok(true)
        }
        Err(error) => {
            validation.checks.push(check("failed", error.clone()));
            validation.status = "failed".into();
            validation.warnings.push(error);
            Ok(false)
        }
    }
}

async fn dispatch_task(
    app: &tauri::AppHandle,
    workspace_root: &str,
    mission_id: &str,
    task_id: &str,
) -> Result<(), String> {
    dispatch_task_for(app, workspace_root, mission_id, task_id, None).await.map(|_| ())
}

async fn dispatch_task_for(
    app: &tauri::AppHandle,
    workspace_root: &str,
    mission_id: &str,
    task_id: &str,
    coordinator: Option<&str>,
) -> Result<String, String> {
    let probe_root = workspace_root.to_string();
    let is_repo = crate::blocking::run_infallible(move || isolation::is_repository(&probe_root)).await;
    let (run_id, launch, parent_run_id, isolate, first_isolated) = {
        let state = app.state::<MissionStoreState>();
        let _guard = state
            .write_gate
            .lock()
            .map_err(|_| "Mission store is unavailable.".to_string())?;
        let dir = mission_dir(workspace_root, mission_id, true)?;
        let bundle = load_bundle_from_dir(&dir)?;
        let runtime = fold_runtime(&bundle);
        if coordinator.is_some() {
            if let Some(id) = orchestration::existing_attempt(&runtime, task_id)? {
                return Ok(id);
            }
        }
        // Readiness at the one place an attempt is attached, whoever asked:
        // the supervisor's decision was made under an earlier lock. Other
        // tasks may be running; this one may not.
        if !task_is_ready(&bundle, &runtime, task_id)? {
            return Err(format!(
                "Task `{task_id}` is not ready. Its plan must be approved and every dependency accepted."
            ));
        }
        let task = bundle
            .tasks
            .iter()
            .find(|task| task.id == task_id)
            .cloned()
            .ok_or_else(|| format!("Unknown Mission task `{task_id}`."))?;
        // The one-at-a-time rule for a local model, re-derived from the
        // journal here so no door (supervisor batch, operator, coordinator)
        // can start a second task beside it.
        if !has_room(&bundle, &runtime, &task, &[]) {
            return Err(local_busy(&task));
        }
        let attempt_run_id = run_id();
        append_event(
            &dir,
            mission_id,
            MissionEvent::AttemptAttached {
                task_id: task_id.to_string(),
                run_id: attempt_run_id.clone(),
            },
        )?;
        let launch = launch_for(workspace_root, &bundle, &task, &attempt_run_id);
        let parent = coordinator
            .map(str::to_string)
            .or_else(|| bundle.mission.coordinator_run_id.clone());
        (
            attempt_run_id,
            launch,
            parent,
            isolation::isolates(&bundle.events, is_repo),
            isolation::recorded_mission_branch(&bundle.events).is_none(),
        )
    };

    // Approval froze the provider and model; whether they can start is a
    // fact about this machine now. A definite no is a recorded dispatch
    // failure with its reason, not a spawn error further down.
    let launch = match launch {
        Ok(launch) => {
            let (provider, model) = match &launch {
                MissionLaunch::Harness(request) => (&request.provider, &request.model),
                MissionLaunch::Delegate { provider, model, .. } => (provider, model),
            };
            let readiness = crate::launch_readiness::check(provider, Some(model), Some(Path::new(workspace_root))).await;
            if readiness.blocks_dispatch() {
                Err(format!("{provider} cannot start: {}", readiness.reason))
            } else {
                Ok(launch)
            }
        }
        Err(error) => Err(error),
    };
    let launch = match launch {
        Ok(launch) => launch,
        Err(error) => {
            record_dispatch_failure(app, workspace_root, mission_id, task_id, &run_id, &error)?;
            return Err(error);
        }
    };
    // The attempt's own worktree, recorded before anything runs in it.
    let work_root = if isolate {
        match isolation::prepare(workspace_root, mission_id, task_id, &run_id, first_isolated).await {
            Ok(checkout) => {
                record_checkout(app, workspace_root, mission_id, task_id, &run_id, &checkout)?;
                Some(checkout.path)
            }
            Err(error) => {
                let error = format!("Could not make the attempt's worktree: {error}");
                record_dispatch_failure(app, workspace_root, mission_id, task_id, &run_id, &error)?;
                return Err(error);
            }
        }
    } else {
        None
    };
    let mission_root = work_root.as_ref().map(|_| workspace_root.to_string());
    let cwd = work_root.clone().unwrap_or_else(|| workspace_root.to_string());
    let result = match launch {
        MissionLaunch::Harness(mut request) => {
            request.parent_id = parent_run_id.clone();
            if let Some(path) = &work_root {
                request.workspace_root = Some(path.clone());
                if let Some(context) = request.context.as_mut() {
                    context.workspace_root = Some(path.clone());
                }
                request.mission_root = mission_root.clone();
            }
            let started = if request.parent_id.is_some() {
                crate::agent::start_subagent_run(app.clone(), request, None).await
            } else {
                // Legacy Missions authored before planning lineage was stored.
                crate::agent::start_background_run(app.clone(), request).await
            };
            match started {
                Err(error) => Err(error),
                Ok(_) => {
            // Approval and dispatch can overlap a policy change. Re-read the
            // policy under the same writer gate once the live handle exists,
            // so an attempt captured before the change does not keep it stale.
            let policy_app = app.clone();
            let policy_root = workspace_root.to_string();
            let policy_mission = mission_id.to_string();
            let policy_task = task_id.to_string();
            let policy_run = run_id.clone();
            crate::blocking::run(move || {
                let store = policy_app.state::<MissionStoreState>();
                let _guard = store.write_gate.lock().map_err(|_| "Mission store is unavailable.")?;
                let latest = load_bundle(&policy_root, &policy_mission)?;
                let route = latest.tasks.iter().find(|task| task.id == policy_task)
                    .and_then(|task| task.dispatch.as_ref()).ok_or("Mission task has no execution policy.")?;
                let agents = policy_app.state::<crate::agent::AgentSupervisorState>();
                let runs = agents.runs.lock().map_err(|_| "Agent state is unavailable.")?;
                if let Some(handle) = runs.get(&policy_run) {
                    crate::agent::apply_mission_run_policy(handle, route.require_diff_review, route.auto_approve_commands);
                }
                Ok(())
            }).await
                }
            }
        },
        MissionLaunch::Delegate {
            provider,
            model,
            prompt,
        } => crate::pty::delegate_pty_spawn(
            app.clone(),
            app.state::<crate::pty_host::SessionHost>(),
            app.state::<crate::delegate::status::DelegateStatusState>(),
            run_id.clone(),
            provider,
            Some(cwd),
            Some(prompt),
            Some(model),
            // Approval freezes worker kind, provider and model into the task
            // Markdown; a reasoning effort is not part of that frozen spec, so
            // a Mission attempt runs at the CLI's own configured level.
            None,
            None,
            parent_run_id,
            Some(mission_id.to_string()),
            Some(task_id.to_string()),
            Some(true),
            mission_root,
            None,
            None,
        ),
    };
    if let Err(error) = result {
        record_dispatch_failure(app, workspace_root, mission_id, task_id, &run_id, &error)?;
        return Err(error);
    }
    Ok(run_id)
}

/// Only a genuinely recorded dispatch failure parks the mission; a "not
/// ready" race must not. Returns whether it parked. Tasks already running keep
/// running: the park stops new dispatch, it does not cancel work.
async fn park_after_dispatch_failure(
    app: &tauri::AppHandle,
    workspace_root: &str,
    mission_id: &str,
    task_id: &str,
    error: String,
) -> Result<bool, String> {
    let app_handle = app.clone();
    let root = workspace_root.to_string();
    let id = mission_id.to_string();
    let failed_task = task_id.to_string();
    crate::blocking::run(move || {
        let state = app_handle.state::<MissionStoreState>();
        let _guard = state
            .write_gate
            .lock()
            .map_err(|_| "Mission store is unavailable.".to_string())?;
        let dir = mission_dir(&root, &id, true)?;
        let bundle = load_bundle_from_dir(&dir)?;
        if !dispatch_failure_should_park(&bundle, &failed_task) {
            return Ok(false);
        }
        append_lifecycle_event(
            &dir,
            &id,
            MissionEvent::MissionParked {
                reason: format!("Task `{failed_task}` could not start: {error}"),
            },
        )?;
        Ok(true)
    })
    .await
}

async fn drive_mission_inner(
    app: &tauri::AppHandle,
    workspace_root: &str,
    mission_id: &str,
) -> Result<(), String> {
    // The decision reads the bundle from disk under the write gate — blocking
    // work, so the whole block rides the blocking pool, matching the Complete
    // branch below.
    let decision = {
        let app_handle = app.clone();
        let root = workspace_root.to_string();
        let id = mission_id.to_string();
        crate::blocking::run(move || {
            let state = app_handle.state::<MissionStoreState>();
            let _guard = state
                .write_gate
                .lock()
                .map_err(|_| "Mission store is unavailable.".to_string())?;
            // Taken, not peeked: a request is consumed by exactly one pass,
            // so a stale one cannot linger and fire after the operator moved
            // on.
            let requested = state
                .requested
                .lock()
                .map_err(|_| "Mission supervisor is unavailable.".to_string())?
                .remove(&mission_key(&root, &id));
            let bundle = load_bundle(&root, &id)?;
            supervisor_decision(&bundle, &fold_runtime(&bundle), requested.as_deref())
        })
        .await?
    };
    match decision {
        SupervisorDecision::Wait => Ok(()),
        SupervisorDecision::Dispatch(task_ids) => {
            // One after another: each attach and worktree is recorded before
            // the next reads the journal, so the first creates the Mission
            // branch and the rest fork from it. The Runs themselves overlap.
            for task_id in task_ids {
                if let Err(error) = dispatch_task(app, workspace_root, mission_id, &task_id).await {
                    // A recorded failure parks the Mission, and a parked
                    // Mission starts nothing more until the operator moves.
                    if park_after_dispatch_failure(app, workspace_root, mission_id, &task_id, error).await? {
                        break;
                    }
                }
            }
            Ok(())
        }
        SupervisorDecision::Complete => {
            let app = app.clone();
            let root = workspace_root.to_string();
            let id = mission_id.to_string();
            crate::blocking::run(move || {
                let state = app.state::<MissionStoreState>();
                let _guard = state.write_gate.lock().map_err(|_| "Mission store is unavailable.")?;
                let dir = mission_dir(&root, &id, true)?;
                let bundle = load_bundle_from_dir(&dir)?;
                finalize_mission_report(&dir, &bundle, &app_runs_dir(&app)?)?;
                append_lifecycle_event(&dir, &id, MissionEvent::MissionCompleted)
            }).await
        }
        SupervisorDecision::Park(reason) => {
            let app_handle = app.clone();
            let root = workspace_root.to_string();
            let id = mission_id.to_string();
            crate::blocking::run(move || {
                let state = app_handle.state::<MissionStoreState>();
                let _guard = state
                    .write_gate
                    .lock()
                    .map_err(|_| "Mission store is unavailable.".to_string())?;
                let dir = mission_dir(&root, &id, true)?;
                append_lifecycle_event(&dir, &id, MissionEvent::MissionParked { reason })
            })
            .await
        }
    }
}

/// The per-Mission key of the supervisor's in-memory slots. Callers reach the
/// supervisor with the root in different string forms — the raw frontend
/// string (approve / request / validation writeback) or the already-canonical
/// form (restart reconcile). Key on the canonical root so those forms can't
/// split into two concurrently-driving loops, which would make the loser's
/// dispatch see "not ready" and spuriously park a mission that is in fact
/// running normally.
fn mission_key(workspace_root: &str, mission_id: &str) -> String {
    let canonical_root = Workspace::new(workspace_root)
        .map(|workspace| workspace.root().to_string_lossy().to_string())
        .unwrap_or_else(|_| workspace_root.to_string());
    format!("{canonical_root}\0{mission_id}")
}

pub(crate) async fn drive_mission(
    app: tauri::AppHandle,
    workspace_root: String,
    mission_id: String,
) -> Result<(), String> {
    // Single-flight per (workspace, mission).
    let key = mission_key(&workspace_root, &mission_id);
    {
        let state = app.state::<MissionStoreState>();
        let mut driving = state
            .driving
            .lock()
            .map_err(|_| "Mission supervisor is unavailable.".to_string())?;
        if let Some(pending) = driving.get_mut(&key) {
            *pending = true;
            return Ok(());
        }
        driving.insert(key.clone(), false);
    }

    loop {
        let result = drive_mission_inner(&app, &workspace_root, &mission_id).await;
        let rerun = {
            let state = app.state::<MissionStoreState>();
            let mut driving = state
                .driving
                .lock()
                .map_err(|_| "Mission supervisor is unavailable.".to_string())?;
            if result.is_ok() && driving.get(&key).copied() == Some(true) {
                driving.insert(key.clone(), false);
                true
            } else {
                driving.remove(&key);
                false
            }
        };
        if !rerun {
            return result;
        }
    }
}

#[tauri::command]
pub async fn mission_approve(
    app: tauri::AppHandle,
    workspace_root: String,
    mission_id: String,
    input: MissionApprovalInput,
) -> Result<DurableMissionBundle, String> {
    let auto_start = input.auto_start;
    // Approval snapshots the plan and appends the event — several reads and
    // writes under the store's write gate, so the body runs on the blocking
    // pool with the gate taken inside the closure, like every other Mission
    // write (ADR-0002).
    crate::blocking::run({
        let app = app.clone();
        let workspace_root = workspace_root.clone();
        let mission_id = mission_id.clone();
        move || {
            let state = app.state::<MissionStoreState>();
            let _guard = state
                .write_gate
                .lock()
                .map_err(|_| "Mission store is unavailable.".to_string())?;
            let dir = mission_dir(&workspace_root, &mission_id, true)?;
            let bundle = load_bundle_from_dir(&dir)?;
            snapshot_approval(&dir, &bundle, input)?;
            let refreshed = load_bundle_from_dir(&dir)?;
            if !fold_runtime(&refreshed).approved {
                append_event(&dir, &mission_id, MissionEvent::PlanApproved)?;
            }
            Ok(())
        }
    })
    .await?;
    if auto_start {
        drive_mission(app, workspace_root.clone(), mission_id.clone()).await?;
    }
    // The bundle as it stands now that the supervisor may have dispatched.
    crate::blocking::run(move || load_bundle(&workspace_root, &mission_id)).await
}

/// Change only the operator's execution policy, preserving every task's route
/// and authored contract. Future attempts read the durable snapshot; active
/// native attempts receive an explicit override and any newly auto-approved
/// edit/command pause is released through its existing decision channel.
#[tauri::command]
pub async fn mission_set_policy(
    app: tauri::AppHandle,
    workspace_root: String,
    mission_id: String,
    require_diff_review: bool,
    auto_approve_commands: bool,
) -> Result<DurableMissionBundle, String> {
    crate::blocking::run(move || {
        let state = app.state::<MissionStoreState>();
        let _guard = state.write_gate.lock().map_err(|_| "Mission store is unavailable.")?;
        let dir = mission_dir(&workspace_root, &mission_id, true)?;
        let bundle = load_bundle_from_dir(&dir)?;
        let runtime = fold_runtime(&bundle);
        if !runtime.approved { return Err("Approve the plan before changing a running Mission's policy.".to_string()); }
        for task in &bundle.tasks {
            let mut updated = task.clone();
            let dispatch = updated.dispatch.as_mut().ok_or("Task has no approved route.")?;
            dispatch.require_diff_review = require_diff_review;
            dispatch.auto_approve_commands = auto_approve_commands;
            updated.updated_ms = now_ms();
            crate::durable::write_atomic(&task_path(&dir, &task.id)?, render_task_markdown(&updated)?.as_bytes()).map_err(|error| error.to_string())?;
            append_event(&dir, &mission_id, MissionEvent::TaskUpdated { task_id: task.id.clone() })?;
        }
        let agents = app.state::<crate::agent::AgentSupervisorState>();
        let runs = agents.runs.lock().map_err(|_| "Agent state is unavailable.")?;
        for run_id in runtime.tasks.values().flat_map(|task| task.active.iter()) {
            if let Some(handle) = runs.get(run_id) {
                crate::agent::apply_mission_run_policy(handle, require_diff_review, auto_approve_commands);
            }
        }
        load_bundle_from_dir(&dir)
    }).await
}

/// The operator's "run this task". It does not dispatch: it checks the gate
/// under the writer lock, leaves a request for the supervisor and wakes it, so
/// the supervisor stays the only thing that decides what runs (ADR-0002). A
/// wake-up that lands while the supervisor is mid-pass is coalesced into its
/// next pass, which takes the request.
#[tauri::command]
pub async fn mission_request_task(
    app: tauri::AppHandle,
    workspace_root: String,
    mission_id: String,
    task_id: String,
) -> Result<DurableMissionBundle, String> {
    // The gate check reads the bundle from disk; keep it under the write
    // gate, but do the reading on the blocking pool rather than the runtime.
    crate::blocking::run({
        let app = app.clone();
        let workspace_root = workspace_root.clone();
        let mission_id = mission_id.clone();
        move || {
            let state = app.state::<MissionStoreState>();
            let _guard = state
                .write_gate
                .lock()
                .map_err(|_| "Mission store is unavailable.".to_string())?;
            let bundle = load_bundle(&workspace_root, &mission_id)?;
            operator_request_gate(&bundle, &fold_runtime(&bundle), &task_id)?;
            state
                .requested
                .lock()
                .map_err(|_| "Mission supervisor is unavailable.".to_string())?
                .insert(mission_key(&workspace_root, &mission_id), task_id);
            Ok(())
        }
    })
    .await?;
    drive_mission(app, workspace_root.clone(), mission_id.clone()).await?;
    crate::blocking::run(move || load_bundle(&workspace_root, &mission_id)).await
}

/// Called from the Delegate PTY exit sink. Settlement is durable evidence that
/// the one-shot CLI stopped; it deliberately moves the attempt to operator
/// review rather than accepting it or driving the next Task.
pub(crate) fn record_linked_delegate_attempt_settlement(
    app: &tauri::AppHandle,
    meta: &ScrollbackMeta,
) -> Result<(), String> {
    let Some(link) = meta.mission_link.as_ref() else {
        return Ok(());
    };
    let outcome = meta
        .exit_outcome
        .as_ref()
        .ok_or_else(|| "Delegate session ended without a durable exit outcome.".to_string())?;
    let state = app.state::<MissionStoreState>();
    let _guard = state
        .write_gate
        .lock()
        .map_err(|_| "Mission store is unavailable.".to_string())?;
    validate_run_id(&meta.session_id)?;
    let dir = mission_dir(&link.workspace_root, &link.mission_id, true)?;
    let bundle = load_bundle_from_dir(&dir)?;
    let runtime = fold_runtime(&bundle);
    let task = runtime
        .tasks
        .get(&link.task_id)
        .ok_or_else(|| format!("Unknown Mission task `{}`.", link.task_id))?;
    if !task
        .attempts
        .iter()
        .any(|run_id| run_id == &meta.session_id)
    {
        return Err(format!(
            "Delegate Run `{}` is not an attempt of task `{}`.",
            meta.session_id, link.task_id
        ));
    }
    let already_terminal = bundle.events.iter().any(|line| match &line.event {
        MissionEvent::AttemptSettled {
            task_id, run_id, ..
        }
        | MissionEvent::AttemptInterrupted {
            task_id, run_id, ..
        }
        | MissionEvent::AttemptValidationRecorded {
            task_id, run_id, ..
        } => task_id == &link.task_id && run_id == &meta.session_id,
        _ => false,
    });
    if already_terminal {
        return Ok(());
    }
    if outcome.stop_requested {
        append_event(
            &dir,
            &link.mission_id,
            MissionEvent::AttemptInterrupted {
                task_id: link.task_id.clone(),
                run_id: meta.session_id.clone(),
                reason: "The Delegate attempt was stopped before operator review.".to_string(),
            },
        )
    } else {
        append_event(
            &dir,
            &link.mission_id,
            MissionEvent::AttemptSettled {
                task_id: link.task_id.clone(),
                run_id: meta.session_id.clone(),
                exit_code: outcome.exit_code,
                signal: outcome.signal.clone(),
            },
        )
    }
}

fn delegate_review_validation(
    outcome: &PtyExitOutcome,
    accepted: bool,
    note: Option<&str>,
) -> AgentValidationSummary {
    let exit_label = if outcome.exit_code == 0 && outcome.signal.is_none() {
        "Delegate process exited successfully"
    } else {
        "Delegate process reported a non-success exit"
    };
    let mut warnings = Vec::new();
    if outcome.exit_code != 0 || outcome.signal.is_some() {
        warnings.push(format!(
            "Delegate exit code {}{}.",
            outcome.exit_code,
            outcome
                .signal
                .as_deref()
                .map(|signal| format!(" ({signal})"))
                .unwrap_or_default()
        ));
    }
    if let Some(note) = note.map(str::trim).filter(|note| !note.is_empty()) {
        warnings.push(note.chars().take(500).collect());
    }
    AgentValidationSummary {
        status: if accepted { "passed" } else { "failed" }.to_string(),
        checks: vec![
            AgentValidationCheckSummary {
                id: "delegate-exit".to_string(),
                label: exit_label.to_string(),
                status: if outcome.exit_code == 0 && outcome.signal.is_none() {
                    "passed"
                } else {
                    "failed"
                }
                .to_string(),
                // Exit is evidence, not acceptance: an operator may accept
                // useful work after a CLI returned non-zero.
                required: false,
                evidence: Some(format!("exit code {}", outcome.exit_code)),
            },
            AgentValidationCheckSummary {
                id: "operator-review".to_string(),
                label: "Operator reviewed Delegate output and workspace changes".to_string(),
                status: if accepted { "passed" } else { "failed" }.to_string(),
                required: true,
                evidence: note
                    .map(str::trim)
                    .filter(|note| !note.is_empty())
                    .map(|note| note.chars().take(500).collect()),
            },
        ],
        files_changed: 0,
        commands_run: 0,
        commands_failed: u32::from(outcome.exit_code != 0 || outcome.signal.is_some()),
        diff_reviews: 1,
        permissions_approved: 0,
        permissions_denied: 0,
        warnings,
    }
}

#[tauri::command]
pub async fn mission_review_attempt(
    app: tauri::AppHandle,
    workspace_root: String,
    mission_id: String,
    input: ReviewMissionAttemptInput,
) -> Result<DurableMissionBundle, String> {
    // Accepting may commit and move the Mission branch (isolation.rs): git
    // work, so it runs on the blocking door, under the same writer lock.
    let review_app = app.clone();
    let (root, id) = (workspace_root.clone(), mission_id.clone());
    let reviewed = crate::blocking::run(move || {
        let (workspace_root, mission_id) = (root, id);
        let state = review_app.state::<MissionStoreState>();
        let _guard = state
            .write_gate
            .lock()
            .map_err(|_| "Mission store is unavailable.".to_string())?;
        validate_run_id(&input.run_id)?;
        let dir = mission_dir(&workspace_root, &mission_id, true)?;
        let bundle = load_bundle_from_dir(&dir)?;
        if bundle.events.iter().any(|line| {
            matches!(
                &line.event,
                MissionEvent::AttemptValidationRecorded {
                    task_id,
                    run_id,
                    ..
                } if task_id == &input.task_id && run_id == &input.run_id
            )
        }) {
            return Ok(Some(bundle));
        }
        let outcome = bundle
            .events
            .iter()
            .rev()
            .find_map(|line| match &line.event {
                MissionEvent::AttemptSettled {
                    task_id,
                    run_id,
                    exit_code,
                    signal,
                } if task_id == &input.task_id && run_id == &input.run_id => Some(PtyExitOutcome {
                    exit_code: *exit_code,
                    signal: signal.clone(),
                    stop_requested: false,
                }),
                _ => None,
            })
            .ok_or_else(|| {
                format!(
                    "Delegate Run `{}` has not settled for operator review.",
                    input.run_id
                )
            })?;
        let mut validation = delegate_review_validation(&outcome, input.accepted, input.note.as_deref());
        let accepted = input.accepted
            && integrate_accepted(&dir, &workspace_root, &mission_id, &bundle, &input.task_id, &input.run_id, &mut validation)?;
        append_event(
            &dir,
            &mission_id,
            MissionEvent::AttemptValidationRecorded {
                task_id: input.task_id,
                run_id: input.run_id,
                accepted,
                validation,
            },
        )?;
        Ok(None)
    })
    .await?;
    if let Some(bundle) = reviewed {
        return Ok(bundle);
    }
    drive_mission(app, workspace_root.clone(), mission_id.clone()).await?;
    load_bundle(&workspace_root, &mission_id)
}

fn validate_attempt_from_runs_dir(
    runs_dir: &Path,
    workspace_root: &str,
    mission_id: &str,
    task_id: &str,
    run_id: &str,
) -> Result<DurableMissionBundle, String> {
    validate_run_id(&run_id)?;
    let dir = mission_dir(workspace_root, mission_id, true)?;
    let bundle = load_bundle_from_dir(&dir)?;
    let runtime = fold_runtime(&bundle);
    let task_runtime = runtime
        .tasks
        .get(task_id)
        .ok_or_else(|| format!("Unknown Mission task `{task_id}`."))?;
    if !task_runtime.attempts.iter().any(|id| id == run_id) {
        return Err(format!(
            "Run `{run_id}` is not an attempt of task `{task_id}`."
        ));
    }
    if bundle.events.iter().any(|line| {
        matches!(
            &line.event,
            MissionEvent::AttemptValidationRecorded {
                task_id: recorded_task,
                run_id: recorded_run,
                ..
            } if recorded_task == task_id && recorded_run == run_id
        )
    }) {
        return Ok(bundle);
    }

    let summary = read_summary(runs_dir, run_id)?;
    if !matches!(summary.status.as_str(), "done" | "error" | "cancelled") {
        return Err(format!("Run `{run_id}` has not settled yet."));
    }
    let mut validation = summary
        .validation
        .ok_or_else(|| format!("Run `{run_id}` has no Harness validation summary."))?;
    let accepted = validation_accepts(&summary.status, &validation)
        && integrate_accepted(&dir, workspace_root, mission_id, &bundle, task_id, run_id, &mut validation)?;
    append_event(
        &dir,
        mission_id,
        MissionEvent::AttemptValidationRecorded {
            task_id: task_id.to_string(),
            run_id: run_id.to_string(),
            accepted,
            validation,
        },
    )?;
    load_bundle_from_dir(&dir)
}

#[derive(Debug, PartialEq, Eq)]
enum AttemptRecoveryDecision {
    LeaveLive,
    ValidateTerminal,
    Interrupt(String),
}

fn attempt_recovery_decision(
    live_in_this_process: bool,
    summary_status: Option<&str>,
) -> AttemptRecoveryDecision {
    if live_in_this_process {
        return AttemptRecoveryDecision::LeaveLive;
    }
    match summary_status {
        Some("done" | "error" | "cancelled") => AttemptRecoveryDecision::ValidateTerminal,
        Some(status) => AttemptRecoveryDecision::Interrupt(format!(
            "Klide restarted while the Harness summary was `{status}`."
        )),
        None => AttemptRecoveryDecision::Interrupt(
            "Klide restarted before the Harness wrote a Run summary.".to_string(),
        ),
    }
}

/// Repair active Mission attempts from Harness evidence after a process
/// restart. A terminal summary is safe to validate. A missing/non-terminal
/// summary is ambiguous—edits may already have landed—so it becomes an
/// interrupted attempt and must never be replayed automatically.
fn reconcile_orphaned_attempts_from_runs_dir(
    runs_dir: &Path,
    workspace_root: &str,
    mission_id: &str,
    is_live: impl Fn(&str) -> bool,
) -> Result<usize, String> {
    let dir = mission_dir(workspace_root, mission_id, true)?;
    let bundle = load_bundle_from_dir(&dir)?;
    let runtime = fold_runtime(&bundle);
    let mut active = Vec::new();
    for task in &bundle.tasks {
        if task
            .dispatch
            .as_ref()
            .is_some_and(|dispatch| dispatch.worker_kind == MissionWorkerKind::Delegate)
        {
            continue;
        }
        let mut run_ids = runtime
            .tasks
            .get(&task.id)
            .map(|task| task.active.iter().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        run_ids.sort();
        active.extend(run_ids.into_iter().map(|run_id| (task.id.clone(), run_id)));
    }

    let mut repaired = 0;
    for (task_id, run_id) in active {
        let summary = read_summary(runs_dir, &run_id).ok();
        match attempt_recovery_decision(
            is_live(&run_id),
            summary.as_ref().map(|summary| summary.status.as_str()),
        ) {
            AttemptRecoveryDecision::LeaveLive => {}
            AttemptRecoveryDecision::ValidateTerminal => {
                if let Err(error) = validate_attempt_from_runs_dir(
                    runs_dir,
                    workspace_root,
                    mission_id,
                    &task_id,
                    &run_id,
                ) {
                    append_event(
                        &dir,
                        mission_id,
                        MissionEvent::AttemptInterrupted {
                            task_id,
                            run_id,
                            reason: format!(
                                "Klide found a terminal Run but could not recover its validation: {error}"
                            )
                            .chars()
                            .take(500)
                            .collect(),
                        },
                    )?;
                }
                repaired += 1;
            }
            AttemptRecoveryDecision::Interrupt(reason) => {
                append_event(
                    &dir,
                    mission_id,
                    MissionEvent::AttemptInterrupted {
                        task_id,
                        run_id,
                        reason,
                    },
                )?;
                repaired += 1;
            }
        }
    }
    Ok(repaired)
}

fn reconcile_delegate_attempts(
    app: &tauri::AppHandle,
    workspace_root: &str,
    mission_id: &str,
) -> Result<usize, String> {
    let dir = mission_dir(workspace_root, mission_id, true)?;
    let bundle = load_bundle_from_dir(&dir)?;
    let runtime = fold_runtime(&bundle);
    let mut active = Vec::new();
    for task in &bundle.tasks {
        if !task
            .dispatch
            .as_ref()
            .is_some_and(|dispatch| dispatch.worker_kind == MissionWorkerKind::Delegate)
        {
            continue;
        }
        let mut run_ids = runtime
            .tasks
            .get(&task.id)
            .map(|task| task.active.iter().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        run_ids.sort();
        active.extend(run_ids.into_iter().map(|run_id| (task.id.clone(), run_id)));
    }

    let mut repaired = 0;
    for (task_id, run_id) in active {
        match crate::pty::delegate_attempt_recovery(app, &run_id) {
            crate::pty::DelegateAttemptRecovery::Live => {}
            crate::pty::DelegateAttemptRecovery::Settled(outcome) if outcome.stop_requested => {
                append_event(
                    &dir,
                    mission_id,
                    MissionEvent::AttemptInterrupted {
                        task_id,
                        run_id,
                        reason: "The Delegate attempt was stopped before operator review."
                            .to_string(),
                    },
                )?;
                repaired += 1;
            }
            crate::pty::DelegateAttemptRecovery::Settled(outcome) => {
                append_event(
                    &dir,
                    mission_id,
                    MissionEvent::AttemptSettled {
                        task_id,
                        run_id,
                        exit_code: outcome.exit_code,
                        signal: outcome.signal,
                    },
                )?;
                repaired += 1;
            }
            crate::pty::DelegateAttemptRecovery::Missing => {
                append_event(
                    &dir,
                    mission_id,
                    MissionEvent::AttemptInterrupted {
                        task_id,
                        run_id,
                        reason:
                            "Klide restarted before the Delegate host recorded a process outcome."
                                .to_string(),
                    },
                )?;
                repaired += 1;
            }
        }
    }
    Ok(repaired)
}

fn mission_should_resume(bundle: &DurableMissionBundle) -> bool {
    let runtime = fold_runtime(bundle);
    runtime.approved
        && !matches!(
            bundle.events.last().map(|line| &line.event),
            Some(MissionEvent::MissionCompleted | MissionEvent::MissionParked { .. })
        )
}

/// Restart repair over one workspace's Missions, Tauri-free. Each Mission that
/// loads is repaired by `repair`; the ones that should be driven again are
/// returned with the ones that would not load or repair. One bad Mission is
/// reported, and never stops the others from resuming.
fn repair_workspace_missions(
    canonical_root: &str,
    mut repair: impl FnMut(&str) -> Result<(), String>,
) -> Result<(Vec<String>, Vec<UnreadableMission>), String> {
    let root = PathBuf::from(canonical_root).join(".klide/missions");
    if !root.is_dir() {
        return Ok((Vec::new(), Vec::new()));
    }
    let (bundles, mut unreadable) = scan_missions(&root)?;
    let mut resume_ids = Vec::new();
    for bundle in bundles {
        let id = bundle.mission.id;
        let repaired = repair(&id).and_then(|()| load_bundle(canonical_root, &id));
        match repaired {
            Ok(repaired) if mission_should_resume(&repaired) => resume_ids.push(id),
            Ok(_) => {}
            Err(error) => unreadable.push(UnreadableMission {
                dir: root.join(&id).to_string_lossy().to_string(),
                error,
            }),
        }
    }
    Ok((resume_ids, unreadable))
}

/// Called when the frontend activates/restores a workspace. The pass runs once
/// per canonical workspace per desktop launch, then gives every non-terminal
/// approved Mission one supervisor decision pass.
pub(crate) async fn reconcile_workspace(
    app: tauri::AppHandle,
    workspace_root: String,
) -> Result<(), String> {
    let workspace = Workspace::new(&workspace_root)?;
    let canonical_root = workspace.root().to_string_lossy().to_string();
    {
        let state = app.state::<MissionStoreState>();
        let mut reconciled = state
            .reconciled_workspaces
            .lock()
            .map_err(|_| "Mission recovery state is unavailable.".to_string())?;
        if !reconciled.insert(canonical_root.clone()) {
            return Ok(());
        }
    }

    let result = async {
        let (resume_ids, unreadable) = {
            let app = app.clone();
            let canonical_root = canonical_root.clone();
            // A whole-workspace scan plus transcript reads: off the async
            // workers (blocking.rs), still behind the one Mission writer.
            crate::blocking::run(move || {
                let runs_dir = app_runs_dir(&app)?;
                let state = app.state::<MissionStoreState>();
                let _guard = state
                    .write_gate
                    .lock()
                    .map_err(|_| "Mission store is unavailable.".to_string())?;
                repair_workspace_missions(&canonical_root, |mission_id| {
                    reconcile_orphaned_attempts_from_runs_dir(
                        &runs_dir,
                        &canonical_root,
                        mission_id,
                        |run_id| crate::agent::run_is_active(&app, run_id),
                    )?;
                    reconcile_delegate_attempts(&app, &canonical_root, mission_id)?;
                    Ok(())
                })
            })
            .await?
        };
        // `set_active_workspace` errors never reach the operator, so an
        // unreadable Mission is announced as an event the app toasts.
        if !unreadable.is_empty() {
            let _ = app.emit("missions:unreadable", &unreadable);
        }

        for mission_id in resume_ids {
            drive_mission(app.clone(), canonical_root.clone(), mission_id).await?;
        }
        Ok(())
    }
    .await;

    if result.is_err() {
        if let Ok(mut reconciled) = app
            .state::<MissionStoreState>()
            .reconciled_workspaces
            .lock()
        {
            reconciled.remove(&canonical_root);
        }
    }
    result
}

/// Called by the detached Rust Harness after a linked attempt settles. This is
/// the durable validation writer; a mounted UI may observe it but is not
/// required to make acceptance happen.
pub(crate) fn record_linked_attempt_validation(
    app: &tauri::AppHandle,
    workspace_root: &str,
    mission_id: &str,
    task_id: &str,
    run_id: &str,
) -> Result<(), String> {
    // Validation may integrate the attempt — commits and a branch move — so it
    // runs on a blocking thread, never the async worker that settled the Run.
    let (app, root, mission_id, task_id, run_id) =
        (app.clone(), workspace_root.to_string(), mission_id.to_string(), task_id.to_string(), run_id.to_string());
    tauri::async_runtime::spawn(async move {
        let validate_app = app.clone();
        let (validate_root, validate_mission) = (root.clone(), mission_id.clone());
        let validated = crate::blocking::run(move || {
            let state = validate_app.state::<MissionStoreState>();
            let _guard = state
                .write_gate
                .lock()
                .map_err(|_| "Mission store is unavailable.".to_string())?;
            let runs_dir = app_runs_dir(&validate_app)?;
            validate_attempt_from_runs_dir(&runs_dir, &validate_root, &validate_mission, &task_id, &run_id).map(|_| ())
        })
        .await;
        if let Err(error) = validated {
            eprintln!("mission attempt validation failed: {error}");
            return;
        }
        if let Err(error) = drive_mission(app, root, mission_id).await {
            eprintln!("mission supervisor could not continue: {error}");
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_workspace(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("klide-mission-test-{name}-{}", now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The `MissionEvent` variant names declared in this file, read from source
    /// so a new variant shows up here for free (same reasoning as
    /// `agent::types::tests::rust_event_types`).
    fn rust_mission_event_types() -> Vec<String> {
        let rs = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/missions.rs"),
        )
        .expect("read src/missions.rs");
        let start = rs
            .find("pub enum MissionEvent {")
            .expect("MissionEvent enum in this file");
        let body = &rs[start..];
        let end = body.find("\n}").expect("end of MissionEvent enum");
        body[..end]
            .lines()
            .filter_map(|line| {
                // Unit variants end in `,`, struct variants open with ` {`.
                let name = line.strip_prefix("    ")?;
                name.strip_suffix(" {").or_else(|| name.strip_suffix(','))
            })
            .filter(|name| {
                name.starts_with(|c: char| c.is_ascii_uppercase())
                    && name.chars().all(|c| c.is_ascii_alphanumeric())
            })
            .map(|variant| {
                let mut out = String::new();
                for (i, ch) in variant.char_indices() {
                    if ch.is_ascii_uppercase() {
                        if i != 0 {
                            out.push('_');
                        }
                        out.push(ch.to_ascii_lowercase());
                    } else {
                        out.push(ch);
                    }
                }
                out
            })
            .collect()
    }

    #[test]
    fn frontend_mirror_matches_mission_event_wire() {
        // ADR-0002 makes this event log the authority for what a Mission has
        // done, and TypeScript only projects it — but the projection's copy of
        // the vocabulary is hand-written. The projection switch is exhaustive,
        // so a variant *missing* from the mirror is a tsc error; this is the
        // other half, catching a variant added in Rust and never mirrored at
        // all. Same seam as `delegate::tests::frontend_delegate_ids_match_all`.
        let ts = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../src/agent/durableMissions.ts"),
        )
        .expect("read src/agent/durableMissions.ts");
        let marker = "export type DurableMissionEvent =";
        let start = ts.find(marker).expect("DurableMissionEvent in the mirror") + marker.len();
        let end = ts[start..]
            .find("\nexport ")
            .map(|i| start + i)
            .unwrap_or(ts.len());
        let union = &ts[start..end];

        let mut frontend: Vec<String> = union
            .match_indices("type: \"")
            .map(|(i, m)| {
                let rest = &union[i + m.len()..];
                rest[..rest.find('"').expect("closing quote")].to_string()
            })
            .collect();
        frontend.sort();
        frontend.dedup();

        let mut backend = rust_mission_event_types();
        backend.sort();

        assert_eq!(
            backend, frontend,
            "MissionEvent drifted between src-tauri/src/missions.rs and \
src/agent/durableMissions.ts — update both"
        );
    }

    #[test]
    fn mission_event_fields_reach_the_frontend_as_camel_case() {
        // The mirror declares `taskId` / `runId` / `exitCode`, which only holds
        // because of `rename_all_fields = "camelCase"` on the enum. Dropping
        // that attribute would leave both test suites green and break the app,
        // since the projection would read `undefined` for every id.
        let settled = MissionEvent::AttemptSettled {
            task_id: "t1".into(),
            run_id: "r1".into(),
            exit_code: 0,
            signal: None,
        };
        let v = serde_json::to_value(&settled).expect("serialize");
        assert_eq!(v["type"], "attempt_settled");
        assert_eq!(v["taskId"], "t1");
        assert_eq!(v["runId"], "r1");
        assert_eq!(v["exitCode"], 0);
        // `signal` is optional on the wire — the mirror declares `signal?`.
        assert!(v.get("signal").is_none(), "got: {v}");

        let parked = MissionEvent::MissionParked {
            reason: "operator".into(),
        };
        let v = serde_json::to_value(&parked).expect("serialize");
        assert_eq!(v["type"], "mission_parked");
        assert_eq!(v["reason"], "operator");

        // A unit variant carries nothing but its tag.
        let created = serde_json::to_value(MissionEvent::MissionCreated).expect("serialize");
        assert_eq!(created["type"], "mission_created");
    }

    #[test]
    fn validate_id_accepts_only_a_single_path_component() {
        // Mission and Task ids become directory and file names under
        // `.klide/missions/`, and they arrive from the frontend — so this is
        // the guard that keeps a crafted id from writing outside the workspace.
        // It was the only unverified traversal check in the module.
        for ok in ["m1", "mission-2026-07-29", "task_3", "..a", "a.."] {
            assert!(validate_id(ok, "mission").is_ok(), "should accept {ok:?}");
        }
        for bad in [
            "",
            "   ",
            "..",
            ".",
            "/",
            "/etc",
            "../secrets",
            "a/b",
            "a\\b",
            // A bare backslash is a legal filename character on Unix but a
            // separator on Windows, so it is rejected on both.
            "..\\secrets",
            "/absolute/path",
        ] {
            assert!(
                validate_id(bad, "mission").is_err(),
                "should reject {bad:?}"
            );
        }
        // The label reaches the user, so it names the thing they typed.
        assert_eq!(validate_id("../x", "task").unwrap_err(), "Invalid task id.");
    }

    fn sample_input() -> CreateMissionInput {
        CreateMissionInput {
            id: Some("mission-one".to_string()),
            title: "Ship the tracer bullet".to_string(),
            intent: "Persist, run, and accept two dependent tasks.".to_string(),
            mode: MissionMode::Goal,
            tasks: vec![
                CreateMissionTaskInput {
                    id: Some("inspect".to_string()),
                    title: "Inspect the seam".to_string(),
                    body_markdown: "Read the existing Harness evidence.".to_string(),
                    phase: MissionTaskPhase::Understand,
                    mode: MissionMode::Plan,
                    risk: MissionTaskRisk::Low,
                    writes_files: false,
                    dependencies: vec![],
                    acceptance_criteria: vec!["The seam is identified".to_string()],
                    needs_repo_wide_context: false,
                    needs_strong_reasoning: false,
                    needs_delegate_cli: false,
                    needs_visual_review: false,
                },
                CreateMissionTaskInput {
                    id: Some("implement".to_string()),
                    title: "Implement the seam".to_string(),
                    body_markdown: "Wire the durable path.".to_string(),
                    phase: MissionTaskPhase::Build,
                    mode: MissionMode::Goal,
                    risk: MissionTaskRisk::Medium,
                    writes_files: true,
                    dependencies: vec!["inspect".to_string()],
                    acceptance_criteria: vec!["Validation passes".to_string()],
                    needs_repo_wide_context: false,
                    needs_strong_reasoning: false,
                    needs_delegate_cli: false,
                    needs_visual_review: false,
                },
            ],
        }
    }

    fn skipped_validation() -> AgentValidationSummary {
        AgentValidationSummary {
            status: "skipped".to_string(),
            checks: vec![],
            files_changed: 0,
            commands_run: 0,
            commands_failed: 0,
            diff_reviews: 0,
            permissions_approved: 0,
            permissions_denied: 0,
            warnings: vec![],
        }
    }

    fn write_test_summary(
        runs_dir: &Path,
        workspace_root: &Path,
        run_id: &str,
        status: &str,
        validation_status: &str,
    ) {
        std::fs::create_dir_all(runs_dir).unwrap();
        let summary = serde_json::json!({
            "id": run_id,
            "path": runs_dir.join(format!("{run_id}.jsonl")).to_string_lossy(),
            "source": "klide",
            "title": "Recovered Mission attempt",
            "status": status,
            "provider": "mock",
            "model": "mock-model",
            "cwd": workspace_root.to_string_lossy(),
            "project": "test",
            "gitBranch": null,
            "createdMs": 1,
            "updatedMs": 2,
            "messageCount": 2,
            "inputTokens": 0,
            "outputTokens": 0,
            "filesTouched": 0,
            "validation": {
                "status": validation_status,
                "checks": [],
                "filesChanged": 0,
                "commandsRun": 0,
                "commandsFailed": 0,
                "diffReviews": 0,
                "permissionsApproved": 0,
                "permissionsDenied": 0,
                "warnings": []
            }
        });
        std::fs::write(
            runs_dir.join(format!("{run_id}.summary.json")),
            serde_json::to_string_pretty(&summary).unwrap(),
        )
        .unwrap();
    }

    fn deps(pairs: &[(&str, &[&str])]) -> HashMap<String, Vec<String>> {
        pairs
            .iter()
            .map(|(id, ds)| {
                (
                    id.to_string(),
                    ds.iter().map(|d| d.to_string()).collect::<Vec<_>>(),
                )
            })
            .collect()
    }

    #[test]
    fn cycle_detection_finds_direct_and_indirect_loops() {
        assert!(
            first_dependency_cycle(&deps(&[("a", &[]), ("b", &["a"]), ("c", &["b"])])).is_none()
        );
        // A missing dependency is not a cycle — the caller reports it instead.
        assert!(first_dependency_cycle(&deps(&[("a", &["ghost"])])).is_none());
        assert!(first_dependency_cycle(&deps(&[("a", &["b"]), ("b", &["a"])])).is_some());
        let three = first_dependency_cycle(&deps(&[("a", &["b"]), ("b", &["c"]), ("c", &["a"])]))
            .expect("a→b→c→a is a cycle");
        assert_eq!(three.first(), three.last());
    }

    // --- the event log is the authority (ADR-0002 invariant 8) --------------

    /// Create a real Mission and hand back its directory, so the event-log
    /// tests operate on a log Rust actually wrote.
    fn mission_dir_for(tag: &str) -> PathBuf {
        let root = temp_workspace(tag);
        do_create(root.to_str().unwrap(), sample_input()).unwrap();
        mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap()
    }

    #[test]
    fn read_events_accepts_a_log_rust_wrote_and_numbers_it_from_zero() {
        let dir = mission_dir_for("events-happy");
        let events = read_events(&dir).unwrap();
        // MissionCreated + one TaskCreated per task in sample_input().
        assert!(events.len() >= 2, "got {} events", events.len());
        assert_eq!(events[0].seq, 0);
        for (index, line) in events.iter().enumerate() {
            assert_eq!(line.seq, index as u64, "seq must be dense and monotonic");
            assert_eq!(line.mission_id, "mission-one");
            assert_eq!(line.schema_version, MISSION_SCHEMA_VERSION);
        }
    }

    #[test]
    fn read_events_refuses_a_truncated_last_line_instead_of_dropping_it() {
        // The regression this reader exists for. A non-atomic write used to be
        // able to leave a half-written final line; the old
        // `filter_map(…ok())` dropped it, so `append_event` then derived its
        // seq from the *previous* line and reused a number already on disk.
        let dir = mission_dir_for("events-truncated");
        let path = events_path(&dir);
        let mut text = std::fs::read_to_string(&path).unwrap();
        text.push_str(
            "{\"schemaVersion\":1,\"missionId\":\"mission-one\",\"seq\":9,\"ts\":1,\"eve",
        );
        std::fs::write(&path, text).unwrap();

        let err = read_events(&dir).unwrap_err();
        assert!(err.contains("corrupt"), "unexpected error: {err}");
        // And the append path refuses too, rather than minting a duplicate seq.
        let err = append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap_err();
        assert!(err.contains("corrupt"), "unexpected error: {err}");
    }

    #[test]
    fn read_events_refuses_a_non_increasing_seq() {
        let dir = mission_dir_for("events-seq");
        let path = events_path(&dir);
        let events = read_events(&dir).unwrap();
        let reused = events.last().unwrap().seq;
        let mut text = std::fs::read_to_string(&path).unwrap();
        text.push_str(&format!(
            "{{\"schemaVersion\":1,\"missionId\":\"mission-one\",\"seq\":{reused},\"ts\":1,\"event\":{{\"type\":\"plan_approved\"}}}}\n"
        ));
        std::fs::write(&path, text).unwrap();

        let err = read_events(&dir).unwrap_err();
        assert!(err.contains("sequence ordering"), "unexpected error: {err}");
    }

    #[test]
    fn read_events_refuses_a_log_from_a_newer_klide() {
        // Degrading to "this Mission has no events" would read as unapproved
        // with every task queued — worse than saying the log is too new.
        let dir = mission_dir_for("events-future");
        let path = events_path(&dir);
        let mut text = std::fs::read_to_string(&path).unwrap();
        let next = read_events(&dir).unwrap().last().unwrap().seq + 1;
        text.push_str(&format!(
            "{{\"schemaVersion\":99,\"missionId\":\"mission-one\",\"seq\":{next},\"ts\":1,\"event\":{{\"type\":\"plan_approved\"}}}}\n"
        ));
        std::fs::write(&path, text).unwrap();

        let err = read_events(&dir).unwrap_err();
        assert!(err.contains("newer Klide"), "unexpected error: {err}");
    }

    #[test]
    fn read_events_tolerates_blank_padding_lines() {
        let dir = mission_dir_for("events-blank");
        let path = events_path(&dir);
        let before = read_events(&dir).unwrap().len();
        let mut text = std::fs::read_to_string(&path).unwrap();
        text.push_str("\n   \n");
        std::fs::write(&path, text).unwrap();
        assert_eq!(read_events(&dir).unwrap().len(), before);
    }

    #[test]
    fn append_event_keeps_seq_dense_across_many_appends() {
        let dir = mission_dir_for("events-append");
        let start = read_events(&dir).unwrap().len() as u64;
        for _ in 0..5 {
            append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();
        }
        let events = read_events(&dir).unwrap();
        assert_eq!(events.len() as u64, start + 5);
        for (index, line) in events.iter().enumerate() {
            assert_eq!(line.seq, index as u64);
        }
    }

    #[test]
    fn mission_writes_leave_no_temp_files_for_the_listing_scan_to_trip_over() {
        let root = temp_workspace("no-temps");
        do_create(root.to_str().unwrap(), sample_input()).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();

        let mut stray = Vec::new();
        for entry in std::fs::read_dir(&dir).unwrap().flatten() {
            if crate::durable::is_tmp_path(&entry.path()) {
                stray.push(entry.path());
            }
        }
        for entry in std::fs::read_dir(dir.join("tasks")).unwrap().flatten() {
            if crate::durable::is_tmp_path(&entry.path()) {
                stray.push(entry.path());
            }
        }
        assert!(stray.is_empty(), "left temp files behind: {stray:?}");
        // And the Mission still lists cleanly.
        assert_eq!(
            list_missions(root.to_str().unwrap())
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn create_rejects_a_cyclic_plan() {
        let root = temp_workspace("create-cycle");
        let mut input = sample_input();
        // inspect now also depends on implement, and implement depends on inspect.
        input.tasks[0].dependencies = vec!["implement".to_string()];
        let err = do_create(root.to_str().unwrap(), input).unwrap_err();
        assert!(err.contains("cycle"), "unexpected error: {err}");
        assert!(!root.join(".klide/missions/mission-one").exists());
    }

    #[test]
    fn save_task_rejects_an_edit_that_introduces_a_cycle() {
        let root = temp_workspace("save-cycle");
        let store = MissionStoreState::default();
        do_create(root.to_str().unwrap(), sample_input()).unwrap();
        // implement already depends on inspect; making inspect depend on implement
        // would close the loop.
        let input = SaveMissionTaskInput {
            id: "inspect".to_string(),
            title: "Inspect the seam".to_string(),
            body_markdown: "Read the existing Harness evidence.".to_string(),
            phase: MissionTaskPhase::Understand,
            mode: MissionMode::Plan,
            risk: MissionTaskRisk::Low,
            writes_files: false,
            dependencies: vec!["implement".to_string()],
            acceptance_criteria: vec!["The seam is identified".to_string()],
            needs_repo_wide_context: false,
            needs_strong_reasoning: false,
            needs_delegate_cli: false,
            needs_visual_review: false,
        };
        let err = do_save_task(&store, root.to_str().unwrap(), "mission-one", input).unwrap_err();
        assert!(err.contains("cycle"), "unexpected error: {err}");
        // The on-disk task Markdown is untouched by the rejected edit.
        let bundle = load_bundle(root.to_str().unwrap(), "mission-one").unwrap();
        assert!(bundle.tasks[0].dependencies.is_empty());
    }

    #[test]
    fn persists_markdown_and_replays_events() {
        let root = temp_workspace("persist");
        let bundle = do_create(root.to_str().unwrap(), sample_input()).unwrap();
        assert_eq!(bundle.mission.id, "mission-one");
        assert_eq!(bundle.tasks.len(), 2);
        assert_eq!(bundle.events.len(), 3);
        assert!(root
            .join(".klide/missions/mission-one/tasks/inspect.md")
            .exists());

        let loaded = load_bundle(root.to_str().unwrap(), "mission-one").unwrap();
        assert_eq!(loaded.tasks[1].dependencies, vec!["inspect"]);
        assert_eq!(
            loaded.tasks[0].body_markdown,
            "Read the existing Harness evidence."
        );
    }

    #[test]
    fn downstream_is_ready_only_after_dependency_acceptance() {
        let root = temp_workspace("ready");
        do_create(root.to_str().unwrap(), sample_input()).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();

        let bundle = load_bundle_from_dir(&dir).unwrap();
        let runtime = fold_runtime(&bundle);
        assert!(task_is_ready(&bundle, &runtime, "inspect").unwrap());
        assert!(!task_is_ready(&bundle, &runtime, "implement").unwrap());

        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptAttached {
                task_id: "inspect".to_string(),
                run_id: "run-inspect".to_string(),
            },
        )
        .unwrap();
        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptValidationRecorded {
                task_id: "inspect".to_string(),
                run_id: "run-inspect".to_string(),
                accepted: true,
                validation: AgentValidationSummary {
                    status: "skipped".to_string(),
                    checks: vec![],
                    files_changed: 0,
                    commands_run: 0,
                    commands_failed: 0,
                    diff_reviews: 0,
                    permissions_approved: 0,
                    permissions_denied: 0,
                    warnings: vec![],
                },
            },
        )
        .unwrap();

        let bundle = load_bundle_from_dir(&dir).unwrap();
        let runtime = fold_runtime(&bundle);
        assert!(task_is_ready(&bundle, &runtime, "implement").unwrap());
    }

    #[test]
    fn task_and_attempt_are_distinct_and_retries_accumulate() {
        let root = temp_workspace("attempts");
        do_create(root.to_str().unwrap(), sample_input()).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();
        for id in ["run-a", "run-b"] {
            append_event(
                &dir,
                "mission-one",
                MissionEvent::AttemptAttached {
                    task_id: "inspect".to_string(),
                    run_id: id.to_string(),
                },
            )
            .unwrap();
            append_event(
                &dir,
                "mission-one",
                MissionEvent::AttemptDispatchFailed {
                    task_id: "inspect".to_string(),
                    run_id: id.to_string(),
                    message: "not started".to_string(),
                },
            )
            .unwrap();
        }
        let runtime = fold_runtime(&load_bundle_from_dir(&dir).unwrap());
        let task = runtime.tasks.get("inspect").unwrap();
        assert_eq!(task.attempts, vec!["run-a", "run-b"]);
        assert!(task.active.is_empty());
    }

    #[test]
    fn dispatch_race_does_not_park_but_a_recorded_failure_does() {
        let root = temp_workspace("dispatch-park");
        do_create(root.to_str().unwrap(), sample_input()).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();

        // Nothing recorded yet → a stray dispatch error can't justify a park.
        let bundle = load_bundle_from_dir(&dir).unwrap();
        assert!(!dispatch_failure_should_park(&bundle, "inspect"));

        // The dispatch race: another actor attached this task first, so our
        // dispatch returns "not ready" without recording anything. The mission
        // is running normally and must NOT be parked (regression: it was).
        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptAttached {
                task_id: "inspect".to_string(),
                run_id: "run-inspect".to_string(),
            },
        )
        .unwrap();
        let bundle = load_bundle_from_dir(&dir).unwrap();
        assert!(!dispatch_failure_should_park(&bundle, "inspect"));

        // A genuine, recorded dispatch failure for this task DOES park it.
        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptDispatchFailed {
                task_id: "inspect".to_string(),
                run_id: "run-inspect".to_string(),
                message: "harness offline".to_string(),
            },
        )
        .unwrap();
        let bundle = load_bundle_from_dir(&dir).unwrap();
        assert!(dispatch_failure_should_park(&bundle, "inspect"));
        // ...but not attributed to a different task than the failure recorded.
        assert!(!dispatch_failure_should_park(&bundle, "implement"));
    }

    /// `sample_input` with the dependency edge removed, so the two Tasks can
    /// compete for the Mission's one attempt slot.
    fn independent_input() -> CreateMissionInput {
        let mut input = sample_input();
        input.tasks[1].dependencies.clear();
        input
    }

    fn rejected(task_id: &str, run_id: &str) -> MissionEvent {
        MissionEvent::AttemptValidationRecorded {
            task_id: task_id.to_string(),
            run_id: run_id.to_string(),
            accepted: false,
            validation: AgentValidationSummary {
                status: "failed".to_string(),
                ..skipped_validation()
            },
        }
    }

    #[test]
    fn independent_tasks_start_together_and_a_busy_task_refuses_a_second_attempt() {
        let root = temp_workspace("request-busy");
        do_create(root.to_str().unwrap(), independent_input()).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();
        let bundle = load_bundle_from_dir(&dir).unwrap();
        assert_eq!(
            supervisor_decision(&bundle, &fold_runtime(&bundle), None).unwrap(),
            SupervisorDecision::Dispatch(vec!["inspect".to_string(), "implement".to_string()]),
            "two tasks with nothing between them start side by side"
        );
        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptAttached {
                task_id: "inspect".to_string(),
                run_id: "run-inspect".to_string(),
            },
        )
        .unwrap();

        let bundle = load_bundle_from_dir(&dir).unwrap();
        assert!(
            operator_request_gate(&bundle, &fold_runtime(&bundle), "implement").is_ok(),
            "another task may start beside a running one"
        );
        assert_eq!(
            supervisor_decision(&bundle, &fold_runtime(&bundle), None).unwrap(),
            SupervisorDecision::Dispatch(vec!["implement".to_string()])
        );
        let error = operator_request_gate(&bundle, &fold_runtime(&bundle), "inspect")
            .expect_err("one task never runs two attempts at once");
        assert!(error.contains("running or awaiting review"), "{error}");

        // Awaiting review holds the task as firmly as running does.
        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptSettled {
                task_id: "inspect".to_string(),
                run_id: "run-inspect".to_string(),
                exit_code: 0,
                signal: None,
            },
        )
        .unwrap();
        let bundle = load_bundle_from_dir(&dir).unwrap();
        assert!(operator_request_gate(&bundle, &fold_runtime(&bundle), "inspect").is_err());
    }

    #[test]
    fn supervisor_dispatches_an_explicitly_requested_rejected_task_and_only_then() {
        let root = temp_workspace("request-retry");
        do_create(root.to_str().unwrap(), sample_input()).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();
        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptAttached {
                task_id: "inspect".to_string(),
                run_id: "run-inspect".to_string(),
            },
        )
        .unwrap();
        append_event(&dir, "mission-one", rejected("inspect", "run-inspect")).unwrap();
        let bundle = load_bundle_from_dir(&dir).unwrap();
        let runtime = fold_runtime(&bundle);

        assert!(matches!(
            supervisor_decision(&bundle, &runtime, None).unwrap(),
            SupervisorDecision::Park(_)
        ));
        assert_eq!(
            supervisor_decision(&bundle, &runtime, Some("inspect")).unwrap(),
            SupervisorDecision::Dispatch(vec!["inspect".to_string()])
        );
        // A stale request (its dependency is not accepted) falls through to
        // the ordinary scan rather than erroring the supervisor.
        assert!(matches!(
            supervisor_decision(&bundle, &runtime, Some("implement")).unwrap(),
            SupervisorDecision::Park(_)
        ));
        assert!(matches!(
            supervisor_decision(&bundle, &runtime, Some("ghost")).unwrap(),
            SupervisorDecision::Park(_)
        ));
    }

    #[test]
    fn a_local_model_takes_one_task_at_a_time_and_a_hosted_one_takes_all() {
        let root = temp_workspace("local-room");
        do_create(root.to_str().unwrap(), independent_input()).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();
        let route = |provider: &str| MissionTaskDispatch {
            worker_kind: MissionWorkerKind::Harness,
            provider: provider.to_string(),
            model: "m".to_string(),
            require_diff_review: false,
            auto_approve_commands: false,
        };
        let mut bundle = load_bundle_from_dir(&dir).unwrap();
        for task in &mut bundle.tasks {
            task.dispatch = Some(route("ollama"));
        }
        assert_eq!(
            supervisor_decision(&bundle, &fold_runtime(&bundle), None).unwrap(),
            SupervisorDecision::Dispatch(vec!["inspect".to_string()]),
            "two tasks on one local model would share one machine's memory"
        );
        // With one of them running, a request for the other is refused out
        // loud, never taken and dropped.
        let mut running = bundle.clone();
        running.events.push(MissionEventLine {
            schema_version: 1,
            mission_id: "mission-one".into(),
            seq: 99,
            ts: 0,
            event: MissionEvent::AttemptAttached { task_id: "inspect".into(), run_id: "run-inspect".into() },
        });
        let error = operator_request_gate(&running, &fold_runtime(&running), "implement").unwrap_err();
        assert!(error.contains("one task at a time"), "{error}");
        assert_eq!(supervisor_decision(&running, &fold_runtime(&running), Some("implement")).unwrap(), SupervisorDecision::Wait);
        for task in &mut bundle.tasks {
            task.dispatch = Some(route("openrouter"));
        }
        assert_eq!(
            supervisor_decision(&bundle, &fold_runtime(&bundle), None).unwrap(),
            SupervisorDecision::Dispatch(vec!["inspect".to_string(), "implement".to_string()])
        );
    }

    #[test]
    fn work_in_flight_is_running_or_awaiting_review() {
        let mut runtime = FoldedMissionRuntime {
            approved: true,
            ..Default::default()
        };
        runtime.tasks.insert("tests".into(), FoldedTaskRuntime::default());
        assert!(!mission_in_flight(&runtime));
        runtime.tasks.get_mut("tests").unwrap().active.insert("worker".into());
        assert!(mission_in_flight(&runtime));
        let tests = runtime.tasks.get_mut("tests").unwrap();
        tests.active.clear();
        tests.reviewing.insert("worker".into());
        assert!(mission_in_flight(&runtime), "an attempt awaiting review is still in flight");
    }

    #[test]
    fn scan_reports_an_unreadable_mission_and_still_resumes_the_healthy_one() {
        let root = temp_workspace("scan-unreadable");
        let root_str = root.to_str().unwrap();
        do_create(root_str, sample_input()).unwrap();
        let dir = mission_dir(root_str, "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();
        let broken = root.join(".klide/missions/broken");
        std::fs::create_dir_all(&broken).unwrap();
        std::fs::write(broken.join("mission.md"), "not frontmatter").unwrap();

        let mut repaired = Vec::new();
        let (resume, unreadable) = repair_workspace_missions(root_str, |id| {
            repaired.push(id.to_string());
            Ok(())
        })
        .unwrap();
        assert_eq!(repaired, vec!["mission-one".to_string()]);
        assert_eq!(resume, vec!["mission-one".to_string()]);
        assert_eq!(unreadable.len(), 1);
        assert!(unreadable[0].dir.ends_with("broken"), "{:?}", unreadable[0]);

        // A repair that fails is reported beside the unreadable one, not raised.
        let (resume, unreadable) =
            repair_workspace_missions(root_str, |_| Err("summary unreadable".into())).unwrap();
        assert!(resume.is_empty());
        assert_eq!(unreadable.len(), 2);
        assert!(unreadable.iter().any(|m| m.error == "summary unreadable"));
    }

    #[test]
    fn operator_readiness_matches_the_shared_frontend_fixture() {
        #[derive(Deserialize)]
        struct Fixture {
            tasks: Vec<FixtureTask>,
            scenarios: Vec<Scenario>,
        }
        #[derive(Deserialize)]
        struct FixtureTask {
            id: String,
            dependencies: Vec<String>,
        }
        #[derive(Deserialize)]
        struct Scenario {
            name: String,
            events: Vec<MissionEvent>,
            requestable: Vec<String>,
        }
        let fixture: Fixture =
            serde_json::from_str(include_str!("../../src/agent/fixtures/missionReadiness.json"))
                .expect("parse the shared readiness fixture");
        let template = sample_input().tasks.remove(0);

        for (index, scenario) in fixture.scenarios.into_iter().enumerate() {
            let root = temp_workspace(&format!("readiness-{index}"));
            let mut input = sample_input();
            input.tasks = fixture
                .tasks
                .iter()
                .map(|task| CreateMissionTaskInput {
                    id: Some(task.id.clone()),
                    title: format!("Task {}", task.id),
                    dependencies: task.dependencies.clone(),
                    ..template.clone()
                })
                .collect();
            do_create(root.to_str().unwrap(), input).unwrap();
            let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
            for event in scenario.events {
                append_event(&dir, "mission-one", event).unwrap();
            }
            let bundle = load_bundle_from_dir(&dir).unwrap();
            let runtime = fold_runtime(&bundle);
            let requestable: Vec<String> = bundle
                .tasks
                .iter()
                .filter(|task| operator_request_gate(&bundle, &runtime, &task.id).is_ok())
                .map(|task| task.id.clone())
                .collect();
            assert_eq!(requestable, scenario.requestable, "{}", scenario.name);
        }
    }

    #[test]
    fn every_registered_mission_command_has_a_frontend_caller() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let lib = std::fs::read_to_string(root.join("src/lib.rs")).expect("read src/lib.rs");
        let wire = std::fs::read_to_string(root.join("../src/agent/durableMissions.ts"))
            .expect("read src/agent/durableMissions.ts");
        // Registration is what exposes a command, so read it off
        // `generate_handler![ … ]` rather than off the definitions. A
        // registered command nothing calls is a second, unreviewed door onto
        // the Mission writer.
        let start = lib.find("generate_handler!").expect("generate_handler! in lib.rs");
        // The list closes with `])`; a lone `]` can be a `#[cfg(...)]` on an entry.
        let end = lib[start..].find("])").expect("end of handler list") + start;
        let registered: Vec<&str> = lib[start..end]
            .split(|c: char| !(c.is_alphanumeric() || c == '_' || c == ':'))
            .filter_map(|token| token.strip_prefix("missions::"))
            .collect();
        assert!(
            registered.len() >= 5,
            "only found {} mission commands — the parse is wrong, not the code",
            registered.len()
        );
        let uncalled: Vec<&str> = registered
            .iter()
            .copied()
            .filter(|command| !wire.contains(&format!("\"{command}\"")))
            .collect();
        assert!(
            uncalled.is_empty(),
            "registered but never invoked from src/agent/durableMissions.ts: {uncalled:?} — \
             call it there or unregister it"
        );
    }

    #[test]
    fn supervisor_dispatches_one_task_waits_and_never_auto_retries_rejection() {
        let root = temp_workspace("supervisor-decision");
        do_create(root.to_str().unwrap(), sample_input()).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();

        let bundle = load_bundle_from_dir(&dir).unwrap();
        assert_eq!(
            supervisor_decision(&bundle, &fold_runtime(&bundle), None).unwrap(),
            SupervisorDecision::Dispatch(vec!["inspect".to_string()])
        );

        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptAttached {
                task_id: "inspect".to_string(),
                run_id: "run-inspect".to_string(),
            },
        )
        .unwrap();
        let bundle = load_bundle_from_dir(&dir).unwrap();
        assert_eq!(
            supervisor_decision(&bundle, &fold_runtime(&bundle), None).unwrap(),
            SupervisorDecision::Wait
        );

        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptValidationRecorded {
                task_id: "inspect".to_string(),
                run_id: "run-inspect".to_string(),
                accepted: false,
                validation: AgentValidationSummary {
                    status: "unverified".to_string(),
                    ..skipped_validation()
                },
            },
        )
        .unwrap();
        let bundle = load_bundle_from_dir(&dir).unwrap();
        assert!(matches!(
            supervisor_decision(&bundle, &fold_runtime(&bundle), None).unwrap(),
            SupervisorDecision::Park(_)
        ));
    }

    #[test]
    fn delegate_settlement_waits_for_operator_review_before_unlocking_dependencies() {
        let root = temp_workspace("delegate-review-gate");
        do_create(root.to_str().unwrap(), sample_input()).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();
        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptAttached {
                task_id: "inspect".to_string(),
                run_id: "delegate-inspect".to_string(),
            },
        )
        .unwrap();
        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptSettled {
                task_id: "inspect".to_string(),
                run_id: "delegate-inspect".to_string(),
                exit_code: 0,
                signal: None,
            },
        )
        .unwrap();

        let bundle = load_bundle_from_dir(&dir).unwrap();
        let runtime = fold_runtime(&bundle);
        assert!(runtime.tasks["inspect"].active.is_empty());
        assert!(runtime.tasks["inspect"]
            .reviewing
            .contains("delegate-inspect"));
        assert!(!task_is_ready(&bundle, &runtime, "inspect").unwrap());
        assert!(!task_is_ready(&bundle, &runtime, "implement").unwrap());
        assert_eq!(
            supervisor_decision(&bundle, &runtime, None).unwrap(),
            SupervisorDecision::Wait
        );

        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptValidationRecorded {
                task_id: "inspect".to_string(),
                run_id: "delegate-inspect".to_string(),
                accepted: true,
                validation: delegate_review_validation(
                    &PtyExitOutcome {
                        exit_code: 0,
                        signal: None,
                        stop_requested: false,
                    },
                    true,
                    None,
                ),
            },
        )
        .unwrap();
        let accepted = load_bundle_from_dir(&dir).unwrap();
        assert_eq!(
            supervisor_decision(&accepted, &fold_runtime(&accepted), None).unwrap(),
            SupervisorDecision::Dispatch(vec!["implement".to_string()])
        );
    }

    #[test]
    fn supervisor_advances_only_after_acceptance_and_completes() {
        let root = temp_workspace("supervisor-acceptance");
        do_create(root.to_str().unwrap(), sample_input()).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();
        for (task_id, run_id) in [("inspect", "run-inspect"), ("implement", "run-implement")] {
            append_event(
                &dir,
                "mission-one",
                MissionEvent::AttemptAttached {
                    task_id: task_id.to_string(),
                    run_id: run_id.to_string(),
                },
            )
            .unwrap();
            append_event(
                &dir,
                "mission-one",
                MissionEvent::AttemptValidationRecorded {
                    task_id: task_id.to_string(),
                    run_id: run_id.to_string(),
                    accepted: true,
                    validation: skipped_validation(),
                },
            )
            .unwrap();
            let bundle = load_bundle_from_dir(&dir).unwrap();
            let expected = if task_id == "inspect" {
                SupervisorDecision::Dispatch(vec!["implement".to_string()])
            } else {
                SupervisorDecision::Complete
            };
            assert_eq!(
                supervisor_decision(&bundle, &fold_runtime(&bundle), None).unwrap(),
                expected
            );
        }
    }

    #[test]
    fn restart_recovery_decision_never_interrupts_a_live_run() {
        assert_eq!(
            attempt_recovery_decision(true, Some("running")),
            AttemptRecoveryDecision::LeaveLive
        );
        assert_eq!(
            attempt_recovery_decision(false, Some("done")),
            AttemptRecoveryDecision::ValidateTerminal
        );
        assert!(matches!(
            attempt_recovery_decision(false, Some("waiting_for_diff")),
            AttemptRecoveryDecision::Interrupt(reason) if reason.contains("waiting_for_diff")
        ));
        assert!(matches!(
            attempt_recovery_decision(false, None),
            AttemptRecoveryDecision::Interrupt(reason) if reason.contains("before the Harness wrote")
        ));
    }

    #[test]
    fn restart_marks_an_orphan_interrupted_without_replaying_it() {
        let root = temp_workspace("restart-interrupted");
        do_create(root.to_str().unwrap(), sample_input()).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();
        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptAttached {
                task_id: "inspect".to_string(),
                run_id: "run-orphaned".to_string(),
            },
        )
        .unwrap();

        let runs_dir = root.join("runs");
        std::fs::create_dir_all(&runs_dir).unwrap();
        assert_eq!(
            reconcile_orphaned_attempts_from_runs_dir(
                &runs_dir,
                root.to_str().unwrap(),
                "mission-one",
                |_| false,
            )
            .unwrap(),
            1
        );
        let bundle = load_bundle_from_dir(&dir).unwrap();
        assert!(matches!(
            bundle.events.last().map(|line| &line.event),
            Some(MissionEvent::AttemptInterrupted { run_id, .. }) if run_id == "run-orphaned"
        ));
        let runtime = fold_runtime(&bundle);
        assert!(runtime.tasks["inspect"].active.is_empty());
        assert!(matches!(
            supervisor_decision(&bundle, &runtime, None).unwrap(),
            SupervisorDecision::Park(_)
        ));
        assert_eq!(
            reconcile_orphaned_attempts_from_runs_dir(
                &runs_dir,
                root.to_str().unwrap(),
                "mission-one",
                |_| false,
            )
            .unwrap(),
            0,
            "recovery is idempotent once the attempt is no longer active"
        );
    }

    #[test]
    fn restart_recovers_terminal_validation_and_unlocks_the_next_task() {
        let root = temp_workspace("restart-terminal");
        do_create(root.to_str().unwrap(), sample_input()).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();
        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptAttached {
                task_id: "inspect".to_string(),
                run_id: "run-finished-before-restart".to_string(),
            },
        )
        .unwrap();
        let runs_dir = root.join("runs");
        write_test_summary(
            &runs_dir,
            &root,
            "run-finished-before-restart",
            "done",
            "skipped",
        );

        assert_eq!(
            reconcile_orphaned_attempts_from_runs_dir(
                &runs_dir,
                root.to_str().unwrap(),
                "mission-one",
                |_| false,
            )
            .unwrap(),
            1
        );
        let bundle = load_bundle_from_dir(&dir).unwrap();
        let runtime = fold_runtime(&bundle);
        assert_eq!(
            runtime.tasks["inspect"].accepted_run_id.as_deref(),
            Some("run-finished-before-restart")
        );
        assert_eq!(
            supervisor_decision(&bundle, &runtime, None).unwrap(),
            SupervisorDecision::Dispatch(vec!["implement".to_string()])
        );
    }

    #[test]
    fn completed_report_uses_accepted_results_and_survives_restart_once() {
        use crate::agent::types::{AgentEvent, AgentContentBlock};
        let root = temp_workspace("completion-report");
        do_create_for_run(root.to_str().unwrap(), sample_input(), Some("planner".into())).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        let runs = root.join("runs");
        std::fs::create_dir_all(&runs).unwrap();
        let draft = load_bundle_from_dir(&dir).unwrap();
        assert!(finalize_mission_report(&dir, &draft, &runs).is_err());
        assert!(!dir.join("report.json").exists());
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();
        for (task, run, answer) in [("inspect", "accepted-inspect", "App name: klide"), ("implement", "accepted-implement", "Heading: # Klide")] {
            crate::agent::transcripts::append_event(&runs, run, 0, &AgentEvent::AssistantMessage {
                run_id: run.into(), message_id: "answer".into(),
                content: vec![AgentContentBlock::Text { text: answer.into() }],
                usage: None, timing: None, ts: 1,
            }).unwrap();
            append_event(&dir, "mission-one", MissionEvent::AttemptAttached { task_id: task.into(), run_id: run.into() }).unwrap();
            append_event(&dir, "mission-one", MissionEvent::AttemptValidationRecorded {
                task_id: task.into(), run_id: run.into(), accepted: true, validation: skipped_validation(),
            }).unwrap();
        }
        // A rejected retry must never replace the accepted result.
        append_event(&dir, "mission-one", MissionEvent::AttemptValidationRecorded {
            task_id: "inspect".into(), run_id: "rejected-run".into(), accepted: false, validation: skipped_validation(),
        }).unwrap();
        let bundle = load_bundle_from_dir(&dir).unwrap();
        assert_eq!(supervisor_decision(&bundle, &fold_runtime(&bundle), None).unwrap(), SupervisorDecision::Complete);
        finalize_mission_report(&dir, &bundle, &runs).unwrap();
        append_lifecycle_event(&dir, "mission-one", MissionEvent::MissionCompleted).unwrap();
        let reopened = load_bundle_from_dir(&dir).unwrap();
        let report = reopened.report.as_ref().unwrap();
        assert!(report.markdown.contains("App name: klide"));
        assert!(report.markdown.contains("Heading: # Klide"));
        assert!(report.markdown.contains("Verification: skipped"));
        assert!(!report.markdown.contains("rejected-run"));
        let bytes = std::fs::read(dir.join("report.json")).unwrap();
        finalize_mission_report(&dir, &reopened, &runs).unwrap();
        assert_eq!(std::fs::read(dir.join("report.json")).unwrap(), bytes);
    }

    #[test]
    fn legacy_mission_without_planning_lineage_still_loads() {
        let root = temp_workspace("legacy-lineage");
        let bundle = do_create(root.to_str().unwrap(), sample_input()).unwrap();
        let markdown = render_mission_markdown(&bundle.mission).unwrap();
        let legacy = markdown.lines().filter(|line| !line.starts_with("coordinatorRunId:"))
            .collect::<Vec<_>>().join("\n");
        let loaded = parse_mission_markdown(&legacy).unwrap();
        assert_eq!(loaded.coordinator_run_id, None);
        assert_eq!(loaded.task_ids, bundle.mission.task_ids);
    }

    #[test]
    fn approval_snapshot_persists_the_exact_execution_choice() {
        let root = temp_workspace("approval-snapshot");
        let bundle = do_create_for_run(root.to_str().unwrap(), sample_input(), Some("run-planner".into())).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        snapshot_approval(
            &dir,
            &bundle,
            MissionApprovalInput {
                auto_start: false,
                tasks: bundle
                    .tasks
                    .iter()
                    .map(|task| MissionTaskApprovalInput {
                        task_id: task.id.clone(),
                        worker_kind: MissionWorkerKind::Harness,
                        provider: "openai".to_string(),
                        model: "gpt-test".to_string(),
                        require_diff_review: true,
                        auto_approve_commands: true,
                    })
                    .collect(),
            },
        )
        .unwrap();

        let loaded = load_bundle_from_dir(&dir).unwrap();
        let dispatch = loaded.tasks[0].dispatch.as_ref().unwrap();
        assert_eq!(dispatch.worker_kind, MissionWorkerKind::Harness);
        assert_eq!(dispatch.provider, "openai");
        assert_eq!(dispatch.model, "gpt-test");
        assert!(dispatch.require_diff_review);
        assert!(dispatch.auto_approve_commands);
        let request = start_request_for(root.to_str().unwrap(), &loaded, &loaded.tasks[0], "policy-test").unwrap();
        assert_eq!(request.auto_approve_commands, Some(true));
        assert_eq!(loaded.mission.coordinator_run_id.as_deref(), Some("run-planner"));
        assert_eq!(request.parent_id.as_deref(), Some("run-planner"));
        assert_eq!(request.mission_id.as_deref(), Some("mission-one"));
        assert_eq!(request.mission_task_id.as_deref(), Some("inspect"));
        let markdown = std::fs::read_to_string(dir.join("tasks/inspect.md")).unwrap();
        assert!(markdown.contains("dispatch: {"));
    }

    #[test]
    fn validation_accepts_only_terminal_verified_runs() {
        let skipped = skipped_validation();
        assert!(validation_accepts("done", &skipped));
        assert!(!validation_accepts("running", &skipped));
        let mut unverified = skipped;
        unverified.status = "unverified".to_string();
        assert!(!validation_accepts("done", &unverified));
    }

    #[test]
    fn rust_records_harness_validation_as_mission_acceptance() {
        let root = temp_workspace("harness-acceptance");
        do_create(root.to_str().unwrap(), sample_input()).unwrap();
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();
        append_event(
            &dir,
            "mission-one",
            MissionEvent::AttemptAttached {
                task_id: "inspect".to_string(),
                run_id: "run-accepted".to_string(),
            },
        )
        .unwrap();

        let runs_dir = root.join("runs");
        std::fs::create_dir_all(&runs_dir).unwrap();
        let summary = serde_json::json!({
            "id": "run-accepted",
            "path": runs_dir.join("run-accepted.jsonl").to_string_lossy(),
            "source": "klide",
            "title": "Inspect",
            "status": "done",
            "provider": "mock",
            "model": "mock-model",
            "cwd": root.to_string_lossy(),
            "project": "test",
            "gitBranch": null,
            "createdMs": 1,
            "updatedMs": 2,
            "messageCount": 2,
            "inputTokens": 0,
            "outputTokens": 0,
            "filesTouched": 0,
            "validation": {
                "status": "skipped",
                "checks": [],
                "filesChanged": 0,
                "commandsRun": 0,
                "commandsFailed": 0,
                "diffReviews": 0,
                "permissionsApproved": 0,
                "permissionsDenied": 0,
                "warnings": []
            }
        });
        std::fs::write(
            runs_dir.join("run-accepted.summary.json"),
            serde_json::to_string_pretty(&summary).unwrap(),
        )
        .unwrap();

        let bundle = validate_attempt_from_runs_dir(
            &runs_dir,
            root.to_str().unwrap(),
            "mission-one",
            "inspect",
            "run-accepted",
        )
        .unwrap();
        let runtime = fold_runtime(&bundle);
        assert_eq!(
            runtime.tasks["inspect"].accepted_run_id.as_deref(),
            Some("run-accepted")
        );
        assert!(task_is_ready(&bundle, &runtime, "implement").unwrap());
    }

    fn git_repo_workspace(name: &str) -> PathBuf {
        let root = temp_workspace(name);
        let git = |args: &[&str]| {
            let ok = std::process::Command::new("git")
                .args(["-c", "user.name=t", "-c", "user.email=t@t"])
                .args(args)
                .current_dir(&root)
                .status()
                .unwrap()
                .success();
            assert!(ok, "git {args:?}");
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["config", "user.name", "t"]);
        git(&["config", "user.email", "t@t"]);
        std::fs::write(root.join("README.md"), "base\n").unwrap();
        git(&["add", "README.md"]);
        git(&["commit", "-qm", "base"]);
        root
    }

    fn write_done_summary(runs_dir: &Path, run_id: &str, cwd: &str) {
        std::fs::create_dir_all(runs_dir).unwrap();
        let summary = serde_json::json!({
            "id": run_id, "path": runs_dir.join(format!("{run_id}.jsonl")).to_string_lossy(),
            "source": "klide", "title": "Inspect", "status": "done", "provider": "mock",
            "model": "mock-model", "cwd": cwd, "project": "test", "gitBranch": null,
            "createdMs": 1, "updatedMs": 2, "messageCount": 2, "inputTokens": 0,
            "outputTokens": 0, "filesTouched": 0,
            "validation": { "status": "skipped", "checks": [], "filesChanged": 0, "commandsRun": 0,
                "commandsFailed": 0, "diffReviews": 0, "permissionsApproved": 0,
                "permissionsDenied": 0, "warnings": [] }
        });
        std::fs::write(runs_dir.join(format!("{run_id}.summary.json")), summary.to_string()).unwrap();
    }

    /// Attach an isolated attempt the way dispatch does: attached, then its
    /// worktree prepared and recorded.
    async fn attach_isolated(root: &Path, task_id: &str, run_id: &str) -> isolation::AttemptCheckout {
        let dir = mission_dir(root.to_str().unwrap(), "mission-one", true).unwrap();
        let bundle = load_bundle_from_dir(&dir).unwrap();
        assert!(isolation::isolates(&bundle.events, true));
        append_event(&dir, "mission-one", MissionEvent::AttemptAttached { task_id: task_id.into(), run_id: run_id.into() }).unwrap();
        let first = isolation::recorded_mission_branch(&bundle.events).is_none();
        let checkout = isolation::prepare(root.to_str().unwrap(), "mission-one", task_id, run_id, first).await.unwrap();
        append_event(&dir, "mission-one", MissionEvent::AttemptCheckoutPrepared {
            task_id: task_id.into(), run_id: run_id.into(), path: checkout.path.clone(),
            branch: checkout.branch.clone(), mission_branch: checkout.mission_branch.clone(),
            base_commit: checkout.base_commit.clone(),
        }).unwrap();
        checkout
    }

    #[tokio::test]
    async fn an_accepted_isolated_attempt_lands_on_the_mission_branch_not_the_checkout() {
        let root = git_repo_workspace("isolated-accept");
        let root_str = root.to_str().unwrap();
        do_create(root_str, sample_input()).unwrap();
        let dir = mission_dir(root_str, "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();

        let checkout = attach_isolated(&root, "inspect", "run-iso").await;
        std::fs::write(Path::new(&checkout.path).join("found.txt"), "found\n").unwrap();
        let runs_dir = root.join("runs");
        write_done_summary(&runs_dir, "run-iso", &checkout.path);

        let bundle = validate_attempt_from_runs_dir(&runs_dir, root_str, "mission-one", "inspect", "run-iso").unwrap();
        let runtime = fold_runtime(&bundle);
        assert_eq!(runtime.tasks["inspect"].accepted_run_id.as_deref(), Some("run-iso"));
        let integrated = bundle.events.iter().find_map(|line| match &line.event {
            MissionEvent::AttemptIntegrated { commit, mission_branch, .. } => Some((commit.clone(), mission_branch.clone())),
            _ => None,
        });
        let (commit, branch) = integrated.expect("an AttemptIntegrated event");
        assert_eq!(branch, "klide/mission-mission-one");
        let shown = crate::git::git_output(root_str, &["show", &format!("{commit}:found.txt")]).unwrap();
        assert_eq!(shown.trim(), "found");
        assert!(!root.join("found.txt").exists(), "the checkout is never written to");

        // The dependent task starts from the accepted commit.
        let next = attach_isolated(&root, "implement", "run-next").await;
        assert_eq!(next.base_commit, commit);
        assert!(Path::new(&next.path).join("found.txt").exists());
    }

    #[tokio::test]
    async fn an_attempt_that_cannot_integrate_is_not_accepted_and_says_why() {
        let root = git_repo_workspace("isolated-moved");
        let root_str = root.to_str().unwrap();
        do_create(root_str, sample_input()).unwrap();
        let dir = mission_dir(root_str, "mission-one", true).unwrap();
        append_event(&dir, "mission-one", MissionEvent::PlanApproved).unwrap();
        let checkout = attach_isolated(&root, "inspect", "run-moved").await;
        std::fs::write(Path::new(&checkout.path).join("same.txt"), "attempt\n").unwrap();
        // Something else moves the Mission branch meanwhile, on the same file.
        std::fs::write(root.join("same.txt"), "other\n").unwrap();
        crate::git::git_output(root_str, &["add", "same.txt"]).unwrap();
        crate::git::git_output(root_str, &["commit", "-qm", "other"]).unwrap();
        crate::git::git_output(root_str, &["branch", "-f", &checkout.mission_branch, "HEAD"]).unwrap();

        let runs_dir = root.join("runs");
        write_done_summary(&runs_dir, "run-moved", &checkout.path);
        let bundle = validate_attempt_from_runs_dir(&runs_dir, root_str, "mission-one", "inspect", "run-moved").unwrap();
        assert_eq!(fold_runtime(&bundle).tasks["inspect"].accepted_run_id, None);
        let validation = bundle.events.iter().find_map(|line| match &line.event {
            MissionEvent::AttemptValidationRecorded { validation, accepted: false, .. } => Some(validation.clone()),
            _ => None,
        }).expect("a rejected validation");
        let check = validation.checks.iter().find(|c| c.id == "mission-integration").unwrap();
        assert_eq!(check.status, "failed");
        assert!(check.evidence.as_deref().unwrap().contains("conflicts"));
        assert!(Path::new(&checkout.path).exists(), "kept for the operator");
    }
}
