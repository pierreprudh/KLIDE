//! On a Linux Run host, every Delegate CLI starts inside bubblewrap.
//!
//! A CLI runs its own tools (shell, edits) where Klide can't wrap each
//! command, so the host wraps the CLI itself and everything it starts
//! inherits the wall: the same one the command sandbox draws
//! (`agent/sandbox.rs`), with the network left on (the CLI has to reach its
//! model) and the CLI's own state folders opened.
//!
//! **What it may write:** the conversation's checkout and its git directory
//! (hooks and config closed), temp folders, tool caches, and the folders the
//! CLI keeps its own sessions and settings in
//! ([`Delegate::contained_state`]). Not the rest of the home directory, so a
//! run can't leave a line in `~/.profile`, a key in `~/.ssh` or an edit in
//! another checkout.
//!
//! **What it may not read:** other CLIs' logins, SSH and cloud credentials,
//! the host's control token (a client holding it can start a shell outside
//! any sandbox), the companion's paired devices, and other repositories'
//! klide-bot tokens. The API keys are already behind the secret wall.
//!
//! **What stays open, knowingly:** the network, the CLI's own login, the
//! klide-bot token in its environment (scoped to this repository, one hour,
//! unable to merge), the Klide coordination socket its MCP server talks to,
//! and reading the rest of the disk.
//!
//! **Who gets one:** a CLI whose adapter names its state folders; one that
//! doesn't yet runs as before. Each is added after a live run on a machine.
//! **Fail closed:** when a CLI should be contained and bubblewrap is missing,
//! the turn refuses to start. `KLIDE_COMMAND_SANDBOX=0` or the Settings
//! switch turns containment off, for the CLIs as for Kit's commands.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use tokio::process::Command;

use super::{home_dir, Delegate, Env};
use crate::agent::sandbox::Sandbox;

/// An absolute path: the CLI's PATH must not be able to substitute another.
const BWRAP: &str = "/usr/bin/bwrap";

/// The Run host's data folder, set once this process is one.
static HOST_DATA: OnceLock<PathBuf> = OnceLock::new();

/// Record that this process is a Run host keeping its data in `data_dir`.
/// Only a host contains its CLIs: the desktop app's run on the person's own
/// machine, where they watch them.
pub fn mark_host(data_dir: &Path) {
    let _ = HOST_DATA.set(data_dir.to_path_buf());
}

/// The wall for `adapter` working in `root`, or `None` when this CLI has not
/// been checked under it yet.
pub(super) fn policy(adapter: &dyn Delegate, root: &Path, env: &dyn Env, data_dir: &Path, temp: &Path) -> Option<Sandbox> {
    let state = adapter.contained_state(env)?;
    let mut sandbox = Sandbox::for_workspace_in(root, env, temp);
    // Its own login it needs; every other CLI's stays closed.
    let own = adapter.secret_files(env);
    sandbox.private_reads.retain(|path| !own.contains(path));
    sandbox.writable.extend(state);
    sandbox.private_reads.push(crate::pty_daemon::token_path(data_dir));
    sandbox.private_reads.push(data_dir.join("companion"));
    if let Some(home) = home_dir(env) {
        sandbox.private_reads.push(home.join(".klide/github/tokens"));
    }
    sandbox.network = true;
    Some(sandbox)
}

/// `command` as this host must start it: inside bubblewrap when this is a
/// Linux Run host and `adapter` is contained, unchanged otherwise. Call it
/// before setting stdio, which a rebuilt command can't copy.
pub(super) fn contain(command: Command, adapter: &dyn Delegate, root: &Path) -> Result<Command, String> {
    let Some(data_dir) = HOST_DATA.get().filter(|_| cfg!(target_os = "linux")) else {
        return Ok(command);
    };
    if !crate::agent::sandbox::enabled() {
        return Ok(command);
    }
    let Some(policy) = policy(adapter, root, &super::ProcessEnv, data_dir, &std::env::temp_dir()) else {
        return Ok(command);
    };
    if !Path::new(BWRAP).exists() {
        return Err(format!(
            "{} runs sandboxed on this machine, and bubblewrap is missing. Install it (`sudo apt install bubblewrap`; Prepare this server does this), then retry.",
            adapter.label()
        ));
    }
    Ok(wrapped(&command, &policy))
}

/// A new command that starts `command`'s program, arguments, environment
/// and folder behind `policy`.
fn wrapped(command: &Command, policy: &Sandbox) -> Command {
    let inner = command.as_std();
    let mut out = Command::new(BWRAP);
    out.args(policy.bwrap_args());
    if let Some(dir) = inner.get_current_dir() {
        out.current_dir(dir).arg("--chdir").arg(dir);
    }
    out.arg("--").arg(inner.get_program()).args(inner.get_args());
    for (key, value) in inner.get_envs() {
        match value {
            Some(value) => out.env(key, value),
            None => out.env_remove(key),
        };
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::delegate::home::MapEnv;

    fn lookup(id: &str) -> &'static dyn Delegate {
        crate::delegate::lookup(id).unwrap()
    }

    #[test]
    fn claude_code_keeps_its_own_state_and_login_but_not_another_cli_s() {
        let home = PathBuf::from("/home/k");
        let env = MapEnv::with_home(&home);
        let root = home.join("work/repo");
        let policy = policy(lookup("claude-code"), &root, &env, &home.join(".klide/run-host"), Path::new("/tmp")).unwrap();
        assert!(policy.network, "the CLI has to reach its model");
        for open in [root.clone(), home.join(".claude"), home.join(".claude.json")] {
            assert!(policy.writable.contains(&open), "{open:?} writable");
        }
        assert!(!policy.writable.contains(&home), "not the whole home");
        assert!(!policy.private_reads.contains(&home.join(".claude/.credentials.json")), "its own login stays readable");
        for closed in [
            home.join(".codex/auth.json"),
            home.join(".ssh"),
            home.join(".klide/run-host/ptyd.token"),
            home.join(".klide/run-host/companion"),
            home.join(".klide/github/tokens"),
        ] {
            assert!(policy.private_reads.contains(&closed), "{closed:?} closed");
        }
    }

    #[test]
    fn a_moved_claude_home_keeps_its_identity_file_inside_it() {
        let home = PathBuf::from("/home/k");
        let moved = PathBuf::from("/data/claude");
        let env = MapEnv::with_home(&home).set("CLAUDE_CONFIG_DIR", &moved);
        let policy = policy(lookup("claude-code"), Path::new("/w"), &env, Path::new("/d"), Path::new("/tmp")).unwrap();
        assert!(policy.writable.contains(&moved));
        assert!(!policy.writable.contains(&home.join(".claude.json")));
    }

    /// A CLI is contained only once its state folders are known; the others
    /// run as they did until each is checked live.
    #[test]
    fn a_cli_not_yet_checked_runs_as_before() {
        let env = MapEnv::with_home(Path::new("/home/k"));
        assert!(policy(lookup("codex"), Path::new("/w"), &env, Path::new("/d"), Path::new("/tmp")).is_none());
    }

    #[test]
    fn the_wrapped_command_keeps_program_arguments_folder_and_environment() {
        let mut command = Command::new("claude");
        command.current_dir("/w").args(["-p", "--model", "x"]).env("GH_TOKEN", "t").env_remove("SECRET");
        let wrapped = wrapped(&command, &Sandbox { network: true, ..Default::default() });
        let std = wrapped.as_std();
        assert_eq!(std.get_program(), BWRAP);
        let args: Vec<String> = std.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        let tail = args.iter().position(|a| a == "--").unwrap();
        assert_eq!(&args[tail..], ["--", "claude", "-p", "--model", "x"]);
        assert_eq!(&args[tail - 2..tail], ["--chdir", "/w"]);
        assert_eq!(std.get_current_dir(), Some(Path::new("/w")));
        let envs: Vec<_> = std.get_envs().collect();
        assert!(envs.contains(&(std::ffi::OsStr::new("GH_TOKEN"), Some(std::ffi::OsStr::new("t")))));
        assert!(envs.contains(&(std::ffi::OsStr::new("SECRET"), None)));
    }

    /// Not a host: nothing changes, whatever the CLI.
    #[test]
    fn outside_a_run_host_nothing_is_wrapped() {
        if HOST_DATA.get().is_some() {
            return;
        }
        let command = contain(Command::new("claude"), lookup("claude-code"), Path::new("/w")).unwrap();
        assert_eq!(command.as_std().get_program(), "claude");
    }
}
