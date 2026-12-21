//! A reviewed question travels to one remote conversation. The journal on
//! each side owns its own envelope IDs. No journal replication or remote
//! authority to submit arbitrary coordination commands.
use super::*;
use crate::coordination::{
    CoordinationActor as Actor, CoordinationCommand as Command,
    CoordinationDeliveryState as Delivery, CoordinationEnvelope as Envelope,
    CoordinationEnvelopeKind as Kind, CoordinationRunRegistration as Registration,
    CoordinationRunState as State, CoordinationSnapshot as Snapshot,
    CoordinationWorkerKind as Worker,
};
use sha2::{Digest, Sha256};

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub enum Exchange {
    Ask { body: String },
    Read,
    Received,
}

fn register(id: &str, label: &str, worker_kind: Worker) -> Command {
    Command::RegisterRun {
        registration: Registration {
            run_id: id.into(),
            worker_kind,
            label: Some(label.chars().take(80).collect()),
            mission_id: None,
            mission_task_id: None,
            parent_run_id: None,
        },
        initial_state: Some(State::Waiting),
    }
}

// Only these remote delegates expose agent_send on their native turns.
fn can_reply(provider: &str) -> bool {
    static PROVIDERS: OnceLock<Vec<&'static str>> = OnceLock::new();
    PROVIDERS
        .get_or_init(|| {
            serde_json::from_str(include_str!(
                "../../../../schemas/remote-question-providers.json"
            ))
            .expect("valid remote question providers")
        })
        .contains(&provider)
}

// Advertise only conversations this client actually started or opened.
pub(super) fn advertise(app: &tauri::AppHandle, root: &str, id: &str, provider: &str) {
    if !can_reply(provider) {
        return;
    }
    let supervisor = TauriSupervisor::new(app.clone());
    if let Err(error) = supervisor.coordination_apply(
        root,
        register(
            id,
            &format!("{provider} · remote · questions only"),
            Worker::Delegate,
        ),
    ) {
        eprintln!("Could not register remote peer: {error}");
    }
}

fn message(from: &str, to: &str, key: &str, body: String, reply_to: Option<String>) -> Command {
    Command::SendEnvelope {
        from: Actor::Run {
            run_id: from.into(),
        },
        to_run_id: to.into(),
        kind: if reply_to.is_some() {
            Kind::Answer
        } else {
            Kind::Question
        },
        body,
        reply_to,
        correlation_id: None,
        idempotency_key: Some(key.into()),
        source_refs: vec![],
    }
}

fn accept(run_id: &str, id: &str) -> Command {
    Command::ReviewEnvelope {
        actor: Actor::Operator,
        run_id: run_id.into(),
        envelope_id: id.into(),
        accept: true,
    }
}

fn acknowledge(host: &dyn RunSupervisor, root: &str, run: &str, id: &str) -> Result<(), String> {
    host.coordination_apply(
        root,
        Command::MarkEnvelopeDelivered {
            run_id: run.into(),
            envelope_id: id.into(),
        },
    )?;
    host.coordination_apply(
        root,
        Command::AcknowledgeEnvelope {
            run_id: run.into(),
            envelope_id: id.into(),
        },
    )?;
    Ok(())
}

pub(crate) fn on_host(
    host: &dyn RunSupervisor,
    data: &Path,
    checkout: &str,
    repo: Option<&str>,
    id: &str,
    key: &str,
    action: Exchange,
) -> Result<Option<String>, String> {
    if key.len() != 64 || !key.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid peer message ID".into());
    }
    // Revalidate ownership even for reads. A release or checkout change
    // invalidates the route, including after a reconnect.
    if continuity::list_on_host(data, checkout, repo, Some(id), &HashMap::new())?.is_empty() {
        return Err("This conversation is not in the selected remote project".into());
    }
    let checkout = resolve_checkout(checkout)?;
    let root = checkout.to_str().ok_or("Invalid project path")?;
    // One address per source conversation. The rest of the key identifies
    // the individual question without disclosing local paths to the peer.
    let peer = format!("peer_{}", &key[..32]);
    if peer == id {
        return Err("Invalid peer address".into());
    }
    let mut snapshot = host.coordination_snapshot(root)?;
    if let Exchange::Ask { body } = action {
        let events = read_events(&data.join("runs"), id)?;
        let provider = last_turn_provider(id, &events)
            .filter(|p| can_reply(p))
            .ok_or("Remote replies require Codex, Claude Code or OpenCode")?;
        // A moved conversation may not have had its first remote turn.
        if !snapshot.runs.iter().any(|r| r.registration.run_id == id) {
            host.coordination_apply(root, register(id, provider, Worker::Delegate))?;
        }
        // Never take a local actor ID, permission or tool command from the wire.
        host.coordination_apply(
            root,
            register(&peer, "Kit · remote question", Worker::Harness),
        )?;
        snapshot = host
            .coordination_apply(root, message(&peer, id, key, body, None))?
            .snapshot;
        let question = find_question(&snapshot, &peer, id, key)?;
        host.coordination_apply(root, accept(id, &question.id))?;
        return Ok(None);
    }
    let question = find_question(&snapshot, &peer, id, key)?;
    if let Some(answer) = crate::coordination::ops::accepted_answer(&snapshot, question) {
        if matches!(action, Exchange::Received) {
            acknowledge(host, root, &peer, &answer.id)?;
        }
        return Ok(Some(answer.body.clone()));
    }
    Ok(None)
}

fn find_question<'a>(
    snapshot: &'a Snapshot,
    peer: &str,
    id: &str,
    key: &str,
) -> Result<&'a Envelope, String> {
    snapshot
        .envelopes
        .iter()
        .map(|row| &row.envelope)
        .find(|msg| {
            msg.from
                == (Actor::Run {
                    run_id: peer.into(),
                })
                && msg.to_run_id == id
                && msg.kind == Kind::Question
                && msg.idempotency_key.as_deref() == Some(key)
        })
        .ok_or_else(|| "Remote question was not found".into())
}

fn key_for(binding: &Binding, root: &str, question: &Envelope) -> String {
    let channel = (
        &binding.machine_id,
        &binding.ssh_host,
        &binding.checkout,
        root,
        &question.from,
    );
    let channel = Sha256::digest(serde_json::to_vec(&channel).expect("strings serialize"));
    let envelope = (&question.id, &question.to_run_id, &question.body);
    let envelope = Sha256::digest(serde_json::to_vec(&envelope).expect("strings serialize"));
    format!(
        "{}{}",
        &format!("{channel:x}")[..32],
        &format!("{envelope:x}")[..32]
    )
}

fn route(base: &Path, root: &str, id: &str) -> Result<(Binding, Option<String>), String> {
    let binding = binding(base, id)?.ok_or("Conversation has moved. Reopen it before sending.")?;
    let machine =
        crate::machines::get(&binding.machine_id).ok_or("Machine is no longer connected")?;
    if machine.ssh_host != binding.ssh_host || machine.remote_checkout(root) != binding.checkout {
        return Err("The conversation's destination changed. Check Settings → Machines.".into());
    }
    crate::machines::validate_machine(&machine)?;
    let repo = continuity::project_scope(&machine, root)?;
    Ok((binding, repo))
}

fn exchange_on(
    conn: &dyn MachineConnection,
    binding: &Binding,
    repo: Option<String>,
    id: &str,
    key: &str,
    action: Exchange,
) -> Result<Option<String>, String> {
    match query_on(
        conn,
        binding,
        &Request::RemotePeer {
            checkout: binding.checkout.clone(),
            repo,
            run_id: id.into(),
            key: key.into(),
            action,
        },
    ) {
        Ok(Response::RemotePeer { answer }) => Ok(answer),
        Ok(_) => Err("Unexpected remote peer response".into()),
        Err(e) if e.contains("unknown variant") => {
            Err("Update the Run host in Settings → Machines to send questions".into())
        }
        Err(e) => Err(e),
    }
}

fn receipt(base: &Path, key: &str) -> PathBuf {
    base.join("peer-questions").join(key)
}

#[tauri::command]
pub async fn approve_machine_question(
    app: tauri::AppHandle,
    workspace_root: String,
    machine_id: String,
    run_id: String,
    envelope_id: String,
    body: String,
) -> Result<(), String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::blocking::run(move || {
        let lock = placement::lock(&base, &run_id)?;
        let host = TauriSupervisor::new(app.clone());
        let root = &workspace_root;
        let (binding, repo) = route(&base, root, &run_id)?;
        if binding.machine_id != machine_id {
            return Err("Machine changed. Review the question again.".into());
        }
        let snapshot = host.coordination_snapshot(root)?;
        let row = snapshot
            .envelopes
            .iter()
            .find(|row| {
                row.envelope.id == envelope_id
                    && row.envelope.to_run_id == run_id
                    && row.envelope.kind == Kind::Question
                    && row.envelope.body == body
                    && row.delivery_state == Delivery::Queued
            })
            .ok_or("This question changed. Review it again.")?;
        let Actor::Run { run_id: sender } = &row.envelope.from else {
            return Err("Expected an agent question".into());
        };
        if !snapshot.runs.iter().any(|run| {
            run.registration.run_id == *sender && run.registration.worker_kind == Worker::Harness
        }) || placement::get(&base, sender)?.is_some()
        {
            return Err("Only local Kit conversations can ask a remote delegate".into());
        }
        let key = key_for(&binding, root, &row.envelope);
        let path = receipt(&base, &key);
        std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
        // SSH may reconnect. Never block a move while waiting on the host.
        drop(lock);
        exchange_on(
            crate::machine_connection::live(),
            &binding,
            repo.clone(),
            &run_id,
            &key,
            Exchange::Ask { body },
        )?;
        let _lock = placement::lock(&base, &run_id)?;
        let (current, current_repo) = route(&base, root, &run_id)?;
        if current_repo != repo || key_for(&current, root, &row.envelope) != key {
            return Err("The conversation moved during delivery. Check the original machine before retrying.".into());
        }
        // Only a question explicitly approved here can start background reads.
        crate::durable::write_atomic_private(&path, b"pending")?;
        let outcome = host.coordination_apply(root, accept(&run_id, &envelope_id))?;
        resume(&app, root, &outcome.snapshot);
        Ok(())
    })
    .await
}

fn collect(
    host: &dyn RunSupervisor,
    root: &str,
    question: &Envelope,
    key: &str,
    body: String,
) -> Result<(), String> {
    let Actor::Run { run_id: sender } = &question.from else {
        return Err("Expected an agent question".into());
    };
    host.coordination_apply(
        root,
        message(
            &question.to_run_id,
            sender,
            key,
            body,
            Some(question.id.clone()),
        ),
    )?;
    acknowledge(host, root, &question.to_run_id, &question.id)
}

// Resume pending reads when a project reopens. A dropped response can only
// repeat a read or a keyed journal append, never a turn or approval.
pub(crate) fn resume(app: &tauri::AppHandle, root: &str, snapshot: &Snapshot) {
    use std::collections::HashSet;
    static ACTIVE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    let Ok(base) = app.path().app_data_dir() else {
        return;
    };
    if !std::fs::read_dir(base.join("peer-questions"))
        .is_ok_and(|mut entries| entries.next().is_some())
    {
        return;
    }
    let active = ACTIVE.get_or_init(Default::default);
    for row in &snapshot.envelopes {
        if row.envelope.kind != Kind::Question
            || !matches!(
                row.delivery_state,
                Delivery::Accepted | Delivery::Delivered | Delivery::Acknowledged
            )
        {
            continue;
        }
        let question = &row.envelope;
        let Ok(Some(destination)) = binding(&base, &question.to_run_id) else {
            continue;
        };
        let key = key_for(&destination, root, question);
        let path = receipt(&base, &key);
        if !path.is_file() || !active.lock().unwrap().insert(key.clone()) {
            continue;
        }
        let (base, root, question, host) = (
            base.clone(),
            root.to_owned(),
            question.clone(),
            TauriSupervisor::new(app.clone()),
        );
        struct ActiveRead(&'static Mutex<HashSet<String>>, String);
        impl Drop for ActiveRead {
            fn drop(&mut self) {
                self.0.lock().unwrap().remove(&self.1);
            }
        }
        let guard = ActiveRead(active, key.clone());
        std::thread::spawn(move || {
            let _guard = guard;
            let id = &question.to_run_id;
            for attempt in 0..60 {
                if !path.is_file() {
                    break;
                }
                let Ok((binding, repo)) = route(&base, &root, id) else {
                    break;
                };
                if key_for(&binding, &root, &question) != key {
                    break;
                }
                if let Ok(Some(body)) = exchange_on(
                    crate::machine_connection::live(),
                    &binding,
                    repo.clone(),
                    id,
                    &key,
                    Exchange::Read,
                ) {
                    // A move may have completed while SSH was reconnecting.
                    let Ok(_lock) = placement::lock(&base, id) else {
                        continue;
                    };
                    let Ok((current, current_repo)) = route(&base, &root, id) else {
                        break;
                    };
                    if key_for(&current, &root, &question) != key || current_repo != repo {
                        break;
                    }
                    if collect(&host, &root, &question, &key, body).is_err() {
                        break;
                    }
                    drop(_lock);
                    if exchange_on(
                        crate::machine_connection::live(),
                        &binding,
                        repo,
                        id,
                        &key,
                        Exchange::Received,
                    )
                    .is_ok()
                    {
                        let _ = std::fs::remove_file(&path);
                        break;
                    }
                }
                std::thread::sleep(std::time::Duration::from_secs((2 + attempt).min(30)));
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coordination::{
        ops::{self, Settled},
        CoordinationStoreState,
    };

    fn host(data: &Path) -> Arc<daemon::RunHost> {
        daemon::RunHost::new(data.into(), Arc::new(|_, _, _| {}))
    }

    fn send(host: &dyn RunSupervisor, actor: ops::Actor<'_>, request: ops::SendRequest) {
        let store = CoordinationStoreState::default();
        let mut park = ops::NeverCancelled::new(&store, actor.workspace_root);
        let done =
            ops::block_on(ops::send(&SupervisorHost(host, Path::new("")), actor, &request, &mut park)).unwrap();
        assert!(matches!(done, Settled::Done(_)));
    }

    fn read_one(
        host: &dyn RunSupervisor,
        actor: ops::Actor<'_>,
        reply_to: Option<String>,
    ) -> Envelope {
        let store = CoordinationStoreState::default();
        let mut park = ops::NeverCancelled::new(&store, actor.workspace_root);
        let req = ops::WaitRequest {
            reply_to,
            timeout_seconds: Some(2),
            ..Default::default()
        };
        let result =
            ops::block_on(ops::wait(&SupervisorHost(host, Path::new("")), actor, &req, &mut park)).unwrap();
        let Settled::Done(ops::WaitOutcome::Delivered(rows)) = result else {
            panic!("no delivery")
        };
        assert_eq!(rows.len(), 1);
        rows[0].envelope.clone()
    }

    #[test]
    fn kit_and_delegate_recover_a_single_answer_across_two_stores() {
        for provider in ["codex", "claude-code", "opencode"] {
            check_round_trip(provider);
        }
    }

    fn check_round_trip(provider: &str) {
        let base = std::env::temp_dir().join(transcripts::run_id());
        let client = base.join("client");
        let data = base.join("server");
        let project = base.join("project");
        let unrelated = base.join("elsewhere");
        for dir in [&client, &project, &unrelated, &data.join("runs")] {
            std::fs::create_dir_all(dir).unwrap()
        }
        let project = project.canonicalize().unwrap();
        let here = client.to_str().unwrap();
        let there = project.to_str().unwrap();
        let kit = ops::Actor {
            run_id: "kit",
            workspace_root: here,
        };
        let delegate = ops::Actor {
            run_id: "delegate",
            workspace_root: there,
        };
        let local = host(&client);
        let remote = host(&data);
        std::fs::write(
            data.join("runs/delegate.checkout.json"),
            serde_json::to_vec(&project).unwrap(),
        )
        .unwrap();
        transcripts::append_event(
            &data.join("runs"),
            "delegate",
            0,
            &AgentEvent::RunStarted {
                run_id: "delegate".into(),
                cwd: None,
                provider: provider.into(),
                mode: AgentMode::Chat,
                model: "default".into(),
                ts: 1,
            },
        )
        .unwrap();
        for (id, kind) in [("kit", Worker::Harness), ("delegate", Worker::Delegate)] {
            local
                .coordination_apply(here, register(id, id, kind))
                .unwrap();
        }
        send(
            local.as_ref(),
            kit,
            ops::SendRequest {
                to_run_id: "delegate".into(),
                kind: Some("question".into()),
                body: "Which test failed?".into(),
                ..Default::default()
            },
        );
        let snapshot = local.coordination_snapshot(here).unwrap();
        let q = &snapshot.envelopes[0].envelope;
        assert_eq!(snapshot.envelopes[0].delivery_state, Delivery::Queued);
        assert!(remote
            .coordination_snapshot(there)
            .unwrap()
            .envelopes
            .is_empty());
        let binding = Binding {
            machine_id: "test".into(),
            ssh_host: "test".into(),
            checkout: there.into(),
            inference: None,
            os: crate::remote_platform::HostOs::Linux,
        };
        let key = key_for(&binding, here, q);
        let mut next = q.clone();
        next.id = "different".into();
        let other = key_for(&binding, here, &next);
        assert_eq!(&key[..32], &other[..32]);
        assert_ne!(key, other);
        assert_ne!(key, key_for(&binding, "/another-project", q));
        let mut moved = binding.clone();
        moved.machine_id = "another-host".into();
        assert_ne!(key, key_for(&moved, here, q));
        assert!(!can_reply("vibe"));
        let ask = || Exchange::Ask {
            body: q.body.clone(),
        };
        let server_data = data.clone();
        let connection = crate::machine_connection::Fake::new(move |request| {
            crate::pty_daemon::test_round_trip(&server_data, request)
        });
        let call = |root: &str, action| {
            let mut route = binding.clone();
            route.checkout = root.into();
            exchange_on(&connection, &route, None, "delegate", &key, action)
        };
        assert!(call(unrelated.to_str().unwrap(), ask()).is_err());
        assert!(exchange_on(
            &connection,
            &binding,
            Some("other/project".into()),
            "delegate",
            &key,
            ask()
        )
        .is_err());
        assert!(!unrelated.join(".klide").exists());
        call(there, ask()).unwrap();
        drop(remote); // the acceptance response is lost
        let remote = host(&data);
        call(there, ask()).unwrap();
        assert!(call(
            there,
            Exchange::Ask {
                body: "different".into()
            }
        )
        .is_err());
        local
            .coordination_apply(here, accept("delegate", &q.id))
            .unwrap();
        let delivered = read_one(remote.as_ref(), delegate, None);
        assert_eq!(delivered.body, q.body);
        let Actor::Run { run_id: proxy } = delivered.from else {
            panic!("peer became operator")
        };
        send(
            remote.as_ref(),
            delegate,
            ops::SendRequest {
                to_run_id: proxy,
                kind: Some("answer".into()),
                body: "Checkout test".into(),
                reply_to: Some(delivered.id),
                ..Default::default()
            },
        );
        assert!(call(unrelated.to_str().unwrap(), Exchange::Read).is_err());
        for _ in 0..2 {
            let client = host(&client);
            let answer = call(there, Exchange::Read).unwrap().unwrap();
            collect(client.as_ref(), here, q, &key, answer).unwrap();
        }
        call(there, Exchange::Received).unwrap();
        let answer = read_one(local.as_ref(), kit, Some(q.id.clone()));
        assert_eq!(answer.body, "Checkout test");
        assert_eq!(
            answer.from,
            Actor::Run {
                run_id: "delegate".into()
            }
        );
        for snapshot in [
            local.coordination_snapshot(here).unwrap(),
            remote.coordination_snapshot(there).unwrap(),
        ] {
            assert_eq!(snapshot.envelopes.len(), 2);
            assert!(snapshot
                .envelopes
                .iter()
                .all(|row| row.delivery_state == Delivery::Acknowledged));
        }
        std::fs::remove_dir_all(base).unwrap();
    }
}
