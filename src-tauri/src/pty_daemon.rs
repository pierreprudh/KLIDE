//! The detached delegate session host — Slice 3 of
//! docs/delegate-session-replay.md ("hosted PTY, the window is just a
//! client", after Unpeel).
//!
//! `klide ptyd --data-dir <dir>` runs this instead of the GUI: a small server
//! that owns a [`SessionHost`] and speaks **newline-delimited JSON** over a
//! Unix domain socket at `{data_dir}/ptyd.sock`. Because the daemon is its
//! own process, the CLIs it hosts keep running when the app quits; a
//! restarted app reconnects, lists the still-live sessions, and replays
//! their scrollback.
//!
//! Wire model, deliberately minimal:
//! - A client connection is request/response: one JSON [`Request`] per line,
//!   one JSON [`Response`] line back.
//! - A connection that sends `subscribe` is upgraded to an event stream: it
//!   receives every [`Event`] (output chunks, exits, detected session ids)
//!   from then on, and nothing else.
//! - The app process is the only intended client. Every connection must send
//!   an `auth` line first, carrying the per-data-dir token from
//!   [`token_path`] — the socket lives in the shared temp dir, so possession
//!   of the token (readable only via the app's own data dir, mode 0600) is
//!   what proves a client is us. `nc -U` still works for debugging if you
//!   paste the auth line first.
//!
//! Both platforms use private filesystem sockets; Windows protects its
//! socket directory with an ACL and detaches with OpenSSH job breakaway.



use crate::pty_host::{PtyEventSink, PtyExitOutcome, SessionHost, SpawnSpec};
// The wire vocabulary lives in a module that is NOT unix-gated, so `pty.rs` can
// name these types on every target. See `crate::pty_wire`.
pub use crate::pty_wire::{Event, Request, Response};
use std::collections::HashMap;
use std::io::{BufReader, Write};
#[cfg(unix)]
use std::os::unix::net::{UnixListener as HostListener, UnixStream as HostStream};
#[cfg(windows)]
use uds_windows::{UnixListener as HostListener, UnixStream as HostStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// With no live sessions and no attached clients for this long, the daemon
/// exits. It is respawned on demand by the app, so an idle daemon is pure
/// leftover.
const IDLE_EXIT_MS: i64 = 15 * 60 * 1000;
const IDLE_CHECK_EVERY: std::time::Duration = std::time::Duration::from_secs(60);

const LOG_FILE: &str = "ptyd.log";

pub fn protocol_version() -> u32 { crate::pty_wire::PROTOCOL_VERSION }

/// Where the daemon for `data_dir` listens. NOT inside `data_dir`: Unix
/// socket paths are capped at ~104 bytes (`SUN_LEN`) on macOS, and
/// `~/Library/Application Support/...` can exceed that. Instead — the tmux
/// approach — a short per-user directory under the system temp dir, with the
/// data dir folded into the filename as a hash so different data dirs (dev
/// vs prod, tests) get distinct daemons.
pub fn socket_path(data_dir: &Path) -> PathBuf {
    // FNV-1a, inlined: `DefaultHasher` is randomly seeded per process, so it
    // cannot name a rendezvous point two processes must agree on.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in data_dir.as_os_str().as_encoded_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    socket_dir().join(format!("ptyd-{hash:016x}.sock"))
}

/// The per-user folder every daemon socket lives in. The command sandbox
/// closes it: a contained command that could connect here could ask for a
/// shell that is not contained.
#[cfg(unix)]
pub fn socket_dir() -> PathBuf {
    let uid = unsafe { libc::geteuid() };
    std::env::temp_dir().join(format!("klide-{uid}"))
}

#[cfg(windows)]
pub fn socket_dir() -> PathBuf {
    std::env::var_os("USERPROFILE").map(PathBuf::from)
        .or_else(crate::cli::home_dir_path).unwrap_or_else(std::env::temp_dir).join(".klide/sockets")
}

pub(crate) fn connect_socket(data_dir: &Path) -> Result<HostStream,String> {
    #[cfg(unix)] {
        use std::os::unix::fs::{MetadataExt,FileTypeExt};
        validate_socket_directory(&socket_dir()).map_err(|e|format!("connect: {e}"))?;
        let meta=std::fs::symlink_metadata(socket_path(data_dir)).map_err(|e|format!("connect: {e}"))?;
        if !meta.file_type().is_socket() || meta.uid()!=unsafe {libc::geteuid()} {
            return Err("connect: refusing an untrusted local socket".into());
        }
    }
    HostStream::connect(socket_path(data_dir)).map_err(|e|format!("connect: {e}"))
}

#[cfg(unix)]
fn validate_socket_directory(path: &Path) -> Result<(),String> {
    use std::os::unix::fs::MetadataExt;
    let meta=std::fs::symlink_metadata(path).map_err(|e|e.to_string())?;
    if !meta.file_type().is_dir() || meta.uid()!=unsafe {libc::geteuid()} || meta.mode() & 0o077 != 0 {
        return Err("The local socket directory must belong to this user and be private".into());
    }
    Ok(())
}

/// Private socket pair for Windows SSH pipes. A shared TCP port could be
/// claimed by another account before accept; this namespace is user-only.
#[cfg(windows)]
pub(crate) fn stream_pair() -> Result<(HostStream,HostStream),String> {
    use base64::Engine;
    let directory=socket_dir(); secure_host_directory(&directory)?;
    let mut nonce=[0u8;12]; getrandom::fill(&mut nonce).map_err(|e|e.to_string())?;
    let path=directory.join(format!("r-{}.sock",base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(nonce)));
    let result=(||{
        let listener=HostListener::bind(&path).map_err(|e|e.to_string())?;
        let stream=HostStream::connect(&path).map_err(|e|e.to_string())?;
        let (peer,_)=listener.accept().map_err(|e|e.to_string())?;
        Ok((stream,peer))
    })();
    let _=std::fs::remove_file(path); result
}

/// The shared secret a client must present as its first request line. Lives
/// inside the app data dir (not the world-readable temp dir where the socket
/// sits), mode 0600 — being able to read it is the proof of identity.
pub fn token_path(data_dir: &Path) -> PathBuf {
    data_dir.join("ptyd.token")
}

/// SSH-side entry point. Return a process status so the binary exits instead
/// of opening a GUI after the relay ends. Diagnostics go to stderr only.
pub fn connect_main(data_dir: &Path, ensure: bool) -> i32 {
    if ensure {
        let _lease = match crate::process_lock::exclusive(&data_dir.join("upgrade.lock")) { Ok(lease) => lease, Err(e) => { eprintln!("{e}"); return 1; } };
        if let Err(error) = crate::pty_client::ensure_chat_daemon(data_dir) { eprintln!("ptyd connect: {error}"); return 1; }
    }
    match crate::pty_transport::relay(data_dir) {
        Ok(()) => 0,
        Err(error) => { eprintln!("ptyd connect: {error}"); 1 }
    }
}

pub fn ensure_main(data_dir: &Path) -> i32 {
    match crate::pty_client::ensure_chat_daemon(data_dir) {
        Ok(()) => 0,
        Err(error) => { eprintln!("{error}"); 1 }
    }
}

pub fn prepare_upgrade_main(data_dir: &Path) -> i32 {
    match stop_idle_host(data_dir) { Ok(()) => 0, Err(error) => { eprintln!("{error}"); 1 } }
}

/// Stop the Run host on `data_dir` if it is idle (Ok when none runs); refuse
/// while it has live sessions or runs. Upgrades and key sync share it.
pub fn stop_idle_host(data_dir: &Path) -> Result<(), String> {
    (|| -> Result<(), String> {
        match crate::pty_client::request(data_dir, &Request::Ping) {
            Err(error) if error.starts_with("connect:") => return Ok(()),
            Ok(Response::Pong { protocol, .. }) if protocol >= 3 => {
                match crate::pty_client::request(data_dir, &Request::PrepareUpgrade)? {
                    Response::Ok => {},
                    Response::Err { message } => return Err(message),
                    _ => return Err("Could not reserve the idle Run host for upgrade".into()),
                }
            }
            Ok(Response::Pong { .. }) => {
                if !matches!(crate::pty_client::request(data_dir, &Request::LiveRows)?, Response::LiveRows { rows } if rows.is_empty())
                    || !matches!(crate::pty_client::request(data_dir, &Request::ChatList)?, Response::ChatList { runs } if runs.is_empty()) {
                    return Err("Finish the remote host's active sessions before updating".into());
                }
            }
            Err(error) => return Err(error),
            _ => return Err("Could not check the existing Run host".into()),
        }
        match crate::pty_client::request(data_dir, &Request::Shutdown)? {
            Response::Ok => {},
            _ => return Err("Could not stop the idle host".into()),
        }
        for _ in 0..40 {
            if !socket_path(data_dir).exists() { return Ok(()); }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        Err("The old Run host did not release its socket".into())
    })()
}

/// Manual transport acceptance, without starting a Run or replacing a host.
pub fn ping_remote_main(host: &str, binary: &str, data_dir: &str) -> i32 {
    let transport = crate::pty_transport::Ssh { host, binary, data_dir, os: if binary.ends_with(".exe") { crate::remote_platform::HostOs::Windows } else { crate::remote_platform::HostOs::Linux } };
    match crate::pty_client::request_on(&transport, &Request::Ping) {
        Ok(Response::Pong { version, protocol, build, pid }) => {
            if !crate::pty_wire::remote_host_compatible(&version, protocol) {
                eprintln!("Remote host v{version}, protocol {protocol} is incompatible with this client (v{}, protocol {})",
                    env!("CARGO_PKG_VERSION"), crate::pty_wire::PROTOCOL_VERSION);
                return 1;
            }
            println!("Remote host v{version}, protocol {protocol}, pid {pid}, build {build}");
            0
        }
        Ok(Response::Err { message }) => { eprintln!("ptyd ping: {message}"); 1 }
        Ok(_) => { eprintln!("ptyd ping: unexpected host response"); 1 }
        Err(error) => { eprintln!("ptyd ping: {error}"); 1 }
    }
}

/// Read the existing token, or mint one from OS randomness and persist it
/// 0600. Reusing the file keeps a restarting daemon compatible with clients
/// that read it moments earlier.
pub fn ensure_token(data_dir: &Path) -> Result<String, String> {
    secure_host_directory(data_dir)?;
    let path = token_path(data_dir);
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let existing = existing.trim().to_string();
        if !existing.is_empty() {
            return Ok(existing);
        }
    }
    use base64::Engine;
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("OS RNG unavailable: {e}"))?;
    let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
    std::fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    // The path is also the client's startup signal. Publish only the complete
    // private token, so a client cannot authenticate with a just-created empty file.
    crate::durable::write_atomic_private(&path, token.as_bytes())?;
    Ok(token)
}

fn secure_host_directory(data_dir: &Path) -> Result<(),String> {
    std::fs::create_dir_all(data_dir).map_err(|e|e.to_string())?;
    #[cfg(windows)] {
        // Restrict inheritance before publishing any authentication secret.
        // A failed ACL operation must never leave an unauthenticated host.
        let script=format!("$ErrorActionPreference='Stop'; $p={}; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User; $acl=[Security.AccessControl.DirectorySecurity]::new(); $acl.SetOwner($sid); $acl.SetAccessRuleProtection($true,$false); $rule=[Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'); $acl.AddAccessRule($rule); Set-Acl -LiteralPath $p -AclObject $acl", crate::remote_platform::ps_quote(&data_dir.to_string_lossy()));
        let output=std::process::Command::new("powershell.exe").args(["-NoLogo","-NoProfile","-NonInteractive","-Command",&script]).output().map_err(|e|format!("Secure host directory: {e}"))?;
        if !output.status.success() {return Err(format!("Cannot secure the host directory: {}",String::from_utf8_lossy(&output.stderr)));}
    }
    Ok(())
}

/// One request line from a client. Field names/shapes mirror the Tauri
/// commands in pty.rs so the app-side proxy (Slice 3c) is a straight
/// translation. `spawn.command` arrives prebuilt: all provider knowledge
/// (adapter spawn syntax, status-hook env) stays in the app; the daemon only
/// runs what it is given.
pub struct DaemonState {
    upgrading: Mutex<bool>,
    host: SessionHost,
    chats: Arc<crate::agent::daemon::RunHost>,
    /// Event-stream connections, keyed by a client id so a dead writer can be
    /// dropped from inside the broadcast loop.
    subscribers: Mutex<HashMap<u64, std::sync::mpsc::SyncSender<Arc<String>>>>,
    next_client: AtomicU64,
    /// Last request or event, for the idle-exit check.
    active_ms: AtomicI64,
    data_dir: PathBuf,
    /// The connection secret every client must present first (see
    /// [`ensure_token`]).
    token: String,
}

impl DaemonState {
    fn touch(&self) {
        self.active_ms
            .store(crate::pty_host::now_ms(), Ordering::Relaxed);
    }

    fn scroll_dir(&self) -> PathBuf {
        self.data_dir.join("delegate-scrollback")
    }

    fn log(&self, line: &str) {
        log_line(&self.data_dir, line);
    }

    /// Send one event line to every subscriber; a failed write means the
    /// client is gone and its entry is dropped.
    fn broadcast(&self, event: &Event) {
        let Ok(line) = serde_json::to_string(event) else {
            return;
        };
        let line = Arc::new(line);
        let mut subs = self.subscribers.lock().unwrap();
        // A suspended GUI must never block the process producing its answer.
        // Slow consumers reconnect and replay the durable sequence.
        subs.retain(|_, sender| sender.try_send(line.clone()).is_ok());
    }
}

/// Best-effort daemon log next to the socket — the only window into a
/// process with no terminal.
fn log_line(data_dir: &Path, line: &str) {
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(data_dir.join(LOG_FILE))
    {
        let _ = writeln!(f, "[{}] {line}", crate::pty_host::now_ms());
    }
}

/// The daemon's [`PtyEventSink`]: fan session events out to every subscribed
/// client. Mirrors `TauriSink` in pty.rs, with the socket in place of the
/// webview bridge.
struct BroadcastSink {
    state: Arc<DaemonState>,
}

impl PtyEventSink for BroadcastSink {
    fn chunk(&self, session_id: &str, data: &str, seq: u64) {
        self.state.touch();
        self.state.broadcast(&Event::Chunk {
            session_id: session_id.to_string(),
            data: data.to_string(),
            seq,
        });
    }

    fn exit(&self, session_id: &str, outcome: &PtyExitOutcome) {
        self.state.touch();
        self.state.log(&format!("session exited: {session_id}"));
        self.state.broadcast(&Event::Exit {
            session_id: session_id.to_string(),
            outcome: outcome.clone(),
        });
    }

    fn external_id(&self, session_id: &str, external_id: &str) {
        self.state.broadcast(&Event::ExternalId {
            session_id: session_id.to_string(),
            external_id: external_id.to_string(),
        });
    }
}

/// Bind the daemon socket, reclaiming a stale socket file (daemon crashed or
/// was SIGKILLed — the file outlives the listener). Errs when another daemon
/// genuinely answers on it.
#[cfg(unix)]
pub fn bind_socket(data_dir: &Path) -> Result<HostListener, String> {
    std::fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    let path = socket_path(data_dir);
    let parent=path.parent().ok_or("Missing socket directory")?;
    use std::os::unix::fs::{DirBuilderExt,MetadataExt};
    match std::fs::DirBuilder::new().mode(0o700).create(parent) {
        Ok(())=>{}, Err(e) if e.kind()==std::io::ErrorKind::AlreadyExists=>{}, Err(e)=>return Err(e.to_string()),
    }
    // Reject a precreated directory or symlink owned by another account.
    let meta=std::fs::symlink_metadata(parent).map_err(|e|e.to_string())?;
    if !meta.file_type().is_dir() || meta.uid()!=unsafe {libc::geteuid()} {return Err("Untrusted socket directory owner".into());}
    std::fs::set_permissions(parent,std::os::unix::fs::PermissionsExt::from_mode(0o700)).map_err(|e|e.to_string())?;
    validate_socket_directory(parent)?;
    let restrict=|listener:HostListener|->Result<HostListener,String>{
        std::fs::set_permissions(&path,std::os::unix::fs::PermissionsExt::from_mode(0o600)).map_err(|e|e.to_string())?;
        Ok(listener)
    };
    match HostListener::bind(&path) {
        Ok(listener) => restrict(listener),
        Err(bind_err) => {
            // A precreated endpoint must not impersonate this user after a
            // reboot cleared the private temp directory.
            use std::os::unix::fs::FileTypeExt;
            let meta=std::fs::symlink_metadata(&path).map_err(|e|e.to_string())?;
            if !meta.file_type().is_socket() || meta.uid()!=unsafe {libc::geteuid()} {return Err("Untrusted socket endpoint".into());}
            if HostStream::connect(&path).is_ok() {
                return Err(format!("another ptyd is already serving {path:?}"));
            }
            let _ = std::fs::remove_file(&path);
            HostListener::bind(&path)
                .map_err(|_| bind_err.to_string()).and_then(restrict)
        }
    }
}

#[cfg(windows)]
pub fn bind_socket(data_dir: &Path) -> Result<HostListener,String> {
    secure_host_directory(data_dir)?;
    secure_host_directory(&socket_dir())?;
    let path=socket_path(data_dir);
    match HostListener::bind(&path) {
        Ok(listener)=>Ok(listener),
        Err(error)=>{
            if HostStream::connect(&path).is_ok() {return Err("another ptyd is already serving this directory".into());}
            let _=std::fs::remove_file(&path);
            HostListener::bind(&path).map_err(|_|format!("Cannot bind the private Windows socket {path:?}: {error}"))
        }
    }
}

/// Entry point for `klide ptyd --data-dir <dir>`. Never returns: serves until
/// idle-exit, `shutdown`, or a fatal bind error.
pub fn daemon_main(data_dir: PathBuf) -> ! {
    daemon_main_impl(data_dir, None)
}

/// A separate ptyd host, kept alive by launchd, owns the durable clock and
/// scheduled Runs. It never shares an idle-exit policy with terminal hosts.
pub fn scheduled_main(app_data: PathBuf) -> ! {
    let _owner = match crate::process_lock::try_exclusive(&app_data.join("scheduled-owner.lock")) {
        Ok(Some(lease)) => lease,
        Ok(None) => std::process::exit(0),
        Err(error) => { eprintln!("Cannot claim the scheduled service: {error}"); std::process::exit(1); }
    };
    daemon_main_impl(app_data.join("scheduled-host"), Some(app_data))
}

/// Production registration document, also used by the isolated launchd
/// process acceptance test. No shell expansion or credentials are involved.
pub fn scheduled_launch_agent(data: &Path, executable: &Path, path: &str) -> (String, String) {
    (crate::scheduled_service::label(data), crate::scheduled_service::definition(data, executable, path))
}

fn daemon_main_impl(data_dir: PathBuf, scheduled_data: Option<PathBuf>) -> ! {
    let _owner=match crate::process_lock::try_exclusive(&data_dir.join("daemon-owner.lock")) {
        Ok(Some(owner))=>owner, Ok(None)=>std::process::exit(0), Err(error)=>{eprintln!("Cannot claim Run host: {error}");std::process::exit(1);}
    };
    let listener = match bind_socket(&data_dir) {
        Ok(l) => l,
        Err(e) => {
            log_line(&data_dir, &format!("bind failed: {e}"));
            // A daemon already serving is a success for the caller's purpose.
            std::process::exit(if e.contains("already serving") { 0 } else { 1 });
        }
    };
    // After the bind: the bind is the daemon-uniqueness mutex, so only the
    // winning daemon (re)writes the token file.
    let token = match ensure_token(&data_dir) {
        Ok(t) => t,
        Err(e) => {
            log_line(&data_dir, &format!("token setup failed: {e}"));
            std::process::exit(1);
        }
    };
    let state = new_state(data_dir.clone(), token);
    state.log(&format!(
        "ptyd v{} listening (pid {})",
        env!("CARGO_PKG_VERSION"),
        std::process::id()
    ));

    // Idle exit: with nothing hosted and nobody attached for IDLE_EXIT_MS,
    // remove the socket and leave. The app respawns us on demand.
    if let Some(app_data) = scheduled_data {
        #[cfg(unix)] {
            crate::agent::command_env::warm();
            crate::agent::schedules::start_service(app_data, state.chats.clone());
        }
        #[cfg(windows)] {
            let _=app_data;
            eprintln!("Scheduled services are not available on native Windows yet");
            std::process::exit(1);
        }
    } else {
        let state = state.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(IDLE_CHECK_EVERY);
            let busy =
                !state.host.live_ids().is_empty() || !state.chats.statuses().is_empty() || !state.subscribers.lock().unwrap().is_empty();
            if busy {
                state.touch();
                continue;
            }
            let idle_for = crate::pty_host::now_ms() - state.active_ms.load(Ordering::Relaxed);
            if idle_for >= IDLE_EXIT_MS {
                state.log("idle — exiting");
                let _ = std::fs::remove_file(socket_path(&state.data_dir));
                crate::model_source_bridge::shutdown();
                crate::claude_nous_bridge::shutdown();
                std::process::exit(0);
            }
        });
    }

    serve(listener, state);
    unreachable!("serve loops forever");
}

/// Accept loop, separated from [`daemon_main`] so tests can serve on a temp
/// socket inside the test process.
pub fn serve(listener: HostListener, state: Arc<DaemonState>) {
    for conn in listener.incoming() {
        let Ok(stream) = conn else { continue };
        let state = state.clone();
        std::thread::spawn(move || handle_client(stream, state));
    }
}

/// The uid of the process on the other end of a local socket, from the
/// kernel rather than anything the peer says.
#[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd", target_os = "openbsd", target_os = "netbsd"))]
fn peer_uid(stream: &HostStream) -> Option<u32> {
    use std::os::fd::AsRawFd;
    let (mut uid, mut gid) = (0 as libc::uid_t, 0 as libc::gid_t);
    // SAFETY: a valid socket fd and two out-pointers to locals.
    (unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } == 0).then_some(uid)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn peer_uid(stream: &HostStream) -> Option<u32> {
    use std::os::fd::AsRawFd;
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: SO_PEERCRED fills a ucred of exactly `len` bytes.
    let ok = unsafe {
        libc::getsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, &mut cred as *mut _ as *mut libc::c_void, &mut len)
    } == 0;
    ok.then_some(cred.uid)
}

/// Is the peer this daemon's own user? The socket folder is already private
/// and the token is still required; this refuses another account before a
/// byte is read, even if it reached the socket some other way. Windows
/// sockets are ACL-protected to the owner (`secure_host_directory`).
#[cfg(unix)]
fn peer_is_owner(stream: &HostStream) -> bool {
    peer_uid(stream) == Some(unsafe { libc::geteuid() })
}

#[cfg(not(unix))]
fn peer_is_owner(_stream: &HostStream) -> bool {
    true
}

fn handle_client(stream: HostStream, state: Arc<DaemonState>) {
    if !peer_is_owner(&stream) {
        state.log("refused connection: peer is another user");
        return;
    }
    let Ok(read_half) = stream.try_clone() else {
        return;
    };
    let mut writer = stream;
    let mut reader = BufReader::new(read_half);
    let mut authed = false;
    // Capped reads: a line with no newline must not grow without bound before
    // auth is even checked.
    loop {
        let line = match crate::pty_wire::read_line_capped(&mut reader) {
            Ok(Some(line)) => line,
            Ok(None) => break,
            Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        state.touch();
        let request = match serde_json::from_str::<Request>(&line) {
            Ok(r) => r,
            Err(e) => {
                let _ = respond(
                    &mut writer,
                    &Response::Err {
                        message: format!("bad request: {e}"),
                    },
                );
                continue;
            }
        };
        // The handshake gate: nothing is served until this connection has
        // presented the data-dir token. One Err line, then hang up — an
        // unauthorized peer gets no second guess on the same connection.
        if let Request::Auth { token } = &request {
            if *token == state.token {
                authed = true;
                continue;
            }
            state.log("refused connection: bad token");
            let _ = respond(
                &mut writer,
                &Response::Err {
                    message: "unauthorized".to_string(),
                },
            );
            return;
        }
        if !authed {
            state.log("refused connection: no auth line");
            let _ = respond(
                &mut writer,
                &Response::Err {
                    message: "unauthorized: send auth first".to_string(),
                },
            );
            return;
        }
        match request {
            Request::Subscribe => {
                let id = state.next_client.fetch_add(1, Ordering::Relaxed);
                if let Ok(mut event_half) = writer.try_clone() {
                    let (tx, rx) = std::sync::mpsc::sync_channel::<Arc<String>>(128);
                    let _ = event_half.set_write_timeout(Some(std::time::Duration::from_secs(1)));
                    // Ack THEN register, both under the broadcast lock: a
                    // session streaming at full tilt broadcasts every ~15ms,
                    // and a chunk slipping out between registration and the
                    // ack reaches the client as its "ack" — it treats the
                    // subscribe as failed, retries, and loses this race
                    // forever while anything is streaming. Holding the lock
                    // serializes us against broadcast(), so the ack is
                    // always the first line and no event can precede it.
                    {
                        let mut subs = state.subscribers.lock().unwrap();
                        if respond(&mut writer, &Response::Subscribed).is_err() {
                            return;
                        }
                        subs.insert(id, tx);
                    }
                    std::thread::spawn(move || {
                        while let Ok(line) = rx.recv() {
                            if writeln!(event_half, "{line}").is_err() { break; }
                        }
                        // Wake the other half and the client when backpressure
                        // drops this subscriber, rather than leaving it idle.
                        let _ = event_half.shutdown(std::net::Shutdown::Both);
                    });
                    // Keep reading only to notice the disconnect: an event
                    // stream client sends nothing more.
                    let mut drain = BufReader::new(writer);
                    while matches!(crate::pty_wire::read_line_capped(&mut drain), Ok(Some(_))) {}
                    state.subscribers.lock().unwrap().remove(&id);
                } else {
                    let _ = respond(
                        &mut writer,
                        &Response::Err {
                            message: "could not clone stream for events".to_string(),
                        },
                    );
                }
                return;
            }
            Request::Shutdown => {
                state.log("shutdown requested");
                let _ = respond(&mut writer, &Response::Ok);
                let _ = std::fs::remove_file(socket_path(&state.data_dir));
                crate::model_source_bridge::shutdown();
                crate::claude_nous_bridge::shutdown();
                std::process::exit(0);
            }
            other => {
                let response = handle_request(other, &state);
                if respond(&mut writer, &response).is_err() {
                    break;
                }
            }
        }
    }
}

fn respond(writer: &mut HostStream, response: &Response) -> std::io::Result<()> {
    let line = serde_json::to_string(response)
        .unwrap_or_else(|e| format!("{{\"type\":\"err\",\"message\":\"serialize: {e}\"}}"));
    writeln!(writer, "{line}")
}

fn handle_request(request: Request, state: &Arc<DaemonState>) -> Response {
    let mut admission = if matches!(&request, Request::RemotePeer { .. } | Request::RemoteStart { .. } | Request::RemoteKeepForPhone { .. } | Request::RemoteImport { .. } | Request::RemoteImportSession { .. } | Request::RemoteExportPrepare { .. } | Request::RemoteRelease { .. } | Request::ChatStart { .. } | Request::CompanionSend { .. } | Request::CompanionNew { .. } | Request::Spawn { .. } | Request::PrepareUpgrade) {
        Some(state.upgrading.lock().unwrap())
    } else { None };
    if admission.as_deref().is_some_and(|upgrading| *upgrading) {
        return Response::Err { message: "The remote Run host is being updated; reconnect before starting a task".into() };
    }
    match request {
        Request::RemoteIdentity => Response::RemoteIdentity { source: env!("KLIDE_HOST_SOURCE").into() },
        Request::RemoteChanges { run_id } => {
            match crate::agent::remote_machine::changes_on_host(&state.data_dir, &run_id) {
                Ok((diff, status, worktree)) => Response::RemoteChanges { diff, status, worktree },
                Err(message) => Response::Err { message },
            }
        }
        Request::PrepareUpgrade => {
            if !state.host.live_rows().is_empty() || !state.chats.statuses().is_empty() {
                Response::Err { message: "Finish the remote host's active sessions before updating".into() }
            } else {
                **admission.as_mut().unwrap() = true;
                Response::Ok
            }
        }
        Request::RemoteConversations { checkout, repo, run_id } => {
            match crate::agent::remote_machine::continuity::list_on_host(
                &state.data_dir, &checkout, repo.as_deref(), run_id.as_deref(), &state.chats.statuses(),
            ) {
                Ok(rows) => Response::RemoteConversations { rows },
                Err(message) => Response::Err { message },
            }
        }
        Request::RemoteStart { request, checkout, expected_seq } => {
            match crate::agent::remote_machine::start_on_host(&state.chats, &state.data_dir, *request, &checkout, expected_seq) {
                Ok(from_seq) => Response::ChatStarted { from_seq },
                Err(message) => Response::Err { message },
            }
        }
        Request::RemotePeer { checkout, repo, run_id, key, action } => {
            match crate::agent::remote_machine::peer::on_host(state.chats.as_ref(), &state.data_dir, &checkout, repo.as_deref(), &run_id, &key, action) {
                Ok(answer) => Response::RemotePeer { answer },
                Err(message) => Response::Err { message },
            }
        }
        Request::RemoteKeepForPhone { request, checkout } => {
            match crate::agent::remote_machine::keep_on_host(&state.chats, &state.data_dir, *request, &checkout) {
                Ok(()) => Response::Ok,
                Err(message) => Response::Err { message },
            }
        }
        Request::RemoteImport { opencode_session, run_id, checkout, start, base, local_root, from_seq, events, last } => {
            let page = crate::agent::remote_machine::ImportPage { opencode_session, checkout: &checkout, start: &start, base: &base, local_root: &local_root, from_seq, events, last };
            match crate::agent::remote_machine::import_on_host(&state.chats, &state.data_dir, &run_id, page) {
                Ok(()) => Response::Ok,
                Err(message) => Response::Err { message },
            }
        }
        Request::RemoteImportSession { run_id, provider, session, local_root, from_line, lines, last } => {
            let page = crate::agent::remote_machine::SessionPage { provider: &provider, session: &session, local_root: &local_root, from_line, lines, last };
            match crate::agent::remote_machine::import_session_on_host(&state.chats, &state.data_dir, &run_id, page) {
                Ok(()) => Response::Ok,
                Err(message) => Response::Err { message },
            }
        }
        Request::RemoteExportPrepare { run_id } => match crate::agent::remote_machine::export_on_host(&state.chats, &state.data_dir, &run_id) {
            Ok(e) => Response::RemoteExported { commit: e.commit, head: e.head, base: e.base, worktree: e.worktree, worktree_real: e.worktree_real, session: e.session },
            Err(message) => Response::Err { message },
        },
        Request::RemoteSessionRead { run_id, provider, session, from_line } => {
            match crate::agent::remote_machine::read_session_on_host(&run_id, &provider, &session, from_line) {
                Ok((lines, next_line, more)) => Response::RemoteSessionLines { lines, next_line, more },
                Err(message) => Response::Err { message },
            }
        }
        Request::RemoteRelease { run_id } => match crate::agent::remote_machine::release_on_host(&state.chats, &state.data_dir, &run_id) {
            Ok(()) => Response::Ok,
            Err(message) => Response::Err { message },
        },
        Request::RemoteRead { run_id, from_seq, limit } => {
            match crate::agent::remote_machine::read_on_host(&state.data_dir, &run_id, from_seq, limit) {
                Ok((events, next_seq, more)) => Response::RemoteEvents { events, next_seq, more },
                Err(message) => Response::Err { message },
            }
        }
        Request::ChatStart { request, runs_dir } => match state.chats.start(*request, runs_dir) {
            Ok(from_seq) => Response::ChatStarted { from_seq },
            Err(message) => Response::Err { message },
        },
        Request::ChatStatus { run_id } => {
            let (status, from_seq) = state.chats.status(&run_id);
            Response::ChatStatus { status, from_seq }
        },
        Request::ChatOperations { run_id } => Response::ChatOperations { operations: state.chats.operations(&run_id) },
        Request::ChatOperationReply { operation_id, result } => { state.chats.reply(&operation_id, result); Response::Ok },
        Request::ChatList => Response::ChatList { runs: state.chats.statuses() },
        Request::ChatRead { run_id, from_seq, limit } => {
            // The alternate local chat host lives one level below app data.
            let app_data = match state.data_dir.file_name().and_then(|name| name.to_str()) {
                Some("chat-host" | "scheduled-host") => state.data_dir.parent().unwrap_or(&state.data_dir),
                _ => &state.data_dir,
            };
            let page = crate::storage::runs_dir_for_data(app_data).and_then(|runs_dir| {
                crate::agent::transcripts::read_event_page(&runs_dir, &run_id, from_seq, limit)
            });
            match page {
                Ok((events, next_seq, more)) => Response::ChatEvents { events, next_seq, more },
                Err(message) => Response::Err { message },
            }
        }
        Request::CompanionRuns => Response::ChatList { runs: state.chats.companion_runs() },
        Request::CompanionSend { run_id, text } => match state.chats.companion_send(&run_id, &text) {
            Ok(from_seq) => Response::ChatStarted { from_seq },
            Err(message) => Response::Err { message },
        },
        Request::CompanionNew { from_run_id, run_id, text } => match state.chats.companion_new(&from_run_id, &run_id, &text) {
            Ok(from_seq) => Response::ChatStarted { from_seq },
            Err(message) => Response::Err { message },
        },
        Request::CompanionAnswer { run_id, from_seq, card_id, reply } => {
            match state.chats.companion_answer(&run_id, from_seq, &card_id, reply) {
                Ok(answered) => Response::ChatControlled { answered },
                Err(message) => Response::Err { message },
            }
        }
        Request::ChatControl { run_id, control } => match state.chats.control(&run_id, control) {
            Ok(answered) => Response::ChatControlled { answered },
            Err(message) => Response::Err { message },
        },
        Request::Ping => Response::Pong {
            version: env!("CARGO_PKG_VERSION").to_string(),
            pid: std::process::id(),
            protocol: crate::pty_wire::PROTOCOL_VERSION,
            build: crate::pty_wire::build_id().to_string(),
        },
        Request::ReuseOrCd { session_id, cwd } => {
            match state.host.reuse_or_cd(&session_id, cwd.as_deref()) {
                Ok(reused) => Response::Reused { reused },
                Err(message) => Response::Err { message },
            }
        }
        Request::Spawn {
            session_id,
            provider,
            cwd,
            command,
            env,
            task,
            model,
            resume_session_id,
            mission_link,
            detect_session_id,
            coord_secret_sha256,
        } => {
            state.log(&format!("spawn {session_id} ({provider})"));
            let result = state.host.spawn(
                SpawnSpec {
                    session_id,
                    provider,
                    cwd,
                    command,
                    env,
                    task,
                    model,
                    resume_session_id,
                    mission_link,
                    detect_session_id,
                    coord_secret_sha256,
                },
                Some(state.scroll_dir()),
                Arc::new(BroadcastSink {
                    state: state.clone(),
                }),
            );
            match result {
                Ok(()) => Response::Ok,
                Err(message) => Response::Err { message },
            }
        }
        Request::Write { session_id, data } => match state.host.write(&session_id, &data) {
            Ok(wrote) => Response::Wrote { wrote },
            Err(message) => Response::Err { message },
        },
        Request::Resize {
            session_id,
            rows,
            cols,
        } => match state.host.resize(&session_id, rows, cols) {
            Ok(()) => Response::Ok,
            Err(message) => Response::Err { message },
        },
        Request::Stop { session_id } => {
            state.host.stop(&session_id);
            Response::Ok
        }
        Request::Snapshot { session_id } => Response::Snapshot(
            state
                .host
                .snapshot(&session_id, Some(state.scroll_dir()).as_deref()),
        ),
        Request::LiveRows => Response::LiveRows {
            rows: state.host.live_rows(),
        },
        // Keys in memory: only the macOS vault host holds them; anything
        // else — a Linux host behind its wall, the Mac app's own daemon —
        // refuses, so no key reaches a process that would keep it elsewhere.
        Request::SetKeys { keys, scope } => key_memory(Some((keys, scope))),
        Request::KeyManifest => key_memory(None),
        // Handled in handle_client before reaching here (they own the
        // connection's lifecycle, not just a response).
        Request::Auth { .. } | Request::Subscribe | Request::Shutdown => unreachable!(),
    }
}

/// Answer a key-memory request — `Some` replaces the held keys, `None`
/// reads their manifest — when this daemon is the macOS vault host.
#[cfg(target_os = "macos")]
fn key_memory(keys: Option<(crate::pty_wire::SecretKeys, crate::machine_inference::Scope)>) -> Response {
    use crate::secret_wall::vault;
    if !vault::is_host() { return Response::Err { message: KEY_MEMORY_REFUSED.into() }; }
    match keys.map_or_else(|| Ok(vault::held_manifest()), |(keys, scope)| vault::set(keys.0, scope)) {
        Ok(keys) => Response::KeyManifest { keys },
        Err(message) => Response::Err { message },
    }
}

#[cfg(not(target_os = "macos"))]
fn key_memory(_keys: Option<(crate::pty_wire::SecretKeys, crate::machine_inference::Scope)>) -> Response {
    Response::Err { message: KEY_MEMORY_REFUSED.into() }
}

const KEY_MEMORY_REFUSED: &str = "This host does not hold keys in memory";

fn new_state(data_dir: PathBuf, token: String) -> Arc<DaemonState> {
    Arc::new_cyclic(|weak: &std::sync::Weak<DaemonState>| {
        let target = weak.clone();
        let chats = crate::agent::daemon::RunHost::new(data_dir.clone(), Arc::new(move |run_id, seq, event| {
                if let Some(state) = target.upgrade() {
                    state.touch();
                    state.broadcast(&Event::Chat { run_id: run_id.into(), seq, event: event.clone() });
                }
            }));
        let operations = weak.clone();
        chats.set_operation_sink(Arc::new(move |operation| {
            if let Some(state) = operations.upgrade() { state.broadcast(&Event::ChatOperation { operation }); }
        }));
        let changes = weak.clone();
        chats.set_change_sink(Arc::new(move |workspace_root, seq| {
            if let Some(state) = changes.upgrade() {
                state.broadcast(&Event::CoordinationChanged { workspace_root: workspace_root.into(), seq });
            }
        }));
        DaemonState {
            upgrading: Mutex::new(false),
            host: SessionHost::default(),
            chats,
            subscribers: Mutex::new(HashMap::new()),
            next_client: AtomicU64::new(1),
            active_ms: AtomicI64::new(crate::pty_host::now_ms()),
            data_dir,
            token,
        }
    })
}

/// Serve one authenticated request, then drop the socket and the in-memory
/// state. The next request must recover from the host's on-disk journal.
#[cfg(test)]
pub(crate) fn test_round_trip(data: &Path, request: &Request) -> Result<Response, String> {
    let listener = bind_socket(data)?;
    let state = test_state(data.to_owned());
    let server = std::thread::spawn(move || {
        let stream = listener.incoming().next().unwrap().unwrap();
        handle_client(stream, state);
    });
    let reply = crate::pty_client::request(data, request);
    server.join().unwrap();
    let _ = std::fs::remove_file(socket_path(data));
    reply
}

/// Test-only constructor so integration tests can serve without the process
/// lifecycle (idle exit, socket cleanup) of [`daemon_main`].
#[cfg(test)]
pub fn test_state(data_dir: PathBuf) -> Arc<DaemonState> {
    let token = ensure_token(&data_dir).expect("test token");
    new_state(data_dir, token)
}

#[cfg(all(test, unix))]
mod tests {
    #[test]
    fn a_host_that_is_not_the_mac_vault_refuses_keys() {
        // Linux hosts (behind their wall) and the Mac app's own daemon alike.
        let dir = std::env::temp_dir().join(format!("klide-keymem-{}", std::process::id()));
        let state = super::test_state(dir.clone());
        let keys = crate::pty_wire::SecretKeys([("openrouter".to_string(), "sk-or".to_string())].into());
        for request in [crate::pty_wire::Request::SetKeys { keys, scope: Default::default() }, crate::pty_wire::Request::KeyManifest] {
            match super::handle_request(request, &state) {
                crate::pty_wire::Response::Err { message } => assert_eq!(message, super::KEY_MEMORY_REFUSED),
                other => panic!("expected a refusal, got {other:?}"),
            }
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_peer_on_the_same_account_is_the_owner() {
        let (a, b) = super::HostStream::pair().unwrap();
        assert_eq!(super::peer_uid(&a), Some(unsafe { libc::geteuid() }));
        assert!(super::peer_is_owner(&b));
    }

    use super::*;
    use std::io::BufRead;
    use std::time::{Duration, Instant};

    #[test]
    fn socket_directories_must_be_private_owned_directories_without_symlinks() {
        use std::os::unix::fs::{PermissionsExt,symlink};
        let path=std::env::temp_dir().join(format!("klide-directory-{}",crate::agent::transcripts::run_id()));
        std::fs::create_dir(&path).unwrap();
        std::fs::set_permissions(&path,std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(validate_socket_directory(&path).is_ok());
        std::fs::set_permissions(&path,std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(validate_socket_directory(&path).is_err());
        std::fs::set_permissions(&path,std::fs::Permissions::from_mode(0o700)).unwrap();
        let target=path.with_extension("target"); std::fs::rename(&path,&target).unwrap();
        symlink(&target,&path).unwrap(); assert!(validate_socket_directory(&path).is_err());
        std::fs::remove_file(path).unwrap(); std::fs::remove_dir(target).unwrap();
    }

    #[test]
    fn published_token_is_complete_before_a_client_reads_it() {
        let dir = std::env::temp_dir().join(format!(
            "klide-token-publication-{}-{}", std::process::id(), crate::pty_host::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        for attempt in 0..128 {
            let root = dir.join(attempt.to_string());
            std::fs::create_dir_all(&root).unwrap();
            let path = token_path(&root);
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let reader_barrier = barrier.clone();
            let reader = std::thread::spawn(move || {
                reader_barrier.wait();
                let deadline = Instant::now() + Duration::from_secs(5);
                loop {
                    match std::fs::read_to_string(&path) {
                        Ok(token) => return token,
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                            assert!(Instant::now() < deadline, "token was never published");
                            std::thread::yield_now();
                        }
                        Err(error) => panic!("cannot read published token: {error}"),
                    }
                }
            });
            barrier.wait();
            let expected = ensure_token(&root).unwrap();
            let observed = reader.join().unwrap();
            if observed != expected {
                std::fs::remove_dir_all(&dir).unwrap();
                panic!("client read an incomplete token on attempt {attempt}: {} bytes instead of {}", observed.len(), expected.len());
            }
            assert_eq!(ensure_token(&root).unwrap(), expected, "restart preserves the token");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    struct TestServer {
        dir: PathBuf,
        state: Arc<DaemonState>,
    }

    impl TestServer {
        fn start(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "klide-ptyd-{name}-{}-{}",
                std::process::id(),
                crate::pty_host::now_ms()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            let listener = bind_socket(&dir).expect("bind");
            let state = test_state(dir.clone());
            let serve_state = state.clone();
            std::thread::spawn(move || serve(listener, serve_state));
            Self { dir, state }
        }

        /// A raw connection with no auth line — for the refusal tests.
        fn connect_unauthed(&self) -> (BufReader<HostStream>, HostStream) {
            let stream = HostStream::connect(socket_path(&self.dir)).expect("connect");
            (BufReader::new(stream.try_clone().unwrap()), stream)
        }

        fn connect(&self) -> (BufReader<HostStream>, HostStream) {
            let (reader, mut writer) = self.connect_unauthed();
            let auth = Request::Auth {
                token: ensure_token(&self.dir).unwrap(),
            };
            writeln!(writer, "{}", serde_json::to_string(&auth).unwrap()).unwrap();
            (reader, writer)
        }

        fn roundtrip(&self, request: &Request) -> Response {
            let (mut reader, mut writer) = self.connect();
            writeln!(writer, "{}", serde_json::to_string(request).unwrap()).unwrap();
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            serde_json::from_str(&line).expect("response parses")
        }
    }

    impl Drop for TestServer {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(socket_path(&self.dir));
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn ping_reports_version_and_pid() {
        let server = TestServer::start("ping");
        match server.roundtrip(&Request::Ping) {
            Response::Pong { version, pid, .. } => {
                assert_eq!(version, env!("CARGO_PKG_VERSION"));
                assert_eq!(pid, std::process::id());
            }
            _ => panic!("expected pong"),
        }
    }

    #[test]
    fn connections_without_the_token_are_refused_and_closed() {
        let server = TestServer::start("auth");

        // No auth line: the first real request gets an Err and EOF.
        let (mut reader, mut writer) = server.connect_unauthed();
        writeln!(writer, "{}", serde_json::to_string(&Request::Ping).unwrap()).unwrap();
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        assert!(matches!(
            serde_json::from_str::<Response>(&line).unwrap(),
            Response::Err { .. }
        ));
        line.clear();
        assert_eq!(reader.read_line(&mut line).unwrap(), 0, "connection closed");

        // Wrong token: same refusal.
        let (mut reader, mut writer) = server.connect_unauthed();
        let bad = Request::Auth {
            token: "not-the-token".into(),
        };
        writeln!(writer, "{}", serde_json::to_string(&bad).unwrap()).unwrap();
        line.clear();
        reader.read_line(&mut line).unwrap();
        assert!(matches!(
            serde_json::from_str::<Response>(&line).unwrap(),
            Response::Err { .. }
        ));
        line.clear();
        assert_eq!(reader.read_line(&mut line).unwrap(), 0, "connection closed");

        // The token file is private to the user.
        let mode = std::os::unix::fs::MetadataExt::mode(
            &std::fs::metadata(token_path(&server.dir)).unwrap(),
        );
        assert_eq!(mode & 0o777, 0o600, "token file is 0600");
        let sock_mode = std::os::unix::fs::MetadataExt::mode(
            &std::fs::metadata(socket_path(&server.dir)).unwrap(),
        );
        assert_eq!(sock_mode & 0o777, 0o600, "socket file is 0600");
    }

    #[test]
    fn unknown_session_operations_are_calm() {
        let server = TestServer::start("calm");
        match server.roundtrip(&Request::ReuseOrCd {
            session_id: "nope:codex".into(),
            cwd: None,
        }) {
            Response::Reused { reused } => assert!(!reused),
            _ => panic!("expected reused=false"),
        }
        match server.roundtrip(&Request::Write {
            session_id: "nope:codex".into(),
            data: "y".into(),
        }) {
            Response::Wrote { wrote } => assert!(!wrote, "write to dead session is dropped"),
            _ => panic!("expected wrote=false"),
        }
        match server.roundtrip(&Request::Snapshot {
            session_id: "nope:codex".into(),
        }) {
            Response::Snapshot(snap) => {
                assert!(!snap.live);
                assert_eq!(snap.seq, 0);
            }
            _ => panic!("expected snapshot"),
        }
        match server.roundtrip(&Request::LiveRows) {
            Response::LiveRows { rows } => assert!(rows.is_empty()),
            _ => panic!("expected live rows"),
        }
    }

    #[test]
    fn malformed_line_gets_an_err_response_and_the_connection_survives() {
        let server = TestServer::start("badline");
        let (mut reader, mut writer) = server.connect();
        writeln!(writer, "this is not json").unwrap();
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        assert!(matches!(
            serde_json::from_str::<Response>(&line).unwrap(),
            Response::Err { .. }
        ));
        // Same connection still answers real requests.
        line.clear();
        writeln!(writer, "{}", serde_json::to_string(&Request::Ping).unwrap()).unwrap();
        reader.read_line(&mut line).unwrap();
        assert!(matches!(
            serde_json::from_str::<Response>(&line).unwrap(),
            Response::Pong { .. }
        ));
    }

    /// The freeze bug: with a session streaming (broadcasts every ~15ms), a
    /// chunk used to slip out between subscriber registration and the ack —
    /// the client read a Chunk as its "ack", declared the subscribe failed,
    /// and lost that race on every retry. The ack must ALWAYS be the first
    /// line, no matter how hot the broadcast loop is.
    #[test]
    fn subscribe_ack_precedes_events_even_mid_stream() {
        use std::sync::atomic::AtomicBool;
        let server = TestServer::start("ackrace");
        let state = server.state.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_hammer = stop.clone();
        let hammer = std::thread::spawn(move || {
            let mut seq = 0u64;
            while !stop_hammer.load(Ordering::Relaxed) {
                seq += 1;
                state.broadcast(&Event::Chunk {
                    session_id: "hot:codex".into(),
                    data: "x".repeat(64),
                    seq,
                });
            }
        });
        for attempt in 0..20 {
            let (mut reader, mut writer) = server.connect();
            writeln!(
                writer,
                "{}",
                serde_json::to_string(&Request::Subscribe).unwrap()
            )
            .unwrap();
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert!(
                matches!(
                    serde_json::from_str::<Response>(&line),
                    Ok(Response::Subscribed)
                ),
                "attempt {attempt}: first line must be the ack, got: {line}"
            );
            // And the stream is genuinely live: the next line is an event.
            line.clear();
            reader.read_line(&mut line).unwrap();
            assert!(
                serde_json::from_str::<Event>(&line).is_ok(),
                "attempt {attempt}: expected an event after the ack, got: {line}"
            );
        }
        stop.store(true, Ordering::Relaxed);
        hammer.join().unwrap();
    }

    #[test]
    fn stale_socket_file_is_reclaimed() {
        let dir = std::env::temp_dir().join(format!(
            "klide-ptyd-stale-{}-{}",
            std::process::id(),
            crate::pty_host::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(socket_path(&dir).parent().unwrap()).unwrap();
        // A socket file with no listener behind it (daemon was SIGKILLed).
        drop(HostListener::bind(socket_path(&dir)).unwrap());
        assert!(socket_path(&dir).exists());
        // A process another test starts at this instant holds a copy of the
        // listener until it execs, so the socket can outlive the drop.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while HostStream::connect(&socket_path(&dir)).is_ok() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let listener = bind_socket(&dir);
        assert!(listener.is_ok(), "stale socket is removed and rebound: {:?}", listener.err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn second_daemon_refuses_when_first_is_alive() {
        let server = TestServer::start("second");
        let err = bind_socket(&server.dir).expect_err("live socket refuses rebind");
        assert!(err.contains("already serving"));
    }

    /// End-to-end: spawn a real PTY through the socket, subscribe, and watch
    /// its chunks arrive with monotonic seqs; snapshot agrees with the log.
    /// Skipped when no login shell is available (bare CI).
    #[test]
    fn spawn_streams_chunks_to_subscribers() {
        if std::env::var("SHELL").is_err() && !std::path::Path::new("/bin/zsh").exists() {
            eprintln!("skipping: no shell available");
            return;
        }
        let server = TestServer::start("spawn");
        // Subscribe first so no chunk is missed.
        let (mut event_reader, mut event_writer) = server.connect();
        writeln!(
            event_writer,
            "{}",
            serde_json::to_string(&Request::Subscribe).unwrap()
        )
        .unwrap();
        let mut line = String::new();
        event_reader.read_line(&mut line).unwrap();
        assert!(matches!(
            serde_json::from_str::<Response>(&line).unwrap(),
            Response::Subscribed
        ));

        match server.roundtrip(&Request::Spawn {
            session_id: "convo-e2e:custom".into(),
            provider: "custom".into(),
            cwd: None,
            command: "printf 'klide-ptyd-e2e'; exit 0".into(),
            env: vec![],
            task: Some("e2e".into()),
            model: None,
            resume_session_id: None,
            mission_link: None,
            detect_session_id: false,
            coord_secret_sha256: None,
        }) {
            Response::Ok => {}
            Response::Err { message } => panic!("spawn failed: {message}"),
            _ => panic!("expected ok"),
        }

        // Collect events until the exit lands (the shell may chunk output
        // arbitrarily); a stuck test dies on the read timeout below.
        event_reader
            .get_ref()
            .set_read_timeout(Some(std::time::Duration::from_secs(15)))
            .unwrap();
        let mut output = String::new();
        let mut last_seq = 0u64;
        loop {
            line.clear();
            if event_reader.read_line(&mut line).unwrap_or(0) == 0 {
                panic!("event stream ended before exit; got so far: {output:?}");
            }
            match serde_json::from_str::<Event>(&line).expect("event parses") {
                Event::Chunk { data, seq, .. } => {
                    assert!(seq > last_seq, "seqs are monotonic");
                    last_seq = seq;
                    output.push_str(&data);
                }
                Event::Exit {
                    session_id,
                    outcome,
                } => {
                    assert_eq!(session_id, "convo-e2e:custom");
                    assert_eq!(outcome.exit_code, 0);
                    assert!(!outcome.stop_requested);
                    break;
                }
                Event::ExternalId { .. }
                | Event::Chat { .. }
                | Event::ChatOperation { .. }
                | Event::CoordinationChanged { .. } => {}
            }
        }
        assert!(
            output.contains("klide-ptyd-e2e"),
            "printf output arrived via events: {output:?}"
        );

        // After exit the session is gone but the persisted log still replays.
        match server.roundtrip(&Request::Snapshot {
            session_id: "convo-e2e:custom".into(),
        }) {
            Response::Snapshot(snap) => {
                assert!(!snap.live);
                assert!(snap.data.contains("klide-ptyd-e2e"));
            }
            _ => panic!("expected snapshot"),
        }
    }
}

#[cfg(all(test,windows))]
mod windows_tests {
    use super::*;
    #[test]
    fn private_windows_socket_refuses_missing_auth_and_accepts_the_local_client() {
        let data=std::env::temp_dir().join(format!("klide-private-socket-{}",crate::agent::transcripts::run_id()));
        let listener=bind_socket(&data).unwrap();
        let state=new_state(data.clone(),ensure_token(&data).unwrap());
        let server=std::thread::spawn(move||{
            for _ in 0..2 {let (stream,_)=listener.accept().unwrap();handle_client(stream,state.clone());}
        });
        let mut raw=HostStream::connect(socket_path(&data)).unwrap();
        raw.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
        writeln!(raw,"{{\"type\":\"ping\"}}").unwrap();
        let reply=crate::pty_wire::read_line_capped(&mut BufReader::new(raw)).unwrap().unwrap();
        assert!(matches!(serde_json::from_str::<Response>(&reply).unwrap(),Response::Err{..}));
        assert!(matches!(crate::pty_client::request(&data,&Request::Ping).unwrap(),Response::Pong{..}));
        server.join().unwrap();
        std::fs::remove_file(socket_path(&data)).unwrap();std::fs::remove_dir_all(data).unwrap();
    }
}
