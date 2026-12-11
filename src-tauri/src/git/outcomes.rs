//! Run outcomes: what happened to a Run's work after it finished.
//!
//! Slice 1 reads one fact — the pull request opened from the Run's branch, and
//! whether it is still open, merged or closed. A Run is matched to a PR by
//! branch name plus time: the PR that was open when the Run happened, or the
//! first one opened after it. Nothing is stored; GitHub is the record and each
//! repository's PR list is cached for a minute.

use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OutcomeQuery {
    id: String,
    cwd: String,
    branch: String,
    created_ms: i64,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunOutcome {
    pr_number: u64,
    pr_url: String,
    /// `open`, `merged` or `closed` (closed without merging).
    state: String,
    /// When it was merged or closed; `None` while open.
    settled_ms: Option<i64>,
}

#[derive(Clone, Debug)]
struct Pr {
    number: u64,
    url: String,
    head: String,
    state: String,
    created_ms: i64,
    settled_ms: Option<i64>,
}

const CACHE_FOR: Duration = Duration::from_secs(60);
/// A branch that is a repository's trunk is never a Run's own PR branch.
const TRUNKS: [&str; 4] = ["main", "master", "trunk", "HEAD"];

fn cache() -> &'static Mutex<HashMap<String, (Instant, Vec<Pr>)>> {
    static CACHE: std::sync::OnceLock<Mutex<HashMap<String, (Instant, Vec<Pr>)>>> = std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn parse_prs(json: &str) -> Result<Vec<Pr>, String> {
    let rows: Vec<serde_json::Value> = serde_json::from_str(json).map_err(|e| e.to_string())?;
    let ms = |row: &serde_json::Value, key: &str| {
        Some(super::github::ms_from_rfc3339(row.get(key))).filter(|ms| *ms > 0)
    };
    Ok(rows
        .iter()
        .filter_map(|row| {
            let state = match row.get("state")?.as_str()? {
                "OPEN" => "open",
                "MERGED" => "merged",
                "CLOSED" => "closed",
                _ => return None,
            };
            Some(Pr {
                number: row.get("number")?.as_u64()?,
                url: row.get("url")?.as_str()?.to_string(),
                head: row.get("headRefName")?.as_str()?.to_string(),
                state: state.to_string(),
                created_ms: ms(row, "createdAt").unwrap_or(0),
                settled_ms: ms(row, "mergedAt").or_else(|| ms(row, "closedAt")),
            })
        })
        .collect())
}

/// The PR a Run on `branch` started at `run_ms` worked toward: among the
/// branch's PRs, the earliest one still open at `run_ms` or opened after it.
/// A PR settled before the Run started belonged to earlier work on a reused
/// branch name.
fn match_pr<'a>(prs: &'a [Pr], branch: &str, run_ms: i64) -> Option<&'a Pr> {
    prs.iter()
        .filter(|pr| pr.head == branch && pr.settled_ms.is_none_or(|end| end >= run_ms))
        .min_by_key(|pr| pr.created_ms)
}

/// The repository key a checkout belongs to: worktrees share their main
/// checkout's common git dir, so they share one PR list.
fn repo_key(cwd: &str) -> Option<String> {
    let dir = super::git_output(cwd, &["rev-parse", "--path-format=absolute", "--git-common-dir"]).ok()?;
    Some(dir.trim().to_string()).filter(|dir| !dir.is_empty())
}

fn repo_prs(key: &str, cwd: &str) -> Result<Vec<Pr>, String> {
    if let Some((at, prs)) = cache().lock().unwrap().get(key) {
        if at.elapsed() < CACHE_FOR {
            return Ok(prs.clone());
        }
    }
    let json = super::github::gh_output(
        cwd,
        &["pr", "list", "--state", "all", "--limit", "200", "--json", "number,url,state,headRefName,createdAt,mergedAt,closedAt"],
    )?;
    let prs = parse_prs(&json)?;
    cache().lock().unwrap().insert(key.to_string(), (Instant::now(), prs.clone()));
    Ok(prs)
}

fn outcomes(queries: Vec<OutcomeQuery>) -> HashMap<String, RunOutcome> {
    let mut by_repo: HashMap<String, (String, Vec<OutcomeQuery>)> = HashMap::new();
    for query in queries {
        if query.branch.is_empty() || TRUNKS.contains(&query.branch.as_str()) {
            continue;
        }
        if let Some(key) = repo_key(&query.cwd) {
            by_repo.entry(key).or_insert_with(|| (query.cwd.clone(), Vec::new())).1.push(query);
        }
    }
    let mut found = HashMap::new();
    for (key, (cwd, queries)) in by_repo {
        // No gh, no network, not a GitHub repo: these Runs simply have no
        // outcome yet. One repository failing never hides another's.
        let Ok(prs) = repo_prs(&key, &cwd) else { continue };
        for query in queries {
            if let Some(pr) = match_pr(&prs, &query.branch, query.created_ms) {
                found.insert(query.id, RunOutcome {
                    pr_number: pr.number,
                    pr_url: pr.url.clone(),
                    state: pr.state.clone(),
                    settled_ms: pr.settled_ms,
                });
            }
        }
    }
    found
}

/// Outcomes for the given Runs, keyed by Run id. Runs with no PR are absent.
#[tauri::command]
pub(crate) async fn run_outcomes(runs: Vec<OutcomeQuery>) -> Result<HashMap<String, RunOutcome>, String> {
    crate::blocking::run(move || Ok(outcomes(runs))).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pr(number: u64, head: &str, created_ms: i64, settled_ms: Option<i64>) -> Pr {
        Pr { number, url: format!("u{number}"), head: head.into(), state: "merged".into(), created_ms, settled_ms }
    }

    #[test]
    fn a_run_matches_the_pr_open_during_it_or_the_next_one() {
        let prs = [pr(1, "feat/x", 100, Some(200)), pr(2, "feat/x", 300, None), pr(3, "feat/y", 50, None)];
        // Before the first PR opened: the run's work became PR 1.
        assert_eq!(match_pr(&prs, "feat/x", 10).map(|p| p.number), Some(1));
        // While PR 1 was open: a review fix on PR 1.
        assert_eq!(match_pr(&prs, "feat/x", 150).map(|p| p.number), Some(1));
        // After PR 1 merged: the reused branch name's next PR.
        assert_eq!(match_pr(&prs, "feat/x", 250).map(|p| p.number), Some(2));
        assert!(match_pr(&prs, "feat/z", 10).is_none());
    }

    #[test]
    fn a_run_after_every_pr_settled_has_no_outcome() {
        let prs = [pr(1, "feat/x", 100, Some(200))];
        assert!(match_pr(&prs, "feat/x", 500).is_none());
    }

    #[test]
    fn gh_rows_parse_into_open_merged_and_closed() {
        let json = r#"[
          {"number":7,"url":"https://github.com/o/r/pull/7","state":"MERGED","headRefName":"feat/a","createdAt":"2026-12-01T10:00:00Z","mergedAt":"2026-12-02T10:00:00Z","closedAt":"2026-12-02T10:00:00Z"},
          {"number":8,"url":"https://github.com/o/r/pull/8","state":"CLOSED","headRefName":"feat/b","createdAt":"2026-12-01T10:00:00Z","mergedAt":null,"closedAt":"2026-12-03T10:00:00Z"},
          {"number":9,"url":"https://github.com/o/r/pull/9","state":"OPEN","headRefName":"feat/c","createdAt":"2026-12-01T10:00:00Z","mergedAt":null,"closedAt":null}
        ]"#;
        let prs = parse_prs(json).unwrap();
        assert_eq!(prs.iter().map(|p| p.state.as_str()).collect::<Vec<_>>(), ["merged", "closed", "open"]);
        assert!(prs[0].settled_ms.is_some() && prs[1].settled_ms.is_some() && prs[2].settled_ms.is_none());
        assert_eq!(prs[0].head, "feat/a");
    }

    #[test]
    fn trunk_branches_are_never_looked_up() {
        let found = outcomes(vec![OutcomeQuery { id: "r".into(), cwd: "/nonexistent".into(), branch: "main".into(), created_ms: 0 }]);
        assert!(found.is_empty());
    }
}
