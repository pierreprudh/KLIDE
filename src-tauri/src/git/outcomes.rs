//! Run outcomes: what happened to a Run's work after it finished.
//!
//! It reads one fact: the pull requests a Run worked on, and whether each is
//! still open, merged or closed. Claude Code records them in its session file
//! and a Klide conversation in its summary; that record is used as is. A Run
//! without one is matched by branch name plus time: the PR that was open when
//! the Run happened, or the first one opened after it. Nothing is stored;
//! GitHub is the record and each repository's PR list is cached for a minute.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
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
    #[serde(default)]
    pr_urls: Vec<String>,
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

/// `owner/name` and number of a GitHub pull request URL. The URL comes from a
/// session file and ends up in a query, so anything unusual is refused.
fn pr_ref(url: &str) -> Option<(&str, &str, u64)> {
    let mut parts = url.strip_prefix("https://github.com/")?.split('/');
    let (owner, name, kind, number) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    let plain = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
    (parts.next().is_none() && kind == "pull" && plain(owner) && plain(name))
        .then(|| number.parse().ok().map(|n| (owner, name, n)))
        .flatten()
}

pub(crate) fn is_pr_url(url: &str) -> bool {
    pr_ref(url).is_some()
}

/// One GraphQL query per repository for PRs its recent list left out.
fn lookup_queries(urls: &[String]) -> Vec<String> {
    let mut by_repo: BTreeMap<(&str, &str), BTreeSet<u64>> = BTreeMap::new();
    for (owner, name, number) in urls.iter().filter_map(|url| pr_ref(url)) {
        by_repo.entry((owner, name)).or_default().insert(number);
    }
    by_repo
        .into_iter()
        .map(|((owner, name), numbers)| {
            let fields: String = numbers
                .iter()
                .map(|n| format!("p{n}:pullRequest(number:{n}){{number url state headRefName createdAt mergedAt closedAt}} "))
                .collect();
            format!("{{repository(owner:\"{owner}\",name:\"{name}\"){{{fields}}}}}")
        })
        .collect()
}

/// Recorded PRs a checkout's recent list doesn't hold: older ones, those of
/// another repository, those of a Run whose folder is gone. Kept by URL, apart
/// from the per-checkout lists branch names are matched against. A PR GitHub
/// has no answer for is remembered as such, so it isn't asked for every time.
fn prs_by_url(cwd: &str, urls: &[String]) -> Vec<Pr> {
    static CACHE: std::sync::OnceLock<Mutex<HashMap<String, (Instant, Option<Pr>)>>> = std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    let stale: Vec<String> = {
        let mut cache = cache.lock().unwrap();
        cache.retain(|_, (at, _)| at.elapsed() < CACHE_FOR);
        urls.iter().filter(|url| !cache.contains_key(*url)).cloned().collect()
    };
    let fetched: Vec<Pr> = lookup_queries(&stale)
        .into_iter()
        .filter_map(|query| {
            let json = super::github::gh_output(cwd, &["api", "graphql", "-f", &format!("query={query}")]).ok()?;
            let reply: serde_json::Value = serde_json::from_str(&json).ok()?;
            let rows: Vec<_> = reply.pointer("/data/repository")?.as_object()?.values().cloned().collect();
            parse_prs(&serde_json::Value::from(rows).to_string()).ok()
        })
        .flatten()
        .collect();
    let mut cache = cache.lock().unwrap();
    for url in stale {
        let pr = fetched.iter().find(|pr| pr.url == url).cloned();
        cache.insert(url, (Instant::now(), pr));
    }
    urls.iter().filter_map(|url| cache.get(url)?.1.clone()).collect()
}

/// The PRs of one Run: the ones its session recorded, last touched first, or,
/// when it recorded none, the one its branch name points to in its own
/// checkout's list. `recorded` never takes part in the branch match: it may
/// hold another repository's PRs.
fn run_prs<'a>(list: &'a [Pr], recorded: &'a [Pr], query: &OutcomeQuery) -> Vec<&'a Pr> {
    if query.pr_urls.is_empty() {
        let trunk = query.branch.is_empty() || TRUNKS.contains(&query.branch.as_str());
        return if trunk { Vec::new() } else { match_pr(list, &query.branch, query.created_ms).into_iter().collect() };
    }
    query.pr_urls.iter().rev().filter_map(|url| list.iter().chain(recorded).find(|pr| &pr.url == url)).collect()
}

fn outcomes(queries: Vec<OutcomeQuery>) -> HashMap<String, Vec<RunOutcome>> {
    let mut by_repo: HashMap<String, (String, Vec<OutcomeQuery>)> = HashMap::new();
    for query in queries {
        if query.pr_urls.is_empty() && (query.branch.is_empty() || TRUNKS.contains(&query.branch.as_str())) {
            continue;
        }
        // A folder that is gone answers for no repository; a recorded link
        // names its own, so it needs none.
        let key = if std::path::Path::new(&query.cwd).is_dir() { repo_key(&query.cwd) } else { None };
        let (key, cwd) = match key {
            Some(key) => (key, query.cwd.clone()),
            None if !query.pr_urls.is_empty() => Default::default(),
            None => continue,
        };
        by_repo.entry(key).or_insert_with(|| (cwd, Vec::new())).1.push(query);
    }
    let mut found = HashMap::new();
    for (key, (cwd, queries)) in by_repo {
        // No gh, no network, not a GitHub repo: these Runs simply have no
        // outcome yet. One repository failing never hides another's.
        let list = if key.is_empty() { Vec::new() } else { repo_prs(&key, &cwd).unwrap_or_default() };
        let missing: Vec<String> = queries
            .iter()
            .flat_map(|query| &query.pr_urls)
            .filter(|url| !list.iter().any(|pr| &pr.url == *url))
            .cloned()
            .collect();
        let recorded = if missing.is_empty() { Vec::new() } else { prs_by_url(&cwd, &missing) };
        for query in queries {
            let outcomes: Vec<RunOutcome> = run_prs(&list, &recorded, &query)
                .into_iter()
                .map(|pr| RunOutcome {
                    pr_number: pr.number,
                    pr_url: pr.url.clone(),
                    state: pr.state.clone(),
                    settled_ms: pr.settled_ms,
                })
                .collect();
            if !outcomes.is_empty() {
                found.insert(query.id, outcomes);
            }
        }
    }
    found
}

/// A Klide conversation keeps its PRs in its own summary, so whoever asks by
/// id (a Workspace tab) needn't have read it first.
fn fill_from_summaries(runs_dir: &std::path::Path, queries: &mut [OutcomeQuery]) {
    use crate::agent::transcripts::{read_summary, validate_run_id};
    for query in queries.iter_mut().filter(|query| query.pr_urls.is_empty() && validate_run_id(&query.id).is_ok()) {
        if let Ok(summary) = read_summary(runs_dir, &query.id) {
            query.pr_urls = summary.pr_urls;
        }
    }
}

/// Every PR of the given Runs, last touched first, keyed by Run id. Runs with
/// no PR are absent.
#[tauri::command]
pub(crate) async fn run_outcomes(
    app: tauri::AppHandle,
    mut runs: Vec<OutcomeQuery>,
) -> Result<HashMap<String, Vec<RunOutcome>>, String> {
    crate::blocking::run(move || {
        if let Ok(runs_dir) = crate::agent::transcripts::app_runs_dir(&app) {
            fill_from_summaries(&runs_dir, &mut runs);
        }
        Ok(outcomes(runs))
    })
    .await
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
    fn a_recorded_link_beats_the_branch_name() {
        let prs = [pr(1, "feat/x", 100, None), pr(2, "feat/y", 300, None), pr(3, "feat/z", 400, None)];
        let query = |branch: &str, urls: &[&str]| OutcomeQuery {
            id: "r".into(), cwd: "/".into(), branch: branch.into(), created_ms: 10,
            pr_urls: urls.iter().map(|u| u.to_string()).collect(),
        };
        let numbers = |query| run_prs(&prs, &[], &query).iter().map(|pr| pr.number).collect::<Vec<_>>();
        // Started on main, then opened two PRs from branches of its own.
        assert_eq!(numbers(query("main", &["u2", "u3"])), [3, 2]);
        assert_eq!(numbers(query("feat/x", &["u3"])), [3]);
        assert_eq!(numbers(query("feat/x", &[])), [1]);
        assert!(numbers(query("main", &[])).is_empty());
    }

    #[test]
    fn older_prs_are_asked_for_once_per_repository_and_odd_urls_never() {
        let urls = ["https://github.com/o/r/pull/7", "https://github.com/o/r/pull/7", "https://github.com/o/r/pull/8",
            "https://github.com/a/b.c/pull/1", "https://github.com/o/r\"){x}/pull/1", "https://evil.test/o/r/pull/1",
            "https://github.com/o/r/issues/1", "https://github.com/o/r/pull/x"].map(String::from);
        let queries = lookup_queries(&urls);
        assert_eq!(queries.len(), 2);
        assert!(queries[0].starts_with(r#"{repository(owner:"a",name:"b.c"){p1:"#));
        assert!(queries[1].contains("p7:") && queries[1].contains("p8:") && queries[1].matches("p7:").count() == 1);
    }

    /// A session here also worked on another repository's PR: it is listed for
    /// that session, and never for a Run whose branch has the same name.
    #[test]
    fn another_repository_s_pr_is_never_matched_by_branch() {
        let foreign = [pr(5, "feat/x", 100, None)];
        let query = |urls: &[&str]| OutcomeQuery {
            id: "r".into(), cwd: "/".into(), branch: "feat/x".into(), created_ms: 10,
            pr_urls: urls.iter().map(|u| u.to_string()).collect(),
        };
        assert_eq!(run_prs(&[], &foreign, &query(&["u5"])).len(), 1);
        assert!(run_prs(&[], &foreign, &query(&[])).is_empty());
    }

    #[test]
    fn a_vanished_folder_is_not_answered_for_by_the_repository_around_it() {
        let gone = format!("{}/klide-gone-worktree", env!("CARGO_MANIFEST_DIR"));
        let query = OutcomeQuery { id: "r".into(), cwd: gone, branch: "feat/x".into(), created_ms: 0, pr_urls: vec![] };
        assert!(outcomes(vec![query]).is_empty());
    }

    /// Asked for by id alone, a conversation started on main still finds the
    /// PRs its summary recorded; an id that isn't one of ours changes nothing.
    #[test]
    fn a_conversation_asked_by_id_brings_its_recorded_prs() {
        let runs = std::env::temp_dir().join(format!("klide-outcomes-{}", crate::agent::transcripts::run_id()));
        std::fs::create_dir_all(&runs).unwrap();
        let summary = serde_json::json!({
            "id": "run_a", "path": "", "source": "klide", "title": "", "status": "done", "provider": "codex", "model": "m",
            "cwd": null, "project": null, "gitBranch": null, "createdMs": 0, "updatedMs": 0, "messageCount": 1,
            "parentId": null, "prUrls": ["https://github.com/o/r/pull/7"],
        });
        std::fs::write(runs.join("run_a.summary.json"), summary.to_string()).unwrap();
        let query = |id: &str| OutcomeQuery { id: id.into(), cwd: "/".into(), branch: "main".into(), created_ms: 0, pr_urls: vec![] };
        let mut queries = [query("run_a"), query("run_b"), query("../run_a")];
        fill_from_summaries(&runs, &mut queries);
        assert_eq!(queries.map(|q| q.pr_urls.len()), [1, 0, 0]);
        std::fs::remove_dir_all(runs).unwrap();
    }

    #[test]
    fn trunk_branches_are_never_looked_up() {
        let found = outcomes(vec![OutcomeQuery { id: "r".into(), cwd: "/nonexistent".into(), branch: "main".into(), created_ms: 0, pr_urls: vec![] }]);
        assert!(found.is_empty());
    }
}
