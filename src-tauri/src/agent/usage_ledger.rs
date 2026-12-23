//! The Run's usage ledger: the one place a model call's tokens and cost are
//! added to the Run's totals (`AgentRunSummary`). Every call made on a Run's
//! behalf folds through here — the turn itself, Sight's eyes, a compaction
//! summary, the completion contract's coverage review, the conversation's
//! name — so Mission Control and Stats bill the whole Run, and there is one
//! fold to get right instead of a copy per side call.
//!
//! The totals cover the whole Conversation: every message to it starts a new
//! loop over the same summary, which picks up what was already spent
//! ([`carry`]) instead of starting again from zero.
use super::types::{AgentEvent, AgentRunSummary, AgentUsage};
use crate::providers::AiUsage;

/// Add one call's priced usage to the Run's totals.
pub(super) fn bill(summary: &mut AgentRunSummary, usage: &AgentUsage) {
    summary.input_tokens = summary.input_tokens.saturating_add(usage.prompt_tokens.unwrap_or(0) as i64);
    summary.output_tokens = summary.output_tokens.saturating_add(usage.completion_tokens.unwrap_or(0) as i64);
    if let Some(cost) = usage.cost_usd {
        summary.cost_usd = Some(summary.cost_usd.unwrap_or(0.0) + cost);
    }
}

/// Price a provider response's raw usage on `provider` / `model`, bill it,
/// and hand the priced value back for the event that reports it.
pub(super) fn bill_response(summary: &mut AgentRunSummary, usage: Option<AiUsage>, provider: &str, model: &str) -> Option<AgentUsage> {
    let usage = super::agent_usage_from(usage, provider, model)?;
    bill(summary, &usage);
    Some(usage)
}

/// What the Transcript itself says was spent. A floor, not the whole bill: a
/// compaction records its cost but not its tokens, and a coverage review
/// records neither. Calls an older Klide recorded without a price are priced
/// here, on the pair whose turn they were (`provider` / `model` before any
/// turn says).
pub(super) fn recorded(events: &[AgentEvent], provider: &str, model: &str) -> (i64, i64, Option<f64>) {
    let (mut input, mut output, mut cost) = (0i64, 0i64, None);
    let mut pair = (provider, model);
    let mut add = |usage: &AgentUsage, (provider, model): (&str, &str)| {
        let (prompt, completion) = (usage.prompt_tokens.unwrap_or(0) as i64, usage.completion_tokens.unwrap_or(0) as i64);
        input = input.saturating_add(prompt);
        output = output.saturating_add(completion);
        let priced = usage.cost_usd.or_else(|| {
            (prompt > 0 || completion > 0)
                .then(|| crate::model_capabilities::cost_for_run(provider, model, prompt, completion))
                .flatten()
        });
        if let Some(usd) = priced {
            cost = Some(cost.unwrap_or(0.0) + usd);
        }
    };
    for event in events {
        match event {
            AgentEvent::RunStarted { provider, model, .. } => pair = (provider, model),
            AgentEvent::AssistantMessage { usage: Some(usage), .. } => add(usage, pair),
            AgentEvent::SightResolved { described, provider, model, .. } => {
                described.iter().filter_map(|d| d.usage.as_ref()).for_each(|usage| add(usage, (provider, model)));
            }
            AgentEvent::ContextCompacted { cost_usd, .. } => add(&AgentUsage { cost_usd: *cost_usd, ..Default::default() }, pair),
            _ => {}
        }
    }
    (input, output, cost)
}

/// Open a follow-up's ledger on what the Conversation already spent. The
/// prior summary knows every call; the Transcript corrects a summary that an
/// older Klide overwrote with one turn's numbers, or that did not come along
/// when the Conversation moved to another machine. Each total takes the larger.
pub(super) fn carry(summary: &mut AgentRunSummary, prior: Option<&AgentRunSummary>, events: &[AgentEvent]) {
    let (input, output, cost) = recorded(events, &summary.provider, &summary.model);
    let prior_cost = prior.and_then(|p| p.cost_usd);
    summary.input_tokens = input.max(prior.map_or(0, |p| p.input_tokens));
    summary.output_tokens = output.max(prior.map_or(0, |p| p.output_tokens));
    summary.cost_usd = cost.into_iter().chain(prior_cost).reduce(f64::max);
}

/// What this Run spent since its ledger opened at `opening` — the spending cap
/// is per Run, so earlier messages do not count against it. Rounded, because
/// the subtraction can land a hair under a cap that was exactly reached.
pub(super) fn spent_since(opening: Option<f64>, summary: &AgentRunSummary) -> Option<f64> {
    summary.cost_usd.map(|now| ((now - opening.unwrap_or(0.0)) * 1e9).round() / 1e9)
}

#[cfg(test)]
pub(in crate::agent) mod tests {
    use super::*;

    pub(in crate::agent) fn blank_summary() -> AgentRunSummary {
        serde_json::from_value(serde_json::json!({
            "id": "r", "path": "", "source": "klide", "title": "", "status": "running",
            "provider": "mock", "model": "mock-model", "cwd": null, "project": null, "gitBranch": null,
            "createdMs": 0, "updatedMs": 0, "messageCount": 0, "parentId": null,
        })).unwrap()
    }

    fn usage(prompt: u64, completion: u64, cost: Option<f64>) -> AgentUsage {
        AgentUsage { prompt_tokens: Some(prompt), completion_tokens: Some(completion), cost_usd: cost, ..Default::default() }
    }

    #[test]
    fn every_call_adds_tokens_and_cost_only_when_priced() {
        let mut summary = blank_summary();
        bill(&mut summary, &usage(100, 20, None));
        assert_eq!((summary.input_tokens, summary.output_tokens, summary.cost_usd), (100, 20, None));
        bill(&mut summary, &usage(50, 5, Some(0.01)));
        bill(&mut summary, &usage(0, 0, Some(0.02)));
        assert_eq!((summary.input_tokens, summary.output_tokens), (150, 25));
        assert!((summary.cost_usd.unwrap() - 0.03).abs() < 1e-12);
    }

    #[test]
    fn a_follow_up_opens_on_the_larger_of_the_summary_and_the_transcript() {
        let reply = |usage| AgentEvent::AssistantMessage {
            run_id: "r".into(), message_id: "m".into(), content: vec![], usage: Some(usage), timing: None, ts: 1,
        };
        let events = [
            reply(usage(100, 20, Some(0.10))),
            AgentEvent::ContextCompacted { run_id: "r".into(), summary: String::new(), kept: None, context_tokens: None, cost_usd: Some(0.05), manual: true, ts: 2 },
            reply(usage(10, 2, None)),
        ];
        // No summary came along: the Transcript stands in.
        let mut summary = blank_summary();
        carry(&mut summary, None, &events);
        assert_eq!((summary.input_tokens, summary.output_tokens), (110, 22));
        assert!((summary.cost_usd.unwrap() - 0.15).abs() < 1e-12);
        // A complete summary also holds calls the Transcript has no usage for.
        let mut prior = blank_summary();
        bill(&mut prior, &usage(500, 60, Some(0.40)));
        carry(&mut summary, Some(&prior), &events);
        assert_eq!((summary.input_tokens, summary.output_tokens, summary.cost_usd), (500, 60, Some(0.40)));
        // An older Transcript recorded tokens and no price: each turn is
        // priced on the model it ran on, not on the one asked for now.
        let started = AgentEvent::RunStarted {
            run_id: "r".into(), cwd: None, mode: crate::agent::types::AgentMode::Chat,
            provider: "anthropic".into(), model: "claude-sonnet-4-6".into(), ts: 1,
        };
        carry(&mut summary, None, &[started, reply(usage(100, 50, None))]);
        assert!((summary.cost_usd.unwrap() - 0.00105).abs() < 1e-12);
        // Nothing priced stays unpriced, never $0.
        carry(&mut summary, None, &[]);
        assert_eq!((summary.input_tokens, summary.output_tokens, summary.cost_usd), (0, 0, None));
    }

    #[test]
    fn an_empty_response_bills_nothing() {
        let mut summary = blank_summary();
        assert_eq!(bill_response(&mut summary, None, "mock", "mock-model"), None);
        assert_eq!(bill_response(&mut summary, Some(AiUsage::default()), "mock", "mock-model"), None);
        assert_eq!((summary.input_tokens, summary.output_tokens, summary.cost_usd), (0, 0, None));
        let priced = bill_response(&mut summary, Some(AiUsage { prompt_tokens: Some(7), completion_tokens: Some(3), cost_usd: Some(0.5), ..Default::default() }), "mock", "mock-model");
        assert_eq!(priced.and_then(|u| u.cost_usd), Some(0.5));
        assert_eq!((summary.input_tokens, summary.output_tokens, summary.cost_usd), (7, 3, Some(0.5)));
    }
}
