//! Durable inter-agent coordination.
//!
//! Runs and Delegates already have execution owners: the Harness owns native
//! Runs, while the Delegate module owns CLI processes. This module sits above
//! both. It owns the semantic coordination record — stable Run identities,
//! normalized state, addressed envelopes, cancellation requests, and
//! structured results — without taking over either execution loop.
//!
//! `.klide/coordination/events.jsonl` is the authority. A snapshot is always a
//! fold of that append-only journal, so a UI, an embedded MCP adapter, and a
//! future local socket can share one control surface without sharing process
//! memory. The command seam is intentionally provider-neutral. Adapters must
//! bind `CoordinationActor::Run` to their authenticated Run identity rather
//! than trusting an actor supplied by a remote caller.

use crate::agent::transcripts::{now_ms, validate_run_id};
use crate::workspace::Workspace;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

pub mod feed;
pub mod ops;
pub mod peek;

pub const COORDINATION_SCHEMA_VERSION: u8 = 1;
const MAX_BODY_BYTES: usize = 32 * 1024;
const MAX_SUMMARY_BYTES: usize = 64 * 1024;
const MAX_REASON_BYTES: usize = 4 * 1024;
const MAX_REFERENCE_BYTES: usize = 2 * 1024;
const MAX_EVENTS_PER_READ: usize = 1_000;

/// The journal store. Read → validate → append is one step under an
/// exclusive lock on `.klide/coordination/events.lock`, and that lock is an
/// OS file lock, so it holds across processes too — a dev build and an
/// installed Klide on one repository, or the embedded MCP children of either,
/// can never hand out the same `seq`. Each Workspace's fold is memoised and
/// advanced by the lines appended since, instead of re-read from byte zero on
/// every call. The journal remains the only durable authority across
/// restarts; the memo is just where this process stopped reading.
/// The map is `Arc`-shared so the Tauri commands can hand a clone to
/// `spawn_blocking`: folding the journal is file IO and must never run on the
/// main thread (the same rule `git.rs` and `storage.rs` follow).
#[derive(Clone, Default)]
pub struct CoordinationStoreState {
    journals: Arc<Mutex<HashMap<PathBuf, Arc<Journal>>>>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CoordinationWorkerKind {
    Harness,
    Delegate,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CoordinationRunState {
    Queued,
    Starting,
    Working,
    Blocked,
    Waiting,
    Reviewing,
    Done,
    Failed,
    Cancelled,
}

impl CoordinationRunState {
    fn is_terminal(self) -> bool {
        matches!(self, Self::Done | Self::Failed | Self::Cancelled)
    }

    fn may_transition_to(self, next: Self) -> bool {
        use CoordinationRunState::*;
        matches!(
            (self, next),
            (Queued, Starting | Working | Failed | Cancelled)
                | (Starting, Working | Blocked | Waiting | Failed | Cancelled)
                | (
                    Working,
                    Blocked | Waiting | Reviewing | Done | Failed | Cancelled
                )
                | (Blocked, Working | Waiting | Failed | Cancelled)
                | (
                    Waiting,
                    Working | Blocked | Reviewing | Done | Failed | Cancelled
                )
                | (Reviewing, Working | Done | Failed | Cancelled)
        )
    }
}

/// Immutable routing metadata for one Run. A child must name an already
/// registered parent, which makes cycles impossible and lets authorization
/// follow explicit lineage rather than whichever panel happens to be focused.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordinationRunRegistration {
    pub run_id: String,
    pub worker_kind: CoordinationWorkerKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mission_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mission_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum CoordinationActor {
    Operator,
    Run { run_id: String },
}

impl CoordinationActor {
    fn run_id(&self) -> Option<&str> {
        match self {
            Self::Operator => None,
            Self::Run { run_id } => Some(run_id),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CoordinationEnvelopeKind {
    Instruction,
    Question,
    Answer,
    Progress,
    Handoff,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CoordinationSourceType {
    Run,
    Transcript,
    Commit,
    File,
    Memory,
    MissionTask,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordinationSourceRef {
    pub source_type: CoordinationSourceType,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_start: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_end: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordinationEnvelope {
    pub id: String,
    pub from: CoordinationActor,
    pub to_run_id: String,
    pub kind: CoordinationEnvelopeKind,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    #[serde(default)]
    pub source_refs: Vec<CoordinationSourceRef>,
    pub created_at_ms: i64,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CoordinationDeliveryState {
    /// Written, and waiting for the receiving side to accept it. Only the
    /// receiver's operator (or its Run, acting on the operator's answer) moves
    /// it on: another agent's words never reach a conversation unreviewed.
    Queued,
    /// Cleared for delivery at the receiver's next turn boundary.
    Accepted,
    Delivered,
    Acknowledged,
    /// Refused by the receiving side. Terminal; never delivered.
    Declined,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CoordinationResultStatus {
    Succeeded,
    Partial,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CoordinationArtifactKind {
    File,
    Commit,
    Transcript,
    Diff,
    Memory,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordinationArtifact {
    pub kind: CoordinationArtifactKind,
    pub reference: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordinationResult {
    pub id: String,
    pub run_id: String,
    pub status: CoordinationResultStatus,
    pub summary: String,
    #[serde(default)]
    pub artifacts: Vec<CoordinationArtifact>,
    #[serde(default)]
    pub source_refs: Vec<CoordinationSourceRef>,
    pub published_at_ms: i64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum CoordinationEvent {
    RunRegistered {
        registration: CoordinationRunRegistration,
        state: CoordinationRunState,
    },
    RunStateChanged {
        actor: CoordinationActor,
        run_id: String,
        from_state: CoordinationRunState,
        to_state: CoordinationRunState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    EnvelopeQueued {
        envelope: CoordinationEnvelope,
    },
    EnvelopeDelivered {
        envelope_id: String,
        run_id: String,
    },
    EnvelopeAcknowledged {
        envelope_id: String,
        run_id: String,
    },
    EnvelopeAccepted {
        envelope_id: String,
        run_id: String,
        actor: CoordinationActor,
    },
    EnvelopeDeclined {
        envelope_id: String,
        run_id: String,
        actor: CoordinationActor,
    },
    CancelRequested {
        actor: CoordinationActor,
        run_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    ResultPublished {
        result: CoordinationResult,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordinationEventLine {
    pub schema_version: u8,
    pub seq: u64,
    pub ts: i64,
    pub event: CoordinationEvent,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordinationCancelRequest {
    pub actor: CoordinationActor,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub requested_at_ms: i64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordinationRunSnapshot {
    pub registration: CoordinationRunRegistration,
    pub state: CoordinationRunState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_reason: Option<String>,
    pub registered_at_ms: i64,
    pub state_changed_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_request: Option<CoordinationCancelRequest>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordinationEnvelopeSnapshot {
    pub envelope: CoordinationEnvelope,
    pub delivery_state: CoordinationDeliveryState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acknowledged_at_ms: Option<i64>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordinationSnapshot {
    pub schema_version: u8,
    /// Inclusive cursor for the next event read. A subscriber asks for events
    /// from this sequence after taking the snapshot.
    pub next_seq: u64,
    pub runs: Vec<CoordinationRunSnapshot>,
    pub envelopes: Vec<CoordinationEnvelopeSnapshot>,
    pub results: Vec<CoordinationResult>,
}

/// Waiting for an answer and delivery of the sent envelope are independent.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CoordinationReplyStatus {
    NotRequested,
    Received,
    TimedOut,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordinationSendReceipt {
    pub envelope_id: String,
    pub delivery_state: CoordinationDeliveryState,
    pub reply_status: CoordinationReplyStatus,
    pub timed_out: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub replies: Vec<CoordinationEnvelopeSnapshot>,
    pub text: String,
}

/// Both execution adapters use the same receipt. The original envelope's
/// state always comes from the journal, never from whether a reply arrived.
/// Reproject reply ids too: the wait has already acknowledged their delivery.
pub fn send_receipt(
    snapshot: &CoordinationSnapshot,
    envelope_id: &str,
    reply_status: CoordinationReplyStatus,
    replies: &[CoordinationEnvelopeSnapshot],
) -> Result<CoordinationSendReceipt, String> {
    let sent = find_envelope(snapshot, envelope_id)
        .ok_or_else(|| format!("Envelope `{envelope_id}` does not exist."))?;
    let replies = replies
        .iter()
        .map(|reply| {
            find_envelope(snapshot, &reply.envelope.id)
                .cloned()
                .ok_or_else(|| format!("Reply envelope `{}` does not exist.", reply.envelope.id))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let state = match sent.delivery_state {
        CoordinationDeliveryState::Queued => "awaiting review",
        CoordinationDeliveryState::Accepted => "accepted for delivery",
        CoordinationDeliveryState::Delivered => "delivered",
        CoordinationDeliveryState::Acknowledged => "acknowledged",
        CoordinationDeliveryState::Declined => "declined",
    };
    let mut text = format!(
        "Message {envelope_id} for @{}: {state}.",
        sent.envelope.to_run_id
    );
    match reply_status {
        CoordinationReplyStatus::NotRequested => {}
        CoordinationReplyStatus::TimedOut => {
            text.push_str(" No reply arrived within the wait window; the message remains recorded.")
        }
        CoordinationReplyStatus::Received => {
            // A reply is another agent's words: fenced like every delivery.
            text.push_str("\n\n");
            text.push_str(&crate::agent::delivery::render_mail(&replies)?);
        }
    }
    Ok(CoordinationSendReceipt {
        envelope_id: envelope_id.into(),
        delivery_state: sent.delivery_state,
        reply_status,
        timed_out: reply_status == CoordinationReplyStatus::TimedOut,
        replies,
        text,
    })
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum CoordinationCommand {
    RegisterRun {
        registration: CoordinationRunRegistration,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        initial_state: Option<CoordinationRunState>,
    },
    SetRunState {
        actor: CoordinationActor,
        run_id: String,
        state: CoordinationRunState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    SendEnvelope {
        from: CoordinationActor,
        to_run_id: String,
        kind: CoordinationEnvelopeKind,
        body: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reply_to: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        correlation_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        idempotency_key: Option<String>,
        #[serde(default)]
        source_refs: Vec<CoordinationSourceRef>,
    },
    MarkEnvelopeDelivered {
        run_id: String,
        envelope_id: String,
    },
    AcknowledgeEnvelope {
        run_id: String,
        envelope_id: String,
    },
    /// The receiving side's answer to a queued envelope: accept it for
    /// delivery, or decline it for good. `actor` is the operator, or the
    /// addressed Run relaying what its operator chose.
    ReviewEnvelope {
        actor: CoordinationActor,
        run_id: String,
        envelope_id: String,
        accept: bool,
    },
    RequestCancel {
        actor: CoordinationActor,
        run_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    PublishResult {
        run_id: String,
        status: CoordinationResultStatus,
        summary: String,
        #[serde(default)]
        artifacts: Vec<CoordinationArtifact>,
        #[serde(default)]
        source_refs: Vec<CoordinationSourceRef>,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordinationCommandOutcome {
    /// `None` means an idempotent command was already represented by the
    /// journal. The returned snapshot is still current.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub appended: Option<CoordinationEventLine>,
    pub snapshot: CoordinationSnapshot,
}

/// The name peers see in `agent_list`: the same rule the AI panel uses for a
/// thread title (first user message, whitespace collapsed, 80 chars). Raw run
/// ids are unreadable for a model choosing whom to address. Shared by Harness
/// registration (agent/mod.rs) and Delegate registration (coordination_bridge.rs).
pub(crate) fn label_from_text(text: &str) -> Option<String> {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    Some(if collapsed.chars().count() > 80 {
        format!("{}…", collapsed.chars().take(79).collect::<String>())
    } else {
        collapsed
    })
}

fn validate_component(id: &str, label: &str) -> Result<(), String> {
    if id.trim().is_empty() || id.len() > 180 || id.contains('\\') {
        return Err(format!("Invalid {label} id."));
    }
    let mut components = Path::new(id).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Ok(()),
        _ => Err(format!("Invalid {label} id.")),
    }
}

fn validate_optional_text(value: &Option<String>, label: &str, max: usize) -> Result<(), String> {
    if let Some(value) = value {
        if value.trim().is_empty() {
            return Err(format!("{label} cannot be blank."));
        }
        if value.len() > max {
            return Err(format!("{label} is too long (maximum {max} bytes)."));
        }
    }
    Ok(())
}

fn validate_relative_path(path: &str) -> Result<(), String> {
    let path = Path::new(path);
    if path.as_os_str().is_empty()
        || path.is_absolute()
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
    {
        return Err("Coordination source paths must be Workspace-relative.".to_string());
    }
    Ok(())
}

fn validate_source_refs(refs: &[CoordinationSourceRef]) -> Result<(), String> {
    if refs.len() > 64 {
        return Err("A coordination record can carry at most 64 source references.".to_string());
    }
    for source in refs {
        if source.id.trim().is_empty() || source.id.len() > MAX_REFERENCE_BYTES {
            return Err("Coordination source ids must be non-empty and bounded.".to_string());
        }
        validate_optional_text(&source.label, "Source label", 240)?;
        if let Some(path) = &source.path {
            validate_relative_path(path)?;
        }
        if source.line_end.is_some() && source.line_start.is_none() {
            return Err("lineEnd requires lineStart on a coordination source.".to_string());
        }
        if let (Some(start), Some(end)) = (source.line_start, source.line_end) {
            if start == 0 || end < start {
                return Err("Invalid coordination source line range.".to_string());
            }
        } else if source.line_start == Some(0) {
            return Err("Coordination source lines are one-based.".to_string());
        }
    }
    Ok(())
}

fn validate_artifacts(artifacts: &[CoordinationArtifact]) -> Result<(), String> {
    if artifacts.len() > 64 {
        return Err("A coordination result can carry at most 64 artifacts.".to_string());
    }
    for artifact in artifacts {
        if artifact.reference.trim().is_empty() || artifact.reference.len() > MAX_REFERENCE_BYTES {
            return Err("Coordination artifact references must be non-empty and bounded.".into());
        }
        validate_optional_text(&artifact.label, "Artifact label", 240)?;
        if matches!(artifact.kind, CoordinationArtifactKind::File) {
            validate_relative_path(&artifact.reference)?;
        }
    }
    Ok(())
}

fn validate_registration(
    snapshot: &CoordinationSnapshot,
    registration: &CoordinationRunRegistration,
) -> Result<(), String> {
    validate_run_id(&registration.run_id)?;
    validate_optional_text(&registration.label, "Run label", 160)?;
    if registration.mission_id.is_some() != registration.mission_task_id.is_some() {
        return Err(
            "A coordinated Mission Run must carry both missionId and missionTaskId.".into(),
        );
    }
    if let Some(id) = &registration.mission_id {
        validate_component(id, "Mission")?;
    }
    if let Some(id) = &registration.mission_task_id {
        validate_component(id, "Mission Task")?;
    }
    if let Some(parent_id) = &registration.parent_run_id {
        validate_run_id(parent_id)?;
        if parent_id == &registration.run_id {
            return Err("A Run cannot be its own coordination parent.".into());
        }
        if find_run(snapshot, parent_id).is_none() {
            return Err(format!(
                "Coordination parent Run `{parent_id}` must be registered first."
            ));
        }
    }
    Ok(())
}

fn find_run<'a>(
    snapshot: &'a CoordinationSnapshot,
    run_id: &str,
) -> Option<&'a CoordinationRunSnapshot> {
    snapshot
        .runs
        .iter()
        .find(|run| run.registration.run_id == run_id)
}

fn find_run_mut<'a>(
    snapshot: &'a mut CoordinationSnapshot,
    run_id: &str,
) -> Option<&'a mut CoordinationRunSnapshot> {
    snapshot
        .runs
        .iter_mut()
        .find(|run| run.registration.run_id == run_id)
}

fn find_envelope<'a>(
    snapshot: &'a CoordinationSnapshot,
    envelope_id: &str,
) -> Option<&'a CoordinationEnvelopeSnapshot> {
    snapshot
        .envelopes
        .iter()
        .find(|entry| entry.envelope.id == envelope_id)
}

fn find_envelope_mut<'a>(
    snapshot: &'a mut CoordinationSnapshot,
    envelope_id: &str,
) -> Option<&'a mut CoordinationEnvelopeSnapshot> {
    snapshot
        .envelopes
        .iter_mut()
        .find(|entry| entry.envelope.id == envelope_id)
}

fn validate_actor(
    snapshot: &CoordinationSnapshot,
    actor: &CoordinationActor,
) -> Result<(), String> {
    if let Some(run_id) = actor.run_id() {
        validate_run_id(run_id)?;
        if find_run(snapshot, run_id).is_none() {
            return Err(format!(
                "Coordination actor Run `{run_id}` is not registered."
            ));
        }
    }
    Ok(())
}

fn shares_mission(snapshot: &CoordinationSnapshot, left: &str, right: &str) -> bool {
    let Some(left) = find_run(snapshot, left) else {
        return false;
    };
    let Some(right) = find_run(snapshot, right) else {
        return false;
    };
    left.registration.mission_id.is_some()
        && left.registration.mission_id == right.registration.mission_id
}

/// A Run may exchange envelopes with any Run registered in the same journal.
/// The journal is per Workspace (main checkout, shared by its worktrees), so
/// "registered here" already means "working on the same project": two AI
/// panels opened side by side are peers, exactly like two Claude Code
/// sessions on one machine. Lineage and Mission membership still matter for
/// `agent_list` labels and for cancellation, which stays narrow. This is
/// deliberately narrower than "any live process on the machine": a Run in a
/// different Workspace is never visible.
fn may_message(
    snapshot: &CoordinationSnapshot,
    actor: &CoordinationActor,
    target_run_id: &str,
) -> bool {
    match actor {
        CoordinationActor::Operator => true,
        CoordinationActor::Run { run_id } => {
            run_id == target_run_id || find_run(snapshot, target_run_id).is_some()
        }
    }
}

/// How `target` relates to `actor`, for the model's benefit when it picks
/// whom to address. Every registered Run is at least a `peer`.
pub(crate) fn relation_label(
    snapshot: &CoordinationSnapshot,
    actor_run_id: &str,
    target_run_id: &str,
) -> &'static str {
    if actor_run_id == target_run_id {
        return "self";
    }
    let parent_of = |child: &str| {
        find_run(snapshot, child).and_then(|run| run.registration.parent_run_id.clone())
    };
    if parent_of(target_run_id).as_deref() == Some(actor_run_id) {
        return "child";
    }
    if parent_of(actor_run_id).as_deref() == Some(target_run_id) {
        return "parent";
    }
    if shares_mission(snapshot, actor_run_id, target_run_id) {
        return "mission_peer";
    }
    "peer"
}

/// The authenticated Run projection exposed to native coordination Tools.
/// Keeping this filter beside `may_message` makes it impossible for
/// `agent_list` / `agent_read_result` to accidentally widen visibility while
/// the command path remains lineage-scoped.
pub(crate) fn visible_runs_for(
    snapshot: &CoordinationSnapshot,
    actor_run_id: &str,
) -> Result<Vec<CoordinationRunSnapshot>, String> {
    validate_run_id(actor_run_id)?;
    let actor = CoordinationActor::Run {
        run_id: actor_run_id.to_string(),
    };
    validate_actor(snapshot, &actor)?;
    Ok(snapshot
        .runs
        .iter()
        .filter(|run| may_message(snapshot, &actor, &run.registration.run_id))
        .cloned()
        .collect())
}

/// Read one result through the same authorization boundary as messaging.
/// Missing results remain `Ok(None)`: an active peer simply has not published
/// one yet.
pub(crate) fn visible_result_for(
    snapshot: &CoordinationSnapshot,
    actor_run_id: &str,
    target_run_id: &str,
) -> Result<Option<CoordinationResult>, String> {
    validate_run_id(actor_run_id)?;
    validate_run_id(target_run_id)?;
    let actor = CoordinationActor::Run {
        run_id: actor_run_id.to_string(),
    };
    validate_actor(snapshot, &actor)?;
    if find_run(snapshot, target_run_id).is_none() {
        return Err(format!(
            "Coordination Run `{target_run_id}` is not registered."
        ));
    }
    if !may_message(snapshot, &actor, target_run_id) {
        return Err("The coordination actor cannot read that Run result.".into());
    }
    Ok(snapshot
        .results
        .iter()
        .find(|result| result.run_id == target_run_id)
        .cloned())
}

/// Inbox records safe to project into one authenticated Run: accepted by the
/// receiving side and not yet acknowledged. Delivered but unacknowledged
/// envelopes are included so a failed provider request can retry the same
/// semantic delivery at the next turn boundary. Queued (unreviewed) and
/// declined envelopes never appear here.
pub(crate) fn inbox_for(
    snapshot: &CoordinationSnapshot,
    run_id: &str,
) -> Result<Vec<CoordinationEnvelopeSnapshot>, String> {
    validate_run_id(run_id)?;
    if find_run(snapshot, run_id).is_none() {
        return Err(format!("Coordination Run `{run_id}` is not registered."));
    }
    Ok(snapshot
        .envelopes
        .iter()
        .filter(|entry| {
            entry.envelope.to_run_id == run_id
                && matches!(
                    entry.delivery_state,
                    CoordinationDeliveryState::Accepted | CoordinationDeliveryState::Delivered
                )
        })
        .cloned()
        .collect())
}

/// Does this inbox entry answer a wait for `from_run_id` / `reply_to`?
///
/// A Run's own mail matches by id. The operator, who may answer on a Run's
/// behalf, matches only when the wait pins the Envelope being answered: the
/// reply-route rule already proved such a reply belongs to that exchange,
/// while a bare `fromRunId` wait would otherwise swallow unrelated operator
/// mail.
pub(crate) fn envelope_answers_wait(
    entry: &CoordinationEnvelopeSnapshot,
    from_run_id: Option<&str>,
    reply_to: Option<&str>,
) -> bool {
    let from_ok = match from_run_id {
        None => true,
        Some(expected) => match &entry.envelope.from {
            CoordinationActor::Run { run_id } => run_id == expected,
            CoordinationActor::Operator => reply_to.is_some(),
        },
    };
    let reply_ok = match reply_to {
        None => true,
        Some(expected) => entry.envelope.reply_to.as_deref() == Some(expected),
    };
    from_ok && reply_ok
}

/// Envelopes addressed to this Run that its side has not reviewed yet — what
/// the Harness asks the operator about at the turn boundary.
pub(crate) fn awaiting_review_for(
    snapshot: &CoordinationSnapshot,
    run_id: &str,
) -> Result<Vec<CoordinationEnvelopeSnapshot>, String> {
    validate_run_id(run_id)?;
    if find_run(snapshot, run_id).is_none() {
        return Err(format!("Coordination Run `{run_id}` is not registered."));
    }
    Ok(snapshot
        .envelopes
        .iter()
        .filter(|entry| {
            entry.envelope.to_run_id == run_id
                && entry.delivery_state == CoordinationDeliveryState::Queued
        })
        .cloned()
        .collect())
}

/// Cancellation is stronger than messaging: a Run can request cancellation
/// only for itself or a direct child. The operator remains the broad owner.
fn may_cancel(
    snapshot: &CoordinationSnapshot,
    actor: &CoordinationActor,
    target_run_id: &str,
) -> bool {
    match actor {
        CoordinationActor::Operator => true,
        CoordinationActor::Run { run_id } => {
            run_id == target_run_id
                || find_run(snapshot, target_run_id)
                    .and_then(|run| run.registration.parent_run_id.as_deref())
                    == Some(run_id)
        }
    }
}

fn mint_id(prefix: &str) -> Result<String, String> {
    let mut bytes = [0u8; 12];
    getrandom::fill(&mut bytes).map_err(|e| format!("OS RNG unavailable: {e}"))?;
    let suffix = bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    Ok(format!("{prefix}_{suffix}"))
}

fn apply_event(
    snapshot: &mut CoordinationSnapshot,
    line: &CoordinationEventLine,
) -> Result<(), String> {
    match &line.event {
        CoordinationEvent::RunRegistered {
            registration,
            state,
        } => {
            if find_run(snapshot, &registration.run_id).is_some() {
                return Err(format!(
                    "Run `{}` was registered more than once.",
                    registration.run_id
                ));
            }
            validate_registration(snapshot, registration)?;
            snapshot.runs.push(CoordinationRunSnapshot {
                registration: registration.clone(),
                state: *state,
                state_reason: None,
                registered_at_ms: line.ts,
                state_changed_at_ms: line.ts,
                cancel_request: None,
            });
        }
        CoordinationEvent::RunStateChanged {
            actor,
            run_id,
            from_state,
            to_state,
            reason,
        } => {
            validate_actor(snapshot, actor)?;
            validate_optional_text(reason, "State reason", MAX_REASON_BYTES)?;
            if !matches!(actor, CoordinationActor::Operator)
                && actor.run_id() != Some(run_id.as_str())
            {
                return Err("A Run may publish coordination state only for itself.".into());
            }
            let run = find_run_mut(snapshot, run_id)
                .ok_or_else(|| format!("Coordination Run `{run_id}` is not registered."))?;
            if run.state != *from_state {
                return Err(format!(
                    "Run `{run_id}` state projection expected {from_state:?}, found {:?}.",
                    run.state
                ));
            }
            if from_state == to_state || !from_state.may_transition_to(*to_state) {
                return Err(format!(
                    "Invalid coordination state transition for `{run_id}`: {from_state:?} → {to_state:?}."
                ));
            }
            run.state = *to_state;
            run.state_reason = reason.clone();
            run.state_changed_at_ms = line.ts;
        }
        CoordinationEvent::EnvelopeQueued { envelope } => {
            validate_actor(snapshot, &envelope.from)?;
            validate_run_id(&envelope.to_run_id)?;
            let target = find_run(snapshot, &envelope.to_run_id).ok_or_else(|| {
                format!(
                    "Coordination target Run `{}` is not registered.",
                    envelope.to_run_id
                )
            })?;
            if target.state.is_terminal() {
                return Err(format!(
                    "Coordination target Run `{}` is already terminal.",
                    envelope.to_run_id
                ));
            }
            if !may_message(snapshot, &envelope.from, &envelope.to_run_id) {
                return Err("The coordination actor cannot address that Run.".into());
            }
            if envelope.body.trim().is_empty() || envelope.body.len() > MAX_BODY_BYTES {
                return Err(format!(
                    "Coordination envelope bodies must be 1–{MAX_BODY_BYTES} bytes."
                ));
            }
            validate_component(&envelope.id, "Envelope")?;
            validate_optional_text(&envelope.correlation_id, "Correlation id", 180)?;
            validate_optional_text(&envelope.idempotency_key, "Idempotency key", 180)?;
            validate_source_refs(&envelope.source_refs)?;
            if find_envelope(snapshot, &envelope.id).is_some() {
                return Err(format!("Envelope `{}` already exists.", envelope.id));
            }
            if let Some(reply_to) = &envelope.reply_to {
                validate_component(reply_to, "Reply envelope")?;
                let prior = find_envelope(snapshot, reply_to)
                    .ok_or_else(|| format!("Reply envelope `{reply_to}` does not exist."))?;
                let from_run = envelope.from.run_id();
                let prior_from_run = prior.envelope.from.run_id();
                let participates = from_run == Some(prior.envelope.to_run_id.as_str())
                    || prior_from_run == Some(envelope.to_run_id.as_str());
                if !participates {
                    return Err(
                        "A reply must remain between participants in the original envelope.".into(),
                    );
                }
            }
            // Unsolicited words from another agent wait for the receiving
            // side's review. Three cases skip it: the operator wrote it, the
            // Run wrote it to itself, or it answers something the receiver
            // itself asked — the receiver invited that reply.
            let solicited = envelope.reply_to.as_deref().is_some_and(|reply_to| {
                find_envelope(snapshot, reply_to)
                    .is_some_and(|prior| prior.envelope.from.run_id() == Some(envelope.to_run_id.as_str()))
            });
            let self_talk = envelope.from.run_id() == Some(envelope.to_run_id.as_str());
            let delivery_state = if matches!(envelope.from, CoordinationActor::Operator) || self_talk || solicited {
                CoordinationDeliveryState::Accepted
            } else {
                CoordinationDeliveryState::Queued
            };
            snapshot.envelopes.push(CoordinationEnvelopeSnapshot {
                envelope: envelope.clone(),
                delivery_state,
                delivered_at_ms: None,
                acknowledged_at_ms: None,
            });
        }
        CoordinationEvent::EnvelopeDelivered {
            envelope_id,
            run_id,
        } => {
            validate_run_id(run_id)?;
            let envelope = find_envelope_mut(snapshot, envelope_id)
                .ok_or_else(|| format!("Envelope `{envelope_id}` does not exist."))?;
            if envelope.envelope.to_run_id != *run_id {
                return Err("Only the addressed Run may receive an envelope.".into());
            }
            // Journals written before review existed delivered straight from
            // queued; that history stays valid. New deliveries are held to
            // acceptance at the command boundary (`event_for_command`).
            if !matches!(
                envelope.delivery_state,
                CoordinationDeliveryState::Queued | CoordinationDeliveryState::Accepted
            ) {
                return Err(format!("Envelope `{envelope_id}` is not awaiting delivery."));
            }
            envelope.delivery_state = CoordinationDeliveryState::Delivered;
            envelope.delivered_at_ms = Some(line.ts);
        }
        CoordinationEvent::EnvelopeAccepted {
            envelope_id,
            run_id,
            actor,
        }
        | CoordinationEvent::EnvelopeDeclined {
            envelope_id,
            run_id,
            actor,
        } => {
            validate_run_id(run_id)?;
            validate_actor(snapshot, actor)?;
            if let CoordinationActor::Run { run_id: reviewer } = actor {
                if reviewer != run_id {
                    return Err("Only the addressed Run may review its own envelopes.".into());
                }
            }
            let accept = matches!(line.event, CoordinationEvent::EnvelopeAccepted { .. });
            let envelope = find_envelope_mut(snapshot, envelope_id)
                .ok_or_else(|| format!("Envelope `{envelope_id}` does not exist."))?;
            if envelope.envelope.to_run_id != *run_id {
                return Err("Only the receiving side may review an envelope.".into());
            }
            if envelope.delivery_state != CoordinationDeliveryState::Queued {
                return Err(format!("Envelope `{envelope_id}` is not awaiting review."));
            }
            envelope.delivery_state = if accept {
                CoordinationDeliveryState::Accepted
            } else {
                CoordinationDeliveryState::Declined
            };
        }
        CoordinationEvent::EnvelopeAcknowledged {
            envelope_id,
            run_id,
        } => {
            validate_run_id(run_id)?;
            let envelope = find_envelope_mut(snapshot, envelope_id)
                .ok_or_else(|| format!("Envelope `{envelope_id}` does not exist."))?;
            if envelope.envelope.to_run_id != *run_id {
                return Err("Only the addressed Run may acknowledge an envelope.".into());
            }
            if envelope.delivery_state != CoordinationDeliveryState::Delivered {
                return Err(format!("Envelope `{envelope_id}` has not been delivered."));
            }
            envelope.delivery_state = CoordinationDeliveryState::Acknowledged;
            envelope.acknowledged_at_ms = Some(line.ts);
        }
        CoordinationEvent::CancelRequested {
            actor,
            run_id,
            reason,
        } => {
            validate_actor(snapshot, actor)?;
            validate_optional_text(reason, "Cancellation reason", MAX_REASON_BYTES)?;
            if !may_cancel(snapshot, actor, run_id) {
                return Err("The coordination actor cannot cancel that Run.".into());
            }
            let run = find_run_mut(snapshot, run_id)
                .ok_or_else(|| format!("Coordination Run `{run_id}` is not registered."))?;
            if run.state.is_terminal() {
                return Err(format!("Coordination Run `{run_id}` is already terminal."));
            }
            if run.cancel_request.is_some() {
                return Err(format!(
                    "Cancellation was already requested for `{run_id}`."
                ));
            }
            run.cancel_request = Some(CoordinationCancelRequest {
                actor: actor.clone(),
                reason: reason.clone(),
                requested_at_ms: line.ts,
            });
        }
        CoordinationEvent::ResultPublished { result } => {
            validate_run_id(&result.run_id)?;
            if find_run(snapshot, &result.run_id).is_none() {
                return Err(format!(
                    "Coordination Run `{}` is not registered.",
                    result.run_id
                ));
            }
            validate_component(&result.id, "Result")?;
            if result.summary.trim().is_empty() || result.summary.len() > MAX_SUMMARY_BYTES {
                return Err(format!(
                    "Coordination result summaries must be 1–{MAX_SUMMARY_BYTES} bytes."
                ));
            }
            validate_artifacts(&result.artifacts)?;
            validate_source_refs(&result.source_refs)?;
            if snapshot
                .results
                .iter()
                .any(|prior| prior.run_id == result.run_id)
            {
                return Err(format!(
                    "Coordination Run `{}` already published a result.",
                    result.run_id
                ));
            }
            snapshot.results.push(result.clone());
        }
    }
    snapshot.next_seq = line.seq + 1;
    Ok(())
}

#[cfg(test)]
fn fold_events(events: &[CoordinationEventLine]) -> Result<CoordinationSnapshot, String> {
    let mut snapshot = CoordinationSnapshot {
        schema_version: COORDINATION_SCHEMA_VERSION,
        ..CoordinationSnapshot::default()
    };
    for line in events {
        apply_event(&mut snapshot, line).map_err(|error| {
            format!(
                "Coordination event seq {} violates the domain contract: {error}",
                line.seq
            )
        })?;
    }
    Ok(snapshot)
}

fn main_checkout_root(root: &Path) -> Option<PathBuf> {
    let git_marker = root.join(".git");
    if !std::fs::symlink_metadata(&git_marker).ok()?.is_file() {
        return None;
    }
    let content = std::fs::read_to_string(&git_marker).ok()?;
    let gitdir = content
        .lines()
        .find_map(|line| line.strip_prefix("gitdir:"))?
        .trim();
    let gitdir = if Path::new(gitdir).is_absolute() {
        PathBuf::from(gitdir)
    } else {
        root.join(gitdir)
    };
    let canonical = std::fs::canonicalize(gitdir).ok()?;
    // A submodule also has a `.git` *file*, but its gitdir points into the
    // superproject's `.git/modules/<name>`. Walking up from there would put
    // the journal in a repository the user never opened. A submodule is its
    // own Workspace; only linked worktrees (`.git/worktrees/<name>`) share.
    if canonical
        .components()
        .any(|part| part.as_os_str() == "modules")
    {
        return None;
    }
    let mut current = canonical.as_path();
    while let Some(parent) = current.parent() {
        if current.file_name().and_then(|name| name.to_str()) == Some(".git") {
            return Some(parent.to_path_buf());
        }
        current = parent;
    }
    None
}

/// Coordination crosses private worktrees. Resolve `.klide/coordination`
/// against the checkout that owns the real `.git` directory so all Runs see
/// the same inbox and journal.
pub(crate) fn effective_workspace(workspace_root: &str) -> Result<Workspace, String> {
    let base = Workspace::new(workspace_root)?;
    let Some(main_root) = main_checkout_root(base.root()) else {
        return Ok(base);
    };
    Workspace::new(
        main_root
            .to_str()
            .ok_or_else(|| "Main checkout path is not valid UTF-8.".to_string())?,
    )
}

fn coordination_dir(workspace_root: &str, create: bool) -> Result<Option<PathBuf>, String> {
    let workspace = effective_workspace(workspace_root)?;
    if !create {
        return Ok(workspace.resolve_existing(".klide/coordination").ok());
    }
    let dir = workspace.resolve_new(".klide/coordination")?;
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Unable to create .klide/coordination: {e}"))?;
    Ok(Some(workspace.resolve_existing(".klide/coordination")?))
}

fn events_path(dir: &Path) -> PathBuf {
    dir.join("events.jsonl")
}

fn idempotent_event(
    snapshot: &CoordinationSnapshot,
    command: &CoordinationCommand,
) -> Result<bool, String> {
    match command {
        CoordinationCommand::RegisterRun {
            registration,
            initial_state: _,
        } => {
            let Some(existing) = find_run(snapshot, &registration.run_id) else {
                return Ok(false);
            };
            // Initial state is meaningful only on first registration. A
            // retry can arrive after the Run has legitimately moved on, so
            // immutable identity decides whether this is the same intent.
            // The label is not identity: the harness registers again on every
            // follow-up turn of a conversation, naming it by that turn's text,
            // and the first label must simply win.
            let same_identity = existing.registration.run_id == registration.run_id
                && existing.registration.worker_kind == registration.worker_kind
                && existing.registration.parent_run_id == registration.parent_run_id
                && existing.registration.mission_id == registration.mission_id
                && existing.registration.mission_task_id == registration.mission_task_id;
            if same_identity {
                Ok(true)
            } else {
                Err(format!(
                    "Coordination Run `{}` is already registered with different metadata.",
                    registration.run_id
                ))
            }
        }
        CoordinationCommand::SetRunState { run_id, state, .. } => {
            Ok(find_run(snapshot, run_id).map(|run| run.state) == Some(*state))
        }
        CoordinationCommand::SendEnvelope {
            from,
            to_run_id,
            kind,
            body,
            reply_to,
            correlation_id,
            idempotency_key: Some(key),
            source_refs,
        } => {
            let Some(existing) = snapshot.envelopes.iter().find(|entry| {
                entry.envelope.from == *from
                    && entry.envelope.idempotency_key.as_deref() == Some(key.as_str())
            }) else {
                return Ok(false);
            };
            let envelope = &existing.envelope;
            if envelope.to_run_id == *to_run_id
                && envelope.kind == *kind
                && envelope.body == *body
                && envelope.reply_to == *reply_to
                && envelope.correlation_id == *correlation_id
                && envelope.source_refs == *source_refs
            {
                Ok(true)
            } else {
                Err(format!(
                    "Idempotency key `{key}` was already used for a different coordination envelope."
                ))
            }
        }
        CoordinationCommand::MarkEnvelopeDelivered {
            envelope_id,
            run_id,
        } => Ok(find_envelope(snapshot, envelope_id).is_some_and(|entry| {
            entry.envelope.to_run_id == *run_id
                && matches!(
                    entry.delivery_state,
                    CoordinationDeliveryState::Delivered | CoordinationDeliveryState::Acknowledged
                )
        })),
        CoordinationCommand::AcknowledgeEnvelope {
            envelope_id,
            run_id,
        } => Ok(find_envelope(snapshot, envelope_id).is_some_and(|entry| {
            entry.envelope.to_run_id == *run_id
                && entry.delivery_state == CoordinationDeliveryState::Acknowledged
        })),
        CoordinationCommand::ReviewEnvelope {
            envelope_id,
            run_id,
            accept,
            ..
        } => Ok(find_envelope(snapshot, envelope_id).is_some_and(|entry| {
            entry.envelope.to_run_id == *run_id
                && if *accept {
                    // Already past review in the accepting direction.
                    matches!(
                        entry.delivery_state,
                        CoordinationDeliveryState::Accepted
                            | CoordinationDeliveryState::Delivered
                            | CoordinationDeliveryState::Acknowledged
                    )
                } else {
                    entry.delivery_state == CoordinationDeliveryState::Declined
                }
        })),
        CoordinationCommand::RequestCancel {
            actor,
            run_id,
            reason,
        } => {
            let Some(existing) =
                find_run(snapshot, run_id).and_then(|run| run.cancel_request.as_ref())
            else {
                return Ok(false);
            };
            if existing.actor == *actor && existing.reason == *reason {
                Ok(true)
            } else {
                Err(format!(
                    "Cancellation for `{run_id}` was already requested with different intent."
                ))
            }
        }
        CoordinationCommand::PublishResult {
            run_id,
            status,
            summary,
            artifacts,
            source_refs,
        } => {
            let Some(existing) = snapshot
                .results
                .iter()
                .find(|result| result.run_id == *run_id)
            else {
                return Ok(false);
            };
            if existing.status == *status
                && existing.summary == *summary
                && existing.artifacts == *artifacts
                && existing.source_refs == *source_refs
            {
                Ok(true)
            } else {
                Err(format!(
                    "Coordination Run `{run_id}` already published a different result."
                ))
            }
        }
        CoordinationCommand::SendEnvelope {
            idempotency_key: None,
            ..
        } => Ok(false),
    }
}

fn event_for_command(
    snapshot: &CoordinationSnapshot,
    command: CoordinationCommand,
    ts: i64,
) -> Result<CoordinationEvent, String> {
    match command {
        CoordinationCommand::RegisterRun {
            registration,
            initial_state,
        } => Ok(CoordinationEvent::RunRegistered {
            registration,
            state: initial_state.unwrap_or(CoordinationRunState::Queued),
        }),
        CoordinationCommand::SetRunState {
            actor,
            run_id,
            state,
            reason,
        } => {
            let from_state = find_run(snapshot, &run_id)
                .ok_or_else(|| format!("Coordination Run `{run_id}` is not registered."))?
                .state;
            Ok(CoordinationEvent::RunStateChanged {
                actor,
                run_id,
                from_state,
                to_state: state,
                reason,
            })
        }
        CoordinationCommand::SendEnvelope {
            from,
            to_run_id,
            kind,
            body,
            reply_to,
            correlation_id,
            idempotency_key,
            source_refs,
        } => {
            // New replies must reverse the original route. Checking this at
            // the command boundary preserves replay of historical journals.
            if let Some(id) = &reply_to {
                let prior = find_envelope(snapshot, id)
                    .ok_or_else(|| format!("Reply envelope `{id}` does not exist."))?;
                // The operator is not an addressable Run, so operator-authored
                // mail has no sender to reverse onto; only the "who may reply"
                // half binds. Such a reply is still unsolicited for whoever
                // receives it, so it waits for that side's review.
                let target_is_sender = prior
                    .envelope
                    .from
                    .run_id()
                    .is_none_or(|sender| sender == to_run_id.as_str());
                let sender_is_target = from.run_id() == Some(prior.envelope.to_run_id.as_str());
                if !target_is_sender
                    || (!matches!(from, CoordinationActor::Operator) && !sender_is_target)
                {
                    return Err(
                        "A reply must go from the original recipient to the original sender."
                            .into(),
                    );
                }
                // A Run's reply skips its recipient's review because it was
                // invited, so it is held to what was invited: one answer.
                // Anything more is a new message, and a new message is
                // reviewed. The operator stays exempt.
                if let Some(author) = from.run_id() {
                    if kind != CoordinationEnvelopeKind::Answer {
                        return Err("A reply is an answer; set kind to answer or send a new \
                                    message without replyTo."
                            .into());
                    }
                    let answered = snapshot.envelopes.iter().any(|entry| {
                        entry.envelope.reply_to.as_deref() == Some(id.as_str())
                            && entry.envelope.from.run_id() == Some(author)
                    });
                    if answered {
                        return Err(
                            "Already answered; send a new message (it will be reviewed).".into(),
                        );
                    }
                }
            }
            Ok(CoordinationEvent::EnvelopeQueued {
                envelope: CoordinationEnvelope {
                    id: mint_id("env")?,
                    from,
                    to_run_id,
                    kind,
                    body,
                    reply_to,
                    correlation_id,
                    idempotency_key,
                    source_refs,
                    created_at_ms: ts,
                },
            })
        }
        CoordinationCommand::MarkEnvelopeDelivered {
            run_id,
            envelope_id,
        } => {
            // The receiving side must have let it in. Checked here, on the
            // command, rather than in `apply_event`, so journals that predate
            // review still replay.
            let state = find_envelope(snapshot, &envelope_id)
                .ok_or_else(|| format!("Envelope `{envelope_id}` does not exist."))?
                .delivery_state;
            if state != CoordinationDeliveryState::Accepted {
                return Err(format!(
                    "Envelope `{envelope_id}` has not been accepted by the receiving side."
                ));
            }
            Ok(CoordinationEvent::EnvelopeDelivered {
                envelope_id,
                run_id,
            })
        }
        CoordinationCommand::AcknowledgeEnvelope {
            run_id,
            envelope_id,
        } => Ok(CoordinationEvent::EnvelopeAcknowledged {
            envelope_id,
            run_id,
        }),
        CoordinationCommand::ReviewEnvelope {
            actor,
            run_id,
            envelope_id,
            accept: true,
        } => Ok(CoordinationEvent::EnvelopeAccepted {
            envelope_id,
            run_id,
            actor,
        }),
        CoordinationCommand::ReviewEnvelope {
            actor,
            run_id,
            envelope_id,
            accept: false,
        } => Ok(CoordinationEvent::EnvelopeDeclined {
            envelope_id,
            run_id,
            actor,
        }),
        CoordinationCommand::RequestCancel {
            actor,
            run_id,
            reason,
        } => Ok(CoordinationEvent::CancelRequested {
            actor,
            run_id,
            reason,
        }),
        CoordinationCommand::PublishResult {
            run_id,
            status,
            summary,
            artifacts,
            source_refs,
        } => Ok(CoordinationEvent::ResultPublished {
            result: CoordinationResult {
                id: mint_id("result")?,
                run_id,
                status,
                summary,
                artifacts,
                source_refs,
                published_at_ms: ts,
            },
        }),
    }
}

/// Where a journal file stood the last time this process folded it. Equal
/// stamps mean nothing moved; the same inode at least as long as what was
/// consumed means someone appended. Anything else (a repair's rename, a
/// truncation) is a different file and folds from the start. The stamp is
/// only a fast path: correctness comes from the lock and the strict `seq`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct JournalStamp {
    len: u64,
    modified: Option<std::time::SystemTime>,
    inode: u64,
}

impl JournalStamp {
    fn of(meta: &std::fs::Metadata) -> Self {
        #[cfg(unix)]
        let inode = {
            use std::os::unix::fs::MetadataExt;
            meta.ino()
        };
        #[cfg(not(unix))]
        let inode = 0;
        Self {
            len: meta.len(),
            modified: meta.modified().ok(),
            inode,
        }
    }
}

/// This process's fold of one journal. `consumed` is the byte offset just past
/// the last complete line folded, so a torn tail is never cached: the next
/// refresh looks at it again, and only a writer (under the exclusive lock)
/// ever removes or terminates it.
struct JournalMemo {
    events: Vec<CoordinationEventLine>,
    snapshot: CoordinationSnapshot,
    consumed: u64,
    /// Physical lines inside `consumed`, blank ones included, so an error
    /// names the same line number a full read would.
    lines: usize,
    stamp: Option<JournalStamp>,
}

impl JournalMemo {
    fn new() -> Self {
        Self {
            events: Vec::new(),
            snapshot: CoordinationSnapshot {
                schema_version: COORDINATION_SCHEMA_VERSION,
                ..CoordinationSnapshot::default()
            },
            consumed: 0,
            lines: 0,
            stamp: None,
        }
    }

    /// Bring the fold up to the file on disk. The caller holds the journal
    /// lock (shared or exclusive), so no other process appends or renames
    /// while this reads. A failed refresh forgets the memo, so the next one
    /// starts from a full read instead of trusting a half-advanced fold.
    fn refresh(&mut self, path: &Path) -> Result<(), String> {
        let result = self.refresh_inner(path);
        if result.is_err() {
            *self = Self::new();
        }
        result
    }

    fn refresh_inner(&mut self, path: &Path) -> Result<(), String> {
        use std::io::{Read, Seek, SeekFrom};
        let mut file = match std::fs::File::open(path) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if self.stamp.is_some() || self.consumed > 0 {
                    *self = Self::new();
                }
                return Ok(());
            }
            Err(e) => return Err(format!("Unable to read coordination journal: {e}")),
        };
        let meta = file
            .metadata()
            .map_err(|e| format!("Unable to read coordination journal: {e}"))?;
        let stamp = JournalStamp::of(&meta);
        if self.stamp == Some(stamp) {
            return Ok(());
        }
        let appended = self
            .stamp
            .is_some_and(|previous| previous.inode == stamp.inode)
            && stamp.len >= self.consumed;
        if !appended {
            *self = Self::new();
        }
        file.seek(SeekFrom::Start(self.consumed))
            .map_err(|e| format!("Unable to read coordination journal: {e}"))?;
        let mut raw = Vec::new();
        file.take(stamp.len - self.consumed)
            .read_to_end(&mut raw)
            .map_err(|e| format!("Unable to read coordination journal: {e}"))?;
        let complete = raw
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |index| index + 1);
        let text = std::str::from_utf8(&raw[..complete]).map_err(|e| {
            format!("Coordination journal {path:?} is not valid UTF-8: {e}")
        })?;
        let tail = &raw[complete..];
        let segments: Vec<&str> = text.split_terminator('\n').collect();
        let last_index = segments.len().saturating_sub(1);
        let mut folded = self.snapshot.clone();
        let mut offset = self.consumed;
        let mut lines = self.lines;
        for (index, segment) in segments.iter().enumerate() {
            let line_number = lines + 1;
            let text = segment.strip_suffix('\r').unwrap_or(segment);
            if text.trim().is_empty() {
                offset += segment.len() as u64 + 1;
                lines += 1;
                continue;
            }
            let line: CoordinationEventLine = match serde_json::from_str(text) {
                Ok(line) => line,
                Err(e) if index == last_index && tail.is_empty() => {
                    // The one crash artefact `durable::append_line` can leave:
                    // a final line written but not flushed. Same policy as the
                    // run Transcript — tolerate it, say so, never guess past
                    // anything earlier. It stays outside `consumed`, and the
                    // next accepted command trims it under the exclusive lock
                    // (`repair_torn_tail`) before appending, so the file never
                    // carries interior corruption.
                    eprintln!(
                        "klide: coordination journal {path:?} ends in a torn line ({e}); \
                         dropping the final partial event."
                    );
                    break;
                }
                Err(e) => {
                    return Err(format!(
                        "Coordination journal {path:?} is corrupt at line {line_number}: {e}. Klide will not guess past durable inter-agent state."
                    ));
                }
            };
            if line.schema_version != COORDINATION_SCHEMA_VERSION {
                return Err(format!(
                    "Coordination journal {path:?} line {line_number} has unsupported schemaVersion {} (expected {COORDINATION_SCHEMA_VERSION}).",
                    line.schema_version
                ));
            }
            let expected = self.events.len() as u64;
            if line.seq != expected {
                return Err(format!(
                    "Coordination journal {path:?} line {line_number} breaks sequence ordering (expected seq {expected}, found {}).",
                    line.seq
                ));
            }
            // Validate semantic references and transitions on every fold, not
            // only when this build authored the event.
            apply_event(&mut folded, &line).map_err(|error| {
                format!(
                    "Coordination event seq {} violates the domain contract: {error}",
                    line.seq
                )
            })?;
            self.events.push(line);
            offset += segment.len() as u64 + 1;
            lines += 1;
        }
        if !tail.is_empty() && serde_json::from_slice::<CoordinationEventLine>(tail).is_err() {
            eprintln!(
                "klide: coordination journal {path:?} ends in a torn line; \
                 dropping the final partial event."
            );
        }
        self.snapshot = folded;
        self.consumed = offset;
        self.lines = lines;
        self.stamp = Some(stamp);
        Ok(())
    }
}

/// One Workspace's journal as this process sees it: the memoised fold, and a
/// wake for anyone waiting on it. The wake carries the next `seq`; it moves
/// when this process appends, or when a refresh finds another process did.
/// Async waiters (the Harness) watch `changed`; the bridge's request threads
/// are plain threads, so they block on `announced` + `wake` instead of
/// entering a runtime.
struct Journal {
    memo: Mutex<JournalMemo>,
    changed: tokio::sync::watch::Sender<u64>,
    announced: Mutex<u64>,
    wake: std::sync::Condvar,
}

impl Journal {
    fn new() -> Self {
        Self {
            memo: Mutex::new(JournalMemo::new()),
            changed: tokio::sync::watch::Sender::new(0),
            announced: Mutex::new(0),
            wake: std::sync::Condvar::new(),
        }
    }

    fn memo(&self) -> Result<std::sync::MutexGuard<'_, JournalMemo>, String> {
        self.memo
            .lock()
            .map_err(|_| "Coordination store lock is poisoned.".to_string())
    }

    fn announce(&self, next_seq: u64) {
        self.changed.send_if_modified(|current| {
            if *current == next_seq {
                return false;
            }
            *current = next_seq;
            true
        });
        if let Ok(mut announced) = self.announced.lock() {
            if *announced != next_seq {
                *announced = next_seq;
                self.wake.notify_all();
            }
        }
    }
}

impl CoordinationStoreState {
    /// The journal a Workspace resolves to. Keyed by the effective checkout's
    /// `.klide/coordination`, so a linked worktree and its main checkout share
    /// one memo and one wake — exactly as they share one file.
    fn journal(&self, workspace_root: &str) -> Result<Arc<Journal>, String> {
        let key = effective_workspace(workspace_root)?
            .root()
            .join(".klide/coordination");
        let mut journals = self
            .journals
            .lock()
            .map_err(|_| "Coordination store lock is poisoned.".to_string())?;
        Ok(journals
            .entry(key)
            .or_insert_with(|| Arc::new(Journal::new()))
            .clone())
    }
}

/// Take the cross-process journal lock. It lives on its own file, never on
/// `events.jsonl`: `repair_torn_tail` renames the journal, and a lock held on
/// the old inode would guard nothing. The lock file is never deleted. Dropping
/// the returned handle releases the lock.
fn lock_journal(dir: &Path, exclusive: bool) -> Result<std::fs::File, String> {
    let path = dir.join("events.lock");
    let existed = path.exists();
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(|e| format!("Unable to open coordination lock: {e}"))?;
    if !existed {
        crate::durable::set_private(&path);
    }
    let locked = if exclusive {
        file.lock()
    } else {
        file.lock_shared()
    };
    locked.map_err(|e| format!("Unable to lock coordination journal: {e}"))?;
    Ok(file)
}

/// A full, strict read of a journal with no memo — what every fold used to be.
#[cfg(test)]
fn read_events_unlocked(workspace_root: &str) -> Result<Vec<CoordinationEventLine>, String> {
    let Some(dir) = coordination_dir(workspace_root, false)? else {
        return Ok(Vec::new());
    };
    let mut memo = JournalMemo::new();
    memo.refresh(&events_path(&dir))?;
    Ok(memo.events)
}

/// Readers tolerate a torn final line; the writer removes it. Appending after
/// a half line would leave it in the middle of the file, where the strict
/// reader rightly refuses it. Runs under the exclusive journal lock on a
/// freshly refreshed memo, so everything past `consumed` is exactly the
/// unfolded tail. A tail that is a whole event missing only its newline is
/// terminated rather than dropped; anything else is trimmed. The replacement
/// is atomic and stays private: the journal holds conversation content.
fn repair_torn_tail(memo: &mut JournalMemo, path: &Path) -> Result<(), String> {
    let Some(stamp) = memo.stamp else {
        return Ok(());
    };
    if stamp.len <= memo.consumed {
        return Ok(());
    }
    let raw = std::fs::read(path).map_err(|e| format!("Unable to read coordination journal: {e}"))?;
    let keep = (memo.consumed as usize).min(raw.len());
    let mut repaired = raw[..keep].to_vec();
    let tail = &raw[keep..];
    let tail_text = String::from_utf8_lossy(tail);
    let tail_text = tail_text.trim_end_matches(['\n', '\r']);
    if !tail_text.trim().is_empty()
        && serde_json::from_str::<CoordinationEventLine>(tail_text).is_ok()
    {
        eprintln!(
            "klide: coordination journal {path:?} ended without a newline; terminating the final event before append."
        );
        repaired.extend_from_slice(tail_text.as_bytes());
        repaired.push(b'\n');
    } else {
        eprintln!(
            "klide: coordination journal {path:?} had a torn final line; trimming it before append."
        );
    }
    crate::durable::write_atomic_private(path, &repaired)
        .map_err(|e| format!("Unable to repair coordination journal: {e}"))?;
    memo.refresh(path)
}

pub(crate) fn apply_coordination_command(
    state: &CoordinationStoreState,
    workspace_root: &str,
    command: CoordinationCommand,
) -> Result<CoordinationCommandOutcome, String> {
    let journal = state.journal(workspace_root)?;
    let mut memo = journal.memo()?;
    let dir = match coordination_dir(workspace_root, false)? {
        Some(dir) => dir,
        None => {
            // Nothing has been written here yet. A command the empty journal
            // refuses must not leave a `.klide/` behind, so check it first;
            // the real decision is made again under the lock below.
            *memo = JournalMemo::new();
            event_for_command(&memo.snapshot, command.clone(), now_ms())?;
            coordination_dir(workspace_root, true)?
                .ok_or_else(|| "Unable to resolve coordination directory.".to_string())?
        }
    };
    let path = events_path(&dir);
    // Exclusive across processes: a dev build and an installed Klide on one
    // repository are two writers, and read → validate → append must be one
    // step for both or two of them hand out the same `seq`.
    let _lock = lock_journal(&dir, true)?;
    memo.refresh(&path)?;
    repair_torn_tail(&mut memo, &path)?;
    journal.announce(memo.snapshot.next_seq);
    if idempotent_event(&memo.snapshot, &command)? {
        return Ok(CoordinationCommandOutcome {
            appended: None,
            snapshot: memo.snapshot.clone(),
        });
    }

    let ts = now_ms();
    let event = event_for_command(&memo.snapshot, command, ts)?;
    let line = CoordinationEventLine {
        schema_version: COORDINATION_SCHEMA_VERSION,
        seq: memo.snapshot.next_seq,
        ts,
        event,
    };
    let mut next_snapshot = memo.snapshot.clone();
    apply_event(&mut next_snapshot, &line)?;

    let encoded = serde_json::to_string(&line)
        .map_err(|e| format!("Unable to encode coordination event: {e}"))?;
    if let Err(e) = crate::durable::append_line(&path, &encoded) {
        // Some bytes may have landed. Forget the memo so the next command
        // refreshes from the file and repairs whatever tail is there.
        *memo = JournalMemo::new();
        return Err(format!("Unable to append coordination event: {e}"));
    }

    // Fold forward in place: nobody else can have written while the
    // exclusive lock is held, so the file is exactly the old fold plus this
    // line.
    memo.consumed += encoded.len() as u64 + 1;
    memo.lines += 1;
    memo.stamp = std::fs::metadata(&path)
        .ok()
        .map(|meta| JournalStamp::of(&meta));
    memo.events.push(line.clone());
    memo.snapshot = next_snapshot.clone();
    journal.announce(next_snapshot.next_seq);

    Ok(CoordinationCommandOutcome {
        appended: Some(line),
        snapshot: next_snapshot,
    })
}

/// Refresh a journal's memo under the shared lock and hand the guard back.
/// The shared lock keeps a writer in another process from renaming the file
/// between this reader's stat and its read. `None` means the Workspace has no
/// coordination directory yet, which reads as the empty journal.
fn refreshed_memo<'a>(
    journal: &'a Journal,
    workspace_root: &str,
) -> Result<std::sync::MutexGuard<'a, JournalMemo>, String> {
    let mut memo = journal.memo()?;
    let Some(dir) = coordination_dir(workspace_root, false)? else {
        *memo = JournalMemo::new();
        return Ok(memo);
    };
    let _lock = lock_journal(&dir, false)?;
    memo.refresh(&events_path(&dir))?;
    journal.announce(memo.snapshot.next_seq);
    Ok(memo)
}

pub(crate) fn read_snapshot(
    state: &CoordinationStoreState,
    workspace_root: &str,
) -> Result<CoordinationSnapshot, String> {
    let journal = state.journal(workspace_root)?;
    let memo = refreshed_memo(&journal, workspace_root)?;
    Ok(memo.snapshot.clone())
}

/// A wake for waiters on one Workspace's journal. The value is the next `seq`;
/// `changed()` resolves when a command in this process appends, or when any
/// read here notices another process did. Another process's append on its own
/// wakes nobody here, so a waiter keeps a slow floor poll as well.
pub(crate) fn subscribe_changes(
    state: &CoordinationStoreState,
    workspace_root: &str,
) -> Result<tokio::sync::watch::Receiver<u64>, String> {
    Ok(state.journal(workspace_root)?.changed.subscribe())
}

/// The blocking twin of [`subscribe_changes`] for plain threads: return once
/// this process has announced a next `seq` other than `seen_next_seq` (the
/// cursor of the snapshot the caller last read), or after `limit`. A move that
/// landed between that read and this call returns at once.
pub(crate) fn wait_for_change(
    state: &CoordinationStoreState,
    workspace_root: &str,
    seen_next_seq: u64,
    limit: std::time::Duration,
) -> Result<(), String> {
    let journal = state.journal(workspace_root)?;
    let announced = journal
        .announced
        .lock()
        .map_err(|_| "Coordination store lock is poisoned.".to_string())?;
    let _ = journal
        .wake
        .wait_timeout_while(announced, limit, |next| *next == seen_next_seq)
        .map_err(|_| "Coordination store lock is poisoned.".to_string())?;
    Ok(())
}

/// Run a journal fold off the main thread. Sync Tauri commands execute on the
/// main thread, and this journal is shared by every Run in every worktree, so
/// a large fold would freeze the UI exactly like the `gh pr list` bug did.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("Coordination task failed: {e}"))?
}

/// Global event fired after every command that appended to a Workspace's
/// coordination journal. Panels listen so an incoming message shows up the
/// moment it is queued — the receiving Run may be idle, and nothing else
/// would tell its panel until the next turn boundary.
pub const COORDINATION_CHANGED_EVENT: &str = "coordination:changed";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordinationChanged {
    pub workspace_root: String,
    pub seq: u64,
}

/// Announce an applied command. Idempotent replays appended nothing and stay
/// silent. Emission is best-effort: a panel that misses it re-reads on mount.
pub(crate) fn emit_coordination_changed(
    app: &tauri::AppHandle,
    workspace_root: &str,
    outcome: &CoordinationCommandOutcome,
) {
    let Some(line) = &outcome.appended else { return };
    announce_coordination_change(app, workspace_root, line.seq);
}

/// The same announcement for a move made elsewhere — a Run hosted by
/// `klide ptyd` relays its journal moves here, so a panel hears them the way
/// it hears the app's own.
pub(crate) fn announce_coordination_change(app: &tauri::AppHandle, workspace_root: &str, seq: u64) {
    use tauri::Emitter;
    let _ = app.emit(
        COORDINATION_CHANGED_EVENT,
        CoordinationChanged {
            workspace_root: workspace_root.to_string(),
            seq,
        },
    );
}

#[tauri::command]
pub async fn coordination_apply_command(
    app: tauri::AppHandle,
    state: tauri::State<'_, CoordinationStoreState>,
    workspace_root: String,
    command: CoordinationCommand,
) -> Result<CoordinationCommandOutcome, String> {
    // This is a trusted local supervisor seam. MCP/socket adapters must not
    // expose it verbatim: they bind the caller's Run identity, then construct
    // a command with that actor on the Rust side.
    let state = state.inner().clone();
    let root = workspace_root.clone();
    let outcome = blocking(move || apply_coordination_command(&state, &root, command)).await?;
    emit_coordination_changed(&app, &workspace_root, &outcome);
    Ok(outcome)
}

#[tauri::command]
pub async fn coordination_snapshot(
    app: tauri::AppHandle,
    state: tauri::State<'_, CoordinationStoreState>,
    workspace_root: String,
) -> Result<CoordinationSnapshot, String> {
    let state = state.inner().clone();
    blocking(move || {
        let snapshot = read_snapshot(&state, &workspace_root)?;
        crate::agent::remote_machine::peer::resume(&app, &workspace_root, &snapshot);
        Ok(snapshot)
    }).await
}

#[tauri::command]
pub async fn coordination_events(
    state: tauri::State<'_, CoordinationStoreState>,
    workspace_root: String,
    from_seq: Option<u64>,
    limit: Option<usize>,
) -> Result<Vec<CoordinationEventLine>, String> {
    let state = state.inner().clone();
    blocking(move || {
        let journal = state.journal(&workspace_root)?;
        let memo = refreshed_memo(&journal, &workspace_root)?;
        let from = from_seq.unwrap_or(0);
        let limit = limit.unwrap_or(200).clamp(1, MAX_EVENTS_PER_READ);
        Ok(memo
            .events
            .iter()
            .filter(|line| line.seq >= from)
            .take(limit)
            .cloned()
            .collect())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_workspace(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "klide-coordination-test-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn registration(run_id: &str, parent: Option<&str>) -> CoordinationRunRegistration {
        CoordinationRunRegistration {
            run_id: run_id.to_string(),
            worker_kind: CoordinationWorkerKind::Harness,
            parent_run_id: parent.map(str::to_string),
            mission_id: None,
            mission_task_id: None,
            label: None,
        }
    }

    fn rust_event_types() -> Vec<String> {
        let source = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("src/coordination/mod.rs"),
        )
        .expect("read coordination Rust source");
        let start = source
            .find("pub enum CoordinationEvent {")
            .expect("CoordinationEvent enum");
        let body = &source[start..];
        let end = body.find("\n}").expect("end of CoordinationEvent enum");
        body[..end]
            .lines()
            .filter_map(|line| line.strip_prefix("    ")?.strip_suffix(" {"))
            .filter(|name| {
                name.starts_with(|ch: char| ch.is_ascii_uppercase())
                    && name.chars().all(|ch| ch.is_ascii_alphanumeric())
            })
            .map(|variant| {
                let mut out = String::new();
                for (index, ch) in variant.char_indices() {
                    if ch.is_ascii_uppercase() {
                        if index != 0 {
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

    fn register(
        state: &CoordinationStoreState,
        root: &Path,
        run_id: &str,
        parent: Option<&str>,
    ) -> CoordinationCommandOutcome {
        apply_coordination_command(
            state,
            root.to_str().unwrap(),
            CoordinationCommand::RegisterRun {
                registration: registration(run_id, parent),
                initial_state: None,
            },
        )
        .unwrap()
    }

    fn send(
        state: &CoordinationStoreState,
        root: &Path,
        from: CoordinationActor,
        to: &str,
        key: Option<&str>,
    ) -> Result<CoordinationCommandOutcome, String> {
        apply_coordination_command(
            state,
            root.to_str().unwrap(),
            CoordinationCommand::SendEnvelope {
                from,
                to_run_id: to.to_string(),
                kind: CoordinationEnvelopeKind::Question,
                body: "What did you find?".to_string(),
                reply_to: None,
                correlation_id: Some("investigation".to_string()),
                idempotency_key: key.map(str::to_string),
                source_refs: vec![],
            },
        )
    }

    #[test]
    fn reply_quality_rejects_third_party_participants_without_appending() {
        let root = temp_workspace("reply-quality");
        let state = CoordinationStoreState::default();
        for id in ["run_a", "run_b", "run_c"] {
            register(&state, &root, id, None);
        }
        let sent = send(
            &state,
            &root,
            CoordinationActor::Run {
                run_id: "run_a".into(),
            },
            "run_b",
            None,
        )
        .unwrap();
        let original = sent.snapshot.envelopes[0].envelope.id.clone();
        let before = read_snapshot(&state, root.to_str().unwrap()).unwrap();
        for (from, to) in [("run_c", "run_a"), ("run_b", "run_c")] {
            let result = apply_coordination_command(
                &state,
                root.to_str().unwrap(),
                CoordinationCommand::SendEnvelope {
                    from: CoordinationActor::Run {
                        run_id: from.into(),
                    },
                    to_run_id: to.into(),
                    kind: CoordinationEnvelopeKind::Answer,
                    body: "Uninvited reply".into(),
                    reply_to: Some(original.clone()),
                    correlation_id: None,
                    idempotency_key: None,
                    source_refs: vec![],
                },
            );
            assert!(
                result.is_err(),
                "{from} → {to} must not join A ↔ B via replyTo"
            );
            assert_eq!(
                read_snapshot(&state, root.to_str().unwrap()).unwrap(),
                before
            );
        }
        // The valid reverse route is still automatically accepted.
        let reply = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::SendEnvelope {
                from: CoordinationActor::Run {
                    run_id: "run_b".into(),
                },
                to_run_id: "run_a".into(),
                kind: CoordinationEnvelopeKind::Answer,
                body: "Invited reply".into(),
                reply_to: Some(original.clone()),
                correlation_id: None,
                idempotency_key: None,
                source_refs: vec![],
            },
        )
        .unwrap();
        assert_eq!(
            reply.snapshot.envelopes.last().unwrap().delivery_state,
            CoordinationDeliveryState::Accepted
        );
        // Pre-fix journals may contain the old third-party shape. Replay
        // preserves that history; only new commands get the stronger check.
        let mut historical = before;
        let legacy = CoordinationEventLine {
            schema_version: 1,
            seq: historical.next_seq,
            ts: now_ms(),
            event: CoordinationEvent::EnvelopeQueued {
                envelope: CoordinationEnvelope {
                    id: "env_legacy".into(),
                    from: CoordinationActor::Run {
                        run_id: "run_c".into(),
                    },
                    to_run_id: "run_a".into(),
                    kind: CoordinationEnvelopeKind::Answer,
                    body: "Historical reply".into(),
                    reply_to: Some(original),
                    correlation_id: None,
                    idempotency_key: None,
                    source_refs: vec![],
                    created_at_ms: now_ms(),
                },
            },
        };
        apply_event(&mut historical, &legacy).expect("older journals remain readable");
    }

    fn reply(
        state: &CoordinationStoreState,
        root: &Path,
        from: CoordinationActor,
        to: &str,
        kind: CoordinationEnvelopeKind,
        reply_to: &str,
    ) -> Result<CoordinationCommandOutcome, String> {
        apply_coordination_command(
            state,
            root.to_str().unwrap(),
            CoordinationCommand::SendEnvelope {
                from,
                to_run_id: to.into(),
                kind,
                body: "Here is what I found.".into(),
                reply_to: Some(reply_to.into()),
                correlation_id: None,
                idempotency_key: None,
                source_refs: vec![],
            },
        )
    }

    fn run(id: &str) -> CoordinationActor {
        CoordinationActor::Run { run_id: id.into() }
    }

    /// A question invites one answer past the asker's review. A second
    /// solicited "answer" would be a free, unreviewed channel into the asker.
    #[test]
    fn a_second_answer_to_one_question_is_rejected_without_appending() {
        let root = temp_workspace("second-answer");
        let state = CoordinationStoreState::default();
        for id in ["run_a", "run_b"] {
            register(&state, &root, id, None);
        }
        let asked = send(&state, &root, run("run_a"), "run_b", None).unwrap();
        let question = asked.snapshot.envelopes[0].envelope.id.clone();
        let first = reply(&state, &root, run("run_b"), "run_a", CoordinationEnvelopeKind::Answer, &question)
            .unwrap();
        assert_eq!(
            first.snapshot.envelopes.last().unwrap().delivery_state,
            CoordinationDeliveryState::Accepted
        );
        let before = read_snapshot(&state, root.to_str().unwrap()).unwrap();
        let second = reply(&state, &root, run("run_b"), "run_a", CoordinationEnvelopeKind::Answer, &question);
        assert_eq!(
            second.unwrap_err(),
            "Already answered; send a new message (it will be reviewed)."
        );
        assert_eq!(read_snapshot(&state, root.to_str().unwrap()).unwrap(), before);
        // The unsolicited route is still open, and it is reviewed.
        let follow_up = send(&state, &root, run("run_b"), "run_a", None).unwrap();
        assert_eq!(
            follow_up.snapshot.envelopes.last().unwrap().delivery_state,
            CoordinationDeliveryState::Queued
        );
    }

    #[test]
    fn a_reply_must_carry_kind_answer() {
        let root = temp_workspace("reply-kind");
        let state = CoordinationStoreState::default();
        for id in ["run_a", "run_b"] {
            register(&state, &root, id, None);
        }
        let asked = send(&state, &root, run("run_a"), "run_b", None).unwrap();
        let question = asked.snapshot.envelopes[0].envelope.id.clone();
        let before = read_snapshot(&state, root.to_str().unwrap()).unwrap();
        for kind in [
            CoordinationEnvelopeKind::Instruction,
            CoordinationEnvelopeKind::Question,
            CoordinationEnvelopeKind::Progress,
            CoordinationEnvelopeKind::Handoff,
        ] {
            let result = reply(&state, &root, run("run_b"), "run_a", kind, &question);
            assert!(result.unwrap_err().starts_with("A reply is an answer"), "{kind:?}");
        }
        assert_eq!(read_snapshot(&state, root.to_str().unwrap()).unwrap(), before);
        // The operator answering on a Run's behalf is exempt from both rules.
        for _ in 0..2 {
            reply(
                &state,
                &root,
                CoordinationActor::Operator,
                "run_a",
                CoordinationEnvelopeKind::Instruction,
                &question,
            )
            .expect("operator-authored replies keep their kind and count");
        }
    }

    #[test]
    fn journals_with_repeated_solicited_answers_still_replay() {
        let mut snapshot = CoordinationSnapshot::default();
        let envelope = |id: &str, from: &str, to: &str, kind, reply_to: Option<&str>| {
            CoordinationEvent::EnvelopeQueued {
                envelope: CoordinationEnvelope {
                    id: id.into(),
                    from: run(from),
                    to_run_id: to.into(),
                    kind,
                    body: "Historical".into(),
                    reply_to: reply_to.map(str::to_string),
                    correlation_id: None,
                    idempotency_key: None,
                    source_refs: vec![],
                    created_at_ms: 0,
                },
            }
        };
        let events = [
            CoordinationEvent::RunRegistered {
                registration: registration("run_a", None),
                state: CoordinationRunState::Working,
            },
            CoordinationEvent::RunRegistered {
                registration: registration("run_b", None),
                state: CoordinationRunState::Working,
            },
            envelope("env_q", "run_a", "run_b", CoordinationEnvelopeKind::Question, None),
            envelope("env_1", "run_b", "run_a", CoordinationEnvelopeKind::Answer, Some("env_q")),
            envelope("env_2", "run_b", "run_a", CoordinationEnvelopeKind::Progress, Some("env_q")),
        ];
        for (seq, event) in events.into_iter().enumerate() {
            let line = CoordinationEventLine {
                schema_version: COORDINATION_SCHEMA_VERSION,
                seq: seq as u64,
                ts: 0,
                event,
            };
            apply_event(&mut snapshot, &line).expect("history replays under its own rules");
        }
        assert_eq!(snapshot.envelopes.len(), 3);
        assert_eq!(
            snapshot.envelopes[2].delivery_state,
            CoordinationDeliveryState::Accepted,
            "the fold is unchanged: only new commands meet the stronger check"
        );
    }

    #[test]
    fn operator_authored_mail_can_still_be_answered() {
        let root = temp_workspace("operator-reply");
        let state = CoordinationStoreState::default();
        for id in ["run_a", "run_b"] {
            register(&state, &root, id, None);
        }
        let instruction = send(&state, &root, CoordinationActor::Operator, "run_b", None).unwrap();
        let original = instruction.snapshot.envelopes[0].envelope.id.clone();
        // The operator has no Run address to reverse onto, so B answering an
        // operator instruction must not be read as a third party barging in.
        let reply = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::SendEnvelope {
                from: CoordinationActor::Run {
                    run_id: "run_b".into(),
                },
                to_run_id: "run_a".into(),
                kind: CoordinationEnvelopeKind::Answer,
                body: "Here is what the operator asked for".into(),
                reply_to: Some(original.clone()),
                correlation_id: None,
                idempotency_key: None,
                source_refs: vec![],
            },
        )
        .expect("a Run may answer operator-authored mail");
        // A's gate still stands: nobody invited this, so A reviews it.
        assert_eq!(
            reply.snapshot.envelopes.last().unwrap().delivery_state,
            CoordinationDeliveryState::Queued
        );
        // A Run that never received the instruction still cannot use its id.
        assert!(apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::SendEnvelope {
                from: CoordinationActor::Run {
                    run_id: "run_a".into(),
                },
                to_run_id: "run_b".into(),
                kind: CoordinationEnvelopeKind::Answer,
                body: "Not mine to answer".into(),
                reply_to: Some(original),
                correlation_id: None,
                idempotency_key: None,
                source_refs: vec![],
            },
        )
        .is_err());
    }

    #[test]
    fn a_pinned_wait_accepts_the_operators_answer_on_a_runs_behalf() {
        let entry = |from: CoordinationActor, reply_to: Option<&str>| CoordinationEnvelopeSnapshot {
            envelope: CoordinationEnvelope {
                id: "env_reply".into(),
                from,
                to_run_id: "run_a".into(),
                kind: CoordinationEnvelopeKind::Answer,
                body: "Answered".into(),
                reply_to: reply_to.map(str::to_string),
                correlation_id: None,
                idempotency_key: None,
                source_refs: vec![],
                created_at_ms: now_ms(),
            },
            delivery_state: CoordinationDeliveryState::Accepted,
            delivered_at_ms: None,
            acknowledged_at_ms: None,
        };
        let from_b = entry(
            CoordinationActor::Run {
                run_id: "run_b".into(),
            },
            Some("env_sent"),
        );
        let from_operator = entry(CoordinationActor::Operator, Some("env_sent"));
        let loose_operator = entry(CoordinationActor::Operator, None);

        // The Run's own answer matches either way.
        assert!(envelope_answers_wait(&from_b, Some("run_b"), Some("env_sent")));
        assert!(envelope_answers_wait(&from_b, Some("run_b"), None));
        // Waiting on the Envelope we sent, the operator may answer for B.
        assert!(envelope_answers_wait(
            &from_operator,
            Some("run_b"),
            Some("env_sent")
        ));
        // Unrelated operator mail does not end a wait for B.
        assert!(!envelope_answers_wait(&loose_operator, Some("run_b"), None));
        assert!(!envelope_answers_wait(
            &from_operator,
            Some("run_b"),
            Some("env_other")
        ));
    }

    #[test]
    fn empty_snapshot_is_read_only() {
        let root = temp_workspace("empty");
        let state = CoordinationStoreState::default();
        let snapshot = read_snapshot(&state, root.to_str().unwrap()).unwrap();
        assert_eq!(snapshot.schema_version, COORDINATION_SCHEMA_VERSION);
        assert_eq!(snapshot.next_seq, 0);
        assert!(snapshot.runs.is_empty());
        assert!(!root.join(".klide").exists());
    }

    #[test]
    fn registration_and_state_replay_survive_a_fresh_store_state() {
        crate::durable::wait_for_disk_here();
        let root = temp_workspace("replay");
        let state = CoordinationStoreState::default();
        register(&state, &root, "run_parent", None);
        register(&state, &root, "run_child", Some("run_parent"));
        apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::SetRunState {
                actor: CoordinationActor::Run {
                    run_id: "run_child".into(),
                },
                run_id: "run_child".into(),
                state: CoordinationRunState::Starting,
                reason: Some("provider boot".into()),
            },
        )
        .unwrap();

        let replayed =
            read_snapshot(&CoordinationStoreState::default(), root.to_str().unwrap()).unwrap();
        assert_eq!(replayed.next_seq, 3);
        let child = find_run(&replayed, "run_child").unwrap();
        assert_eq!(child.state, CoordinationRunState::Starting);
        assert_eq!(child.state_reason.as_deref(), Some("provider boot"));

        // A lost registration response can be retried after later state
        // events. Immutable metadata makes it the same intent; current state
        // must not make the retry fail or append another registration.
        let retry = register(&state, &root, "run_child", Some("run_parent"));
        assert!(retry.appended.is_none());
        assert_eq!(retry.snapshot.next_seq, 3);
    }

    #[test]
    fn parent_child_messages_are_durable_and_idempotent() {
        let root = temp_workspace("envelope");
        let state = CoordinationStoreState::default();
        register(&state, &root, "run_parent", None);
        register(&state, &root, "run_child", Some("run_parent"));

        let first = send(
            &state,
            &root,
            CoordinationActor::Run {
                run_id: "run_parent".into(),
            },
            "run_child",
            Some("question-1"),
        )
        .unwrap();
        assert!(first.appended.is_some());
        let second = send(
            &state,
            &root,
            CoordinationActor::Run {
                run_id: "run_parent".into(),
            },
            "run_child",
            Some("question-1"),
        )
        .unwrap();
        assert!(second.appended.is_none());
        assert_eq!(second.snapshot.envelopes.len(), 1);
        assert_eq!(second.snapshot.next_seq, 3);

        let error = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::SendEnvelope {
                from: CoordinationActor::Run {
                    run_id: "run_parent".into(),
                },
                to_run_id: "run_child".into(),
                kind: CoordinationEnvelopeKind::Instruction,
                body: "This is a different intent.".into(),
                reply_to: None,
                correlation_id: Some("investigation".into()),
                idempotency_key: Some("question-1".into()),
                source_refs: vec![],
            },
        )
        .unwrap_err();
        assert!(
            error.contains("already used for a different"),
            "got: {error}"
        );
    }

    #[test]
    fn workspace_peers_can_message_but_not_cancel_one_another() {
        let root = temp_workspace("authority");
        let state = CoordinationStoreState::default();
        register(&state, &root, "run_a", None);
        register(&state, &root, "run_b", None);

        // Two top-level Runs in one Workspace (two AI panels side by side)
        // are peers: messaging is allowed, and the label says so.
        let sent = send(
            &state,
            &root,
            CoordinationActor::Run {
                run_id: "run_a".into(),
            },
            "run_b",
            None,
        )
        .unwrap();
        assert_eq!(relation_label(&sent.snapshot, "run_a", "run_b"), "peer");
        assert_eq!(relation_label(&sent.snapshot, "run_a", "run_a"), "self");

        // A Run that was never registered is not a peer of anything.
        let error = send(
            &state,
            &root,
            CoordinationActor::Run {
                run_id: "run_a".into(),
            },
            "run_ghost",
            None,
        )
        .unwrap_err();
        assert!(error.contains("not registered"), "got: {error}");

        // Cancellation stays narrow: self or a direct child only.
        let error = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::RequestCancel {
                actor: CoordinationActor::Run {
                    run_id: "run_a".into(),
                },
                run_id: "run_b".into(),
                reason: None,
            },
        )
        .unwrap_err();
        assert!(error.contains("cannot cancel"), "got: {error}");
    }

    #[test]
    fn operator_can_steer_any_registered_run() {
        let root = temp_workspace("operator");
        let state = CoordinationStoreState::default();
        register(&state, &root, "run_a", None);
        register(&state, &root, "run_b", None);
        assert!(send(&state, &root, CoordinationActor::Operator, "run_b", None,).is_ok());
        let outcome = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::RequestCancel {
                actor: CoordinationActor::Operator,
                run_id: "run_a".into(),
                reason: Some("operator stopped the work".into()),
            },
        )
        .unwrap();
        assert!(find_run(&outcome.snapshot, "run_a")
            .unwrap()
            .cancel_request
            .is_some());
    }

    #[test]
    fn delivery_requires_the_recipient_and_preserves_lifecycle() {
        let root = temp_workspace("delivery");
        let state = CoordinationStoreState::default();
        register(&state, &root, "run_parent", None);
        register(&state, &root, "run_child", Some("run_parent"));
        let sent = send(
            &state,
            &root,
            CoordinationActor::Operator,
            "run_child",
            None,
        )
        .unwrap();
        let id = sent.snapshot.envelopes[0].envelope.id.clone();
        // The operator wrote it, so it needs no review.
        assert_eq!(
            sent.snapshot.envelopes[0].delivery_state,
            CoordinationDeliveryState::Accepted
        );

        let error = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::MarkEnvelopeDelivered {
                run_id: "run_parent".into(),
                envelope_id: id.clone(),
            },
        )
        .unwrap_err();
        assert!(error.contains("addressed Run"), "got: {error}");

        apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::MarkEnvelopeDelivered {
                run_id: "run_child".into(),
                envelope_id: id.clone(),
            },
        )
        .unwrap();
        let acknowledged = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::AcknowledgeEnvelope {
                run_id: "run_child".into(),
                envelope_id: id,
            },
        )
        .unwrap();
        assert_eq!(
            acknowledged.snapshot.envelopes[0].delivery_state,
            CoordinationDeliveryState::Acknowledged
        );
    }

    #[test]
    fn native_tool_views_stay_authorized_and_retry_delivered_inbox_entries() {
        let root = temp_workspace("native-tool-view");
        let state = CoordinationStoreState::default();
        register(&state, &root, "run_parent", None);
        register(&state, &root, "run_child", Some("run_parent"));
        register(&state, &root, "run_unrelated", None);

        let sent = send(
            &state,
            &root,
            CoordinationActor::Run {
                run_id: "run_parent".into(),
            },
            "run_child",
            Some("native-message"),
        )
        .unwrap();
        let visible = visible_runs_for(&sent.snapshot, "run_child").unwrap();
        let visible_ids = visible
            .iter()
            .map(|run| run.registration.run_id.as_str())
            .collect::<Vec<_>>();
        assert!(visible_ids.contains(&"run_parent"));
        assert!(visible_ids.contains(&"run_child"));
        // Same Workspace, so a top-level Run is a visible peer — labelled as
        // such rather than passed off as lineage.
        assert!(visible_ids.contains(&"run_unrelated"));
        assert_eq!(
            relation_label(&sent.snapshot, "run_child", "run_parent"),
            "parent"
        );
        assert_eq!(
            relation_label(&sent.snapshot, "run_parent", "run_child"),
            "child"
        );
        assert_eq!(
            relation_label(&sent.snapshot, "run_child", "run_unrelated"),
            "peer"
        );

        let envelope_id = sent.snapshot.envelopes[0].envelope.id.clone();
        // Another agent's words: the receiving side reviews first. Until then
        // the Run's inbox is empty and the review queue holds it.
        assert!(inbox_for(&sent.snapshot, "run_child").unwrap().is_empty());
        assert_eq!(awaiting_review_for(&sent.snapshot, "run_child").unwrap().len(), 1);
        let accepted = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::ReviewEnvelope {
                actor: CoordinationActor::Operator,
                run_id: "run_child".into(),
                envelope_id: envelope_id.clone(),
                accept: true,
            },
        )
        .unwrap();
        assert_eq!(inbox_for(&accepted.snapshot, "run_child").unwrap().len(), 1);
        let delivered = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::MarkEnvelopeDelivered {
                run_id: "run_child".into(),
                envelope_id: envelope_id.clone(),
            },
        )
        .unwrap();
        assert_eq!(
            inbox_for(&delivered.snapshot, "run_child").unwrap().len(),
            1,
            "delivered but unacknowledged messages must retry"
        );
        let acknowledged = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::AcknowledgeEnvelope {
                run_id: "run_child".into(),
                envelope_id,
            },
        )
        .unwrap();
        assert!(inbox_for(&acknowledged.snapshot, "run_child")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn review_gates_unsolicited_messages_and_waves_invited_replies_through() {
        let root = temp_workspace("review");
        let state = CoordinationStoreState::default();
        register(&state, &root, "run_a", None);
        register(&state, &root, "run_b", None);
        let question = send(
            &state,
            &root,
            CoordinationActor::Run { run_id: "run_a".into() },
            "run_b",
            Some("q1"),
        )
        .unwrap();
        let question_id = question.snapshot.envelopes[0].envelope.id.clone();
        assert_eq!(
            question.snapshot.envelopes[0].delivery_state,
            CoordinationDeliveryState::Queued
        );

        // Only the receiving side may review, and only while it is queued.
        let error = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::ReviewEnvelope {
                actor: CoordinationActor::Run { run_id: "run_a".into() },
                run_id: "run_b".into(),
                envelope_id: question_id.clone(),
                accept: true,
            },
        )
        .unwrap_err();
        assert!(error.contains("own envelopes"), "got: {error}");
        let declined = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::ReviewEnvelope {
                actor: CoordinationActor::Operator,
                run_id: "run_b".into(),
                envelope_id: question_id.clone(),
                accept: false,
            },
        )
        .unwrap();
        assert_eq!(
            declined.snapshot.envelopes[0].delivery_state,
            CoordinationDeliveryState::Declined
        );
        assert!(inbox_for(&declined.snapshot, "run_b").unwrap().is_empty());
        let error = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::MarkEnvelopeDelivered {
                run_id: "run_b".into(),
                envelope_id: question_id.clone(),
            },
        )
        .unwrap_err();
        assert!(error.contains("not been accepted"), "got: {error}");

        // A reply to something run_a itself asked skips run_a's review.
        let asked = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::SendEnvelope {
                from: CoordinationActor::Run { run_id: "run_b".into() },
                to_run_id: "run_a".into(),
                kind: CoordinationEnvelopeKind::Question,
                body: "May I?".into(),
                reply_to: None,
                correlation_id: None,
                idempotency_key: Some("q2".into()),
                source_refs: vec![],
            },
        )
        .unwrap();
        let asked_id = asked.snapshot.envelopes.last().unwrap().envelope.id.clone();
        let answered = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::SendEnvelope {
                from: CoordinationActor::Run { run_id: "run_a".into() },
                to_run_id: "run_b".into(),
                kind: CoordinationEnvelopeKind::Answer,
                body: "Yes.".into(),
                reply_to: Some(asked_id),
                correlation_id: None,
                idempotency_key: Some("a2".into()),
                source_refs: vec![],
            },
        )
        .unwrap();
        assert_eq!(
            answered.snapshot.envelopes.last().unwrap().delivery_state,
            CoordinationDeliveryState::Accepted
        );
    }

    #[test]
    fn journals_written_before_review_still_replay() {
        // Delivered straight from queued, as every journal did before review
        // existed. History is not corruption; only new deliveries need review.
        let lines = [
            r#"{"schemaVersion":1,"seq":1,"ts":1,"event":{"type":"run_registered","registration":{"runId":"run_a","workerKind":"harness"},"state":"working"}}"#,
            r#"{"schemaVersion":1,"seq":2,"ts":2,"event":{"type":"run_registered","registration":{"runId":"run_b","workerKind":"harness"},"state":"working"}}"#,
            r#"{"schemaVersion":1,"seq":3,"ts":3,"event":{"type":"envelope_queued","envelope":{"id":"env_1","from":{"type":"run","runId":"run_a"},"toRunId":"run_b","kind":"question","body":"ping","sourceRefs":[],"createdAtMs":3}}}"#,
            r#"{"schemaVersion":1,"seq":4,"ts":4,"event":{"type":"envelope_delivered","envelopeId":"env_1","runId":"run_b"}}"#,
            r#"{"schemaVersion":1,"seq":5,"ts":5,"event":{"type":"envelope_acknowledged","envelopeId":"env_1","runId":"run_b"}}"#,
        ];
        let events = lines
            .iter()
            .map(|line| serde_json::from_str::<CoordinationEventLine>(line).unwrap())
            .collect::<Vec<_>>();
        let snapshot = fold_events(&events).expect("pre-review history folds");
        assert_eq!(
            snapshot.envelopes[0].delivery_state,
            CoordinationDeliveryState::Acknowledged
        );
    }

    #[test]
    fn terminal_state_cannot_reopen() {
        let root = temp_workspace("terminal");
        let state = CoordinationStoreState::default();
        register(&state, &root, "run_one", None);
        for next in [
            CoordinationRunState::Starting,
            CoordinationRunState::Working,
            CoordinationRunState::Done,
        ] {
            apply_coordination_command(
                &state,
                root.to_str().unwrap(),
                CoordinationCommand::SetRunState {
                    actor: CoordinationActor::Run {
                        run_id: "run_one".into(),
                    },
                    run_id: "run_one".into(),
                    state: next,
                    reason: None,
                },
            )
            .unwrap();
        }
        let error = apply_coordination_command(
            &state,
            root.to_str().unwrap(),
            CoordinationCommand::SetRunState {
                actor: CoordinationActor::Operator,
                run_id: "run_one".into(),
                state: CoordinationRunState::Working,
                reason: None,
            },
        )
        .unwrap_err();
        assert!(
            error.contains("Invalid coordination state transition"),
            "got: {error}"
        );
    }

    #[test]
    fn result_is_structured_and_published_once() {
        let root = temp_workspace("result");
        let state = CoordinationStoreState::default();
        register(&state, &root, "run_one", None);
        let command = CoordinationCommand::PublishResult {
            run_id: "run_one".into(),
            status: CoordinationResultStatus::Succeeded,
            summary: "Implemented the parser and verified its fixtures.".into(),
            artifacts: vec![CoordinationArtifact {
                kind: CoordinationArtifactKind::File,
                reference: "src/parser.rs".into(),
                label: Some("parser".into()),
            }],
            source_refs: vec![CoordinationSourceRef {
                source_type: CoordinationSourceType::Transcript,
                id: "run_one:1-9".into(),
                label: None,
                path: None,
                line_start: None,
                line_end: None,
            }],
        };
        let first =
            apply_coordination_command(&state, root.to_str().unwrap(), command.clone()).unwrap();
        assert_eq!(first.snapshot.results.len(), 1);
        let second = apply_coordination_command(&state, root.to_str().unwrap(), command).unwrap();
        assert!(second.appended.is_none());
        assert_eq!(second.snapshot.results, first.snapshot.results);
    }

    #[test]
    fn strict_reader_rejects_corrupt_and_gapped_journals() {
        let root = temp_workspace("strict");
        let dir = root.join(".klide/coordination");
        std::fs::create_dir_all(&dir).unwrap();
        // A bad *final* line is the tolerated crash artefact; a bad line with
        // anything after it is interior corruption and refused.
        let good = CoordinationEventLine {
            schema_version: COORDINATION_SCHEMA_VERSION,
            seq: 0,
            ts: now_ms(),
            event: CoordinationEvent::RunRegistered {
                registration: registration("run_zero", None),
                state: CoordinationRunState::Queued,
            },
        };
        std::fs::write(
            dir.join("events.jsonl"),
            format!("not json\n{}\n", serde_json::to_string(&good).unwrap()),
        )
        .unwrap();
        let error = read_events_unlocked(root.to_str().unwrap()).unwrap_err();
        assert!(error.contains("corrupt at line 1"), "got: {error}");

        let line = CoordinationEventLine {
            schema_version: COORDINATION_SCHEMA_VERSION,
            seq: 2,
            ts: now_ms(),
            event: CoordinationEvent::RunRegistered {
                registration: registration("run_one", None),
                state: CoordinationRunState::Queued,
            },
        };
        std::fs::write(
            dir.join("events.jsonl"),
            format!("{}\n", serde_json::to_string(&line).unwrap()),
        )
        .unwrap();
        let error = read_events_unlocked(root.to_str().unwrap()).unwrap_err();
        assert!(error.contains("expected seq 0, found 2"), "got: {error}");

        let line = CoordinationEventLine {
            schema_version: 0,
            seq: 0,
            ts: now_ms(),
            event: CoordinationEvent::RunRegistered {
                registration: registration("run_one", None),
                state: CoordinationRunState::Queued,
            },
        };
        std::fs::write(
            dir.join("events.jsonl"),
            format!("{}\n", serde_json::to_string(&line).unwrap()),
        )
        .unwrap();
        let error = read_events_unlocked(root.to_str().unwrap()).unwrap_err();
        assert!(
            error.contains("unsupported schemaVersion 0"),
            "got: {error}"
        );
    }

    #[test]
    fn torn_final_line_is_dropped_and_the_journal_stays_writable() {
        crate::durable::wait_for_disk_here();
        let root = temp_workspace("torn");
        let state = CoordinationStoreState::default();
        register(&state, &root, "run_one", None);
        let path = root.join(".klide/coordination/events.jsonl");
        let mut raw = std::fs::read_to_string(&path).unwrap();
        // A crash between write and flush leaves a half line at the very end.
        raw.push_str("{\"schemaVersion\":1,\"seq\":1,\"ts\":1,\"ev");
        std::fs::write(&path, raw).unwrap();

        let snapshot = read_snapshot(&state, root.to_str().unwrap()).unwrap();
        assert_eq!(snapshot.runs.len(), 1);
        assert_eq!(snapshot.next_seq, 1);

        // The next command appends after the torn line with the seq the
        // parsed events expect, and every later reader agrees.
        let outcome = register(&state, &root, "run_two", None);
        assert_eq!(outcome.snapshot.runs.len(), 2);
        assert_eq!(
            read_snapshot(&state, root.to_str().unwrap())
                .unwrap()
                .runs
                .len(),
            2
        );
    }

    /// Run `body` on its own thread and fail — rather than hang the suite —
    /// if it has not finished within `limit`.
    fn within<T: Send + 'static>(
        limit: std::time::Duration,
        body: impl FnOnce() -> T + Send + 'static,
    ) -> T {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(body());
        });
        rx.recv_timeout(limit)
            .expect("coordination test body hung or panicked")
    }

    fn event_line(seq: u64, run_id: &str) -> String {
        serde_json::to_string(&CoordinationEventLine {
            schema_version: COORDINATION_SCHEMA_VERSION,
            seq,
            ts: now_ms(),
            event: CoordinationEvent::RunRegistered {
                registration: registration(run_id, None),
                state: CoordinationRunState::Queued,
            },
        })
        .unwrap()
    }

    #[test]
    fn two_stores_on_one_journal_keep_seq_monotonic() {
        // Two stores stand in for two processes (a dev build and an installed
        // Klide on one repository): they share no memory, only the file.
        let root = temp_workspace("two-stores");
        register(&CoordinationStoreState::default(), &root, "run_seed", None);
        let root_text = root.to_str().unwrap().to_string();
        within(std::time::Duration::from_secs(120), move || {
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let writers: Vec<_> = ["a", "b"]
                .into_iter()
                .map(|side| {
                    let barrier = barrier.clone();
                    let root = root_text.clone();
                    std::thread::spawn(move || {
                        let store = CoordinationStoreState::default();
                        barrier.wait();
                        for index in 0..50 {
                            apply_coordination_command(
                                &store,
                                &root,
                                CoordinationCommand::RegisterRun {
                                    registration: registration(
                                        &format!("run_{side}_{index}"),
                                        None,
                                    ),
                                    initial_state: None,
                                },
                            )
                            .unwrap();
                        }
                    })
                })
                .collect();
            for writer in writers {
                writer.join().expect("writer thread");
            }
        });
        let events = read_events_unlocked(root.to_str().unwrap()).unwrap();
        assert_eq!(events.len(), 101);
        assert!(events
            .iter()
            .enumerate()
            .all(|(index, line)| line.seq == index as u64));
    }

    #[test]
    fn a_foreign_lock_holder_blocks_the_writer_until_it_lets_go() {
        let root = temp_workspace("lock-held");
        register(&CoordinationStoreState::default(), &root, "run_one", None);
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(root.join(".klide/coordination/events.lock"))
            .unwrap();
        lock.lock().unwrap();

        let (tx, rx) = std::sync::mpsc::channel();
        let root_text = root.to_str().unwrap().to_string();
        std::thread::spawn(move || {
            let outcome = apply_coordination_command(
                &CoordinationStoreState::default(),
                &root_text,
                CoordinationCommand::RegisterRun {
                    registration: registration("run_two", None),
                    initial_state: None,
                },
            );
            let _ = tx.send(outcome);
        });
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(300)).is_err(),
            "the writer appended while another process held the journal lock"
        );
        lock.unlock().unwrap();
        let outcome = rx
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("writer never resumed after the lock was released")
            .unwrap();
        assert_eq!(outcome.appended.unwrap().seq, 1);
    }

    #[test]
    fn memo_folds_forward_after_a_foreign_append() {
        let root = temp_workspace("fold-forward");
        let here = CoordinationStoreState::default();
        let there = CoordinationStoreState::default();
        register(&here, &root, "run_one", None);
        assert_eq!(read_snapshot(&here, root.to_str().unwrap()).unwrap().next_seq, 1);
        register(&there, &root, "run_two", None);
        let snapshot = read_snapshot(&here, root.to_str().unwrap()).unwrap();
        assert_eq!(snapshot.next_seq, 2);
        assert!(find_run(&snapshot, "run_two").is_some());

        // The strict reader's rules hold for the lines folded forward too.
        let path = root.join(".klide/coordination/events.jsonl");
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        std::io::Write::write_all(&mut file, format!("{}\n", event_line(5, "run_gap")).as_bytes())
            .unwrap();
        let error = read_snapshot(&here, root.to_str().unwrap()).unwrap_err();
        assert!(error.contains("expected seq 2, found 5"), "got: {error}");
    }

    #[test]
    fn memo_invalidates_when_the_journal_inode_changes() {
        let root = temp_workspace("inode");
        let state = CoordinationStoreState::default();
        register(&state, &root, "run_one", None);
        register(&state, &root, "run_two", None);
        let path = root.join(".klide/coordination/events.jsonl");
        // A different file, longer than what was consumed, published by
        // rename: reading forward from the old offset would land mid-line.
        let first = std::fs::read_to_string(&path)
            .unwrap()
            .lines()
            .next()
            .unwrap()
            .to_string();
        let replacement = format!(
            "{first}\n{}\n",
            event_line(1, "run_replacement_with_a_much_longer_identity")
        );
        crate::durable::write_atomic(&path, replacement.as_bytes()).unwrap();
        let snapshot = read_snapshot(&state, root.to_str().unwrap()).unwrap();
        assert_eq!(snapshot.next_seq, 2);
        assert!(find_run(&snapshot, "run_two").is_none());
        assert!(find_run(&snapshot, "run_replacement_with_a_much_longer_identity").is_some());
    }

    #[cfg(unix)]
    #[test]
    fn torn_tail_repair_keeps_the_journal_private() {
        crate::durable::wait_for_disk_here();
        use std::os::unix::fs::PermissionsExt;
        let root = temp_workspace("torn-private");
        let state = CoordinationStoreState::default();
        register(&state, &root, "run_one", None);
        let path = root.join(".klide/coordination/events.jsonl");
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&path), 0o600);
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        std::io::Write::write_all(&mut file, b"{\"schemaVersion\":1,\"seq\":1,\"ev").unwrap();
        drop(file);

        register(&state, &root, "run_two", None);
        assert_eq!(mode(&path), 0o600, "the repair published a world-readable journal");
        assert_eq!(read_events_unlocked(root.to_str().unwrap()).unwrap().len(), 2);
        assert_eq!(mode(&root.join(".klide/coordination/events.lock")), 0o600);
    }

    #[test]
    fn an_unterminated_final_event_is_terminated_before_append() {
        // A whole event missing only its newline used to pass the repair, and
        // the next append glued itself onto the same line.
        let root = temp_workspace("unterminated");
        let dir = root.join(".klide/coordination");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("events.jsonl"), event_line(0, "run_one")).unwrap();
        let state = CoordinationStoreState::default();
        register(&state, &root, "run_two", None);
        let events = read_events_unlocked(root.to_str().unwrap()).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[1].seq, 1);
    }

    #[test]
    fn apply_wakes_a_waiting_reader() {
        let root = temp_workspace("wake");
        let state = CoordinationStoreState::default();
        let mut changes = subscribe_changes(&state, root.to_str().unwrap()).unwrap();
        let writer = state.clone();
        let root_text = root.to_str().unwrap().to_string();
        let woke = within(std::time::Duration::from_secs(30), move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_time()
                .build()
                .unwrap();
            runtime.block_on(async move {
                let wait = tokio::time::timeout(
                    std::time::Duration::from_secs(10),
                    changes.changed(),
                );
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                    apply_coordination_command(
                        &writer,
                        &root_text,
                        CoordinationCommand::RegisterRun {
                            registration: registration("run_one", None),
                            initial_state: None,
                        },
                    )
                    .unwrap();
                });
                wait.await.map(|changed| {
                    changed.unwrap();
                    *changes.borrow()
                })
            })
        });
        assert_eq!(woke.expect("no wake within 10 s"), 1);
    }

    #[test]
    fn a_submodule_keeps_its_own_coordination_store() {
        let base = temp_workspace("submodule");
        let superproject = base.join("super");
        let submodule = superproject.join("vendor/lib");
        std::fs::create_dir_all(superproject.join(".git/modules/vendor/lib")).unwrap();
        std::fs::create_dir_all(&submodule).unwrap();
        std::fs::write(
            submodule.join(".git"),
            "gitdir: ../../.git/modules/vendor/lib\n",
        )
        .unwrap();
        let state = CoordinationStoreState::default();
        register(&state, &submodule, "run_one", None);
        assert!(submodule.join(".klide/coordination/events.jsonl").exists());
        assert!(!superproject.join(".klide").exists());
    }

    #[test]
    fn linked_worktrees_share_the_main_coordination_store() {
        let base = temp_workspace("worktree");
        let main = base.join("main");
        let linked = base.join("linked");
        std::fs::create_dir_all(main.join(".git/worktrees/linked")).unwrap();
        std::fs::create_dir_all(&linked).unwrap();
        std::fs::write(
            linked.join(".git"),
            format!("gitdir: {}\n", main.join(".git/worktrees/linked").display()),
        )
        .unwrap();
        let state = CoordinationStoreState::default();
        register(&state, &linked, "run_one", None);
        assert!(main.join(".klide/coordination/events.jsonl").exists());
        assert!(!linked.join(".klide").exists());
        assert_eq!(
            read_snapshot(&state, main.to_str().unwrap())
                .unwrap()
                .runs
                .len(),
            1
        );
    }

    #[test]
    fn event_wire_uses_tagged_snake_case_and_camel_case_fields() {
        let event = CoordinationEvent::RunStateChanged {
            actor: CoordinationActor::Run {
                run_id: "run_one".into(),
            },
            run_id: "run_one".into(),
            from_state: CoordinationRunState::Starting,
            to_state: CoordinationRunState::Working,
            reason: None,
        };
        let value = serde_json::to_value(event).unwrap();
        assert_eq!(value["type"], "run_state_changed");
        assert_eq!(value["runId"], "run_one");
        assert_eq!(value["fromState"], "starting");
        assert_eq!(value["toState"], "working");
        assert!(value.get("reason").is_none());
        assert_eq!(value["actor"]["type"], "run");
        assert_eq!(value["actor"]["runId"], "run_one");
    }

    #[test]
    fn frontend_event_mirror_matches_the_rust_journal_vocabulary() {
        let source = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/agent/coordination.ts"),
        )
        .expect("read coordination TypeScript mirror");
        let marker = "export type CoordinationEvent =";
        let start = source.find(marker).expect("CoordinationEvent mirror") + marker.len();
        let end = source[start..]
            .find("\nexport type CoordinationEventLine")
            .map(|offset| start + offset)
            .expect("end of CoordinationEvent mirror");
        let union = &source[start..end];
        let mut frontend = union
            .match_indices("type: \"")
            .map(|(index, matched)| {
                let rest = &union[index + matched.len()..];
                rest[..rest.find('"').expect("event type closing quote")].to_string()
            })
            .collect::<Vec<_>>();
        frontend.sort();
        frontend.dedup();
        let mut backend = rust_event_types();
        backend.sort();
        assert_eq!(
            backend, frontend,
            "CoordinationEvent drifted between Rust and TypeScript"
        );
    }

    #[test]
    fn published_schemas_are_valid_json() {
        for name in [
            "klide-coordination-command.schema.json",
            "klide-coordination-event.schema.json",
            "klide-coordination-snapshot.schema.json",
            "klide-coordination-send-receipt.schema.json",
        ] {
            let path = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../schemas")
                .join(name);
            let raw = std::fs::read_to_string(&path)
                .unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
            serde_json::from_str::<serde_json::Value>(&raw)
                .unwrap_or_else(|error| panic!("parse {}: {error}", path.display()));
        }
    }
}
