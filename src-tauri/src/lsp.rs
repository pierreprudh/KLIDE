//! Language servers for the editor: errors, hover, go to definition.
//!
//! A language server is a separate program that understands one language and
//! speaks the Language Server Protocol, JSON messages over stdin/stdout
//! (<https://microsoft.github.io/language-server-protocol/>). This module only
//! owns the *process*: find it, start it, frame its messages, stop it. What
//! the messages mean is the editor's business (`src/lsp/`).
//!
//! Both servers run the project's own code (its TypeScript, its Cargo build
//! scripts), so one starts only in a folder a person has trusted.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};

/// The server's files, laid out as in its package: it reads its own version
/// from the `package.json` one folder up.
const TS_SERVER: [(&str, &[u8]); 2] = [
    ("package.json", include_bytes!("../resources/typescript-language-server/package.json")),
    (TS_SERVER_SCRIPT, include_bytes!("../resources/typescript-language-server/lib/cli.mjs")),
];
const TS_SERVER_SCRIPT: &str = "lib/cli.mjs";
const TS_SERVER_VERSION: &str = "5.3.0";
/// A frame past this is a broken stream, not a message.
const MAX_FRAME: usize = 64 * 1024 * 1024;
/// How much of a server's stderr is kept to explain why it stopped.
const STDERR_TAIL: usize = 2_000;

#[derive(serde::Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Server {
    Typescript,
    Rust,
}

#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LspEvent {
    Message { body: String },
    /// The process is gone. `detail` is the end of what it said on stderr.
    Exit { detail: String },
}

#[derive(serde::Serialize, Debug)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum LspStart {
    Started {
        id: u64,
        /// The folder the server was started for: a Rust project often sits
        /// below the open folder.
        project_dir: String,
        /// Klide's own pid: the server exits when it goes.
        process_id: u32,
        initialization_options: Value,
    },
    /// Nobody has trusted this folder yet.
    Untrusted,
    /// Something the server needs is missing; `reason` says what, for a person.
    Unavailable { reason: String },
}

/// What to run, once everything it needs was found.
#[derive(Debug)]
struct Launch {
    program: PathBuf,
    args: Vec<OsString>,
    dir: PathBuf,
    options: Value,
}

struct Session {
    server: Server,
    /// The editor's. A check's own server is private to it.
    shared: bool,
    dir: PathBuf,
    child: Mutex<Child>,
    stdin: Mutex<Option<ChildStdin>>,
}

impl Session {
    /// Stop the server and everything it started (the TypeScript server runs
    /// tsserver, rust-analyzer runs cargo).
    fn stop(&self) {
        let mut child = self.child.lock().unwrap_or_else(|e| e.into_inner());
        // Only a child not reaped yet still owns its pid.
        if matches!(child.try_wait(), Ok(None)) {
            #[cfg(unix)]
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGKILL);
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn sessions() -> &'static Mutex<HashMap<u64, Arc<Session>>> {
    static SESSIONS: OnceLock<Mutex<HashMap<u64, Arc<Session>>>> = OnceLock::new();
    SESSIONS.get_or_init(Default::default)
}

fn lock_sessions() -> std::sync::MutexGuard<'static, HashMap<u64, Arc<Session>>> {
    sessions().lock().unwrap_or_else(|e| e.into_inner())
}

// ---- finding the server ----------------------------------------------------

/// `name` on the login shell's PATH. The link itself, never its target:
/// `~/.cargo/bin/rust-analyzer` points at `rustup`, which reads its own name
/// to know what to run.
fn on_path(name: &str, env: &[(OsString, OsString)]) -> Option<PathBuf> {
    let name = if cfg!(windows) { format!("{name}.exe") } else { name.to_string() };
    let path = env.iter().find(|(key, _)| key.eq_ignore_ascii_case("PATH")).map(|(_, value)| value)?;
    std::env::split_paths(path)
        .map(|dir| dir.join(&name))
        .find(|candidate| crate::cli::is_executable_file(candidate))
}

/// The folders from the one holding `file` up to `root`, nearest first.
fn folders_up_to<'a>(root: &'a Path, file: &'a Path) -> impl Iterator<Item = &'a Path> {
    file.ancestors().skip(1).take_while(move |dir| dir.starts_with(root))
}

/// The TypeScript the project installed, nearest to `file`: its folder and
/// major version.
fn project_typescript(root: &Path, file: &Path) -> Option<(PathBuf, u32)> {
    folders_up_to(root, file).find_map(|dir| {
        let package = dir.join("node_modules/typescript");
        let manifest: Value = serde_json::from_slice(&std::fs::read(package.join("package.json")).ok()?).ok()?;
        let major = manifest["version"].as_str()?.split('.').next()?.parse().ok()?;
        Some((package, major))
    })
}

/// The embedded server, written once to `~/.klide/language-servers/`.
fn ts_server_script(home: &Path) -> Result<PathBuf, String> {
    let package = home.join(format!(".klide/language-servers/typescript-language-server-{TS_SERVER_VERSION}"));
    for (name, bytes) in TS_SERVER {
        let file = package.join(name);
        if std::fs::read(&file).is_ok_and(|written| written == bytes) {
            continue;
        }
        let dir = file.parent().unwrap_or(&package);
        std::fs::create_dir_all(dir).map_err(|e| format!("Couldn't create {}: {e}", dir.display()))?;
        crate::durable::write_atomic(&file, bytes)?;
    }
    Ok(package.join(TS_SERVER_SCRIPT))
}

fn typescript_launch(root: &Path, file: &Path, env: &[(OsString, OsString)]) -> Result<Launch, String> {
    let (package, major) =
        project_typescript(root, file).ok_or("This project has no TypeScript installed (npm install typescript)")?;
    let node = on_path("node", env).ok_or("Node.js was not found")?;
    let dir = root.to_path_buf();
    // From version 7 the compiler is its own language server; before that,
    // the wrapper translates the protocol for the project's tsserver.
    if major >= 7 {
        let args = vec![package.join("bin/tsc").into(), "--lsp".into(), "--stdio".into()];
        return Ok(Launch { program: node, args, dir, options: json!({}) });
    }
    let home = crate::cli::home_dir_path().ok_or("No home folder")?;
    let options = json!({
        "hostInfo": "klide",
        "tsserver": { "path": package.join("lib/tsserver.js") },
        "preferences": { "includeCompletionsForModuleExports": true },
        // tsserver otherwise downloads @types packages on its own.
        "disableAutomaticTypingAcquisition": true,
    });
    Ok(Launch { program: node, args: vec![ts_server_script(&home)?.into(), "--stdio".into()], dir, options })
}

fn rust_launch(root: &Path, file: &Path, env: &[(OsString, OsString)]) -> Result<Launch, String> {
    // The outermost Cargo.toml: a workspace, when there is one.
    let dir = folders_up_to(root, file)
        .filter(|dir| dir.join("Cargo.toml").is_file())
        .last()
        .ok_or("This file is not in a Cargo project")?;
    let program = on_path("rust-analyzer", env)
        .ok_or("rust-analyzer was not found (rustup component add rust-analyzer)")?;
    let options = json!({
        "files": { "watcher": "server" },
        // Its own folder under target/, so a check on save never holds the
        // lock a running `cargo build` or `tauri dev` waits for.
        "cargo": { "targetDir": true },
    });
    Ok(Launch { program, args: vec![], dir: dir.to_path_buf(), options })
}

// ---- framing ---------------------------------------------------------------

fn write_frame(out: &mut impl Write, body: &str) -> std::io::Result<()> {
    write!(out, "Content-Length: {}\r\n\r\n{body}", body.len())?;
    out.flush()
}

/// The next message, or `None` at the end of the stream.
fn read_frame(input: &mut impl BufRead) -> Result<Option<String>, String> {
    let mut length = None;
    loop {
        let mut line = String::new();
        if input.read_line(&mut line).map_err(|e| e.to_string())? == 0 {
            return Ok(None);
        }
        let line = line.trim_end();
        if line.is_empty() {
            match length {
                Some(_) => break,
                None => continue,
            }
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = Some(value.trim().parse::<usize>().map_err(|e| format!("Bad Content-Length: {e}"))?);
            }
        }
    }
    let length = length.unwrap_or(0);
    if length > MAX_FRAME {
        return Err(format!("A {length}-byte message is too large"));
    }
    let mut body = vec![0; length];
    input.read_exact(&mut body).map_err(|e| e.to_string())?;
    String::from_utf8(body).map(Some).map_err(|e| e.to_string())
}

// ---- the process -----------------------------------------------------------

fn spawn(
    server: Server,
    shared: bool,
    launch: &Launch,
    env: Vec<(OsString, OsString)>,
    on_event: impl Fn(LspEvent) + Send + 'static,
) -> Result<u64, String> {
    let mut command = Command::new(&launch.program);
    command
        .args(&launch.args)
        .current_dir(&launch.dir)
        .env_clear()
        .envs(env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|e| format!("Couldn't start {}: {e}", launch.program.display()))?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().ok_or("No stdout")?;
    let mut stderr = child.stderr.take().ok_or("No stderr")?;

    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let session = Arc::new(Session {
        server,
        shared,
        dir: launch.dir.clone(),
        child: Mutex::new(child),
        stdin: Mutex::new(stdin),
    });
    // One editor server per project: a reloaded window starts over and must not
    // leave the previous one running unseen.
    let replaced: Vec<Arc<Session>> = {
        let mut sessions = lock_sessions();
        let old: Vec<u64> = sessions
            .iter()
            .filter(|(_, s)| shared && s.shared && s.server == server && s.dir == launch.dir)
            .map(|(id, _)| *id)
            .collect();
        sessions.insert(id, session.clone());
        old.iter().filter_map(|id| sessions.remove(id)).collect()
    };
    for old in replaced {
        old.stop();
    }

    let tail = Arc::new(Mutex::new(Vec::<u8>::new()));
    let errors = tail.clone();
    let stderr_reader = std::thread::spawn(move || {
        let mut chunk = [0; 4096];
        while let Ok(read) = stderr.read(&mut chunk) {
            if read == 0 {
                break;
            }
            let mut tail = errors.lock().unwrap_or_else(|e| e.into_inner());
            tail.extend_from_slice(&chunk[..read]);
            let excess = tail.len().saturating_sub(STDERR_TAIL);
            tail.drain(..excess);
        }
    });
    std::thread::spawn(move || {
        let mut input = std::io::BufReader::new(stdout);
        let broken = loop {
            match read_frame(&mut input) {
                Ok(Some(body)) => on_event(LspEvent::Message { body }),
                Ok(None) => break None,
                Err(error) => break Some(error),
            }
        };
        session.stop();
        let _ = stderr_reader.join();
        lock_sessions().remove(&id);
        let said = String::from_utf8_lossy(&tail.lock().unwrap_or_else(|e| e.into_inner())).trim().to_string();
        on_event(LspEvent::Exit { detail: broken.unwrap_or(said) });
    });
    Ok(id)
}

// ---- commands --------------------------------------------------------------

/// Start the server for `path`, a file of the open folder `root`.
#[tauri::command]
pub async fn lsp_start(
    root: String,
    path: String,
    server: Server,
    on_event: tauri::ipc::Channel<LspEvent>,
) -> Result<LspStart, String> {
    crate::blocking::run(move || {
        let (root, file) = (Path::new(&root), Path::new(&path));
        if !crate::workspace_trust::is_trusted(root) {
            return Ok(LspStart::Untrusted);
        }
        if !file.starts_with(root) || file.components().any(|part| part == std::path::Component::ParentDir) {
            return Err("The file is outside the open folder".into());
        }
        let env = crate::agent::command_env::env_for(root);
        let launch = match server {
            Server::Typescript => typescript_launch(root, file, &env),
            Server::Rust => rust_launch(root, file, &env),
        };
        let launch = match launch {
            Ok(launch) => launch,
            Err(reason) => return Ok(LspStart::Unavailable { reason }),
        };
        let id = spawn(server, true, &launch, env, move |event| {
            let _ = on_event.send(event);
        })?;
        Ok(LspStart::Started {
            id,
            project_dir: launch.dir.to_string_lossy().into_owned(),
            process_id: std::process::id(),
            initialization_options: launch.options,
        })
    })
    .await
}

/// Send messages, in order. The caller waits for one call before the next:
/// two in flight could overtake each other on the blocking pool.
#[tauri::command]
pub async fn lsp_send(id: u64, messages: Vec<String>) -> Result<(), String> {
    crate::blocking::run(move || send(id, &messages)).await
}

pub(crate) fn send(id: u64, messages: &[String]) -> Result<(), String> {
    let session = lock_sessions().get(&id).cloned().ok_or("The language server has stopped")?;
    let mut stdin = session.stdin.lock().unwrap_or_else(|e| e.into_inner());
    let stdin = stdin.as_mut().ok_or("The language server has stopped")?;
    messages.iter().try_for_each(|body| write_frame(stdin, body)).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn lsp_stop(id: u64) -> Result<(), String> {
    crate::blocking::run(move || {
        stop(id);
        Ok(())
    })
    .await
}

pub(crate) fn stop(id: u64) {
    let session = lock_sessions().remove(&id);
    if let Some(session) = session {
        session.stop();
    }
}

/// A TypeScript server of the caller's own, beside the editor's: for a check
/// that must not disturb it (`agent/edit_errors.rs`). The caller has checked
/// that the folder is trusted, and stops it. Returns its id and
/// `initializationOptions`.
pub(crate) fn start_private(
    root: &Path,
    file: &Path,
    sandbox: Option<&crate::agent::sandbox::Sandbox>,
    on_event: impl Fn(LspEvent) + Send + 'static,
) -> Result<(u64, Value), String> {
    let env = crate::agent::command_env::env_for(root);
    let mut launch = typescript_launch(root, file, &env)?;
    if let Some((program, mut args)) = sandbox.and_then(|s| s.wrap(&launch.program.to_string_lossy())) {
        launch.program = program.into();
        launch.args.splice(0..0, args.drain(..).map(OsString::from));
    }
    let id = spawn(Server::Typescript, false, &launch, env, on_event)?;
    Ok((id, launch.options))
}

/// Klide is quitting.
pub fn shutdown() {
    let all: Vec<Arc<Session>> = lock_sessions().drain().map(|(_, session)| session).collect();
    for session in all {
        session.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    struct Dir(PathBuf);
    impl Dir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("klide-lsp-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn write(&self, path: &str, text: &str) -> PathBuf {
            let path = self.0.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, text).unwrap();
            path
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn frames_survive_the_round_trip_and_count_bytes_not_characters() {
        let mut wire = Vec::new();
        write_frame(&mut wire, "{\"a\":\"é→\"}").unwrap();
        write_frame(&mut wire, "{}").unwrap();
        let mut input = std::io::Cursor::new(wire);
        assert_eq!(read_frame(&mut input).unwrap().as_deref(), Some("{\"a\":\"é→\"}"));
        assert_eq!(read_frame(&mut input).unwrap().as_deref(), Some("{}"));
        assert_eq!(read_frame(&mut input).unwrap(), None);
    }

    #[test]
    fn a_frame_may_carry_other_headers_and_an_absurd_length_is_refused() {
        let mut input = std::io::Cursor::new(b"Content-Type: x\r\ncontent-length: 2\r\n\r\n{}".to_vec());
        assert_eq!(read_frame(&mut input).unwrap().as_deref(), Some("{}"));
        let mut input = std::io::Cursor::new(b"Content-Length: 99999999999\r\n\r\n".to_vec());
        assert!(read_frame(&mut input).is_err());
    }

    #[test]
    fn the_nearest_typescript_wins_and_nothing_above_the_open_folder_counts() {
        let dir = Dir::new("ts");
        dir.write("node_modules/typescript/package.json", r#"{"version":"4.0.0"}"#);
        dir.write("open/node_modules/typescript/package.json", r#"{"version":"5.8.3"}"#);
        dir.write("open/web/node_modules/typescript/package.json", r#"{"version":"7.1.2"}"#);
        let root = dir.0.join("open");
        assert_eq!(project_typescript(&root, &root.join("a.ts")).unwrap().1, 5);
        assert_eq!(project_typescript(&root, &root.join("web/src/a.ts")).unwrap().1, 7);
        let bare = dir.0.join("bare");
        assert!(project_typescript(&bare, &bare.join("a.ts")).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn rust_analyzer_starts_at_the_outermost_manifest_and_keeps_its_own_name() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = Dir::new("rs");
        dir.write("app/src-tauri/Cargo.toml", "");
        dir.write("app/src-tauri/crates/x/Cargo.toml", "");
        let rustup = dir.write("bin/rustup", "");
        std::fs::set_permissions(&rustup, std::fs::Permissions::from_mode(0o755)).unwrap();
        symlink("rustup", dir.0.join("bin/rust-analyzer")).unwrap();
        let env = vec![("PATH".into(), dir.0.join("bin").into_os_string())];
        let root = dir.0.join("app");
        let launch = rust_launch(&root, &root.join("src-tauri/crates/x/src/lib.rs"), &env).unwrap();
        assert_eq!(launch.dir, root.join("src-tauri"));
        assert!(launch.program.ends_with("rust-analyzer"));
        assert!(rust_launch(&root, &root.join("a.rs"), &env).unwrap_err().contains("Cargo"));
        assert!(rust_launch(&root, &root.join("src-tauri/src/a.rs"), &[]).unwrap_err().contains("rustup component"));
    }

    /// The embedded server really starts from where Klide writes it. Needs
    /// Node, like the feature does; a machine without it has nothing to check.
    #[cfg(unix)]
    #[test]
    fn the_embedded_typescript_server_answers_from_its_unpacked_folder() {
        let env: Vec<(OsString, OsString)> = std::env::vars_os().collect();
        let Some(node) = on_path("node", &env) else { return };
        let dir = Dir::new("embedded");
        let script = ts_server_script(&dir.0).unwrap();
        let output = Command::new(node).arg(script).arg("--version").output().unwrap();
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), TS_SERVER_VERSION, "{output:?}");
    }

    /// The real servers, found and started as the app does it:
    /// `KLIDE_LSP_FILE=<root>:<file> cargo test --lib lsp:: -- --ignored`.
    #[test]
    #[ignore = "needs an installed language server"]
    fn a_real_server_shakes_hands() {
        let spec = std::env::var("KLIDE_LSP_FILE").expect("KLIDE_LSP_FILE=<root>:<file>");
        let (root, file) = spec.split_once(':').unwrap();
        let (root, file) = (Path::new(root), Path::new(file));
        let env = crate::agent::command_env::env_for(root);
        let (server, launch) = if file.extension().is_some_and(|ext| ext == "rs") {
            (Server::Rust, rust_launch(root, file, &env).unwrap())
        } else {
            (Server::Typescript, typescript_launch(root, file, &env).unwrap())
        };
        let (tx, rx) = mpsc::channel();
        let id = spawn(server, true, &launch, env, move |event| drop(tx.send(event))).unwrap();
        let hello = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "processId": std::process::id(), "rootUri": null, "capabilities": {},
            "initializationOptions": launch.options,
        }});
        let runtime = tokio::runtime::Builder::new_current_thread().build().unwrap();
        runtime.block_on(lsp_send(id, vec![hello.to_string()])).unwrap();
        let answered = std::iter::from_fn(|| rx.recv_timeout(Duration::from_secs(20)).ok())
            .any(|event| matches!(&event, LspEvent::Message { body } if body.contains("hoverProvider")));
        assert!(answered, "{launch:?}");
        runtime.block_on(lsp_stop(id)).unwrap();
    }

    /// `cat` echoes each frame back: a server with nothing to say of its own.
    #[cfg(unix)]
    #[test]
    fn a_session_carries_messages_is_replaced_and_reports_its_end() {
        let dir = Dir::new("echo");
        let launch = Launch { program: "/bin/cat".into(), args: vec![], dir: dir.0.clone(), options: json!({}) };
        let start = || {
            let (tx, rx) = mpsc::channel();
            let id = spawn(Server::Typescript, true, &launch, vec![], move |event| drop(tx.send(event))).unwrap();
            (id, rx)
        };
        let next = |rx: &mpsc::Receiver<LspEvent>| rx.recv_timeout(Duration::from_secs(10)).unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread().build().unwrap();

        let (first, first_events) = start();
        runtime.block_on(lsp_send(first, vec!["{\"n\":1}".into(), "{\"n\":2}".into()])).unwrap();
        assert_eq!(next(&first_events), LspEvent::Message { body: "{\"n\":1}".into() });
        assert_eq!(next(&first_events), LspEvent::Message { body: "{\"n\":2}".into() });

        let (second, second_events) = start();
        assert_eq!(next(&first_events), LspEvent::Exit { detail: String::new() });
        assert!(runtime.block_on(lsp_send(first, vec!["{}".into()])).is_err());

        runtime.block_on(lsp_stop(second)).unwrap();
        assert_eq!(next(&second_events), LspEvent::Exit { detail: String::new() });
    }
}
