//! Put this Mac's project on a Remote machine that doesn't have it yet, so a
//! conversation can move there in one step. The project travels the same way
//! a move's snapshot does, a `git push` over the machine's SSH alias, so the
//! machine needs no GitHub access and private or local-only repositories
//! work. Only committed history goes; a move then carries the uncommitted
//! state on top.
use crate::machine_connection::MachineConnection;
use crate::machines::{remote_path_word, Machine};
use crate::delegate::shell_quote;
use std::path::Path;
use tauri::ipc::Channel;

/// The ref the history lands on before the checkout takes it over.
const SEED_REF: &str = "refs/klide/seed";

/// Each step, as the status row names it.
pub(crate) const STAGE_FOLDER: &str = "folder";
pub(crate) const STAGE_COPY: &str = "copy";
pub(crate) const STAGE_CHECKOUT: &str = "checkout";

/// A remote shell line that makes `checkout` an empty repository, or leaves an
/// existing one alone. A folder that holds something other than a repository
/// is refused: it may be the person's own files.
fn init_script(checkout: &str) -> String {
    let p = remote_path_word(checkout);
    format!(
        "if git -C {p} rev-parse --git-dir >/dev/null 2>&1; then exit 0; fi; \
         if [ -e {p} ] && [ -n \"$(ls -A {p} 2>/dev/null)\" ]; then echo 'that folder already holds files that are not a git checkout' >&2; exit 3; fi; \
         mkdir -p {p} && git -C {p} init -q"
    )
}

/// A remote shell line that checks the pushed history out on `branch` (or
/// detached), forgets the seed ref, and points `origin` where this Mac's does.
fn checkout_script(checkout: &str, branch: Option<&str>, origin: Option<&str>) -> String {
    let p = remote_path_word(checkout);
    let switch = match branch {
        Some(b) => format!("git -C {p} checkout -q -B {} {SEED_REF}", shell_quote(b)),
        None => format!("git -C {p} checkout -q --detach {SEED_REF}"),
    };
    let mut script = format!("{switch} && git -C {p} update-ref -d {SEED_REF}");
    if let Some(url) = origin {
        script.push_str(&format!(" && {{ git -C {p} remote add origin -- {url} 2>/dev/null || true; }}", url = shell_quote(url)));
    }
    script
}

/// This Mac's current branch, when it has a plain one.
fn current_branch(root: &Path) -> Option<String> {
    let out = crate::git::cmd::git_in(root).ok()?.args(["symbolic-ref", "--quiet", "--short", "HEAD"]).output().ok()?;
    let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let valid = out.status.success()
        && !name.is_empty()
        && crate::git::cmd::git_in(root).ok()?.args(["check-ref-format", "--branch", &name]).output().ok()?.status.success();
    valid.then_some(name)
}

/// Create the project on `machine`, reporting each step through `stage`.
pub(crate) fn prepare(conn: &dyn MachineConnection, machine: &Machine, workspace_root: &str, stage: &dyn Fn(&str)) -> Result<(), String> {
    let root = Path::new(workspace_root);
    let checkout = machine.remote_checkout(workspace_root);
    let label = machine.label();
    crate::git::cmd::git_in(root)?
        .args(["rev-parse", "--verify", "--quiet", "HEAD"])
        .output()
        .ok()
        .filter(|out| out.status.success())
        .ok_or("This project has no commit yet. Commit once, then move it")?;

    stage(STAGE_FOLDER);
    conn.run(&machine.ssh_host, &init_script(&checkout))
        .map_err(|e| format!("Could not create {checkout} on {label}: {e}"))?;

    stage(STAGE_COPY);
    let remote = conn.git_remote(&machine.ssh_host, &checkout)?;
    let refspec = format!("+HEAD:{SEED_REF}");
    let mut push = crate::git::cmd::git_action(root, &["push", "--no-verify", "--quiet", &remote.url, &refspec])?;
    remote.apply(&mut push);
    let pushed = push.output().map_err(|e| e.to_string())?;
    if !pushed.status.success() {
        return Err(format!("Could not copy this project to {label}: {}", String::from_utf8_lossy(&pushed.stderr).trim()));
    }

    stage(STAGE_CHECKOUT);
    let branch = current_branch(root);
    let origin = crate::machines::origin_repo(workspace_root);
    conn.run(&machine.ssh_host, &checkout_script(&checkout, branch.as_deref(), origin.as_deref()))
        .map_err(|e| format!("Could not check the project out on {label}: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn machine_prepare_project(machine_id: String, workspace_root: String, on_stage: Channel<String>) -> Result<(), String> {
    crate::blocking::run(move || {
        let machine = crate::machines::get(&machine_id).ok_or("Remote machine is no longer configured")?;
        let result = prepare(crate::machine_connection::live(), &machine, &workspace_root, &|s| {
            let _ = on_stage.send(s.to_string());
        });
        crate::machine_connection::forget(&machine.ssh_host);
        result
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::machine_connection::Fake;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git").current_dir(dir).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn box_machine() -> Machine {
        Machine {
            id: "box".into(),
            label: None,
            ssh_host: "box".into(),
            checkouts: Default::default(),
            inference: None, sync_keys: false, github_bot: false, helper_sha256: None, synced_fingerprints: None,
        }
    }

    #[test]
    fn scripts_quote_every_word_and_refuse_a_folder_of_other_files() {
        let init = init_script("~/code/my app");
        assert!(init.contains("\"$HOME\"/'code/my app'"), "{init}");
        assert!(init.contains("not a git checkout"), "{init}");
        let out = checkout_script("~/code/x", Some("feat/a"), Some("git@github.com:o/r.git"));
        assert!(out.contains("checkout -q -B 'feat/a' refs/klide/seed"), "{out}");
        assert!(out.contains("update-ref -d refs/klide/seed"), "{out}");
        assert!(out.contains("remote add origin -- 'git@github.com:o/r.git'"), "{out}");
        assert!(checkout_script("~/code/x", None, None).contains("--detach refs/klide/seed"));
    }

    #[cfg(unix)]
    #[test]
    fn a_project_reaches_the_machine_with_its_history_and_branch() {
        let base = std::env::temp_dir().join(format!("klide-prepare-{}", crate::agent::transcripts::run_id()));
        let (mac, machine_repo) = (base.join("mac"), base.join("machine"));
        std::fs::create_dir_all(&mac).unwrap();
        std::fs::create_dir_all(&machine_repo).unwrap();
        git(&mac, &["init", "-q", "-b", "work"]);
        git(&mac, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one"]);
        git(&machine_repo, &["init", "-q"]);

        let mut fake = Fake::new(|_| Err("no requests".into()));
        fake.git_url = Some(machine_repo.display().to_string());
        let machine = box_machine();
        let stages = std::sync::Mutex::new(Vec::new());
        prepare(&fake, &machine, mac.to_str().unwrap(), &|s| stages.lock().unwrap().push(s.to_string())).unwrap();

        assert_eq!(*stages.lock().unwrap(), [STAGE_FOLDER, STAGE_COPY, STAGE_CHECKOUT]);
        assert_eq!(git(&machine_repo, &["rev-parse", SEED_REF]), git(&mac, &["rev-parse", "HEAD"]));
        let calls = fake.calls();
        assert!(calls[0].starts_with("run box ") && calls[0].contains("git -C \"$HOME\"/'code/mac' init -q"), "{calls:?}");
        assert!(calls.last().unwrap().contains("checkout -q -B 'work' refs/klide/seed"), "{calls:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_project_without_a_commit_is_refused_before_touching_the_machine() {
        let base = std::env::temp_dir().join(format!("klide-prepare-empty-{}", crate::agent::transcripts::run_id()));
        std::fs::create_dir_all(&base).unwrap();
        git(&base, &["init", "-q"]);
        let fake = Fake::new(|_| Err("no requests".into()));
        let machine = box_machine();
        let error = prepare(&fake, &machine, base.to_str().unwrap(), &|_| {}).unwrap_err();
        assert!(error.contains("no commit yet"), "{error}");
        assert!(fake.calls().is_empty());
        let _ = std::fs::remove_dir_all(&base);
    }
}
