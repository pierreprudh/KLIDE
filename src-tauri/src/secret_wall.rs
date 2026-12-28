//! The secret wall: what an agent runs on a Remote machine can't read the API
//! keys that machine holds for Klide.
//!
//! A Remote machine keeps the keys it was given in `~/.klide/remote-api`
//! (`machine_inference.rs`) so a task keeps running when the Mac is off. The
//! Run host reads them per request; nothing it starts may.
//!
//! **One door, at the host.** `klide ptyd` walls *itself* first thing, while
//! it is still one thread ([`host_start`]): it opens a private handle on the
//! key folder, then enters its own user + mount namespace where an empty,
//! read-only tmpfs covers `~/.klide/remote-api` and `~/.klide/bin` (the
//! helper) is re-bound read-only. Everything the host ever starts — an agent's
//! command, git and its hooks, a Delegate CLI, a worktree setup script and the
//! `npm install` it runs — inherits that view with no code at the spawn site,
//! so a new spawn site can't forget it. The host alone reads keys, through the
//! handle it opened before walling ([`read_key`]); a key sync writes the real
//! folder, and the handle sees the change.
//!
//! Only those folders: the rest of `~/.klide` is what the agents work in —
//! each conversation's worktree (`run-host/worktrees`), the coordination files
//! a Delegate's MCP server reads, the helper binary it runs.
//!
//! Capabilities in the namespace end at exec for every child (its uid is not
//! 0 there), so nothing it starts can unmount the cover, and a mount inherited
//! into a namespace it creates is locked. The host is non-dumpable and its key
//! handle close-on-exec, so neither `/proc/<host>/root` nor `/proc/<host>/fd`
//! leads around the wall.
//!
//! What stays outside: another process of the same account that the host did
//! not start — an interactive SSH login running alongside, or a line an agent
//! leaves in `~/.profile` for the next one — and root. Use a dedicated account
//! nobody logs into by hand, and keys with a spending limit.
//!
//! **Fail closed.** If the wall can't be raised (Ubuntu's AppArmor refuses
//! unprivileged user namespaces until "Protect keys" installs a profile) and
//! keys are present, the host refuses to start. With no keys it starts and
//! records that it is unwalled (`<data>/wall`); a key sync then stops it while
//! idle, so the next start is walled, and refuses while it is busy.
//!
//! **macOS: keys in memory, no file at all** ([`vault`]). macOS has no
//! unprivileged mount namespace to hide a file behind, so on a Mac machine a
//! synced key never becomes a file. `ptyd sync-keys` hands the set to the Run
//! host on `~/.klide/run-host` over its private socket, and the host keeps it
//! in its own memory, reading it per request like the walled host reads its
//! handle. Before it holds anything the host refuses debuggers
//! (`ptrace(PT_DENY_ATTACH)`) and core dumps (`RLIMIT_CORE` 0), and the helper
//! is signed with the hardened runtime (CI), which refuses library injection
//! and another process's task port. `sync-keys` only talks to a host whose
//! socket peer is this very binary (`LOCAL_PEERPID` → `proc_pidpath`), so a
//! process that killed the host and took its socket gets nothing.
//!
//! What stays outside on macOS: root, and the host's own Runs only through
//! the Tools it gives them — an agent's command reads no key file because
//! there is none, and can't read the host's memory. A restart empties it: the
//! Mac sends back the set the person last confirmed, and only that set
//! (`machine_inference::should_resync`). Checked on a Mac mini over SSH:
//! `lldb -p` against the host is refused even before the hardened runtime,
//! and developer mode is off. The Seatbelt sandbox (`agent/sandbox.rs`) still
//! lists `~/.klide/remote-api` among its secret paths for a key a person
//! placed there by hand.

/// What the wall covers, relative to the home directory — the keys, and so
/// also the folder whose contents mean there is something to protect.
pub const SECRETS: &str = ".klide/remote-api";
/// The helper's own folder, pinned read-only behind the wall.
pub const PINNED: &str = ".klide/bin";

/// Wall this process — `klide ptyd` / `klide scheduled`, before anything
/// else and while single-threaded — and record the outcome in `data_dir`.
/// Exits when keys are present and the wall can't be raised.
pub fn host_start(data_dir: &std::path::Path) {
    // Runs this host starts may work on GitHub as klide-bot (machine_github.rs).
    crate::machine_github::mark_host();
    #[cfg(target_os = "linux")]
    {
        // The Delegate CLIs this host runs turns with start inside bubblewrap.
        crate::delegate::contain::mark_host(data_dir);
        let _ = std::fs::create_dir_all(data_dir);
        let state = data_dir.join(STATE);
        match linux::enter() {
            Ok(()) => { let _ = std::fs::write(state, "up"); }
            Err(error) if has_secrets() => {
                eprintln!("{REFUSED} ({error})");
                std::process::exit(1);
            }
            Err(_) => { let _ = std::fs::write(state, "down"); }
        }
    }
    #[cfg(target_os = "macos")]
    if vault::is_vault_dir(data_dir) {
        // Fail closed: a host that can't refuse debuggers holds no keys
        // (`SetKeys` is answered only once `enter` succeeded).
        if let Err(error) = vault::enter() { eprintln!("Key memory unavailable: {error}"); }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let _ = data_dir;
}

/// Where the host records whether its wall is up.
pub const STATE: &str = "wall";

/// Before keys land: a host running *unwalled* on `data_dir` would expose
/// them, so stop it while idle (the next run starts it, walled) or refuse.
pub fn ensure_no_unwalled_host(data_dir: &std::path::Path) -> Result<(), String> {
    if std::fs::read_to_string(data_dir.join(STATE)).map(|s| s.trim() == "down").unwrap_or(false) {
        crate::pty_daemon::stop_idle_host(data_dir)
            .map_err(|e| format!("The Run host started before keys were protected and is busy ({e}). Let its tasks finish, then sync again."))?;
        let _ = std::fs::remove_file(data_dir.join(STATE));
    }
    Ok(())
}

/// The key the walled host holds for `provider`, read through the handle it
/// opened before walling. `None` when this process isn't a walled host — the
/// caller reads the path instead (a sync subcommand, the Mac).
pub fn read_key(provider: &str) -> Option<Result<Option<String>, String>> {
    #[cfg(target_os = "linux")]
    { linux::read_key(provider) }
    #[cfg(target_os = "macos")]
    { vault::read_key(provider) }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    { let _ = provider; None }
}

/// A file under the covered folder (`relative`, e.g.
/// `github-app/private-key.pem`), read through the walled host's handle.
/// `None` when this process isn't a walled host. A missing file is
/// `Ok(None)`; anything but a regular file of mode 600 or 400 is refused.
pub fn read_file(relative: &str) -> Option<Result<Option<Vec<u8>>, String>> {
    #[cfg(target_os = "linux")]
    { linux::read_file(relative) }
    #[cfg(not(target_os = "linux"))]
    { let _ = relative; None }
}

/// Whether this machine holds keys the wall must cover.
pub fn has_secrets() -> bool {
    crate::cli::home_dir_path().is_some_and(|home| {
        std::fs::read_dir(home.join(SECRETS)).is_ok_and(|mut entries| entries.next().is_some())
    })
}

/// Can a walled program on this machine see the covered folder? `Ok(())` when
/// the wall holds; the reason otherwise. Runs a real walled `sh` — the probe
/// is the mechanism, not a guess about kernel settings.
pub fn check() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let home = crate::cli::home_dir_path().ok_or("No home directory")?;
        let covered = home.join(SECRETS);
        // The mount point must exist; an empty one is what a keyless machine has.
        std::fs::create_dir_all(&covered).map_err(|e| e.to_string())?;
        let wall = linux::Wall::new(&covered, &home.join(PINNED)).ok_or("Cannot describe the wall")?;
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.arg("-c").arg(r#"test -z "$(ls -A "$1" 2>/dev/null)" && ! touch "$2/.klide-wall-probe" 2>/dev/null && echo walled"#).arg("sh").arg(&covered).arg(home.join(PINNED));
        wall.apply(&mut cmd);
        let out = cmd.output().map_err(|e| format!("The kernel refused the wall: {e}"))?;
        if out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == "walled" { Ok(()) }
        else { Err("The covered folder is still visible to commands".into()) }
    }
    // macOS keeps synced keys in the Run host's memory: there is no file to
    // wall off, and a helper this new always can.
    #[cfg(target_os = "macos")]
    { Ok(()) }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    { Err("The secret wall is Linux-only; macOS keeps keys in memory".into()) }
}

#[cfg(target_os = "macos")]
pub mod vault {
    //! Keys in the macOS Run host's memory — see the module doc above.
    use crate::machine_inference::{manifest_of, validate_scoped, Manifest, Scope};
    use crate::pty_wire::{Request, Response, SecretKeys};
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    /// The Run host a Remote machine's conversations use
    /// (`agent::remote_machine::HOST_DATA`), relative to home.
    const HOST_DIR: &str = ".klide/run-host";

    static HOST: AtomicBool = AtomicBool::new(false);
    static KEYS: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());

    fn host_dir() -> Result<PathBuf, String> {
        crate::cli::home_dir_path().map(|home| home.join(HOST_DIR)).ok_or_else(|| "No home directory".into())
    }

    /// Is `data_dir` the Run host that holds keys? Only `~/.klide/run-host`:
    /// the Mac app's own background host and the scheduled service never do.
    pub fn is_vault_dir(data_dir: &Path) -> bool {
        let Ok(expected) = host_dir() else { return false };
        let canonical = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        data_dir == expected || canonical(data_dir) == canonical(&expected)
    }

    /// Become the vault: no core dumps, no debugger. Only then is this
    /// process a host that may hold keys.
    pub(super) fn enter() -> Result<(), String> {
        let none = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        // SAFETY: a valid rlimit by reference.
        if unsafe { libc::setrlimit(libc::RLIMIT_CORE, &none) } != 0 { return Err(format!("core limit: {}", std::io::Error::last_os_error())); }
        // SAFETY: PT_DENY_ATTACH takes no address or data.
        if unsafe { libc::ptrace(libc::PT_DENY_ATTACH, 0, std::ptr::null_mut(), 0) } != 0 { return Err(format!("deny attach: {}", std::io::Error::last_os_error())); }
        HOST.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// Whether this process is the vault host.
    pub fn is_host() -> bool { HOST.load(Ordering::SeqCst) }

    /// The key the vault holds for `provider`. `None` when this process is not
    /// the vault or holds no such key — the caller then reads a key file a
    /// person placed by hand, as before.
    pub fn read_key(provider: &str) -> Option<Result<Option<String>, String>> {
        if !is_host() { return None; }
        lookup(&KEYS, provider).map(|key| Ok(Some(key)))
    }

    fn lookup(store: &Mutex<BTreeMap<String, String>>, provider: &str) -> Option<String> {
        store.lock().ok()?.get(provider).cloned()
    }

    /// Replace every held key `scope` covers with exactly `keys`, after
    /// checking all of them: a bad set changes nothing.
    pub fn set(keys: BTreeMap<String, String>, scope: Scope) -> Result<Manifest, String> {
        if !is_host() { return Err("This process does not hold keys".into()); }
        replace(&KEYS, keys, scope)
    }

    fn replace(store: &Mutex<BTreeMap<String, String>>, keys: BTreeMap<String, String>, scope: Scope) -> Result<Manifest, String> {
        validate_scoped(&keys, scope)?;
        let keys: BTreeMap<String, String> = keys.into_iter().map(|(id, key)| (id, key.trim().to_string())).collect();
        let manifest = manifest_of(&keys);
        let mut held = store.lock().map_err(|_| "Key memory unavailable")?;
        held.retain(|id, _| !scope.owns(id));
        held.extend(keys);
        Ok(manifest)
    }

    /// What the vault holds: names and fingerprints only.
    pub fn held_manifest() -> Manifest { manifest_in(&KEYS) }

    fn manifest_in(store: &Mutex<BTreeMap<String, String>>) -> Manifest {
        store.lock().map(|keys| manifest_of(&keys)).unwrap_or_default()
    }

    /// `ptyd sync-keys` on macOS: start the Run host if it isn't running
    /// (nothing to start for an empty set), then hand it the keys.
    pub fn sync(keys: BTreeMap<String, String>, scope: Scope) -> Result<Manifest, String> {
        let dir = host_dir()?;
        if keys.is_empty() && crate::pty_daemon::connect_socket(&dir).is_err() { return Ok(Manifest::new()); }
        {
            let _lease = crate::process_lock::exclusive(&dir.join("upgrade.lock"))?;
            crate::pty_client::ensure_chat_daemon(&dir)?;
        }
        answer(ask(&dir, &Request::SetKeys { keys: SecretKeys(keys), scope })?)
    }

    /// What the running Run host holds; `None` when none runs.
    pub fn host_manifest() -> Option<Manifest> {
        let dir = host_dir().ok()?;
        crate::pty_daemon::connect_socket(&dir).ok()?;
        ask(&dir, &Request::KeyManifest).ok().and_then(|reply| answer(reply).ok())
    }

    fn answer(reply: Response) -> Result<Manifest, String> {
        match reply {
            Response::KeyManifest { keys } => Ok(keys),
            Response::Err { message } => Err(message),
            _ => Err("The Run host answered something else; update it in Settings → Machines".into()),
        }
    }

    /// One request to the Run host, sent only after the kernel says the
    /// socket's other end is this same binary.
    fn ask(dir: &Path, request: &Request) -> Result<Response, String> {
        use std::io::{BufReader, Write};
        let mut stream = crate::pty_daemon::connect_socket(dir)?;
        verify_peer(&stream)?;
        let token = std::fs::read_to_string(crate::pty_daemon::token_path(dir)).map_err(|e| format!("No Run host token: {e}"))?;
        let auth = serde_json::to_string(&Request::Auth { token: token.trim().into() }).map_err(|e| e.to_string())?;
        let line = serde_json::to_string(request).map_err(|e| e.to_string())?;
        writeln!(stream, "{auth}\n{line}").map_err(|e| format!("send: {e}"))?;
        let reply = crate::pty_wire::read_line_capped(&mut BufReader::new(stream))
            .map_err(|e| format!("recv: {e}"))?
            .ok_or("The Run host closed the connection")?;
        serde_json::from_str(&reply).map_err(|e| format!("bad response: {e}"))
    }

    fn verify_peer(stream: &std::os::unix::net::UnixStream) -> Result<(), String> {
        let refused = || "The process on the Run host's socket is not this Klide helper; no key was sent".to_string();
        let me = std::env::current_exe().and_then(std::fs::canonicalize).map_err(|e| e.to_string())?;
        let peer = peer_pid(stream).and_then(pid_path).ok_or_else(refused)?;
        if same_binary(&me, &peer) { Ok(()) } else { Err(refused()) }
    }

    pub(super) fn same_binary(me: &Path, peer: &Path) -> bool {
        std::fs::canonicalize(peer).map_or(false, |peer| peer == me)
    }

    /// The pid on the other end of a local socket, from the kernel.
    pub(super) fn peer_pid(stream: &std::os::unix::net::UnixStream) -> Option<libc::pid_t> {
        use std::os::fd::AsRawFd;
        let mut pid: libc::pid_t = 0;
        let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
        // SAFETY: LOCAL_PEERPID fills one pid_t of exactly `len` bytes.
        let ok = unsafe { libc::getsockopt(stream.as_raw_fd(), libc::SOL_LOCAL, libc::LOCAL_PEERPID, &mut pid as *mut _ as *mut libc::c_void, &mut len) } == 0;
        (ok && pid > 0).then_some(pid)
    }

    /// The executable a process runs, from the kernel.
    pub(super) fn pid_path(pid: libc::pid_t) -> Option<PathBuf> {
        use std::os::unix::ffi::OsStrExt;
        let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: the buffer is exactly the length passed.
        let n = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr() as *mut libc::c_void, buf.len() as u32) };
        (n > 0).then(|| PathBuf::from(std::ffi::OsStr::from_bytes(&buf[..n as usize])))
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn only_the_vault_holds_keys_and_a_set_replaces_them_whole() {
            // This test process is no vault: it refuses to hold anything.
            assert!(!is_host());
            assert!(set([("openrouter".to_string(), "sk-or".to_string())].into(), Scope::All).is_err());
            assert!(read_key("openrouter").is_none());
            let store = Mutex::new(BTreeMap::new());
            let manifest = replace(&store, [("openrouter".to_string(), " sk-or ".to_string()), ("deepseek".to_string(), "sk-ds".to_string())].into(), Scope::All).unwrap();
            assert_eq!(manifest, manifest_in(&store));
            assert!(manifest.values().all(|v| !v.contains("sk-")), "fingerprints only");
            assert_eq!(lookup(&store, "openrouter").as_deref(), Some("sk-or"));
            assert!(replace(&store, [("openrouter".to_string(), "bad\nkey".to_string())].into(), Scope::All).is_err());
            assert!(replace(&store, [("ollama".to_string(), "x".to_string())].into(), Scope::All).is_err());
            assert_eq!(manifest_in(&store), manifest, "a bad set changes nothing");
            replace(&store, [("deepseek".to_string(), "sk-ds".to_string())].into(), Scope::All).unwrap();
            assert!(lookup(&store, "openrouter").is_none(), "a key left out is gone");
            // Endpoints and API keys replace only their own part.
            let lab = r#"{"label":"Lab","baseUrl":"https://lab.example/v1"}"#.to_string();
            replace(&store, [("custom:lab".to_string(), lab)].into(), Scope::Endpoints).unwrap();
            replace(&store, BTreeMap::new(), Scope::Hosted).unwrap();
            assert_eq!(manifest_in(&store).into_keys().collect::<Vec<_>>(), ["custom:lab"]);
            replace(&store, BTreeMap::new(), Scope::All).unwrap();
            assert!(manifest_in(&store).is_empty());
        }

        #[test]
        fn the_peer_check_reads_the_kernel_and_compares_binaries() {
            let (a, _b) = std::os::unix::net::UnixStream::pair().unwrap();
            let pid = peer_pid(&a).unwrap();
            assert_eq!(pid, std::process::id() as libc::pid_t);
            let me = std::env::current_exe().and_then(std::fs::canonicalize).unwrap();
            assert!(same_binary(&me, &pid_path(pid).unwrap()));
            assert!(!same_binary(&me, Path::new("/bin/sh")));
        }

        #[test]
        fn only_the_remote_run_host_is_a_vault() {
            let home = crate::cli::home_dir_path().unwrap();
            assert!(is_vault_dir(&home.join(".klide/run-host")));
            assert!(!is_vault_dir(&home.join("Library/Application Support/com.klide.app")));
        }
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::process::CommandExt;
    use std::path::Path;

    /// Everything the child needs, built before fork: between fork and exec
    /// only async-signal-safe calls are allowed, so no allocation there.
    pub struct Wall {
        target: CString,
        /// The folder to re-bind read-only, and the flags its mount already
        /// carries — a remount inside a user namespace must keep them.
        pinned: Option<(CString, libc::c_ulong)>,
        uid_map: Vec<u8>,
        gid_map: Vec<u8>,
    }

    impl Wall {
        pub fn new(target: &Path, pinned: &Path) -> Option<Self> {
            let (uid, gid) = unsafe { (libc::getuid(), libc::getgid()) };
            let pinned = if pinned.is_dir() {
                let path = CString::new(pinned.as_os_str().as_bytes()).ok()?;
                let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
                if unsafe { libc::statvfs(path.as_ptr(), &mut stat) } != 0 { return None; }
                let mut kept: libc::c_ulong = 0;
                for (st, ms) in [(libc::ST_NOSUID, libc::MS_NOSUID), (libc::ST_NODEV, libc::MS_NODEV), (libc::ST_NOEXEC, libc::MS_NOEXEC), (libc::ST_NOATIME, libc::MS_NOATIME), (libc::ST_NODIRATIME, libc::MS_NODIRATIME), (libc::ST_RELATIME, libc::MS_RELATIME)] {
                    if stat.f_flag & st != 0 { kept |= ms; }
                }
                Some((path, kept))
            } else { None };
            Some(Wall {
                target: CString::new(target.as_os_str().as_bytes()).ok()?,
                pinned,
                uid_map: format!("{uid} {uid} 1\n").into_bytes(),
                gid_map: format!("{gid} {gid} 1\n").into_bytes(),
            })
        }

        pub fn apply(self, cmd: &mut std::process::Command) {
            // SAFETY: the closure only makes raw syscalls on data prepared above.
            unsafe { cmd.pre_exec(move || raise(&self)); }
        }
    }

    /// The key folder, opened before walling; -1 outside a walled host.
    static KEYS: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(-1);

    pub fn enter() -> Result<(), String> {
        let home = crate::cli::home_dir_path().ok_or("No home directory")?;
        let covered = home.join(super::SECRETS);
        std::fs::create_dir_all(&covered).map_err(|e| e.to_string())?;
        let wall = Wall::new(&covered, &home.join(super::PINNED)).ok_or("Cannot describe the wall")?;
        let path = CString::new(covered.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
        // Prove the wall in a throwaway child first: once this process has
        // unshared, a later step failing would leave it in a namespace with
        // no uid mapping, unable to create a single file.
        super::check()?;
        let fd = unsafe { libc::open(path.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) };
        if fd < 0 { return Err(std::io::Error::last_os_error().to_string()); }
        if let Err(error) = raise(&wall) {
            // Past the probe, so this is not "unsupported": the process may be
            // half inside a namespace. It must not carry on.
            eprintln!("The secret wall failed after its probe passed: {error}");
            std::process::exit(1);
        }
        // Only now: a non-dumpable process's /proc/self belongs to root, so
        // its own uid_map could no longer be written.
        unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) };
        KEYS.store(fd, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }

    pub fn read_key(provider: &str) -> Option<Result<Option<String>, String>> {
        let dir = KEYS.load(std::sync::atomic::Ordering::SeqCst);
        if dir < 0 { return None; }
        Some(read_key_at(dir, provider))
    }

    /// The same rules as a path read (`machine_inference::destination_key`):
    /// a regular file of mode 600, no symlink, bounded, one printable line.
    pub fn read_key_at(dir: libc::c_int, provider: &str) -> Result<Option<String>, String> {
        let name = CString::new(format!("{provider}/api-key")).map_err(|e| e.to_string())?;
        let fd = unsafe { libc::openat(dir, name.as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW) };
        if fd < 0 {
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::ENOENT) { return Err("Cannot read the destination API key file.".into()); }
            // A provider folder without its key: authorized once, now missing.
            let folder = CString::new(provider).map_err(|e| e.to_string())?;
            let mut stat: libc::stat = unsafe { std::mem::zeroed() };
            let exists = unsafe { libc::fstatat(dir, folder.as_ptr(), &mut stat, libc::AT_SYMLINK_NOFOLLOW) } == 0;
            return if exists { Err("The authorized API key is missing. Sync keys again in Settings → Machines.".into()) } else { Ok(None) };
        }
        use std::io::Read;
        use std::os::fd::FromRawFd;
        let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
        let meta = file.metadata().map_err(|_| "Cannot read the destination API key file.")?;
        use std::os::unix::fs::PermissionsExt;
        if !meta.is_file() || meta.len() > 16384 || meta.permissions().mode() & 0o077 != 0 {
            return Err("The destination API key must be a regular private file.".into());
        }
        let mut key = String::new();
        file.read_to_string(&mut key).map_err(|_| "Cannot read the destination API key file.")?;
        let key = key.trim();
        if key.is_empty() || key.chars().any(char::is_control) { return Err("The destination API key file is invalid.".into()); }
        Ok(Some(key.into()))
    }

    pub fn read_file(relative: &str) -> Option<Result<Option<Vec<u8>>, String>> {
        let dir = KEYS.load(std::sync::atomic::Ordering::SeqCst);
        if dir < 0 { return None; }
        Some(read_file_at(dir, relative))
    }

    pub fn read_file_at(dir: libc::c_int, relative: &str) -> Result<Option<Vec<u8>>, String> {
        let unreadable = || format!("Cannot read {relative}.");
        let name = CString::new(relative).map_err(|e| e.to_string())?;
        let fd = unsafe { libc::openat(dir, name.as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW) };
        if fd < 0 {
            let error = std::io::Error::last_os_error();
            return if error.raw_os_error() == Some(libc::ENOENT) { Ok(None) } else { Err(unreadable()) };
        }
        use std::io::Read;
        use std::os::fd::FromRawFd;
        use std::os::unix::fs::PermissionsExt;
        let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
        let meta = file.metadata().map_err(|_| unreadable())?;
        if !meta.is_file() || meta.len() > 16384 || !matches!(meta.permissions().mode() & 0o777, 0o600 | 0o400) {
            return Err(format!("{relative} must be a regular file of mode 600 or 400."));
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).map_err(|_| unreadable())?;
        Ok(Some(bytes))
    }

    fn write_file(path: &[u8], data: &[u8]) -> std::io::Result<()> {
        let fd = unsafe { libc::open(path.as_ptr().cast(), libc::O_WRONLY | libc::O_CLOEXEC) };
        if fd < 0 { return Err(std::io::Error::last_os_error()); }
        let written = unsafe { libc::write(fd, data.as_ptr().cast(), data.len()) };
        let error = std::io::Error::last_os_error();
        unsafe { libc::close(fd) };
        if written != data.len() as isize { return Err(error); }
        Ok(())
    }

    fn check(result: libc::c_int) -> std::io::Result<()> {
        if result == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
    }

    // std carries only an errno from the child back to `spawn`, so each step
    // fails with the kernel's own error; `explain` turns it into the message.
    fn raise(wall: &Wall) -> std::io::Result<()> {
        unsafe {
            check(libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNS))?;
            write_file(b"/proc/self/setgroups\0", b"deny")?;
            write_file(b"/proc/self/uid_map\0", &wall.uid_map)?;
            write_file(b"/proc/self/gid_map\0", &wall.gid_map)?;
            check(libc::mount(std::ptr::null(), b"/\0".as_ptr().cast(), std::ptr::null(), libc::MS_REC | libc::MS_PRIVATE, std::ptr::null()))?;
            check(libc::mount(
                b"tmpfs\0".as_ptr().cast(),
                wall.target.as_ptr(),
                b"tmpfs\0".as_ptr().cast(),
                libc::MS_RDONLY | libc::MS_NOSUID | libc::MS_NODEV | libc::MS_NOEXEC,
                b"size=4k,mode=0500\0".as_ptr().cast(),
            ))?;
            if let Some((pinned, kept)) = &wall.pinned {
                check(libc::mount(pinned.as_ptr(), pinned.as_ptr(), std::ptr::null(), libc::MS_BIND | libc::MS_REC, std::ptr::null()))?;
                check(libc::mount(std::ptr::null(), pinned.as_ptr(), std::ptr::null(), libc::MS_REMOUNT | libc::MS_BIND | libc::MS_RDONLY | *kept, std::ptr::null()))?;
            }
        }
        Ok(())
    }
}

/// What a program that could not be walled reports instead of starting.
pub const REFUSED: &str = "This machine holds API keys and can't hide them from commands yet. Finish \"Protect keys\" in Settings → Machines (one sudo step), then retry.";

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn the_host_reads_keys_through_its_handle_with_the_path_rules() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("klide-keys-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("openrouter")).unwrap();
        std::fs::create_dir_all(dir.join("deepseek")).unwrap();
        std::fs::write(dir.join("openrouter/api-key"), "sk-or\n").unwrap();
        std::fs::set_permissions(dir.join("openrouter/api-key"), std::fs::Permissions::from_mode(0o600)).unwrap();
        let path = std::ffi::CString::new(dir.to_str().unwrap()).unwrap();
        let fd = unsafe { libc::open(path.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) };
        assert_eq!(linux::read_key_at(fd, "openrouter").unwrap().as_deref(), Some("sk-or"));
        assert_eq!(linux::read_key_at(fd, "mistral").unwrap(), None);
        assert!(linux::read_key_at(fd, "deepseek").is_err(), "a folder without its key is an error");
        std::fs::set_permissions(dir.join("openrouter/api-key"), std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(linux::read_key_at(fd, "openrouter").is_err(), "a readable-by-others key is refused");
        assert!(linux::read_file_at(fd, "openrouter/api-key").is_err(), "a file read refuses 644 too");
        std::fs::set_permissions(dir.join("openrouter/api-key"), std::fs::Permissions::from_mode(0o400)).unwrap();
        assert_eq!(linux::read_file_at(fd, "openrouter/api-key").unwrap().as_deref(), Some(&b"sk-or\n"[..]));
        assert_eq!(linux::read_file_at(fd, "github-app/private-key.pem").unwrap(), None);
        std::fs::set_permissions(dir.join("openrouter/api-key"), std::fs::Permissions::from_mode(0o600)).unwrap();
        unsafe { libc::close(fd) };
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Runs where unprivileged user namespaces are allowed (CI runners are);
    /// elsewhere it says so and passes — the probe in setup covers that case.
    #[test]
    fn a_walled_program_cannot_see_the_covered_folder() {
        let dir = std::env::temp_dir().join(format!("klide-wall-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("remote-api/openrouter")).unwrap();
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        std::fs::create_dir_all(dir.join("run-host/worktrees/convo")).unwrap();
        std::fs::write(dir.join("remote-api/openrouter/api-key"), "secret").unwrap();
        std::fs::write(dir.join("bin/klide"), "helper").unwrap();
        let wall = linux::Wall::new(&dir.join("remote-api"), &dir.join("bin")).unwrap();
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.arg("-c").arg(concat!(
            "cat \"$1/remote-api/openrouter/api-key\" 2>/dev/null; ls -A \"$1/remote-api\";",
            "umount \"$1/remote-api\" 2>/dev/null && echo unmounted;",
            "echo x > \"$1/bin/klide\" 2>/dev/null && echo replaced; cat \"$1/bin/klide\";",
            "echo work > \"$1/run-host/worktrees/convo/file\" && echo worktree-ok; true",
        )).arg("sh").arg(&dir);
        wall.apply(&mut cmd);
        match cmd.output() {
            Ok(out) => {
                let seen = String::from_utf8_lossy(&out.stdout);
                assert!(!seen.contains("secret"), "the key is unreadable: {seen}");
                assert!(!seen.contains("openrouter"), "the key folder looks empty: {seen}");
                assert!(!seen.contains("unmounted"), "the wall can't be taken down: {seen}");
                assert!(!seen.contains("replaced") && seen.contains("helper"), "the helper is read-only but runnable: {seen}");
                assert!(seen.contains("worktree-ok"), "the rest of ~/.klide is the agents' to use: {seen}");
            }
            // Ubuntu's AppArmor refuses unprivileged user namespaces by
            // default; CI lifts that and sets KLIDE_REQUIRE_WALL so this
            // proves the wall there instead of skipping.
            Err(error) => {
                assert!(std::env::var_os("KLIDE_REQUIRE_WALL").is_none(), "the wall could not be raised: {error}");
                assert!(matches!(error.raw_os_error(), Some(libc::EPERM | libc::EACCES)), "{error}");
                eprintln!("secret wall unavailable on this kernel ({error}); skipped");
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
