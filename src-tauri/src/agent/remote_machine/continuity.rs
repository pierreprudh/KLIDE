//! Open an existing machine-owned conversation from another Klide installation.
//! SSH authorizes the computer. A saved checkout or matching repository scopes
//! discovery. Neither discovery nor opening a Run moves files or starts a turn.
use super::*;
use crate::pty_wire::RemoteConversation;

fn github_project(root: &str) -> Option<String> {
    let origin = crate::machines::origin_repo(root)?;
    crate::machine_github::Repo::from_origin(&origin).map(|repo| repo.slug().to_ascii_lowercase())
}

pub(super) fn project_scope(machine: &crate::machines::Machine, root: &str) -> Result<Option<String>, String> {
    let mapped = machine.checkouts.contains_key(root.trim_end_matches('/'))
        || machine.checkouts.contains_key(root);
    // A folder name alone isn't evidence that both clients mean the same repo.
    let repo = if mapped {
        None
    } else {
        Some(
            github_project(root)
                .ok_or("Choose this project’s checkout in Settings → Machines first.")?,
        )
    };
    Ok(repo)
}

fn destination(
    conn: &dyn MachineConnection,
    machine: Option<crate::machines::Machine>,
    root: &str,
) -> Result<(Binding, Option<String>), String> {
    let machine = machine.ok_or("Connect this computer in Settings → Machines first.")?;
    crate::machines::validate_machine(&machine)?;
    if !Path::new(root).is_absolute() || !Path::new(root).is_dir() {
        return Err("Open the local project first.".into());
    }
    let checkout = machine.remote_checkout(root);
    let repo = project_scope(&machine, root)?;
    let os = conn.target(&machine.ssh_host)?.os;
    Ok((
        Binding {
            machine_id: machine.id,
            ssh_host: machine.ssh_host,
            checkout,
            inference: None,
            os,
        },
        repo,
    ))
}

// None means the helper predates discovery. An empty list is a supported
// checkout with no conversations. Other failures must never offer an install.
fn discover(
    conn: &dyn MachineConnection,
    binding: &Binding,
    repo: Option<String>,
    id: Option<&str>,
) -> Result<Option<Vec<RemoteConversation>>, String> {
    let request = Request::RemoteConversations {
        checkout: binding.checkout.clone(),
        repo,
        run_id: id.map(str::to_owned),
    };
    discovery_result(query_on(conn, binding, &request))
}

fn discovery_result(
    reply: Result<Response, String>,
) -> Result<Option<Vec<RemoteConversation>>, String> {
    match reply {
        Ok(Response::RemoteConversations { rows }) => Ok(Some(rows)),
        Err(message) if message.contains("unknown variant `remote_conversations`") => Ok(None),
        Err(message) => Err(message),
        _ => Err("Unexpected response while listing conversations.".into()),
    }
}

#[tauri::command]
pub async fn machine_conversations(
    machine_id: String,
    workspace_root: String,
) -> Result<Option<Vec<RemoteConversation>>, String> {
    crate::blocking::run(move || {
        let conn = crate::machine_connection::live();
        let (binding, repo) =
            destination(conn, crate::machines::get(&machine_id), &workspace_root)?;
        discover(conn, &binding, repo, None)
    })
    .await
}

#[tauri::command]
pub async fn open_machine_conversation(
    app: tauri::AppHandle,
    machine_id: String,
    workspace_root: String,
    run_id: String,
) -> Result<Vec<AgentEvent>, String> {
    validate_run_id(&run_id)?;
    let _storage = crate::storage::RUN_STORAGE_GATE.lock().await;
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::blocking::run(move || {
        let conn = crate::machine_connection::live();
        let (binding, repo) =
            destination(conn, crate::machines::get(&machine_id), &workspace_root)?;
        let _lease = crate::process_lock::exclusive(&base.join("run-storage.lock"))?;
        let _lock = placement::lock(&base, &run_id)?;
        if app
            .state::<AgentSupervisorState>()
            .runs
            .lock()
            .map_err(|_| "Agent state unavailable")?
            .contains_key(&run_id)
            || daemon_client::statuses(&app)?.contains_key(&run_id)
        {
            return Err(run_host::busy(&run_id));
        }
        let events = attach(conn, &base, &app_runs_dir(&app)?, &binding, repo, &run_id)?;
        if let Some(provider) = last_turn_provider(&run_id, &events) {
            peer::advertise(&app, &workspace_root, &run_id, provider);
        }
        Ok(events)
    })
    .await
}

fn attach(
    conn: &dyn MachineConnection,
    base: &Path,
    runs: &Path,
    binding: &Binding,
    repo: Option<String>,
    id: &str,
) -> Result<Vec<AgentEvent>, String> {
    if let Some(existing) = placement::get(base, id)? {
        if existing.machine_id != binding.machine_id
            || existing.ssh_host != binding.ssh_host
            || existing.checkout != binding.checkout
        {
            return Err("This conversation is already linked to another destination.".into());
        }
    } else {
        ensure_no_local_history(runs, id)?;
        if placement::pending_release_path(base, id)?
            .try_exists()
            .map_err(|e| e.to_string())?
        {
            return Err("Finish bringing this conversation back before reopening it.".into());
        }
    }
    let rows = discover(conn, binding, repo, Some(id))?
        .ok_or("Update the Run host in Settings → Machines to open conversations here.")?;
    if rows.len() != 1 || rows[0].id != id {
        return Err("This conversation is no longer available for this project.".into());
    }
    // A second client reads through the same bounded sequence protocol. Never
    // replace a longer prefix if a live observer advanced during the read.
    let from = cache()
        .lock()
        .map_err(|_| "Remote replay cache unavailable")?
        .get(id)
        .map_or(0, Vec::len);
    let tail = fetch_on(conn, binding, id, from as u64)?;
    let mut store = cache()
        .lock()
        .map_err(|_| "Remote replay cache unavailable")?;
    let mut events = store.get(id).cloned().unwrap_or_default();
    merge_tail(&mut events, from, tail)?;
    if !matches!(events.first(), Some(AgentEvent::RunStarted { run_id, .. }) if run_id == id) {
        return Err("This conversation has no readable start. Refresh and try again.".into());
    }
    if placement::get(base, id)?.is_none() {
        placement::place(base, id, binding)?;
    }
    store.insert(id.into(), events.clone());
    Ok(events)
}

pub(crate) fn list_on_host(
    data: &Path,
    checkout: &str,
    repo: Option<&str>,
    id: Option<&str>,
    active: &HashMap<String, String>,
) -> Result<Vec<RemoteConversation>, String> {
    let checkout = resolve_checkout(checkout)?;
    if let Some(repo) = repo {
        if checkout.to_str().and_then(github_project).as_deref() != Some(repo) {
            return Err("The remote repository differs. Choose the correct checkout in Settings → Machines.".into());
        }
    }
    let runs = data.join("runs");
    let mut rows = Vec::new();
    if let Some(id) = id {
        validate_run_id(id)?;
        if let Some(row) = describe(&runs, &checkout, id, active.contains_key(id)) {
            rows.push(row);
        }
    } else if runs.try_exists().map_err(|e| e.to_string())? {
        for entry in std::fs::read_dir(&runs).map_err(|e| e.to_string())? {
            let name = entry.map_err(|e| e.to_string())?.file_name();
            let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".checkout.json")) else {
                continue;
            };
            if let Some(row) = describe(&runs, &checkout, id, active.contains_key(id)) {
                rows.push(row);
            }
        }
        rows.sort_by_key(|row| std::cmp::Reverse((row.active, row.updated_at)));
        rows.truncate(100);
    }
    Ok(rows)
}

fn describe(runs: &Path, checkout: &Path, id: &str, active: bool) -> Option<RemoteConversation> {
    validate_run_id(id).ok()?;
    let path = runs.join(format!("{id}.checkout.json"));
    let owner: PathBuf = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    if owner != checkout || !transcript_path(runs, id).is_file() {
        return None;
    }
    // Settled Runs have a compact summary. A first turn in flight or an
    // imported conversation may have only its journal.
    let (title, updated_at) = if let Ok(summary) = transcripts::read_summary(runs, id) {
        (summary.title, summary.updated_ms)
    } else {
        let events = read_events(runs, id).ok()?;
        let title = events
            .iter()
            .find_map(|event| match event {
                AgentEvent::UserMessage { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .unwrap_or("Remote conversation");
        (title.to_string(), events.last()?.ts())
    };
    let title: String = title
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .chars()
        .take(100)
        .collect();
    Some(RemoteConversation {
        id: id.into(),
        active,
        updated_at,
        title: if title.is_empty() {
            "Remote conversation".into()
        } else {
            title
        },
    })
}

pub(super) fn check_writer(
    runs: &Path,
    id: &str,
    expected: Option<u64>,
    active: bool,
) -> Result<(), String> {
    if active {
        return Err(run_host::busy(id));
    }
    let placed = runs
        .join(format!("{id}.checkout.json"))
        .try_exists()
        .map_err(|e| e.to_string())?;
    if placed {
        if let Some(seq) = expected {
            if read_events(runs, id)?.len() as u64 != seq {
                return Err(
                    "This conversation changed on another computer. Reopen it before sending."
                        .into(),
                );
            }
        }
    } else {
        // After another computer brings a Run back, this client can still
        // have a local binding, even across a restart with an empty cache.
        // A genuine move back here publishes a fresh checkout marker first.
        let returned = runs.join(".returned");
        let prefix = format!("{id}-");
        if expected.unwrap_or(0) > 0
            || (returned.try_exists().map_err(|e| e.to_string())?
                && std::fs::read_dir(returned)
                    .map_err(|e| e.to_string())?
                    .any(|entry| {
                        entry.map_or(true, |entry| {
                            entry
                                .file_name()
                                .to_string_lossy()
                                .strip_prefix(&prefix)
                                .is_some_and(|suffix| suffix.parse::<i64>().is_ok())
                        })
                    }))
        {
            return Err("This conversation left the machine. Reopen it on the computer that brought it back.".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::machine_connection::Fake;

    // Real placement files, transcripts and paged replay on a simulated SSH host.
    fn publish(data: &Path, checkout: &Path, id: &str, title: &str) {
        let runs = data.join("runs");
        std::fs::create_dir_all(&runs).unwrap();
        std::fs::write(
            runs.join(format!("{id}.checkout.json")),
            serde_json::to_vec(checkout).unwrap(),
        )
        .unwrap();
        transcripts::append_event(
            &runs,
            id,
            0,
            &AgentEvent::RunStarted {
                run_id: id.into(),
                cwd: Some("/server/worktree".into()),
                provider: "codex".into(),
                mode: AgentMode::Goal,
                model: "test".into(),
                ts: 1,
            },
        )
        .unwrap();
        message(&runs, id, 1, title);
    }

    fn message(runs: &Path, id: &str, seq: u64, text: &str) {
        transcripts::append_event(
            runs,
            id,
            seq,
            &AgentEvent::UserMessage {
                run_id: id.into(),
                message_id: format!("msg-{seq}"),
                attachments: vec![],
                text: text.into(),
                ts: seq as i64 + 1,
            },
        )
        .unwrap();
    }

    fn server(data: PathBuf) -> Fake {
        Fake::new(move |request| match request {
            Request::RemoteConversations {
                checkout,
                repo,
                run_id,
            } => {
                let rows = list_on_host(
                    &data,
                    checkout,
                    repo.as_deref(),
                    run_id.as_deref(),
                    &HashMap::new(),
                )?;
                Ok(Response::RemoteConversations { rows })
            }
            Request::RemoteRead {
                run_id, from_seq, ..
            } => {
                let (events, next_seq, more) = read_on_host(&data, run_id, *from_seq, 1)?;
                Ok(Response::RemoteEvents {
                    events,
                    next_seq,
                    more,
                })
            }
            _ => panic!("Browsing must not start, import, or move a conversation"),
        })
    }

    #[test]
    fn only_a_missing_discovery_request_offers_a_helper_update() {
        let old = "bad request: unknown variant `remote_conversations`, expected `ping`";
        assert!(discovery_result(Err(old.into())).unwrap().is_none());
        for error in [
            "bad request: missing field",
            "SSH denied",
            "unknown variant `chat`",
        ] {
            assert_eq!(discovery_result(Err(error.into())).unwrap_err(), error);
        }
        let empty = Response::RemoteConversations { rows: vec![] };
        assert!(discovery_result(Ok(empty)).unwrap().unwrap().is_empty());
    }

    #[test]
    fn second_client_replays_only_the_selected_project_and_can_continue_once_current() {
        let temp = super::super::tests::directory("continuity");
        let project = temp.canonicalize().unwrap();
        let data = project.join("host");
        let id = transcripts::run_id();
        let private = transcripts::run_id();
        publish(&data, &project, &id, "Export formats");
        publish(&data, &data, &private, "Other project");
        let conn = server(data.clone());
        let client_a = temp.join("a");
        let client_b = temp.join("b");
        let local = client_b.join("local");
        let machine = serde_json::from_value(serde_json::json!({
            "id": "build", "sshHost": "build", "checkouts": { project.to_str().unwrap(): project },
        }))
        .unwrap();
        let (binding, repo) = destination(&conn, Some(machine), project.to_str().unwrap()).unwrap();
        placement::place(&client_a, &id, &binding).unwrap();
        let rows = discover(&conn, &binding, repo, None).unwrap().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title, "Export formats");
        assert_eq!(rows[0].id, id);
        assert!(placement::get(&client_b, &id).unwrap().is_none());
        assert!(attach(&conn, &client_b, &local, &binding, None, &private).is_err());
        assert!(placement::get(&client_b, &private).unwrap().is_none());
        let open = || attach(&conn, &client_b, &local, &binding, None, &id).unwrap();
        assert_eq!(open().len(), 2);
        let runs = data.join("runs");
        assert!(check_writer(&runs, &id, Some(2), true).is_err());
        message(&runs, &id, 2, "More output while disconnected");
        assert!(check_writer(&runs, &id, Some(2), false).is_err());
        assert_eq!(open().len(), 3);
        assert_eq!(open().len(), 3);
        assert!(check_writer(&runs, &id, Some(3), false).is_ok());
        assert_eq!(
            placement::get(&client_a, &id).unwrap().unwrap().machine_id,
            "build"
        );
        assert_eq!(
            placement::get(&client_b, &id).unwrap().unwrap().machine_id,
            "build"
        );
        assert!(!transcript_path(&local, &id).exists());
        std::fs::remove_file(runs.join(format!("{id}.checkout.json"))).unwrap();
        assert!(check_writer(&runs, &id, Some(3), false).is_err());
        std::fs::create_dir_all(runs.join(".returned").join(format!("{id}-123"))).unwrap();
        assert!(check_writer(&runs, &id, None, false).is_err());
        assert!(check_writer(&runs, "new-thread", None, false).is_ok());
        assert!(discover(&conn, &binding, None, None)
            .unwrap()
            .unwrap()
            .is_empty());
        std::fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn no_discovery_for_an_unconfigured_client_an_unverified_project_or_failed_ssh() {
        let temp = super::super::tests::directory("refused");
        let root = temp.to_str().unwrap();
        let conn = Fake::new(|_| Err("SSH authorization denied".into()));
        let machine =
            serde_json::from_value(serde_json::json!({ "id":"build", "sshHost":"build" })).unwrap();
        assert!(destination(&conn, None, root).is_err());
        assert!(destination(&conn, Some(machine), root).is_err());
        assert!(conn.calls.lock().unwrap().is_empty());
        let machine = serde_json::from_value(serde_json::json!({
            "id":"build", "sshHost":"build", "checkouts": { root: root },
        }))
        .unwrap();
        let (binding, _) = destination(&conn, Some(machine), root).unwrap();
        assert!(list_on_host(&temp, root, Some("other/repo"), None, &HashMap::new()).is_err());
        let id = transcripts::run_id();
        let runs = temp.join("local");
        let denied = attach(&conn, &temp, &runs, &binding, None, &id).unwrap_err();
        assert!(denied.contains("authorization denied"));
        assert!(placement::get(&temp, &id).unwrap().is_none());
        publish(&temp, &temp, &id, "Local owner");
        let conn = Fake::new(|_| panic!("No network request on collision"));
        assert!(attach(&conn, &temp, &temp.join("runs"), &binding, None, &id).is_err());
        assert!(placement::get(&temp, &id).unwrap().is_none());
        std::fs::remove_dir_all(temp).unwrap();
    }
}

#[cfg(test)]
mod live_test;
