//! On a Linux Run host, the Delegate CLIs the host itself starts run inside
//! bubblewrap: a conversation's turns (stdout or a CLI's own server, Hermes
//! over ACP), which is how a machine runs work from the app, the companion and
//! the night shift.
//!
//! A CLI runs its own tools (shell, edits) where Klide can't wrap each
//! command, so the host wraps the CLI itself and everything it starts
//! inherits the wall: the same one the command sandbox draws
//! (`agent/sandbox.rs`), with the network left on (the CLI has to reach its
//! model) and the CLI's own state folders opened.
//!
//! **Not covered yet:** an interactive Claude Code terminal on a machine,
//! which starts over SSH in tmux (`pty_spawn::remote_spawn_spec`), outside
//! the host. Nor the `--version` probe before a server turn
//! (`chat_server.rs`): it takes no prompt and does no work.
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
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn mark_host(data_dir: &Path) {
    let _ = HOST_DATA.set(data_dir.to_path_buf());
}

/// What a contained CLI writes as it works, opened writable for it.
///
/// Folders only, never a single file: a CLI saves a file by writing a temp
/// beside it and renaming it over, and inside the sandbox a bound file's
/// folder is read-only and the file itself a mount point, so that save fails
/// (checked on Ubuntu 26.04: Claude Code's `~/.claude.json` silently stopped
/// saving). A CLI whose state file sits in the home directory is pointed at
/// a folder instead (`env`), starting from a copy of the file (`seeds`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ContainedState {
    pub folders: Vec<PathBuf>,
    /// Set on the contained command, unless the command already sets it.
    pub env: Vec<(&'static str, PathBuf)>,
    /// `(from, to)`: `to` starts as a copy of `from` when it doesn't exist.
    pub seeds: Vec<(PathBuf, PathBuf)>,
}

impl ContainedState {
    /// Create what is missing, so it can be opened: bubblewrap binds only a
    /// path that exists, and the rest of the home is read-only, so a CLI on a
    /// fresh machine could otherwise never create its own state.
    fn prepare(&self) -> std::io::Result<()> {
        for folder in &self.folders {
            std::fs::create_dir_all(folder)?;
        }
        for (from, to) in self.seeds.iter().filter(|(from, to)| from.is_file() && !to.exists()) {
            if let Some(parent) = to.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::copy(from, to)?;
        }
        Ok(())
    }
}

/// The wall for `adapter` working in `root`, or `None` when this CLI has not
/// been checked under it yet.
pub(super) fn policy(adapter: &dyn Delegate, root: &Path, env: &dyn Env, data_dir: &Path, temp: &Path) -> Option<Sandbox> {
    let state = adapter.contained_state(env)?;
    let mut sandbox = Sandbox::for_workspace_in(root, env, temp);
    // Its own login it needs; every other CLI's stays closed.
    let own = adapter.secret_files(env);
    sandbox.private_reads.retain(|path| !own.contains(path));
    sandbox.writable.extend(state.folders);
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
    let Some(state) = adapter.contained_state(&super::ProcessEnv) else {
        return Ok(command);
    };
    state.prepare().map_err(|e| format!("Could not prepare {}'s settings folder for the sandbox: {e}", adapter.label()))?;
    let Some(policy) = policy(adapter, root, &super::ProcessEnv, data_dir, &std::env::temp_dir()) else {
        return Ok(command);
    };
    if !Path::new(BWRAP).exists() {
        return Err(format!(
            "{} runs sandboxed on this machine, and bubblewrap is missing. Install it (`sudo apt install bubblewrap`; Prepare this server does this), then retry.",
            adapter.label()
        ));
    }
    if let Err(why) = bwrap_starts() {
        return Err(format!(
            "{} runs sandboxed on this machine, and the sandbox can't start: {why}. On Ubuntu 24.04, AppArmor has to allow bubblewrap; run Prepare this server again, then retry.",
            adapter.label()
        ));
    }
    let mut out = wrapped(&command, &policy);
    let set: Vec<_> = command.as_std().get_envs().map(|(key, _)| key.to_owned()).collect();
    for (key, value) in &state.env {
        if !set.iter().any(|k| k == std::ffi::OsStr::new(key)) {
            out.env(key, value);
        }
    }
    Ok(out)
}

/// Whether bubblewrap can create its namespaces here. Without it a refused
/// sandbox would surface as the CLI's own failure, `bwrap: setting up uid
/// map: Permission denied`. A success is remembered for the host's life; a
/// refusal is asked again next turn, so fixing AppArmor needs no restart.
fn bwrap_starts() -> Result<(), String> {
    static STARTS: OnceLock<()> = OnceLock::new();
    if STARTS.get().is_some() {
        return Ok(());
    }
    let output = std::process::Command::new(BWRAP)
        .args(["--ro-bind", "/", "/", "--", "/bin/true"])
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    let _ = STARTS.set(());
    Ok(())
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
        for open in [root.clone(), home.join(".claude")] {
            assert!(policy.writable.contains(&open), "{open:?} writable");
        }
        assert!(!policy.writable.contains(&home.join(".claude.json")), "never a single-file bind");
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

    /// A fresh machine has no state yet; it is created so it can be opened.
    /// A seed is copied once and never over what the CLI saved since.
    #[test]
    fn missing_state_is_created_and_a_seed_copied_once() {
        let base = std::env::temp_dir().join(format!("klide-contain-prepare-{}", std::process::id()));
        let (folder, from) = (base.join("home/.claude"), base.join("home/.claude.json"));
        let to = folder.join(".claude.json");
        std::fs::create_dir_all(base.join("home")).unwrap();
        std::fs::write(&from, "{\"a\":1}").unwrap();
        let state = ContainedState { folders: vec![folder.clone()], seeds: vec![(from.clone(), to.clone())], ..Default::default() };
        state.prepare().unwrap();
        assert!(folder.is_dir());
        assert_eq!(std::fs::read_to_string(&to).unwrap(), "{\"a\":1}");
        std::fs::write(&to, "{\"a\":2}").unwrap();
        state.prepare().unwrap();
        assert_eq!(std::fs::read_to_string(&to).unwrap(), "{\"a\":2}", "what the CLI saved is kept");
        let missing = ContainedState { seeds: vec![(base.join("none"), base.join("out"))], ..Default::default() };
        missing.prepare().unwrap();
        assert!(!base.join("out").exists(), "no source, no copy");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Claude Code keeps its identity inside its folder when contained, and
    /// a command that already chose a folder (a bridged source) keeps it.
    #[test]
    fn claude_code_is_pointed_at_its_folder_unless_the_command_chose_one() {
        let home = PathBuf::from("/home/k");
        let state = lookup("claude-code").contained_state(&MapEnv::with_home(&home)).unwrap();
        assert_eq!(state.env, vec![("CLAUDE_CONFIG_DIR", home.join(".claude"))]);
        assert_eq!(state.seeds, vec![(home.join(".claude.json"), home.join(".claude/.claude.json"))]);
        let moved = lookup("claude-code").contained_state(&MapEnv::with_home(&home).set("CLAUDE_CONFIG_DIR", Path::new("/data/c"))).unwrap();
        assert!(moved.env.is_empty() && moved.seeds.is_empty(), "a moved folder already holds it");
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
