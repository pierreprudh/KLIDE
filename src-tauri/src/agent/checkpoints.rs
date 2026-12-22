//! Checkpoints: the rollback snapshot behind every applied write-tool edit.
//!
//! One module owns the on-disk format (`CheckpointEntry`), where it lives
//! (`<runs>/<run_id>/checkpoints/<tool_call_id>.json`), and every operation
//! over it: save, list, revert, accept. The write tool saves through `save`
//! and the Tauri commands below read through the rest, so the format has one
//! speller.
//!
//! A checkpoint is what makes an edit revertable — and what makes auto-accept
//! safe. `save` therefore reports failure instead of swallowing it: the edit
//! still stands (the file was already written), but the caller must say that
//! this edit cannot be reverted.

use std::path::{Path, PathBuf};

use tauri::Manager;

use super::{app_runs_dir, local_files_only, remote_machine, sanitize_file_id, types, validate_run_id};

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CheckpointEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) binary: Option<types::BinaryWrite>,
    pub(crate) tool_call_id: String,
    pub(crate) path: String,
    pub(crate) old_content: String,
    pub(crate) new_content: String,
    pub(crate) is_create: bool,
    /// The workspace the edit was applied in — revert must resolve against
    /// this, never the process cwd.
    pub(crate) workspace_root: String,
    pub(crate) ts: i64,
}

/// Persist one checkpoint atomically (through `durable.rs`, so a reader never
/// sees half a file). An error means no rollback snapshot exists for this
/// edit: the caller must not claim it can be reverted.
pub(crate) fn save(runs_dir: &Path, run_id: &str, entry: &CheckpointEntry) -> Result<(), String> {
    let dir = checkpoint_dir(runs_dir, run_id);
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("cannot create checkpoint directory: {e}"))?;
    let json = serde_json::to_vec(entry).map_err(|e| format!("cannot encode checkpoint: {e}"))?;
    crate::durable::write_atomic(&checkpoint_file(runs_dir, run_id, &entry.tool_call_id), &json)
}

pub(crate) fn checkpoint_file(runs_dir: &Path, run_id: &str, tool_call_id: &str) -> PathBuf {
    runs_dir
        .join(run_id)
        .join("checkpoints")
        .join(format!("{}.json", sanitize_file_id(tool_call_id)))
}

pub(crate) fn checkpoint_dir(runs_dir: &Path, run_id: &str) -> PathBuf {
    runs_dir.join(run_id).join("checkpoints")
}

/// Read all checkpoints for `run_id`, newest first. Pure function over the
/// runs directory — the Tauri command is a thin wrapper.
pub(crate) fn list_checkpoints_at(
    runs_dir: &Path,
    run_id: &str,
) -> Result<Vec<CheckpointEntry>, String> {
    let dir = checkpoint_dir(runs_dir, run_id);
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut entries: Vec<CheckpointEntry> = Vec::new();
    if let Ok(read_dir) = std::fs::read_dir(&dir) {
        for file in read_dir.flatten() {
            // A crashed atomic save leaves its temp sibling behind; it is
            // not a checkpoint.
            if crate::durable::is_tmp_path(&file.path()) {
                continue;
            }
            if let Ok(content) = std::fs::read_to_string(file.path()) {
                if let Ok(entry) = serde_json::from_str::<CheckpointEntry>(&content) {
                    entries.push(entry);
                }
            }
        }
    }
    entries.sort_by(|a, b| b.ts.cmp(&a.ts));
    Ok(entries)
}

/// The file's bytes now, or `None` when it is gone.
fn live_bytes(full: &Path) -> Result<Option<Vec<u8>>, String> {
    match std::fs::read(full) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Cannot read {}: {e}", full.display())),
    }
}

/// What this edit left in the file, and what a revert puts back (`None` when
/// the edit created the file).
fn before_and_after(entry: &CheckpointEntry) -> Result<(Option<Vec<u8>>, Vec<u8>), String> {
    use base64::Engine;
    let decode = |text: &String| {
        base64::engine::general_purpose::STANDARD.decode(text).map_err(|e| format!("Invalid checkpoint: {e}"))
    };
    match &entry.binary {
        Some(binary) => Ok((binary.old_base64.as_ref().map(decode).transpose()?, decode(&binary.new_base64)?)),
        None => Ok((
            (!entry.is_create).then(|| entry.old_content.clone().into_bytes()),
            entry.new_content.clone().into_bytes(),
        )),
    }
}

/// Decide a revert against the file as it is now, and return what the file
/// holds afterwards. A revert may only run while the file still holds what
/// this edit wrote: conversations share the checkout, and anything newer is
/// somebody else's work (or a later edit of this Run, to be reverted first).
/// A deleted text file has nothing to lose, so it comes back, and a created
/// one is already undone. A deleted workbook is refused: its save needs the
/// live file to compare with.
fn plan_revert(entry: &CheckpointEntry, live: Option<&[u8]>) -> Result<Option<Vec<u8>>, String> {
    let (before, after) = before_and_after(entry)?;
    match live {
        Some(live) if live != after => Err(format!(
            "{} changed after this edit. Reverting would erase the newer changes, so it was left as it is.",
            entry.path
        )),
        None if entry.binary.is_some() && before.is_some() => {
            Err(format!("{} was deleted after this edit, so there is nothing to revert.", entry.path))
        }
        _ => Ok(before),
    }
}

/// Walk a whole-run revert without writing, so one file with newer changes
/// refuses it before any other file has moved. `entries` is newest first, the
/// order they are reverted in.
fn preflight_reverts(entries: &[CheckpointEntry]) -> Result<(), String> {
    let mut files: std::collections::HashMap<PathBuf, Option<Vec<u8>>> = std::collections::HashMap::new();
    for entry in entries {
        let ws = crate::workspace::Workspace::new(&entry.workspace_root)?;
        let full = ws.resolve_new(&entry.path)?;
        if entry.binary.is_some() {
            ws.guard(&full, crate::workspace::Access::Agent)?;
        }
        let live = match files.remove(&full) {
            Some(after_newer_reverts) => after_newer_reverts,
            None => live_bytes(&full)?,
        };
        let reverted = plan_revert(entry, live.as_deref())?;
        files.insert(full, reverted);
    }
    Ok(())
}

/// Revert one checkpoint: restore `old_content` for an edit, or remove the
/// file for a create. Consumes the checkpoint file so it cannot be reverted
/// twice. Pure function — the Tauri command is a thin wrapper.
pub(crate) fn revert_checkpoint_at(
    runs_dir: &Path,
    run_id: &str,
    tool_call_id: &str,
) -> Result<(), String> {
    let file = checkpoint_file(runs_dir, run_id, tool_call_id);
    let content = std::fs::read_to_string(&file)
        .map_err(|_| format!("Checkpoint {tool_call_id} not found"))?;
    let entry: CheckpointEntry =
        serde_json::from_str(&content).map_err(|e| format!("Invalid checkpoint: {e}"))?;

    // Resolve against the workspace the edit was applied in, with the same
    // containment guard as the write tools.
    let ws = crate::workspace::Workspace::new(&entry.workspace_root)?;
    let full = ws.resolve_new(&entry.path)?;
    if entry.binary.is_some() {
        ws.guard(&full, crate::workspace::Access::Agent)?;
    }
    let live = live_bytes(&full)?;
    let before = plan_revert(&entry, live.as_deref())?;

    if before.is_none() {
        if live.is_some() {
            std::fs::remove_file(&full).map_err(|e| format!("Cannot remove {}: {e}", entry.path))?;
        }
    } else if let Some(types::BinaryWrite { old_base64: Some(old), new_base64 }) = &entry.binary {
        crate::spreadsheet::save(&entry.workspace_root, &full.to_string_lossy(), old, Some(new_base64))?;
    } else {
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&full, &entry.old_content)
            .map_err(|e| format!("Cannot write {}: {e}", entry.path))?;
    }

    // Remove the checkpoint file so it can't be reverted twice
    let _ = std::fs::remove_file(&file);
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RevertCheckpointsResult {
    reverted: usize,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AcceptCheckpointsResult {
    accepted: usize,
}

pub(crate) fn revert_all_checkpoints_at(
    runs_dir: &Path,
    run_id: &str,
) -> Result<RevertCheckpointsResult, String> {
    let entries = list_checkpoints_at(runs_dir, run_id)?;
    preflight_reverts(&entries)?;
    let mut reverted = 0usize;
    for entry in entries {
        revert_checkpoint_at(runs_dir, run_id, &entry.tool_call_id)?;
        reverted += 1;
    }
    Ok(RevertCheckpointsResult { reverted })
}

/// Accept every checkpoint currently attached to `run_id`: keep the files as
/// they are and consume only their rollback snapshots. Follow-up turns reuse
/// the conversation id, so this establishes a real boundary — a later
/// "revert run" cannot undo edits the user already accepted.
pub(crate) fn accept_all_checkpoints_at(
    runs_dir: &Path,
    run_id: &str,
) -> Result<AcceptCheckpointsResult, String> {
    let entries = list_checkpoints_at(runs_dir, run_id)?;
    let mut accepted = 0usize;
    for entry in entries {
        let file = checkpoint_file(runs_dir, run_id, &entry.tool_call_id);
        std::fs::remove_file(&file)
            .map_err(|e| format!("Cannot accept checkpoint {}: {e}", entry.tool_call_id))?;
        accepted += 1;
    }
    Ok(AcceptCheckpointsResult { accepted })
}

#[tauri::command]
pub async fn agent_list_checkpoints(
    app: tauri::AppHandle,
    run_id: String,
) -> Result<Vec<CheckpointEntry>, String> {
    validate_run_id(&run_id)?;
    if remote_machine::binding(&app.path().app_data_dir().map_err(|e| e.to_string())?, &run_id)?.is_some() { return Ok(Vec::new()); }
    let runs_dir = app_runs_dir(&app)?;
    list_checkpoints_at(&runs_dir, &run_id)
}

#[tauri::command]
pub async fn agent_revert_checkpoint(
    app: tauri::AppHandle,
    run_id: String,
    tool_call_id: String,
) -> Result<(), String> {
    local_files_only(&app, &run_id)?;
    validate_run_id(&run_id)?;
    let runs_dir = app_runs_dir(&app)?;
    revert_checkpoint_at(&runs_dir, &run_id, &tool_call_id)
}

#[tauri::command]
pub async fn agent_revert_run_checkpoints(
    app: tauri::AppHandle,
    run_id: String,
) -> Result<RevertCheckpointsResult, String> {
    local_files_only(&app, &run_id)?;
    validate_run_id(&run_id)?;
    let runs_dir = app_runs_dir(&app)?;
    revert_all_checkpoints_at(&runs_dir, &run_id)
}

#[tauri::command]
pub async fn agent_accept_run_checkpoints(
    app: tauri::AppHandle,
    run_id: String,
) -> Result<AcceptCheckpointsResult, String> {
    local_files_only(&app, &run_id)?;
    validate_run_id(&run_id)?;
    let runs_dir = app_runs_dir(&app)?;
    accept_all_checkpoints_at(&runs_dir, &run_id)
}

#[cfg(test)]
mod tests {
    //! Round-trip + revert tests for the checkpoint store.
    //!
    //! These exercise the pure helpers (`list_checkpoints_at` and
    //! `revert_checkpoint_at`) against a real temp directory so we can
    //! catch regressions in the on-disk format without spinning up Tauri.
    use super::*;
    use std::path::PathBuf;

    /// Build a fresh sandbox: a real workspace root + a `runs` dir underneath.
    /// Returns `(runs_dir, workspace_root)`.
    fn make_sandbox(label: &str) -> (PathBuf, PathBuf) {
        let stamp = format!(
            "klide-checkpoint-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let root = std::env::temp_dir().join(stamp);
        let workspace = root.join("workspace");
        std::fs::create_dir_all(&workspace).expect("create workspace");
        let runs = root.join("runs");
        std::fs::create_dir_all(&runs).expect("create runs");
        (runs, workspace)
    }

    fn write_checkpoint(runs_dir: &Path, run_id: &str, tool_call_id: &str, json: &str) -> PathBuf {
        let dir = checkpoint_dir(runs_dir, run_id);
        std::fs::create_dir_all(&dir).expect("create checkpoint dir");
        let file = checkpoint_file(runs_dir, run_id, tool_call_id);
        std::fs::write(&file, json).expect("write checkpoint json");
        file
    }

    fn checkpoint_json(
        tool_call_id: &str,
        path: &str,
        old_content: &str,
        new_content: &str,
        is_create: bool,
        workspace_root: &str,
        ts: i64,
    ) -> String {
        serde_json::json!({
            "toolCallId": tool_call_id,
            "path": path,
            "oldContent": old_content,
            "newContent": new_content,
            "isCreate": is_create,
            "workspaceRoot": workspace_root,
            "ts": ts,
        })
        .to_string()
    }

    #[test]
    fn sanitize_file_id_flattens_path_separators() {
        assert_eq!(sanitize_file_id("turn1/file1"), "turn1_file1");
        assert_eq!(sanitize_file_id("a\\b:c"), "a_b_c");
        assert_eq!(sanitize_file_id("call_42"), "call_42");
    }

    #[test]
    fn list_empty_run_returns_empty_vec() {
        let (runs, _ws) = make_sandbox("list-empty");
        let entries = list_checkpoints_at(&runs, "no-such-run").expect("list");
        assert!(entries.is_empty());
    }

    #[test]
    fn list_sorts_newest_first() {
        let (runs, _ws) = make_sandbox("list-sort");
        let run = "run_42";
        for (id, ts) in [("call_a", 100_i64), ("call_b", 300), ("call_c", 200)] {
            let json = checkpoint_json(id, "x.rs", "", "", false, "/tmp", ts);
            write_checkpoint(&runs, run, id, &json);
        }
        let entries = list_checkpoints_at(&runs, run).expect("list");
        let ids: Vec<&str> = entries.iter().map(|e| e.tool_call_id.as_str()).collect();
        assert_eq!(ids, ["call_b", "call_c", "call_a"]);
    }

    #[test]
    fn revert_refuses_to_erase_a_newer_change() {
        for is_create in [false, true] {
            let (runs, ws) = make_sandbox("revert-newer");
            let file = ws.join("a.txt");
            std::fs::write(&file, "mine, then another conversation's").unwrap();
            let json = checkpoint_json("e1", "a.txt", "before", "mine", is_create, ws.to_str().unwrap(), 1);
            let cp = write_checkpoint(&runs, "run", "e1", &json);
            let err = revert_checkpoint_at(&runs, "run", "e1").unwrap_err();
            assert!(err.contains("a.txt changed after this edit"), "{err}");
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "mine, then another conversation's");
            assert!(cp.exists(), "a refused revert can be tried again");
        }
    }

    #[test]
    fn revert_all_moves_nothing_when_one_file_has_newer_changes() {
        let (runs, ws) = make_sandbox("revert-all-newer");
        std::fs::write(ws.join("a.txt"), "a2").unwrap();
        std::fs::write(ws.join("b.txt"), "someone else's").unwrap();
        for (id, path, old, new, ts) in [("a", "a.txt", "a1", "a2", 2), ("b", "b.txt", "b1", "b2", 1)] {
            write_checkpoint(&runs, "run", id, &checkpoint_json(id, path, old, new, false, ws.to_str().unwrap(), ts));
        }
        assert!(revert_all_checkpoints_at(&runs, "run").is_err());
        assert_eq!(std::fs::read_to_string(ws.join("a.txt")).unwrap(), "a2");
        assert_eq!(std::fs::read_to_string(ws.join("b.txt")).unwrap(), "someone else's");
    }

    #[test]
    fn revert_all_moves_nothing_when_a_workbook_has_newer_changes() {
        use base64::Engine;
        let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
        let (runs, ws) = make_sandbox("revert-all-workbook");
        std::fs::write(ws.join("a.txt"), "a2").unwrap();
        for live in [Some("someone else's"), None] {
            let book = ws.join("b.xlsx");
            match live {
                Some(bytes) => std::fs::write(&book, bytes).unwrap(),
                None => std::fs::remove_file(&book).unwrap(),
            }
            write_checkpoint(&runs, "run", "a", &checkpoint_json("a", "a.txt", "a1", "a2", false, ws.to_str().unwrap(), 2));
            let mut json: serde_json::Value =
                serde_json::from_str(&checkpoint_json("b", "b.xlsx", "", "", false, ws.to_str().unwrap(), 1)).unwrap();
            json["binary"] = serde_json::to_value(types::BinaryWrite {
                old_base64: Some(encode(b"b1")),
                new_base64: encode(b"b2"),
            }).unwrap();
            write_checkpoint(&runs, "run", "b", &json.to_string());
            assert!(revert_all_checkpoints_at(&runs, "run").is_err());
            assert_eq!(std::fs::read_to_string(ws.join("a.txt")).unwrap(), "a2");
            assert_eq!(list_checkpoints_at(&runs, "run").unwrap().len(), 2);
        }
    }

    /// The person deleted the file Kit had created: that edit is already
    /// undone, and must not stop the rest of the run.
    #[test]
    fn a_created_file_already_deleted_counts_as_reverted() {
        let (runs, ws) = make_sandbox("revert-deleted-create");
        std::fs::write(ws.join("a.txt"), "a2").unwrap();
        for (id, path, old, new, create, ts) in [("a", "a.txt", "a1", "a2", false, 2), ("b", "b.txt", "", "b", true, 1)] {
            write_checkpoint(&runs, "run", id, &checkpoint_json(id, path, old, new, create, ws.to_str().unwrap(), ts));
        }
        assert_eq!(revert_all_checkpoints_at(&runs, "run").unwrap().reverted, 2);
        assert_eq!(std::fs::read_to_string(ws.join("a.txt")).unwrap(), "a1");
        assert!(!ws.join("b.txt").exists());
        assert!(list_checkpoints_at(&runs, "run").unwrap().is_empty());
    }

    /// Two edits of one file chain back to the first state; a change slipped
    /// in between them breaks the chain, and is kept.
    #[test]
    fn revert_all_follows_a_chain_of_edits() {
        for (between, ok) in [("v2", true), ("v2 plus theirs", false)] {
            let (runs, ws) = make_sandbox("revert-chain");
            let file = ws.join("a.txt");
            std::fs::write(&file, "v3").unwrap();
            for (id, old, new, ts) in [("one", "v1", "v2", 1), ("two", between, "v3", 2)] {
                write_checkpoint(&runs, "run", id, &checkpoint_json(id, "a.txt", old, new, false, ws.to_str().unwrap(), ts));
            }
            assert_eq!(revert_all_checkpoints_at(&runs, "run").is_ok(), ok);
            assert_eq!(std::fs::read_to_string(&file).unwrap(), if ok { "v1" } else { "v3" });
        }
    }

    #[test]
    fn revert_restores_old_content_for_edit() {
        let (runs, ws) = make_sandbox("revert-edit");
        let run = "run_edit";
        let rel = "src/example.txt";
        let abs = ws.join(rel);
        std::fs::create_dir_all(abs.parent().unwrap()).unwrap();
        std::fs::write(&abs, "original content").unwrap();

        // Snapshot what the file looked like before the proposed edit.
        let json = checkpoint_json(
            "edit_1",
            rel,
            "original content",
            "new content",
            false,
            ws.to_str().unwrap(),
            1_000,
        );
        let cp = write_checkpoint(&runs, run, "edit_1", &json);

        // Simulate the harness applying the edit.
        std::fs::write(&abs, "new content").unwrap();
        assert_eq!(std::fs::read_to_string(&abs).unwrap(), "new content");

        // Revert and confirm the file is back to the snapshot.
        revert_checkpoint_at(&runs, run, "edit_1").expect("revert");
        assert_eq!(std::fs::read_to_string(&abs).unwrap(), "original content");
        assert!(!cp.exists(), "checkpoint file should be consumed");
    }

    #[test]
    fn revert_removes_file_for_create() {
        let (runs, ws) = make_sandbox("revert-create");
        let run = "run_create";
        let rel = "src/created.txt";
        let abs = ws.join(rel);
        std::fs::create_dir_all(abs.parent().unwrap()).unwrap();
        std::fs::write(&abs, "freshly created body").unwrap();

        let json = checkpoint_json(
            "create_1",
            rel,
            "",
            "freshly created body",
            true,
            ws.to_str().unwrap(),
            2_000,
        );
        let cp = write_checkpoint(&runs, run, "create_1", &json);

        revert_checkpoint_at(&runs, run, "create_1").expect("revert");
        assert!(!abs.exists(), "create revert should delete the file");
        assert!(!cp.exists(), "checkpoint file should be consumed");
    }

    #[test]
    fn revert_cannot_be_replayed() {
        let (runs, ws) = make_sandbox("revert-twice");
        let run = "run_x";
        let rel = "note.md";
        let abs = ws.join(rel);
        std::fs::create_dir_all(abs.parent().unwrap()).unwrap();
        std::fs::write(&abs, "v1").unwrap();

        let json = checkpoint_json("edit_x", rel, "v1", "v2", false, ws.to_str().unwrap(), 0);
        write_checkpoint(&runs, run, "edit_x", &json);
        std::fs::write(&abs, "v2").unwrap();

        revert_checkpoint_at(&runs, run, "edit_x").expect("first revert");
        // The file is back at v1, but the checkpoint file is gone.
        let second = revert_checkpoint_at(&runs, run, "edit_x");
        assert!(second.is_err(), "second revert should fail: {second:?}");
        assert!(second.unwrap_err().contains("not found"));
    }

    #[test]
    fn revert_all_consumes_every_checkpoint_newest_first() {
        let (runs, ws) = make_sandbox("revert-all");
        let run = "run_all";
        let rel = "note.md";
        let abs = ws.join(rel);
        std::fs::write(&abs, "v3").unwrap();

        let older = checkpoint_json(
            "turn1_tool_1",
            rel,
            "v1",
            "v2",
            false,
            ws.to_str().unwrap(),
            1,
        );
        let newer = checkpoint_json(
            "turn2_tool_1",
            rel,
            "v2",
            "v3",
            false,
            ws.to_str().unwrap(),
            2,
        );
        write_checkpoint(&runs, run, "turn1_tool_1", &older);
        write_checkpoint(&runs, run, "turn2_tool_1", &newer);

        let result = revert_all_checkpoints_at(&runs, run).expect("revert all");
        assert_eq!(result.reverted, 2);
        assert_eq!(std::fs::read_to_string(&abs).unwrap(), "v1");
        assert!(
            list_checkpoints_at(&runs, run).unwrap().is_empty(),
            "all checkpoint files should be consumed"
        );
    }

    #[test]
    fn accept_all_keeps_files_and_consumes_every_checkpoint() {
        let (runs, ws) = make_sandbox("accept-all");
        let run = "run_accept";
        let rel = "note.md";
        let abs = ws.join(rel);
        std::fs::write(&abs, "accepted content").unwrap();

        for (id, old_content, new_content, ts) in [
            ("turn1_tool_1", "v1", "v2", 1),
            ("turn2_tool_1", "v2", "accepted content", 2),
        ] {
            let json = checkpoint_json(
                id,
                rel,
                old_content,
                new_content,
                false,
                ws.to_str().unwrap(),
                ts,
            );
            write_checkpoint(&runs, run, id, &json);
        }

        let result = accept_all_checkpoints_at(&runs, run).expect("accept all");
        assert_eq!(result.accepted, 2);
        assert_eq!(std::fs::read_to_string(&abs).unwrap(), "accepted content");
        assert!(
            list_checkpoints_at(&runs, run).unwrap().is_empty(),
            "accepted checkpoint files should be consumed"
        );
    }

    #[test]
    fn revert_unknown_checkpoint_returns_error() {
        let (runs, _ws) = make_sandbox("revert-missing");
        let err = revert_checkpoint_at(&runs, "any_run", "ghost_id").unwrap_err();
        assert!(err.contains("ghost_id"), "got: {err}");
        assert!(err.contains("not found"), "got: {err}");
    }

    #[test]
    fn revert_rejects_path_outside_workspace() {
        // The checkpoint's `workspaceRoot` points outside the actual
        // workspace; resolve_new_path must refuse to write there. The
        // containment guard is exercised separately in `tools::tests`, so
        // here we just confirm revert can't be tricked by a bogus root —
        // whatever the specific error, the file must not be written.
        let (runs, _ws) = make_sandbox("revert-traversal");
        let run = "run_evil";
        let json = checkpoint_json(
            "edit_evil",
            "evil.rs",
            "old",
            "new",
            false,
            "/this/does/not/exist/anywhere",
            0,
        );
        write_checkpoint(&runs, run, "edit_evil", &json);
        let result = revert_checkpoint_at(&runs, run, "edit_evil");
        assert!(
            result.is_err(),
            "revert must refuse a non-existent workspace root"
        );
        // The checkpoint file should still be present — the revert never
        // got far enough to consume it, so the user can try again after
        // fixing the workspace path.
        assert!(checkpoint_file(&runs, run, "edit_evil").exists());
    }

    fn entry(tool_call_id: &str, path: &str, old: &str, new: &str, ws: &Path) -> CheckpointEntry {
        CheckpointEntry {
            binary: None,
            tool_call_id: tool_call_id.into(),
            path: path.into(),
            old_content: old.into(),
            new_content: new.into(),
            is_create: false,
            workspace_root: ws.to_string_lossy().into_owned(),
            ts: 7,
        }
    }

    #[test]
    fn save_list_revert_round_trip() {
        let (runs, ws) = make_sandbox("round-trip");
        let run = "run_rt";
        let abs = ws.join("a.txt");
        std::fs::write(&abs, "after").unwrap();

        save(&runs, run, &entry("call/1", "a.txt", "before", "after", &ws)).expect("save");

        let listed = list_checkpoints_at(&runs, run).expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].tool_call_id, "call/1");
        assert_eq!(listed[0].old_content, "before");

        revert_checkpoint_at(&runs, run, "call/1").expect("revert");
        assert_eq!(std::fs::read_to_string(&abs).unwrap(), "before");
        assert!(list_checkpoints_at(&runs, run).unwrap().is_empty());
    }

    #[test]
    fn save_reports_failure_when_runs_dir_is_a_file() {
        let (runs, ws) = make_sandbox("save-fails");
        // The run's directory is occupied by a plain file, so the checkpoint
        // directory cannot be created underneath it.
        std::fs::write(runs.join("run_blocked"), "not a dir").unwrap();

        let err = save(&runs, "run_blocked", &entry("call_1", "a.txt", "", "x", &ws))
            .expect_err("save must report that no checkpoint was written");
        assert!(err.contains("checkpoint"), "got: {err}");
        assert!(list_checkpoints_at(&runs, "run_blocked").unwrap_or_default().is_empty());
    }

    #[test]
    fn missing_checkpoint_note_says_the_edit_cannot_be_reverted() {
        let note = super::super::tool_handlers::checkpoint_missing_note("a.txt", "disk full");
        assert!(note.contains("a.txt"));
        assert!(note.contains("disk full"));
        assert!(note.contains("cannot be reverted"));
    }

    #[test]
    fn list_ignores_a_leftover_atomic_temp_file() {
        let (runs, ws) = make_sandbox("tmp-leftover");
        let run = "run_tmp";
        save(&runs, run, &entry("call_1", "a.txt", "", "x", &ws)).expect("save");
        let file = checkpoint_file(&runs, run, "call_1");
        std::fs::copy(&file, crate::durable::tmp_path(&file)).unwrap();
        assert_eq!(list_checkpoints_at(&runs, run).unwrap().len(), 1);
    }
}
