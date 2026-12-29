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

/// A remote shell line that makes `checkout` an empty repository of its own.
/// Only a repository whose `.git` sits in the folder itself counts, and only
/// an empty one (a setup cut short): `git -C` alone would find an enclosing
/// repository, a dotfiles repo in `$HOME` say, and the checkout below would
/// then replace that repository's files. A folder that already holds a
/// project, or other files, is refused: they may be the person's own.
fn init_script(checkout: &str) -> String {
    let p = remote_path_word(checkout);
    format!(
        "if [ -e {p}/.git ]; then \
           if git -C {p} rev-parse --verify --quiet HEAD >/dev/null; then echo 'that folder already holds a checkout; try the move again' >&2; exit 3; fi; \
           exit 0; \
         fi; \
         if [ -e {p} ] && [ -n \"$(ls -A {p} 2>/dev/null)\" ]; then echo 'that folder already holds files that are not a git checkout' >&2; exit 3; fi; \
         mkdir -p {p} && git init -q {p}"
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
    prepare_from(conn, machine, workspace_root, stage, None)
}

/// General moves seed only the pinned empty commit, never a branch, remote or files.
pub(crate) fn prepare_empty(conn: &dyn MachineConnection, machine: &Machine, workspace_root: &str, empty: &str) -> Result<(), String> {
    prepare_from(conn, machine, workspace_root, &|_| {}, Some(empty))
}

fn prepare_from(conn: &dyn MachineConnection, machine: &Machine, workspace_root: &str, stage: &dyn Fn(&str), empty: Option<&str>) -> Result<(), String> {
    let root = Path::new(workspace_root);
    let checkout = machine.remote_checkout(workspace_root);
    let label = machine.label();
    crate::git::cmd::git_in(root)?
        .args(["rev-parse", "--verify", "--quiet", "HEAD"])
        .output()
        .ok()
        .filter(|out| out.status.success())
        .ok_or("This project has no commit yet. Commit once, then move it")?;

    // The scripts below are POSIX shell; a move refuses Windows hosts anyway.
    if conn.target(&machine.ssh_host)?.os == crate::remote_platform::HostOs::Windows {
        return Err("Moving a conversation to a Windows machine isn't supported yet".into());
    }

    stage(STAGE_FOLDER);
    conn.run(&machine.ssh_host, &init_script(&checkout))
        .map_err(|e| format!("Could not create {checkout} on {label}: {e}"))?;

    stage(STAGE_COPY);
    let remote = conn.git_remote(&machine.ssh_host, &checkout)?;
    let refspec = format!("+{}:{SEED_REF}", empty.unwrap_or("HEAD"));
    let args = ["push", "--no-verify", "--quiet", &remote.url, &refspec];
    let mut push = if empty.is_some() {
        let mut cmd = crate::git::cmd::git_in(root)?;
        cmd.args(args);
        cmd
    } else { crate::git::cmd::git_action(root, &args)? };
    remote.apply(&mut push);
    let pushed = push.output().map_err(|e| e.to_string())?;
    if !pushed.status.success() {
        return Err(format!("Could not copy this project to {label}: {}", String::from_utf8_lossy(&pushed.stderr).trim()));
    }

    stage(STAGE_CHECKOUT);
    let (branch, origin) = if empty.is_some() { (None, None) }
        else { (current_branch(root), crate::machines::origin_repo(workspace_root)) };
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
            inference: None, sync_keys: false, github_bot: false, helper_sha256: None, synced_fingerprints: None, endpoints: Default::default(),
        }
    }

    #[test]
    fn scripts_quote_every_word_and_refuse_a_folder_of_other_files() {
        let init = init_script("~/code/my app");
        assert!(init.contains("\"$HOME\"/'code/my app'"), "{init}");
        assert!(init.contains("not a git checkout"), "{init}");
        // Its own .git, never an enclosing repository's.
        assert!(init.contains("[ -e \"$HOME\"/'code/my app'/.git ]"), "{init}");
        assert!(!init.contains("rev-parse --git-dir"), "{init}");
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
        assert_eq!(calls[0], "target box");
        assert!(calls[1].starts_with("run box ") && calls[1].contains("git init -q \"$HOME\"/'code/mac'"), "{calls:?}");
        assert!(calls.last().unwrap().contains("checkout -q -B 'work' refs/klide/seed"), "{calls:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn init_makes_its_own_repository_even_inside_an_enclosing_one() {
        let home = std::env::temp_dir().join(format!("klide-prepare-home-{}", crate::agent::transcripts::run_id()));
        std::fs::create_dir_all(&home).unwrap();
        // A dotfiles repository at $HOME encloses ~/code/app.
        git(&home, &["init", "-q"]);
        let run = |checkout: &str| Command::new("sh").arg("-c").arg(init_script(checkout)).env("HOME", &home).output().unwrap();
        let app = home.join("code/app");

        assert!(run("~/code/app").status.success());
        assert!(app.join(".git").is_dir(), "its own repository, not the enclosing one");
        // A setup cut short (empty repository) goes on.
        assert!(run("~/code/app").status.success());
        // A repository with history is a checkout already: refused.
        git(&app, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]);
        let out = run("~/code/app");
        assert!(!out.status.success() && String::from_utf8_lossy(&out.stderr).contains("already holds a checkout"));
        // A folder of other files is refused.
        std::fs::create_dir_all(home.join("code/notes")).unwrap();
        std::fs::write(home.join("code/notes/todo.txt"), "mine").unwrap();
        let out = run("~/code/notes");
        assert!(!out.status.success() && String::from_utf8_lossy(&out.stderr).contains("not a git checkout"));
        assert!(!home.join("code/notes/.git").exists());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[cfg(unix)]
    #[test]
    fn a_windows_machine_is_refused_before_any_shell_runs() {
        let base = std::env::temp_dir().join(format!("klide-prepare-win-{}", crate::agent::transcripts::run_id()));
        std::fs::create_dir_all(&base).unwrap();
        git(&base, &["init", "-q"]);
        git(&base, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one"]);
        let mut fake = Fake::new(|_| Err("no requests".into()));
        fake.target = Ok(crate::remote_platform::HostTarget { os: crate::remote_platform::HostOs::Windows, arch: crate::remote_platform::HostArch::X86_64 });
        let error = prepare(&fake, &box_machine(), base.to_str().unwrap(), &|_| {}).unwrap_err();
        assert!(error.contains("Windows"), "{error}");
        assert_eq!(fake.calls(), ["target box"]);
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
