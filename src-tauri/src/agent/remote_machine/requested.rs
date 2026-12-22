//! An agent may request a handoff, but the reviewed destination and exact
//! native session must still be the ones about to cross SSH.
use super::*;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReviewedMove {
    host: String,
    /// None when the machine doesn't have the project yet: the move puts it
    /// at `remote_checkout(root)`, so only an existing checkout is pinned.
    checkout: Option<String>,
    provider: String,
    session: Option<String>,
    pub(super) general: Option<General>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct General {
    cwd: Option<String>,
    pub(super) needs_checkout: bool,
}

#[derive(Debug)]
pub(super) struct Snapshot {
    pub provider: String,
    pub session: String,
    pub lines: Vec<String>,
}

impl ReviewedMove {
    pub(super) fn check(
        &self,
        machine: &crate::machines::Machine,
        root: &str,
    ) -> Result<(), String> {
        let checkout = machine.remote_checkout(root);
        if self.general.is_some() {
            general::check(
                &self.provider,
                self.session.as_deref().ok_or("Missing native session.")?,
                root,
                &checkout,
            )?;
        }
        if self.host != machine.ssh_host || self.checkout.as_ref().is_some_and(|c| *c != checkout) {
            return Err("Destination changed. Request the move again.".into());
        }
        Ok(())
    }

    /// The native session to carry, read and checked now. None for a Kit
    /// conversation: its history is the Transcript, which every move sends.
    pub(super) fn prepare(
        &self,
        id: &str,
        root: &str,
        events: &mut Vec<AgentEvent>,
    ) -> Result<Option<Snapshot>, String> {
        let provider = &self.provider;
        let Some(session) = self.session.as_deref() else {
            let (ran_on, cwd) = events
                .iter()
                .rev()
                .find_map(|e| match e {
                    AgentEvent::RunStarted {
                        run_id,
                        cwd,
                        provider,
                        ..
                    } if run_id == id => Some((provider.as_str(), cwd.as_deref())),
                    _ => None,
                })
                .unzip();
            let cwd = cwd.flatten();
            if !crate::machines::is_remote_agent(provider) {
                // The hosted model may have changed since the first turn; a
                // CLI's turn since then would have a session of its own.
                if cwd != Some(root) || ran_on.is_none_or(crate::machines::is_remote_agent) {
                    return Err("Conversation changed. Request the move again.".into());
                }
                return Ok(None);
            }
            let (current, session) = carried_session(id, events)
                .ok_or("This conversation has no transferable native session.")?;
            if current != *provider || cwd != Some(root) {
                return Err("Conversation changed. Request the move again.".into());
            }
            let lines = transfer_lines(provider, &session)?;
            if lines.is_empty() {
                return Err("The native session is empty.".into());
            }
            return Ok(Some(Snapshot {
                provider: current,
                session,
                lines,
            }));
        };
        if !crate::machines::is_remote_agent(provider)
            || !crate::delegate::run_sessions::plain_id(session)
            || id != format!("external-{provider}-{session}")
            || !events.is_empty()
        {
            return Err(
                "This session is invalid or already attached. Open the existing conversation."
                    .into(),
            );
        }
        if database_session(provider) {
            return self
                .snapshot(id, root, events, session, session, || {
                    transfer_lines(provider, session)
                })
                .map(Some);
        }
        let dir = cli_sessions_dir(provider).ok_or("Session folder unavailable")?;
        self.read_native(id, root, events, session, &dir).map(Some)
    }

    fn read_native(
        &self,
        id: &str,
        root: &str,
        events: &mut Vec<AgentEvent>,
        session: &str,
        dir: &Path,
    ) -> Result<Snapshot, String> {
        let provider = &self.provider;
        let dir = dir.canonicalize().map_err(|e| e.to_string())?;
        let file = find_session(provider, &dir, session).ok_or("Native session was not found")?;
        if file.canonicalize().map_err(|e| e.to_string())? != file || !file.starts_with(&dir) {
            return Err("Session must be inside the agent's session folder.".into());
        }
        let path = file.to_str().ok_or("Unsupported session path")?;
        self.snapshot(id, root, events, session, path, || {
            session_lines(provider, &file)
        })
    }

    // OpenCode uses a database key, the other providers use a checked path.
    // In both cases compare the exact transferable data around the parse.
    fn snapshot(
        &self,
        id: &str,
        root: &str,
        events: &mut Vec<AgentEvent>,
        session: &str,
        path: &str,
        read: impl Fn() -> Result<Vec<String>, String>,
    ) -> Result<Snapshot, String> {
        let provider = &self.provider;
        let env = crate::delegate::ProcessEnv;
        let adapter = crate::delegate::lookup(provider).ok_or("Unknown coding agent")?;
        let mut lines = read()?;
        let (run, messages) = if session_db::handles(provider) {
            let native = session_db::read(provider, session, &env, false)?;
            (native.row, native.messages)
        } else {
            (
                adapter
                    .run_parser(&env)
                    .parse(path)
                    .ok_or("Could not read the native session.")?,
                adapter.read_run(&env, path)?,
            )
        };
        let original = match &self.general {
            Some(scope) => scope.cwd.as_deref(),
            None => Some(root),
        };
        if run.id != session
            || run.cwd.as_deref() != original
            || run.source != *provider
            || run.klide_hosted
            || crate::delegate::run_sessions::hosted_run(provider, session)?.is_some()
            || (run.parent_id.is_some() && matches!(provider.as_str(), "vibe" | "opencode"))
        {
            return Err("The native session or project changed. Request the move again.".into());
        }
        if run.status != "done" {
            return Err("Finish the turn in the original app before moving this session.".into());
        }
        if messages.is_empty() || lines.is_empty() || lines != read()? {
            return Err(
                "The session is empty or changed during review. Request the move again.".into(),
            );
        }
        if self.general.is_some() {
            general::rebase_session(provider, &mut lines, root)?;
        }
        events.push(AgentEvent::RunStarted {
            run_id: id.into(),
            cwd: Some(root.into()),
            provider: provider.clone(),
            mode: AgentMode::Chat,
            model: run.model.unwrap_or_else(|| "default".into()),
            ts: run.created_ms,
        });
        // The phone and other machines read titles from the transcript.
        // The Mac's local conversation snapshot isn't available there.
        if !run.title.trim().is_empty() {
            events.push(AgentEvent::ConversationTitled {
                run_id: id.into(),
                title: run.title,
                ts: run.created_ms,
            });
        }
        for (i, msg) in messages.into_iter().enumerate() {
            let message_id = format!("import-{i}");
            if msg.text.trim().is_empty() {
                continue;
            }
            events.push(match msg.role.as_str() {
                "user" => AgentEvent::UserMessage {
                    run_id: id.into(),
                    message_id,
                    text: msg.text,
                    attachments: vec![],
                    ts: run.updated_ms,
                },
                "assistant" => AgentEvent::AssistantMessage {
                    run_id: id.into(),
                    message_id,
                    content: vec![AgentContentBlock::Text { text: msg.text }],
                    usage: None,
                    timing: None,
                    ts: run.updated_ms,
                },
                _ => continue,
            });
        }
        events.push(AgentEvent::RunResult {
            run_id: id.into(),
            result: serde_json::json!({}),
            ts: run.updated_ms,
        });
        Ok(Snapshot {
            provider: provider.clone(),
            session: session.into(),
            lines,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "Read-only verification of a settled local Hermes session specified by the operator"]
    fn verify_local_hermes_review() {
        let session = std::env::var("KLIDE_TEST_HERMES_SESSION").unwrap();
        let run =
            crate::delegate::find_run(&crate::delegate::ProcessEnv, "hermes", &session).unwrap();
        assert_eq!(run.id, session);
        assert_eq!(run.status, "done");
        let id = format!("external-hermes-{session}");
        let mut events = vec![];
        let review = ReviewedMove {
            host: "test".into(),
            checkout: None,
            provider: "hermes".into(),
            session: Some(session),
            general: Some(General {
                cwd: run.cwd,
                needs_checkout: true,
            }),
        };
        let snap = review
            .prepare(&id, "/isolated", &mut events)
            .unwrap()
            .unwrap();
        assert!(!snap.lines.is_empty());
        assert!(
            matches!(events.first(),Some(AgentEvent::RunStarted{cwd:Some(path),..}) if path=="/isolated")
        );
        assert!(events
            .iter()
            .any(|e| matches!(e, AgentEvent::UserMessage { .. })));
    }

    #[test]
    fn external_vibe_preserves_the_native_folder_and_current_display_history() {
        let dir = std::env::temp_dir().join(transcripts::run_id());
        let session = dir.join("abc");
        let generation = session.join("generations/0000000000000007");
        std::fs::create_dir_all(&generation).unwrap();
        std::fs::create_dir_all(session.join("chunks")).unwrap();
        std::fs::write(session.join("meta.json"), r#"{"session_id":"abc","environment":{"working_directory":"/app"},"title":"Test thread"}"#).unwrap();
        std::fs::write(
            session.join("CURRENT"),
            r#"{"generation":"0000000000000007"}"#,
        )
        .unwrap();
        std::fs::write(
            generation.join("manifest.json"),
            r#"{"execution_state":"quiescent","projection_state":{"chunks":["1b"]}}"#,
        )
        .unwrap();
        std::fs::write(session.join("chunks/1b.json"), r#"[{"type":"message","role":"user","content":[{"type":"text","text":"hello"}],"createdAt":1}]"#).unwrap();
        let review = ReviewedMove {
            general: None,
            provider: "vibe".into(),
            session: Some("abc".into()),
            host: "build".into(),
            checkout: None,
        };
        let mut events = vec![];
        let snapshot = review
            .read_native("external-vibe-abc", "/app", &mut events, "abc", &dir)
            .unwrap();
        assert_eq!(snapshot.lines, folder_session_lines(&session).unwrap());
        assert!(matches!(events.as_slice(), [
            AgentEvent::RunStarted { .. },
            AgentEvent::ConversationTitled { title, .. },
            AgentEvent::UserMessage { text, .. },
            AgentEvent::RunResult { .. }
        ] if title == "Test thread" && text == "hello"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn native_move_checks_identity_project_and_settlement_and_keeps_raw_cli_history() {
        let dir = std::env::temp_dir().join(transcripts::run_id());
        let day = dir.join("2026/12/18");
        std::fs::create_dir_all(&day).unwrap();
        let file = day.join("rollout-2026-12-18T12-00-01-abc.jsonl");
        let log = r#"{"timestamp":"2026-12-18T12:00:01.000Z","type":"session_meta","payload":{"id":"abc","cwd":"/app"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"text":"hello"}]}}
{"type":"response_item","payload":{"type":"function_call","name":"read","arguments":"{}"}}"#;
        std::fs::write(&file, log).unwrap();
        let review = ReviewedMove {
            general: None,
            provider: "codex".into(),
            session: Some("abc".into()),
            host: "build".into(),
            checkout: Some("/remote/app".into()),
        };
        let mut events = vec![];
        let id = "external-codex-abc";
        assert!(review.prepare("other", "/app", &mut events).is_err());
        assert!(review
            .read_native(id, "/app", &mut events, "abc", &dir)
            .unwrap_err()
            .contains("Finish"));
        let done = format!(
            "{}\n{}",
            log,
            r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"text":"ready"}]}}"#
        );
        std::fs::write(&file, &done).unwrap();
        assert!(review
            .read_native(id, "/other", &mut events, "abc", &dir)
            .is_err());
        assert!(events.is_empty());
        let snapshot = review
            .read_native(id, "/app", &mut events, "abc", &dir)
            .unwrap();
        assert_eq!(snapshot.lines.join("\n"), done);
        let mut general = ReviewedMove {
            general: Some(General {
                cwd: None,
                needs_checkout: true,
            }),
            ..review
        };
        let mut isolated = vec![];
        assert!(general
            .read_native(id, "/isolated", &mut isolated, "abc", &dir)
            .is_err());
        assert!(isolated.is_empty());
        general.general.as_mut().unwrap().cwd = Some("/app".into());
        let moved = general
            .read_native(id, "/isolated", &mut isolated, "abc", &dir)
            .unwrap();
        assert!(moved.lines[0].contains(r#""cwd":"/isolated""#));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), done);
        assert!(
            matches!(isolated.first(),Some(AgentEvent::RunStarted{cwd:Some(path),..}) if path=="/isolated")
        );
        assert!(matches!(
            events.as_slice(),
            [
                AgentEvent::RunStarted { .. },
                AgentEvent::ConversationTitled { run_id, title, .. },
                AgentEvent::UserMessage { .. },
                AgentEvent::AssistantMessage { .. },
                AgentEvent::RunResult { .. }
            ] if run_id == id && title == "Codex session"
        ));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn file_adapters_preserve_native_history_and_recheck_identity() {
        for (provider, text) in [
            (
                "omp",
                r#"{"type":"title","v":1,"title":"","pad":"    "}
{"type":"session","version":3,"id":"abc","cwd":"/app","timestamp":"2026-10-21T14:07:30.000Z"}
{"type":"message","message":{"role":"user","content":[{"type":"text","text":"mint"}]}}
{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}"#,
            ),
            (
                "copilot",
                r#"{"type":"session.start","data":{"sessionId":"abc","startTime":"2026-10-21T14:07:30.000Z","context":{"cwd":"/app"}}}
{"type":"user.message","data":{"content":"mint"}}
{"type":"assistant.message","data":{"content":"ok"}}
{"type":"session.shutdown","data":{}}"#,
            ),
        ] {
            let dir = std::env::temp_dir().join(transcripts::run_id());
            let path = session_file_target(provider, &dir, "/app", "abc", text).unwrap();
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            save_native_log(&dir, &path, text).unwrap();
            assert!(save_native_log(&dir, &path, &text.replace("mint", "conflict")).is_err());
            assert!(save_native_log(&dir, &path, text.lines().next().unwrap()).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
            let review = ReviewedMove {
                general: None,
                host: "box".into(),
                checkout: None,
                session: Some("abc".into()),
                provider: provider.into(),
            };
            let mut events = vec![];
            let id = format!("external-{provider}-abc");
            let s = review
                .read_native(&id, "/app", &mut events, "abc", &dir)
                .unwrap();
            assert_eq!(s.lines.join("\n"), text);
            assert!(events
                .iter()
                .any(|e| matches!(e,AgentEvent::UserMessage{text,..} if text=="mint")));
            assert!(session_file_target(provider, &dir, "/app", "wrong", text).is_err());
            let other = dir.join("other");
            let moved = rewrite_root_in_json(text, "/app", "/remote")
                .unwrap()
                .unwrap();
            let target = session_file_target(provider, &other, "/remote", "abc", &moved).unwrap();
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            save_native_log(&other, &target, &moved).unwrap();
            assert!(review
                .read_native(&id, "/remote", &mut vec![], "abc", &other)
                .is_ok());
            std::fs::remove_dir_all(dir).unwrap();
        }
    }
}
