//! Hook-based delegate status — the pattern both Orca and Superset converged
//! on (docs/competitors-orca-superset.md): never scrape a TUI's output to
//! guess what an agent is doing. Instead, install lifecycle hooks into the
//! CLI's *own* config that POST a tiny request to a loopback HTTP server
//! Klide owns. The hook command is env-guarded — it only fires when the PTY
//! carries `KLIDE_HOOK_URL`, i.e. when Klide launched the CLI — so the same
//! CLI run from a plain terminal is completely unaffected.
//!
//! The flow, end to end:
//! 1. `delegate_pty_spawn` (pty.rs) calls the adapter's `ensure_status_hooks`
//!    (per-CLI knowledge, behind the Delegate seam) and injects
//!    `KLIDE_HOOK_URL=http://127.0.0.1:<port>/hook/<token>/<session_id>`
//!    into the PTY environment.
//! 2. The CLI fires its lifecycle hooks; each one curls
//!    `$KLIDE_HOOK_URL/<state>` where `<state>` is already normalized —
//!    the event → state mapping lives in the installer, so the server needs
//!    no per-CLI vocabulary.
//! 3. The server records `session_id → state` and emits
//!    `delegate-status:changed`; `delegate_pty_live_sessions` joins the map
//!    so Mission Control's Live strip shows real states instead of an
//!    idle-timer guess.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::Emitter;

/// Normalized delegate status. Three states, deliberately few:
/// - `Working` — running a turn or a tool.
/// - `Blocked` — stopped on something only the user can answer (permission
///   prompt, "waiting for your input" notification).
/// - `Waiting` — the turn finished; the agent is idle at its composer.
/// "Done" isn't here: a finished CLI exits, and the PTY exit event already
/// removes the session everywhere.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum AgentStatus {
    Working,
    Blocked,
    Waiting,
}

impl AgentStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            AgentStatus::Working => "working",
            AgentStatus::Blocked => "blocked",
            AgentStatus::Waiting => "waiting",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "working" => Some(AgentStatus::Working),
            "blocked" => Some(AgentStatus::Blocked),
            "waiting" => Some(AgentStatus::Waiting),
            _ => None,
        }
    }
}

/// `session_id → (status, epoch ms of the last hook)`. Shared between the
/// server thread (writer) and `delegate_pty_live_sessions` (reader).
pub type StatusMap = Arc<Mutex<HashMap<String, (AgentStatus, i64)>>>;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ── Loopback hook server ────────────────────────────────────────────────

pub struct HookServer {
    pub port: u16,
    pub token: String,
}

/// The whole app holds one status map and (lazily) one hook server. Managed
/// by Tauri; `hook_url_for` is the only way in, so the server can't start
/// twice.
#[derive(Default)]
pub struct DelegateStatusState {
    pub statuses: StatusMap,
    server: Mutex<Option<HookServer>>,
}

impl DelegateStatusState {
    /// This session's private callback URL, starting the loopback listener on
    /// first use. `None` when the listener can't start — hooks then no-op
    /// (env var absent) and the timer heuristic carries the status instead.
    pub fn hook_url_for(&self, app: &tauri::AppHandle, session_id: &str) -> Option<String> {
        let mut server = self.server.lock().unwrap();
        if server.is_none() {
            let app = app.clone();
            let on_change = move |signal: HookSignal| {
                if let Some(external) = &signal.external_id {
                    // Hooks can beat the PTY host's metadata write at process
                    // startup, so retry this idempotent persistence on later
                    // lifecycle events instead of remembering the first try.
                    let _ = crate::pty::set_delegate_external_id(
                        &app,
                        &signal.session_id,
                        external,
                    );
                }
                let _ = app.emit(
                    "delegate-status:changed",
                    serde_json::json!({ "sessionId": signal.session_id, "status": signal.status }),
                );
                crate::pty::note_delegate_coordination_status(
                    &app,
                    &signal.session_id,
                    &signal.status,
                );
            };
            match start_hook_server(self.statuses.clone(), Box::new(on_change)) {
                Ok(s) => *server = Some(s),
                Err(e) => {
                    eprintln!("delegate status hook server failed to start: {e}");
                    return None;
                }
            }
        }
        let s = server.as_ref().unwrap();
        Some(format!(
            "http://127.0.0.1:{}/hook/{}/{}",
            s.port, s.token, session_id
        ))
    }
}

/// An unguessable path segment, so nothing else on the machine can spoof
/// status posts to the loopback port. Loopback-only + token is the same
/// posture Orca ships; the worst a spoofed post could do is flip a label.
/// OS randomness, not a hash of time/pid — those inputs are guessable by
/// any local process, which is exactly who the token guards against.
pub(crate) fn fresh_token() -> Result<String, String> {
    use base64::Engine;
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("OS RNG unavailable: {e}"))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

/// One accepted hook post, delivered to the app through the server's
/// callback: which session, its new normalized status ("end" = session
/// over), and — when the hook body carried one — the CLI's *own* session id
/// (Claude's hook JSON always includes `session_id`). That external id is
/// what powers `--resume` and Mission Control's run linking.
pub struct HookSignal {
    pub session_id: String,
    pub status: String,
    pub external_id: Option<String>,
}

type OnChange = Box<dyn Fn(HookSignal) + Send>;

/// Hooks served at once. A hook is a few KB answered in microseconds; the
/// bound only matters when callers stall.
const HOOK_SERVING_MAX: usize = 16;

/// Bind 127.0.0.1 on an ephemeral port and serve hook posts on one thread.
/// The thread lives for the app's lifetime — delegate sessions come and go,
/// the listener stays.
pub fn start_hook_server(statuses: StatusMap, on_change: OnChange) -> Result<HookServer, String> {
    let server =
        tiny_http::Server::http("127.0.0.1:0").map_err(|e| format!("bind hook server: {e}"))?;
    let port = server
        .server_addr()
        .to_ip()
        .map(|a| a.port())
        .ok_or_else(|| "hook server has no IP port".to_string())?;
    let token = fresh_token()?;
    let thread_token = token.clone();
    let on_change = Arc::new(Mutex::new(on_change));
    std::thread::spawn(move || {
        let serving = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        for request in server.incoming_requests() {
            // Before a byte of the body: a caller without the token, or one
            // that declares more than a hook ever sends, is not read. tiny_http
            // would otherwise drain the declared length into one allocation.
            // A body still on the socket is read on a counted thread, never
            // here, so a stalled caller cannot hold up the next hook
            // (loopback_server).
            let known = url_carries_token(request.url(), &thread_token);
            if request.body_length().is_some_and(|len| len > 64 * 1024) {
                crate::loopback_server::abandon(request, tiny_http::Response::empty(413));
                continue;
            }
            let slot = crate::loopback_server::Slot::take(&serving, HOOK_SERVING_MAX);
            if !known {
                crate::loopback_server::answer(request, tiny_http::Response::empty(403), slot);
                continue;
            }
            let Some(slot) = slot else {
                crate::loopback_server::answer(request, tiny_http::Response::empty(503), None);
                continue;
            };
            let (token, statuses, on_change) = (thread_token.clone(), statuses.clone(), on_change.clone());
            std::thread::spawn(move || {
                let _slot = slot;
                let mut request = request;
                let method = request.method().to_string();
                // The body is the CLI's own event JSON (Claude pipes stdin through
                // curl; the Codex shim forwards its JSON argv value). Capped read:
                // a hook body is a few KB, anything huge is not for us.
                let mut body = String::new();
                use std::io::Read;
                let _ = request.as_reader().take(64 * 1024).read_to_string(&mut body);
                let url = request.url().to_string();
                let code = {
                    let on_change = on_change.lock().unwrap_or_else(|e| e.into_inner());
                    handle_hook_request(&method, &url, &body, &token, &statuses, on_change.as_ref())
                };
                let _ = request.respond(tiny_http::Response::empty(code));
            });
        }
    });
    Ok(HookServer { port, token })
}

/// Whether a hook URL (`/hook/<token>/…`) carries this server's token — the
/// gate that decides 403 before a byte of the body is read. Constant-time
/// (`same_token` hashes both sides), so a caller cannot learn the token a byte
/// at a time from how long a rejection took.
fn url_carries_token(url: &str, token: &str) -> bool {
    url.split('?')
        .next()
        .unwrap_or("")
        .trim_matches('/')
        .split('/')
        .nth(1)
        .is_some_and(|segment| crate::coordination_bridge::same_token(segment, token))
}

/// Pull the CLI's own session id out of a hook body. Key names vary per CLI
/// (Claude: `session_id`, Codex: `thread-id`); accept the common spellings,
/// top-level only.
fn extract_external_session_id(body: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    for key in [
        "session_id",
        "sessionId",
        "sessionID",
        "conversationId",
        "thread-id",
        "thread_id",
    ] {
        if let Some(id) = value.get(key).and_then(|v| v.as_str()) {
            let id = id.trim();
            if !id.is_empty() {
                return Some(id.to_string());
            }
        }
    }
    None
}

/// Apply one hook post: `POST /hook/<token>/<session_id>/<state>` where
/// `<state>` is a normalized status or `end` (session over → forget it),
/// and `body` is the CLI's own event JSON (may be empty). Returns the HTTP
/// status code; pure apart from the map + callback, so tests drive it
/// directly without a socket.
fn handle_hook_request(
    method: &str,
    url: &str,
    body: &str,
    token: &str,
    statuses: &StatusMap,
    on_change: &(dyn Fn(HookSignal) + Send),
) -> u16 {
    if method != "POST" {
        return 405;
    }
    // Strip any query string, then split the path. The session id sits
    // between the token and the state and may itself contain separators
    // (it's `{convoId}:{provider}`), so join the middle back together.
    let path = url.split('?').next().unwrap_or(url);
    let segments: Vec<&str> = path.trim_matches('/').split('/').collect();
    if segments.len() < 4 || segments[0] != "hook" {
        return 404;
    }
    if !crate::coordination_bridge::same_token(segments[1], token) {
        return 403;
    }
    let state = *segments.last().unwrap();
    let session_id = segments[2..segments.len() - 1].join("/");
    if session_id.is_empty() {
        return 400;
    }
    let external_id = extract_external_session_id(body);
    if state == "end" {
        statuses.lock().unwrap().remove(&session_id);
        on_change(HookSignal {
            session_id,
            status: "end".to_string(),
            external_id,
        });
        return 204;
    }
    match AgentStatus::parse(state) {
        Some(status) => {
            statuses
                .lock()
                .unwrap()
                .insert(session_id.clone(), (status, now_ms()));
            on_change(HookSignal {
                session_id,
                status: status.as_str().to_string(),
                external_id,
            });
            204
        }
        None => 400,
    }
}

// ── Claude Code hook installer ──────────────────────────────────────────
//
// Claude Code runs `settings.json` hooks as shell commands with the hook
// event's JSON on stdin. Klide's entries are env-guarded (no KLIDE_HOOK_URL
// → drain stdin and exit 0) and self-identifying: the KLIDE_HOOK_URL string
// itself is the marker the sweep uses, so user-authored hooks are never
// touched and stale Klide entries are replaced wholesale on the next
// install.

/// Claude Code lifecycle events → normalized state posted for each.
/// `true` marks tool events, which take a matcher ("*" = every tool).
const CLAUDE_HOOK_EVENTS: [(&str, bool, &str); 7] = [
    ("SessionStart", false, "working"),
    ("UserPromptSubmit", false, "working"),
    ("PreToolUse", true, "working"),
    ("PostToolUse", true, "working"),
    ("Notification", false, "blocked"),
    ("Stop", false, "waiting"),
    ("SessionEnd", false, "end"),
];

fn claude_hook_command(state: &str) -> String {
    format!(
        "if [ -n \"$KLIDE_HOOK_URL\" ]; then curl -sS --max-time 2 -X POST \"$KLIDE_HOOK_URL/{state}\" --data-binary @- >/dev/null 2>&1; else cat >/dev/null 2>&1; fi; true"
    )
}

/// Merge Klide's status hooks into a Claude `settings.json` value: sweep
/// every previously-installed Klide command (marker: `KLIDE_HOOK_URL`), then
/// add the current set. Everything user-authored passes through untouched.
/// Returns the merged value and whether it differs from the input.
fn merge_klide_hooks(settings: &serde_json::Value) -> (serde_json::Value, bool) {
    let mut out = if settings.is_object() {
        settings.clone()
    } else {
        serde_json::json!({})
    };
    let root = out.as_object_mut().unwrap();
    let hooks = root.entry("hooks").or_insert_with(|| serde_json::json!({}));
    if !hooks.is_object() {
        *hooks = serde_json::json!({});
    }
    let hooks = hooks.as_object_mut().unwrap();

    // Sweep: drop Klide commands from every event group, then drop groups
    // that became empty. A group that never had a Klide command is unchanged.
    for (_event, groups) in hooks.iter_mut() {
        if let Some(groups) = groups.as_array_mut() {
            for group in groups.iter_mut() {
                if let Some(inner) = group.get_mut("hooks").and_then(|h| h.as_array_mut()) {
                    inner.retain(|h| {
                        !h.get("command")
                            .and_then(|c| c.as_str())
                            .is_some_and(|c| c.contains("KLIDE_HOOK_URL"))
                    });
                }
            }
            groups.retain(|g| {
                g.get("hooks")
                    .and_then(|h| h.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(true)
            });
        }
    }

    // Add: one group per event, matcher only where the event takes one.
    for (event, is_tool_event, state) in CLAUDE_HOOK_EVENTS {
        let mut group = serde_json::Map::new();
        if is_tool_event {
            group.insert("matcher".to_string(), serde_json::json!("*"));
        }
        group.insert(
            "hooks".to_string(),
            serde_json::json!([{ "type": "command", "command": claude_hook_command(state) }]),
        );
        let list = hooks.entry(event).or_insert_with(|| serde_json::json!([]));
        if !list.is_array() {
            *list = serde_json::json!([]);
        }
        list.as_array_mut()
            .unwrap()
            .push(serde_json::Value::Object(group));
    }

    let changed = !settings.is_object() || *settings != out;
    (out, changed)
}

/// Install (or refresh) Klide's status hooks in Claude Code's `settings.json`
/// (`path`, from `ClaudeCode::config_file`). Returns whether the file was
/// written. A settings file that exists but doesn't parse is left strictly
/// alone — never risk clobbering a hand-edited config for a status label.
pub fn install_claude_hooks(path: &std::path::Path) -> Result<bool, String> {
    let dir = path
        .parent()
        .ok_or_else(|| "settings path has no parent".to_string())?;
    let current = match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str::<serde_json::Value>(&text)
            .map_err(|e| format!("~/.claude/settings.json didn't parse ({e}) — left untouched"))?,
        Err(_) => serde_json::json!({}),
    };
    let (merged, changed) = merge_klide_hooks(&current);
    if !changed {
        return Ok(false);
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    // One rolling backup the first time Klide ever touches the file, so a
    // hand-edited settings.json is always recoverable.
    let backup = dir.join("settings.json.klide-bak");
    if path.exists() && !backup.exists() {
        let _ = std::fs::copy(path, &backup);
    }
    let pretty =
        serde_json::to_string_pretty(&merged).map_err(|e| format!("serialize settings: {e}"))?;
    std::fs::write(path, pretty).map_err(|e| format!("write settings.json: {e}"))?;
    Ok(true)
}

// ── Codex hook installer ────────────────────────────────────────────────
//
// Codex has no hooks system, but `~/.codex/config.toml` takes a `notify`
// program invoked with one JSON argument per event (currently
// agent-turn-complete; the approval branch is forward-compatible). Klide
// writes its own shim script under
// `~/.klide/hooks/` — wholly Klide-owned, always safe to rewrite — and
// points `notify` at it only when the user hasn't configured a notifier of
// their own. Codex currently announces turn ends but no turn-start event, so
// "working" comes from the keystroke-clear in delegate_pty_write plus the PTY
// activity timer, not from a hook. The approval arm is ready if that notifier
// event becomes available.

fn codex_shim_source() -> &'static str {
    concat!(
        "#!/bin/sh\n",
        "# Klide delegate status shim — the `notify` target in ~/.codex/config.toml.\n",
        "# Env-guarded: outside a Klide-spawned session (no KLIDE_HOOK_URL) it does\n",
        "# nothing, so codex runs from a plain terminal are unaffected.\n",
        "[ -n \"$KLIDE_HOOK_URL\" ] || exit 0\n",
        "case \"$1\" in\n",
        "  *agent-turn-complete*) state=waiting ;;\n",
        "  *approval*) state=blocked ;;\n",
        "  *) exit 0 ;;\n",
        "esac\n",
        "curl -sS --max-time 2 -X POST \"$KLIDE_HOOK_URL/$state\" --data-binary \"$1\" >/dev/null 2>&1 || true\n",
    )
}

/// Add a top-level `notify = ["<shim>"]` to a codex config. `None` when the
/// config already names a notifier — the user's own stays; ours from a past
/// install also matches here, which is what makes the merge idempotent.
/// TOML only allows top-level keys before the first `[table]` header, so the
/// scan stops there and the new line goes at the very top.
fn merge_codex_config(text: &str, shim_path: &str) -> Option<String> {
    for line in text.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with('[') {
            break;
        }
        if let Some(rest) = trimmed.strip_prefix("notify") {
            if rest.trim_start().starts_with('=') {
                return None;
            }
        }
    }
    let line = format!("notify = [{shim_path:?}]");
    Some(if text.trim().is_empty() {
        format!("{line}\n")
    } else {
        format!("{line}\n\n{text}")
    })
}

/// `hooks_dir` is Klide's own shim directory (`home::klide_hooks_dir`);
/// `config_path` is Codex's `config.toml` as `Codex::config_file` resolves
/// it — honouring `CODEX_HOME`, so the hook lands in the file the CLI reads.
pub fn install_codex_hooks(
    hooks_dir: &std::path::Path,
    config_path: &std::path::Path,
) -> Result<bool, String> {
    let shim = hooks_dir.join("codex-status.sh");
    let mut changed = false;
    if std::fs::read_to_string(&shim).ok().as_deref() != Some(codex_shim_source()) {
        std::fs::create_dir_all(hooks_dir).map_err(|e| format!("create {}: {e}", hooks_dir.display()))?;
        std::fs::write(&shim, codex_shim_source()).map_err(|e| format!("write codex shim: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755));
        }
        changed = true;
    }

    let config_dir = config_path
        .parent()
        .ok_or_else(|| "codex config path has no parent".to_string())?;
    let text = std::fs::read_to_string(config_path).unwrap_or_default();
    let shim_str = shim.to_string_lossy();
    if let Some(merged) = merge_codex_config(&text, &shim_str) {
        std::fs::create_dir_all(config_dir).map_err(|e| format!("create {}: {e}", config_dir.display()))?;
        let backup = config_dir.join("config.toml.klide-bak");
        if config_path.exists() && !backup.exists() {
            let _ = std::fs::copy(config_path, &backup);
        }
        std::fs::write(config_path, merged).map_err(|e| format!("write codex config: {e}"))?;
        changed = true;
    }
    Ok(changed)
}

// ── OpenCode hook installer ─────────────────────────────────────────────
//
// OpenCode loads JS plugins from `~/.config/opencode/plugin/`. The file is
// wholly Klide-owned (its name is the marker), so installing is a plain
// content-compare-and-write. Same env guard as everything else, and the
// plugin dedupes: it only posts when the state actually changes, since
// message events fire on every streamed chunk.

const OPENCODE_PLUGIN_SOURCE: &str = r#"// Klide delegate status plugin — auto-managed by Klide, safe to delete.
// Env-guarded: outside a Klide-spawned session (no KLIDE_HOOK_URL) it is
// inert, so opencode runs from a plain terminal are unaffected.
const KlideStatus = async () => {
  const base = process.env.KLIDE_HOOK_URL
  if (!base) return {}
  let last = ""
  const post = (state) => {
    if (state === last) return
    last = state
    fetch(`${base}/${state}`, { method: "POST" }).catch(() => {})
  }
  return {
    event: async ({ event }) => {
      const type = event?.type ?? ""
      if (type === "session.idle") post("waiting")
      else if (type.startsWith("permission.")) post("blocked")
      else if (type.startsWith("message.") || type === "session.status") post("working")
    },
  }
}
// The object entrypoint is supported by V1 >= 1.18.29 and V2. Each side
// uses its own event vocabulary; no dependency install is needed.
export default {
  id: "klide-status",
  server: KlideStatus,
  setup(ctx) {
    const base = process.env.KLIDE_HOOK_URL
    if (!base) return
    const controller = new AbortController()
    let session, last = ""
    const post = (state) => {
      if (state === last) return
      last = state
      fetch(`${base}/${state}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionID: session }) }).catch(() => {})
    }
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        const data = event.data ?? {}
        if ((!session || last === "waiting") && event.type === "session.execution.started") session = data.sessionID
        if (data.sessionID !== session || !session) continue
        if (event.type === "session.execution.started") post("working")
        else if (["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"].includes(event.type)) post("waiting")
        else if (event.type === "permission.asked") post("blocked")
        else if (event.type === "permission.replied") post("working")
      }
    })().catch(() => {})
    return () => controller.abort()
  },
}
"#;

/// `dir` is OpenCode's plugin directory (`<config_home>/plugin`, from the
/// adapter).
pub fn install_opencode_hooks(dir: &std::path::Path) -> Result<bool, String> {
    let path = dir.join("klide-status.js");
    if std::fs::read_to_string(&path).ok().as_deref() == Some(OPENCODE_PLUGIN_SOURCE) {
        return Ok(false);
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("create opencode plugin dir: {e}"))?;
    std::fs::write(&path, OPENCODE_PLUGIN_SOURCE)
        .map_err(|e| format!("write opencode plugin: {e}"))?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hook_gate_admits_only_this_servers_token() {
        let token = "s3cret-token";
        assert!(url_carries_token("/hook/s3cret-token/sess/working", token));
        assert!(url_carries_token("/hook/s3cret-token/sess/idle?x=1", token));
        assert!(!url_carries_token("/hook/s3cret-tokem/sess/working", token));
        assert!(!url_carries_token("/hook/s3cret-token-longer/sess/working", token));
        assert!(!url_carries_token("/hook/s3cret/sess/working", token));
        assert!(!url_carries_token("/hook//sess/working", token));
        assert!(!url_carries_token("/hook", token));
        assert!(!url_carries_token("", token));
    }

    fn collecting() -> (Arc<Mutex<Vec<(String, String, Option<String>)>>>, OnChange) {
        let seen: Arc<Mutex<Vec<(String, String, Option<String>)>>> =
            Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        (
            seen,
            Box::new(move |signal: HookSignal| {
                sink.lock()
                    .unwrap()
                    .push((signal.session_id, signal.status, signal.external_id))
            }),
        )
    }

    #[test]
    fn handle_updates_clears_and_rejects() {
        let statuses: StatusMap = Default::default();
        let (seen, on_change) = collecting();
        let tok = "tok123";
        let post =
            |url: &str| handle_hook_request("POST", url, "", tok, &statuses, on_change.as_ref());

        // Working, then blocked, for a session id that contains a colon.
        assert_eq!(post("/hook/tok123/conv-1:claude-code/working"), 204);
        assert_eq!(
            statuses
                .lock()
                .unwrap()
                .get("conv-1:claude-code")
                .unwrap()
                .0,
            AgentStatus::Working
        );
        assert_eq!(post("/hook/tok123/conv-1:claude-code/blocked"), 204);
        assert_eq!(
            statuses
                .lock()
                .unwrap()
                .get("conv-1:claude-code")
                .unwrap()
                .0,
            AgentStatus::Blocked
        );
        // `end` forgets the session.
        assert_eq!(post("/hook/tok123/conv-1:claude-code/end"), 204);
        assert!(statuses.lock().unwrap().is_empty());
        // Rejections: bad token, junk state, wrong shape, wrong method.
        assert_eq!(post("/hook/WRONG/conv-1:claude-code/working"), 403);
        assert_eq!(post("/hook/tok123/conv-1:claude-code/exploded"), 400);
        assert_eq!(post("/nothook/tok123/x/working"), 404);
        assert_eq!(
            handle_hook_request(
                "GET",
                "/hook/tok123/s/working",
                "",
                tok,
                &statuses,
                on_change.as_ref()
            ),
            405
        );
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 3, "only accepted posts signal a change");
        assert_eq!(seen[2].1, "end");
    }

    #[test]
    fn hook_body_carries_the_external_session_id() {
        let statuses: StatusMap = Default::default();
        let (seen, on_change) = collecting();
        // Claude's hook JSON shape: session_id at the top level.
        let body = r#"{"session_id":"cc-uuid-42","hook_event_name":"Stop","cwd":"/x"}"#;
        assert_eq!(
            handle_hook_request(
                "POST",
                "/hook/t/conv:claude-code/waiting",
                body,
                "t",
                &statuses,
                on_change.as_ref()
            ),
            204
        );
        assert_eq!(
            seen.lock().unwrap()[0].2.as_deref(),
            Some("cc-uuid-42"),
            "external id extracted from the body"
        );
        // Codex appends its event as one argv JSON value and names the
        // resumable session `thread-id`.
        assert_eq!(
            extract_external_session_id(
                r#"{"type":"agent-turn-complete","thread-id":"codex-thread-7"}"#
            )
            .as_deref(),
            Some("codex-thread-7")
        );
        // No body, junk body, or unknown keys → None, still 204.
        for body in ["", "not json", r#"{"other":"x"}"#, r#"{"session_id":"  "}"#] {
            let before = seen.lock().unwrap().len();
            assert_eq!(
                handle_hook_request(
                    "POST",
                    "/hook/t/conv:claude-code/working",
                    body,
                    "t",
                    &statuses,
                    on_change.as_ref()
                ),
                204
            );
            assert_eq!(seen.lock().unwrap()[before].2, None);
        }
    }

    #[test]
    fn server_round_trip_over_a_real_socket() {
        use std::io::{Read, Write};
        let statuses: StatusMap = Default::default();
        let (seen, on_change) = collecting();
        let server = start_hook_server(statuses.clone(), on_change).unwrap();

        let mut stream =
            std::net::TcpStream::connect(("127.0.0.1", server.port)).expect("connect hook server");
        let body = r#"{"session_id":"cc-real-1"}"#;
        write!(
            stream,
            "POST /hook/{}/sess:claude-code/waiting HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            server.token,
            body.len(),
            body
        )
        .unwrap();
        let mut response = String::new();
        let _ = stream.read_to_string(&mut response);
        assert!(response.starts_with("HTTP/1.1 204"), "got: {response}");
        assert_eq!(
            statuses.lock().unwrap().get("sess:claude-code").unwrap().0,
            AgentStatus::Waiting
        );
        assert_eq!(
            seen.lock().unwrap()[0].2.as_deref(),
            Some("cc-real-1"),
            "body survives the HTTP layer"
        );
    }

    /// A caller with the token that declares a body and never sends it does
    /// not hold the accept thread: the next hook still lands.
    #[test]
    fn a_stalled_hook_does_not_hold_up_the_next_one() {
        use std::io::{BufRead, Write};
        let statuses: StatusMap = Default::default();
        let (_seen, on_change) = collecting();
        let server = start_hook_server(statuses.clone(), on_change).unwrap();
        let (port, token) = (server.port, server.token.clone());
        let status = move |head: String| {
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            stream.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
            stream.write_all(head.as_bytes()).unwrap();
            let mut line = String::new();
            let _ = std::io::BufReader::new(stream.try_clone().unwrap()).read_line(&mut line);
            (line, stream)
        };
        let stalled_head = format!("POST /hook/{token}/sess:claude-code/working HTTP/1.1\r\nHost: x\r\nContent-Length: 4096\r\n\r\n");
        let stalled = std::thread::spawn({
            let status = status.clone();
            move || status(stalled_head)
        });
        std::thread::sleep(std::time::Duration::from_millis(400));
        let (line, _next) = status(format!("POST /hook/{token}/sess:codex/waiting HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n"));
        assert!(line.contains(" 204"), "next hook answered: {line:?}");
        assert_eq!(statuses.lock().unwrap().get("sess:codex").unwrap().0, AgentStatus::Waiting);
        drop(stalled);
    }

    #[test]
    fn merge_installs_all_events_and_is_idempotent() {
        let (merged, changed) = merge_klide_hooks(&serde_json::json!({}));
        assert!(changed);
        let hooks = merged.get("hooks").and_then(|h| h.as_object()).unwrap();
        assert_eq!(hooks.len(), CLAUDE_HOOK_EVENTS.len());
        // Tool events carry the match-everything matcher; others don't.
        let pre = &hooks["PreToolUse"][0];
        assert_eq!(pre["matcher"], "*");
        assert!(hooks["Stop"][0].get("matcher").is_none());
        let stop_cmd = hooks["Stop"][0]["hooks"][0]["command"].as_str().unwrap();
        assert!(stop_cmd.contains("KLIDE_HOOK_URL") && stop_cmd.contains("/waiting"));

        // Running the merge again over its own output changes nothing.
        let (again, changed_again) = merge_klide_hooks(&merged);
        assert!(!changed_again);
        assert_eq!(again, merged);
    }

    #[test]
    fn merge_preserves_user_hooks_and_replaces_stale_klide_ones() {
        let settings = serde_json::json!({
            "model": "opus",
            "hooks": {
                "Stop": [
                    { "hooks": [{ "type": "command", "command": "say done" }] },
                    // A stale Klide entry from an older template — must be
                    // swept, not duplicated.
                    { "hooks": [{ "type": "command", "command": "curl $KLIDE_HOOK_URL/old-shape" }] }
                ]
            }
        });
        let (merged, changed) = merge_klide_hooks(&settings);
        assert!(changed);
        assert_eq!(merged["model"], "opus", "non-hook settings pass through");
        let stop = merged["hooks"]["Stop"].as_array().unwrap();
        let commands: Vec<&str> = stop
            .iter()
            .flat_map(|g| g["hooks"].as_array().unwrap())
            .map(|h| h["command"].as_str().unwrap())
            .collect();
        assert!(commands.contains(&"say done"), "user hook survives");
        let klide: Vec<&&str> = commands
            .iter()
            .filter(|c| c.contains("KLIDE_HOOK_URL"))
            .collect();
        assert_eq!(klide.len(), 1, "exactly one Klide command after refresh");
        assert!(
            klide[0].contains("/waiting"),
            "and it's the current template"
        );
    }

    #[test]
    fn merge_codex_config_prepends_respects_user_notify_and_is_idempotent() {
        let shim = "/home/u/.klide/hooks/codex-status.sh";
        // Empty config → just the notify line.
        assert_eq!(
            merge_codex_config("", shim).as_deref(),
            Some("notify = [\"/home/u/.klide/hooks/codex-status.sh\"]\n")
        );
        // Existing top-level keys + sections → prepended above everything,
        // even when a `notify` appears *inside* a section (that one belongs
        // to the section, not the top level).
        let config = "model = \"o4\"\n\n[profiles.fast]\nnotify = [\"sectional\"]\n";
        let merged = merge_codex_config(config, shim).unwrap();
        assert!(merged.starts_with("notify = ["));
        assert!(merged.ends_with(config));
        // A user-configured top-level notifier is never replaced…
        assert_eq!(merge_codex_config("notify = [\"my-bell\"]\n", shim), None);
        // …and neither is ours from a past install (idempotence).
        assert_eq!(merge_codex_config(&merged, shim), None);
        // A commented-out notify doesn't count as configured.
        assert!(merge_codex_config("# notify = [\"x\"]\n", shim).is_some());
    }

    #[test]
    fn install_codex_hooks_writes_shim_and_config_once() {
        let home = std::env::temp_dir().join(format!("klide-codex-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(home.join(".codex/config.toml"), "model = \"o4\"\n").unwrap();

        assert_eq!(install_codex_hooks(&home.join(".klide/hooks"), &home.join(".codex/config.toml")), Ok(true));
        let shim = home.join(".klide/hooks/codex-status.sh");
        let shim_source = std::fs::read_to_string(&shim).unwrap();
        assert!(shim_source.contains("KLIDE_HOOK_URL"));
        assert!(
            shim_source.contains("--data-binary \"$1\""),
            "the Codex payload carries thread-id back to Klide"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_ne!(
                std::fs::metadata(&shim).unwrap().permissions().mode() & 0o111,
                0,
                "shim must be executable"
            );
        }
        let config = std::fs::read_to_string(home.join(".codex/config.toml")).unwrap();
        assert!(config.starts_with("notify = ["));
        assert!(config.contains("model = \"o4\""), "user config survives");
        assert_eq!(
            std::fs::read_to_string(home.join(".codex/config.toml.klide-bak")).unwrap(),
            "model = \"o4\"\n",
            "first touch snapshots the original"
        );
        // Second run: nothing left to do.
        assert_eq!(install_codex_hooks(&home.join(".klide/hooks"), &home.join(".codex/config.toml")), Ok(false));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn install_opencode_hooks_writes_the_plugin_once() {
        let home = std::env::temp_dir().join(format!("klide-oc-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();

        assert_eq!(install_opencode_hooks(&home.join(".config/opencode/plugin")), Ok(true));
        let plugin = home.join(".config/opencode/plugin/klide-status.js");
        let source = std::fs::read_to_string(&plugin).unwrap();
        assert!(source.contains("KLIDE_HOOK_URL"));
        assert_eq!(install_opencode_hooks(&home.join(".config/opencode/plugin")), Ok(false));

        // A stale/hand-edited copy is refreshed back to the current source.
        std::fs::write(&plugin, "// old").unwrap();
        assert_eq!(install_opencode_hooks(&home.join(".config/opencode/plugin")), Ok(true));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn install_writes_backs_up_and_never_clobbers_junk() {
        let home = std::env::temp_dir().join(format!("klide-hooks-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        let settings = home.join(".claude/settings.json");
        let backup = home.join(".claude/settings.json.klide-bak");

        // Existing user settings: install merges, keeps user keys, backs up.
        std::fs::write(&settings, r#"{"model":"opus"}"#).unwrap();
        assert_eq!(install_claude_hooks(&home.join(".claude/settings.json")), Ok(true));
        assert_eq!(
            std::fs::read_to_string(&backup).unwrap(),
            r#"{"model":"opus"}"#,
            "first touch snapshots the original"
        );
        let written: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
        assert_eq!(written["model"], "opus");
        assert!(written["hooks"]["Stop"].is_array());

        // Second install is a no-op — nothing to write.
        assert_eq!(install_claude_hooks(&home.join(".claude/settings.json")), Ok(false));

        // A file that doesn't parse is refused, not overwritten.
        std::fs::write(&settings, "{ not json").unwrap();
        assert!(install_claude_hooks(&home.join(".claude/settings.json")).is_err());
        assert_eq!(
            std::fs::read_to_string(&settings).unwrap(),
            "{ not json",
            "unparseable settings are left strictly alone"
        );

        let _ = std::fs::remove_dir_all(&home);
    }
}
