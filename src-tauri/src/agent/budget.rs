//! Monotonic, opt-in execution budget shared by the loop and its tools.
use std::{future::Future, time::Duration};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

pub(super) const DEADLINE_ERROR: &str = "Run deadline reached; unfinished work was stopped.";

#[derive(Clone, Copy, Debug)]
pub(crate) struct ExecutionBudget {
    deadline: Instant,
    reserve: Duration,
}

impl ExecutionBudget {
    pub fn new(seconds: u64, reserve: u64) -> Self {
        // Bound untrusted wire values before doing Instant arithmetic.
        let total = Duration::from_secs(seconds.clamp(1, 7 * 24 * 3600));
        Self { deadline: Instant::now() + total, reserve: Duration::from_secs(reserve).min(total / 2) }
    }

    pub fn remaining(self) -> Duration { self.deadline.saturating_duration_since(Instant::now()) }
    pub fn before_reserve(self) -> Duration { self.remaining().saturating_sub(self.reserve) }
    pub fn finalizing(self) -> bool { self.remaining() <= self.reserve }
    pub fn command_timeout(self, configured: u64) -> u64 {
        // Floor seconds so a check cannot deliberately consume the reserve.
        configured.clamp(1, 1800).min(self.remaining().saturating_sub(self.reserve).as_secs().max(1))
    }
}

pub(super) async fn enforce(
    work: impl Future<Output = Result<(), String>>,
    budget: Option<ExecutionBudget>,
    cancel: &CancellationToken,
) -> Result<(), String> {
    match budget {
        None => work.await,
        Some(budget) => match tokio::time::timeout_at(budget.deadline, work).await {
            Ok(result) => result,
            Err(_) => {
                // Dropping the loop drops foreground ProcessHandles (which kill
                // their process groups); this also stops token-aware child work.
                cancel.cancel();
                Err(DEADLINE_ERROR.into())
            }
        },
    }
}

/// The cap, when `spent` has reached it. A cap that is not a positive finite
/// number is no cap, so a bad wire value can neither stop every Run at once
/// nor disable the check by being NaN.
pub(super) fn cost_cap_reached(cap: Option<f64>, spent: Option<f64>) -> Option<f64> {
    let cap = cap.filter(|cap| cap.is_finite() && *cap > 0.0)?;
    (spent.unwrap_or(0.0) >= cap).then_some(cap)
}

impl super::StartRunRequest {
    pub(super) fn bounded_command_timeout(&self) -> u64 {
        let configured = self.command_timeout_secs.unwrap_or(180).clamp(1, 1800);
        self.execution_budget.map_or(configured, |budget| budget.command_timeout(configured))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_checks_leave_the_answer_reserve() {
        let budget = ExecutionBudget::new(100, 20);
        assert!((78..=80).contains(&budget.command_timeout(180)));
        assert_eq!(budget.command_timeout(10), 10);
        assert!(!budget.finalizing());
        let mut near = budget;
        near.deadline = Instant::now() + Duration::from_secs(15);
        assert!(near.finalizing());
        assert_eq!(near.command_timeout(180), 1);
        assert_eq!(ExecutionBudget::new(2, 600).reserve, Duration::from_secs(1));
    }

    #[test]
    fn cost_cap_counts_only_real_positive_caps() {
        assert_eq!(cost_cap_reached(Some(1.0), Some(1.0)), Some(1.0));
        assert_eq!(cost_cap_reached(Some(1.0), Some(0.99)), None);
        assert_eq!(cost_cap_reached(Some(1.0), None), None, "unpriced runs never reach a cap");
        assert_eq!(cost_cap_reached(None, Some(50.0)), None);
        for bad in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert_eq!(cost_cap_reached(Some(bad), Some(50.0)), None);
        }
    }

    #[tokio::test]
    async fn deadline_interrupts_a_provider_that_never_returns() {
        let cancel = CancellationToken::new();
        let budget = ExecutionBudget { deadline: Instant::now() + Duration::from_millis(10), reserve: Duration::ZERO };
        let result = enforce(std::future::pending(), Some(budget), &cancel).await;
        assert_eq!(result, Err(DEADLINE_ERROR.into()));
        assert!(cancel.is_cancelled());
    }

    #[tokio::test]
    async fn completion_and_ordinary_errors_keep_their_meaning() {
        let cancel = CancellationToken::new();
        assert_eq!(enforce(async { Ok(()) }, Some(ExecutionBudget::new(1, 0)), &cancel).await, Ok(()));
        assert_eq!(enforce(async { Err("provider failure".into()) }, None, &cancel).await, Err("provider failure".into()));
        assert!(!cancel.is_cancelled());
    }
}
