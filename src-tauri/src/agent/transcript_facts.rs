//! What a Transcript says about its Conversation, folded once: its title, who
//! ran the latest turn, whether that turn ended, and what waits for a person.
//!
//! The phone, `agent_peek`, the run summary and a Remote machine's list all
//! ask these questions. Each used to walk the events its own way, and they
//! disagreed: a card left open by an interrupted turn kept one of them on
//! "Needs you", and a follow-up renamed the Conversation after its newest
//! message. The rules live here; readers only word the answer.

use super::types::AgentEvent;

/// What a card asks a person for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Waiting {
    Permission,
    Diff { path: String },
    Question { text: String },
}

/// How the latest turn ended. A turn an app exit interrupted never says.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum TurnEnd {
    Finished,
    Failed(String),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct TranscriptFacts {
    /// The newest name it was given; without one, the first line of its first
    /// message, as the CLIs' own lists do.
    pub title: Option<String>,
    /// The Provider of the latest turn.
    pub agent: Option<String>,
    /// The index of the event that opened the latest turn.
    pub turn_start: Option<usize>,
    pub end: Option<TurnEnd>,
    /// Cards asked and not answered, by request id. A Run holds one at a time,
    /// but a sub-agent's card can stand beside its parent's.
    pub waiting: Vec<(String, Waiting)>,
}

pub(crate) fn facts(events: &[AgentEvent]) -> TranscriptFacts {
    let mut facts = TranscriptFacts::default();
    for (at, event) in events.iter().enumerate() {
        match event {
            AgentEvent::RunStarted { provider, .. } => {
                facts.agent = Some(provider.clone());
                facts.turn_start = Some(at);
                facts.end = None;
                // Nothing listens any more for what an interrupted turn asked.
                facts.waiting.clear();
            }
            AgentEvent::RunResult { .. } => {
                facts.end = Some(TurnEnd::Finished);
                facts.waiting.clear();
            }
            AgentEvent::RunError { error, .. } => {
                facts.end = Some(TurnEnd::Failed(error.message.clone()));
                facts.waiting.clear();
            }
            AgentEvent::ConversationTitled { title, .. } if !title.trim().is_empty() => facts.title = Some(title.clone()),
            AgentEvent::PermissionRequested { request, auto_answered: false, .. } => {
                facts.waiting.push((request.id.clone(), Waiting::Permission));
            }
            AgentEvent::DiffProposed { proposal, auto_applied: false, .. } => {
                facts.waiting.push((proposal.id.clone(), Waiting::Diff { path: proposal.path.clone() }));
            }
            AgentEvent::UserQuestionRequested { request_id, question, .. } => {
                facts.waiting.push((request_id.clone(), Waiting::Question { text: question.clone() }));
            }
            AgentEvent::PermissionResolved { request_id: id, .. }
            | AgentEvent::DiffResolved { proposal_id: id, .. }
            | AgentEvent::UserQuestionResolved { request_id: id, .. } => facts.waiting.retain(|(open, _)| open != id),
            _ => {}
        }
    }
    // A message the person replaced no longer names the conversation. The
    // turn above is read as it ran: a rewind does not undo a Run's state.
    facts.title = facts.title.or_else(|| {
        super::past::standing(events).iter().find_map(|event| match event {
            AgentEvent::UserMessage { text, .. } if !text.trim().is_empty() => Some(crate::delegate::clean_title(text.trim())),
            _ => None,
        })
    });
    facts
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::types::{AgentError, AgentMode};

    fn started(provider: &str) -> AgentEvent {
        AgentEvent::RunStarted { run_id: "r".into(), cwd: None, mode: AgentMode::Chat, provider: provider.into(), model: "m".into(), ts: 1 }
    }
    fn said(text: &str) -> AgentEvent {
        AgentEvent::UserMessage { run_id: "r".into(), message_id: "m".into(), text: text.into(), attachments: vec![], ts: 1 }
    }
    fn titled(title: &str) -> AgentEvent {
        AgentEvent::ConversationTitled { run_id: "r".into(), title: title.into(), ts: 1 }
    }
    fn asked(id: &str) -> AgentEvent {
        AgentEvent::UserQuestionRequested { run_id: "r".into(), request_id: id.into(), question: "Which one?".into(), choices: None, ts: 1 }
    }

    #[test]
    fn a_turn_that_starts_or_ends_closes_what_was_left_open() {
        let open = facts(&[started("mock"), asked("q")]);
        assert_eq!(open.waiting, vec![("q".into(), Waiting::Question { text: "Which one?".into() })]);
        assert_eq!((open.turn_start, open.end), (Some(0), None));

        let next = facts(&[started("mock"), asked("q"), started("claude-code")]);
        assert!(next.waiting.is_empty(), "nothing listens for an interrupted turn's card");
        assert_eq!((next.turn_start, next.agent.as_deref()), (Some(2), Some("claude-code")));

        let error = AgentError { code: "x".into(), message: "No network".into(), detail: None, retryable: false };
        let failed = facts(&[started("mock"), asked("q"), AgentEvent::RunError { run_id: "r".into(), error, ts: 2 }]);
        assert!(failed.waiting.is_empty());
        assert_eq!(failed.end, Some(TurnEnd::Failed("No network".into())));
    }

    #[test]
    fn a_given_name_wins_and_later_messages_never_rename() {
        assert_eq!(facts(&[]).title, None);
        assert_eq!(facts(&[said("Fix the login\nmore"), said("finish on pls")]).title.as_deref(), Some("Fix the login"));
        assert_eq!(facts(&[said("Fix the login"), titled("Login fix"), titled(" "), said("ok")]).title.as_deref(), Some("Login fix"));
    }
}
