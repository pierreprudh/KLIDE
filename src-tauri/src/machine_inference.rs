//! Explicit destination-side API credentials; secrets never enter the frontend.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

pub const DEFAULT_MODEL: &str = "deepseek/deepseek-v4.1-flash-1017";
pub const CAPABILITY: &str = "remote-openrouter";
/// A host that runs Kit on, and routes Claude Code to, any authorized API.
pub const API_CAPABILITY: &str = "remote-api";
/// A host that takes the Mac's whole key set (`ptyd sync-keys`) behind the
/// secret wall (`secret_wall.rs`).
pub const SYNC_CAPABILITY: &str = "key-sync";
/// A host that admits Vibe conversations on the machine's own login.
pub const VIBE_CAPABILITY: &str = "remote-vibe";
/// A macOS host that keeps synced keys in its Run host's memory only, never
/// on disk (`secret_wall::vault`) — macOS has no namespace wall to hide a key
/// file behind, so the keys get no file at all.
pub const MEMORY_CAPABILITY: &str = "key-memory";
pub const KEY_PATH: &str = "~/.klide/remote-api/openrouter/api-key";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteInference {
    pub provider: String,
    pub model: String,
}
impl Default for RemoteInference {
    fn default() -> Self { Self { provider: "openrouter".into(), model: DEFAULT_MODEL.into() } }
}
impl RemoteInference {
    pub fn validate(&self) -> Result<(), String> {
        if self.provider != "openrouter" || self.model.trim().is_empty() || self.model.trim() != self.model || self.model.len() > 256 || self.model.chars().any(char::is_control) || self.model == "default" {
            return Err("Choose OpenRouter and a valid model ID.".into());
        }
        Ok(())
    }
    pub fn selected_model(&self) -> Result<String, String> {
        self.validate()?;
        Ok(format!("{}{}", crate::harness_source::PREFIX, serde_json::to_string(&crate::harness_source::Selection { provider: self.provider.clone(), model: self.model.clone(), effort: None }).map_err(|e| e.to_string())?))
    }
}

/// The hosted APIs a remote machine can hold a key for: a builtin keyed row
/// whose key is a plain secret and whose URL needs nothing from this Mac. Subscription CLIs keep their own login, local
/// servers need none, and a token command (Vertex's gcloud) runs only here.
pub fn remote_api_provider(id: &str) -> bool {
    crate::providers::lookup(id).is_some_and(|entry| {
        entry.group == crate::providers::ProviderGroup::Hosted
            && matches!(entry.key, crate::providers::KeySource::Hosted { token_command: None, .. })
            // An account-scoped URL (Azure resource, AWS region…) is filled from
            // this Mac's settings, which the machine does not have.
            && !matches!(entry.wire, crate::providers::WireFormat::OpenAi(cfg) if cfg.chat_url.contains("${"))
    })
}

/// Everything a machine can hold a credential for: a hosted API's key, or a
/// self-hosted endpoint (`machine_endpoints.rs`).
pub fn remote_source(id: &str) -> bool { remote_api_provider(id) || crate::machine_endpoints::is_id(id) }

/// Which part of what a machine holds a push replaces: API keys and
/// self-hosted endpoints have their own switches, so neither erases the other.
/// `All` is an app from before endpoints (no scope on the wire), and a removal.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Scope { #[default] All, Hosted, Endpoints }
impl Scope {
    pub fn is_all(&self) -> bool { *self == Self::All }
    pub fn owns(self, id: &str) -> bool {
        match self {
            Self::All => true,
            Self::Hosted => !id.starts_with(crate::custom_providers::CUSTOM_ID_PREFIX),
            Self::Endpoints => id.starts_with(crate::custom_providers::CUSTOM_ID_PREFIX),
        }
    }
    /// The part of a machine's manifest this scope is about.
    pub fn part(self, manifest: &Manifest) -> Manifest {
        manifest.iter().filter(|(id, _)| self.owns(id)).map(|(id, print)| (id.clone(), print.clone())).collect()
    }
}

/// Is this process a Run host (`klide ptyd` / `klide scheduled`)? Only there
/// does a machine's own credential store answer.
pub(crate) fn is_run_host() -> bool {
    matches!(std::env::args().nth(1).as_deref(), Some("ptyd" | "scheduled"))
}

fn provider_dir(provider: &str) -> Result<String, String> {
    if !remote_source(provider) { return Err(format!("{provider} keys cannot be authorized on a remote machine")); }
    Ok(format!(".klide/remote-api/{provider}"))
}

/// Ready when the machine can run *something*: Claude Code on its login, or
/// Kit / a routed Claude Code on at least one authorized API key.
pub fn credential_ready(cli_installed: bool, claude_logged_in: bool, api_keys: &[String]) -> bool {
    (cli_installed && claude_logged_in) || !api_keys.is_empty()
}

pub(crate) fn destination_key(path: &Path) -> Result<Option<String>, String> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Cannot read the destination API key file.".into()),
    };
    if !metadata.file_type().is_file() || metadata.len() > 16384 { return Err("The destination API key must be a regular private file.".into()); }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o077 != 0 { return Err("The destination API key file must have mode 600.".into()); }
    }
    let key = std::fs::read_to_string(path).map_err(|_| "Cannot read the destination API key file.")?;
    let key = key.trim();
    if key.is_empty() || key.len() > 16384 || key.chars().any(char::is_control) { return Err("The destination API key file is invalid.".into()); }
    Ok(Some(key.into()))
}

/// The key this machine was given for `provider`, read fresh per request.
pub fn configured_key_for(provider: &str) -> Result<Option<String>, String> {
    if !remote_api_provider(provider) { return Ok(None); }
    stored(provider)
}

/// Whether a run on this machine can use `source`.
pub fn holds(source: &str) -> Result<bool, String> {
    if crate::machine_endpoints::is_id(source) { return Ok(crate::machine_endpoints::held(source).is_some()); }
    Ok(configured_key_for(source)?.is_some())
}

/// What this machine stores under `provider`: a key, or an endpoint's record.
pub(crate) fn stored(provider: &str) -> Result<Option<String>, String> {
    // Inside the walled host the folder is covered; read through its handle.
    if let Some(key) = crate::secret_wall::read_key(provider) { return key; }
    let Some(home) = crate::cli::home_dir_path() else { return Ok(None); };
    profile_key(&home.join(provider_dir(provider)?).join("api-key"))
}

/// OpenRouter's key — kept for hosts probed by `openrouter-status`.
pub fn configured_key() -> Result<Option<String>, String> { configured_key_for("openrouter") }

/// Every provider with a usable key on this machine, for the setup probe.
pub fn configured_providers() -> Vec<String> {
    crate::providers::PROVIDERS.iter().map(|entry| entry.id)
        .filter(|id| remote_api_provider(id) && configured_key_for(id).ok().flatten().is_some())
        .map(String::from).chain(stored_endpoints()).collect()
}

/// The self-hosted endpoints stored as files on this machine. What a macOS Run
/// host holds in memory is added by [`reported_manifest`], as for API keys.
fn stored_endpoints() -> Vec<String> {
    let Some(entries) = crate::cli::home_dir_path().and_then(|home| std::fs::read_dir(home.join(".klide/remote-api")).ok()) else { return Vec::new() };
    entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|id| crate::machine_endpoints::is_id(id)).collect()
}

fn profile_key(path: &Path) -> Result<Option<String>, String> {
    let key = destination_key(path)?;
    if key.is_none() && path.parent().is_some_and(Path::is_dir) {
        return Err("The authorized API key is missing. Authorize it again in Settings → Machines.".into());
    }
    Ok(key)
}

// ── Key sync ─────────────────────────────────────────────────────────────
//
// The machine's keys are a copy of the Mac's: the Mac sends its whole set of
// remote-capable keys, the host replaces what it holds with exactly that set
// (a key deleted on the Mac is deleted there), and answers with a manifest of
// names and fingerprints — never a value — so the Mac can tell "in sync" from
// "3 changes" without reading a secret back.

/// Provider id → fingerprint of the key the machine holds.
pub type Manifest = BTreeMap<String, String>;

/// A short, one-way name for a key: enough to compare, useless to call an API.
pub fn fingerprint(key: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(key.as_bytes());
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// What this machine holds now (host side).
pub fn manifest() -> Manifest {
    configured_providers().into_iter()
        .filter_map(|id| stored(&id).ok().flatten().map(|key| (id, fingerprint(&key))))
        .collect()
}

#[derive(Serialize, Deserialize)]
struct Bundle {
    version: u32,
    keys: BTreeMap<String, String>,
    /// Absent for `All`, and ignored by a helper from before endpoints, which
    /// holds nothing but API keys: "replace the keys" means the same to it.
    #[serde(default, skip_serializing_if = "Scope::is_all")]
    scope: Scope,
    /// Endpoints to try from this machine before anything is stored.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    probe: Vec<String>,
}
const BUNDLE_VERSION: u32 = 1;

/// `klide ptyd sync-keys`: the bundle on stdin, the manifest on stdout.
pub fn sync_main() -> i32 {
    use std::io::Read;
    let mut input = String::new();
    if std::io::stdin().take(1 << 20).read_to_string(&mut input).is_err() { eprintln!("Could not read the key bundle"); return 1; }
    let result = serde_json::from_str::<Bundle>(&input).map_err(|_| "The key bundle is not valid".to_string())
        .and_then(|bundle| {
            if bundle.version != BUNDLE_VERSION { return Err("This helper does not understand the key bundle; update it in Settings → Machines".into()); }
            validate_scoped(&bundle.keys, bundle.scope)?;
            crate::machine_endpoints::try_from_here(&bundle.keys, &bundle.probe)?;
            // macOS: the keys go to the Run host's memory, never to disk.
            #[cfg(target_os = "macos")]
            { crate::secret_wall::vault::sync(bundle.keys, bundle.scope) }
            #[cfg(not(target_os = "macos"))]
            {
                let home = crate::cli::home_dir_path().ok_or("No home directory")?;
                // Revoking everything needs no wall; storing a key does.
                if !bundle.keys.is_empty() {
                    crate::secret_wall::check().map_err(|_| crate::secret_wall::REFUSED.to_string())?;
                    crate::secret_wall::ensure_no_unwalled_host(&home.join(".klide/run-host"))?;
                }
                apply_sync(&home, &bundle.keys, bundle.scope)
            }
        });
    match result {
        Ok(manifest) => { println!("{}", serde_json::to_string(&manifest).unwrap_or_default()); 0 }
        Err(error) => { eprintln!("{error}"); 1 }
    }
}

/// Replace what `scope` covers under `home` with exactly `keys`. Every value is checked
/// before anything is written, so an invalid bundle changes nothing; a disk
/// error midway can leave part of it, which the next check pushes again.
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn apply_sync(home: &Path, keys: &BTreeMap<String, String>, scope: Scope) -> Result<Manifest, String> {
    validate_scoped(keys, scope)?;
    let root = home.join(".klide/remote-api");
    private_dir(&home.join(".klide"))?;
    private_dir(&root)?;
    for (provider, key) in keys {
        let dir = home.join(provider_dir(provider)?);
        private_dir(&dir)?;
        crate::durable::write_atomic_private(&dir.join("api-key"), key.trim().as_bytes())?;
    }
    for entry in std::fs::read_dir(&root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        // GitHub access has its own switch (`machine_github.rs`).
        if name == crate::machine_github::DIR || !scope.owns(&name) { continue; }
        if !keys.contains_key(&name) { std::fs::remove_dir_all(entry.path()).map_err(|e| format!("Could not remove the {name} key: {e}"))?; }
    }
    Ok(manifest_of(keys))
}

/// [`validate_bundle`], and nothing outside the part `scope` replaces.
pub(crate) fn validate_scoped(keys: &BTreeMap<String, String>, scope: Scope) -> Result<(), String> {
    if let Some(id) = keys.keys().find(|id| !scope.owns(id)) { return Err(format!("{id} does not belong in this sync")); }
    validate_bundle(keys)
}

/// Every key a bundle carries, checked before anything is stored: a remote
/// API or a self-hosted endpoint's record, and one printable, bounded value.
/// A bad bundle changes nothing.
pub(crate) fn validate_bundle(keys: &BTreeMap<String, String>) -> Result<(), String> {
    for (provider, key) in keys {
        provider_dir(provider)?;
        if key.trim().is_empty() || key.len() > 16384 || key.chars().any(char::is_control) { return Err(format!("The {provider} key is not valid")); }
        if crate::machine_endpoints::is_id(provider) { crate::machine_endpoints::parse(provider, key)?; }
    }
    Ok(())
}

/// Names and fingerprints of a key set — what a machine reports, never a value.
pub(crate) fn manifest_of(keys: &BTreeMap<String, String>) -> Manifest {
    keys.iter().map(|(provider, key)| (provider.clone(), fingerprint(key.trim()))).collect()
}

/// What `ptyd api-manifest` reports. A macOS host asks its Run host's memory
/// (empty when none runs) and adds any key file the person placed by hand;
/// elsewhere it is the files behind the wall.
pub fn reported_manifest() -> Manifest {
    #[cfg(target_os = "macos")]
    {
        let mut held = crate::secret_wall::vault::host_manifest().unwrap_or_default();
        for (id, print) in manifest() { held.entry(id).or_insert(print); }
        held
    }
    #[cfg(not(target_os = "macos"))]
    { manifest() }
}

/// Whether a machine check may send the keys again by itself. Only a memory
/// host loses its keys (a restart, a helper update), and only the exact set
/// the person confirmed for this machine goes back: the host reports nothing,
/// this Mac still has keys, and their fingerprints equal the ones recorded at
/// the last confirmed sync. Anything added or changed since waits for the
/// person's own confirmation in Settings, so no key leaves this Mac that the
/// person did not already agree to send to this machine.
pub fn should_resync(remote: &Manifest, local: &BTreeMap<String, String>, confirmed: Option<&Manifest>) -> bool {
    remote.is_empty() && !local.is_empty() && confirmed == Some(&manifest_of(local))
}

/// Which machines key sync may send to: Linux behind its wall, a macOS host
/// whose helper keeps keys in memory, nothing else.
pub(crate) fn sync_supported(os: crate::remote_platform::HostOs, capabilities: &str) -> Result<(), String> {
    use crate::remote_platform::HostOs;
    match os {
        HostOs::Linux => Ok(()),
        HostOs::Macos if capabilities.split_whitespace().any(|c| c == MEMORY_CAPABILITY) => Ok(()),
        HostOs::Macos => Err("This Mac's Klide helper can't hold keys in memory yet — update it in Settings → Machines, then sync again".into()),
        HostOs::Windows => Err("Key sync is available on Linux and macOS machines for now.".into()),
    }
}

fn private_dir(dir: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        if !dir.exists() { std::fs::DirBuilder::new().mode(0o700).create(dir).map_err(|e| e.to_string())?; }
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())
    }
    #[cfg(not(unix))]
    { std::fs::create_dir_all(dir).map_err(|e| e.to_string()) }
}

/// Every remote-capable key this Mac holds (Mac side). A key that is set but
/// can't be read right now (a locked Keychain, an unresolved `${VAR}`) fails
/// the whole set: sync replaces the machine's keys, so leaving it out would
/// delete it there.
pub fn local_keys() -> Result<BTreeMap<String, String>, String> {
    let mut keys = BTreeMap::new();
    for id in crate::providers::PROVIDERS.iter().map(|entry| entry.id).filter(|id| remote_api_provider(id)) {
        if !crate::providers::key_status(id).is_ok_and(|status| status.has_key) { continue; }
        match crate::providers::provider_key(id) {
            Ok(Some(key)) => { keys.insert(id.to_string(), key); }
            Ok(None) => {}
            Err(error) => return Err(format!("Could not read the {id} key on this Mac ({error}); nothing was synced")),
        }
    }
    Ok(keys)
}

/// Which providers differ between this Mac and a machine's manifest.
pub fn pending(local: &BTreeMap<String, String>, remote: &Manifest) -> Vec<String> {
    let mut ids: Vec<String> = local.iter().filter(|(id, key)| remote.get(*id) != Some(&fingerprint(key.trim()))).map(|(id, _)| id.clone()).collect();
    ids.extend(remote.keys().filter(|id| !local.contains_key(*id)).cloned());
    ids.sort(); ids.dedup();
    ids
}

/// Held while a push decides what a machine should hold and sends it — the
/// switch and a removal alike — so a removal can't erase the keys while a
/// sync turned on a moment earlier is still sending them. A machine check
/// pushes only the set the person already confirmed, back to a memory host
/// that lost it ([`resync`]); anything else it reports as `pending`.
static SYNC_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
pub(crate) fn sync_lock() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    SYNC_LOCK.lock().map_err(|_| "Key sync lock unavailable".into())
}

/// Erase every key Klide put on a machine being removed, under the lock. An
/// empty bundle carries nothing to harvest, so it needs no pinned helper — a
/// machine installed before pinning can still be cleaned up and removed.
pub(crate) fn revoke(ssh_host: &str) -> Result<(), String> {
    let _held = sync_lock()?;
    push(ssh_host, BTreeMap::new(), None, Scope::All, Vec::new()).map(|_| ())
}

/// Send the confirmed set again to a memory host that lost it, under the same
/// lock and to the same pinned helper as the switch. Re-reads the machine
/// under the lock, so a switch turned off or a set changed meanwhile wins.
pub(crate) fn resync(id: &str, keys: BTreeMap<String, String>, scope: Scope) -> Result<Manifest, String> {
    let _held = sync_lock()?;
    let machine = crate::machines::get(id).ok_or("Machine was removed")?;
    let confirmed = if scope == Scope::Endpoints { Some(&machine.endpoints) } else { machine.synced_fingerprints.as_ref().filter(|_| machine.sync_keys) };
    if confirmed != Some(&manifest_of(&keys)) {
        return Err("Key sync changed meanwhile; nothing was sent".into());
    }
    push(&machine.ssh_host, keys, machine.helper_sha256.as_deref(), scope, Vec::new())
}

/// Exit code and marker the remote side uses when the helper it was about to
/// hand the keys to is not the binary Klide installed.
const HELPER_MISMATCH: &str = "klide-helper-mismatch";

/// The remote command that receives a bundle holding keys: fingerprint
/// `~/.klide/bin/klide`, refuse unless it is the binary Klide installed, then
/// `exec` that same file in the same SSH session — no second connection, so
/// no window to swap it between the check and the run. This catches a
/// replaced binary; it can't defeat an account that also rewrites its shell
/// startup, which is why the secret wall, not the binary, guards the keys.
fn verified_sync_command(expected_sha256: &str) -> Result<String, String> {
    if expected_sha256.len() != 64 || !expected_sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("The pinned helper fingerprint is malformed — reinstall the host on this machine".into());
    }
    let expected = expected_sha256.to_ascii_lowercase();
    Ok(format!(
        r#"bin={helper}; sum=$(sha256sum "$bin" 2>/dev/null || shasum -a 256 "$bin" 2>/dev/null); [ "${{sum%% *}}" = "{expected}" ] || {{ echo {HELPER_MISMATCH} >&2; exit 97; }}; exec "$bin" ptyd sync-keys"#,
        helper = crate::remote_platform::UNIX_HELPER,
    ))
}

/// Push `keys` (all of `scope`; empty revokes it) to `ssh_host`, after the
/// machine has tried the endpoints in `probe`. A bundle
/// that holds any key goes only to a helper matching `helper_sha256`, the
/// fingerprint recorded when Klide installed it; without one it isn't sent.
pub(crate) fn push(ssh_host: &str, keys: BTreeMap<String, String>, helper_sha256: Option<&str>, scope: Scope, probe: Vec<String>) -> Result<Manifest, String> {
    let command = if keys.is_empty() {
        format!("{} ptyd sync-keys", crate::remote_platform::UNIX_HELPER)
    } else {
        let pinned = helper_sha256.ok_or("This machine's helper isn't pinned yet — reinstall the host on it (Settings → Machines), then sync again")?;
        verified_sync_command(pinned)?
    };
    let bundle = serde_json::to_vec(&Bundle { version: BUNDLE_VERSION, keys, scope, probe }).map_err(|e| e.to_string())?;
    let out = crate::machine_connection::run_input(ssh_host, &command, bundle).map_err(|error| {
        if error.contains(HELPER_MISMATCH) {
            "The helper on this machine (~/.klide/bin/klide) isn't the one Klide installed — no keys were sent. Reinstall the host, then sync again".to_string()
        } else { error }
    })?;
    // The manifest is the last line: a login banner may come first.
    let stdout = String::from_utf8_lossy(&out.stdout);
    let last = stdout.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("");
    serde_json::from_str(last.trim()).map_err(|_| "The machine did not confirm its keys".into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult { synced: Vec<String> }

/// The confirmation shown before keys leave this Mac: the destination and
/// one fingerprint per key, never a key.
fn key_sync_prompt(ssh_host: &str, keys: &BTreeMap<String, String>) -> String {
    let lines: Vec<String> = keys.iter().map(|(id, key)| format!("  {id}  {}", fingerprint(key.trim()))).collect();
    format!(
        "Send this Mac's provider API keys to\n\n  {ssh_host}\n\n{}\n\nOnly fingerprints are shown; the keys travel over your SSH connection.",
        if lines.is_empty() { "  (no keys set on this Mac)".to_string() } else { lines.join("\n") }
    )
}

/// Turn key sync on (push this Mac's keys now, or again when they changed)
/// or off (remove every key Klide put on the machine). Either way the switch
/// is saved on the Machine. Sending keys asks first in a native dialog drawn
/// here, so no renderer can send them unseen; turning sync off just erases.
#[tauri::command]
pub async fn machine_key_sync(app: tauri::AppHandle, id: String, enabled: bool) -> Result<SyncResult, String> {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let lookup = id.clone();
    let (confirmed, keys) = crate::blocking::run(move || {
        let machine = crate::machines::get(&lookup).ok_or("Machine is no longer configured")?;
        crate::machines::validate_machine(&machine)?;
        // Keys go where an agent's commands can't read them: behind Linux's
        // wall, or a macOS Run host's memory (its helper must say it can).
        let os = crate::machine_connection::target(&machine.ssh_host)?.os;
        let capabilities = if os == crate::remote_platform::HostOs::Macos {
            crate::machine_connection::run(&machine.ssh_host, &format!("{} ptyd capabilities 2>/dev/null", os.helper_word()))
                .map(|out| String::from_utf8_lossy(&out.stdout).into_owned()).unwrap_or_default()
        } else { String::new() };
        sync_supported(os, &capabilities)?;
        let keys = if enabled { local_keys()? } else { BTreeMap::new() };
        if !keys.is_empty() && machine.helper_sha256.is_none() {
            return Err("This machine's helper isn't pinned yet — reinstall the host on it (Settings → Machines), then sync again".into());
        }
        Ok((machine, keys))
    }).await?;
    if enabled {
        let prompt = key_sync_prompt(&confirmed.ssh_host, &keys);
        let dialog = app.clone();
        let approved = crate::blocking::run(move || Ok(dialog.dialog().message(prompt)
            .title("Send API Keys")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom("Send Keys".into(), "Cancel".into()))
            .blocking_show())).await?;
        if !approved { return Err("Key sync was cancelled; nothing was sent".into()); }
    }
    crate::blocking::run(move || {
        let _held = sync_lock()?;
        // Re-read under the lock: the machine may have been removed or edited
        // while the dialog was open, and keys go only where the person agreed.
        let machine = crate::machines::get(&id).ok_or("Machine was removed; nothing was sent")?;
        if machine.ssh_host != confirmed.ssh_host || machine.helper_sha256 != confirmed.helper_sha256 {
            return Err("This machine changed while you were confirming; nothing was sent. Try again".into());
        }
        let manifest = push(&machine.ssh_host, keys, machine.helper_sha256.as_deref(), Scope::Hosted, Vec::new())?;
        crate::machines::set_sync_keys(&machine.id, enabled)?;
        // What the person just confirmed: a memory host that later forgets
        // may get exactly this set back without asking (`should_resync`).
        crate::machines::set_synced_fingerprints(&machine.id, enabled.then(|| manifest.clone()))?;
        Ok(SyncResult { synced: manifest.into_keys().collect() })
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn the_key_sync_prompt_names_the_destination_and_fingerprints_only() {
        let keys: BTreeMap<String, String> = [("mistral".to_string(), "sk-live-secret".to_string())].into();
        let prompt = key_sync_prompt("user@vps.example", &keys);
        assert!(prompt.contains("user@vps.example") && prompt.contains("mistral"));
        assert!(prompt.contains(&fingerprint("sk-live-secret")));
        assert!(!prompt.contains("sk-live-secret"));
    }
    #[test]
    fn keys_go_only_to_a_pinned_helper_and_an_empty_bundle_needs_none() {
        let keys: BTreeMap<String, String> = [("openrouter".to_string(), "sk-or".to_string())].into();
        // Refused before any SSH: the host name below is never dialled.
        assert!(push("nobody@invalid.example", keys, None, Scope::Hosted, Vec::new()).unwrap_err().contains("pinned"));
        let sum = "AB".repeat(32);
        let command = verified_sync_command(&sum).unwrap();
        assert!(command.contains(&"ab".repeat(32)), "compared lowercase, as sha256sum prints");
        assert!(command.contains("exec \"$bin\" ptyd sync-keys"), "the checked file is the one run");
        assert!(command.find("exit 97").unwrap() < command.find("exec").unwrap());
        for bad in ["", "abc", &"g".repeat(64), &format!("{}\"; rm -rf ~; \"", "a".repeat(50))] {
            assert!(verified_sync_command(bad).is_err(), "{bad:?}");
        }
    }
    #[test]
    fn a_machine_is_ready_on_a_claude_login_or_any_authorized_key() {
        assert!(credential_ready(true, true, &[]));
        assert!(credential_ready(false, false, &["deepseek".into()]));
        assert!(!credential_ready(true, false, &[]));
    }
    #[test]
    fn a_sync_replaces_the_machines_keys_with_exactly_the_macs() {
        let home = std::env::temp_dir().join(format!("klide-sync-{}", std::process::id()));
        std::fs::create_dir_all(home.join(".klide/remote-api/mistral")).unwrap();
        std::fs::write(home.join(".klide/remote-api/mistral/api-key"), "old").unwrap();
        let keys: BTreeMap<String, String> = [("openrouter".to_string(), "sk-or".to_string()), ("deepseek".to_string(), "sk-ds".to_string())].into();
        let manifest = apply_sync(&home, &keys, Scope::All).unwrap();
        assert_eq!(manifest.keys().collect::<Vec<_>>(), ["deepseek", "openrouter"]);
        assert!(!home.join(".klide/remote-api/mistral").exists(), "a key gone from the Mac is gone here");
        assert_eq!(destination_key(&home.join(".klide/remote-api/openrouter/api-key")).unwrap().as_deref(), Some("sk-or"));
        assert!(pending(&keys, &manifest).is_empty());
        let changed: BTreeMap<String, String> = [("openrouter".to_string(), "sk-new".to_string())].into();
        assert_eq!(pending(&changed, &manifest), ["deepseek", "openrouter"]);
        assert!(apply_sync(&home, &[("ollama".to_string(), "x".to_string())].into(), Scope::All).is_err());
        assert!(home.join(".klide/remote-api/deepseek").exists(), "a refused bundle changes nothing");
        std::fs::create_dir_all(home.join(".klide/remote-api/github-app")).unwrap();
        assert!(apply_sync(&home, &BTreeMap::new(), Scope::All).unwrap().is_empty());
        let left: Vec<_> = std::fs::read_dir(home.join(".klide/remote-api")).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["github-app"], "key sync leaves GitHub access to its own switch");
        std::fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn api_keys_and_self_hosted_endpoints_replace_only_their_own_part() {
        let home = std::env::temp_dir().join(format!("klide-scope-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let held = |home: &Path| { let mut names: Vec<_> = std::fs::read_dir(home.join(".klide/remote-api")).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect(); names.sort(); names };
        let key: BTreeMap<String, String> = [("openrouter".to_string(), "sk-or".to_string())].into();
        let lab: BTreeMap<String, String> = [("custom:lab".to_string(), r#"{"label":"Lab","baseUrl":"https://lab.example/v1","token":"tok"}"#.to_string())].into();
        apply_sync(&home, &key, Scope::Hosted).unwrap();
        apply_sync(&home, &lab, Scope::Endpoints).unwrap();
        assert_eq!(held(&home), ["custom:lab", "openrouter"]);
        apply_sync(&home, &BTreeMap::new(), Scope::Hosted).unwrap();
        assert_eq!(held(&home), ["custom:lab"], "turning key sync off keeps the endpoints");
        apply_sync(&home, &key, Scope::Hosted).unwrap();
        apply_sync(&home, &BTreeMap::new(), Scope::Endpoints).unwrap();
        assert_eq!(held(&home), ["openrouter"], "removing the endpoints keeps the keys");
        assert!(apply_sync(&home, &lab, Scope::Hosted).is_err() && apply_sync(&home, &key, Scope::Endpoints).is_err());
        assert!(apply_sync(&home, &[("custom:lab".to_string(), "sk-not-a-record".to_string())].into(), Scope::Endpoints).is_err());
        apply_sync(&home, &lab, Scope::Endpoints).unwrap();
        apply_sync(&home, &BTreeMap::new(), Scope::All).unwrap();
        assert!(held(&home).is_empty(), "removing the machine erases both");
        std::fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn a_key_bundle_reads_the_same_to_a_helper_from_before_endpoints() {
        #[derive(Deserialize)]
        struct Old { version: u32, keys: BTreeMap<String, String> }
        let keys: BTreeMap<String, String> = [("openrouter".to_string(), "sk-or".to_string())].into();
        let line = serde_json::to_string(&Bundle { version: BUNDLE_VERSION, keys: keys.clone(), scope: Scope::Hosted, probe: Vec::new() }).unwrap();
        let old: Old = serde_json::from_str(&line).unwrap();
        assert!(old.version == BUNDLE_VERSION && old.keys == keys);
        let back: Bundle = serde_json::from_str(r#"{"version":1,"keys":{}}"#).unwrap();
        assert!(back.scope.is_all() && back.probe.is_empty(), "an older app replaces everything, as before");
    }
    #[test]
    fn a_bundle_is_checked_whole_and_its_manifest_never_holds_a_key() {
        let good: BTreeMap<String, String> = [("openrouter".to_string(), " sk-or ".to_string()), ("deepseek".to_string(), "sk-ds".to_string())].into();
        assert!(validate_bundle(&good).is_ok());
        let manifest = manifest_of(&good);
        assert_eq!(manifest.get("openrouter"), Some(&fingerprint("sk-or")), "trimmed like the stored key");
        assert!(manifest.values().all(|v| !v.contains("sk-")), "fingerprints only");
        for bad in [("ollama", "x"), ("openrouter", "  "), ("openrouter", "a\nb"), ("../x", "k")] {
            let bundle: BTreeMap<String, String> = [(bad.0.to_string(), bad.1.to_string())].into();
            assert!(validate_bundle(&bundle).is_err(), "{bad:?}");
        }
        assert!(validate_bundle(&[("openrouter".to_string(), "k".repeat(16385))].into()).is_err());
    }
    #[test]
    fn a_forgotten_set_goes_back_only_when_it_is_the_one_the_person_confirmed() {
        let local: BTreeMap<String, String> = [("openrouter".to_string(), "sk-or".to_string())].into();
        let confirmed = manifest_of(&local);
        assert!(should_resync(&Manifest::new(), &local, Some(&confirmed)));
        assert!(!should_resync(&confirmed, &local, Some(&confirmed)), "the host still holds them");
        let changed: BTreeMap<String, String> = [("openrouter".to_string(), "sk-new".to_string())].into();
        assert!(!should_resync(&Manifest::new(), &changed, Some(&confirmed)), "a changed key waits for the person");
        let added: BTreeMap<String, String> = [("openrouter".to_string(), "sk-or".to_string()), ("deepseek".to_string(), "sk-ds".to_string())].into();
        assert!(!should_resync(&Manifest::new(), &added, Some(&confirmed)), "a new key waits for the person");
        assert!(!should_resync(&Manifest::new(), &local, None), "never confirmed, never sent");
        assert!(!should_resync(&Manifest::new(), &BTreeMap::new(), Some(&Manifest::new())), "nothing to send");
    }
    #[test]
    fn keys_go_to_linux_behind_its_wall_or_a_mac_that_holds_them_in_memory() {
        use crate::remote_platform::HostOs;
        assert!(sync_supported(HostOs::Linux, "").is_ok());
        assert!(sync_supported(HostOs::Macos, &format!("remote-api key-sync {MEMORY_CAPABILITY}")).is_ok());
        assert!(sync_supported(HostOs::Macos, "remote-api key-sync").unwrap_err().contains("update it"));
        assert!(sync_supported(HostOs::Macos, "").is_err());
        assert!(sync_supported(HostOs::Windows, MEMORY_CAPABILITY).is_err());
    }
    #[test]
    fn only_plain_keyed_hosted_apis_can_be_sent_to_a_machine() {
        for id in ["openrouter", "anthropic", "openai", "deepseek", "mistral", "opencode-go"] { assert!(remote_api_provider(id), "{id}"); }
        for id in ["claude-code", "codex", "ollama", "mlx", "google-vertex", "azure", "nope", "../x"] { assert!(!remote_api_provider(id), "{id}"); }
    }
    #[test]
    fn destination_key_is_read_fresh_and_never_silently_falls_back_after_invalid_configuration() {
        let root = std::env::temp_dir().join(format!("klide-destination-key-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir(&root).unwrap();
        let path = root.join("api-key");
        assert_eq!(destination_key(&path).unwrap(), None);
        std::fs::write(&path, "first-test-key").unwrap();
        #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap(); }
        assert_eq!(destination_key(&path).unwrap().as_deref(), Some("first-test-key"));
        std::fs::write(&path, "second-test-key").unwrap();
        assert_eq!(destination_key(&path).unwrap().as_deref(), Some("second-test-key"));
        std::fs::write(&path, "").unwrap();
        assert!(destination_key(&path).is_err());
        std::fs::remove_file(&path).unwrap();
        assert!(profile_key(&path).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}
