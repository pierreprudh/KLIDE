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
        if self.host != machine.ssh_host
            || self.checkout.as_ref().is_some_and(|c| *c != checkout)
        {
            return Err("Destination changed. Request the move again.".into());
        }
        Ok(())
    }

    pub(super) fn prepare(
        &self,
        id: &str,
        root: &str,
        events: &mut Vec<AgentEvent>,
    ) -> Result<Snapshot, String> {
        let provider = &self.provider;
        let Some(session) = self.session.as_deref() else {
            let (current, session) = carried_session(id, events)
                .ok_or("This conversation has no transferable native session.")?;
            let cwd = events
                .iter()
                .rev()
                .find_map(|e| match e {
                    AgentEvent::RunStarted { run_id, cwd, .. } if run_id == id => {
                        Some(cwd.as_deref())
                    }
                    _ => None,
                })
                .flatten();
            if current != *provider || cwd != Some(root) {
                return Err("Conversation changed. Request the move again.".into());
            }
            let lines = transfer_lines(provider, &session)?;
            if lines.is_empty() {
                return Err("The native session is empty.".into());
            }
            return Ok(Snapshot {
                provider: current,
                session,
                lines,
            });
        };
        if !matches!(provider.as_str(), "codex" | "claude-code")
            || !crate::delegate::run_sessions::plain_id(session)
            || id != format!("external-{provider}-{session}")
            || !events.is_empty()
        {
            return Err(
                "This session is invalid or already attached. Open the existing conversation."
                    .into(),
            );
        }
        let dir = cli_sessions_dir(provider).ok_or("Session folder unavailable")?;
        self.read_native(id, root, events, session, &dir)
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
        let env = crate::delegate::ProcessEnv;
        let adapter = crate::delegate::lookup(provider).ok_or("Unknown coding agent")?;
        let dir = dir.canonicalize().map_err(|e| e.to_string())?;
        let file = find_session(provider, &dir, session).ok_or("Native session was not found")?;
        if file.canonicalize().map_err(|e| e.to_string())? != file || !file.starts_with(&dir) {
            return Err("Session must be inside the agent's session folder.".into());
        }
        let path = file.to_str().ok_or("Unsupported session path")?;
        let lines = session_lines(provider, &file)?;
        let run = adapter
            .run_parser(&env)
            .parse(path)
            .ok_or("Could not read the native session.")?;
        if run.id != session || run.cwd.as_deref() != Some(root) || run.source != *provider {
            return Err("The native session or project changed. Request the move again.".into());
        }
        if run.status != "done" {
            return Err("Finish the turn in the original app before moving this session.".into());
        }
        let messages = adapter.read_run(&env, path)?;
        if messages.is_empty() || lines.is_empty() || lines != session_lines(provider, &file)? {
            return Err(
                "The session is empty or changed during review. Request the move again.".into(),
            );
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
}
