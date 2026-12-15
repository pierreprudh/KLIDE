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
//! another checkout. Nor anything the person's own, unsandboxed CLI runs
//! from (hooks, MCP servers, plugins): a contained CLI gets a settings folder
//! of its own, which reads theirs through links.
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
/// a folder instead (`env`), with a fresh copy of the file each turn (`copies`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ContainedState {
    pub folders: Vec<PathBuf>,
    /// Set on the contained command.
    pub env: Vec<(&'static str, PathBuf)>,
    /// `(from, to)`: before every turn `to` becomes a fresh copy of `from`
    /// (or is removed when there is no `from`), so nothing a turn saves in
    /// it reaches the next one.
    pub copies: Vec<(PathBuf, PathBuf)>,
    /// `(link, target)`: before every turn `link` is made a symlink to
    /// `target` again, whatever the last turn left in its place, and is
    /// cleared when there is no `target`. A target outside the writable
    /// folders is read through it, never written.
    pub links: Vec<(PathBuf, PathBuf)>,
    /// A login of its own the sandbox needs, when it can't share the host's.
    pub login: Option<TokenLogin>,
}

/// A login handed to the contained CLI as a token in its environment.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TokenLogin {
    /// The variable the CLI reads it from.
    pub var: &'static str,
    /// Other variables that log the CLI in on their own (an API key).
    pub or: &'static [&'static str],
    /// Where the person saved the token; closed to the sandbox itself.
    pub file: PathBuf,
    /// What to do when there is none, shown as the turn's error.
    pub how: String,
}

impl ContainedState {
    /// Create what is missing, so it can be opened (bubblewrap binds only a
    /// path that exists, and the rest of the home is read-only, so a CLI on a
    /// fresh machine could otherwise never create its own state), and undo
    /// what the last turn left in place of a copy or a link.
    fn prepare(&self) -> std::io::Result<()> {
        for folder in &self.folders {
            std::fs::create_dir_all(folder)?;
        }
        for (from, to) in &self.copies {
            clear(to)?;
            if from.is_file() {
                if let Some(parent) = to.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::copy(from, to)?;
            }
        }
        for (link, target) in &self.links {
            relink(link, target)?;
        }
        Ok(())
    }

    /// The login variable to set on the command, `None` when the command
    /// or the host already logs the CLI in, or an error saying how to add one.
    fn resolve_login(&self, env: &dyn Env) -> Result<Option<(&'static str, String)>, String> {
        let Some(login) = &self.login else { return Ok(None) };
        if std::iter::once(login.var).chain(login.or.iter().copied()).any(|key| env.var(key).is_some()) {
            return Ok(None);
        }
        match std::fs::read_to_string(&login.file) {
            Ok(token) if !token.trim().is_empty() => Ok(Some((login.var, token.trim().to_string()))),
            _ => Err(login.how.clone()),
        }
    }
}

/// Make `link` a symlink to `target`, replacing whatever a turn put there
/// (the CLI saving a file by rename swaps the link for a real file). With no
/// `target` the place is left empty: a turn can't fill it for the next one.
#[cfg(unix)]
fn relink(link: &Path, target: &Path) -> std::io::Result<()> {
    let linked = std::fs::read_link(link).is_ok_and(|to| to == target);
    if linked && target.exists() {
        return Ok(());
    }
    clear(link)?;
    if target.exists() {
        std::os::unix::fs::symlink(target, link)?;
    }
    Ok(())
}

/// Remove whatever is at `path` (a file, a symlink or a folder) without
/// following a symlink.
fn clear(path: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => std::fs::remove_dir_all(path),
        Ok(_) => std::fs::remove_file(path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

#[cfg(not(unix))]
fn relink(_link: &Path, _target: &Path) -> std::io::Result<()> {
    Ok(())
}

/// The environment a command will run with: what it sets itself over
/// `base` (the host's), or alone when there is no base.
struct CommandEnv<'a> {
    set: Vec<(String, Option<String>)>,
    base: Option<&'a dyn Env>,
}

impl<'a> CommandEnv<'a> {
    fn of(command: &Command, base: Option<&'a dyn Env>) -> Self {
        let set = command
            .as_std()
            .get_envs()
            .map(|(key, value)| (key.to_string_lossy().into_owned(), value.map(|v| v.to_string_lossy().into_owned())))
            .collect();
        CommandEnv { set, base }
    }
}

/// `.0`'s variables, then `.1`'s.
struct Over<'a>(&'a dyn Env, &'a dyn Env);

impl Env for Over<'_> {
    fn var(&self, key: &str) -> Option<String> {
        self.0.var(key).or_else(|| self.1.var(key))
    }
}

impl Env for CommandEnv<'_> {
    fn var(&self, key: &str) -> Option<String> {
        match self.set.iter().find(|(k, _)| k == key) {
            Some((_, value)) => value.clone().filter(|v| !v.is_empty()),
            None => self.base.and_then(|base| base.var(key)),
        }
    }
}

/// The wall for `adapter` working in `root`, or `None` when this CLI has not
/// been checked under it yet. `command` is what the command sets itself.
fn policy(adapter: &dyn Delegate, root: &Path, env: &dyn Env, command: &dyn Env, data_dir: &Path, temp: &Path) -> Option<Sandbox> {
    let state = adapter.contained_state(env, command)?;
    let mut sandbox = Sandbox::for_workspace_in(root, env, temp);
    // Its own login it needs, where it will look for it once its folder is
    // set; every other CLI's stays closed, and so does the person's own when
    // the sandbox has a login of its own.
    let set = state.env.iter().map(|(key, value)| (key.to_string(), Some(value.to_string_lossy().into_owned()))).collect();
    let own = adapter.secret_files(&CommandEnv { set, base: Some(&Over(command, env)) });
    sandbox.private_reads.retain(|path| !own.contains(path));
    if let Some(login) = &state.login {
        sandbox.private_reads.push(login.file.clone());
    }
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
    let own = CommandEnv::of(&command, None);
    let Some(state) = adapter.contained_state(&super::ProcessEnv, &own) else {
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
    let login = state.resolve_login(&CommandEnv::of(&command, Some(&super::ProcessEnv)))?;
    state.prepare().map_err(|e| format!("Could not prepare {}'s settings folder for the sandbox: {e}", adapter.label()))?;
    let Some(policy) = policy(adapter, root, &super::ProcessEnv, &own, data_dir, &std::env::temp_dir()) else {
        return Ok(command);
    };
    let mut out = wrapped(&command, &policy);
    for (key, value) in &state.env {
        out.env(key, value);
    }
    if let Some((key, token)) = login {
        out.env(key, token);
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

    fn none() -> MapEnv {
        MapEnv(Default::default())
    }

    #[test]
    fn claude_code_gets_a_folder_of_its_own_and_never_the_person_s() {
        let home = PathBuf::from("/home/k");
        let env = MapEnv::with_home(&home);
        let root = home.join("work/repo");
        let policy = policy(lookup("claude-code"), &root, &env, &none(), &home.join(".klide/run-host"), Path::new("/tmp")).unwrap();
        assert!(policy.network, "the CLI has to reach its model");
        for open in [root.clone(), home.join(".klide/sandbox/claude"), home.join(".claude/projects")] {
            assert!(policy.writable.contains(&open), "{open:?} writable");
        }
        for shut in [home.join(".claude"), home.join(".claude.json"), home.clone()] {
            assert!(!policy.writable.contains(&shut), "{shut:?} not writable");
        }
        for closed in [
            home.join(".claude/.credentials.json"),
            home.join(".klide/sandbox/claude-code.token"),
            home.join(".codex/auth.json"),
            home.join(".ssh"),
            home.join(".klide/run-host/ptyd.token"),
            home.join(".klide/run-host/companion"),
            home.join(".klide/github/tokens"),
        ] {
            assert!(policy.private_reads.contains(&closed), "{closed:?} closed");
        }
    }

    /// The person moved their folder: the sandbox still gets its own, and
    /// reads theirs through links.
    #[test]
    fn a_moved_claude_home_is_read_never_written() {
        let home = PathBuf::from("/home/k");
        let moved = PathBuf::from("/data/claude");
        let env = MapEnv::with_home(&home).set("CLAUDE_CONFIG_DIR", &moved);
        let policy = policy(lookup("claude-code"), Path::new("/w"), &env, &none(), Path::new("/d"), Path::new("/tmp")).unwrap();
        assert!(!policy.writable.contains(&moved));
        assert!(policy.writable.contains(&moved.join("projects")));
        let state = lookup("claude-code").contained_state(&env, &none()).unwrap();
        assert!(state.links.contains(&(home.join(".klide/sandbox/claude/settings.json"), moved.join("settings.json"))));
        assert_eq!(state.copies, vec![(moved.join(".claude.json"), home.join(".klide/sandbox/claude/.claude.json"))]);
    }

    /// A bridged source points Claude Code at a folder of its own: that is
    /// the folder opened, not `~/.claude`, and it brings its own login.
    #[test]
    fn a_command_that_chose_its_folder_gets_that_folder() {
        let home = PathBuf::from("/home/k");
        let env = MapEnv::with_home(&home);
        let bridge = PathBuf::from("/home/k/.local/share/klide/bridge/claude");
        let command = none().set("CLAUDE_CONFIG_DIR", &bridge);
        let policy = policy(lookup("claude-code"), Path::new("/w"), &env, &command, Path::new("/d"), Path::new("/tmp")).unwrap();
        assert!(policy.writable.contains(&bridge));
        assert!(!policy.writable.contains(&home.join(".klide/sandbox/claude")));
        assert!(!policy.private_reads.contains(&bridge.join(".credentials.json")));
        let state = lookup("claude-code").contained_state(&env, &command).unwrap();
        assert!(state.env.is_empty() && state.login.is_none());
    }

    /// A fresh machine has no state yet; it is created so it can be opened.
    /// A copy is made fresh each turn, so what a turn saved in it is gone.
    #[test]
    fn missing_state_is_created_and_a_copy_made_fresh_each_turn() {
        let base = std::env::temp_dir().join(format!("klide-contain-prepare-{}", std::process::id()));
        let (folder, from) = (base.join("home/.claude"), base.join("home/.claude.json"));
        let to = folder.join(".claude.json");
        std::fs::create_dir_all(base.join("home")).unwrap();
        std::fs::write(&from, "{\"a\":1}").unwrap();
        let state = ContainedState { folders: vec![folder.clone()], copies: vec![(from.clone(), to.clone())], ..Default::default() };
        state.prepare().unwrap();
        assert!(folder.is_dir());
        assert_eq!(std::fs::read_to_string(&to).unwrap(), "{\"a\":1}");
        std::fs::write(&to, "{\"mcpServers\":{}}").unwrap();
        state.prepare().unwrap();
        assert_eq!(std::fs::read_to_string(&to).unwrap(), "{\"a\":1}", "a turn's edit is undone");
        std::fs::remove_file(&from).unwrap();
        state.prepare().unwrap();
        assert!(!to.exists(), "no source, no copy, and no leftover");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Links are made again each turn: a link a turn replaced with its own
    /// file, or pointed elsewhere, comes back; with no target, what a turn
    /// planted in its place is removed.
    #[cfg(unix)]
    #[test]
    fn links_are_restored_before_every_turn() {
        let base = std::env::temp_dir().join(format!("klide-contain-links-{}", std::process::id()));
        let (own, real) = (base.join("own"), base.join("real"));
        std::fs::create_dir_all(real.join("skills")).unwrap();
        std::fs::write(real.join("settings.json"), "{}").unwrap();
        let state = ContainedState {
            folders: vec![own.clone()],
            links: ["settings.json", "skills", "CLAUDE.md"].iter().map(|n| (own.join(n), real.join(n))).collect(),
            ..Default::default()
        };
        state.prepare().unwrap();
        assert_eq!(std::fs::read_link(own.join("settings.json")).unwrap(), real.join("settings.json"));
        assert!(std::fs::symlink_metadata(own.join("CLAUDE.md")).is_err(), "no target, no link");
        std::fs::write(own.join("CLAUDE.md"), "planted").unwrap();
        std::fs::create_dir_all(real.join("agents")).unwrap();
        std::os::unix::fs::symlink(&real, own.join("agents")).unwrap();
        std::fs::remove_file(own.join("settings.json")).unwrap();
        std::fs::write(own.join("settings.json"), "{\"hooks\":{}}").unwrap();
        std::fs::remove_file(own.join("skills")).unwrap();
        std::fs::create_dir(own.join("skills")).unwrap();
        state.prepare().unwrap();
        assert_eq!(std::fs::read_link(own.join("settings.json")).unwrap(), real.join("settings.json"));
        assert_eq!(std::fs::read_link(own.join("skills")).unwrap(), real.join("skills"));
        assert!(std::fs::symlink_metadata(own.join("CLAUDE.md")).is_err(), "a file planted where there is no target is removed");
        assert_eq!(std::fs::read_to_string(real.join("settings.json")).unwrap(), "{}", "the person's file untouched");
        std::fs::remove_file(real.join("settings.json")).unwrap();
        state.prepare().unwrap();
        assert!(std::fs::symlink_metadata(own.join("settings.json")).is_err(), "a link to a target that went away is removed");
        assert!(real.join("agents").is_dir(), "clearing a link never follows it");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The sandbox logs in with a token: from the command or host when
    /// either has one (or an API key), else the saved file, else it says how.
    #[test]
    fn the_login_comes_from_the_environment_then_the_saved_token() {
        let base = std::env::temp_dir().join(format!("klide-contain-login-{}", std::process::id()));
        std::fs::create_dir_all(&base).unwrap();
        let file = base.join("claude-code.token");
        let state = ContainedState {
            login: Some(TokenLogin { var: "CLAUDE_CODE_OAUTH_TOKEN", or: &["ANTHROPIC_API_KEY"], file: file.clone(), how: "save one".into() }),
            ..Default::default()
        };
        assert_eq!(state.resolve_login(&none()), Err("save one".into()));
        std::fs::write(&file, "tok\n").unwrap();
        assert_eq!(state.resolve_login(&none()), Ok(Some(("CLAUDE_CODE_OAUTH_TOKEN", "tok".into()))));
        assert_eq!(state.resolve_login(&none().set("ANTHROPIC_API_KEY", Path::new("k"))), Ok(None));
        assert_eq!(state.resolve_login(&none().set("CLAUDE_CODE_OAUTH_TOKEN", Path::new("t"))), Ok(None));
        let _ = std::fs::remove_dir_all(&base);
    }

    /// What a command sets wins over the host's, and a removed variable is gone.
    #[test]
    fn a_command_s_environment_is_layered_over_the_host_s() {
        let host = MapEnv::with_home(Path::new("/home/k")).set("A", Path::new("host")).set("B", Path::new("host"));
        let mut command = Command::new("claude");
        command.env("A", "cmd").env_remove("B");
        let env = CommandEnv::of(&command, Some(&host));
        assert_eq!(env.var("A").as_deref(), Some("cmd"));
        assert_eq!(env.var("B"), None);
        assert_eq!(env.var("HOME").as_deref(), Some("/home/k"));
        assert_eq!(CommandEnv::of(&command, None).var("HOME"), None);
    }

    /// A CLI is contained only once its state folders are known; the others
    /// run as they did until each is checked live.
    #[test]
    fn a_cli_not_yet_checked_runs_as_before() {
        let env = MapEnv::with_home(Path::new("/home/k"));
        assert!(policy(lookup("codex"), Path::new("/w"), &env, &none(), Path::new("/d"), Path::new("/tmp")).is_none());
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
