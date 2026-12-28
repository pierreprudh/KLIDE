//! Remote machines — where a Conversation can run besides this Mac.
//!
//! First slice (docs/REMOTE_MACHINES.md, "the picker on tmux"): a Remote
//! machine is an SSH host named in `~/.klide/machines.json`. A Claude Code
//! conversation placed on it runs the CLI on that machine inside a tmux
//! session named after the conversation, so it keeps working when this Mac
//! sleeps or Klide quits; reopening the conversation runs the same command
//! again and `tmux new -A` attaches to the session still there.
//!
//! What this module owns: the store, the Remote checkout a workspace maps to,
//! the exact command a spawn runs, and the readiness check. It never copies a
//! subscription login. An explicitly selected OpenRouter API key can be
//! authorized over SSH; model requests then use the destination key file.
//!
//! Store shape (managed by Settings › Machines):
//! ```json
//! { "machines": [ { "id": "klide-box", "sshHost": "klide-box",
//!     "checkouts": { "/Users/me/src/app": "~/code/app" } } ] }
//! ```
//! A workspace with no `checkouts` entry maps to `~/code/<folder name>`.

use crate::delegate::shell_quote;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::process::Command;
use std::time::{Duration, Instant};

/// The only Delegate the first slice runs remotely.
pub const REMOTE_PROVIDER: &str = "claude-code";

/// Machine readiness, session transfer and settings all use the same registry.
pub fn is_remote_agent(id: &str) -> bool { crate::delegate::mobility::capability(id).is_some() }

/// One CLI agent on a machine, as the probe found it.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AgentFact {
    pub id: String,
    pub version: Option<String>,
    pub signed_in: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    pub id: String,
    /// What the picker shows; the id when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// A host `ssh` resolves — usually an alias from `~/.ssh/config`.
    pub ssh_host: String,
    /// Local workspace root → Remote checkout path (`~/` allowed).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub checkouts: BTreeMap<String, String>,
    /// Legacy: a machine-wide OpenRouter model that overrode every run. Read
    /// so older stores still parse, dropped on the next save, never applied.
    #[serde(default, skip_serializing)]
    pub inference: Option<serde_json::Value>,
    /// The machine keeps a copy of this Mac's API keys (`machine_inference`
    /// key sync). Only `machine_key_sync` changes it — a Settings save keeps
    /// what the store says, so a stale form can never switch it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sync_keys: bool,
    /// sha256 of the helper Klide installed at `~/.klide/bin/klide`, recorded
    /// by `machine_install_host`. A bundle holding keys is sent only to a
    /// helper that still matches it (`machine_inference::push`). Security
    /// state like `sync_keys`: a Settings save never sets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub helper_sha256: Option<String>,
    /// The machine holds the klide-bot App key and its Runs work on GitHub as
    /// klide-bot (`machine_github.rs`). Only `machine_github_bot` changes it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub github_bot: bool,
    /// Fingerprints of the key set the person last confirmed sending here
    /// (`machine_key_sync`). A macOS machine holds keys in memory only and
    /// forgets them on restart; a check may send back exactly this set and
    /// nothing else (`machine_inference::should_resync`). Security state: a
    /// Settings save never sets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub synced_fingerprints: Option<crate::machine_inference::Manifest>,
    /// The self-hosted endpoints this machine may use, each with the
    /// fingerprint of the record the person approved. Only
    /// `machine_share_endpoints` changes it.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub endpoints: crate::machine_inference::Manifest,
}

impl Machine {
    pub fn label(&self) -> &str {
        self.label.as_deref().filter(|l| !l.trim().is_empty()).unwrap_or(&self.id)
    }

    /// The Remote checkout for a local workspace root: the mapped path, else
    /// `~/code/<folder name>` — the folder `bootstrap.sh` makes for clones.
    pub fn remote_checkout(&self, workspace_root: &str) -> String {
        let key = workspace_root.trim_end_matches('/');
        if let Some(path) = self.checkouts.get(key).or_else(|| self.checkouts.get(workspace_root)) {
            return path.clone();
        }
        let name = Path::new(key).file_name().and_then(|n| n.to_str()).unwrap_or("project");
        format!("~/code/{name}")
    }
}

#[derive(Serialize, Deserialize, Default)]
struct Store {
    #[serde(default)]
    machines: Vec<Machine>,
}

fn store_path() -> Option<PathBuf> {
    crate::cli::home_dir_path().map(|home| home.join(".klide").join("machines.json"))
}

// Serialize read/modify/write operations so simultaneous Settings saves retain
// unrelated machines. A malformed store must never be replaced with an empty one.
static STORE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn read_store(path: &Path) -> Result<Store, String> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| format!("Could not read machines: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Store::default()),
        Err(e) => Err(format!("Could not read machines: {e}")),
    }
}

fn absolute_checkout(path: &str) -> bool {
    path.starts_with('/') || (path.as_bytes().get(1)==Some(&b':') && path.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) && path.as_bytes().get(2).is_some_and(|b|matches!(b,b'/'|b'\\')))
}

/// The one SSH-host rule every ssh invocation shares: an alias or
/// user@hostname, never an option. Save-time validation alone is not enough
/// — the store file is plain JSON, and a host like `-oProxyCommand=…` would
/// otherwise become local command execution when probed or spawned.
pub(crate) fn validate_ssh_host(host: &str) -> Result<(), String> {
    if host.is_empty() || host.starts_with('-') || !host.chars().all(|c| c.is_ascii_alphanumeric() || "._-@:[]".contains(c)) {
        return Err("Enter an SSH alias or user@hostname (configure ports and keys in ~/.ssh/config)".into());
    }
    Ok(())

}

pub(crate) fn validate_machine(machine: &Machine) -> Result<(), String> {
    if machine.id.is_empty() || !machine.id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("Machine ID must contain only letters, numbers, hyphens or underscores".into());
    }
    validate_ssh_host(&machine.ssh_host)?;
    for (root, path) in &machine.checkouts {
        if !absolute_checkout(root) || !(absolute_checkout(path) || path.starts_with("~/")) || path.contains(['\n', '\r', '\0']) {
            return Err("Checkout mappings need an absolute workspace path and an absolute or ~/ remote path".into());
        }
    }
    Ok(())
}

fn update_store(path: &Path, change: impl FnOnce(&mut Store) -> Result<(), String>) -> Result<Vec<Machine>, String> {
    let _guard = STORE_LOCK.lock().map_err(|_| "Machine store lock unavailable")?;
    let mut store = read_store(path)?;
    change(&mut store)?;
    std::fs::create_dir_all(path.parent().ok_or("Missing machine store directory")?).map_err(|e| e.to_string())?;
    let bytes = serde_json::to_vec_pretty(&store).map_err(|e| e.to_string())?;
    crate::durable::write_atomic(path, &bytes)?;
    Ok(store.machines)
}

#[tauri::command]
pub async fn machine_save(machine: Machine, creating: bool) -> Result<Vec<Machine>, String> {
    crate::blocking::run(move || {
        validate_machine(&machine)?;
        // Its alias may point somewhere else now.
        crate::machine_connection::forget(&machine.ssh_host);
        if let Some(old) = get(&machine.id) { crate::machine_connection::forget(&old.ssh_host); }
        let path = store_path().ok_or("Home directory unavailable")?;
        update_store(&path, |store| {
            let existing = store.machines.iter().position(|m| m.id == machine.id);
            let mut machine = machine;
            match (existing, creating) {
                (Some(_), true) => return Err("A machine with this ID already exists".into()),
                (Some(index), false) => { machine.sync_keys = store.machines[index].sync_keys; machine.github_bot = store.machines[index].github_bot; machine.helper_sha256 = store.machines[index].helper_sha256.clone(); machine.synced_fingerprints = store.machines[index].synced_fingerprints.clone(); machine.endpoints = store.machines[index].endpoints.clone(); store.machines[index] = machine }
                (None, true) => { machine.sync_keys = false; machine.github_bot = false; machine.helper_sha256 = None; machine.synced_fingerprints = None; machine.endpoints.clear(); store.machines.push(machine) }
                (None, false) => return Err("Machine was removed; reload Settings before saving".into()),
            }
            Ok(())
        })
    }).await
}

/// Flip key sync's switch in the store — that field only, read and written
/// under the lock, so a Settings edit made meanwhile is kept.
/// Pin the helper just installed on a machine — that field only, under the
/// store lock, so a Settings edit made meanwhile is kept.
pub(crate) fn set_helper_sha256(id: &str, host: &str, sha256: &str) -> Result<(), String> {
    let path = store_path().ok_or("Home directory unavailable")?;
    update_store(&path, |store| {
        store.machines.iter_mut().find(|m| m.id == id && m.ssh_host == host)
            .ok_or("Machine changed during the update")?.helper_sha256 = Some(sha256.to_string());
        Ok(())
    }).map(|_| ())
}

pub(crate) fn set_sync_keys(id: &str, enabled: bool) -> Result<(), String> {
    let path = store_path().ok_or("Home directory unavailable")?;
    update_store(&path, |store| {
        store.machines.iter_mut().find(|m| m.id == id).ok_or("Machine was removed")?.sync_keys = enabled;
        Ok(())
    }).map(|_| ())
}

/// Record the key set the person just confirmed for a machine (`None` when
/// sync is off) — that field only.
pub(crate) fn set_synced_fingerprints(id: &str, fingerprints: Option<crate::machine_inference::Manifest>) -> Result<(), String> {
    let path = store_path().ok_or("Home directory unavailable")?;
    update_store(&path, |store| {
        store.machines.iter_mut().find(|m| m.id == id).ok_or("Machine was removed")?.synced_fingerprints = fingerprints;
        Ok(())
    }).map(|_| ())
}

/// Record the self-hosted endpoints a machine now holds — that field only.
pub(crate) fn set_endpoints(id: &str, endpoints: crate::machine_inference::Manifest) -> Result<(), String> {
    let path = store_path().ok_or("Home directory unavailable")?;
    update_store(&path, |store| {
        store.machines.iter_mut().find(|m| m.id == id).ok_or("Machine was removed")?.endpoints = endpoints;
        Ok(())
    }).map(|_| ())
}

/// Flip "Opens PRs as klide-bot" in the store — that field only.
pub(crate) fn set_github_bot(id: &str, enabled: bool) -> Result<(), String> {
    let path = store_path().ok_or("Home directory unavailable")?;
    update_store(&path, |store| {
        store.machines.iter_mut().find(|m| m.id == id).ok_or("Machine was removed")?.github_bot = enabled;
        Ok(())
    }).map(|_| ())
}

#[tauri::command]
pub async fn machine_remove(id: String) -> Result<Vec<Machine>, String> {
    crate::blocking::run(move || {
        // Removing a machine takes back the keys Klide put on it. If it can't
        // be reached, say so rather than forget a copy we can no longer erase.
        if let Some(machine) = get(&id).filter(|m| m.sync_keys || !m.endpoints.is_empty()) {
            crate::machine_inference::revoke(&machine.ssh_host)
                .map_err(|e| format!("Could not remove the API keys and self-hosted models on {} ({e}). Connect to it and remove it again, or turn off key sync and its self-hosted models first.", machine.label()))?;
        }
        if let Some(machine) = get(&id).filter(|m| m.github_bot) {
            crate::machine_github::revoke(&machine.ssh_host)
                .map_err(|e| format!("Could not remove the klide-bot key on {} ({e}). Connect to it and remove it again, or turn off “Opens PRs as klide-bot” first.", machine.label()))?;
        }
        if let Some(machine) = get(&id) { crate::machine_connection::forget(&machine.ssh_host); }
        let path = store_path().ok_or("Home directory unavailable")?;
        update_store(&path, |store| {
            store.machines.retain(|m| m.id != id);
            Ok(())
        })
    }).await
}

pub fn list() -> Vec<Machine> {
    let Some(path) = store_path() else { return Vec::new() };
    let Ok(bytes) = std::fs::read(&path) else { return Vec::new() };
    serde_json::from_slice::<Store>(&bytes).map(|s| s.machines).unwrap_or_default()
}

pub fn get(id: &str) -> Option<Machine> {
    list().into_iter().find(|m| m.id == id)
}

/// A tmux session name for a PTY session id (`{convoId}:{provider}`). tmux
/// refuses `:` and `.` in names, so everything outside `[A-Za-z0-9_-]` becomes `-`.
pub fn tmux_session_name(session_id: &str) -> String {
    let convo = session_id.split(':').next().unwrap_or(session_id);
    let clean: String = convo
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    format!("klide-{clean}")
}

/// A remote path as a shell word: `~/x` becomes `"$HOME"/'x'` so the remote
/// shell expands the home folder and nothing else.
pub(crate) fn remote_path_word(path: &str) -> String {
    match path.strip_prefix("~/") {
        Some(rest) => format!("\"$HOME\"/{}", shell_quote(rest)),
        None if path == "~" => "\"$HOME\"".to_string(),
        None => shell_quote(path),
    }
}

/// The command a Delegate PTY runs to put `inner` on `machine`: SSH in, then
/// attach to the conversation's tmux session in the Remote checkout, or start
/// it running `inner`. `env` rides inline on the remote side — the local PTY's
/// environment does not cross SSH.
pub fn remote_spawn_command(
    machine: &Machine,
    workspace_root: &str,
    session_id: &str,
    inner: &str,
    env: &[(String, String)],
) -> String {
    let checkout = machine.remote_checkout(workspace_root);
    let mut program = String::new();
    if !env.is_empty() {
        program.push_str("env");
        for (k, v) in env {
            program.push(' ');
            program.push_str(&shell_quote(&format!("{k}={v}")));
        }
        program.push(' ');
    }
    program.push_str(inner);
    let remote = format!(
        "tmux new-session -A -s {} -c {} {}",
        shell_quote(&tmux_session_name(session_id)),
        remote_path_word(&checkout),
        shell_quote(&program),
    );
    // `Attached`: a TTY, the batch policy (`machine_connection`), and `--`
    // so even an unvalidated host can't be read as an ssh option.
    // Options are plain words; the host and the remote command are quoted.
    let args = crate::machine_connection::ssh_args(crate::machine_connection::Mode::Attached, &machine.ssh_host, &remote);
    let (options, _) = args.split_at(args.len() - 2);
    format!("ssh {} {} {}", options.join(" "), shell_quote(&machine.ssh_host), shell_quote(&remote))
}

/* ------------------------------------------------------------- readiness */

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Fact {
    pub label: String,
    pub value: String,
    /// "ok" | "warn" | "bad" | "quiet"
    pub tone: &'static str,
    /// A command that fixes this fact, to show and copy.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fix: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MachineStatus {
    pub id: String,
    pub label: String,
    pub ssh_host: String,
    /// Ready to start a Conversation in this workspace.
    pub ready: bool,
    /// One line for the picker: why it can't start, or what it offers.
    pub caption: String,
    /// The only thing between this machine and a move is the project's
    /// checkout, which a move can create (`machine_project::prepare`).
    pub project_only: bool,
    pub facts: Vec<Fact>,
    /// The Remote checkout this workspace maps to.
    pub checkout: Option<String>,
    pub setup: SetupFacts,
    pub target: Option<crate::remote_platform::HostTarget>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SetupFacts {
    pub connection: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tailscale_issue: Option<crate::machine_discovery::tailscale::Issue>,
    pub host: String,
    /// The helper runs but was built from older host source than this app:
    /// the app updates it when a conversation goes there.
    pub host_behind: bool,
    pub claude: String,
    /// Providers whose API key is on the machine (`api-status`).
    pub api_keys: Vec<String>,
    /// `off` | `inSync` | `pending` (a sync is owed and could not run) | `unavailable` (old helper).
    pub key_sync: String,
    /// The self-hosted endpoints chosen for this machine, and the same words
    /// for whether it holds them as this Mac has them now.
    pub endpoints: Vec<String>,
    pub endpoint_sync: String,
    /// Whether commands there can't see the keys: `ready` | `needsSetup` | `unknown`.
    pub wall: String,
    /// The machine's clock for scheduled Runs (`machine_clock.rs`):
    /// `running` | `needsLinger` | `stopped` | `unsupported` | `unknown`.
    pub clock: String,
    pub schedule_reports: bool,
    /// The CLI agents of the mobility registry, installed or not.
    pub agents: Vec<AgentFact>,
    pub credentials: String,
    pub github: String,
    pub github_scope: String,
    /// GitHub as klide-bot (`machine_github.rs`): `off`, `ready`,
    /// `notInstalled`, `keyMissing` (switch on, no key there), `macKeyMissing`,
    /// `unverified` (no GitHub project to try), `unavailable` (host too old or
    /// not Linux), `error`, `unknown`.
    pub github_bot: String,
    /// The repository that was tried, `owner/name`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub github_bot_repo: Option<String>,
    pub project: String,
}

fn fact(label: &str, value: impl Into<String>, tone: &'static str, fix: Option<String>) -> Fact {
    Fact { label: label.into(), value: value.into(), tone, fix }
}

/// The probe one SSH round trip runs. Each line is `key=value`; nothing in it
/// prints a secret (`claude auth status` reports a method, not a token).
fn probe_script(checkout: Option<&str>) -> String {
    let mut s = String::from(r#"export PATH="$HOME/.local/bin:$HOME/.opencode/bin:/opt/homebrew/bin:/usr/local/bin:$PATH";
         echo host=$({helper} ptyd version 2>/dev/null);
         echo hostApi=$({helper} ptyd capabilities 2>/dev/null);
         if {helper} ptyd capabilities 2>/dev/null | grep -qw {credentials}; then
           printf 'agentStatus=%s\n' "$({helper} ptyd agent-status 2>/dev/null)";
         fi;
         echo apiKeys=$({helper} ptyd api-status 2>/dev/null);
         echo apiManifest=$({helper} ptyd api-manifest 2>/dev/null);
         echo wall=$({helper} ptyd wall-check 2>/dev/null);
         echo clock=$({helper} ptyd clock-status 2>/dev/null);
         echo claude=$(claude --version 2>/dev/null | head -n1);
         echo login=$(claude auth status 2>/dev/null | tr -d ' \n' | grep -o '"loggedIn":[a-z]*' | cut -d: -f2);
         echo codex=$(codex --version 2>/dev/null | head -n1);
         if codex_status=$(codex login status 2>&1) && ! printf '%s' "$codex_status" | grep -qi 'not logged in'; then echo codexLogin=true; fi;
         echo opencode=$(opencode --version 2>/dev/null | head -n1);
         oc_auth="${XDG_DATA_HOME:-$HOME/.local/share}/opencode/auth.json";
         if [ -s "$oc_auth" ] && grep -q '"type"' "$oc_auth"; then echo opencodeLogin=true; fi;
         echo vibe=$(vibe --version 2>/dev/null | head -n1);
         echo ghVersion=$(gh --version 2>/dev/null | head -n1);
         if gh_status=$(gh auth status 2>&1); then
           gh_account=$(printf '%s' "$gh_status" | grep -o 'account [^ ]*' | head -n1 | cut -d' ' -f2);
           echo gh=${gh_account:-authenticated};
         fi; "#
        .replace("{helper}", crate::remote_platform::UNIX_HELPER)
        .replace("{credentials}", crate::machine_credentials::CAPABILITY));
    s.push_str("\n(\n");
    s.push_str(&crate::machine_setup::vibe_login_script(true));
    s.push_str(") 2>/dev/null\n");
    if let Some(path) = checkout {
        let word = remote_path_word(path);
        s.push_str(&format!(
            "if [ -e {word}/.git ] && git -C {word} rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo checkout=yes; \
             echo branch=$(git -C {word} branch --show-current); \
             echo dirty=$(git -C {word} status --porcelain | wc -l | tr -d ' '); \
             else echo checkout=no; fi; "
        ));
    }
    s
}

fn windows_probe(checkout: Option<&str>) -> String {
    use crate::remote_platform::{WINDOWS_PATH, ps_path};
    let helper = crate::remote_platform::HostOs::Windows.helper_word();
    let mut script = format!("{WINDOWS_PATH} $ErrorActionPreference='Continue'; if (Test-Path -LiteralPath {helper}) {{ Write-Output ('host='+(& {helper} ptyd version)) }}; if (Get-Command claude -ErrorAction SilentlyContinue) {{ Write-Output ('claude='+(& claude --version | Select-Object -First 1)); try {{ $auth=(& claude auth status 2>$null | Out-String | ConvertFrom-Json); Write-Output ('login='+$auth.loggedIn.ToString().ToLowerInvariant()) }} catch {{}} }}; if (Get-Command gh -ErrorAction SilentlyContinue) {{ Write-Output ('ghVersion='+(& gh --version | Select-Object -First 1)); & gh auth status *> $null; if ($LASTEXITCODE -eq 0) {{ Write-Output 'gh=authenticated' }} }};");
    script.push_str(&r"if (Test-Path -LiteralPath {helper}) { Write-Output ('hostApi='+(& {helper} ptyd capabilities 2>$null)); Write-Output ('apiKeys='+(& {helper} ptyd api-status 2>$null)) }; if (Test-Path -LiteralPath {helper}) { $caps=(& {helper} ptyd capabilities 2>$null); if ($caps -match '\b{credentials}\b') { Write-Output ('agentStatus='+(& {helper} ptyd agent-status 2>$null)) } }; "
        .replace("{helper}", helper)
        .replace("{credentials}", crate::machine_credentials::CAPABILITY));
    if let Some(checkout)=checkout {
        script.push_str(&format!("$p={}; if (Test-Path -LiteralPath (Join-Path $p '.git')) {{ & git -C $p rev-parse --is-inside-work-tree *> $null; if ($LASTEXITCODE -eq 0) {{ Write-Output 'checkout=yes'; Write-Output ('branch='+(& git -C $p branch --show-current)); Write-Output ('dirty='+(@(& git -C $p status --porcelain).Count)) }} else {{ Write-Output 'checkout=no' }} }} else {{ Write-Output 'checkout=no' }}",ps_path(checkout)));
    }
    script.push_str("; exit 0"); script
}

fn parse_probe(out: &str) -> BTreeMap<String, String> {
    out.lines()
        .filter_map(|l| l.split_once('='))
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .collect()
}

/// How the installed helper (`klide ptyd`) stands against this app — the one
/// verdict the readiness check, a start and a move all read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HelperVerdict {
    /// Same release and wire protocol, built from this app's host source.
    Current,
    /// Compatible, but built from older host source: it runs, and the app
    /// updates it when a conversation goes there.
    Behind,
    /// Installed, but another release or protocol, or missing a capability
    /// the machine needs (`remote-api` for its keys, `remote-vibe` for Vibe).
    Outdated,
    /// Nothing answers at the helper's path.
    Missing,
}

impl HelperVerdict {
    /// Whether a conversation can run on it as it is.
    pub fn runs(self) -> bool {
        matches!(self, Self::Current | Self::Behind)
    }
    /// The `SetupFacts::host` word.
    fn word(self) -> &'static str {
        match self {
            Self::Current | Self::Behind => "ready",
            Self::Outdated => "outdated",
            Self::Missing => "missing",
        }
    }
}

/// The verdict from `ptyd version` (`<release> <protocol> <source>`) and
/// `ptyd capabilities`, given the capabilities this machine needs.
pub(crate) fn helper_verdict(identity: Option<&str>, capabilities: &str, needs: &[&str]) -> HelperVerdict {
    helper_verdict_against(identity, capabilities, needs, env!("KLIDE_HOST_SOURCE"))
}

fn helper_verdict_against(identity: Option<&str>, capabilities: &str, needs: &[&str], ours: &str) -> HelperVerdict {
    let Some(identity) = identity else { return HelperVerdict::Missing };
    if !crate::pty_wire::remote_host_identity_compatible(identity) || !needs.iter().all(|need| has_capability(capabilities, need)) {
        return HelperVerdict::Outdated;
    }
    if crate::pty_wire::host_source_behind(identity, ours) { HelperVerdict::Behind } else { HelperVerdict::Current }
}

/// The verdict a live helper's `Ping` allows. A Pong carries release and
/// protocol only, so it can tell Outdated from running but not Behind from
/// Current, and it names no capabilities: a start or a move needs none up
/// front, because the host itself refuses a provider it can't run (`RemoteStart`
/// answers "standalone Claude Code conversations only" / "Remote tasks
/// support…", which `remote_machine::start` turns into "Update the Run host").
pub(crate) fn pong_verdict(version: &str, protocol: u32) -> HelperVerdict {
    if crate::pty_wire::remote_host_compatible(version, protocol) { HelperVerdict::Current } else { HelperVerdict::Outdated }
}

fn has_capability(capabilities: &str, name: &str) -> bool {
    capabilities.split_whitespace().any(|c| c == name)
}

/// What a run needs from the Remote machine it runs on — the one rule for
/// "can this provider run there". `remote_machine::validate_request` admits a
/// run by it and `start_on_host` checks its key; the picker and Move read the
/// same rule in `src/machineReadiness.ts` (`machineReadiness.cases.json` pins
/// the two together).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RemoteNeed {
    /// A CLI agent on its own subscription login: installed and signed in there.
    AgentLogin { agent: String },
    /// A CLI agent routed to a hosted API: installed there and that API's key.
    /// No login — the CLI never reaches its own account.
    RoutedAgent { agent: String, api: String },
    /// Kit on a hosted API or a self-hosted endpoint: its key or record there.
    Kit { api: String },
}

impl RemoteNeed {
    /// The hosted API whose key the run reads on the machine.
    pub fn api(&self) -> Option<&str> {
        match self {
            Self::AgentLogin { .. } => None,
            Self::RoutedAgent { api, .. } | Self::Kit { api } => Some(api),
        }
    }
}

/// [`RemoteNeed`] for `provider` with `model`, or why it can't run on a
/// machine at all.
pub fn remote_need(provider: &str, model: &str) -> Result<RemoteNeed, String> {
    let need = if is_remote_agent(provider) {
        match crate::harness_source::intelligence(model)? {
            Some(source) => RemoteNeed::RoutedAgent { agent: provider.into(), api: source.provider },
            None => RemoteNeed::AgentLogin { agent: provider.into() },
        }
    } else if crate::machine_endpoints::is_id(provider) {
        RemoteNeed::Kit { api: provider.into() }
    } else {
        match crate::providers::lookup(provider).filter(|entry| entry.group == crate::providers::ProviderGroup::Hosted) {
            Some(entry) => RemoteNeed::Kit { api: entry.id.to_string() },
            None => return Err("Remote tasks need a supported CLI or a hosted Kit API".into()),
        }
    };
    if let Some(api) = need.api() {
        if !crate::machine_inference::remote_source(api) {
            return Err(format!("{api} can't run on a remote machine yet — choose a hosted API like OpenRouter, Anthropic or DeepSeek"));
        }
    }
    Ok(need)
}

/// What one SSH round trip brought back.
struct Reached {
    target: crate::remote_platform::HostTarget,
    out: String,
    elapsed: Duration,
}

/// Everything [`interpret`] reads: the probe's `key=value` lines plus what
/// this Mac knows, and what the check's own writes changed.
struct Seen {
    probe: BTreeMap<String, String>,
    target: Option<crate::remote_platform::HostTarget>,
    elapsed: Duration,
    /// This Mac's keys for the machine, when it syncs them.
    local_keys: Option<Result<BTreeMap<String, String>, String>>,
    /// This Mac's records of the endpoints chosen for the machine, if any.
    local_endpoints: Option<Result<BTreeMap<String, String>, String>>,
    /// This Mac's klide-bot key fingerprint, when the machine opens PRs as it.
    mac_bot: Option<String>,
    /// The workspace's `origin`, read only when the Remote checkout is missing.
    origin: Option<String>,
    /// The whole manifest, once a resync changed part of it.
    held_manifest: Option<crate::machine_inference::Manifest>,
    /// The klide-bot status a push just left on the machine.
    pushed_bot: Option<crate::machine_github::BotStatus>,
    key_sync_warning: Option<String>,
    github_bot_warning: Option<String>,
}

/// Read the machine's facts as they stand. `workspace_root` picks the Remote
/// checkout to look at; without one, only the machine itself is checked.
///
/// Three steps: the SSH round trip ([`probe`]), the writes a check makes
/// ([`settle`]: keys back to a host whose memory lost them, this Mac's
/// klide-bot key), then [`interpret`], which is pure — probe text in, status out.
pub fn check(machine: &Machine, workspace_root: Option<&str>) -> MachineStatus {
    let checkout = workspace_root.map(|root| machine.remote_checkout(root));
    let bot_repo = workspace_root.filter(|_| machine.github_bot).and_then(crate::machine_github::workspace_repo);
    let mut status = base_status(machine, checkout.clone());
    // Re-validate at the point of use: the store is plain JSON, and a host
    // starting with `-` would be read as an ssh option (e.g. ProxyCommand).
    if let Err(e) = validate_ssh_host(&machine.ssh_host) {
        status.caption = "Invalid SSH host".into();
        status.facts.push(fact("Reached", e, "bad", None));
        return status;
    }
    let reached = match probe(machine, workspace_root, checkout.as_deref(), bot_repo.as_ref()) {
        Ok(reached) => reached,
        Err((target, err)) => {
            status.target = target;
            let mut failed = unreachable(status, machine, &err);
            if failed.setup.connection == "offline" {
                failed.setup.tailscale_issue =
                    crate::machine_discovery::tailscale::diagnose(&machine.ssh_host, &err);
            }
            return failed;
        }
    };
    let mut seen = Seen {
        probe: parse_probe(&reached.out),
        target: Some(reached.target),
        elapsed: reached.elapsed,
        local_keys: machine.sync_keys.then(crate::machine_inference::local_keys),
        local_endpoints: (!machine.endpoints.is_empty()).then(|| crate::machine_endpoints::local(machine.endpoints.keys())),
        mac_bot: if machine.github_bot { crate::machine_github::mac_app().map(|m| m.fingerprint()) } else { None },
        origin: None,
        held_manifest: None,
        pushed_bot: None,
        key_sync_warning: None,
        github_bot_warning: None,
    };
    settle(machine, bot_repo.as_ref(), &mut seen);
    if checkout.is_some() && seen.probe.get("checkout").map(String::as_str) != Some("yes") {
        seen.origin = workspace_root.and_then(origin_repo);
    }
    interpret(status, machine, bot_repo.as_ref(), &seen)
}

/// The status before anything is known: offline, every fact unknown.
fn base_status(machine: &Machine, checkout: Option<String>) -> MachineStatus {
    MachineStatus {
        id: machine.id.clone(),
        label: machine.label().to_string(),
        ssh_host: machine.ssh_host.clone(),
        ready: false,
        caption: String::new(),
        project_only: false,
        facts: Vec::new(),
        target: None,
        setup: SetupFacts { connection: "offline".into(), tailscale_issue: None, host: "unknown".into(), host_behind: false, claude: "unknown".into(), api_keys: Vec::new(), key_sync: if machine.sync_keys { "unknown" } else { "off" }.into(), endpoints: machine.endpoints.keys().cloned().collect(), endpoint_sync: if machine.endpoints.is_empty() { "off" } else { "unknown" }.into(), wall: "unknown".into(), clock: "unknown".into(), schedule_reports: false, agents: Vec::new(), credentials: "unknown".into(), github: "unknown".into(), github_scope: "repository".into(), github_bot: if machine.github_bot { "unknown" } else { "off" }.into(), github_bot_repo: None, project: if checkout.is_some() { "unknown" } else { "notSelected" }.into() },
        checkout,
    }
}

/// The SSH round trip: detect the host's system, then run its probe. An
/// error carries the target when detection got that far.
fn probe(machine: &Machine, workspace_root: Option<&str>, checkout: Option<&str>, bot_repo: Option<&crate::machine_github::Repo>) -> Result<Reached, (Option<crate::remote_platform::HostTarget>, String)> {
    use crate::remote_platform::HostOs;
    let started = Instant::now();
    let target = crate::machine_connection::target(&machine.ssh_host).map_err(|e| (None, e))?;
    let mut body = if target.os == HostOs::Windows {
        windows_probe(checkout).trim_end_matches("; exit 0").to_string()
    } else { probe_script(checkout) };
    if let Some(root) = workspace_root { body.push_str(&crate::machine_repository::access_probe(root, target.os)); }
    if machine.github_bot && target.os != HostOs::Windows { body.push_str(&crate::machine_github::status_probe(bot_repo)); }
    let script = if target.os == HostOs::Windows { crate::remote_platform::powershell(&format!("{body}; exit 0")) } else { body };
    let output = crate::machine_connection::run(&machine.ssh_host, &script).map_err(|e| (Some(target), e))?;
    Ok(Reached { target, out: String::from_utf8_lossy(&output.stdout).into_owned(), elapsed: started.elapsed() })
}

/// A round trip that failed, read into the connection word and one fact.
fn unreachable(mut status: MachineStatus, machine: &Machine, err: &str) -> MachineStatus {
    if err.starts_with("Unsupported remote") || err.starts_with("This remote architecture") {
        status.setup.connection = "unsupported".into();
        status.caption = err.to_string();
        status.facts.push(fact("System", err, "bad", None));
        return status;
    }
    let why = err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("no answer").trim().to_string();
    status.setup.connection = if err.contains("Host key verification failed") || err.contains("REMOTE HOST IDENTIFICATION HAS CHANGED") { "needsTrust" } else if err.contains("Permission denied") { "needsAuthentication" } else { "offline" }.into();
    status.caption = match status.setup.connection.as_str() { "needsTrust" => "Confirm SSH connection", "needsAuthentication" => "SSH sign-in needed", _ => "Offline" }.into();
    status.facts.push(fact("Reached", why, "bad", Some(format!("ssh {}", machine.ssh_host))));
    status
}

fn wall_word(probe: Option<&str>) -> &'static str {
    match probe { Some("ready") => "ready", Some("unsupported") => "unsupported", Some(_) => "needsSetup", None => "unknown" }
}

fn clock_word(probe: Option<&str>) -> &'static str {
    use crate::machine_clock::*;
    match probe { Some(RUNNING) => RUNNING, Some(NEEDS_LINGER) => NEEDS_LINGER, Some(STOPPED) => STOPPED, Some(UNSUPPORTED) => UNSUPPORTED, _ => "unknown" }
}

/// One quiet line about scheduled Runs on a Linux machine; none elsewhere.
fn clock_fact(clock: &str, ssh_host: &str) -> Option<Fact> {
    let user = ssh_host.rsplit_once('@').map(|(user, _)| user).filter(|u| !u.is_empty()).unwrap_or("klide");
    match clock {
        crate::machine_clock::RUNNING => Some(fact("Scheduled runs", "Clock running", "ok", None)),
        crate::machine_clock::NEEDS_LINGER => Some(fact("Scheduled runs", "Stops when nobody is signed in. Run this once as root on the machine", "warn",
            Some(format!("loginctl enable-linger {}", crate::delegate::shell_quote(user))))),
        crate::machine_clock::STOPPED => Some(fact("Scheduled runs", "Clock not running; reinstall the helper to start it", "warn", None)),
        _ => None,
    }
}

fn probe_value<'a>(probe: &'a BTreeMap<String, String>, key: &str) -> Option<&'a str> {
    probe.get(key).map(String::as_str).filter(|v| !v.is_empty())
}

/// What the machine holds: as a resync left it, else as the probe read it.
fn manifest(seen: &Seen) -> crate::machine_inference::Manifest {
    seen.held_manifest.clone().unwrap_or_else(|| probe_value(&seen.probe, "apiManifest").and_then(|v| serde_json::from_str(v).ok()).unwrap_or_default())
}

/// `inSync` | `pending` | `unavailable` for one part of what this Mac shares
/// with a machine, and why it could not be read here.
fn sync_word(can_sync: bool, local: &Result<BTreeMap<String, String>, String>, remote: &crate::machine_inference::Manifest) -> (&'static str, Option<String>) {
    match local {
        _ if !can_sync => ("unavailable", None),
        Ok(records) if crate::machine_inference::pending(records, remote).is_empty() => ("inSync", None),
        Ok(_) => ("pending", None),
        Err(error) => ("pending", Some(error.clone())),
    }
}

/// The writes a check makes, each behind a confirmation the person already
/// gave: the key set back to a macOS host whose memory lost it on a restart,
/// and this Mac's klide-bot key to a machine that holds another (or none).
fn settle(machine: &Machine, bot_repo: Option<&crate::machine_github::Repo>, seen: &mut Seen) {
    use crate::machine_inference as inference;
    let capabilities = probe_value(&seen.probe, "hostApi").unwrap_or("").to_string();
    let memory_host = seen.target.is_some_and(|t| t.os == crate::remote_platform::HostOs::Macos) && has_capability(&capabilities, inference::MEMORY_CAPABILITY);
    if memory_host {
        use inference::Scope;
        let parts = [
            (Scope::Hosted, inference::SYNC_CAPABILITY, seen.local_keys.clone(), machine.synced_fingerprints.clone()),
            (Scope::Endpoints, crate::machine_endpoints::CAPABILITY, seen.local_endpoints.clone(), Some(machine.endpoints.clone())),
        ];
        for (scope, capability, local, confirmed) in parts {
            let Some(Ok(records)) = local else { continue };
            let mut remote = manifest(seen);
            if !has_capability(&capabilities, capability) || !inference::should_resync(&scope.part(&remote), &records, confirmed.as_ref()) { continue; }
            match inference::resync(&machine.id, records, scope) {
                Ok(held) => { remote.extend(held); seen.held_manifest = Some(remote); }
                Err(error) => seen.key_sync_warning = Some(format!("Could not send the keys again: {error}")),
            }
        }
    }
    if machine.github_bot && seen.mac_bot.is_some() && has_capability(&capabilities, crate::machine_github::CAPABILITY) {
        let answer: Option<crate::machine_github::BotStatus> = probe_value(&seen.probe, "githubBot").and_then(|v| serde_json::from_str(v).ok());
        let stale = answer.map(|a| a.fingerprint) != Some(seen.mac_bot.clone());
        if stale && wall_word(probe_value(&seen.probe, "wall")) == "ready" {
            match crate::machine_github::push_if_still_on(&machine.id, bot_repo) {
                Ok(pushed) => seen.pushed_bot = pushed,
                Err(error) => seen.github_bot_warning = Some(error),
            }
        }
    }
}

/// Probe facts → status: pure, so every status word is testable from text.
fn interpret(mut status: MachineStatus, machine: &Machine, bot_repo: Option<&crate::machine_github::Repo>, seen: &Seen) -> MachineStatus {
    let p = &seen.probe;
    let got = |k: &str| probe_value(p, k);
    let capabilities = got("hostApi").unwrap_or("");
    status.target = seen.target;
    status.setup.connection = "connected".into();
    status.facts.push(fact("Reached", format!("in {} ms", elapsed_ms(seen.elapsed)), "ok", None));

    let mut problems: Vec<&str> = Vec::new();
    status.setup.api_keys = got("apiKeys").map(|v| v.split_whitespace().filter(|p| crate::machine_inference::remote_source(p)).map(String::from).collect()).unwrap_or_default();
    status.setup.wall = wall_word(got("wall")).into();
    status.setup.clock = clock_word(got("clock")).into();
    status.setup.schedule_reports = has_capability(capabilities, crate::machine_clock::REPORT_CAPABILITY);
    if let Some(fact) = clock_fact(&status.setup.clock, &machine.ssh_host) { status.facts.push(fact); }
    let remote = manifest(seen);
    if let Some(warning) = &seen.key_sync_warning { status.facts.push(fact("Key sync", warning.clone(), "warn", None)); }
    // A key or an endpoint changed on this Mac shows as "pending" until the
    // person sends it (`machine_key_sync` / `machine_share_endpoints`, each
    // behind its own confirmation).
    if let Some(local) = &seen.local_keys {
        let (word, error) = sync_word(has_capability(capabilities, crate::machine_inference::SYNC_CAPABILITY), local, &crate::machine_inference::Scope::Hosted.part(&remote));
        status.setup.key_sync = word.into();
        if let Some(error) = error { status.facts.push(fact("Key sync", error, "warn", None)); }
    }
    if let Some(local) = &seen.local_endpoints {
        let (word, error) = sync_word(has_capability(capabilities, crate::machine_endpoints::CAPABILITY), local, &crate::machine_inference::Scope::Endpoints.part(&remote));
        status.setup.endpoint_sync = word.into();
        if let Some(error) = error { status.facts.push(fact("Self-hosted models", error, "warn", None)); }
    }
    // A host older than `remote-api` runs only Claude Code on its login, so
    // keys authorized for it would be unusable until it is updated.
    let needs: Vec<&str> = [
        (!status.setup.api_keys.is_empty()).then_some(crate::machine_inference::API_CAPABILITY),
        got("vibe").map(|_| crate::machine_inference::VIBE_CAPABILITY),
    ].into_iter().flatten().collect();
    let helper = helper_verdict(got("host"), capabilities, &needs);
    status.setup.host = helper.word().into();
    status.setup.host_behind = helper == HelperVerdict::Behind;
    status.setup.agents = [("claude-code", "claude", got("login") == Some("true")), ("codex", "codex", got("codexLogin") == Some("true")), ("opencode", "opencode", got("opencodeLogin") == Some("true")), ("vibe", "vibe", got("vibeLogin") == Some("true"))]
        .into_iter().map(|(id, key, signed_in)| AgentFact { id: id.into(), version: got(key).map(String::from), signed_in: got(key).is_some() && signed_in, ..Default::default() }).collect();
    if let Some(agents) = got("agentStatus").and_then(crate::machine_credentials::parse_inventory) {
        status.setup.agents = agents.into_iter().map(|agent| AgentFact {
            id: agent.id,
            version: agent.version,
            signed_in: agent.state == "ready",
            state: Some(agent.state),
            account_hint: agent.account_hint,
            models: agent.models,
        }).collect();
    }
    status.setup.claude = match (got("claude"), got("login")) { (Some(_), Some("true")) => "ready", (Some(_), _) => "needsLogin", _ => "missing" }.into();
    let any_agent = status.setup.agents.iter().any(|agent| agent.signed_in);
    status.setup.credentials = if any_agent || crate::machine_inference::credential_ready(got("claude").is_some(), got("login") == Some("true"), &status.setup.api_keys) { "ready" } else { "needsLogin" }.into();
    status.setup.github = match (got("ghVersion"), got("gh")) { (_, Some(_)) => "ready", (Some(_), _) => "needsLogin", _ => "missing" }.into();
    if status.setup.github_scope == "repository" {
        status.setup.github = if got("repositoryAccess") == Some("ready") { "ready" } else { "needsLogin" }.into();
    }
    if status.checkout.is_some() { status.setup.project = if got("checkout") == Some("yes") { "ready" } else { "missing" }.into(); }
    match helper {
        HelperVerdict::Current | HelperVerdict::Behind => status.facts.push(fact("Run host", if helper == HelperVerdict::Behind { "Installed · an update is ready" } else { "Installed · compatible with this app" }, "ok", None)),
        HelperVerdict::Outdated => {
            problems.push("Run host needs updating in Settings → Machines");
            status.facts.push(fact("Run host", format!("{} · update required", got("host").unwrap_or_default()), "warn", None));
        }
        HelperVerdict::Missing => {
            problems.push("Install Run host in Settings → Machines");
            status.facts.push(fact("Run host", "Not installed or prerequisites missing", "warn", None));
        }
    }
    let synced = |word: &str| if word == "inSync" { " · in sync with this Mac" } else { "" };
    let keys: Vec<&str> = status.setup.api_keys.iter().filter_map(|id| crate::providers::lookup(id).map(|e| e.short_label.unwrap_or(e.label))).collect();
    let models: Vec<&str> = status.setup.api_keys.iter().filter_map(|id| id.strip_prefix(crate::custom_providers::CUSTOM_ID_PREFIX)).collect();
    if !keys.is_empty() { status.facts.push(fact("API keys", format!("{}{}", keys.join(", "), synced(&status.setup.key_sync)), "ok", None)); }
    if !models.is_empty() { status.facts.push(fact("Self-hosted models", format!("{}{}", models.join(", "), synced(&status.setup.endpoint_sync)), "ok", None)); }
    if !keys.is_empty() || !models.is_empty() {
        // Fail closed (Linux): with keys there and no wall, every command is
        // refused. A macOS host has no wall to set up, so it is not blocked.
        if status.setup.wall == "needsSetup" {
            problems.push("Protect the API keys in Settings → Machines");
            status.facts.push(fact("Key protection", "Commands could read the keys — finish “Protect keys” (one sudo step)", "warn", None));
        } else if status.setup.wall == "ready" {
            status.facts.push(fact("Key protection", "Commands can't read the keys", "ok", None));
        }
    }
    match (got("claude"), got("login")) {
        (Some(v), Some("true")) => status.facts.push(fact("Claude Code", format!("{v} · logged in"), "ok", None)),
        // An API key is enough for Kit, and for Claude Code routed to it.
        (None, _) if !keys.is_empty() => status.facts.push(fact("Claude Code", "not installed · Kit runs on the API keys", "quiet", None)),
        (Some(v), _) if !keys.is_empty() => status.facts.push(fact("Claude Code", format!("{v} · not logged in · runs on the API keys"), "quiet", Some(format!("ssh -t {} claude", machine.ssh_host)))),
        (None, _) if any_agent => status.facts.push(fact("Claude Code", "Not installed · another agent is signed in", "quiet", None)),
        (Some(v), _) if any_agent => status.facts.push(fact("Claude Code", format!("{v} · another agent is signed in"), "quiet", None)),
        (None, _) => {
            problems.push("Claude Code missing");
            status.facts.push(fact("Claude Code", "not installed", "bad", None));
        }
        (Some(v), _) => {
            problems.push("Claude Code not logged in");
            status.facts.push(fact("Claude Code", format!("{v} · not logged in"), "warn", Some(format!("ssh -t {} claude", machine.ssh_host))));
        }
    }
    if status.setup.github_scope == "repository" {
        status.facts.push(fact("GitHub", if got("repositoryAccess") == Some("ready") { "Repository-only key · access previously verified" } else { "Connect access for this repository only" }, "quiet", None));
        if got("gh").is_some() { status.facts.push(fact("Personal GitHub login", "An account is still signed in on this shared remote OS account. Disconnect it in repository access.", "warn", None)); }
    } else { match got("gh") {
        Some(account) => status.facts.push(fact("GitHub", format!("gh · {account}"), "ok", None)),
        None => status.facts.push(fact("GitHub", got("ghVersion").map(|version| format!("{version} · not signed in")).unwrap_or_else(|| "GitHub CLI not installed".into()), "quiet", Some(format!("ssh -t {} 'gh auth login && gh auth setup-git'", machine.ssh_host)))),
    } }
    if machine.github_bot {
        github_bot_fact(&mut status, seen, bot_repo);
    }
    if let Some(path) = status.checkout.clone() {
        if got("checkout") == Some("yes") {
            let branch = got("branch").unwrap_or("detached");
            let dirty: usize = got("dirty").and_then(|d| d.parse().ok()).unwrap_or(0);
            let state = if dirty == 0 { "clean".to_string() } else { format!("{dirty} changed") };
            status.facts.push(fact("Checkout", format!("{path} · {branch} · {state}"), "ok", None));
        } else {
            problems.push("no checkout of this project");
            // The origin URL comes from the repository's own config, so it is
            // quoted like any untrusted string before it lands in a shell line.
            let fix = seen.origin.as_deref().map(|r| clone_fix_command(&machine.ssh_host, r, &path));
            status.facts.push(fact("Checkout", format!("{path} not found"), "warn", fix));
        }
    }
    status.ready = problems.is_empty();
    // Setup speaks POSIX shell, like a move (which refuses Windows hosts).
    let windows = status.target.is_some_and(|t| t.os == crate::remote_platform::HostOs::Windows);
    status.project_only = !windows && problems == ["no checkout of this project"];
    status.caption = if status.ready {
        "Keeps going when this Mac sleeps".into()
    } else {
        capitalize(&problems.join(" · "))
    };
    status
}

/// "Opens PRs as klide-bot", in one quiet line, from the machine's answer (or
/// the one a push in [`settle`] just left there).
fn github_bot_fact(status: &mut MachineStatus, seen: &Seen, repo: Option<&crate::machine_github::Repo>) {
    use crate::machine_github::BotStatus;
    let capable = has_capability(probe_value(&seen.probe, "hostApi").unwrap_or(""), crate::machine_github::CAPABILITY);
    let answer: Option<BotStatus> = seen.pushed_bot.clone().or_else(|| probe_value(&seen.probe, "githubBot").and_then(|v| serde_json::from_str(v).ok()));
    if let Some(error) = &seen.github_bot_warning { status.facts.push(fact("GitHub as klide-bot", error.clone(), "warn", None)); }
    status.setup.github_bot_repo = answer.as_ref().and_then(|a| a.repo.clone()).or_else(|| repo.map(|r| r.slug()));
    status.setup.github_bot = github_bot_state(capable, status.target.map(|t| t.os), seen.mac_bot.is_some(), answer.as_ref()).into();
    let repo = status.setup.github_bot_repo.clone().unwrap_or_else(|| "this repository".into());
    let (value, tone) = match status.setup.github_bot.as_str() {
        "ready" => ("Opens PRs as klide-bot".to_string(), "ok"),
        "unverified" => ("Opens PRs as klide-bot · open a GitHub project to verify".into(), "quiet"),
        "notInstalled" => (format!("klide-bot isn't installed on {repo}"), "warn"),
        "keyMissing" => ("Key missing on the machine".into(), "warn"),
        "macKeyMissing" => ("Add the klide-bot key on this Mac".into(), "warn"),
        "unavailable" => ("Update the Run host (Linux machines only)".into(), "warn"),
        "error" => (answer.and_then(|a| a.detail).unwrap_or_else(|| "klide-bot couldn't sign in".into()), "warn"),
        _ => ("Not checked".into(), "quiet"),
    };
    status.facts.push(fact("GitHub as klide-bot", value, tone, None));
}

/// The state word for "Opens PRs as klide-bot", from what the check learned.
fn github_bot_state(capable: bool, os: Option<crate::remote_platform::HostOs>, mac_key: bool, answer: Option<&crate::machine_github::BotStatus>) -> &'static str {
    if !capable || os.is_some_and(|os| os != crate::remote_platform::HostOs::Linux) { return "unavailable"; }
    if !mac_key { return "macKeyMissing"; }
    match answer.map(|a| a.state.as_str()) {
        Some("ready") => "ready",
        Some("notInstalled") => "notInstalled",
        Some("unverified") => "unverified",
        Some("off") => "keyMissing",
        Some(_) => "error",
        None => "unknown",
    }
}

fn elapsed_ms(d: Duration) -> u128 {
    d.as_millis()
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

/// The copyable "clone this repo on the machine" fix command. The origin URL
/// comes from the repository's own config, so it is untrusted. Two shells read
/// this line — the local one, then the remote one sshd starts — and single
/// quotes don't nest, so the remote command is built first with every word
/// quoted, then quoted once more as a whole for the local `ssh` line (the same
/// shape as `remote_spawn_command`). `--` keeps a `-`-prefixed URL from being
/// read as a git option, or a host as an ssh option.
fn clone_fix_command(ssh_host: &str, repo: &str, path: &str) -> String {
    let remote = format!("git clone -- {} {}", shell_quote(repo), remote_path_word(path));
    format!("ssh -- {} {}", shell_quote(ssh_host), shell_quote(&remote))
}

/// The workspace's `origin` URL, so a missing Remote checkout can say how to
/// clone it.
pub(crate) fn origin_repo(workspace_root: &str) -> Option<String> {
    let out = crate::git::cmd::git_in(workspace_root)
        .ok()?
        .args(["remote", "get-url", "origin"])
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
}

/* -------------------------------------------------------------- commands */

#[tauri::command]
pub async fn machines_list() -> Result<Vec<Machine>, String> {
    crate::blocking::run(saved).await
}

/// Every machine saved in Settings › Machines.
pub(crate) fn saved() -> Result<Vec<Machine>, String> {
    let path = store_path().ok_or("Home directory unavailable")?;
    Ok(read_store(&path)?.machines)
}

/// Readiness of one machine for one workspace — an SSH round trip, so the
/// picker asks when it opens, never on every render.
#[tauri::command]
pub async fn machine_check(id: String, workspace_root: Option<String>) -> Result<MachineStatus, String> {
    crate::blocking::run(move || {
        let machine = get(&id).ok_or_else(|| format!("No machine named {id} in ~/.klide/machines.json"))?;
        Ok(check(&machine, workspace_root.as_deref()))
    })
    .await
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[test]
    fn github_probe_distinguishes_installation_from_rejected_login() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("klide-gh-probe-{}", crate::agent::transcripts::run_id()));
        let bin = root.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let claude = bin.join("claude");
        std::fs::write(&claude, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o700)).unwrap();
        let gh = bin.join("gh");
        for (login, expected) in [("echo 'Failed to log into account expired-user'; exit 1", None), ("echo 'Logged in to github.com account valid-user'; exit 0", Some("valid-user"))] {
            std::fs::write(&gh, format!("#!/bin/sh\nif [ \"$1\" = '--version' ]; then echo 'gh version fixture'; exit 0; fi\n{login}\n")).unwrap();
            std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o700)).unwrap();
            let result = std::process::Command::new("sh").args(["-c", &super::probe_script(None)]).env("HOME", &root).env("PATH", "/usr/bin:/bin").output().unwrap();
            assert!(result.status.success());
            let fields = super::parse_probe(&String::from_utf8_lossy(&result.stdout));
            assert_eq!(fields.get("ghVersion").map(String::as_str), Some("gh version fixture"));
            assert_eq!(fields.get("gh").map(String::as_str), expected);
        }
        assert!(super::windows_probe(None).contains("ghVersion="));
        std::fs::remove_dir_all(root).unwrap();
    }
    use super::*;

    fn box_machine() -> Machine {
        Machine {
            id: "klide-box".into(),
            label: None,
            ssh_host: "klide-box".into(),
            checkouts: BTreeMap::from([("/Users/me/src/app".into(), "/srv/app".into())]),
            inference: None, sync_keys: false, github_bot: false, helper_sha256: None, synced_fingerprints: None, endpoints: Default::default(),
        }
    }

    #[test]
    fn native_windows_checkout_paths_are_accepted_without_allowing_drive_relative_paths() {
        let mut machine=box_machine();
        for path in ["C:/Users/dev/project", "D:\\Projects\\user's app", "~/code/app"] {
            machine.checkouts.insert("/Users/local/app".into(),path.into());
            assert!(validate_machine(&machine).is_ok(),"{path}");
        }
        for path in ["C:relative", "relative/app", "C:/project\nexit"] {
            machine.checkouts.insert("/Users/local/app".into(),path.into());
            assert!(validate_machine(&machine).is_err(),"{path}");
        }
        let script=windows_probe(Some("C:/user's/$env:SECRET; app"));
        assert!(script.contains("'C:/user''s/$env:SECRET; app'"));
    }

    #[test]
    fn the_klide_bot_line_says_what_the_machine_proved() {
        use crate::machine_github::BotStatus;
        use crate::remote_platform::HostOs;
        let said = |state: &str| BotStatus { state: state.into(), ..Default::default() };
        let linux = Some(HostOs::Linux);
        assert_eq!(github_bot_state(true, linux, true, Some(&said("ready"))), "ready");
        assert_eq!(github_bot_state(true, linux, true, Some(&said("notInstalled"))), "notInstalled");
        assert_eq!(github_bot_state(true, linux, true, Some(&said("off"))), "keyMissing");
        assert_eq!(github_bot_state(true, linux, true, Some(&said("error"))), "error");
        assert_eq!(github_bot_state(true, linux, true, None), "unknown");
        assert_eq!(github_bot_state(true, linux, false, Some(&said("ready"))), "macKeyMissing");
        assert_eq!(github_bot_state(false, linux, true, Some(&said("ready"))), "unavailable", "a host without the feature");
        assert_eq!(github_bot_state(true, Some(HostOs::Macos), true, Some(&said("ready"))), "unavailable", "no wall off Linux");
    }

    #[test]
    fn machine_settings_reject_ssh_options_and_invalid_checkout_paths() {
        let mut machine = box_machine();
        assert!(validate_machine(&machine).is_ok());
        for host in ["-oProxyCommand=evil", "my host", "host;exit", ""] {
            machine.ssh_host = host.into();
            assert!(validate_machine(&machine).is_err(), "{host}");
        }
        machine.ssh_host = "user@192.0.2.1".into();
        assert!(validate_machine(&machine).is_ok());
        machine.checkouts.insert("/Users/me/src/app".into(), "relative/path".into());
        assert!(validate_machine(&machine).is_err());
    }

    #[test]
    fn ssh_host_rule_is_shared_and_rejects_options() {
        assert!(validate_ssh_host("klide-box").is_ok());
        assert!(validate_ssh_host("user@192.0.2.1").is_ok());
        assert!(validate_ssh_host("[2001:db8::1]").is_ok());
        for host in ["-oProxyCommand=evil", "-o", ""] {
            assert!(validate_ssh_host(host).is_err(), "{host}");
        }
    }

    #[test]
    fn remote_spawn_command_separates_host_from_options() {
        let machine = box_machine();
        let cmd = remote_spawn_command(&machine, "/Users/me/src/app", "ses_1", "claude", &[]);
        assert!(cmd.contains(" -- 'klide-box' "), "{cmd}");
    }

    #[test]
    fn check_refuses_an_option_host_without_spawning_ssh() {
        let mut machine = box_machine();
        machine.ssh_host = "-oProxyCommand=evil".into();
        let status = check(&machine, None);
        assert!(!status.ready);
        assert!(status.facts.iter().any(|f| f.tone == "bad" && f.value.contains("SSH alias")));
    }

    #[test]
    fn settings_updates_preserve_other_machines_and_refuse_corrupt_stores() {
        let directory = std::env::temp_dir().join(format!("klide-machine-settings-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let path = directory.join("machines.json");
        let first = box_machine();
        update_store(&path, |store| { store.machines.push(first.clone()); Ok(()) }).unwrap();
        let mut second = first.clone();
        second.id = "second".into();
        update_store(&path, |store| { store.machines.push(second); Ok(()) }).unwrap();
        let stored = read_store(&path).unwrap();
        assert_eq!(stored.machines.len(), 2);
        assert_eq!(stored.machines[0], first);
        update_store(&path, |store| { store.machines.retain(|m| m.id != "second"); Ok(()) }).unwrap();
        assert_eq!(read_store(&path).unwrap().machines, vec![first]);
        std::fs::write(&path, b"invalid json").unwrap();
        assert!(update_store(&path, |_| Ok(())).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"invalid json");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn a_workspace_maps_to_its_checkout_or_to_code_by_folder_name() {
        let m = box_machine();
        assert_eq!(m.remote_checkout("/Users/me/src/app"), "/srv/app");
        assert_eq!(m.remote_checkout("/Users/me/src/app/"), "/srv/app");
        assert_eq!(m.remote_checkout("/Users/me/src/pixel-art-editor"), "~/code/pixel-art-editor");
    }

    #[test]
    fn tmux_names_drop_the_provider_and_anything_tmux_refuses() {
        assert_eq!(tmux_session_name("convo-1a2b:claude-code"), "klide-convo-1a2b");
        assert_eq!(tmux_session_name("a.b c"), "klide-a-b-c");
    }

    /// The quoting survives two shells: run the command's remote half through
    /// `sh` the way sshd would, with `tmux` stubbed to print its argv.
    #[cfg(unix)]
    #[test]
    fn a_task_with_quotes_reaches_the_cli_as_one_argument() {
        let inner = format!("claude {}", shell_quote("it's \"done\"; rm -rf nope"));
        let cmd = remote_spawn_command(&box_machine(), "/Users/me/src/app", "c1:claude-code", &inner, &[("A".into(), "b c".into())]);
        // Strip `ssh … 'host' ` locally exactly as the local shell would: ask sh.
        let words = Command::new("sh")
            .arg("-c")
            .arg(format!("set -- {}; shift $(($# - 1)); printf '%s' \"$1\"", cmd.trim_start_matches("ssh ")))
            .output()
            .unwrap();
        let remote = String::from_utf8(words.stdout).unwrap();
        let argv = Command::new("sh")
            .arg("-c")
            .arg(format!("tmux() {{ for a; do printf '[%s]' \"$a\"; done; }}; {remote}"))
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8(argv.stdout).unwrap(),
            "[new-session][-A][-s][klide-c1][-c][/srv/app][env 'A=b c' claude 'it'\\''s \"done\"; rm -rf nope']"
        );
    }

    /// A hostile origin URL survives both shells as one literal argument: the
    /// local shell hands `ssh` exactly `--`, the host and one remote command,
    /// and the remote shell hands `git` the URL byte for byte — nothing is
    /// expanded or split on either side.
    #[cfg(unix)]
    #[test]
    fn the_clone_fix_command_keeps_a_hostile_origin_url_one_literal_argument() {
        for hostile in [
            "https://example.com/o/$(echo PWNED).git",
            "https://x/'$(echo PWNED)'",
            "https://x/a.git; echo PWNED",
            "https://x/`echo PWNED`\"'\\'; echo PWNED #",
            "-uhttps://x/a.git",
        ] {
            let cmd = clone_fix_command("vps", hostile, "~/code/app");
            assert!(cmd.starts_with("ssh -- "), "{cmd}");
            // The local shell: stub `ssh` to print its argv, one bracket per word.
            let local = Command::new("sh")
                .arg("-c")
                .arg(format!("ssh() {{ for a; do printf '[%s]' \"$a\"; done; }}; {cmd}"))
                .output()
                .unwrap();
            let local = String::from_utf8(local.stdout).unwrap();
            // Exactly three words reach ssh; the third is the whole remote command.
            let remote = format!("git clone -- {} \"$HOME\"/'code/app'", shell_quote(hostile));
            assert_eq!(local, format!("[--][vps][{remote}]"), "{cmd}");
            // The remote shell: stub `git` the same way, with a known $HOME.
            let argv = Command::new("sh")
                .arg("-c")
                .arg(format!("HOME=/home/k; git() {{ for a; do printf '[%s]' \"$a\"; done; }}; {remote}"))
                .output()
                .unwrap();
            assert_eq!(
                String::from_utf8(argv.stdout).unwrap(),
                format!("[clone][--][{hostile}][/home/k/code/app]"),
                "{cmd}"
            );
        }
    }

    /// Live: `KLIDE_LIVE_MACHINE=klide-box cargo test --lib live_machine -- --ignored --nocapture`.
    #[cfg(unix)]
    #[test]
    #[ignore]
    fn live_machine_check_and_tmux_round_trip() {
        let Ok(id) = std::env::var("KLIDE_LIVE_MACHINE") else { return };
        let root = std::env::var("KLIDE_LIVE_WORKSPACE").unwrap_or_else(|_| "/tmp/pixel-art-editor".into());
        let machine = get(&id).expect("machine in ~/.klide/machines.json");
        let status = check(&machine, Some(&root));
        println!("{status:#?}");
        // The spawn command, through a real PTY (`script`), with a short-lived program.
        let cmd = remote_spawn_command(&machine, &root, "livetest:claude-code", "echo REMOTE_OK $(pwd); sleep 1", &[]);
        let out = Command::new("script").args(["-q", "/dev/null", "sh", "-c", &cmd]).output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        println!("{text}");
        assert!(text.contains("REMOTE_OK"), "{text}");
    }

    #[test]
    fn probe_lines_parse_to_keys() {
        let p = parse_probe("tmux=tmux 3.6\nclaude=2.1.319 (Claude Code)\nlogin=true\ngh=\n");
        assert_eq!(p.get("login").map(String::as_str), Some("true"));
        assert_eq!(p.get("gh").map(String::as_str), Some(""));
    }

    /* ---------------------------------------- the pure readiness interpreter */

    fn current_host() -> String {
        format!("{} {} {}", env!("CARGO_PKG_VERSION"), crate::pty_wire::PROTOCOL_VERSION, env!("KLIDE_HOST_SOURCE"))
    }

    fn seen(text: &str) -> Seen {
        let target = crate::remote_platform::HostTarget { os: crate::remote_platform::HostOs::Linux, arch: crate::remote_platform::HostArch::X86_64 };
        Seen { probe: parse_probe(text), target: Some(target), elapsed: Duration::from_millis(7), local_keys: None, local_endpoints: None, mac_bot: None, origin: None, held_manifest: None, pushed_bot: None, key_sync_warning: None, github_bot_warning: None }
    }

    fn read_with(machine: &Machine, checkout: Option<&str>, seen: &Seen) -> MachineStatus {
        interpret(base_status(machine, checkout.map(String::from)), machine, None, seen)
    }

    fn read(text: &str) -> MachineStatus {
        read_with(&box_machine(), Some("/srv/app"), &seen(text))
    }

    /// A machine with everything in place, as one probe answer.
    fn healthy() -> String {
        format!("host={}\nhostApi=remote-api remote-vibe key-sync\napiKeys=openrouter\nwall=ready\nclaude=2.1 (Claude Code)\nlogin=true\nrepositoryAccess=ready\ncheckout=yes\nbranch=main\ndirty=0\n", current_host())
    }

    #[test]
    fn scan_reports_need_a_capable_helper_even_when_the_clock_runs() {
        let old = format!("{}clock=running\n", healthy());
        assert!(!read(&old).setup.schedule_reports);
        assert!(read(&old.replace("hostApi=", "hostApi=schedule-reports ")).setup.schedule_reports);
    }

    #[test]
    fn probe_preserves_the_codex_source_and_catalog_across_ssh() {
        let json = serde_json::json!([
            { "id": "claude-code", "state": "ready", "version": "2" },
            { "id": "codex", "state": "ready", "version": "1",
              "accountHint": "ChatGPT · 12ab34cd56ef", "models": ["gpt-5.3-codex"] },
            { "id": "opencode", "state": "missing", "version": null },
            { "id": "vibe", "state": "unknown", "version": "3" }
        ]);
        let status = read(&format!("{}agentStatus={json}\n", healthy()));
        let wire = serde_json::to_value(status.setup.agents).unwrap();
        assert_eq!(wire[1]["accountHint"], "ChatGPT · 12ab34cd56ef");
        assert_eq!(wire[1]["models"][0], "gpt-5.3-codex");
        assert_eq!(wire[1]["signedIn"], true);
        assert!(wire[0].get("accountHint").is_none());
    }

    #[test]
    fn probe_text_reads_into_each_status_word() {
        let host = current_host();
        type Field = fn(&MachineStatus) -> String;
        let cases: &[(&str, String, Field, &str)] = &[
            ("helper missing", String::new(), |s| s.setup.host.clone(), "missing"),
            ("helper current", format!("host={host}"), |s| s.setup.host.clone(), "ready"),
            ("helper of another release", "host=0.0.1 3 abc".into(), |s| s.setup.host.clone(), "outdated"),
            ("keys need remote-api", format!("host={host}\napiKeys=openrouter\nhostApi="), |s| s.setup.host.clone(), "outdated"),
            ("keys with remote-api", format!("host={host}\napiKeys=openrouter\nhostApi=remote-api"), |s| s.setup.host.clone(), "ready"),
            ("vibe needs remote-vibe", format!("host={host}\nvibe=1.0"), |s| s.setup.host.clone(), "outdated"),
            ("an unsupported key is ignored", format!("host={host}\napiKeys=ollama"), |s| s.setup.api_keys.join(","), ""),
            ("claude ready", "claude=2.1\nlogin=true".into(), |s| s.setup.claude.clone(), "ready"),
            ("claude signed out", "claude=2.1\nlogin=false".into(), |s| s.setup.claude.clone(), "needsLogin"),
            ("claude missing", String::new(), |s| s.setup.claude.clone(), "missing"),
            ("credentials from a key", "apiKeys=deepseek".into(), |s| s.setup.credentials.clone(), "ready"),
            ("credentials from another agent", "codex=0.9\ncodexLogin=true".into(), |s| s.setup.credentials.clone(), "ready"),
            ("credentials missing", "claude=2.1".into(), |s| s.setup.credentials.clone(), "needsLogin"),
            ("wall ready", "wall=ready".into(), |s| s.setup.wall.clone(), "ready"),
            ("wall unsupported", "wall=unsupported".into(), |s| s.setup.wall.clone(), "unsupported"),
            ("wall not set up", "wall=open".into(), |s| s.setup.wall.clone(), "needsSetup"),
            ("wall unknown", String::new(), |s| s.setup.wall.clone(), "unknown"),
            ("repository access", "repositoryAccess=ready".into(), |s| s.setup.github.clone(), "ready"),
            ("no repository access", "gh=someone".into(), |s| s.setup.github.clone(), "needsLogin"),
            ("checkout there", "checkout=yes".into(), |s| s.setup.project.clone(), "ready"),
            ("checkout missing", "checkout=no".into(), |s| s.setup.project.clone(), "missing"),
            ("connected", String::new(), |s| s.setup.connection.clone(), "connected"),
            ("key sync off", String::new(), |s| s.setup.key_sync.clone(), "off"),
            ("bot off", String::new(), |s| s.setup.github_bot.clone(), "off"),
            ("agent signed in", "opencode=1.2\nopencodeLogin=true".into(), |s| s.setup.agents.iter().filter(|a| a.signed_in).map(|a| a.id.clone()).collect(), "opencode"),
            ("login without the CLI", "login=true".into(), |s| s.setup.agents.iter().filter(|a| a.signed_in).map(|a| a.id.clone()).collect(), ""),
        ];
        for (name, text, field, expected) in cases {
            assert_eq!(field(&read(text)), *expected, "{name}");
        }
        assert_eq!(read_with(&box_machine(), None, &seen("")).setup.project, "notSelected");
    }

    #[test]
    fn readiness_and_caption_follow_the_problems() {
        let status = read(&healthy());
        assert!(status.ready, "{:?}", status.facts);
        assert_eq!(status.caption, "Keeps going when this Mac sleeps");
        let status = read("claude=2.1\nlogin=false\ncheckout=no");
        assert!(!status.ready);
        assert_eq!(status.caption, "Install Run host in Settings → Machines · Claude Code not logged in · no checkout of this project");
        assert!(!status.project_only, "other problems besides the checkout");
        assert!(!read(&healthy()).project_only);
        let status = read(&healthy().replace("checkout=yes", "checkout=no"));
        assert!(!status.ready && status.project_only, "{}", status.caption);
        // An API key is enough: Claude Code signed out is then not a problem.
        let status = read(&healthy().replace("login=true", "login=false"));
        assert!(status.ready, "{}", status.caption);
        // Keys with no wall on Linux block the machine.
        let status = read(&healthy().replace("wall=ready", "wall=open"));
        assert_eq!(status.caption, "Protect the API keys in Settings → Machines");
    }

    #[test]
    fn a_missing_checkout_offers_the_clone_from_origin() {
        let mut facts = seen("checkout=no");
        facts.origin = Some("git@github.com:me/app.git".into());
        let status = read_with(&box_machine(), Some("/srv/app"), &facts);
        let checkout = status.facts.iter().find(|f| f.label == "Checkout").unwrap();
        assert_eq!(checkout.fix.as_deref(), Some(clone_fix_command("klide-box", "git@github.com:me/app.git", "/srv/app").as_str()));
    }

    #[test]
    fn key_sync_words_come_from_the_capability_and_the_manifests() {
        let mut machine = box_machine();
        machine.sync_keys = true;
        let keys: BTreeMap<String, String> = [("openrouter".to_string(), "sk-or".to_string())].into();
        let mut facts = seen("hostApi=remote-api");
        facts.local_keys = Some(Ok(keys.clone()));
        assert_eq!(read_with(&machine, None, &facts).setup.key_sync, "unavailable");
        facts.probe.insert("hostApi".into(), "remote-api key-sync".into());
        assert_eq!(read_with(&machine, None, &facts).setup.key_sync, "pending");
        // What a resync just left there counts, not the stale probe line.
        facts.held_manifest = Some(keys.iter().map(|(k, v)| (k.clone(), crate::machine_inference::fingerprint(v))).collect());
        let pending = crate::machine_inference::pending(&keys, facts.held_manifest.as_ref().unwrap());
        assert_eq!(read_with(&machine, None, &facts).setup.key_sync, if pending.is_empty() { "inSync" } else { "pending" });
        facts.local_keys = Some(Err("Keychain locked".into()));
        let status = read_with(&machine, None, &facts);
        assert_eq!(status.setup.key_sync, "pending");
        assert!(status.facts.iter().any(|f| f.label == "Key sync" && f.value == "Keychain locked"));
    }

    #[test]
    fn self_hosted_endpoints_have_their_own_word_and_make_a_machine_usable() {
        let print = crate::machine_inference::fingerprint;
        let lab = r#"{"label":"Lab","baseUrl":"https://lab.example/v1"}"#;
        let mut machine = box_machine();
        machine.sync_keys = true;
        machine.endpoints = [("custom:lab".to_string(), print(lab))].into();
        let mut facts = seen(&format!("host={}\nhostApi=remote-api key-sync self-hosted\napiKeys=custom:lab openrouter\napiManifest={{\"custom:lab\":\"{}\",\"openrouter\":\"{}\"}}", current_host(), print(lab), print("sk-or")));
        facts.local_keys = Some(Ok([("openrouter".to_string(), "sk-or".to_string())].into()));
        facts.local_endpoints = Some(Ok([("custom:lab".to_string(), lab.to_string())].into()));
        let status = read_with(&machine, None, &facts);
        // Neither part mistakes the other's entries for a change.
        assert_eq!((status.setup.key_sync.as_str(), status.setup.endpoint_sync.as_str()), ("inSync", "inSync"));
        assert_eq!(status.setup.api_keys, ["custom:lab", "openrouter"]);
        assert_eq!(status.setup.credentials, "ready");
        let line = |label: &str| status.facts.iter().find(|f| f.label == label).map(|f| f.value.as_str());
        assert_eq!(line("Self-hosted models"), Some("lab · in sync with this Mac"));
        assert!(!line("API keys").unwrap().contains("lab"));
        // Its address changed on this Mac: only the endpoint waits.
        facts.local_endpoints = Some(Ok([("custom:lab".to_string(), lab.replace("lab.example", "new.example"))].into()));
        let status = read_with(&machine, None, &facts);
        assert_eq!((status.setup.key_sync.as_str(), status.setup.endpoint_sync.as_str()), ("inSync", "pending"));
        facts.probe.insert("hostApi".into(), "remote-api key-sync".into());
        assert_eq!(read_with(&machine, None, &facts).setup.endpoint_sync, "unavailable");
    }

    #[test]
    fn unreachable_machines_name_why() {
        let machine = box_machine();
        for (err, word, caption) in [
            ("Host key verification failed.", "needsTrust", "Confirm SSH connection"),
            ("me@box: Permission denied (publickey).", "needsAuthentication", "SSH sign-in needed"),
            ("ssh: connect to host box port 22: Operation timed out", "offline", "Offline"),
            ("Unsupported remote system: Plan9", "unsupported", "Unsupported remote system: Plan9"),
        ] {
            let status = unreachable(base_status(&machine, None), &machine, err);
            assert_eq!((status.setup.connection.as_str(), status.caption.as_str(), status.ready), (word, caption, false), "{err}");
        }
    }

    #[test]
    fn the_helper_verdict_is_current_behind_outdated_or_missing() {
        let ours = "abc123";
        let same = format!("{} {} {ours}", env!("CARGO_PKG_VERSION"), crate::pty_wire::PROTOCOL_VERSION);
        let older = format!("{} {} 000000", env!("CARGO_PKG_VERSION"), crate::pty_wire::PROTOCOL_VERSION);
        assert_eq!(helper_verdict_against(None, "", &[], ours), HelperVerdict::Missing);
        assert_eq!(helper_verdict_against(Some(&same), "", &[], ours), HelperVerdict::Current);
        assert_eq!(helper_verdict_against(Some(&older), "", &[], ours), HelperVerdict::Behind);
        assert_eq!(helper_verdict_against(Some(&older), "", &[], "unknown"), HelperVerdict::Current, "an app with no source never calls a helper behind");
        assert_eq!(helper_verdict_against(Some("0.0.1 3 abc123"), "", &[], ours), HelperVerdict::Outdated);
        assert_eq!(helper_verdict_against(Some(&same), "remote-api", &["remote-api", "remote-vibe"], ours), HelperVerdict::Outdated);
        assert_eq!(helper_verdict_against(Some(&same), "remote-vibe remote-api", &["remote-api", "remote-vibe"], ours), HelperVerdict::Current);
        assert!(HelperVerdict::Current.runs() && HelperVerdict::Behind.runs());
        assert!(!HelperVerdict::Outdated.runs() && !HelperVerdict::Missing.runs());
        // A Pong tells the same release apart from another, nothing finer.
        assert_eq!(pong_verdict(env!("CARGO_PKG_VERSION"), crate::pty_wire::PROTOCOL_VERSION), HelperVerdict::Current);
        assert_eq!(pong_verdict("0.0.1", crate::pty_wire::PROTOCOL_VERSION), HelperVerdict::Outdated);
        assert_eq!(pong_verdict(env!("CARGO_PKG_VERSION"), 0), HelperVerdict::Outdated);
    }

    #[test]
    fn probes_name_the_installed_helper_and_the_credentials_capability() {
        let unix = probe_script(None);
        assert!(unix.contains(&format!("{} ptyd version", crate::remote_platform::UNIX_HELPER)));
        assert!(unix.contains(&format!("grep -qw {}", crate::machine_credentials::CAPABILITY)));
        assert!(!unix.contains("{helper}") && !unix.contains("{credentials}"));
        let windows = windows_probe(None);
        assert!(windows.contains("& (Join-Path $HOME '.klide/bin/klide.exe') ptyd version"));
        assert!(windows.contains(&format!(r"'\b{}\b'", crate::machine_credentials::CAPABILITY)));
        assert!(!windows.contains("{helper}") && !windows.contains("{credentials}"));
    }

    /// `src/machineReadiness.cases.json` is read by `machineReadiness.test.ts`
    /// too, so the picker and Move can't drift from what a start accepts.
    #[test]
    fn remote_need_matches_the_frontend_cases() {
        #[derive(Deserialize)]
        struct Case { provider: String, model: String, need: String, #[serde(default)] api: Option<String> }
        let cases: Vec<Case> = serde_json::from_str(include_str!("../../src/machineReadiness.cases.json")).unwrap();
        assert!(cases.len() >= 6);
        for case in cases {
            let (need, api) = match remote_need(&case.provider, &case.model) {
                Ok(RemoteNeed::AgentLogin { .. }) => ("agentLogin", None),
                Ok(RemoteNeed::RoutedAgent { api, .. }) => ("routedAgent", Some(api)),
                Ok(RemoteNeed::Kit { api }) => ("kit", Some(api)),
                Err(_) => ("unsupported", None),
            };
            assert_eq!((need, api), (case.need.as_str(), case.api.clone()), "{} / {}", case.provider, case.model);
        }
    }
}
