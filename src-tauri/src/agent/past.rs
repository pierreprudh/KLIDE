//! What a Conversation's past is after a person changed it.
//!
//! Retry, Edit and Delete remove a message and what followed. The Transcript
//! is append-only, so nothing is erased: the next turn's admission writes one
//! `ConversationRewound` naming the message the past now ends before, and
//! [`standing`] reads what is left. Replay, compaction, search and peek all
//! take their past from here. `src/agent/past.ts` is the same reading for the
//! panel; `past.cases.json` holds the two to one answer.
//!
//! A removal is only ever explicit. A message the Transcript does not hold
//! (it was never sent, its start failed) removes nothing.
//!
//! What a rewind does not touch: files the removed turns edited, the TODO
//! list, and what those turns cost.
//!
//! Pure: no IO. `run_host::admit` writes the event.

use super::transcripts::now_ms;
use super::types::{AgentEvent, RemovedMessage};
use std::borrow::Cow;

/// How far a machine's clock may run behind the Mac's (`wasRecorded` in
/// `runController.ts` allows the same).
const CLOCK_SKEW_MS: i64 = 120_000;

/// Where each event still in the Conversation sits in `events`, in order.
pub(crate) fn standing_indexes(events: &[AgentEvent]) -> Vec<usize> {
    let mut past: Vec<usize> = Vec::with_capacity(events.len());
    for (index, event) in events.iter().enumerate() {
        let AgentEvent::ConversationRewound { message_id, kept, .. } = event else {
            past.push(index);
            continue;
        };
        let Some(message) = past.iter().rposition(|&i| {
            matches!(&events[i], AgentEvent::UserMessage { message_id: id, .. } if id == message_id)
        }) else {
            continue;
        };
        let start = turn_start(events, &past, message);
        // A compaction written after the removed message read it: its notes
        // go too, and the turns they stood for come back as they were.
        let tail: Vec<usize> = past
            .split_off(past.len().saturating_sub(kept.unwrap_or(0)).max(message + 1))
            .into_iter()
            .filter(|&i| !matches!(events[i], AgentEvent::ContextCompacted { .. }))
            .collect();
        past.truncate(start);
        past.extend(tail);
    }
    past
}

/// The events still in the Conversation. Without a rewind, all of them,
/// borrowed.
pub(crate) fn standing(events: &[AgentEvent]) -> Cow<'_, [AgentEvent]> {
    if !events.iter().any(|e| matches!(e, AgentEvent::ConversationRewound { .. })) {
        return Cow::Borrowed(events);
    }
    Cow::Owned(standing_indexes(events).into_iter().map(|i| events[i].clone()).collect())
}

/// How many times a person has changed this past.
pub(super) fn rewinds(events: &[AgentEvent]) -> usize {
    events.iter().filter(|e| matches!(e, AgentEvent::ConversationRewound { .. })).count()
}

/// Where the turn of the message at `past[message]` begins: what the loop
/// records ahead of a message (its `RunStarted`, the context it set in front
/// of it) leaves with the message.
fn turn_start(events: &[AgentEvent], past: &[usize], message: usize) -> usize {
    let mut start = message;
    while start > 0 {
        match &events[past[start - 1]] {
            AgentEvent::RunStarted { .. } => return start - 1,
            AgentEvent::ContextSnapshot { .. }
            | AgentEvent::ContextInjected { .. }
            | AgentEvent::RouteResolved { .. }
            | AgentEvent::SightStarted { .. }
            | AgentEvent::SightResolved { .. }
            | AgentEvent::ConversationTitled { .. } => start -= 1,
            _ => break,
        }
    }
    start
}

/// The event that makes `removed` leave the past: it ends before the earliest
/// of them the Transcript holds. `None` when it holds none, or when an
/// earlier rewind already took them.
pub(super) fn rewind(events: &[AgentEvent], run_id: &str, removed: &[RemovedMessage]) -> Option<AgentEvent> {
    let removed_at = removed.iter().map(|m| m.removed_at).max()?;
    let past = standing_indexes(events);
    let message = removed.iter().filter_map(|m| find(events, &past, m)).min()?;
    let AgentEvent::UserMessage { message_id, .. } = &events[past[message]] else { return None };
    // A turn that ran since (a worker reported, the phone wrote) was not on
    // screen when the person removed the message: it stays.
    let kept = past[message + 1..]
        .iter()
        .position(|&i| matches!(&events[i], AgentEvent::RunStarted { ts, .. } if *ts > removed_at))
        .map(|at| past.len() - (message + 1 + at));
    Some(AgentEvent::ConversationRewound {
        run_id: run_id.to_string(),
        message_id: message_id.clone(),
        kept,
        ts: now_ms(),
    })
}

/// Which message in the past `removed` names.
fn find(events: &[AgentEvent], past: &[usize], removed: &RemovedMessage) -> Option<usize> {
    let messages = past.iter().enumerate().filter_map(|(at, &i)| match &events[i] {
        AgentEvent::UserMessage { message_id, text, ts, .. } => Some((at, message_id, text, *ts)),
        _ => None,
    });
    if let Some(wanted) = &removed.message_id {
        return messages.filter(|(_, id, ..)| *id == wanted).map(|(at, ..)| at).last();
    }
    // Saved before messages carried their id, so recorded before any rewind:
    // the same words, once they were sent and before they were removed.
    let (Some(wanted), Some(sent)) = (&removed.text, removed.sent_at) else { return None };
    let before = events.iter().position(|e| matches!(e, AgentEvent::ConversationRewound { .. })).unwrap_or(events.len());
    let same: Vec<(usize, i64)> = messages
        .filter(|(at, ..)| past[*at] < before)
        .filter(|(_, _, text, ts)| *text == wanted && *ts >= sent - CLOCK_SKEW_MS && *ts <= removed.removed_at)
        .map(|(at, _, _, ts)| (at, ts))
        .collect();
    same.iter().find(|(_, ts)| *ts >= sent).or(same.last()).map(|(at, _)| *at)
}

#[cfg(test)]
mod tests {
    use super::super::test_support::{scripted_turn, test_request, FakeSupervisor, ScriptedProviderCaller};
    use super::super::transcripts::{append_event, read_events, run_id};
    use super::super::types::{AgentContentBlock, AgentMode, StartRunRequest};
    use super::super::*;
    use super::*;
    use crate::delegate::CliThread;

    /// `user:<id>[:<text>]`, `compact:<kept>`, `rewind:<id>[:<kept>]`; an
    /// event's time is its place. `past.test.ts` reads the same notation.
    fn event_of(token: &str, ts: i64) -> AgentEvent {
        let mut parts = token.splitn(3, ':');
        let (kind, id, rest) = (parts.next().unwrap(), parts.next().unwrap_or(""), parts.next());
        let run_id = "r".to_string();
        match kind {
            "start" => AgentEvent::RunStarted { run_id, cwd: None, mode: AgentMode::Chat, provider: "openai".into(), model: "m".into(), ts },
            "injected" => AgentEvent::ContextInjected { run_id, role: "system".into(), content: format!("context {ts}"), before_user: false, ts },
            "title" => AgentEvent::ConversationTitled { run_id, title: "t".into(), ts },
            "user" => AgentEvent::UserMessage { run_id, message_id: id.into(), text: rest.unwrap_or(id).into(), attachments: vec![], ts },
            "answer" => AgentEvent::AssistantMessage {
                run_id, message_id: format!("m{ts}"), content: vec![AgentContentBlock::Text { text: format!("answer {ts}") }], usage: None, timing: None, ts,
            },
            "done" => AgentEvent::RunResult { run_id, result: serde_json::json!({ "status": "done" }), ts },
            "compact" => AgentEvent::ContextCompacted {
                run_id, summary: format!("notes {ts}"), kept: Some(id.parse().unwrap()), context_tokens: None, cost_usd: None, manual: false, ts,
            },
            "rewind" => AgentEvent::ConversationRewound { run_id, message_id: id.into(), kept: rest.map(|kept| kept.parse().unwrap()), ts },
            other => panic!("{other}"),
        }
    }

    fn events_of(tokens: &[String]) -> Vec<AgentEvent> {
        tokens.iter().enumerate().map(|(ts, token)| event_of(token, ts as i64)).collect()
    }

    fn events(tokens: &str) -> Vec<AgentEvent> {
        events_of(&tokens.split(' ').map(str::to_string).collect::<Vec<_>>())
    }

    /// `src/agent/past.cases.json` is read by `past.test.ts` too, so the panel
    /// can't show a past the model does not have.
    #[test]
    fn the_past_matches_the_frontend_cases() {
        #[derive(serde::Deserialize)]
        struct Standing { name: String, events: Vec<String>, stands: Vec<usize> }
        #[derive(serde::Deserialize)]
        struct Rewind { name: String, events: Vec<String>, removed: Vec<RemovedMessage>, rewind: Option<String> }
        #[derive(serde::Deserialize)]
        struct Cases { standing: Vec<Standing>, rewind: Vec<Rewind> }
        let cases: Cases = serde_json::from_str(include_str!("../../../src/agent/past.cases.json")).unwrap();
        assert!(cases.standing.len() >= 13 && cases.rewind.len() >= 11);
        for case in cases.standing {
            assert_eq!(standing_indexes(&events_of(&case.events)), case.stands, "{}", case.name);
        }
        for case in cases.rewind {
            let found = rewind(&events_of(&case.events), "r", &case.removed).map(|event| match event {
                AgentEvent::ConversationRewound { message_id, kept, .. } => match kept {
                    Some(kept) => format!("rewind:{message_id}:{kept}"),
                    None => format!("rewind:{message_id}"),
                },
                other => panic!("{other:?}"),
            });
            assert_eq!(found, case.rewind, "{}", case.name);
        }
    }

    /// What the next request replays, in both shapes a Provider may be sent.
    fn replay(events: &[AgentEvent]) -> [String; 2] {
        [true, false].map(|structured| {
            serde_json::to_string(&reconstruct_prior_messages(events, structured, None)).unwrap()
        })
    }

    #[test]
    fn neither_replay_shape_holds_a_removed_turn() {
        let before = events("start user:a answer done start user:b answer done");
        for prompt in replay(&before) {
            assert!(prompt.contains("answer 2") && prompt.contains("answer 6"));
        }
        let after = events("start user:a answer done start injected user:b answer done rewind:b");
        for prompt in replay(&after) {
            assert!(prompt.contains("answer 2"), "{prompt}");
            assert!(!prompt.contains("\"b\"") && !prompt.contains("answer 7") && !prompt.contains("context 5"), "{prompt}");
        }
        // The cut only shortens it: what stays keeps its bytes, so the
        // Provider's prompt cache still serves it.
        assert_eq!(replay(&after), replay(&before[..4]));
    }

    #[test]
    fn a_rewind_and_a_compaction_agree_in_either_order() {
        // Compacted, then the turn after it removed: the notes stay.
        for prompt in replay(&events("start user:a answer done compact:0 start user:b answer done rewind:b")) {
            assert!(prompt.contains("notes 4") && !prompt.contains("answer 7"), "{prompt}");
        }
        // The removed turn was in what the notes were made from.
        for prompt in replay(&events("start user:a answer done start user:b answer done compact:0 rewind:b")) {
            assert!(prompt.contains("answer 2"), "the turns before come back: {prompt}");
            assert!(!prompt.contains("notes 8") && !prompt.contains("answer 6"), "{prompt}");
        }
        // Removed, then compacted: `kept` counts what was left to compact.
        let long = "x".repeat(4_000);
        let rewound = events(&format!("start user:a:{long} answer done start user:b answer done rewind:b start user:c answer done"));
        let cut = compaction::plan_cut(&standing(&rewound), 1).expect("something to summarize");
        let mut compacted = rewound.clone();
        compacted.push(event_of(&format!("compact:{}", cut.kept), 13));
        for prompt in replay(&compacted) {
            assert!(prompt.contains("notes 13") && !prompt.contains("answer 6"), "{prompt}");
        }
        let kept: Vec<_> = compaction::effective_events(&compacted).into_iter().skip(1).cloned().collect();
        assert_eq!(serde_json::to_value(&kept).unwrap(), serde_json::to_value(&standing(&rewound)[cut.start..]).unwrap());
    }

    #[test]
    fn search_and_the_title_no_longer_know_what_was_removed() {
        let events = events("start user:a:tyop answer done rewind:a start user:b:typo answer");
        let prose = conversation_search::prose(&events);
        assert_eq!(prose.iter().map(|(_, text)| text.as_str()).collect::<Vec<_>>(), ["typo", "answer 7"]);
        let facts = transcript_facts::facts(&events);
        assert_eq!((facts.title.as_deref(), facts.turn_start), (Some("typo"), Some(5)));
    }

    /// Answers from a script and keeps what each turn told the CLI side.
    #[derive(Clone)]
    struct Recording {
        script: ScriptedProviderCaller,
        threads: Arc<Mutex<Vec<Option<CliThread>>>>,
    }
    impl AgentProviderCaller for Recording {
        fn call<'a>(&'a self, request: ProviderTurnRequest) -> Pin<Box<dyn Future<Output = Result<AiChatResponse, String>> + Send + 'a>> {
            self.threads.lock().unwrap().push(request.delegate_session.clone());
            self.script.call(request)
        }
    }

    struct Talk { runs_dir: PathBuf, id: String, request: StartRunRequest }

    impl Talk {
        fn new(provider: &str) -> Self {
            let base = std::env::temp_dir().join(run_id());
            let (runs_dir, root) = (base.join("runs"), base.join("workspace"));
            std::fs::create_dir_all(&runs_dir).unwrap();
            std::fs::create_dir_all(&root).unwrap();
            let mut request = test_request(&root.to_string_lossy(), &[]);
            request.mode = AgentMode::Chat;
            request.provider = provider.into();
            Self { runs_dir, id: run_id(), request }
        }

        /// One turn through admission and the loop, as every host runs it.
        /// Returns what the model was sent and the turn's CLI side.
        async fn send(&self, message: &str, removed: Vec<RemovedMessage>) -> (String, CliThread) {
            let mut request = self.request.clone();
            request.initial_text = format!("ask {message}");
            request.message_id = Some(message.into());
            request.rewind = removed;
            let admitted = run_host::admit(&Mutex::new(HashMap::new()), &self.runs_dir, &self.id, &request, || Ok(())).unwrap();
            let caller = Recording { script: ScriptedProviderCaller::new(vec![scripted_turn(&format!("reply {message}"), vec![])]), threads: Default::default() };
            let (tx, rx) = tokio::sync::oneshot::channel();
            run_host::spawn_loop(
                Arc::new(FakeSupervisor::with_run(&self.id)), self.runs_dir.clone(), self.id.clone(), request,
                Channel::new(|_| Ok(())), admitted, caller.clone(), move |result| { let _ = tx.send(result); },
            );
            rx.await.unwrap().unwrap();
            let sent = serde_json::to_string(&caller.script.seen_messages.lock().unwrap()[0]).unwrap();
            let thread = caller.threads.lock().unwrap()[0].clone().expect("a turn names its CLI side");
            (sent, thread)
        }

        fn events(&self) -> Vec<AgentEvent> {
            read_events(&self.runs_dir, &self.id).unwrap()
        }
    }

    impl Drop for Talk {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(self.runs_dir.parent().unwrap());
        }
    }

    fn removed(ids: &[&str]) -> Vec<RemovedMessage> {
        ids.iter()
            .map(|id| RemovedMessage { message_id: Some((*id).into()), text: None, sent_at: None, removed_at: now_ms() })
            .collect()
    }

    #[tokio::test]
    async fn a_replaced_turn_is_not_sent_and_stays_in_the_transcript() {
        for provider in ["mock", "claude-code"] {
            let talk = Talk::new(provider);
            talk.send("one", vec![]).await;
            talk.send("two", vec![]).await;
            let (sent, _) = talk.send("two-again", removed(&["two"])).await;
            assert!(sent.contains("ask one") && sent.contains("reply one") && sent.contains("ask two-again"), "{sent}");
            assert!(!sent.contains("reply two") && !sent.contains("ask two\""), "{sent}");
            // Delete, then an ordinary send: the message before goes too.
            let (sent, _) = talk.send("four", removed(&["one", "two-again"])).await;
            assert!(!sent.contains("one") && !sent.contains("two") && sent.contains("ask four"), "{sent}");
            // The turn after says nothing about it, and it is still gone.
            let (sent, _) = talk.send("five", vec![]).await;
            assert!(!sent.contains("one") && sent.contains("ask four") && sent.contains("reply four"), "{sent}");
            let asked: Vec<_> = talk.events().into_iter().filter_map(|e| match e {
                AgentEvent::UserMessage { message_id, .. } => Some(message_id),
                _ => None,
            }).collect();
            assert_eq!(asked, ["one", "two", "two-again", "four", "five"], "nothing is erased");
        }
    }

    #[tokio::test]
    async fn a_message_the_transcript_never_held_removes_nothing() {
        let talk = Talk::new("mock");
        talk.send("one", vec![]).await;
        let (sent, thread) = talk.send("two", removed(&["never-sent"])).await;
        assert!(sent.contains("ask one") && sent.contains("reply one"), "{sent}");
        assert_eq!(thread.rewinds, 0);
        assert!(!talk.events().iter().any(|e| matches!(e, AgentEvent::ConversationRewound { .. })));
        // Nor does saying it twice: the first request's reply may be lost.
        talk.send("three", removed(&["two"])).await;
        let (sent, thread) = talk.send("four", removed(&["two"])).await;
        assert!(sent.contains("reply one") && sent.contains("reply three") && !sent.contains("reply two"), "{sent}");
        assert_eq!(thread.rewinds, 1);
    }

    /// The CLI's record is gone before the turn starts, and the turn says how
    /// often the past changed, which is what makes any process drop the
    /// session it remembers (`delegate::chat`).
    #[tokio::test]
    async fn a_cli_conversation_does_not_resume_its_session_after_a_rewind() {
        let talk = Talk::new("claude-code");
        let sessions = talk.runs_dir.join("sessions");
        crate::delegate::run_sessions::use_test_dir(Some(sessions));
        talk.send("one", vec![]).await;
        crate::delegate::run_sessions::record(&talk.id, "claude-code", "session-1");
        let (_, thread) = talk.send("two", vec![]).await;
        assert_eq!(thread, CliThread { seed: None, rewinds: 0 });
        assert_eq!(crate::delegate::run_sessions::get(&talk.id, "claude-code").as_deref(), Some("session-1"));
        let (sent, thread) = talk.send("two-again", removed(&["two"])).await;
        assert_eq!(thread.rewinds, 1);
        assert_eq!(crate::delegate::run_sessions::get(&talk.id, "claude-code"), None);
        assert!(sent.contains("reply one") && !sent.contains("reply two"), "the cold start carries what is left: {sent}");
        crate::delegate::run_sessions::use_test_dir(None);
    }

    #[test]
    fn admission_writes_the_rewind_as_the_turns_first_event() {
        let talk = Talk::new("mock");
        for (seq, event) in events("start user:a done start user:b done").iter().enumerate() {
            append_event(&talk.runs_dir, &talk.id, seq as u64, event).unwrap();
        }
        let mut request = talk.request.clone();
        request.rewind = removed(&["b"]);
        let refused = run_host::admit(&Mutex::new(HashMap::new()), &talk.runs_dir, &talk.id, &request, || Err("no".into()));
        assert!(refused.is_err());
        assert_eq!(talk.events().len(), 6, "a refused turn changes no past");
        let admitted = run_host::admit(&Mutex::new(HashMap::new()), &talk.runs_dir, &talk.id, &request, || Ok(())).unwrap();
        assert_eq!(admitted.from_seq(), 6, "a follower of this turn hears it");
        assert_eq!(admitted.prior_events.len(), 7);
        assert!(matches!(&talk.events()[6], AgentEvent::ConversationRewound { message_id, kept: None, .. } if message_id == "b"));
    }

    #[test]
    fn a_message_keeps_the_id_its_surface_gave_it_once() {
        let prior = events("start user:a done");
        assert_eq!(user_message_id(Some("b"), &prior), "b");
        for taken in [Some("a"), Some(" "), None] {
            assert!(user_message_id(taken, &prior).starts_with("user_"));
        }
    }
}
