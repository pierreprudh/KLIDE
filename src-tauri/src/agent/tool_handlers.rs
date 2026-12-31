//! The per-capability tool-call ceremony: what happens between the run
//! loop deciding a call may execute and the uniform emit/append of its
//! result. One handler per Tool capability — Pause (question / subagent /
//! advisor), Command, Network, Write — plus the loop monitor's advisor
//! escalation, which reuses the same pause. Execution itself stays in the
//! registry (tools.rs); mode gating stays in run_core; this module owns
//! only the ceremony: permission gates, pauses, checkpoints, rejection
//! memory.

use super::*;
use super::types::QuestionChoices;
use crate::coordination::ops;

/// The ceremony every Pause tool performs.
///
/// All four of them — question, subagent, advisor, and the advisor escalation the
/// loop monitor triggers — did the same six steps, and the closure that stashes
/// the reply channel was byte-identical in each. What differs is only which args
/// they read, which two events they emit, and what a skipped answer means.
///
/// Note the status: all four report `WaitingForPermission`, even though only one
/// of them is a permission. That is the wire vocabulary being narrower than the
/// states it has to describe (`AgentRunStatus` has no `WaitingForUser`), not a
/// choice worth preserving — but widening it is a wire change with a frontend
/// mirror, so it stays as-is here and is written down instead of re-derived four
/// times.
///
/// `Ok(None)` means the run was cancelled while parked.
async fn run_pause_tool<E, R, S>(
    ctx: &ToolCtx<'_>,
    call: &NormalizedToolCall,
    emit: &mut E,
    key_prefix: &str,
    default_answer: &str,
    requested: R,
    resolved: S,
) -> Result<Option<String>, String>
where
    E: FnMut(AgentEvent) -> Result<(), String>,
    R: FnOnce(&str) -> AgentEvent,
    S: FnOnce(&str, &str) -> AgentEvent,
{
    let request_id = format!("{key_prefix}_{}_{}", ctx.id, call.id);

    let answer = match pause_for_user(
        ctx.sup,
        ctx.id,
        AgentRunStatus::WaitingForPermission,
        requested(&request_id),
        default_answer,
        ctx.cancel,
        emit,
        |handle, tx| {
            *handle.pending_question.lock().unwrap() = Some(tx);
        },
    )
    .await?
    {
        PauseOutcome::Cancelled => return Ok(None),
        PauseOutcome::Resolved(answer) => answer,
    };

    emit(resolved(&request_id, &answer))?;
    Ok(Some(answer))
}

/// `Cancelled`.
pub(super) async fn process_pause_tool<E>(
    ctx: &ToolCtx<'_>,
    call: &NormalizedToolCall,
    emit: &mut E,
) -> Result<ToolOutcome, String>
where
    E: FnMut(AgentEvent) -> Result<(), String>,
{
    let question = call
        .input
        .get("question")
        .and_then(|v| v.as_str())
        .unwrap_or("(empty question)")
        .to_string();
    // Up to four short answers, drawn as rows. More than that is a menu, not
    // a question, and the card has no room for one.
    let options: Vec<String> = call
        .input
        .get("choices")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .take(4)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let choices = (!options.is_empty()).then(|| QuestionChoices {
        options,
        more_models_from: None,
        kind: None,
        preselected: None,
        preselected_model: None,
    });
    let Some(answer) = run_pause_tool(
        ctx,
        call,
        emit,
        "q",
        "(skipped)",
        |request_id| AgentEvent::UserQuestionRequested {
            run_id: ctx.id.to_string(),
            request_id: request_id.to_string(),
            question: question.clone(),
            choices: choices.clone(),
            ts: now_ms(),
        },
        |request_id, answer| AgentEvent::UserQuestionResolved {
            run_id: ctx.id.to_string(),
            request_id: request_id.to_string(),
            answer: answer.to_string(),
            via: None,
            ts: now_ms(),
        },
    )
    .await?
    else {
        return Ok(ToolOutcome::Cancelled);
    };

    Ok(ToolOutcome::Produced(ToolResult {
        ok: true,
        content: if answer == "(skipped)" {
            "[user skipped this question]".to_string()
        } else {
            answer
        },
        metadata: None,
    }))
}

/// Subagent spawn tool (`spawn_subagent`): delegate a focused investigation to
/// a named subagent and feed its report back as this tool's result.
///
/// The harness owns the whole exchange. It resolves the role from the Rust
/// registry, composes the child prompt from *this* run's system prompt, and
/// drives the child Run to completion through the supervisor seam — so the pair
/// survives a panel unmount, a webview reload, and a reattach. It is not a
/// frontend-owned exchange. Worker selection and dispatch approval wait on
/// the operator; while the child runs, the parent reports `Paused`.
///
/// Cancelling the parent cancels the child too, then bubbles up as `Cancelled`.
pub(super) async fn process_subagent_tool<E>(
    ctx: &ToolCtx<'_>,
    call: &NormalizedToolCall,
    emit: &mut E,
) -> Result<ToolOutcome, String>
where
    E: FnMut(AgentEvent) -> Result<(), String>,
{
    let subagent = call
        .input
        .get("subagent")
        .and_then(|v| v.as_str())
        .unwrap_or("explorer")
        .to_string();
    let task = call
        .input
        .get("task")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let worker_arg = call
        .input
        .get("worker")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|w| !w.is_empty());
    let model_arg = call
        .input
        .get("model")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|m| !m.is_empty());
    let background = call
        .input
        .get("background")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let source_ref = match call.input.get("source_ref") {
        None => None,
        Some(value) => match value.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            Some(source) => Some(source.to_string()),
            None => return Ok(ToolOutcome::Produced(ToolResult {
                ok: false,
                content: "source_ref must name a Git commit or branch; omit it to start from HEAD.".into(),
                metadata: None,
            })),
        },
    };

    // An unknown role is a model mistake, not a run failure: name the ones that
    // exist and let it try again.
    let Some(def) = subagents::resolve(&subagent) else {
        return Ok(ToolOutcome::Produced(ToolResult {
            ok: false,
            content: format!(
                "Unknown subagent \"{subagent}\". Available subagents: {}.",
                subagents::worker_selectable_ids().join(", ")
            ),
            metadata: None,
        }));
    };
    // A worker is a Delegate CLI or a hosted API provider, named by its id.
    // Same rule as roles: an unknown one is answered with the list, never with
    // a dead parent run.
    let mut worker: Option<subagents::Worker> = match worker_arg {
        None => None,
        Some(id) => match subagents::resolve_worker(id) {
            Some(worker) => Some(worker),
            None => {
                return Ok(ToolOutcome::Produced(ToolResult {
                    ok: false,
                    content: format!(
                        "Unknown worker \"{id}\". Workers are the CLI agents and API providers Klide can run: {}.",
                        subagents::worker_ids().join(", ")
                    ),
                    metadata: None,
                }));
            }
        },
    };
    // Without a worker the tool promises the child cannot edit, so an editing
    // role with no worker is a question, not a refusal — and every dispatch is
    // a question: which agent should take this, and on which of its models.
    // The card walks the two steps itself, with a way back from the model step
    // to change the agent, and answers with both at once. What the call named
    // is only a pre-selection: the card opens on the model step with that
    // agent and that model current, so one click confirms Kit's choice and
    // another changes it. The operator always sees who is about to be sent.
    let mut chosen_model: Option<String> = model_arg.map(str::to_string);
    let needs_worker = worker.is_none() && !subagents::is_model_selectable(def);
    if source_ref.is_some() && worker.is_none() && !needs_worker {
        return Ok(ToolOutcome::Produced(ToolResult {
            ok: false,
            content: "source_ref requires a worker with its own Git worktree. Name a worker to inspect another worker's commit.".into(),
            metadata: None,
        }));
    }
    // A background dispatch is a worker the parent does not wait for. An
    // in-model child has no worker to hand off to and no card that could say
    // "in the background", so it stays a foreground call.
    if background && worker.is_none() && !needs_worker {
        return Ok(ToolOutcome::Produced(ToolResult {
            ok: false,
            content: "background requires a worker. Name one (or let the user pick on the card), or run the read-only subagent in the foreground.".into(),
            metadata: None,
        }));
    }
    // The one case with nothing to ask: the user already said it. When the
    // user's own words name the agent — and the model, or it is a CLI that
    // has its own default — Kit passing them on is not a decision to confirm.
    let settled_by_user = worker.is_some_and(|w| {
        user_named_dispatch(&ctx.request.initial_text, w, chosen_model.as_deref())
    });
    if (needs_worker || worker.is_some()) && !settled_by_user {
        let mut options = available_worker_ids(ctx.sup, ctx.request.workspace_root.as_deref()).await;
        if options.is_empty() {
            options = subagents::worker_ids().into_iter().map(str::to_string).collect();
        }
        if let Some(named) = worker.map(|w| w.id().to_string()) {
            if !options.contains(&named) {
                options.insert(0, named);
            }
        }
        // A card of rows is a which-question, never a yes/no: with Kit's
        // pick current, "which model" still reads right and "send X?" does not.
        let question = match worker {
            Some(worker) => format!("Which model should {} use as {}?", worker.label(), def.id),
            None => format!("Which agent should take this as {}, and on which model?", def.id),
        };
        let Some(answer) = run_pause_tool(
            ctx,
            call,
            emit,
            "q",
            "(skipped)",
            |request_id| AgentEvent::UserQuestionRequested {
                run_id: ctx.id.to_string(),
                request_id: request_id.to_string(),
                question,
                choices: Some(QuestionChoices {
                    options: options.clone(),
                    more_models_from: worker.map(|w| w.id().to_string()),
                    kind: Some("dispatch".to_string()),
                    preselected: worker.map(|w| w.id().to_string()),
                    preselected_model: chosen_model.clone(),
                }),
                ts: now_ms(),
            },
            |request_id, answer| AgentEvent::UserQuestionResolved {
                run_id: ctx.id.to_string(),
                request_id: request_id.to_string(),
                answer: answer.to_string(),
                via: None,
                ts: now_ms(),
            },
        )
        .await?
        else {
            return Ok(ToolOutcome::Cancelled);
        };
        let (picked_worker, picked_model) = parse_dispatch_answer(&answer);
        match picked_worker.as_deref().and_then(subagents::resolve_worker) {
            Some(picked) => worker = Some(picked),
            None if worker.is_some() => {}
            None => {
                return Ok(ToolOutcome::Produced(ToolResult {
                    ok: false,
                    content: format!(
                        "The user did not pick a worker for \"{}\". Pick a read-only subagent ({}) \
                         instead, or ask them how they would like it done.",
                        def.id,
                        subagents::model_selectable_ids().join(", ")
                    ),
                    metadata: None,
                }));
            }
        }
        // A picked model replaces the call's; picking a CLI's "default" clears
        // it; no pick (skipped) keeps whatever the call named.
        if let Some(picked) = picked_model {
            chosen_model = (!picked.eq_ignore_ascii_case(crate::delegate::CLI_DEFAULT_MODEL))
                .then_some(picked);
        }
    }
    // An API worker has no default to fall back on: with no model picked,
    // take the first the provider lists, and say so when it lists none.
    if let (Some(subagents::Worker::Api(entry)), None) = (worker, chosen_model.as_deref()) {
        let listed = crate::models::ai_provider_models(entry.id.to_string())
            .await
            .unwrap_or_default();
        match listed.into_iter().next() {
            Some(first) => chosen_model = Some(first),
            None => {
                return Ok(ToolOutcome::Produced(ToolResult {
                    ok: false,
                    content: format!(
                        "{} lists no models here, so the worker has nothing to run on. Name one \
                         with `model`, or pick another worker.",
                        subagents::api_provider_label(entry.id)
                    ),
                    metadata: None,
                }));
            }
        }
    }
    // Rechecked now, with the model it will run on: the card may have been
    // open long enough for a login to lapse or a server to stop.
    if let Some(worker) = worker {
        let readiness = ctx.sup.worker_readiness(
            worker.id(),
            chosen_model.as_deref(),
            ctx.request.workspace_root.as_deref(),
        )
        .await;
        if readiness.blocks_dispatch() {
            return Ok(ToolOutcome::Produced(ToolResult {
                ok: false,
                content: format!("{} cannot start: {} No worker was started.", worker.label(), readiness.reason),
                metadata: None,
            }));
        }
    }
    let request_id = format!("sub_{}_{}", ctx.id, call.id);
    let dispatch = dispatch_cancel::Dispatch::register(&request_id)?;
    let child_cancel = dispatch.cancel.clone();
    let mut announced = false;
    let model_arg: Option<&str> = chosen_model.as_deref();

    // A worker is dispatched, not spawned: the user approves it first, and it
    // gets a worktree of its own. Both happen here, before anything starts.
    let mut branch: Option<String> = None;
    let mut child_root = ctx.request.workspace_root.clone();
    let mut worktree_path: Option<String> = None;
    let mut source_commit: Option<String> = None;
    let mut setup_script: Option<String> = None;
    // The project's own check, from the same recipe; Settings' "test after
    // edit" when the project names none. Shown on the card, run once the
    // worker reports — the string approved here, never a re-read.
    let mut check_command: Option<String> = None;
    let worker_label = worker.map(|w| w.label());
    // Set by the dispatch card's answer, read when the worker's spec is built.
    let mut dispatch_full_auto = false;
    if let Some(worker) = worker {
        let label = worker_label.clone().unwrap_or_default();
        let Some(root) = ctx.request.workspace_root.clone() else {
            return Ok(ToolOutcome::Produced(ToolResult {
                ok: false,
                content: format!(
                    "{label} needs an open project to work in, and this conversation has none."
                ),
                metadata: None,
            }));
        };
        let planned_branch = subagents::worker_branch(&task, &request_id);
        let probe_root = root.clone();
        let is_repo = crate::blocking::run_infallible(move || is_git_repository(&probe_root)).await;
        if is_repo {
            let probe_root = root.clone();
            let source = source_ref.clone().unwrap_or_else(|| "HEAD".to_string());
            match crate::blocking::run(move || crate::git::resolve_worktree_source(&probe_root, &source)).await {
                Ok(commit) => source_commit = Some(commit),
                Err(error) => return Ok(ToolOutcome::Produced(ToolResult {
                    ok: false,
                    content: format!("Could not resolve worker source `{}`: {error}. No worker was started.", source_ref.as_deref().unwrap_or("HEAD")),
                    metadata: None,
                })),
            }
            // The recipe's setup script is part of what the card approves: it
            // is shown there and run before the worker, never skipped silently.
            let probe_root = root.clone();
            match crate::blocking::run(move || {
                let toplevel = crate::git::git_output(&probe_root, &["rev-parse", "--show-toplevel"])?;
                let root = toplevel.trim();
                Ok::<_, String>((crate::worktree_setup::reviewable_script(root)?, crate::worktree_setup::reviewable_check(root)?))
            }).await {
                Ok((script, check)) => {
                    setup_script = script;
                    check_command = check.or_else(|| {
                        ctx.request.test_after_edit_command.clone().filter(|c| !c.trim().is_empty())
                    });
                }
                Err(error) => return Ok(ToolOutcome::Produced(ToolResult {
                    ok: false,
                    content: format!("{error} (.klide/worktree.json). No worker was started."),
                    metadata: None,
                })),
            }
        } else if source_ref.is_some() {
            return Ok(ToolOutcome::Produced(ToolResult {
                ok: false,
                content: "source_ref requires a Git repository. No worker was started.".into(),
                metadata: None,
            }));
        }
        let where_it_works = format!(
            "{}{}",
            if background { "in the background " } else { "" },
            if is_repo {
                format!("in a new worktree on branch `{planned_branch}` from commit `{}`", source_commit.as_deref().unwrap())
            } else {
                "directly in the project folder (not a Git repository, so no worktree can isolate it)"
                    .to_string()
            }
        );
        // An API worker is named with its model — the model is the whole
        // difference between one Anthropic dispatch and another.
        let who = match (worker.is_delegate(), model_arg) {
            (false, Some(model)) => format!("{label} ({model})"),
            _ => label.clone(),
        };
        let how_it_edits = if worker.is_delegate() {
            format!(
                "{label} runs as its own Run with its own tools and auto-accepted edits; nothing it \
                 writes passes through this conversation's diff review."
            )
        } else {
            format!(
                "{label} runs Klide's own tools as its own Run, with edits applied and commands run \
                 without asking; nothing it does passes through this conversation's review."
            )
        };

        // The gate. Always asked, never remembered: the full-auto rung excludes
        // subagents by design, and a dispatch approved once says nothing about
        // the next task the model wants to hand off. The card's `input` carries
        // the worker so the frontend can draw it as a dispatch, not a command.
        let perm = PermissionRequest {
            id: permission::request_id(ctx, call),
            run_id: ctx.id.to_string(),
            tool_call_id: call.id.clone(),
            tool_name: call.name.clone(),
            input: serde_json::json!({
                "worker": worker.id(),
                "workerLabel": label,
                "subagent": def.id,
                "task": task,
                "branch": is_repo.then(|| planned_branch.clone()),
                "cwd": root,
                "model": model_arg,
                "sourceRef": source_ref,
                "sourceCommit": source_commit,
                "background": background,
                "setupScript": setup_script,
                "checkCommand": check_command,
            }),
            summary: format!("Dispatch {who} as {} {where_it_works}", def.id),
            reason: format!(
                "{}{}{} {how_it_edits} {}{} Dispatch approvals are never remembered.",
                setup_script.as_ref().map(|script| format!(
                    "Runs the worktree setup `{}` first; if it fails, no worker starts. ",
                    script.trim()
                )).unwrap_or_default(),
                check_command.as_ref().map(|check| format!(
                    "Checks with `{}` in its worktree when it reports. ",
                    check.trim()
                )).unwrap_or_default(),
                source_commit.as_ref().map(|commit| format!(
                    "Starts at {commit} (committed files only)."
                )).unwrap_or_default(),
                if is_repo { "Review and merge its branch when ready." }
                else { "Edits are made directly in this folder." },
                if background {
                    " This conversation does not wait for it: the report is delivered here when it settles, and Mission Control shows it meanwhile."
                } else { "" }
            ),
            options: worker_gate_options(),
        };
        match permission::run_gate(ctx, call, None, perm, emit).await? {
            permission::GateDecision::Cancelled => return Ok(ToolOutcome::Cancelled),
            permission::GateDecision::Rejected => {
                return Ok(ToolOutcome::Produced(ToolResult {
                    ok: false,
                    content: format!(
                        "The user declined to dispatch {label}. Do the task another way, or ask \
                         them how they would like it done."
                    ),
                    metadata: None,
                }));
            }
            permission::GateDecision::Approved { worker_full_auto: chosen, .. } => dispatch_full_auto = chosen,
        }

        if is_repo {
            // The same door the AI panel and Mission Control use for an isolated
            // Run, minus its background setup: the script the card showed runs
            // below, to completion, so a broken setup costs no model tokens. A
            // failure here is the tool's failure, not the run's.
            let quiet: crate::git::SetupNotify = std::sync::Arc::new(|_| {});
            let port = match crate::git::worktree_add_from_commit_core(root.clone(), planned_branch.clone(), None, None, quiet, source_commit.clone()).await {
                Ok(info) => {
                    branch = Some(info.branch.clone());
                    child_root = Some(info.path.clone());
                    worktree_path = Some(info.path);
                    info.port
                }
                Err(err) => {
                    return Ok(ToolOutcome::Produced(ToolResult {
                        ok: false,
                        content: format!("Could not create a worktree for {label}: {err}"),
                        metadata: None,
                    }));
                }
            };
            // The approved dispatch has an address before setup starts, so
            // its Cancel button can target this worker without stopping Kit.
            emit(AgentEvent::SubagentRequested {
                run_id: ctx.id.to_string(), request_id: request_id.clone(),
                subagent: def.id.to_string(), task: task.clone(),
                worker: Some(worker.id().to_string()), branch: branch.clone(),
                model: model_arg.map(str::to_string), background, ts: now_ms(),
            })?;
            announced = true;
            if let (Some(script), Some(dir), Some(on_branch)) = (setup_script.clone(), worktree_path.clone(), branch.clone()) {
                emit(AgentEvent::ToolProgress {
                    preview_inspection: None,
                    run_id: ctx.id.to_string(),
                    tool_call_id: call.id.clone(),
                    message: "Running setup…".into(),
                    ts: now_ms(),
                })?;
                let started = std::time::Instant::now();
                let setup = run_approved_setup(&root, &script, &dir, &on_branch, port, &child_cancel);
                tokio::pin!(setup);
                let outcome = tokio::select! {
                    outcome = &mut setup => outcome,
                    _ = ctx.cancel.cancelled() => {
                        child_cancel.cancel();
                        // Wait for process-group cleanup before settling the parent.
                        let _ = setup.await;
                        run_host::finish_unstarted(ctx.sup, ctx.runs_dir, &request_id,
                            "Cancelled during setup when the parent stopped.", true).await?;
                        return Ok(ToolOutcome::Cancelled);
                    }
                };
                if let Err(output) = outcome {
                    let state = if child_cancel.is_cancelled() { "was cancelled" } else { "failed" };
                    run_host::finish_unstarted(ctx.sup, ctx.runs_dir, &request_id,
                        &format!("Setup {state} before the worker started.\n{output}"), child_cancel.is_cancelled()).await?;
                    return Ok(ToolOutcome::Produced(ToolResult {
                        ok: false,
                        content: format!(
                            "The worktree setup {state}, so {label} was not started and no model \
                             tokens were spent. The worktree is kept at {} for a look.\n\n{output}",
                            worktree_path.as_deref().unwrap_or_default()
                        ),
                        metadata: None,
                    }));
                }
                emit(AgentEvent::ToolProgress {
                    preview_inspection: None,
                    run_id: ctx.id.to_string(),
                    tool_call_id: call.id.clone(),
                    message: format!("Setup done in {}s", started.elapsed().as_secs()),
                    ts: now_ms(),
                })?;
            }
        }
    }

    if ctx.cancel.is_cancelled() {
        child_cancel.cancel();
        if announced {
            run_host::finish_unstarted(ctx.sup, ctx.runs_dir, &request_id,
                "Cancelled before execution when the parent stopped.", true).await?;
        }
        return Ok(ToolOutcome::Cancelled);
    }
    if child_cancel.is_cancelled() {
        run_host::finish_unstarted(ctx.sup, ctx.runs_dir, &request_id,
            "Cancelled before the worker started.", true).await?;
        return Ok(ToolOutcome::Produced(ToolResult {
            ok: false,
            content: format!("The worker dispatch was cancelled before execution.{}",
                worktree_path.as_ref().map(|path| format!(" The worktree is kept at {path} for a look.")).unwrap_or_default()),
            metadata: None,
        }));
    }
    if !announced { emit(AgentEvent::SubagentRequested {
        run_id: ctx.id.to_string(),
        request_id: request_id.clone(),
        subagent: def.id.to_string(),
        task: task.clone(),
        worker: worker.map(|w| w.id().to_string()),
        branch: branch.clone(),
        model: worker.and(model_arg).map(str::to_string),
        background,
        ts: now_ms(),
    })?; }

    // The worker's rung: the parent's, as it stands now, or the dispatch
    // card's own "Full auto" — either puts the worker on it.
    let parent_full_auto = {
        let mut on = false;
        ctx.sup.with_handle(ctx.id, &mut |h| on = h.subject.full_auto(h.trust.commands_policy()));
        on
    };
    let worker_full_auto = parent_full_auto || dispatch_full_auto;
    let mut spec = match worker {
        // A Delegate worker is the CLI running as itself: its own provider, the
        // model the call asked for or the CLI's own default, and a prompt that
        // is about the role and the report — not Kit's persona. Diff review is
        // moot; the worktree is the review boundary.
        Some(subagents::Worker::Delegate(delegate)) => subagents::SubagentRunSpec {
            run_id: request_id.clone(),
            parent_id: ctx.id.to_string(),
            workspace_root: child_root,
            mode: def.mode.clone(),
            provider: delegate.id().to_string(),
            model: model_arg
                .map(str::to_string)
                .unwrap_or_else(|| crate::delegate::CLI_DEFAULT_MODEL.to_string()),
            task: task.clone(),
            system_prompt: subagents::build_worker_prompt(
                def,
                worker_label.as_deref().unwrap_or(delegate.id()),
                branch.as_deref(),
            ),
            max_turns: ctx.request.max_turns,
            command_timeout_secs: ctx.request.command_timeout_secs,
            require_diff_review: Some(false),
            // The parent's rung, as it stands now, or the dispatch card's
            // choice rides the dispatch: a worker on full auto runs its
            // commands unasked (each recorded as answered by policy).
            // Otherwise the worker asks, on the card its parent's row draws.
            auto_approve_commands: worker_full_auto.then_some(true),
            // CLI workers are not limited (worker_slots.rs says why).
            takes_slot: false,
        },
        // An API worker is Klide's own Harness on another house's model: Kit's
        // tools and conventions, the role appended, edits applied and commands
        // run without asking inside the worktree that isolates it — the card
        // the operator approved said so, and a headless child has nothing to
        // ask on.
        Some(subagents::Worker::Api(entry)) => subagents::SubagentRunSpec {
            run_id: request_id.clone(),
            parent_id: ctx.id.to_string(),
            workspace_root: child_root,
            mode: def.mode.clone(),
            provider: entry.id.to_string(),
            model: model_arg.map(str::to_string).unwrap_or_default(),
            task: task.clone(),
            system_prompt: subagents::build_api_worker_prompt(
                def,
                &base_system_prompt(ctx.request),
                branch.as_deref(),
            ),
            max_turns: ctx.request.max_turns,
            command_timeout_secs: ctx.request.command_timeout_secs,
            require_diff_review: Some(false),
            auto_approve_commands: Some(true),
            takes_slot: true,
        },
        None => subagents::SubagentRunSpec {
            run_id: request_id.clone(),
            parent_id: ctx.id.to_string(),
            workspace_root: ctx.request.workspace_root.clone(),
            mode: def.mode.clone(),
            provider: ctx.request.provider.clone(),
            // The role may pin a cheaper model; otherwise the child inherits the
            // parent's, so a subagent never silently escalates cost.
            model: def
                .model
                .map(|m| m.to_string())
                .unwrap_or_else(|| ctx.request.model.clone()),
            task: task.clone(),
            system_prompt: subagents::build_system_prompt(def, &base_system_prompt(ctx.request)),
            max_turns: ctx.request.max_turns,
            command_timeout_secs: ctx.request.command_timeout_secs,
            require_diff_review: ctx.request.require_diff_review,
            auto_approve_commands: None,
            takes_slot: false,
        },
    };
    if let Some(commit) = source_commit.as_deref() {
        spec.system_prompt.push_str(&format!(
            "\n\nThis worktree starts at source commit {commit}. Work on the files already here; \
             do not switch to the parent checkout. Your branch includes that source work."
        ));
    }

    let outcome = WorkerOutcome {
        label: worker_label.clone(),
        branch: branch.clone(),
        worktree_path: worktree_path.clone(),
        source_commit: source_commit.clone(),
        check: check_command.clone(),
        check_timeout_secs: ctx.request.bounded_command_timeout(),
    };

    // Over capacity, the child waits for a slot before its Run starts
    // (worker_slots.rs). The row says so until it does; the model is told.
    let queued = (spec.takes_slot && worker_slots::api_slots().full())
        .then(|| format!("Queued behind {} running API workers", worker_slots::api_slots().running()));
    if let Some(notice) = &queued {
        emit(AgentEvent::ToolProgress {
            preview_inspection: None,
            run_id: ctx.id.to_string(),
            tool_call_id: call.id.clone(),
            message: notice.clone(),
            ts: now_ms(),
        })?;
    }

    if background {
        // The parent carries on. The child is a Run of its own — registered
        // in the journal under this Run, listed in Mission Control — and its
        // report waits in `workers` until a turn of this conversation
        // delivers it: the next user turn, or the follow-up the watcher
        // starts if the conversation is idle. Cancelling this turn does not
        // stop it; the operator approved it on its own card, and
        // `agent_cancel` is the way to take that back.
        let label = worker_label.clone().unwrap_or_default();
        workers::register(ctx.id, &request_id, &label, def.id, branch.as_deref(), worktree_path.as_deref());
        let child = ctx.sup.spawn_subagent(spec);
        ctx.sup.watch_worker(ctx.id, &request_id, ctx.request);
        let parent_id = ctx.id.to_string();
        let child_id = request_id.clone();
        let role = def.id;
        tokio::spawn(async move {
            let (ok, report) = settled_child(child.await, role, dispatch.cancel.is_cancelled());
            // The parent's Stop does not reach a background worker, so its
            // check runs to its own timeout too.
            let (report, checkout, _) = outcome.describe(report, ok, &dispatch.cancel).await;
            workers::settle(&parent_id, &child_id, ok, dispatch.cancel.is_cancelled(), report, observed_head(&checkout));
        });
        let where_now = match (branch.as_deref(), worktree_path.as_deref()) {
            (Some(branch), Some(path)) => format!("on branch `{branch}` in worktree `{path}`"),
            _ => "directly in the project folder".to_string(),
        };
        return Ok(ToolOutcome::Produced(ToolResult {
            ok: true,
            content: format!(
                "Dispatched {label} as {} in the background as Run `{request_id}`, working {where_now}.{} \
                 You are not waiting for it: carry on, or answer the user. Its report is delivered to \
                 this conversation when it settles. Until then agent_list shows its state, agent_cancel \
                 with runId `{request_id}` stops it, and agent_read_result reads what it published once settled.",
                def.id,
                queued.as_deref().map(|q| format!(" {q}; it starts when one finishes.")).unwrap_or_default(),
            ),
            metadata: Some(serde_json::json!({
                "runId": request_id,
                "outcome": "dispatched",
                "background": true,
                "sourceCommit": source_commit,
                "subagent": def.id,
                "worker": worker.map(|w| w.id()),
                "branch": branch,
                "cwd": worktree_path,
            })),
        }));
    }

    set_run_status(ctx.sup, ctx.id, AgentRunStatus::Paused);
    let child = ctx.sup.spawn_subagent(spec);
    let (ok, report) = tokio::select! {
        // Cancelling the parent must not leave the child running headless.
        _ = ctx.cancel.cancelled() => {
            child_cancel.cancel();
            ctx.sup.with_handle(&request_id, &mut |handle| handle.cancel.cancel());
            return Ok(ToolOutcome::Cancelled);
        }
        result = child => settled_child(result, def.id, child_cancel.is_cancelled()),
    };
    set_run_status(ctx.sup, ctx.id, AgentRunStatus::Running);
    let description = outcome.describe(report, ok, &child_cancel);
    tokio::pin!(description);
    let (report, checkout, validation) = tokio::select! {
        result = &mut description => result,
        _ = ctx.cancel.cancelled() => {
            child_cancel.cancel();
            let _ = description.await;
            return Ok(ToolOutcome::Cancelled);
        }
    };

    emit(AgentEvent::SubagentResolved {
        run_id: ctx.id.to_string(),
        request_id: request_id.clone(),
        result: report.clone(),
        ok: Some(ok),
        background: false,
        commit: observed_head(&checkout),
        ts: now_ms(),
    })?;

    Ok(ToolOutcome::Produced(ToolResult {
        ok,
        content: report,
        metadata: Some(serde_json::json!({
            "runId": request_id,
            "outcome": if ok { "succeeded" } else if child_cancel.is_cancelled() { "cancelled" } else { "failed" },
            "sourceCommit": source_commit,
            "checkout": checkout.as_ref().and_then(|r| r.as_ref().ok()),
            "checkoutError": checkout.as_ref().and_then(|r| r.as_ref().err()),
            "validation": validation.as_ref().map(|check| serde_json::json!({ "command": check.command, "ok": check.ok })),
            "subagent": def.id,
            "worker": worker.map(|w| w.id()),
            "branch": branch,
            "cwd": worktree_path,
        })),
    }))
}

/// What a settled child means to its parent: `(ok, report)`. A child that
/// failed is a tool result the model can react to, not a dead parent run.
/// A child whose dispatch was cancelled (its row's ✕, Stop, `agent_cancel`)
/// is not a success either, but it did not fail: say so, or the line under
/// the answer reads "failed" beside a row that says Cancelled.
fn settled_child(result: Result<Result<String, String>, tokio::sync::oneshot::error::RecvError>, role: &str, cancelled: bool) -> (bool, String) {
    match result {
        Ok(Ok(report)) => (true, report),
        Ok(Err(_)) if cancelled => (false, format!("Subagent \"{role}\" was cancelled before it finished.")),
        Ok(Err(err)) => (false, format!("Subagent \"{role}\" failed: {err}")),
        Err(_) => (false, format!("Subagent \"{role}\" ended without reporting.")),
    }
}

/// Where a worker worked, so its report can say so — the same paragraph
/// whether the parent waited for the report or it is delivered later.
struct WorkerOutcome {
    label: Option<String>,
    branch: Option<String>,
    worktree_path: Option<String>,
    source_commit: Option<String>,
    /// The project's check command (the parent's "test after edit"), run in
    /// the worker's worktree once it reports, so the report carries a result
    /// the Harness observed rather than the worker's word for it.
    check: Option<String>,
    check_timeout_secs: u64,
}

/// The HEAD the Harness saw in the worker's checkout, when it could look.
fn observed_head(checkout: &Option<Result<subagents::WorkerCheckoutEvidence, String>>) -> Option<String> {
    checkout.as_ref().and_then(|c| c.as_ref().ok()).map(|evidence| evidence.head_commit.clone())
}

impl WorkerOutcome {
    /// Append the Git evidence to the child's words. The evidence is
    /// independent of the worker's prose and Run outcome: auto-commit is
    /// best-effort, and a clean checkout is not proof of validation.
    async fn describe(
        &self,
        report: String,
        ok: bool,
        cancel: &CancellationToken,
    ) -> (String, Option<Result<subagents::WorkerCheckoutEvidence, String>>, Option<goal::CheckOutcome>) {
        let checkout = if let Some(path) = self.worktree_path.clone() {
            Some(crate::blocking::run(move || subagents::worker_checkout_evidence(&path)).await)
        } else {
            None
        };
        // Only a worker that reported, in a worktree of its own: a failed
        // child's checkout is not a result, and a check in the project folder
        // would test the operator's tree, not the worker's.
        let validation = match (ok, self.worktree_path.as_deref()) {
            (true, Some(path)) => run_goal_check(path, self.check.as_deref(), self.check_timeout_secs, cancel).await,
            _ => None,
        };
        let (report, checkout) = self.describe_checkout(report, checkout);
        let report = match &validation {
            Some(check) if check.ok => format!(
                "{report}\n\nValidation: `{}` passed in the worker's worktree.",
                check.command
            ),
            Some(check) => format!(
                "{report}\n\nValidation: `{}` FAILED in the worker's worktree. Do not merge this \
                 branch as it stands.\n{}",
                check.command,
                goal::tail(&check.output, 3_000)
            ),
            None => report,
        };
        (report, checkout, validation)
    }

    fn describe_checkout(
        &self,
        mut report: String,
        checkout: Option<Result<subagents::WorkerCheckoutEvidence, String>>,
    ) -> (String, Option<Result<subagents::WorkerCheckoutEvidence, String>>) {
        if let Some(label) = self.label.as_deref() {
            report.push_str("\n\n— ");
            match (self.branch.as_deref(), self.worktree_path.as_deref()) {
                (Some(branch), Some(path)) => {
                    report.push_str(&format!(
                        "{label} worked in the worktree `{path}` allocated on branch `{branch}` from source commit `{}`. ",
                        self.source_commit.as_deref().unwrap_or("unknown")
                    ));
                    match checkout.as_ref().expect("worktree evidence was requested") {
                        Ok(evidence) => {
                            report.push_str(&evidence.description());
                            if !evidence.has_uncommitted_changes {
                                report.push_str(&format!(
                                    " To give another worker this committed result, pass source_ref: \"{}\" to spawn_subagent.",
                                    evidence.head_commit
                                ));
                            } else {
                                report.push_str(" Do not hand off this commit as the full result: uncommitted edits are missing from it.");
                            }
                        }
                        Err(error) => report.push_str(&format!(
                            "Git state could not be verified: {error}. Inspect the worktree before merging."
                        )),
                    }
                }
                _ => report.push_str(&format!(
                    "{label} worked directly in the project folder (not a Git repository), so there is \
                     no branch to review; check the files it names."
                )),
            }
        }
        (report, checkout)
    }
}

/// Whether the user's own message already names this dispatch: the agent by
/// its name or id, and the model by its id — or no model at all for a CLI,
/// whose own default is then what "Claude Code" plainly means. Matching is on
/// words the user typed, case-insensitive, so "have claude code test it" and
/// "send it to codex on gpt-5.4" both count and "the best agent for this"
/// does not.
pub(super) fn user_named_dispatch(user_text: &str, worker: subagents::Worker, model: Option<&str>) -> bool {
    let text = user_text.to_lowercase();
    let id = worker.id().to_lowercase();
    let label = worker.label().to_lowercase();
    let names_agent = text.contains(&id)
        || text.contains(&label)
        || text.contains(&id.replace('-', " "))
        || text.contains(&id.replace('-', ""));
    if !names_agent {
        return false;
    }
    match model {
        Some(model) => text.contains(&model.to_lowercase()),
        None => worker.is_delegate(),
    }
}

/// The card answers a dispatch question with `{"worker":"…","model":"…"}`;
/// a bare word is read as a worker id, so a typed answer still works, and
/// "(skipped)" is neither.
pub(super) fn parse_dispatch_answer(answer: &str) -> (Option<String>, Option<String>) {
    let answer = answer.trim();
    if answer.is_empty() || answer == "(skipped)" {
        return (None, None);
    }
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(answer) {
        if value.is_object() {
            let field = |key: &str| {
                value
                    .get(key)
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            };
            return (field("worker"), field("model"));
        }
    }
    (Some(answer.to_string()), None)
}

/// The workers that can actually take a task on this machine: every worker
/// whose launch readiness is not a definite no. Checked at once — a CLI's
/// login check is a subprocess each.
async fn available_worker_ids(sup: &dyn RunSupervisor, scope: Option<&str>) -> Vec<String> {
    let mut checks = tokio::task::JoinSet::new();
    for (index, id) in subagents::worker_ids().into_iter().enumerate() {
        let readiness = sup.worker_readiness(id, None, scope);
        checks.spawn(async move {
            let readiness = readiness.await;
            (index, id, readiness.blocks_dispatch())
        });
    }
    let mut ready: Vec<(usize, &str)> = checks
        .join_all()
        .await
        .into_iter()
        .filter(|(_, _, blocked)| !blocked)
        .map(|(index, id, _)| (index, id))
        .collect();
    ready.sort_unstable();
    ready.into_iter().map(|(_, id)| id.to_string()).collect()
}

/// Whether `root` is inside a Git working tree — the one question that decides
/// whether a worker gets a worktree or the folder itself.
/// Run the setup script a dispatch card approved in the worker's fresh
/// worktree, to completion. The recipe is read again first: if it changed
/// between the card and now, the approval was for other text and nothing runs.
/// Bounded by the recipe's `scriptTimeoutSecs`; `Err` carries the output tail.
async fn run_approved_setup(root: &str, approved: &str, worktree: &str, branch: &str, port: Option<u16>, cancel: &CancellationToken) -> Result<(), String> {
    let (root, verified_script, dir, branch) = (root.to_string(), approved.to_string(), worktree.to_string(), branch.to_string());
    let (timeout, envs) = crate::blocking::run(move || {
        let toplevel = crate::git::git_output(&root, &["rev-parse", "--show-toplevel"])?;
        let toplevel = toplevel.trim();
        if crate::worktree_setup::reviewable_script(toplevel)?.as_deref() != Some(verified_script.as_str()) {
            return Err("The setup script changed after the dispatch card was approved; nothing ran.".into());
        }
        Ok((crate::worktree_setup::load(toplevel).script_timeout_secs,
            crate::worktree_setup::script_env(toplevel, std::path::Path::new(&dir), &branch, port)))
    }).await?;
    if cancel.is_cancelled() { return Err("Cancelled before setup started.".into()); }
    let dir = std::path::Path::new(worktree);
    let process = process::spawn_setup(process::SpawnSpec {
        command: approved, cwd: dir, capture: process::Capture::Merged { cap: 16_000 }, sandbox: None,
    }, &envs)?;
    let result = process.wait_until(std::time::Duration::from_secs(timeout.max(1)), cancel).await;
    let (output, _) = process.tail(2_000);
    match result {
        process::Waited::Exited(finished) if finished.exit == process::Exit::Code(0) => Ok(()),
        process::Waited::Cancelled => Err(format!("Setup cancelled.\n{output}")),
        process::Waited::TimedOut => Err(format!("Setup script killed after {timeout}s.\n{output}")),
        _ => Err(output),
    }
}

fn is_git_repository(root: &str) -> bool {
    crate::git::cmd::git_in(root)
        .and_then(|mut git| git.args(["rev-parse", "--is-inside-work-tree"]).output().map_err(|e| e.to_string()))
        .map(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).trim() == "true")
        .unwrap_or(false)
}

/// The choices on a dispatch gate: this once, or not at all. No run or project
/// scope — approving one hand-off says nothing about the next task the model
/// wants to delegate, so there is nothing sound to remember.
/// Which of the project's hooks this Run runs (`hooks.rs`). A file a person
/// already allowed runs; one nobody has seen raises a card, in a conversation
/// only — a Mission attempt or a subagent goes without. `None` means the Run
/// was cancelled while the card was up.
pub(super) async fn resolve_project_hooks<E>(ctx: &ToolCtx<'_>, emit: &mut E) -> Result<Option<hooks::Set>, String>
where
    E: FnMut(AgentEvent) -> Result<(), String>,
{
    let Some(root) = ctx.request.workspace_root.clone() else {
        return Ok(Some(hooks::Set::none()));
    };
    let (root_path, runs_dir) = (std::path::PathBuf::from(&root), ctx.runs_dir.to_path_buf());
    let read = crate::blocking::run(move || {
        Ok(hooks::read(&root_path).map(|project| {
            project.map(|project| {
                let approved = hooks::is_approved(&runs_dir, &root_path, &project.digest);
                (project, approved)
            })
        }))
    })
    .await?;
    let project = match read {
        Err(problem) => {
            return Ok(Some(hooks::Set::skipped(format!(
                "{problem}, so none of this project's hooks are running. Tell the user."
            ))))
        }
        Ok(None) => return Ok(Some(hooks::Set::none())),
        Ok(Some((project, true))) => return Ok(Some(hooks::Set::of(project.hooks))),
        Ok(Some((project, false))) => project,
    };
    let declined_key = (root.clone(), project.digest.clone());
    let in_conversation = permission::GateSubject::from_request(ctx.request).lineage == permission::RunLineage::Conversation;
    if !in_conversation || declined_hooks().lock().unwrap().contains(&declined_key) {
        return Ok(Some(hooks::Set::none()));
    }

    // Not a tool call of the model's: the card is about the project, so it
    // gets an id of its own that no real call can share.
    let call = NormalizedToolCall {
        id: "project-hooks".to_string(),
        name: "project_hooks".to_string(),
        input: hooks::card_input(&project),
    };
    let perm = PermissionRequest {
        id: permission::request_id(ctx, &call),
        run_id: ctx.id.to_string(),
        tool_call_id: call.id.clone(),
        tool_name: call.name.clone(),
        input: call.input.clone(),
        summary: format!("Run this project's {} hook{}", project.hooks.len(), if project.hooks.len() == 1 { "" } else { "s" }),
        reason: hooks::card_reason(sandbox::for_command(permission::Trusted::FullAuto, false, std::path::Path::new(&root)).is_some()),
        options: worker_gate_options(),
    };
    // `None`: no rung answers this. Full auto lets commands of the agent's
    // run; it does not decide what the project may run on its own.
    Ok(match permission::run_gate(ctx, &call, None, perm, emit).await? {
        permission::GateDecision::Cancelled => None,
        permission::GateDecision::Rejected => {
            declined_hooks().lock().unwrap().insert(declined_key);
            Some(hooks::Set::none())
        }
        permission::GateDecision::Approved { .. } => {
            let (root_path, runs_dir, digest) = (std::path::PathBuf::from(&root), ctx.runs_dir.to_path_buf(), project.digest.clone());
            // An approval that could not be saved still holds for this Run.
            if let Err(error) = crate::blocking::run(move || hooks::approve(&runs_dir, &root_path, &digest)).await {
                eprintln!("klide: could not remember the hooks approval: {error}");
            }
            Some(hooks::Set::of(project.hooks))
        }
    })
}

/// Hooks files a person said no to, by project and text, until the app
/// restarts — every message is a Run, and the same card on each would be a nag.
fn declined_hooks() -> &'static std::sync::Mutex<std::collections::HashSet<(String, String)>> {
    static DECLINED: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<(String, String)>>> = std::sync::OnceLock::new();
    DECLINED.get_or_init(Default::default)
}

pub(super) fn worker_gate_options() -> Vec<PermissionOption> {
    standard_gate_options("", "")
        .into_iter()
        .filter(|option| option.option_id == "allow_once" || option.option_id == "deny")
        .collect()
}

fn coordination_tool_error(message: impl Into<String>) -> ToolOutcome {
    ToolOutcome::Produced(ToolResult {
        ok: false,
        content: message.into(),
        metadata: None,
    })
}

/// How the Harness parks between two reads of the journal while a wait is
/// open: the async journal wake beside the Run's cancellation token, with a
/// sleep as the floor. Subscribed before the core's first read, so mail
/// landing between a read and the park still wakes it.
struct HarnessPark<'a> {
    question_budget: Option<budget::ExecutionBudget>,
    cancel: &'a CancellationToken,
    changes: Option<tokio::sync::watch::Receiver<u64>>,
}

impl ops::Park for HarnessPark<'_> {
    fn question_wait(&self) -> Option<std::time::Duration> {
        self.question_budget.map(|budget| budget.before_reserve())
    }

    fn park(
        &mut self,
        pause: std::time::Duration,
        _seen_next_seq: u64,
    ) -> impl std::future::Future<Output = ops::Parked> + Send {
        async move {
            // Without a wake (a host that offers none) the floor is the only
            // way to notice mail, so keep it short.
            let pause = if self.changes.is_none() {
                pause.min(std::time::Duration::from_millis(250))
            } else {
                pause
            };
            tokio::select! {
                _ = self.cancel.cancelled() => ops::Parked::Cancelled,
                _ = journal_moved(&mut self.changes) => ops::Parked::Woken,
                _ = tokio::time::sleep(pause) => ops::Parked::Elapsed,
            }
        }
    }
}

/// Resolves when the journal wake fires; never, when there is no wake (or its
/// sender is gone), so the select above falls back to its timer.
async fn journal_moved(changes: &mut Option<tokio::sync::watch::Receiver<u64>>) {
    if let Some(receiver) = changes {
        if receiver.changed().await.is_ok() {
            return;
        }
    }
    std::future::pending::<()>().await
}

/// A planning call can be retried after failure. After a successful proposal,
/// a fresh user turn is required before creating another draft.
fn has_mission_proposal_for_turn(events: &[AgentEvent]) -> bool {
    let events = events.rsplit(|event| matches!(event,
        AgentEvent::RunStarted { .. } | AgentEvent::UserMessage { .. }
    )).next().unwrap_or_default();
    events.iter().any(|event| {
        let AgentEvent::ToolCallFinished { tool_call_id, result, .. } = event else { return false };
        result.ok && events.iter().any(|started| matches!(started,
            AgentEvent::ToolCallStarted { tool_call_id: id, name, .. }
                if id == tool_call_id && name == tools::PLAN_MISSION_TOOL
        ))
    })
}

#[cfg(test)]
#[test]
fn mission_proposal_is_limited_to_one_success_per_user_turn() {
    let start = AgentEvent::ToolCallStarted {
        run_id: "run".into(), tool_call_id: "plan".into(), name: tools::PLAN_MISSION_TOOL.into(),
        input: serde_json::json!({}), summary: String::new(), capability: None, ts: 1,
    };
    let finished = |ok| AgentEvent::ToolCallFinished {
        run_id: "run".into(), tool_call_id: "plan".into(), ts: 2,
        result: ToolResult { ok, content: String::new(), metadata: None },
    };
    assert!(!has_mission_proposal_for_turn(&[start.clone(), finished(false)]));
    assert!(has_mission_proposal_for_turn(&[start.clone(), finished(true)]));
    let next = AgentEvent::UserMessage {
        run_id: "run".into(), message_id: "next".into(), text: "Plan something else".into(),
        attachments: vec![], ts: 3,
    };
    assert!(!has_mission_proposal_for_turn(&[start, finished(true), next]));
}

/// Check explicit model IDs in instructions such as `with model "…"` where
/// the ID is backtick-delimited and its prefix names a registered CLI.
fn missing_requested_mission_route(
    text: &str,
    tasks: &[crate::missions::orchestration::PlanTaskInput],
    current_provider: &str,
    current_model: &str,
) -> Option<String> {
    let parts: Vec<_> = text.split('`').collect();
    for pair in parts.chunks_exact(2) {
        let [context, model] = pair else { continue };
        let context = context.trim_end().trim_end_matches(':').trim_end();
        if !context.split_whitespace().last().is_some_and(|word| word.eq_ignore_ascii_case("model")) {
            continue;
        }
        let Some((provider, model_name)) = model.split_once('/') else { continue };
        if model_name.is_empty() || model.chars().any(char::is_whitespace)
            || crate::delegate::lookup(provider).is_none()
        {
            continue;
        }
        let assigned = tasks.iter().any(|task| {
            task.route.as_ref().map_or_else(
                || current_provider == provider && current_model == *model,
                |route| route.provider.trim() == provider
                    && route.model.as_deref().map(str::trim) == Some(*model),
            )
        });
        if !assigned {
            return Some(format!(
                "The request explicitly asks for model `{model}`. Set route.provider to `{provider}` and route.model to `{model}` on the intended task, then call plan_mission again. No draft was created."
            ));
        }
    }
    None
}

#[cfg(test)]
#[test]
fn explicit_opencode_model_must_be_assigned_before_planning() {
    use crate::missions::orchestration::{PlanTaskInput, PlanTaskRoute};
    let text = "/mission Use the OpenCode harness with model `opencode/deepseek-v4.1-flash-free`.";
    let mut task: PlanTaskInput = serde_json::from_value(serde_json::json!({
        "id":"smoke", "title":"OpenCode smoke test", "phase":"Build"
    })).unwrap();
    let check = |task: &PlanTaskInput| missing_requested_mission_route(
        text, std::slice::from_ref(task), "openrouter", "deepseek/current",
    );
    assert!(check(&task).unwrap().contains("No draft was created"));
    task.route = Some(PlanTaskRoute { provider: "opencode".into(), model: None });
    assert!(check(&task).is_some());
    task.route.as_mut().unwrap().model = Some("opencode/deepseek-v4.1-flash-free".into());
    assert!(check(&task).is_none());
    assert!(missing_requested_mission_route(
        "Compare model descriptions in `opencode/README.md`.",
        &[task], "openrouter", "deepseek/current"
    ).is_none());
}

/// Native coordination Tools — the Harness door onto `coordination::ops`.
/// This door does two things: it binds the actor to the current Run id (no
/// Tool argument can impersonate another Run) and wraps the core's reply as
/// a Tool result. Every decision about what an operation does lives in the
/// core, shared with the Delegate bridge.
pub(super) async fn process_coordination_tool<E>(
    ctx: &ToolCtx<'_>,
    call: &NormalizedToolCall,
    _emit: &mut E,
) -> Result<ToolOutcome, String>
where
    E: FnMut(AgentEvent) -> Result<(), String>,
{
    let Some(workspace_root) = ctx.request.workspace_root.as_deref() else {
        return Ok(coordination_tool_error(
            "Agent coordination requires a workspace-rooted Run.",
        ));
    };
    let Some(flavor) = tools::coordination_flavor(&call.name) else {
        return Ok(coordination_tool_error(format!(
            "Unknown coordination Tool: {}",
            call.name
        )));
    };

    if flavor == tools::CoordinationFlavor::RequestMove {
        let machine = match crate::mcp_server::bridge_request_for(&call.name, &call.input) {
            Ok(crate::coordination_bridge::BridgeRequest::RequestMove { machine }) => machine,
            Ok(_) => return Ok(coordination_tool_error("Specify a destination machine.")),
            Err(error) => return Ok(coordination_tool_error(error)),
        };
        let provider = ctx.request.provider.clone();
        let source = crate::mobility::Source::Conversation {
            run: ctx.id.to_string(),
            root: workspace_root.to_string(),
        };
        return Ok(match crate::blocking::run(move || {
            crate::mobility::request_from_kit(source, &provider, &machine)
        }).await {
            Ok(value) => ToolOutcome::Produced(ToolResult {
                ok: true,
                content: value["text"].as_str().unwrap_or_default().to_string(),
                metadata: Some(value),
            }),
            Err(error) => coordination_tool_error(error),
        });
    }

    if matches!(flavor, tools::CoordinationFlavor::Orchestrate | tools::CoordinationFlavor::PlanMission) {
        let planning = flavor == tools::CoordinationFlavor::PlanMission;
        if !(matches!(ctx.request.mode, AgentMode::Goal)
            || (planning && matches!(ctx.request.mode, AgentMode::Chat)))
        {
            return Ok(coordination_tool_error("This Mission action requires Goal mode."));
        }
        if planning && transcripts::read_events(ctx.runs_dir, ctx.id)
            .is_ok_and(|events| has_mission_proposal_for_turn(&events))
        {
            return Ok(coordination_tool_error(
                "A Mission proposal already exists for this request. Use the existing approval card.",
            ));
        }
        // `plan_mission` is the `plan` action under its own name: the schema
        // the model saw has no `action`, so it is set here, never by the model.
        let mut input = call.input.clone();
        if planning {
            if let serde_json::Value::Object(map) = &mut input {
                map.insert("action".into(), serde_json::Value::String("plan".into()));
            }
        }
        let request = match serde_json::from_value(input) {
            Ok(request) => request,
            Err(error) => return Ok(coordination_tool_error(format!("Invalid Mission request: {error}"))),
        };
        if let crate::missions::orchestration::Request::Plan { tasks, .. } = &request {
            if let Some(message) = missing_requested_mission_route(
                &ctx.request.initial_text, tasks, &ctx.request.provider, &ctx.request.model,
            ) {
                return Ok(coordination_tool_error(message));
            }
        }
        let receiver = ctx.sup.orchestrate(workspace_root.to_string(), ctx.id.to_string(), request);
        let response = tokio::select! {
            _ = ctx.cancel.cancelled() => return Ok(ToolOutcome::Cancelled),
            result = receiver => result.map_err(|_| "Mission host ended without responding.".to_string()).and_then(|r| r),
        };
        return Ok(match response {
            Ok(mut value) => {
                if planning {
                    // The route the card offers by default: the pair this
                    // very Run resolved to (auto is concrete by now), as a
                    // Delegate worker when the provider is a CLI, else the
                    // Harness; edits reviewed unless this Run auto-applies.
                    let provider = ctx.request.provider.clone();
                    let worker_kind = if crate::delegate::lookup(&provider).is_some() { "delegate" } else { "harness" };
                    value["route"] = serde_json::json!({
                        "workerKind": worker_kind,
                        "provider": provider,
                        "model": ctx.request.model.clone(),
                        "requireDiffReview": ctx.request.require_diff_review.unwrap_or(true),
                    });
                }
                ToolOutcome::Produced(ToolResult {
                    ok: true, content: serde_json::to_string_pretty(&value).unwrap_or_default(), metadata: Some(value),
                })
            }
            Err(error) => coordination_tool_error(error),
        });
    }

    let Some(operation) = ops::Operation::from_tool_call(&call.name, &call.input) else {
        return Ok(coordination_tool_error(format!(
            "Unknown coordination Tool: {}",
            call.name
        )));
    };
    let actor = ops::Actor {
        run_id: ctx.id,
        workspace_root,
    };
    let host = SupervisorHost(ctx.sup, ctx.runs_dir);
    let mut park = HarnessPark {
        question_budget: match ctx.request.reply_policy {
            types::ReplyPolicy::FollowUntilReserve => ctx.request.execution_budget,
            _ => None,
        },
        cancel: ctx.cancel,
        changes: ctx.sup.coordination_changes(workspace_root),
    };
    // A wait shows as the Run pausing, whatever it is waiting for.
    if operation.may_block() {
        set_run_status(ctx.sup, ctx.id, AgentRunStatus::Paused);
    }
    let performed = ops::perform(&host, actor, &operation, &mut park).await;
    if operation.may_block() {
        set_run_status(ctx.sup, ctx.id, AgentRunStatus::Running);
    }
    Ok(match performed {
        Ok(ops::Settled::Done(reply)) => ToolOutcome::Produced(ToolResult {
            ok: true,
            content: reply.text,
            metadata: Some(reply.value),
        }),
        Ok(ops::Settled::Cancelled) => ToolOutcome::Cancelled,
        Err(error) => coordination_tool_error(error),
    })
}

/// Advisor consult tool (`consult_advisor`): a Pause tool that escalates one
/// hard decision to a stronger advisor model. The loop emits `AdvisorRequested`
/// and parks on the shared question oneshot; the frontend asks a bigger model
/// (or a Claude Code session) the executor's question and resolves through
/// `agent_resolve_question` with the advice, which becomes this tool's result.
/// Distinct from `spawn_subagent`: the advisor gives *guidance*, not a nested
/// agentic run — the executor stays in control and applies the advice itself.
/// Cancelling during the wait bubbles up as `Cancelled`.
/// Sentinel the frontend prepends when an advisor consult fails (no key,
/// provider unreachable, empty reply). The shared question oneshot only carries
/// a string, so this marker is how a failure crosses back — process_advisor_tool
/// strips it and returns a NOT-ok tool result. Keep in sync with the same
/// constant in AiPanel's runAdvisorConsult.
pub(super) const ADVISOR_ERROR_PREFIX: &str = "[advisor:error] ";

pub(super) async fn process_advisor_tool<E>(
    ctx: &ToolCtx<'_>,
    call: &NormalizedToolCall,
    emit: &mut E,
) -> Result<ToolOutcome, String>
where
    E: FnMut(AgentEvent) -> Result<(), String>,
{
    let question = call
        .input
        .get("question")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    // Fold optional `context` into the question so the advisor sees one
    // self-contained prompt — the frontend forwards this verbatim.
    let question = match call.input.get("context").and_then(|v| v.as_str()) {
        Some(c) if !c.trim().is_empty() => format!("{question}\n\nContext:\n{}", c.trim()),
        _ => question,
    };
    let Some(advice) = run_pause_tool(
        ctx,
        call,
        emit,
        "adv",
        // A closed channel is a failure, not advice — mark it so below.
        ADVISOR_ERROR_PREFIX,
        |request_id| AgentEvent::AdvisorRequested {
            run_id: ctx.id.to_string(),
            request_id: request_id.to_string(),
            question: question.clone(),
            ts: now_ms(),
        },
        |request_id, advice| AgentEvent::AdvisorResolved {
            run_id: ctx.id.to_string(),
            request_id: request_id.to_string(),
            advice: advice.to_string(),
            ts: now_ms(),
        },
    )
    .await?
    else {
        return Ok(ToolOutcome::Cancelled);
    };

    // A failed consult (no key, provider down, empty reply) is prefixed with
    // ADVISOR_ERROR_PREFIX by the frontend. Surface it as a NOT-ok tool result
    // so the executor treats it as a failure, not as guidance it should follow.
    if let Some(msg) = advice.strip_prefix(ADVISOR_ERROR_PREFIX) {
        return Ok(ToolOutcome::Produced(ToolResult {
            ok: false,
            content: format!("Advisor consult failed: {}", msg.trim()),
            metadata: Some(serde_json::json!({ "advisor": true })),
        }));
    }

    Ok(ToolOutcome::Produced(ToolResult {
        ok: true,
        content: format!("Advisor guidance:\n{advice}"),
        metadata: Some(serde_json::json!({ "advisor": true })),
    }))
}

/// Outcome of an auto-escalated advisor consult (see `steer_via_advisor`).
pub(super) enum AdvisorSteer {
    /// The advisor answered; inject this guidance into the next turn.
    Advice(String),
    /// No advisor configured, or the consult failed — fall back to the plain
    /// steering nudge so the run still gets a course-correction.
    FallbackNudge,
    /// The user cancelled while the consult was parked; the caller settles the
    /// run and returns (only it can leave the loop).
    Cancelled,
}

/// Consult a stronger advisor *without* a model-initiated tool call: the loop
/// monitor detected a stuck failure loop and is escalating on the executor's
/// behalf. Emits the same `AdvisorRequested`/`AdvisorResolved` pause the
/// `consult_advisor` tool uses, so any run-owner (AI panel or headless mission)
/// services it unchanged. A closed channel or an `ADVISOR_ERROR_PREFIX` reply
/// (no advisor configured, provider down) degrades to `FallbackNudge`.
pub(super) async fn steer_via_advisor<E>(
    sup: &dyn RunSupervisor,
    id: &str,
    request_id: String,
    question: String,
    cancel: &CancellationToken,
    emit: &mut E,
) -> Result<AdvisorSteer, String>
where
    E: FnMut(AgentEvent) -> Result<(), String>,
{
    let advice = match pause_for_user(
        sup,
        id,
        AgentRunStatus::WaitingForPermission,
        AgentEvent::AdvisorRequested {
            run_id: id.to_string(),
            request_id: request_id.clone(),
            question,
            ts: now_ms(),
        },
        ADVISOR_ERROR_PREFIX,
        cancel,
        emit,
        |handle, tx| {
            *handle.pending_question.lock().unwrap() = Some(tx);
        },
    )
    .await?
    {
        PauseOutcome::Cancelled => return Ok(AdvisorSteer::Cancelled),
        PauseOutcome::Resolved(advice) => advice,
    };

    emit(AgentEvent::AdvisorResolved {
        run_id: id.to_string(),
        request_id,
        advice: advice.clone(),
        ts: now_ms(),
    })?;

    if advice.strip_prefix(ADVISOR_ERROR_PREFIX).is_some() {
        return Ok(AdvisorSteer::FallbackNudge);
    }
    Ok(AdvisorSteer::Advice(advice))
}

/// The most recent tool result text in the provider message stream, truncated —
/// the error the advisor most needs to see when a failure loop is escalated.
pub(super) fn last_tool_output(messages: &[serde_json::Value]) -> Option<String> {
    messages.iter().rev().find_map(|m| {
        if m.get("role").and_then(|r| r.as_str()) == Some("tool") {
            m.get("content")
                .and_then(|c| c.as_str())
                .map(|s| s.chars().take(800).collect::<String>())
        } else {
            None
        }
    })
}

/// Command tool (`run_command` and dynamic command-capability tools): run a
/// shell command, but only after the user approves it through the permission
/// gate. Approvals/rejections are remembered per-run (and project-scoped ones
/// persist to the on-disk allowlist) so an identical command doesn't re-prompt.
/// Cancelling during the approval wait bubbles up as `Cancelled`.
/// The four options every command/network gate offers, declared once so the
/// optionId / behavior / scope wire contract can't drift between capabilities.
/// Only the run/project labels differ ("Approve for this run" vs "Approve
/// target for this run"). Serde owns the field names now, so the frontend
/// mirror can't disagree with them by hand.
pub(super) fn standard_gate_options(run_label: &str, project_label: &str) -> Vec<PermissionOption> {
    let option = |id: &str, label: &str, behavior: &str, scope: Option<&str>| PermissionOption {
        option_id: id.to_string(),
        label: label.to_string(),
        behavior: behavior.to_string(),
        scope: scope.map(str::to_string),
    };
    vec![
        option("allow_once", "Approve", "allow", Some("once")),
        option("allow_run", run_label, "allow", Some("run")),
        option("allow_project", project_label, "allow", Some("project")),
        option("deny", "Reject", "deny", None),
    ]
}

/// The choices on an incoming-message gate: let this one in, or every message
/// from this peer for the rest of the run. No project scope — a peer Run id
/// names one conversation.
pub(super) fn message_gate_options() -> Vec<PermissionOption> {
    standard_gate_options("Approve messages from this agent for this run", "")
        .into_iter()
        .filter(|option| option.option_id != "allow_project")
        .collect()
}

/// The receiving side's review of another agent's words, before they reach
/// this Run's model. Runs at the turn boundary, right before the inbox is
/// loaded: every envelope still queued for this Run is put to the user on the
/// same card as a shell command, and the answer is written to the journal as
/// an accept or a decline. "For this run" is remembered per sending peer, so
/// a peer once welcomed keeps talking without a prompt and a peer once refused
/// is declined silently. The full-auto rung does not reach this card: it
/// silences commands, never another agent's words.
/// Returns `true` when the user cancelled the run while a card was up.
pub(super) async fn review_coordination_inbox<E>(
    ctx: &ToolCtx<'_>,
    workspace_root: &str,
    emit: &mut E,
) -> Result<bool, String>
where
    E: FnMut(AgentEvent) -> Result<(), String>,
{
    let snapshot = ctx.sup.coordination_snapshot(workspace_root)?;
    let awaiting = crate::coordination::awaiting_review_for(&snapshot, ctx.id)?;
    for entry in awaiting {
        let envelope = &entry.envelope;
        let peer = match &envelope.from {
            CoordinationActor::Run { run_id } => run_id.as_str(),
            CoordinationActor::Operator => "operator",
        };
        let accept =
            match permission::precheck(ctx, permission::Capability::Message, peer, false) {
                permission::Precheck::Execute(_) => true,
                permission::Precheck::AutoReject(_) => false,
                permission::Precheck::Ask => {
                    let peer_label = snapshot
                        .runs
                        .iter()
                        .find(|run| run.registration.run_id == peer)
                        .and_then(|run| run.registration.label.clone());
                    let kind_label = format!("{:?}", envelope.kind).to_ascii_lowercase();
                    // Not a Tool call, but the gate needs a call id to pair the
                    // request with its resolution; the envelope id is that.
                    let call = NormalizedToolCall {
                        id: format!("inbox_{}", envelope.id),
                        name: "agent_inbox".to_string(),
                        input: serde_json::json!({}),
                    };
                    let perm = PermissionRequest {
                        id: permission::request_id(ctx, &call),
                        run_id: ctx.id.to_string(),
                        tool_call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        input: serde_json::json!({
                            "envelopeId": envelope.id,
                            "fromRunId": peer,
                            "peerLabel": peer_label,
                            "kind": kind_label,
                            "body": envelope.body,
                            "replyTo": envelope.reply_to,
                        }),
                        summary: format!(
                            "{kind_label} from @{}",
                            peer_label.as_deref().unwrap_or(peer)
                        ),
                        reason:
                            "Another agent wrote this; approve it to let this conversation read it."
                                .to_string(),
                        options: message_gate_options(),
                    };
                    let decision = match permission::run_gate(ctx, &call, Some(permission::Capability::Message), perm, emit).await? {
                        permission::GateDecision::Cancelled => return Ok(true),
                        decision => decision,
                    };
                    permission::record(ctx, permission::Capability::Message, peer, None, &decision);
                    matches!(decision, permission::GateDecision::Approved { .. })
                }
            };
        ctx.sup.coordination_apply(
            workspace_root,
            CoordinationCommand::ReviewEnvelope {
                actor: CoordinationActor::Run {
                    run_id: ctx.id.to_string(),
                },
                run_id: ctx.id.to_string(),
                envelope_id: envelope.id.clone(),
                accept,
            },
        )?;
    }
    Ok(false)
}

/// Run an approved command, then say what it left behind.
///
/// A write tool's edit arrives as `FileChanged` with a checkpoint behind it. A
/// file a *command* produces — a deck, a PDF, a generated report — has neither,
/// and until this it reached no surface at all. So the command is bracketed by
/// a read of the workspace's dirty set, and whatever appeared or changed in
/// between is announced as `ArtifactProduced`.
///
/// Best-effort by construction: no repo (or a git that will not answer) means
/// no detection, never a failed tool call. Ignored paths never appear, so a
/// `npm install` and a build into an ignored `dist/` stay silent.
///
/// Stop reaches the command mid-flight: the process is killed and the Run
/// settles as cancelled, rather than waiting out the command's timer.
async fn run_command_announcing_artifacts<E>(
    ctx: &ToolCtx<'_>,
    root: &str,
    cwd: &str,
    command: &str,
    timeout_secs: u64,
    sandbox: Option<&sandbox::Sandbox>,
    emit: &mut E,
) -> Result<ToolOutcome, String>
where
    E: FnMut(AgentEvent) -> Result<(), String>,
{
    let repo = repo_top(root).await;
    let before = match &repo {
        Some(top) => dirty_set(top).await,
        None => None,
    };
    let old_versions = match (&repo, &before) {
        (Some(top), Some(dirty)) => document_versions(root, top, dirty).await,
        _ => Default::default(),
    };
    let mut result = match run_command_capture_in(root, cwd, command, timeout_secs, ctx.cancel, sandbox).await {
        tools::CommandRun::Done(result) => result,
        tools::CommandRun::Cancelled => return Ok(ToolOutcome::Cancelled),
    };
    if let Some(note) = sandbox.filter(|_| !result.ok).and_then(|sandbox| sandbox::denial_note(sandbox, &result.content)) {
        result.content.push_str(note);
    }
    let (Some(top), Some(before)) = (repo, before) else {
        return Ok(ToolOutcome::Produced(result));
    };
    let Some(after) = dirty_set(&top).await else {
        return Ok(ToolOutcome::Produced(result));
    };
    let new_versions = document_versions(root, &top, &after).await;
    for file in artifacts::produced_with_versions(&before, &after, &old_versions, &new_versions) {
        let bytes = tokio::fs::metadata(top.join(&file.path))
            .await
            .map(|meta| meta.len())
            .unwrap_or(0);
        emit(AgentEvent::ArtifactProduced {
            run_id: ctx.id.to_string(),
            path: file.path,
            bytes,
            created: file.created,
            ts: now_ms(),
        })?;
    }
    Ok(ToolOutcome::Produced(result))
}

/// Fingerprint previewable documents so a second command editing an already
/// dirty file still produces a fresh preview. Stay within the active workspace
/// and cap IO; dependency/build outputs remain governed by Git ignore rules.
async fn document_versions(
    root: &str, top: &std::path::Path,
    dirty: &std::collections::BTreeMap<String, String>,
) -> std::collections::BTreeMap<String, String> {
    use sha2::{Digest, Sha256};
    use tokio::io::AsyncReadExt;
    let mut versions = std::collections::BTreeMap::new();
    let Ok(ws) = crate::workspace::Workspace::new(root) else { return versions; };
    let mut remaining = 100_000_000u64;
    for path in dirty.keys() {
        if !crate::documents::is_previewable(std::path::Path::new(path)) { continue; }
        let Ok(full) = ws.resolve_abs_read(&top.join(path).to_string_lossy()) else {continue;};
        if ws.guard(&full, crate::workspace::Access::Agent).is_err() {continue;}
        let Ok(meta) = tokio::fs::metadata(&full).await else {continue;};
        if !meta.is_file() || meta.len() > 20_000_000 || meta.len() > remaining {continue;}
        let Ok(file) = tokio::fs::File::open(&full).await else {continue;};
        let mut data = Vec::new();
        if file.take(20_000_001).read_to_end(&mut data).await.is_err() || data.len() > 20_000_000 {continue;}
        remaining = remaining.saturating_sub(data.len() as u64);
        versions.insert(path.clone(), format!("{:x}", Sha256::digest(&data)));
    }
    versions
}

/// The repository the workspace belongs to. Porcelain paths are relative to
/// this, not to the workspace or the command's cwd, so it is what both the
/// status read and the size read are anchored on.
async fn repo_top(root: &str) -> Option<std::path::PathBuf> {
    let out = crate::git::cmd::git_in_tokio(root)
        .ok()?
        .args(["rev-parse", "--show-toplevel"])
        .output()
        .await
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let top = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!top.is_empty()).then(|| std::path::PathBuf::from(top))
}

async fn dirty_set(top: &std::path::Path) -> Option<std::collections::BTreeMap<String, String>> {
    let out = crate::git::cmd::git_in_tokio(top)
        .ok()?
        // `-uall`: without it git collapses a wholly-untracked directory into
        // one `?? decks/` entry, and the deck inside it — the whole point —
        // never gets named.
        .args(["status", "--porcelain", "-uall"])
        .output()
        .await
        .ok()?;
    out.status
        .success()
        .then(|| artifacts::parse_porcelain(&String::from_utf8_lossy(&out.stdout)))
}

/// A race member's checkout: a linked worktree on a `klide/race-*` branch
/// (`src/agent/race.ts` names them). Any linked worktree is not enough — a
/// user can open one as their project. Read from the worktree's own HEAD file,
/// no git process.
fn is_race_worktree(root: &str) -> bool {
    if crate::delegate::worktree_label(root).is_none() {
        return false;
    }
    let root = std::path::Path::new(root);
    let Some(gitdir) = std::fs::read_to_string(root.join(".git")).ok().and_then(|pointer| {
        pointer.lines().find_map(|l| l.trim().strip_prefix("gitdir:").map(|p| p.trim().to_string()))
    }) else {
        return false;
    };
    std::fs::read_to_string(root.join(gitdir).join("HEAD"))
        .is_ok_and(|head| head.trim().starts_with("ref: refs/heads/klide/race-"))
}

/// Start an approved command in the background and tell the model how to get
/// back to it.
///
/// No artifact bracketing here: the dirty set is read either side of a command
/// that *finished*, and this one has not. Whatever it leaves behind is found by
/// the commands that come after it.
fn start_background_command(
    ctx: &ToolCtx<'_>,
    root: &str,
    cwd: &str,
    command: &str,
    notify: bool,
    sandbox: Option<&sandbox::Sandbox>,
) -> ToolResult {
    if notify && (ctx.request.parent_id.is_some() || ctx.request.mission_id.is_some()) {
        return ToolResult { ok: false, content: "A persistent observer must be started by the main conversation, not a child or Mission run.".into(), metadata: None };
    }
    if notify && ctx.request.workspace_root.as_deref().is_some_and(is_race_worktree) {
        return ToolResult { ok: false, content: "A persistent observer cannot be started in a race worktree: merging the race removes the checkout it would watch.".into(), metadata: None };
    }
    // A host that cannot wake this conversation says so now, before a shell
    // is started that nobody would answer.
    if notify {
        if let Err(message) = ctx.sup.observer_support() {
            return ToolResult { ok: false, content: message, metadata: None };
        }
    }
    // The same cwd rule the foreground path applies — `workspace`, `.` and a
    // relative directory mean what they mean there, and a missing one fails
    // with the same words instead of a raw spawn error.
    let cwd = match tools::resolve_command_dir(root, cwd) {
        Ok(dir) => dir.to_string_lossy().into_owned(),
        Err(message) => return ToolResult { ok: false, content: message, metadata: None },
    };
    let cwd = cwd.as_str();
    let started = background::spawn_contained(ctx.id, cwd, command, notify, sandbox);
    if let Ok(shell) = &started {
        if notify { ctx.sup.watch_background(ctx.id, &shell.id, ctx.request); }
    }
    let contained_note = if sandbox.is_some() { sandbox::BACKGROUND_NOTE } else { "" };
    match started {
        Ok(shell) => ToolResult {
            ok: true,
            content: if notify { format!(
                "Watching `{command}` as `{}`. Finish your reply now; do not poll or wait. This observer survives this reply and will trigger a new reply in this conversation when the command exits, after any active reply finishes. It stops if the user stops it or quits Klide. Do not use spawn_subagent to wait for it.", shell.id
            ) } else { format!(
                "Started `{command}` in the background as `{}`. It keeps running while you work. \
                 Read what it has printed with read_command_output(shellId: \"{}\"), and stop it \
                 with kill_command when you are done — do not wait on it in a tight loop.",
                shell.id, shell.id
            ) } + contained_note,
            metadata: Some(serde_json::json!({ "shell": shell })),
        },
        Err(message) => ToolResult { ok: false, content: message, metadata: None },
    }
}

/// `read_command_output` / `kill_command` — the two halves of a background
/// shell, dispatched on kind so neither is matched by name.
///
/// Both are scoped to the Run: the registry answers only for shells this Run
/// started, so an id from another conversation reads as "no such shell". That
/// check lives in `background`, not here, because it is an ownership rule
/// rather than a ceremony.
///
/// Synchronous on purpose — these touch an in-memory registry, never the disk
/// or a process's exit, so there is nothing to hand to `blocking::run`.
pub(super) fn process_background_shell_tool(
    ctx: &ToolCtx<'_>,
    call: &NormalizedToolCall,
) -> Result<ToolOutcome, String> {
    let shell_id = call
        .input
        .get("shellId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if shell_id.is_empty() {
        return Ok(ToolOutcome::Produced(ToolResult {
            ok: false,
            content: "This tool needs the shellId that run_command returned when it started the background shell.".to_string(),
            metadata: None,
        }));
    }

    if call.name == "kill_command" {
        return Ok(ToolOutcome::Produced(match background::kill(ctx.id, &shell_id) {
            Ok(snapshot) => ToolResult {
                ok: true,
                content: format!("Stop requested for `{}` (last observed state: {}).", snapshot.command, snapshot.status.describe()),
                metadata: Some(serde_json::json!({ "shell": snapshot })),
            },
            Err(message) => ToolResult { ok: false, content: message, metadata: None },
        }));
    }

    Ok(ToolOutcome::Produced(match background::read(ctx.id, &shell_id) {
        Ok(read) => {
            let mut content = format!(
                "`{}` is {}.",
                read.snapshot.command,
                read.snapshot.status.describe()
            );
            if read.dropped > 0 {
                // Say it rather than hand back a gap: the model must be able to
                // tell "nothing happened" from "you were too slow to read".
                content.push_str(&format!(
                    "\n\n({} bytes of earlier output aged out of the buffer before this read.)",
                    read.dropped
                ));
            }
            if read.output.trim().is_empty() {
                content.push_str(if read.snapshot.status.is_running() {
                    "\n\nNo new output since your last read. Give it longer before reading again."
                } else {
                    "\n\nNo new output."
                });
            } else {
                content.push_str("\n\nNew output:\n");
                content.push_str(read.output.trim_end());
            }
            ToolResult {
                // A shell that exited non-zero is still a successful *read*.
                // The exit code is in the text; conflating the two would make
                // the model retry the read instead of reacting to the failure.
                ok: true,
                content,
                metadata: Some(serde_json::json!({ "shell": read.snapshot })),
            }
        }
        Err(message) => ToolResult { ok: false, content: message, metadata: None },
    }))
}

pub(super) async fn process_command_tool<E>(
    ctx: &ToolCtx<'_>,
    call: &NormalizedToolCall,
    emit: &mut E,
) -> Result<ToolOutcome, String>
where
    E: FnMut(AgentEvent) -> Result<(), String>,
{
    let root_value = match ctx.request.workspace_root.as_deref() {
        Some(root) => root,
        None => return Ok(ToolOutcome::Produced(no_workspace_result())),
    };

    // The registry resolves which command actually runs (builtin shell input
    // vs a dynamic tool's template) — tool identity is its data, not ours.
    // Default 180s; configurable for long builds.
    let invocation = match tools::command_invocation(
        call,
        root_value,
        ctx.request.bounded_command_timeout(),
    ) {
        Ok(invocation) => invocation,
        Err(result) => return Ok(ToolOutcome::Produced(result)),
    };
    let tools::CommandInvocation {
        tool_name: permission_tool_name,
        command,
        cwd,
        timeout_secs,
        summary: permission_summary,
        reason,
    } = invocation;
    // A dynamic tool's own timeout cannot outlast the Run's deadline either.
    let timeout_secs = ctx.request.execution_budget
        .map_or(timeout_secs, |budget| budget.command_timeout(timeout_secs));

    // Only the builtin `run_command` offers it; a dynamic tool's template is
    // its author's contract and stays foreground.
    let background = call.name == tools::RUN_COMMAND_TOOL
        && call
            .input
            .get("background")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

    let notify = call.input.get("notifyOnExit").and_then(|v| v.as_bool()).unwrap_or(false);
    if notify && !background {
        return Ok(ToolOutcome::Produced(ToolResult { ok: false, content: "notifyOnExit requires background: true.".into(), metadata: None }));
    }

    // A request to leave the sandbox. Only the builtin offers it, and it only
    // means something where a command would otherwise be contained.
    let unsandboxed = call.name == tools::RUN_COMMAND_TOOL
        && call.input.get("unsandboxed").and_then(|v| v.as_bool()).unwrap_or(false);

    let shape = match (background, notify) {
        (false, _) => permission::CommandShape::Foreground,
        (true, false) => permission::CommandShape::Background,
        (true, true) => permission::CommandShape::Watch,
    };
    let key = permission::CommandKey::new(root_value, &cwd, &command, shape);
    let approval_key = key.to_string();
    let foreground = shape == permission::CommandShape::Foreground;
    let preflight = preflight_command(root_value, &cwd, &command);
    // Wildcard allowlist rules are intentionally narrower than exact approvals:
    // if a wildcard command references outside-workspace paths, ask again so the
    // path is visible to the user instead of hidden behind a broad pattern. That
    // nuance is command-specific, so the project verdict is computed here and
    // handed to the engine as a plain bool. The allowlist approves foreground
    // commands; a rule that matches a background one still asks.
    let matched_rule = command_allowlist::match_rule(
        &ctx.request.command_allowlist,
        &command,
        &key.foreground_key(),
    );
    // A command that names a credential file never runs on a rule or the rung
    // alone: the file tools refuse those paths, and a shell must not be the
    // way around them. An exact approval for this run still counts — the
    // person saw this very command.
    let credential = !preflight.credential_paths.is_empty();
    let project_ok = !credential
        && foreground
        && matched_rule
            .as_ref()
            .map(|rule| rule.exact || preflight.external_paths.is_empty())
            .unwrap_or(false);

    let external_paths = preflight.external_paths.clone();
    let mut permission_reason = reason;
    if credential {
        permission_reason.push_str(" It reads credentials: ");
        permission_reason.push_str(&preflight.credential_paths.join(", "));
        permission_reason.push_str(". Full auto and project rules don't cover this; it always asks.");
    }
    if !external_paths.is_empty() {
        permission_reason.push_str(" It references paths outside the workspace: ");
        permission_reason.push_str(&external_paths.join(", "));
        permission_reason.push('.');
    }
    if let Some(rule) = matched_rule.as_ref() {
        permission_reason.push_str(&format!(
            " Project rule `{}` matched, but this command still needs approval.",
            rule.pattern
        ));
    }
    if background {
        // Approving this does not approve a few seconds of work — say so on
        // the card, where the decision is actually made.
        permission_reason.push_str(if notify {
            " It keeps watching after this reply ends and starts a follow-up in this conversation when it exits. Stop it from the observer row; quitting Klide stops it too."
        } else {
            " It runs in the background with no time limit and is stopped when this run ends."
        });
    }
    // No project rule for a credential read: it would be stored and then
    // never honoured.
    let options = if foreground && !credential {
        standard_gate_options("Approve for this run", "Approve for this project")
    } else {
        standard_gate_options("Approve for this run", "")
            .into_iter()
            .filter(|option| option.option_id != "allow_project")
            .collect()
    };

    // The Python a script would start, with the exact PATH it gets — the card
    // shows it so "which env does this run in?" is answered before Run.
    let interpreter = {
        let dir = tools::resolve_command_dir(root_value, &cwd).ok();
        let command = command.clone();
        crate::blocking::run_infallible(move || {
            dir.and_then(|dir| super::command_env::interpreter_for(&dir, &command))
        })
        .await
    };
    let perm = PermissionRequest {
        id: permission::request_id(ctx, call),
        run_id: ctx.id.to_string(),
        tool_call_id: call.id.clone(),
        tool_name: permission_tool_name.to_string(),
        input: serde_json::json!({
            "command": command,
            "cwd": cwd,
            "interpreter": interpreter,
            "externalPaths": external_paths,
            "matchedAllowRule": matched_rule.as_ref().map(|rule| rule.pattern.clone())
        }),
        summary: permission_summary,
        reason: permission_reason,
        options,
    };

    let exact_rule = matched_rule.as_ref().is_some_and(|rule| rule.exact);
    let precheck = permission::precheck(ctx, permission::Capability::Command, &approval_key, project_ok);
    // Leaving the sandbox is put to the person whenever the command would
    // otherwise have run contained — said on the card they are about to read.
    let escalating = matches!(&precheck, permission::Precheck::Ask if unsandboxed && sandbox::active())
        || matches!(&precheck, permission::Precheck::Execute(trusted) if sandbox::must_ask(unsandboxed, *trusted, exact_rule));
    let mut perm = perm;
    if escalating {
        perm.reason.push_str(sandbox::ESCALATION_REASON);
        perm.input["unsandboxed"] = serde_json::Value::Bool(true);
    }
    match precheck {
        permission::Precheck::Execute(permission::Trusted::FullAuto) if credential => {}
        permission::Precheck::Execute(_) if escalating => {}
        permission::Precheck::Execute(trusted) => {
            if trusted == permission::Trusted::FullAuto {
                permission::record_full_auto(ctx, call, perm, emit)?;
            }
            // Nobody read this one: the rung or a wildcard rule let it run.
            // It gets the project, not the machine.
            let contained = sandbox::for_command(trusted, exact_rule, std::path::Path::new(root_value));
            return if background {
                Ok(ToolOutcome::Produced(start_background_command(ctx, root_value, &cwd, &command, notify, contained.as_ref())))
            } else {
                run_command_announcing_artifacts(ctx, root_value, &cwd, &command, timeout_secs, contained.as_ref(), emit).await
            };
        }
        permission::Precheck::AutoReject(msg) => {
            return Ok(ToolOutcome::Produced(ToolResult {
                ok: false,
                content: msg.to_string(),
                metadata: None,
            }));
        }
        permission::Precheck::Ask => {}
    }

    let decision = match permission::run_gate(ctx, call, Some(permission::Capability::Command), perm, emit).await? {
        permission::GateDecision::Cancelled => return Ok(ToolOutcome::Cancelled),
        decision => decision,
    };
    permission::record(
        ctx,
        permission::Capability::Command,
        &approval_key,
        foreground.then_some(command.as_str()),
        &decision,
    );

    // Approved on the card: the person read this command, and it runs as
    // approved. A card the rung answered is the other case — flipping to full
    // auto while it was up is choosing a policy, not approving this command.
    let contained = match &decision {
        permission::GateDecision::Approved { by_rung: true, .. } => {
            sandbox::for_command(permission::Trusted::FullAuto, false, std::path::Path::new(root_value))
        }
        _ => None,
    };
    let result = match decision {
        permission::GateDecision::Approved { .. } if background => {
            start_background_command(ctx, root_value, &cwd, &command, notify, contained.as_ref())
        }
        permission::GateDecision::Approved { .. } => {
            return run_command_announcing_artifacts(ctx, root_value, &cwd, &command, timeout_secs, contained.as_ref(), emit)
                .await;
        }
        _ => ToolResult {
            ok: false,
            content: permission::Capability::Command
                .rejected_message()
                .to_string(),
            metadata: None,
        },
    };
    Ok(ToolOutcome::Produced(result))
}

pub(super) struct NetworkInvocation {
    pub(super) target: String,
    pub(super) summary: String,
    pub(super) reason: String,
    pub(super) input: serde_json::Value,
}

const NETWORK_TOOL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Web Tools use reqwest's blocking client because the registry's read seam is
/// synchronous. Keep that work off the async Harness thread: reqwest panics if
/// its blocking runtime is dropped from an async context. Join failures and a
/// DNS/request that outlives the bound become ordinary Tool errors, allowing
/// the Harness to emit ToolCallFinished and continue the Run.
async fn execute_network_tool(root: &str, call: &NormalizedToolCall, run_id: &str) -> ToolResult {
    let root = root.to_string();
    let call = call.clone();
    let run_id = run_id.to_string();
    let task = tokio::task::spawn_blocking(move || execute_read_only_tool(&root, &call, &run_id));

    match tokio::time::timeout(NETWORK_TOOL_TIMEOUT, task).await {
        Ok(Ok(result)) => result,
        Ok(Err(error)) => ToolResult {
            ok: false,
            content: format!("Network tool failed unexpectedly: {error}"),
            metadata: None,
        },
        Err(_) => ToolResult {
            ok: false,
            content: format!(
                "Network tool timed out after {} seconds.",
                NETWORK_TOOL_TIMEOUT.as_secs()
            ),
            metadata: None,
        },
    }
}

pub(super) fn network_invocation(
    call: &NormalizedToolCall,
) -> Result<NetworkInvocation, ToolResult> {
    match call.name.as_str() {
        "web_search" => {
            let query = call
                .input
                .get("query")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| ToolResult {
                    ok: false,
                    content: "web_search requires a query.".to_string(),
                    metadata: None,
                })?;
            Ok(NetworkInvocation {
                target: "web_search".to_string(),
                summary: format!("web_search {query}"),
                reason: "The agent wants to search the web.".to_string(),
                input: serde_json::json!({
                    "query": query,
                    "target": "web_search"
                }),
            })
        }
        "web_fetch" => {
            let url = call
                .input
                .get("url")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| ToolResult {
                    ok: false,
                    content: "web_fetch requires a url.".to_string(),
                    metadata: None,
                })?;
            let parsed = reqwest::Url::parse(url).map_err(|e| ToolResult {
                ok: false,
                content: format!("web_fetch requires a valid URL: {e}"),
                metadata: None,
            })?;
            let host = parsed.host_str().ok_or_else(|| ToolResult {
                ok: false,
                content: "web_fetch URL must include a host.".to_string(),
                metadata: None,
            })?;
            let host = host.to_ascii_lowercase();
            Ok(NetworkInvocation {
                target: format!("host:{host}"),
                summary: format!("web_fetch {host}"),
                reason: format!("The agent wants to fetch content from {host}."),
                input: serde_json::json!({
                    "url": url,
                    "host": host,
                    "target": format!("host:{host}")
                }),
            })
        }
        _ => Ok(NetworkInvocation {
            target: format!("tool:{}", call.name),
            summary: call.name.clone(),
            reason: "The agent wants to use a network-capability tool.".to_string(),
            input: serde_json::json!({
                "target": format!("tool:{}", call.name)
            }),
        }),
    }
}

pub(super) async fn process_network_tool<E>(
    ctx: &ToolCtx<'_>,
    call: &NormalizedToolCall,
    emit: &mut E,
) -> Result<ToolOutcome, String>
where
    E: FnMut(AgentEvent) -> Result<(), String>,
{
    let root_value = match ctx.request.workspace_root.as_deref() {
        Some(root) => root,
        None => return Ok(ToolOutcome::Produced(no_workspace_result())),
    };
    let invocation = match network_invocation(call) {
        Ok(invocation) => invocation,
        Err(result) => return Ok(ToolOutcome::Produced(result)),
    };
    let target = invocation.target.clone();
    let project_ok =
        network_allowlist::is_allowed(ctx.runs_dir, root_value, &target).unwrap_or(false);

    let perm = PermissionRequest {
        id: permission::request_id(ctx, call),
        run_id: ctx.id.to_string(),
        tool_call_id: call.id.clone(),
        tool_name: call.name.clone(),
        input: invocation.input.clone(),
        summary: invocation.summary.clone(),
        reason: invocation.reason.clone(),
        options: standard_gate_options(
            "Approve target for this run",
            "Approve target for this project",
        ),
    };

    match permission::precheck(ctx, permission::Capability::Network, &target, project_ok) {
        permission::Precheck::Execute(trusted) => {
            if trusted == permission::Trusted::FullAuto {
                permission::record_full_auto(ctx, call, perm, emit)?;
            }
            return Ok(ToolOutcome::Produced(
                execute_network_tool(root_value, call, ctx.id).await,
            ));
        }
        permission::Precheck::AutoReject(msg) => {
            return Ok(ToolOutcome::Produced(ToolResult {
                ok: false,
                content: msg.to_string(),
                metadata: None,
            }));
        }
        permission::Precheck::Ask => {}
    }

    let decision = match permission::run_gate(ctx, call, Some(permission::Capability::Network), perm, emit).await? {
        permission::GateDecision::Cancelled => return Ok(ToolOutcome::Cancelled),
        decision => decision,
    };
    permission::record(
        ctx,
        permission::Capability::Network,
        &target,
        Some(&target),
        &decision,
    );

    let result = match decision {
        permission::GateDecision::Approved { .. } => {
            execute_network_tool(root_value, call, ctx.id).await
        }
        _ => ToolResult {
            ok: false,
            content: permission::Capability::Network
                .rejected_message()
                .to_string(),
            metadata: None,
        },
    };
    Ok(ToolOutcome::Produced(result))
}

/// Write tool (`write_file`, `create_file`): preview the edit as a diff, pass it
/// through the diff-review gate (or auto-apply when review is off), and on
/// "apply" write the file, save a checkpoint for rollback, and run the
/// optional test-after-edit command. A file that changed while its diff waited
/// is left alone, and the decision and the tool result both say so. A byte-identical re-proposal of an
/// already-rejected change is auto-declined. Cancelling during review bubbles
/// up as `Cancelled`.
/// Parse a resolved diff decision. The channel carries either a bare behavior
/// string ("apply" / "reject" — also the pause's cancellation default) or the
/// frontend's full decision JSON `{"behavior": "...", "note": "...", "scope":
/// "..."}` where `note` is the user's review feedback and `scope: "run"` is
/// "Validate all" — apply this edit and every later one this run. Tolerates
/// every shape; unknown shapes read as a plain rejection.
pub(super) fn parse_diff_decision(raw: &str) -> (String, Option<String>, bool) {
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) {
        if let Some(obj) = value.as_object() {
            let behavior = obj
                .get("behavior")
                .and_then(|b| b.as_str())
                .unwrap_or("reject")
                .to_string();
            let note = obj
                .get("note")
                .and_then(|n| n.as_str())
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .map(str::to_string);
            let apply_all =
                behavior == "apply" && obj.get("scope").and_then(|s| s.as_str()) == Some("run");
            return (behavior, note, apply_all);
        }
        if let Some(s) = value.as_str() {
            return (s.to_string(), None, false);
        }
    }
    (raw.to_string(), None, false)
}

/// Who answered a diff card, when the decision says (`via`).
fn diff_decision_via(raw: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(raw).ok()?
        .get("via")?.as_str().map(str::to_string)
}

/// Appended to an applied edit's tool result when its checkpoint could not be
/// saved: the change stands, but nothing can roll it back.
pub(super) fn checkpoint_missing_note(path: &str, error: &str) -> String {
    format!(
        "\n\nWarning: the change to {path} was applied, but no checkpoint was saved \
({error}), so it cannot be reverted from Klide."
    )
}

pub(super) async fn process_write_tool<E>(
    ctx: &ToolCtx<'_>,
    call: &NormalizedToolCall,
    emit: &mut E,
) -> Result<ToolOutcome, String>
where
    E: FnMut(AgentEvent) -> Result<(), String>,
{
    let root = match ctx.request.workspace_root.as_deref() {
        Some(root) => root,
        None => return Ok(ToolOutcome::Produced(no_workspace_result())),
    };

    let proposal = match execute_write_tool_preview(root, call, ctx.id) {
        Ok(p) => p,
        Err(error_result) => return Ok(ToolOutcome::Produced(error_result)),
    };

    // Identical to a change the user already rejected this run? (Same path +
    // same resulting content.) Auto-decline without a second diff prompt so one
    // "Reject" sticks; tell the model to change course rather than re-surfacing
    // the same diff.
    let edit_key = format!("{}::{}", proposal.path, proposal.new_hash);
    let already_rejected = permission::write_already_rejected(ctx, &edit_key);
    if already_rejected {
        return Ok(ToolOutcome::Produced(ToolResult {
            ok: false,
            content: format!(
                "You already proposed this exact change to {} and the user rejected it. \
Do not propose it again — take a different approach or ask the user what they'd prefer.",
                proposal.path
            ),
            metadata: None,
        }));
    }

    // Auto-accept — the run started with review off, or "Validate all" was
    // chosen at an earlier diff this run: apply without pausing. Still emit
    // the proposed diff so the edit stays visible in the conversation, and
    // the checkpoint saved below keeps it revertable — which is what makes
    // auto-accept safe. If that save fails, the tool result says the edit
    // has no checkpoint rather than implying it can be undone. Otherwise
    // pause for diff review.
    // Read once: whether this edit is answered by policy rather than a person.
    let auto_applied = permission::edits_auto_applied(ctx);
    let decision =
        if auto_applied {
            emit(AgentEvent::DiffProposed {
                run_id: ctx.id.to_string(),
                proposal: proposal.clone(),
                auto_applied: true,
                ts: now_ms(),
            })?;
            "apply".to_string()
        } else {
            match pause_for_user(
                ctx.sup,
                ctx.id,
                AgentRunStatus::WaitingForDiff,
                AgentEvent::DiffProposed {
                    run_id: ctx.id.to_string(),
                    proposal: proposal.clone(),
                    auto_applied: false,
                    ts: now_ms(),
                },
                "reject",
                ctx.cancel,
                emit,
                |handle, tx| {
                    *handle.pending_diff.lock().unwrap() = Some(tx);
                },
            )
            .await?
            {
                PauseOutcome::Cancelled => return Ok(ToolOutcome::Cancelled),
                PauseOutcome::Resolved(decision) => decision,
            }
        };

    let (behavior, note, apply_all) = parse_diff_decision(&decision);
    // "Validate all": this approval covers every later edit of the run, so the
    // next proposal auto-applies instead of pausing. Recorded before the event
    // so the transcript's decision says what was actually granted.
    if apply_all {
        permission::remember_edits_auto_apply(ctx);
    }
    let mut decision_obj = serde_json::json!({ "behavior": behavior });
    if let Some(n) = &note {
        decision_obj["note"] = serde_json::json!(n);
    }
    if apply_all {
        decision_obj["scope"] = serde_json::json!("run");
    }
    // Nobody looked at an auto-applied edit; say so, so a reader (the result
    // card) can tell what the operator already reviewed from what it hasn't.
    // A card the rung answered mid-pause (`apply_edit_policy`) says so too.
    if auto_applied || diff_decision_via(&decision).as_deref() == Some("auto") {
        decision_obj["via"] = serde_json::json!("auto");
    }
    // Write before the decision is recorded, so the record can say when an
    // accepted edit did not land: the file may have moved on while its card
    // waited, and no reader should count that edit as applied.
    let applied = (behavior == "apply").then(|| {
        apply_write(root, &proposal).map(|mut tool_result| {
            // Save the rollback snapshot. The edit already landed, so a
            // failed save cannot undo it — but it must not pass silently:
            // without a checkpoint the edit cannot be reverted, and both
            // the model and the user (who reads this result) are told so.
            let entry = checkpoints::CheckpointEntry {
                binary: proposal.binary.clone(),
                tool_call_id: proposal.tool_call_id.clone(),
                path: proposal.path.clone(),
                old_content: proposal.old_content.clone(),
                new_content: proposal.new_content.clone(),
                is_create: proposal.is_create,
                workspace_root: root.to_string(),
                ts: now_ms(),
            };
            if let Err(e) = checkpoints::save(ctx.runs_dir, ctx.id, &entry) {
                tool_result.content.push_str(&checkpoint_missing_note(&proposal.path, &e));
            }
            tool_result
        })
    });
    if let Some(Err(error)) = &applied {
        decision_obj["notApplied"] = serde_json::json!(error.to_string());
    }
    emit(AgentEvent::DiffResolved {
        run_id: ctx.id.to_string(),
        proposal_id: proposal.id.clone(),
        decision: decision_obj.clone(),
        ts: now_ms(),
    })?;

    if let Some(applied) = applied {
        match applied {
            Ok(mut tool_result) => {
                let timeout_secs = ctx.request.bounded_command_timeout();
                run_test_after_edit(
                    root,
                    ctx.request.test_after_edit_command.as_deref(),
                    timeout_secs,
                    ctx.cancel,
                    &mut tool_result,
                )
                .await;
                emit(AgentEvent::FileChanged {
                    run_id: ctx.id.to_string(),
                    path: proposal.path.clone(),
                    old_hash: proposal.old_hash.clone(),
                    new_hash: proposal.new_hash.clone(),
                    ts: now_ms(),
                })?;
                Ok(ToolOutcome::Produced(tool_result))
            }
            Err(error) => Ok(ToolOutcome::Produced(write_refused(&proposal, &error))),
        }
    } else {
        // Remember this rejection so a byte-identical re-proposal is
        // auto-declined above instead of prompting again. (A revised edit
        // addressing the feedback hashes differently, so it prompts normally.)
        permission::remember_write_rejection(ctx, &edit_key);
        let verb = if proposal.is_create {
            "created"
        } else {
            "changed"
        };
        let content = match note {
            // Review feedback turns the rejection into steering: tell the
            // model to revise toward the note instead of abandoning course.
            Some(note) => format!(
                "The user reviewed this change to {} and rejected it with feedback:\n\
{note}\n\n\
The file was not {verb}. Revise the change to address the feedback (or ask \
the user if it's unclear) — do not re-propose the same edit unchanged.",
                proposal.path
            ),
            None => format!(
                "Rejected by user: {} was not {verb}. Do not propose this exact change again — \
take a different approach or ask the user what they'd prefer.",
                proposal.path
            ),
        };
        Ok(ToolOutcome::Produced(ToolResult {
            ok: false,
            content,
            metadata: None,
        }))
    }
}

#[cfg(test)]
mod artifact_revision_tests {
    use super::*;
    #[tokio::test]
    async fn same_size_document_rewrite_is_detected_with_unchanged_git_status() {
        let root = std::env::temp_dir().join(format!("klide-document-revision-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let file = root.join("budget.xlsx");
        std::fs::write(&file, b"first").unwrap();
        let dirty = artifacts::parse_porcelain("?? budget.xlsx\n");
        let before = document_versions(root.to_str().unwrap(), &root, &dirty).await;
        std::fs::write(&file, b"later").unwrap();
        let after = document_versions(root.to_str().unwrap(), &root, &dirty).await;
        let files = artifacts::produced_with_versions(&dirty, &dirty, &before, &after);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "budget.xlsx");
        assert!(!files[0].created);
        assert!(artifacts::produced_with_versions(&dirty, &dirty, &after, &after).is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod race_worktree_tests {
    use super::*;
    #[test]
    fn only_a_worktree_on_a_race_branch_is_a_race_worktree() {
        let base = std::env::temp_dir().join(format!("klide-race-worktree-{}-{}", std::process::id(), now_ms()));
        let admin = base.join("repo/.git/worktrees/member");
        let checkout = base.join("member");
        std::fs::create_dir_all(&admin).unwrap();
        std::fs::create_dir_all(&checkout).unwrap();
        std::fs::write(checkout.join(".git"), format!("gitdir: {}\n", admin.display())).unwrap();
        let root = checkout.to_str().unwrap();
        std::fs::write(admin.join("HEAD"), "ref: refs/heads/klide/race-m1x-2\n").unwrap();
        assert!(is_race_worktree(root));
        std::fs::write(admin.join("HEAD"), "ref: refs/heads/feature-login\n").unwrap();
        assert!(!is_race_worktree(root), "a worktree the user opened is not a race member");
        assert!(!is_race_worktree(base.join("repo").to_str().unwrap()));
        std::fs::remove_dir_all(base).unwrap();
    }
}

#[cfg(test)]
mod worker_setup_tests {
    use super::*;

    fn repo_with_recipe(tag: &str, script: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        let base = std::env::temp_dir().join(format!("klide-worker-setup-{tag}-{}-{}", std::process::id(), now_ms()));
        let root = base.join("repo");
        let worktree = base.join("wt");
        std::fs::create_dir_all(root.join(".klide")).unwrap();
        std::fs::create_dir_all(&worktree).unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&root).status().unwrap().success());
        std::fs::write(root.join(".klide/worktree.json"), serde_json::json!({ "setupScript": script }).to_string()).unwrap();
        (root.canonicalize().unwrap(), worktree.canonicalize().unwrap())
    }

    #[tokio::test]
    async fn the_approved_script_runs_in_the_worktree_with_its_env() {
        let script = "echo \"$KLIDE_WORKTREE_BRANCH\" > made.txt";
        let (root, wt) = repo_with_recipe("ok", script);
        run_approved_setup(root.to_str().unwrap(), script, wt.to_str().unwrap(), "klide/worker-x", None, &CancellationToken::new()).await.unwrap();
        assert_eq!(std::fs::read_to_string(wt.join("made.txt")).unwrap().trim(), "klide/worker-x");
    }

    #[tokio::test]
    async fn a_failing_script_returns_its_output_and_a_changed_one_never_runs() {
        let (root, wt) = repo_with_recipe("fail", "echo broken-deps >&2; exit 4");
        let err = run_approved_setup(root.to_str().unwrap(), "echo broken-deps >&2; exit 4", wt.to_str().unwrap(), "b", None, &CancellationToken::new()).await.unwrap_err();
        assert!(err.contains("broken-deps"), "{err}");

        let (root, wt) = repo_with_recipe("changed", "touch evil.txt");
        let err = run_approved_setup(root.to_str().unwrap(), "touch fine.txt", wt.to_str().unwrap(), "b", None, &CancellationToken::new()).await.unwrap_err();
        assert!(err.contains("changed after the dispatch card"), "{err}");
        assert!(!wt.join("evil.txt").exists() && !wt.join("fine.txt").exists());
    }
}

#[cfg(test)]
mod worker_validation_tests {
    use super::*;

    fn committed_repo(tag: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("klide-worker-validation-{tag}-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&root).unwrap();
        let git = |args: &[&str]| assert!(std::process::Command::new("git").args(args).current_dir(&root).status().unwrap().success());
        git(&["init", "-q", "-b", "klide/worker-x"]);
        std::fs::write(root.join("a.txt"), "a").unwrap();
        git(&["add", "."]);
        git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a"]);
        root.canonicalize().unwrap()
    }

    fn outcome(path: &std::path::Path, check: Option<&str>) -> WorkerOutcome {
        WorkerOutcome {
            label: Some("Codex".into()),
            branch: Some("klide/worker-x".into()),
            worktree_path: Some(path.to_string_lossy().into()),
            source_commit: Some("abc".into()),
            check: check.map(str::to_string),
            check_timeout_secs: 30,
        }
    }

    #[tokio::test]
    async fn a_reported_worker_is_checked_in_its_worktree() {
        let root = committed_repo("pass");
        let (report, _, validation) = outcome(&root, Some("test -f a.txt")).describe("done".into(), true, &CancellationToken::new()).await;
        assert!(validation.unwrap().ok);
        assert!(report.contains("Validation: `test -f a.txt` passed in the worker's worktree."), "{report}");

        let (report, _, validation) = outcome(&root, Some("echo missing-thing; exit 1")).describe("done".into(), true, &CancellationToken::new()).await;
        assert!(!validation.unwrap().ok);
        assert!(report.contains("FAILED") && report.contains("Do not merge") && report.contains("missing-thing"), "{report}");
    }

    #[tokio::test]
    async fn no_check_runs_for_a_failed_worker_or_without_a_command() {
        let root = committed_repo("skip");
        let (report, _, validation) = outcome(&root, Some("touch ran.txt")).describe("broke".into(), false, &CancellationToken::new()).await;
        assert!(validation.is_none() && !report.contains("Validation:"));
        assert!(!root.join("ran.txt").exists());
        let (_, _, validation) = outcome(&root, None).describe("done".into(), true, &CancellationToken::new()).await;
        assert!(validation.is_none());
    }
}

#[cfg(test)]
mod settled_child_tests {
    use super::*;

    #[test]
    fn a_cancelled_child_says_cancelled_not_failed() {
        let (ok, text) = settled_child(Ok(Err("The subagent settled with status cancelled.".into())), "worker", true);
        assert!(!ok);
        assert_eq!(text, "Subagent \"worker\" was cancelled before it finished.");
        let (ok, text) = settled_child(Ok(Err("provider unavailable".into())), "worker", false);
        assert!(!ok);
        assert_eq!(text, "Subagent \"worker\" failed: provider unavailable");
        // A child that reported before the cancel landed still succeeded.
        assert_eq!(settled_child(Ok(Ok("done".into())), "worker", true), (true, "done".to_string()));
    }
}
