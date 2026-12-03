// Night shift recaps — what klide-bot did overnight, read back into Klide.
//
// A Remote machine opens one pull request per finding as the klide-bot App,
// the review workflow passes or fails each, and klide-bot then opens ONE
// recap issue (label `klide-recap`). Its body carries a machine block:
//
//   <!-- klide-recap {"version":1,"job":"…","createdAt":"…","prs":[…]} -->
//
// edited in place as reviews finish. This module reads those issues through
// the pinned `gh` seam (`github::gh_output`, never gh's global account), parses
// the block, and reads each PR's live state fresh — the recap can lag — so a
// row says what GitHub says now. It also owns the two writes the panel makes
// as the person: approve + squash-merge a passed PR, and ask klide-bot to fix
// a failed one by commenting on the recap. Parsers are pure and fixture-tested.

use super::blocking;
use super::github::{gh_output, ms_from_rfc3339};

/// The login GitHub's REST API gives the klide-bot App; GraphQL drops `[bot]`.
const BOT_LOGIN: &str = "klide-bot[bot]";
const RECAP_LABEL: &str = "klide-recap";
const BLOCK_OPEN: &str = "<!-- klide-recap";
const BLOCK_VERSION: u64 = 1;
/// How many recaps the panel lists — a week or two of nights.
const RECAP_LIMIT: usize = 10;

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecapPr {
    number: u32,
    title: String,
    url: String,
    /// What the recap says: "pass" | "fail" | "pending".
    verdict: String,
    /// One line on how to fix a failed PR; empty when there is none.
    fix: String,
    /// What the recap says: "open" | "merged" | "closed".
    state: String,
    /// What GitHub says now; None when the live read failed.
    live: Option<LivePr>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LivePr {
    /// "open" | "merged" | "closed".
    state: String,
    /// The `review` status on the head commit: "pass" | "fail" | "pending" |
    /// "error" (no verdict) | "none" (not reviewed yet).
    review: String,
    /// The status description ("Blocking findings (model)").
    review_description: String,
    head_oid: String,
    is_draft: bool,
    author: String,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Recap {
    /// The recap issue's number — its identity per repository.
    number: u32,
    title: String,
    url: String,
    /// "open" | "closed" — the issue itself.
    issue_state: String,
    created_at_ms: i64,
    updated_at_ms: i64,
    job: String,
    prs: Vec<RecapPr>,
    /// Why the machine block could not be read; `prs` is empty then.
    error: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecapList {
    repo: String,
    recaps: Vec<Recap>,
    /// The live PR read failed; rows fall back to what the recap says.
    live_error: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecapMergeOutcome {
    /// Your approval landed (false when GitHub refused it — e.g. your own PR).
    approved: bool,
    message: String,
}

// ---------------------------------------------------------------------------
// Pure parsers
// ---------------------------------------------------------------------------

/// The machine block's content, before live state is joined in.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct RecapBlock {
    job: String,
    created_at: String,
    prs: Vec<RecapPr>,
}

/// Read the `<!-- klide-recap {…} -->` line out of a recap body.
pub(crate) fn parse_recap_block(body: &str) -> Result<RecapBlock, String> {
    let start = body.find(BLOCK_OPEN).ok_or("This recap has no machine block.")?;
    let rest = &body[start + BLOCK_OPEN.len()..];
    let end = rest.find("-->").ok_or("This recap's machine block is not closed.")?;
    let json: serde_json::Value = serde_json::from_str(rest[..end].trim())
        .map_err(|_| "This recap's machine block is not valid JSON.".to_string())?;
    let obj = json.as_object().ok_or("This recap's machine block is not an object.")?;
    match obj.get("version").and_then(|v| v.as_u64()) {
        Some(BLOCK_VERSION) => {}
        Some(other) => return Err(format!("This recap uses format version {other}; this Klide reads version {BLOCK_VERSION}.")),
        None => return Err("This recap's machine block has no version.".to_string()),
    }
    let text = |o: &serde_json::Map<String, serde_json::Value>, key: &str| {
        o.get(key).and_then(|v| v.as_str()).unwrap_or("").trim().to_string()
    };
    let prs = obj
        .get("prs")
        .and_then(|v| v.as_array())
        .ok_or("This recap's machine block has no pull requests list.")?
        .iter()
        .filter_map(|pr| {
            let pr = pr.as_object()?;
            let number = u32::try_from(pr.get("number")?.as_u64()?).ok().filter(|n| *n > 0)?;
            let verdict = match text(pr, "verdict").as_str() {
                v @ ("pass" | "fail") => v.to_string(),
                _ => "pending".to_string(),
            };
            let state = match text(pr, "state").as_str() {
                s @ ("merged" | "closed") => s.to_string(),
                _ => "open".to_string(),
            };
            // One line, as the contract says — a stray newline must not
            // stretch a row.
            let fix = text(pr, "fix").lines().next().unwrap_or("").trim().to_string();
            Some(RecapPr {
                number,
                title: text(pr, "title"),
                url: text(pr, "url"),
                verdict,
                fix,
                state,
                live: None,
            })
        })
        .collect();
    Ok(RecapBlock { job: text(obj, "job"), created_at: text(obj, "createdAt"), prs })
}

/// `gh repo view --json nameWithOwner --jq .nameWithOwner` → `owner/name`.
/// Strict, because the slug is spliced into an API path.
pub(crate) fn parse_repo_slug(raw: &str) -> Result<String, String> {
    let slug = raw.trim();
    let ok_part = |part: &str| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && part.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    match slug.split_once('/') {
        Some((owner, name)) if ok_part(owner) && ok_part(name) && !name.contains('/') => Ok(slug.to_string()),
        _ => Err("This project has no GitHub repository.".to_string()),
    }
}

/// The REST path that lists a repository's recap issues, newest first.
pub(crate) fn recaps_endpoint(repo: &str) -> String {
    format!("repos/{repo}/issues?labels={RECAP_LABEL}&state=all&sort=created&direction=desc&per_page=30")
}

/// The issues list → recaps. Only klide-bot's own issues count: anyone can
/// add a label, and a recap is what the merge button trusts.
pub(crate) fn parse_recap_issues(json: &str) -> Result<Vec<Recap>, String> {
    let raw: serde_json::Value =
        serde_json::from_str(json).map_err(|e| format!("Could not read GitHub's issues: {e}"))?;
    let issues = raw.as_array().ok_or("GitHub's issue list was not a list.")?;
    let mut recaps: Vec<Recap> = issues
        .iter()
        .filter(|issue| issue.get("pull_request").is_none())
        .filter(|issue| issue.pointer("/user/login").and_then(|v| v.as_str()) == Some(BOT_LOGIN))
        .filter_map(|issue| {
            let number = u32::try_from(issue.get("number")?.as_u64()?).ok()?;
            let body = issue.get("body").and_then(|v| v.as_str()).unwrap_or("");
            let created_at_ms = ms_from_rfc3339(issue.get("created_at"));
            let (job, prs, error, block_created) = match parse_recap_block(body) {
                Ok(block) => (block.job, block.prs, None, block.created_at),
                Err(e) => (String::new(), Vec::new(), Some(e), String::new()),
            };
            let block_ms = ms_from_rfc3339(Some(&serde_json::Value::String(block_created)));
            Some(Recap {
                number,
                title: issue.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                url: issue.get("html_url").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                issue_state: issue.get("state").and_then(|v| v.as_str()).unwrap_or("open").to_string(),
                // The block's own time wins: the issue may be rewritten later.
                created_at_ms: if block_ms > 0 { block_ms } else { created_at_ms },
                updated_at_ms: ms_from_rfc3339(issue.get("updated_at")),
                job,
                prs,
                error,
            })
        })
        .collect();
    recaps.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms).then(b.number.cmp(&a.number)));
    recaps.truncate(RECAP_LIMIT);
    Ok(recaps)
}

/// One GraphQL query for every PR's live state, aliased `p<number>`. The
/// numbers are u32, so nothing a recap says reaches the query text.
pub(crate) fn live_query(numbers: &[u32]) -> String {
    let fields = numbers
        .iter()
        .map(|n| {
            format!(
                "p{n}: pullRequest(number: {n}) {{ number state isDraft headRefOid author {{ login }} \
commits(last: 1) {{ nodes {{ commit {{ status {{ contexts {{ context state description }} }} }} }} }} }}"
            )
        })
        .collect::<Vec<_>>()
        .join(" ");
    format!("query($owner: String!, $name: String!) {{ repository(owner: $owner, name: $name) {{ {fields} }} }}")
}

/// The GraphQL reply → live state per PR number. A PR GitHub no longer has
/// (null alias) is simply absent.
pub(crate) fn parse_live(json: &str) -> Result<std::collections::HashMap<u32, LivePr>, String> {
    let raw: serde_json::Value =
        serde_json::from_str(json).map_err(|e| format!("Could not read GitHub's pull requests: {e}"))?;
    let repo = raw
        .pointer("/data/repository")
        .and_then(|v| v.as_object())
        .ok_or("GitHub returned no repository.")?;
    let mut out = std::collections::HashMap::new();
    for pr in repo.values() {
        let Some(number) = pr.get("number").and_then(|v| v.as_u64()).and_then(|n| u32::try_from(n).ok()) else { continue };
        let field = |key: &str| pr.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let state = match field("state").as_str() {
            "MERGED" => "merged",
            "CLOSED" => "closed",
            _ => "open",
        }
        .to_string();
        let review = pr
            .pointer("/commits/nodes/0/commit/status/contexts")
            .and_then(|v| v.as_array())
            .and_then(|contexts| {
                contexts.iter().find(|c| c.get("context").and_then(|v| v.as_str()) == Some("review"))
            });
        let (review_state, review_description) = match review {
            None => ("none".to_string(), String::new()),
            Some(c) => (
                match c.get("state").and_then(|v| v.as_str()).unwrap_or("") {
                    "SUCCESS" => "pass",
                    "FAILURE" => "fail",
                    "PENDING" | "EXPECTED" => "pending",
                    _ => "error",
                }
                .to_string(),
                c.get("description").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            ),
        };
        out.insert(
            number,
            LivePr {
                state,
                review: review_state,
                review_description,
                head_oid: field("headRefOid"),
                is_draft: pr.get("isDraft").and_then(|v| v.as_bool()).unwrap_or(false),
                author: pr.pointer("/author/login").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            },
        );
    }
    Ok(out)
}

fn is_bot_author(login: &str) -> bool {
    login == BOT_LOGIN || login == BOT_LOGIN.trim_end_matches("[bot]")
}

/// May the panel merge this PR? Only klide-bot's own, open, not a draft, and
/// passed on the commit GitHub has now — never on what the recap remembered.
pub(crate) fn merge_refusal(live: &LivePr) -> Option<String> {
    if live.state != "open" {
        return Some(format!("This pull request is already {}.", live.state));
    }
    if !is_bot_author(&live.author) {
        return Some("Only klide-bot's pull requests merge from here.".to_string());
    }
    if live.is_draft {
        return Some("This pull request is still a draft.".to_string());
    }
    if live.review != "pass" {
        return Some("The latest commit has not passed review.".to_string());
    }
    if live.head_oid.is_empty() {
        return Some("GitHub did not say which commit is the head.".to_string());
    }
    None
}

/// The comment that asks klide-bot to fix one PR (its workflow answers it).
pub(crate) fn fix_request_body(pr: u32) -> String {
    format!("@klide-bot fix #{pr}")
}

// ---------------------------------------------------------------------------
// gh calls
// ---------------------------------------------------------------------------

fn repo_slug(workspace_root: &str) -> Result<String, String> {
    let raw = gh_output(workspace_root, &["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])?;
    parse_repo_slug(&raw)
}

fn read_live(workspace_root: &str, repo: &str, numbers: &[u32]) -> Result<std::collections::HashMap<u32, LivePr>, String> {
    if numbers.is_empty() {
        return Ok(Default::default());
    }
    let (owner, name) = repo.split_once('/').ok_or("This project has no GitHub repository.")?;
    let query = format!("query={}", live_query(numbers));
    let owner = format!("owner={owner}");
    let name = format!("name={name}");
    let json = gh_output(workspace_root, &["api", "graphql", "-f", &query, "-f", &owner, "-f", &name])?;
    parse_live(&json)
}

/// How many PRs one live-state query reads.
const LIVE_CAP: usize = 100;

/// PR numbers in recap order (newest night first), each once, the first
/// `cap` kept — so when there are too many, it's the oldest nights that fall
/// back to their recap's own words, never tonight's.
fn newest_numbers(numbers: impl IntoIterator<Item = u32>, cap: usize) -> Vec<u32> {
    let mut seen = std::collections::HashSet::new();
    numbers.into_iter().filter(|n| seen.insert(*n)).take(cap).collect()
}

/// Recent night shift recaps for the open project's repository, newest first,
/// each PR joined with its live state.
#[tauri::command]
pub(crate) async fn github_recaps(workspace_root: String) -> Result<RecapList, String> {
    blocking(move || {
        let repo = repo_slug(&workspace_root)?;
        let json = gh_output(&workspace_root, &["api", &recaps_endpoint(&repo)])?;
        let mut recaps = parse_recap_issues(&json)?;
        // Cap the one query; older nights fall back to what their recap says.
        let numbers = newest_numbers(recaps.iter().flat_map(|r| r.prs.iter().map(|p| p.number)), LIVE_CAP);
        let live_error = match read_live(&workspace_root, &repo, &numbers) {
            Ok(live) => {
                for pr in recaps.iter_mut().flat_map(|r| r.prs.iter_mut()) {
                    pr.live = live.get(&pr.number).cloned();
                }
                None
            }
            Err(e) => Some(e),
        };
        Ok(RecapList { repo, recaps, live_error })
    })
    .await
}

/// Approve a passed klide-bot PR as you (the pinned account), then
/// squash-merge exactly the commit that passed.
#[tauri::command]
pub(crate) async fn github_recap_merge(workspace_root: String, number: u32) -> Result<RecapMergeOutcome, String> {
    blocking(move || {
        let repo = repo_slug(&workspace_root)?;
        let live = read_live(&workspace_root, &repo, &[number])?
            .remove(&number)
            .ok_or_else(|| format!("GitHub has no pull request #{number}."))?;
        if let Some(reason) = merge_refusal(&live) {
            return Err(reason);
        }
        let n = number.to_string();
        // A refused approval (your own PR, already approved by you) is not
        // fatal: the merge's own answer says whether the ruleset was met.
        let approved = gh_output(
            &workspace_root,
            &["pr", "review", &n, "--approve", "--body", "Passed klide-bot's review; merged from Klide."],
        )
        .is_ok();
        let out = gh_output(
            &workspace_root,
            &["pr", "merge", &n, "--squash", "--delete-branch", "--match-head-commit", &live.head_oid],
        )?;
        // The merge happened on GitHub; let this checkout hear of it.
        let _ = super::run_git(&workspace_root, &["fetch", "--prune"]);
        let message = out.trim();
        Ok(RecapMergeOutcome {
            approved,
            message: if message.is_empty() { format!("Merged #{number}") } else { message.to_string() },
        })
    })
    .await
}

/// Ask klide-bot to fix a failed PR: one comment on the recap issue, as you.
/// Returns the comment's URL.
#[tauri::command]
pub(crate) async fn github_recap_request_fix(workspace_root: String, issue: u32, pr: u32) -> Result<String, String> {
    blocking(move || {
        let repo = repo_slug(&workspace_root)?;
        let out = gh_output(
            &workspace_root,
            &["issue", "comment", &issue.to_string(), "--repo", &repo, "--body", &fix_request_body(pr)],
        )?;
        Ok(out.trim().to_string())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    const BLOCK: &str = r#"Night shift, 3 PRs.

<!-- klide-recap {"version":1,"job":"nightly-audit","createdAt":"2026-12-03T05:00:00Z","prs":[{"number":711,"title":"Fix the thing","url":"https://github.com/o/r/pull/711","verdict":"pass","fix":"","state":"open"},{"number":712,"title":"Tidy","url":"https://github.com/o/r/pull/712","verdict":"fail","fix":"Handle the empty list\nsecond line","state":"open"},{"number":713,"title":"New","url":"u","verdict":"weird","fix":"","state":"merged"}]} -->

| PR | … |"#;

    #[test]
    fn a_valid_block_reads_every_pr() {
        let block = parse_recap_block(BLOCK).unwrap();
        assert_eq!(block.job, "nightly-audit");
        assert_eq!(block.created_at, "2026-12-03T05:00:00Z");
        assert_eq!(block.prs.len(), 3);
        assert_eq!(block.prs[0].verdict, "pass");
        assert_eq!(block.prs[1].fix, "Handle the empty list");
        assert_eq!(block.prs[2].verdict, "pending", "an unknown verdict reads as pending");
        assert_eq!(block.prs[2].state, "merged");
    }

    #[test]
    fn a_missing_block_is_named() {
        assert!(parse_recap_block("Just prose.").unwrap_err().contains("no machine block"));
        assert!(parse_recap_block("<!-- klide-recap {\"version\":1").unwrap_err().contains("not closed"));
    }

    #[test]
    fn a_malformed_block_is_named() {
        assert!(parse_recap_block("<!-- klide-recap {nope} -->").unwrap_err().contains("not valid JSON"));
        assert!(parse_recap_block("<!-- klide-recap [1] -->").unwrap_err().contains("not an object"));
        assert!(parse_recap_block("<!-- klide-recap {\"version\":1} -->").unwrap_err().contains("no pull requests"));
        assert!(parse_recap_block("<!-- klide-recap {\"prs\":[]} -->").unwrap_err().contains("no version"));
    }

    #[test]
    fn the_live_cap_keeps_the_newest_nights() {
        // Newest recap first: 300, 299, … then an older night's 5, 4.
        let numbers = [300, 299, 5, 300, 4];
        assert_eq!(newest_numbers(numbers, 3), vec![300, 299, 5]);
        assert_eq!(newest_numbers(numbers, 10), vec![300, 299, 5, 4]);
    }

    #[test]
    fn another_version_is_refused_by_name() {
        let err = parse_recap_block("<!-- klide-recap {\"version\":2,\"prs\":[]} -->").unwrap_err();
        assert!(err.contains("version 2"), "{err}");
    }

    #[test]
    fn a_pr_without_a_number_is_dropped() {
        let block = parse_recap_block(r#"<!-- klide-recap {"version":1,"prs":[{"title":"x"},{"number":0},{"number":5}]} -->"#).unwrap();
        assert_eq!(block.prs.iter().map(|p| p.number).collect::<Vec<_>>(), vec![5]);
    }

    #[test]
    fn repo_resolution_takes_only_an_owner_and_name() {
        assert_eq!(parse_repo_slug("pierreprudh/KLIDE\n").unwrap(), "pierreprudh/KLIDE");
        assert_eq!(parse_repo_slug("a-b/c.d_e").unwrap(), "a-b/c.d_e");
        for bad in ["", "KLIDE", "a/b/c", "../x", "a/..", "a/b?labels=x", "a /b"] {
            assert!(parse_repo_slug(bad).is_err(), "{bad:?} should be refused");
        }
        assert_eq!(
            recaps_endpoint("o/r"),
            "repos/o/r/issues?labels=klide-recap&state=all&sort=created&direction=desc&per_page=30"
        );
    }

    #[test]
    fn only_klide_bot_issues_are_recaps_newest_first() {
        let body = serde_json::to_string(BLOCK).unwrap();
        let json = format!(
            r#"[
              {{"number":1,"title":"old","html_url":"u1","state":"closed","created_at":"2026-12-01T05:00:00Z","updated_at":"2026-12-01T06:00:00Z","user":{{"login":"klide-bot[bot]"}},"body":"<!-- klide-recap {{\"version\":1,\"createdAt\":\"2026-12-01T05:00:00Z\",\"prs\":[]}} -->"}},
              {{"number":2,"title":"forged","html_url":"u2","state":"open","created_at":"2026-12-03T07:00:00Z","user":{{"login":"someone"}},"body":{body}}},
              {{"number":3,"title":"night","html_url":"u3","state":"open","created_at":"2026-12-03T06:00:00Z","user":{{"login":"klide-bot[bot]"}},"body":{body}}},
              {{"number":4,"title":"a PR","html_url":"u4","state":"open","created_at":"2026-12-03T08:00:00Z","user":{{"login":"klide-bot[bot]"}},"pull_request":{{}},"body":{body}}},
              {{"number":5,"title":"broken","html_url":"u5","state":"open","created_at":"2026-11-30T05:00:00Z","user":{{"login":"klide-bot[bot]"}},"body":"no block"}}
            ]"#
        );
        let recaps = parse_recap_issues(&json).unwrap();
        assert_eq!(recaps.iter().map(|r| r.number).collect::<Vec<_>>(), vec![3, 1, 5]);
        assert_eq!(recaps[0].prs.len(), 3);
        // The block's createdAt wins over the issue's.
        assert_eq!(recaps[0].created_at_ms, 1_796_274_000_000);
        assert!(recaps[2].error.is_some() && recaps[2].prs.is_empty());
    }

    #[test]
    fn the_live_query_names_each_pr_by_number() {
        let q = live_query(&[711, 712]);
        assert!(q.contains("p711: pullRequest(number: 711)"));
        assert!(q.contains("p712: pullRequest(number: 712)"));
        assert!(q.starts_with("query($owner: String!, $name: String!)"));
    }

    fn live_json() -> &'static str {
        r#"{"data":{"repository":{
          "p711":{"number":711,"state":"OPEN","isDraft":false,"headRefOid":"abc","author":{"login":"klide-bot"},
            "commits":{"nodes":[{"commit":{"status":{"contexts":[{"context":"ci","state":"SUCCESS","description":""},{"context":"review","state":"SUCCESS","description":"Passed (m)"}]}}}]}},
          "p712":{"number":712,"state":"OPEN","isDraft":false,"headRefOid":"def","author":{"login":"klide-bot"},
            "commits":{"nodes":[{"commit":{"status":{"contexts":[{"context":"review","state":"FAILURE","description":"Blocking findings (m)"}]}}}]}},
          "p713":{"number":713,"state":"MERGED","isDraft":false,"headRefOid":"ghi","author":{"login":"klide-bot"},
            "commits":{"nodes":[{"commit":{"status":null}}]}},
          "p714":null
        }}}"#
    }

    #[test]
    fn live_state_reads_the_review_status() {
        let live = parse_live(live_json()).unwrap();
        assert_eq!(live.len(), 3);
        assert_eq!(live[&711].review, "pass");
        assert_eq!(live[&711].review_description, "Passed (m)");
        assert_eq!(live[&712].review, "fail");
        assert_eq!(live[&713].state, "merged");
        assert_eq!(live[&713].review, "none");
    }

    #[test]
    fn only_a_passed_open_klide_bot_pr_may_merge() {
        let live = parse_live(live_json()).unwrap();
        assert_eq!(merge_refusal(&live[&711]), None);
        assert!(merge_refusal(&live[&712]).unwrap().contains("not passed"));
        assert!(merge_refusal(&live[&713]).unwrap().contains("already merged"));
        let mut theirs = live[&711].clone();
        theirs.author = "someone".into();
        assert!(merge_refusal(&theirs).unwrap().contains("klide-bot"));
        let mut draft = live[&711].clone();
        draft.is_draft = true;
        assert!(merge_refusal(&draft).unwrap().contains("draft"));
        let mut rest = live[&711].clone();
        rest.author = "klide-bot[bot]".into();
        assert_eq!(merge_refusal(&rest), None);
    }

    #[test]
    fn a_fix_request_mentions_the_bot_and_the_pr() {
        assert_eq!(fix_request_body(712), "@klide-bot fix #712");
    }
}
