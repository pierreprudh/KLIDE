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
