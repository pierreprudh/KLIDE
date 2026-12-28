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
/// a folder instead (`env`) holding a copy of the file (`copies`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ContainedState {
    pub folders: Vec<PathBuf>,
    /// A folder this turn alone uses, made empty before it starts: nothing an
    /// earlier turn saved reaches it, and two turns running at once never
    /// share one. Its siblings no running process uses are removed.
    pub turn_folder: Option<PathBuf>,
    /// Set on the contained command.
    pub env: Vec<(&'static str, PathBuf)>,
    /// `(from, to)`: `to` is made a copy of `from`, when there is a `from`.
    pub copies: Vec<(PathBuf, PathBuf)>,
    /// `(link, target)`: `link` is made a symlink to `target`, when there is
    /// a `target`. A target outside the writable folders is read through
    /// it, never written.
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
    /// Create what is missing, so it can be opened: bubblewrap binds only a
    /// path that exists, and the rest of the home is read-only, so a CLI on a
    /// fresh machine could otherwise never create its own state. The turn's
    /// own folder starts empty, then gets its copies and links.
    fn prepare(&self) -> std::io::Result<()> {
        if let Some(turn) = &self.turn_folder {
            sweep(turn, std::time::Duration::from_secs(3600), &in_use());
            clear(turn)?;
            std::fs::create_dir_all(turn)?;
        }
        for folder in &self.folders {
            std::fs::create_dir_all(folder)?;
        }
        for (from, to) in self.copies.iter().filter(|(from, _)| from.is_file()) {
            if let Some(parent) = to.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::copy(from, to)?;
        }
        for (link, target) in self.links.iter().filter(|(_, target)| target.exists()) {
            link_to(link, target)?;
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
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("Could not read the saved token {}: {e}", login.file.display())),
            _ => Err(login.how.clone()),
        }
    }
}

#[cfg(unix)]
fn link_to(link: &Path, target: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(not(unix))]
fn link_to(_link: &Path, _target: &Path) -> std::io::Result<()> {
    Ok(())
}

/// A folder of its own for this turn, under `base`: the time it started and
/// a counter, so two turns never get the same one.
pub(super) fn turn_folder(base: &Path) -> PathBuf {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let started = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    base.join(format!("{started}-{}-{n}", std::process::id()))
}

/// Remove the folders beside `turn` that no running process was given
/// (`live`) and that are older than `age`: the age covers a turn whose
/// folder is made and whose CLI hasn't started yet.
fn sweep(turn: &Path, age: std::time::Duration, live: &std::collections::HashSet<PathBuf>) {
    let Some(Ok(entries)) = turn.parent().map(std::fs::read_dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let old = entry.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|e| e > age);
        if old && path != turn && !live.contains(&path) {
            let _ = clear(&path);
        }
    }
}

/// The config folders running processes were started with: each contained
/// turn's bubblewrap (and the CLI inside it) carries its folder as
/// `CLAUDE_CONFIG_DIR`, readable in `/proc/<pid>/environ` for our own user.
fn in_use() -> std::collections::HashSet<PathBuf> {
    let mut live = std::collections::HashSet::new();
    let Ok(procs) = std::fs::read_dir("/proc") else { return live };
    for entry in procs.flatten() {
        let Ok(environ) = std::fs::read(entry.path().join("environ")) else { continue };
        for var in environ.split(|b| *b == 0) {
            if let Some(dir) = var.strip_prefix(b"CLAUDE_CONFIG_DIR=") {
                live.insert(PathBuf::from(String::from_utf8_lossy(dir).into_owned()));
            }
        }
    }
    live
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

/// A variable the command sets, even to empty, or removes hides the base's:
/// the CLI sees exactly that. Empty reads as unset, as `ProcessEnv` does.
impl Env for CommandEnv<'_> {
    fn var(&self, key: &str) -> Option<String> {
        match self.set.iter().find(|(k, _)| k == key) {
            Some((_, value)) => value.clone().filter(|v| !v.is_empty()),
            None => self.base.and_then(|base| base.var(key)),
        }
    }
}

/// Every folder a Klide host on this machine may keep its control token in.
/// A machine runs several: the conversation host in `~/.klide/run-host`, the
/// scheduled clock given `~/.klide` and keeping its own in `scheduled-host`.
/// Any one token opens a shell, so a CLI must see none, whichever host
/// started it.
fn host_dirs(data_dir: &Path) -> Vec<PathBuf> {
    let base = match data_dir.file_name().and_then(|name| name.to_str()) {
        Some("run-host" | "chat-host" | "scheduled-host") => data_dir.parent().unwrap_or(data_dir),
        _ => data_dir,
    };
    let mut dirs: Vec<PathBuf> = [data_dir, base, &base.join("run-host")]
        .into_iter().flat_map(crate::pty_client::chat_host_dirs).collect();
    dirs.sort();
    dirs.dedup();
    dirs
}

/// The wall for `adapter` working in `root`, with the state it opens, or
/// `None` when this CLI has not been checked under it yet. `command` is what
/// the command sets itself.
fn policy(adapter: &dyn Delegate, root: &Path, env: &dyn Env, command: &dyn Env, data_dir: &Path, temp: &Path) -> Option<(Sandbox, ContainedState)> {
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
    sandbox.writable.extend(state.folders.iter().chain(&state.turn_folder).cloned());
    for host in host_dirs(data_dir) {
        sandbox.private_reads.push(crate::pty_daemon::token_path(&host));
        sandbox.private_reads.push(host.join("companion"));
    }
    if let Some(home) = home_dir(env) {
        sandbox.private_reads.push(home.join(".klide/github/tokens"));
    }
    sandbox.network = true;
    Some((sandbox, state))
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
    let Some((policy, state)) = policy(adapter, root, &super::ProcessEnv, &own, data_dir, &std::env::temp_dir()) else {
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
        let (policy, state) = policy(lookup("claude-code"), &root, &env, &none(), &home.join(".klide/run-host"), Path::new("/tmp")).unwrap();
        let turn = state.turn_folder.clone().unwrap();
        assert!(turn.starts_with(home.join(".klide/sandbox/claude")) && turn != home.join(".klide/sandbox/claude"), "a folder per turn");
        assert_eq!(state.env, vec![("CLAUDE_CONFIG_DIR", turn.clone())]);
        assert!(policy.network, "the CLI has to reach its model");
        for open in [root.clone(), turn.clone(), home.join(".claude/projects")] {
            assert!(policy.writable.contains(&open), "{open:?} writable");
        }
        for shut in [home.join(".claude"), home.join(".claude.json"), home.join(".klide/sandbox/claude"), home.clone()] {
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

    /// The scheduled clock is given `~/.klide`, the conversation host
    /// `~/.klide/run-host`: each hides its own token and the other's.
    #[test]
    fn no_host_leaves_another_host_s_token_readable() {
        let home = PathBuf::from("/home/k");
        let env = MapEnv::with_home(&home);
        for data_dir in [".klide", ".klide/run-host", ".klide/scheduled-host"] {
            let (policy, _) = policy(lookup("claude-code"), &home.join("repo"), &env, &none(), &home.join(data_dir), Path::new("/tmp")).unwrap();
            for host in [".klide", ".klide/run-host", ".klide/scheduled-host", ".klide/chat-host", ".klide/run-host/chat-host"] {
                for closed in ["ptyd.token", "companion"] {
                    let closed = home.join(host).join(closed);
                    assert!(policy.private_reads.contains(&closed), "{closed:?} closed from {data_dir}");
                }
            }
        }
    }

    /// The person moved their folder: the sandbox still gets its own, and
    /// reads theirs through links.
    #[test]
    fn a_moved_claude_home_is_read_never_written() {
        let home = PathBuf::from("/home/k");
        let moved = PathBuf::from("/data/claude");
        let env = MapEnv::with_home(&home).set("CLAUDE_CONFIG_DIR", &moved);
        let (policy, state) = policy(lookup("claude-code"), Path::new("/w"), &env, &none(), Path::new("/d"), Path::new("/tmp")).unwrap();
        assert!(!policy.writable.contains(&moved));
        assert!(policy.writable.contains(&moved.join("projects")));
        let turn = state.turn_folder.unwrap();
        assert!(state.links.contains(&(turn.join("settings.json"), moved.join("settings.json"))));
        assert_eq!(state.copies, vec![(moved.join(".claude.json"), turn.join(".claude.json"))]);
    }

    /// A bridged source points Claude Code at a folder of its own: that is
    /// the folder opened, not `~/.claude`, and it brings its own login.
    #[test]
    fn a_command_that_chose_its_folder_gets_that_folder() {
        let home = PathBuf::from("/home/k");
        let env = MapEnv::with_home(&home);
        let bridge = PathBuf::from("/home/k/.local/share/klide/bridge/claude");
        let command = none().set("CLAUDE_CONFIG_DIR", &bridge);
        let (policy, _) = policy(lookup("claude-code"), Path::new("/w"), &env, &command, Path::new("/d"), Path::new("/tmp")).unwrap();
        assert!(policy.writable.contains(&bridge));
        assert!(!policy.writable.contains(&home.join(".klide/sandbox/claude")));
        assert!(!policy.private_reads.contains(&bridge.join(".credentials.json")));
        let state = lookup("claude-code").contained_state(&env, &command).unwrap();
        assert!(state.env.is_empty() && state.login.is_none());
    }

    /// Each turn starts from an empty folder of its own with fresh copies
    /// and links: what an earlier turn saved there (a hook in
    /// `settings.json`, a plugin) never reaches it, a missing source leaves
    /// nothing behind, and two turns get two folders.
    #[cfg(unix)]
    #[test]
    fn each_turn_starts_from_an_empty_folder_of_its_own() {
        let base = std::env::temp_dir().join(format!("klide-contain-turn-{}", std::process::id()));
        let (real, turns) = (base.join("real"), base.join("sandbox"));
        std::fs::create_dir_all(real.join("skills")).unwrap();
        std::fs::write(real.join("settings.json"), "{}").unwrap();
        std::fs::write(base.join(".claude.json"), "{\"a\":1}").unwrap();
        let state_in = |turn: PathBuf| ContainedState {
            copies: vec![(base.join(".claude.json"), turn.join(".claude.json"))],
            links: ["settings.json", "skills", "CLAUDE.md"].iter().map(|n| (turn.join(n), real.join(n))).collect(),
            turn_folder: Some(turn),
            ..Default::default()
        };
        let (first, second) = (turn_folder(&turns), turn_folder(&turns));
        assert_ne!(first, second, "two turns, two folders");
        let state = state_in(first.clone());
        state.prepare().unwrap();
        assert_eq!(std::fs::read_link(first.join("settings.json")).unwrap(), real.join("settings.json"));
        assert_eq!(std::fs::read_to_string(first.join(".claude.json")).unwrap(), "{\"a\":1}");
        assert!(std::fs::symlink_metadata(first.join("CLAUDE.md")).is_err(), "no target, no link");
        // The turn plants what it can in its own folder.
        std::fs::remove_file(first.join("settings.json")).unwrap();
        std::fs::write(first.join("settings.json"), "{\"hooks\":{}}").unwrap();
        std::fs::create_dir_all(first.join("plugins")).unwrap();
        std::fs::write(first.join("CLAUDE.md"), "planted").unwrap();
        state_in(second.clone()).prepare().unwrap();
        assert_eq!(std::fs::read_link(second.join("settings.json")).unwrap(), real.join("settings.json"));
        assert!(!second.join("plugins").exists() && std::fs::symlink_metadata(second.join("CLAUDE.md")).is_err(), "nothing carried over");
        assert!(first.join("plugins").exists(), "a turn still running keeps its folder");
        // The same folder made again (a restarted host) starts empty too.
        state.prepare().unwrap();
        assert!(!first.join("plugins").exists());
        assert_eq!(std::fs::read_to_string(real.join("settings.json")).unwrap(), "{}", "the person's file untouched");
        assert!(real.join("skills").is_dir(), "clearing a link never follows it");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Folders of turns long finished are removed; a recent one, and an old
    /// one a running turn still uses, stay.
    #[test]
    fn old_turn_folders_are_swept_unless_in_use() {
        let base = std::env::temp_dir().join(format!("klide-contain-sweep-{}", std::process::id()));
        let (old, live, recent, turn) = (base.join("old"), base.join("live"), base.join("recent"), base.join("turn"));
        for dir in [&old, &live, &recent, &turn] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let day = std::time::Duration::from_secs(24 * 60 * 60);
        for dir in [&old, &live, &turn] {
            std::fs::File::open(dir).unwrap().set_modified(std::time::SystemTime::now() - 2 * day).unwrap();
        }
        sweep(&turn, day, &[live.clone()].into_iter().collect());
        assert!(!old.exists(), "finished long ago");
        assert!(live.exists() && recent.exists() && turn.exists());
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
