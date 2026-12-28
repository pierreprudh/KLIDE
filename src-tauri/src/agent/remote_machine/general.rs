//! A projectless move keeps the transport's worktree and return protocol, but
//! its base is an empty commit. Never run Git in the CLI's original directory.
use super::git_text;
use crate::git::cmd::git_in;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

#[derive(serde::Serialize)]
pub(crate) struct Workspace {
    project: bool,
    general: PathBuf,
}

fn home() -> Result<PathBuf, String> {
    crate::cli::home_dir_path().ok_or("Home folder unavailable.".into())
}

fn folder(home: &Path, provider: &str, session: &str) -> PathBuf {
    let key = Sha256::digest(format!("{provider}\0{session}"));
    home.join(".klide/General").join(format!("{key:x}"))
}

fn is_project(home: &Path, cwd: &Path) -> bool {
    if !cwd.is_absolute() || cwd.parent().is_none() {
        return false;
    }
    let (Ok(real), Ok(home)) = (cwd.canonicalize(), home.canonicalize()) else {
        return false;
    };
    real.parent().is_some()
        && !home.starts_with(&real)
        && !real.starts_with(home.join(".klide/General"))
        && real.join(".git").exists()
}

// Review is strictly read-only. Even a declined request leaves no directory.
#[tauri::command]
pub(crate) async fn native_move_workspace(
    provider: String,
    session: String,
    cwd: Option<String>,
) -> Result<Workspace, String> {
    crate::blocking::run(move || {
        let home = home()?;
        Ok(Workspace {
            project: cwd.is_some_and(|s| is_project(&home, Path::new(&s))),
            general: folder(&home, &provider, &session),
        })
    })
    .await
}

pub(super) fn check(
    provider: &str,
    session: &str,
    root: &str,
    checkout: &str,
) -> Result<(), String> {
    let expected = folder(&home()?, provider, session);
    let name = expected.file_name().unwrap().to_string_lossy();
    if expected.to_str() != Some(root) || checkout != format!("~/code/{name}") {
        return Err("The General folder changed. Request the move again.".into());
    }
    Ok(())
}

pub(super) fn empty_head(root: &Path) -> Result<String, String> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    // Reject links before creating any child. No workspace trust is granted.
    for path in root
        .ancestors()
        .take(3)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        if let Err(e) = builder.create(path) {
            if e.kind() != std::io::ErrorKind::AlreadyExists || path.is_symlink() || !path.is_dir()
            {
                return Err("Cannot safely create the General folder.".into());
            }
        }
    }
    let git = |args: &[&str]| {
        let output = git_in(root)?
            .args(["-c", "core.hooksPath=/dev/null"])
            .args(args)
            .envs([
                ("GIT_AUTHOR_NAME", "Klide"),
                ("GIT_COMMITTER_NAME", "Klide"),
                ("GIT_AUTHOR_EMAIL", "klide@localhost"),
                ("GIT_COMMITTER_EMAIL", "klide@localhost"),
                ("GIT_AUTHOR_DATE", "2000-01-01T00:00:00Z"),
                ("GIT_COMMITTER_DATE", "2000-01-01T00:00:00Z"),
            ])
            .stdin(std::process::Stdio::null())
            .output()
            .map_err(|e| e.to_string())?;
        git_text(output, "Could not set up General")
    };
    let metadata = root.join(".git");
    let new = !metadata.try_exists().map_err(|e| e.to_string())?;
    if metadata.is_symlink() || (!new && !metadata.is_dir()) {
        return Err("General requires its own empty workspace.".into());
    }
    if new {
        git(&["init", "--quiet", "--template=", "--initial-branch=main"])?;
    }
    // Use plumbing with empty stdin. Neither an index nor any files can
    // enter the history, even if a failed move is retried later.
    let tree = git(&["mktree"])?;
    let commit = git(&["commit-tree", "--no-gpg-sign", &tree, "-m", "Klide General"])?;
    if new {
        git(&["update-ref", "HEAD", &commit, ""])?;
    }
    if git(&["rev-parse", "HEAD"])? != commit {
        return Err("This General folder already has a history.".into());
    }
    Ok(commit)
}

// Change working-directory metadata without rewriting messages that mention
// the home directory or the project. Database and folder adapters own their
// native import. The normal host import maps this root to the worktree.
pub(super) fn rebase_session(
    provider: &str,
    lines: &mut [String],
    root: &str,
) -> Result<(), String> {
    use serde_json::Value;
    if !matches!(provider, "omp" | "copilot" | "codex" | "claude-code") {
        return Ok(());
    }
    for line in lines {
        if !line.contains("\"cwd\"")
            && !line.contains("\"session\"")
            && !line.contains("session_meta")
            && !line.contains("session.start")
        {
            continue;
        }
        let Ok(mut v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let target = match (provider, v["type"].as_str()) {
            ("omp", Some("session")) => Some(&mut v),
            ("copilot", Some("session.start")) => {
                let data = v
                    .get_mut("data")
                    .and_then(Value::as_object_mut)
                    .ok_or("Missing Copilot session metadata.")?;
                Some(
                    data.entry("context")
                        .or_insert_with(|| serde_json::json!({})),
                )
            }
            ("copilot", Some("session.context_changed")) => v.get_mut("data"),
            ("codex", Some("session_meta" | "turn_context")) => v.get_mut("payload"),
            ("claude-code", _) if v.get("cwd").is_some() => Some(&mut v),
            _ => continue,
        };
        let obj = target
            .and_then(Value::as_object_mut)
            .ok_or("Invalid native session metadata.")?;
        obj.insert("cwd".into(), Value::String(root.into()));
        *line = v.to_string();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn scratch() -> PathBuf {
        let home = std::env::temp_dir().join(crate::agent::transcripts::run_id());
        std::fs::create_dir_all(&home).unwrap();
        home
    }

    #[test]
    fn home_and_non_projects_default_to_general() {
        let home = scratch();
        let work = home.join("work");
        std::fs::create_dir_all(home.join(".git")).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        for path in [
            &home,
            &work,
            &home.join("missing"),
            Path::new("/"),
            Path::new(""),
        ] {
            assert!(!is_project(&home, path));
        }
        std::fs::create_dir(work.join(".git")).unwrap();
        assert!(is_project(&home, &work));
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn isolated_empty_history_even_after_a_retry() {
        let home = scratch();
        let a = folder(&home, "hermes", "one");
        assert_ne!(a, folder(&home, "hermes", "two"));
        assert_ne!(a, folder(&home, "codex", "one"));
        assert!(!a.exists());
        let hash = empty_head(&a).unwrap();
        assert!(!is_project(&home, &a));
        std::fs::write(a.join("do-not-copy"), "private").unwrap();
        assert_eq!(empty_head(&a).unwrap(), hash);
        let tree = git_in(&a)
            .unwrap()
            .args(["ls-tree", "-r", &hash])
            .output()
            .unwrap();
        assert!(tree.status.success() && tree.stdout.is_empty());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn only_the_empty_seed_reaches_a_new_machine() {
        let home = scratch();
        let a = folder(&home, "hermes", "one");
        let hash = empty_head(&a).unwrap();
        std::fs::write(a.join("do-not-copy"), "private").unwrap();
        let remote = home.join("destination");
        std::fs::create_dir(&remote).unwrap();
        let run = |args: &[&str]| {
            git_text(
                git_in(&remote).unwrap().args(args).output().unwrap(),
                "test git",
            )
            .unwrap()
        };
        run(&["init", "--quiet"]);
        let machine = crate::machines::Machine {
            id: "box".into(),
            label: None,
            ssh_host: "box".into(),
            checkouts: Default::default(),
            inference: None,
            sync_keys: false,
            github_bot: false,
            helper_sha256: None,
            synced_fingerprints: None, endpoints: Default::default(),
        };
        let mut conn = crate::machine_connection::Fake::new(|_| Err("unexpected request".into()));
        conn.git_url = Some(remote.display().to_string());
        crate::machine_project::prepare_empty(&conn, &machine, a.to_str().unwrap(), &hash).unwrap();
        assert_eq!(run(&["rev-parse", "refs/klide/seed"]), hash);
        assert!(run(&["ls-tree", "-r", "refs/klide/seed"]).is_empty());
        assert_eq!(run(&["rev-list", "--count", "refs/klide/seed"]), "1");
        assert!(!conn.calls().iter().any(|s| s.contains("remote add")));
        std::fs::remove_dir_all(home).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn refuses_redirected_general_folders() {
        let home = scratch();
        std::os::unix::fs::symlink(&home, home.join(".klide")).unwrap();
        assert!(empty_head(&folder(&home, "omp", "one")).is_err());
        assert!(!home.join("General").exists());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn session_roots_change_but_messages_do_not() {
        for (provider, line, pointer) in [
            ("omp", r#"{"type":"session","cwd":"/home/me"}"#, "/cwd"),
            (
                "codex",
                r#"{"type":"session_meta","payload":{"cwd":"/home/me"}}"#,
                "/payload/cwd",
            ),
            ("claude-code", r#"{"type":"user","cwd":"/home/me"}"#, "/cwd"),
            (
                "copilot",
                r#"{"type":"session.start","data":{"context":{"cwd":"/home/me"}}}"#,
                "/data/context/cwd",
            ),
        ] {
            let msg = r#"{"type":"message","text":"remember /home/me"}"#;
            let mut lines = vec![line.to_string(), msg.to_string()];
            rebase_session(provider, &mut lines, "/new").unwrap();
            let header: serde_json::Value = serde_json::from_str(&lines[0]).unwrap();
            assert_eq!(header.pointer(pointer).unwrap(), "/new");
            assert_eq!(lines[1], msg);
        }
    }
}
