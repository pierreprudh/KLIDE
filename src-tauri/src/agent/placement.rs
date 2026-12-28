//! Placement: where a Conversation runs — this Mac, or a Remote machine.
//!
//! The one owner of that answer. A Conversation with a binding at
//! `remote-runs/<id>.json` runs on that Machine through the native SSH
//! transport; without one it runs on this Mac. The UI's
//! `conversationMachines.ts` is only a cache of `agent_conversation_placements`.
//!
//! Transitions, each published by a single file change so a crash between
//! steps leaves the Conversation wholly in one place:
//! - `place` — first message on a Machine, or the last step of a move.
//! - `bring_back` — remembers the Machine still has to let go
//!   (`<id>.release.json`), then removes the binding.
//!
//! Legacy tmux Conversations never had a binding: they exist only in the UI's
//! store and keep their terminal attachment there.
use super::validate_run_id;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::Manager;

/// A Conversation's Machine and how to reach it.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct Binding {
    pub machine_id: String,
    pub ssh_host: String,
    pub checkout: String,
    #[serde(default)]
    pub inference: Option<crate::machine_inference::RemoteInference>,
    #[serde(default)]
    pub os: crate::remote_platform::HostOs,
}

fn dir(base: &Path) -> PathBuf {
    base.join("remote-runs")
}

fn binding_path(base: &Path, id: &str) -> Result<PathBuf, String> {
    validate_run_id(id)?;
    Ok(dir(base).join(format!("{id}.json")))
}

pub(crate) fn pending_release_path(base: &Path, id: &str) -> Result<PathBuf, String> {
    validate_run_id(id)?;
    Ok(dir(base).join(format!("{id}.release.json")))
}

/// Serializes every placement change and remote start of one Conversation,
/// across processes.
pub(crate) fn lock(base: &Path, id: &str) -> Result<crate::process_lock::Lease, String> {
    validate_run_id(id)?;
    std::fs::create_dir_all(dir(base)).map_err(|e| e.to_string())?;
    crate::process_lock::exclusive(&dir(base).join(format!("{id}.lock")))
}

/// The Machine `id` runs on, or `None` for this Mac. An unreadable binding is
/// an error, never a silent fallback to this Mac.
pub(crate) fn get(base: &Path, id: &str) -> Result<Option<Binding>, String> {
    match std::fs::read(binding_path(base, id)?) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| format!("Remote Run placement cannot be read: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Put `id` on `binding`'s Machine. Idempotent for the same Machine; refused
/// when it already runs on another one.
pub(crate) fn place(base: &Path, id: &str, binding: &Binding) -> Result<(), String> {
    if let Some(current) = get(base, id)? {
        if current.machine_id != binding.machine_id {
            return Err("This conversation already belongs to another machine".into());
        }
    }
    std::fs::create_dir_all(dir(base)).map_err(|e| e.to_string())?;
    let bytes = serde_json::to_vec(binding).map_err(|e| e.to_string())?;
    crate::durable::write_atomic_private(&binding_path(base, id)?, &bytes)
}

/// Return `id` to this Mac. The Machine's binding is kept as a pending release
/// first, so a crash in between leaves it on the Machine, never nowhere.
pub(crate) fn bring_back(base: &Path, id: &str, binding: &Binding) -> Result<(), String> {
    let bytes = serde_json::to_vec(binding).map_err(|e| e.to_string())?;
    crate::durable::write_atomic_private(&pending_release_path(base, id)?, &bytes)?;
    match std::fs::remove_file(binding_path(base, id)?) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// The Machine that still holds an earlier copy of `id`, if that is
/// `machine_id`.
pub(crate) fn pending_release(base: &Path, id: &str, machine_id: &str) -> Result<Option<Binding>, String> {
    let Ok(bytes) = std::fs::read(pending_release_path(base, id)?) else { return Ok(None) };
    let earlier: Binding = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    Ok((earlier.machine_id == machine_id).then_some(earlier))
}

/// The Machine has let go of its copy.
pub(crate) fn released(base: &Path, id: &str) -> Result<(), String> {
    let _ = std::fs::remove_file(pending_release_path(base, id)?);
    Ok(())
}

/// Every Conversation that runs on a Machine: id → Machine id. Unreadable
/// bindings are skipped here; `get` still reports them for that Conversation.
pub(crate) fn all(base: &Path) -> Result<HashMap<String, String>, String> {
    let entries = match std::fs::read_dir(dir(base)) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
        Err(e) => return Err(e.to_string()),
    };
    let mut placed = HashMap::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".json")) else { continue };
        if id.ends_with(".release") || validate_run_id(id).is_err() {
            continue;
        }
        if let Ok(Some(binding)) = get(base, id) {
            placed.insert(id.to_string(), binding.machine_id);
        }
    }
    Ok(placed)
}

/// Where every Conversation runs, for the UI's cache: id → Machine id. A
/// Conversation absent here runs on this Mac (or is a legacy tmux one).
#[tauri::command]
pub async fn agent_conversation_placements(app: tauri::AppHandle) -> Result<HashMap<String, String>, String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::blocking::run(move || all(&base)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn directory(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "klide-placement-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn on(machine: &str) -> Binding {
        Binding {
            machine_id: machine.into(),
            ssh_host: format!("{machine}-ssh"),
            checkout: "~/code/project".into(),
            inference: None,
            os: crate::remote_platform::HostOs::Linux,
        }
    }

    #[test]
    fn a_conversation_runs_here_until_it_is_placed() {
        let base = directory("here");
        assert!(get(&base, "c").unwrap().is_none());
        assert!(all(&base).unwrap().is_empty());
        place(&base, "c", &on("box")).unwrap();
        assert_eq!(get(&base, "c").unwrap().unwrap().machine_id, "box");
        assert_eq!(all(&base).unwrap().get("c").map(String::as_str), Some("box"));
        // A retried place on the same machine is harmless; another is refused.
        place(&base, "c", &on("box")).unwrap();
        assert!(place(&base, "c", &on("vps")).is_err());
        assert_eq!(get(&base, "c").unwrap().unwrap().machine_id, "box");
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn a_move_that_crashes_before_publishing_leaves_the_conversation_here() {
        crate::durable::wait_for_disk_here();
        let base = directory("move-crash");
        // Crash point: files and history sent, binding not yet written.
        let _lease = lock(&base, "c").unwrap();
        assert!(get(&base, "c").unwrap().is_none());
        assert!(all(&base).unwrap().is_empty());
        // Crash point: binding written, reply lost. Rust still answers truthfully.
        place(&base, "c", &on("box")).unwrap();
        assert_eq!(all(&base).unwrap().get("c").map(String::as_str), Some("box"));
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn bringing_back_keeps_a_pending_release_until_the_machine_lets_go() {
        let base = directory("back");
        place(&base, "c", &on("box")).unwrap();
        bring_back(&base, "c", &on("box")).unwrap();
        assert!(get(&base, "c").unwrap().is_none());
        assert!(all(&base).unwrap().is_empty(), "a pending release is not a placement");
        assert!(pending_release(&base, "c", "vps").unwrap().is_none());
        assert_eq!(pending_release(&base, "c", "box").unwrap().unwrap().ssh_host, "box-ssh");
        released(&base, "c").unwrap();
        assert!(pending_release(&base, "c", "box").unwrap().is_none());
        // Moving back to the machine afterwards places it again.
        place(&base, "c", &on("box")).unwrap();
        assert_eq!(get(&base, "c").unwrap().unwrap().machine_id, "box");
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn a_bring_back_that_crashes_midway_leaves_the_conversation_on_its_machine() {
        crate::durable::wait_for_disk_here();
        let base = directory("back-crash");
        place(&base, "c", &on("box")).unwrap();
        // Crash point: pending release written, binding not yet removed.
        let bytes = serde_json::to_vec(&on("box")).unwrap();
        crate::durable::write_atomic_private(&pending_release_path(&base, "c").unwrap(), &bytes).unwrap();
        assert_eq!(get(&base, "c").unwrap().unwrap().machine_id, "box");
        assert_eq!(all(&base).unwrap().len(), 1);
        // A retried bring-back completes; a second one finds nothing to remove.
        bring_back(&base, "c", &on("box")).unwrap();
        bring_back(&base, "c", &on("box")).unwrap();
        assert!(get(&base, "c").unwrap().is_none());
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn corruption_is_not_a_local_fallback_and_ids_are_not_paths() {
        let base = directory("corrupt");
        place(&base, "c", &on("box")).unwrap();
        place(&base, "d", &on("vps")).unwrap();
        std::fs::write(binding_path(&base, "c").unwrap(), "bad json").unwrap();
        assert!(get(&base, "c").is_err());
        assert!(place(&base, "c", &on("box")).is_err(), "never overwrite what can't be read");
        assert_eq!(all(&base).unwrap().len(), 1);
        assert!(get(&base, "../c").is_err());
        assert!(place(&base, "../c", &on("box")).is_err());
        std::fs::remove_dir_all(base).unwrap();
    }
}
