//! The Run's usage ledger: the one place a model call's tokens and cost are
//! added to the Run's totals (`AgentRunSummary`). Every call made on a Run's
//! behalf folds through here — the turn itself, Sight's eyes, a compaction
//! summary, the completion contract's coverage review, the conversation's
//! name — so Mission Control and Stats bill the whole Run, and there is one
//! fold to get right instead of a copy per side call.
use super::types::{AgentRunSummary, AgentUsage};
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
