//! Machine connection: the one way the Mac reaches a Remote machine over SSH.
//!
//! Three things live here and nowhere else:
//!
//! 1. **The SSH option policy** ([`Mode`], [`ssh_args`]). Every `ssh`/`scp`
//!    invocation Klide makes, and the `GIT_SSH_COMMAND` its git transfers use,
//!    is built from it. A new call site picks a mode; it never spells options.
//! 2. **The target**: the host's OS and architecture, detected once per process
//!    and cached until something says the machine changed ([`forget`]).
//! 3. **The one-shot operations** behind the [`MachineConnection`] seam: run a
//!    script, run one with stdin, copy a file, address the checkout for git,
//!    and one request over the Run host wire. [`OpenSsh`] is the production
//!    adapter; [`Fake`] (tests only) answers without a network.
//!
//! The byte-level wire itself stays in `pty_transport` (its `Ssh` transport
//! builds its command from [`ssh_args`] too). The remote-to-GitHub
//! `GIT_SSH_COMMAND` of a scoped checkout (`machine_repository::ssh_command`)
//! is not ours: it runs on the machine, with its own deploy key, and must stay
//! byte-for-byte what checkouts already store.
//!
//! Everything here is blocking; callers run it inside `blocking::run`.
use crate::pty_wire::{Request, Response};
use crate::remote_platform::{HostOs, HostTarget};
use std::collections::HashMap;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::sync::{Mutex, OnceLock};

/* ---------------------------------------------------------------- policy */

/// Every call nobody watches. BatchMode: never stop at a password or
/// passphrase prompt. StrictHostKeyChecking=yes: never trust a new or changed
/// host key here — that happens once, in the Setup terminal ([`Mode::Setup`]).
/// ConnectTimeout and ServerAlive*: a dead link fails in seconds instead of
/// hanging a check, an install or a long git push.
pub(crate) const BATCH_OPTIONS: &[&str] = &[
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    "-o", "StrictHostKeyChecking=yes",
];

/// Added where the far side gets secrets or runs code Klide does not control
/// (key bundles over stdin, git's transport): this Mac's ssh-agent never
/// crosses, whatever `~/.ssh/config` says.
pub(crate) const NO_AGENT: &[&str] = &["-o", "ForwardAgent=no"];

/// How an `ssh` invocation talks to the person, if at all.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Mode {
    /// A script or the Run host wire: no TTY, no prompts.
    Batch,
    /// [`Mode::Batch`] that also refuses agent forwarding: stdin carries secrets.
    BatchNoAgent,
    /// The legacy Delegate tmux session: a TTY for the person's terminal, but
    /// the same no-prompt policy as [`Mode::Batch`]. The PTY may not be on
    /// screen yet, and a host reached here was already trusted by a check, so
    /// StrictHostKeyChecking=yes changes nothing for a known host.
    Attached,
    /// The Setup terminal, where a person watches: the one place a new host
    /// key may be confirmed (`ask`) and a key passphrase typed (and added to
    /// the agent). No BatchMode, no ServerAlive: it ends when they close it.
    Setup,
}

/// `ssh`'s arguments (without the program) for `remote` on `host`. Always
/// ends `-- host remote`, so even an unvalidated host can't be read as an
/// option.
pub(crate) fn ssh_args(mode: Mode, host: &str, remote: &str) -> Vec<String> {
    let mut args: Vec<&str> = Vec::new();
    match mode {
        Mode::Batch => { args.extend(BATCH_OPTIONS); args.push("-T"); }
        Mode::BatchNoAgent => { args.extend(BATCH_OPTIONS); args.extend(NO_AGENT); args.push("-T"); }
        Mode::Attached => { args.push("-t"); args.extend(BATCH_OPTIONS); }
        Mode::Setup => args.extend(["-tt", "-o", "StrictHostKeyChecking=ask", "-o", "AddKeysToAgent=yes", "-o", "ConnectTimeout=10"]),
    }
    args.extend(["--", host, remote]);
    args.into_iter().map(str::to_string).collect()
}

/// `scp`'s arguments: the batch policy, then `local` to `host:relative`
/// (relative to the remote user's home on every platform).
pub(crate) fn scp_args(local: &Path, host: &str, remote_relative: &str) -> Vec<std::ffi::OsString> {
    let mut args: Vec<std::ffi::OsString> = BATCH_OPTIONS.iter().map(Into::into).collect();
    args.push("--".into());
    args.push(local.into());
    args.push(format!("{}:{remote_relative}", scp_host(host)).into());
    args
}

/// The `GIT_SSH_COMMAND` for git transfers to and from a machine's checkout.
/// git hands it to a shell; every word is a plain token.
pub(crate) fn git_ssh_command() -> String {
    let mut words = vec!["ssh"];
    words.extend(BATCH_OPTIONS);
    words.extend(NO_AGENT);
    words.join(" ")
}

/// scp reads `host:path`, so an IPv6 address needs brackets.
pub(crate) fn scp_host(host: &str) -> String {
    let (user, address) = host
        .rsplit_once('@')
        .map_or((String::new(), host), |(u, h)| (format!("{u}@"), h));
    if address.contains(':') && !address.starts_with('[') {
        format!("{user}[{address}]")
    } else {
        host.to_string()
    }
}

/// The machine's checkout as a git URL over the same SSH alias.
pub(crate) fn checkout_url(host: &str, checkout: &str) -> Result<String, String> {
    crate::machines::validate_ssh_host(host)?;
    if checkout.chars().any(|c| c.is_whitespace() || c.is_control() || "'\"\\$`;#?".contains(c)) {
        return Err("Moving needs a checkout path without spaces or special characters".into());
    }
    match checkout.strip_prefix("~/") {
        Some(rest) => Ok(format!("ssh://{host}/~/{rest}")),
        None if checkout.starts_with('/') => Ok(format!("ssh://{host}{checkout}")),
        None => Err("The machine's checkout must be an absolute or ~/ path".into()),
    }
}

/* ------------------------------------------------------------------ seam */

/// Where git reaches a machine's checkout, and how.
pub(crate) struct GitRemote {
    pub url: String,
    /// `GIT_SSH_COMMAND`, when the URL goes over SSH.
    pub ssh_command: Option<String>,
}

impl GitRemote {
    pub(crate) fn apply(&self, command: &mut Command) {
        if let Some(ssh) = &self.ssh_command {
            command.env("GIT_SSH_COMMAND", ssh);
        }
    }
}

/// Everything the Mac does to a machine in one go. Hosts are validated by
/// the adapter, never trusted from the caller.
pub(crate) trait MachineConnection: Send + Sync {
    /// The host's OS and architecture (cached by [`OpenSsh`]).
    fn target(&self, host: &str) -> Result<HostTarget, String>;
    /// Run `script` with the login shell; `Err` holds stderr on failure.
    fn run(&self, host: &str, script: &str) -> Result<Output, String>;
    /// [`run`](Self::run) with `input` on stdin and no agent forwarding.
    fn run_input(&self, host: &str, script: &str, input: Vec<u8>) -> Result<Output, String>;
    /// Copy one local file to `remote_relative` under the remote home.
    fn copy_to(&self, host: &str, local: &Path, remote_relative: &str) -> Result<(), String>;
    /// The checkout as a git remote.
    fn git_remote(&self, host: &str, checkout: &str) -> Result<GitRemote, String>;
    /// One request to the machine's Run host. A `Response::Err` is returned
    /// as is; callers decide what it means.
    fn request(&self, host: &str, os: HostOs, request: &Request) -> Result<Response, String>;
}

/// The production adapter: the system `ssh`/`scp`, with the user's
/// `~/.ssh/config` and this module's policy.
pub(crate) struct OpenSsh {
    targets: Mutex<HashMap<String, HostTarget>>,
}

/// The one production connection.
pub(crate) fn live() -> &'static OpenSsh {
    static LIVE: OnceLock<OpenSsh> = OnceLock::new();
    LIVE.get_or_init(|| OpenSsh { targets: Mutex::new(HashMap::new()) })
}

/// [`MachineConnection::target`] on the production connection.
pub(crate) fn target(host: &str) -> Result<HostTarget, String> {
    live().target(host)
}

/// [`MachineConnection::run`] on the production connection.
pub(crate) fn run(host: &str, script: &str) -> Result<Output, String> {
    live().run(host, script)
}

/// [`MachineConnection::run_input`] on the production connection.
pub(crate) fn run_input(host: &str, script: &str, input: Vec<u8>) -> Result<Output, String> {
    live().run_input(host, script, input)
}

/// Drop what is known about `host` — its alias may now point elsewhere.
/// Called when a machine is saved or removed; a failed call forgets too.
pub(crate) fn forget(host: &str) {
    live().forget(host);
    crate::machine_skills::forget(host);
}

impl OpenSsh {
    fn forget(&self, host: &str) {
        if let Ok(mut targets) = self.targets.lock() {
            targets.remove(host);
        }
    }

    fn ssh(&self, mode: Mode, host: &str, script: &str, input: Option<Vec<u8>>) -> Result<Output, String> {
        crate::machines::validate_ssh_host(host)?;
        let result = run_process(Command::new("ssh").args(ssh_args(mode, host, script)), input);
        // Detection is cheap to redo and a failure may mean the alias moved.
        if result.is_err() {
            self.forget(host);
        }
        result
    }
}

impl MachineConnection for OpenSsh {
    fn target(&self, host: &str) -> Result<HostTarget, String> {
        if let Some(target) = self.targets.lock().ok().and_then(|t| t.get(host).copied()) {
            return Ok(target);
        }
        let target = detect(|script| self.run(host, script))?;
        if let Ok(mut targets) = self.targets.lock() {
            targets.insert(host.to_string(), target);
        }
        Ok(target)
    }

    fn run(&self, host: &str, script: &str) -> Result<Output, String> {
        self.ssh(Mode::Batch, host, script, None)
    }

    fn run_input(&self, host: &str, script: &str, input: Vec<u8>) -> Result<Output, String> {
        self.ssh(Mode::BatchNoAgent, host, script, Some(input))
    }

    fn copy_to(&self, host: &str, local: &Path, remote_relative: &str) -> Result<(), String> {
        crate::machines::validate_ssh_host(host)?;
        run_process(Command::new("scp").args(scp_args(local, host, remote_relative)), None).map(|_| ())
    }

    fn git_remote(&self, host: &str, checkout: &str) -> Result<GitRemote, String> {
        Ok(GitRemote { url: checkout_url(host, checkout)?, ssh_command: Some(git_ssh_command()) })
    }

    fn request(&self, host: &str, os: HostOs, request: &Request) -> Result<Response, String> {
        let transport = crate::pty_transport::Ssh {
            host,
            binary: os.binary(),
            os,
            data_dir: crate::agent::remote_machine::HOST_DATA,
        };
        crate::pty_client::request_on(&transport, request).map_err(|e| unreachable_message(host, e))
    }
}

/// A Run host request that never got an answer is the machine being out of
/// reach, not the provider: SSH exits without a reply when the host is down or
/// off this tailnet, and the bare "recv: connection closed" sent people to
/// check their provider's credentials. A reply that doesn't parse stays as is.
fn unreachable_message(host: &str, error: String) -> String {
    if error.starts_with("connect:") || error.starts_with("send:") || error.starts_with("recv:") {
        format!("Can't reach {host}: is it on, and on this network? ({error})")
    } else {
        error
    }
}

/// Which OS answers: a Unix probe also works when Windows has a POSIX default
/// shell; otherwise fall back to native PowerShell for OpenSSH's default
/// cmd.exe. A failure that is clearly the connection is not retried.
fn detect(run: impl Fn(&str) -> Result<Output, String>) -> Result<HostTarget, String> {
    match &run("uname -sm") {
        Ok(out) => {
            let system = String::from_utf8_lossy(&out.stdout);
            if matches!(system.split_whitespace().next(), Some("Linux" | "Darwin")) {
                return crate::remote_platform::parse_system(&system);
            }
        }
        Err(error)
            if error.contains("Permission denied")
                || error.contains("Host key")
                || error.contains("IDENTIFICATION HAS CHANGED")
                || error.contains("timed out")
                || error.contains("Could not resolve")
                || error.contains("Connection refused") =>
        {
            return Err(error.clone())
        }
        _ => {}
    }
    let out = run(&crate::remote_platform::powershell(crate::remote_platform::WINDOWS_SYSTEM_PROBE))?;
    crate::remote_platform::parse_system(&String::from_utf8_lossy(&out.stdout))
}

/// Run a local process to completion within three minutes, `input` on its
/// stdin. `Err` holds its stderr when it fails.
pub(crate) fn run_process(command: &mut Command, input: Option<Vec<u8>>) -> Result<Output, String> {
    use std::io::Read;
    if input.is_some() { command.stdin(Stdio::piped()); }
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let writer = input.map(|bytes| {
        let mut pipe = child.stdin.take().expect("piped SSH stdin");
        std::thread::spawn(move || { use std::io::Write; pipe.write_all(&bytes) })
    });
    let mut stdout = child.stdout.take().ok_or("No setup stdout")?;
    let mut stderr = child.stderr.take().ok_or("No setup stderr")?;
    let output = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).map(|_| bytes)
    });
    let errors = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        stderr.read_to_end(&mut bytes).map(|_| bytes)
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(180);
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(
                "Machine setup timed out. Check SSH and GitHub connectivity, then retry.".into(),
            );
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    };
    let out = Output {
        status,
        stdout: output
            .join()
            .map_err(|_| "Setup output reader stopped")?
            .map_err(|e| e.to_string())?,
        stderr: errors
            .join()
            .map_err(|_| "Setup error reader stopped")?
            .map_err(|e| e.to_string())?,
    };
    if let Some(writer) = writer { writer.join().map_err(|_| "SSH input writer stopped")?.map_err(|_| "Could not send the selected API key over SSH")?; }
    if out.status.success() {
        Ok(out)
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/* ------------------------------------------------------------------ fake */

/// A machine without a network, for tests. Records every call; answers
/// scripts from `replies` in order (an empty success once they run out),
/// wire requests from `respond`, and git from a local `git_url`.
#[cfg(test)]
pub(crate) struct Fake {
    pub target: Result<HostTarget, String>,
    pub calls: Mutex<Vec<String>>,
    pub replies: Mutex<std::collections::VecDeque<Result<Output, String>>>,
    pub git_url: Option<String>,
    #[allow(clippy::type_complexity)]
    pub respond: Box<dyn Fn(&Request) -> Result<Response, String> + Send + Sync>,
}

#[cfg(test)]
impl Fake {
    pub(crate) fn new(respond: impl Fn(&Request) -> Result<Response, String> + Send + Sync + 'static) -> Self {
        Self {
            target: Ok(HostTarget { os: HostOs::Linux, arch: crate::remote_platform::HostArch::X86_64 }),
            calls: Mutex::new(Vec::new()),
            replies: Mutex::new(Default::default()),
            git_url: None,
            respond: Box::new(respond),
        }
    }

    pub(crate) fn output(stdout: &str) -> Output {
        #[cfg(unix)]
        let status = std::os::unix::process::ExitStatusExt::from_raw(0);
        #[cfg(windows)]
        let status = std::os::windows::process::ExitStatusExt::from_raw(0);
        Output { status, stdout: stdout.as_bytes().to_vec(), stderr: Vec::new() }
    }

    pub(crate) fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    fn record(&self, call: String) {
        self.calls.lock().unwrap().push(call);
    }

    fn reply(&self) -> Result<Output, String> {
        self.replies.lock().unwrap().pop_front().unwrap_or_else(|| Ok(Self::output("")))
    }
}

#[cfg(test)]
impl MachineConnection for Fake {
    fn target(&self, host: &str) -> Result<HostTarget, String> {
        self.record(format!("target {host}"));
        self.target.clone()
    }
    fn run(&self, host: &str, script: &str) -> Result<Output, String> {
        self.record(format!("run {host} {script}"));
        self.reply()
    }
    fn run_input(&self, host: &str, script: &str, input: Vec<u8>) -> Result<Output, String> {
        self.record(format!("run_input {host} {script} ({} bytes)", input.len()));
        self.reply()
    }
    fn copy_to(&self, host: &str, local: &Path, remote_relative: &str) -> Result<(), String> {
        self.record(format!("copy {} {host}:{remote_relative}", local.display()));
        self.reply().map(|_| ())
    }
    fn git_remote(&self, host: &str, checkout: &str) -> Result<GitRemote, String> {
        self.record(format!("git_remote {host} {checkout}"));
        let url = self.git_url.clone().ok_or("The fake machine has no git checkout")?;
        Ok(GitRemote { url, ssh_command: None })
    }
    fn request(&self, host: &str, _os: HostOs, request: &Request) -> Result<Response, String> {
        let name = serde_json::to_value(request).ok().and_then(|v| v.get("type").and_then(|t| t.as_str().map(str::to_string))).unwrap_or_default();
        self.record(format!("request {host} {name}"));
        (self.respond)(request)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_without_an_answer_names_the_machine() {
        let message = unreachable_message("klide-vps", "recv: connection closed before a response".into());
        assert!(message.starts_with("Can't reach klide-vps: is it on"), "{message}");
        assert!(message.contains("recv: connection closed"), "{message}");
        assert_eq!(unreachable_message("klide-vps", "bad response: eof".into()), "bad response: eof");
    }

    #[test]
    fn every_unwatched_call_refuses_prompts_and_unknown_hosts_and_gives_up_on_a_dead_link() {
        for mode in [Mode::Batch, Mode::BatchNoAgent, Mode::Attached] {
            let args = ssh_args(mode, "klide-box", "echo hi").join(" ");
            for option in ["BatchMode=yes", "ConnectTimeout=10", "ServerAliveInterval=30", "ServerAliveCountMax=3", "StrictHostKeyChecking=yes"] {
                assert!(args.contains(&format!("-o {option}")), "{mode:?}: {args}");
            }
            assert!(args.ends_with("-- klide-box echo hi"), "{mode:?}: {args}");
        }
        assert!(ssh_args(Mode::BatchNoAgent, "h", "x").join(" ").contains("-o ForwardAgent=no"));
        assert!(!ssh_args(Mode::Batch, "h", "x").join(" ").contains("ForwardAgent"), "unchanged: plain scripts follow ~/.ssh/config");
        assert!(ssh_args(Mode::Batch, "h", "x").contains(&"-T".to_string()));
        assert_eq!(ssh_args(Mode::Attached, "h", "x")[0], "-t");
        let scp: Vec<String> = scp_args(Path::new("/tmp/klide"), "dev@fd7a::1", ".klide/bin/x").into_iter().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(&scp[..BATCH_OPTIONS.len()], BATCH_OPTIONS);
        assert_eq!(&scp[BATCH_OPTIONS.len()..], ["--", "/tmp/klide", "dev@[fd7a::1]:.klide/bin/x"]);
    }

    #[test]
    fn git_transfers_keep_the_link_alive_and_never_forward_the_agent() {
        let command = git_ssh_command();
        assert!(command.starts_with("ssh "));
        for option in ["BatchMode=yes", "ConnectTimeout=10", "ServerAliveInterval=30", "ServerAliveCountMax=3", "StrictHostKeyChecking=yes", "ForwardAgent=no"] {
            assert!(command.contains(&format!("-o {option}")), "{command}");
        }
        // git hands it to a shell: nothing in it may need quoting.
        assert!(command.chars().all(|c| c.is_ascii_alphanumeric() || " -=".contains(c)), "{command}");
        let remote = live().git_remote("klide-vps", "~/code/KLIDE").unwrap();
        assert_eq!(remote.ssh_command.as_deref(), Some(command.as_str()));
    }

    #[test]
    fn only_the_setup_terminal_may_confirm_a_host_or_take_a_passphrase() {
        let args = ssh_args(Mode::Setup, "klide-box", "echo SSH connected");
        assert_eq!(args, ["-tt", "-o", "StrictHostKeyChecking=ask", "-o", "AddKeysToAgent=yes", "-o", "ConnectTimeout=10", "--", "klide-box", "echo SSH connected"]);
        assert!(!args.iter().any(|a| a.starts_with("BatchMode")));
    }

    #[test]
    fn a_move_reaches_the_checkout_over_the_same_ssh_alias() {
        assert_eq!(checkout_url("klide-vps", "~/code/KLIDE").unwrap(), "ssh://klide-vps/~/code/KLIDE");
        assert_eq!(checkout_url("klide-vps", "/srv/app").unwrap(), "ssh://klide-vps/srv/app");
        assert!(checkout_url("-oProxyCommand=x", "~/code/a").is_err());
        assert!(checkout_url("klide-vps", "~/code/a b").is_err());
        assert!(checkout_url("klide-vps", "code/a").is_err());
    }

    #[test]
    fn scp_addresses_preserve_usernames_and_bracket_ipv6() {
        assert_eq!(scp_host("dev@100.64.0.2"), "dev@100.64.0.2");
        assert_eq!(scp_host("dev@fd7a:115c:a1e0::1"), "dev@[fd7a:115c:a1e0::1]");
        assert_eq!(scp_host("[::1]"), "[::1]");
        assert_eq!(scp_host("my-mini"), "my-mini");
    }

    #[test]
    fn detection_falls_back_to_powershell_but_not_after_a_connection_failure() {
        let unix = detect(|_| Ok(Fake::output("Linux aarch64\n"))).unwrap();
        assert_eq!(unix.os, HostOs::Linux);

        let asked = Mutex::new(Vec::new());
        let windows = detect(|script| {
            asked.lock().unwrap().push(script.to_string());
            if script == "uname -sm" { Ok(Fake::output("'uname' is not recognized\r\n")) } else { Ok(Fake::output("Windows AMD64\r\n")) }
        });
        assert_eq!(asked.lock().unwrap().len(), 2, "cmd.exe gets the PowerShell probe");
        assert_eq!(windows.map(|t| t.os), crate::remote_platform::parse_system("Windows AMD64").map(|t| t.os));

        let tries = Mutex::new(0);
        let refused = detect(|_| { *tries.lock().unwrap() += 1; Err("ssh: connect to host x port 22: Connection refused".into()) });
        assert!(refused.unwrap_err().contains("Connection refused"));
        assert_eq!(*tries.lock().unwrap(), 1, "a dead link isn't probed twice");
    }

    #[test]
    fn an_option_host_never_reaches_ssh() {
        assert!(live().run("-oProxyCommand=evil", "true").is_err());
        assert!(live().copy_to("-oProxyCommand=evil", Path::new("/dev/null"), "x").is_err());
        assert!(live().git_remote("-oProxyCommand=evil", "~/code/x").is_err());
    }
}
