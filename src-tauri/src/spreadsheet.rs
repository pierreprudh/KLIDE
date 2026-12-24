//! File persistence for the built-in sheet editor. The UI authors workbooks;
//! this boundary enforces workspace containment and size, and the Workspace's
//! guarded write refuses to replace a workbook that changed since.
use crate::workspace::{Conflict, LastSeen, Workspace, WriteError, USER_MAX_WRITE_BYTES};
use base64::Engine;

#[tauri::command]
pub async fn spreadsheet_version(workspace_root: String, path: String) -> Result<String, String> {
    crate::blocking::run(move || {
        let ws = Workspace::new(&workspace_root)?;
        let target = ws.resolve_abs_read(&path)?;
        let meta = std::fs::metadata(target).map_err(|e| e.to_string())?;
        let modified = meta
            .modified()
            .map_err(|e| e.to_string())?
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?;
        Ok(format!("{}:{}", meta.len(), modified.as_nanos()))
    })
    .await
}

/// Save a workbook's bytes (base64). `expected` is what the caller last saw
/// there, or `None` for a workbook that must not exist yet.
pub fn save(
    root: &str,
    path: &str,
    content: &str,
    expected: Option<&str>,
) -> Result<(), WriteError> {
    if !(path.to_lowercase().ends_with(".sheet.json") || path.to_lowercase().ends_with(".xlsx")) {
        return Err("Choose a .sheet.json or .xlsx filename.".to_string().into());
    }
    let too_large = || "Workbook exceeds the 20 MB save limit.".to_string();
    if content.len() as u64 > USER_MAX_WRITE_BYTES * 4 / 3 + 4 {
        return Err(too_large().into());
    }
    let decode = |text: &str| {
        base64::engine::general_purpose::STANDARD
            .decode(text)
            .map_err(|_| "Invalid workbook bytes".to_string())
    };
    let bytes = decode(content)?;
    if bytes.len() as u64 > USER_MAX_WRITE_BYTES {
        return Err(too_large().into());
    }
    let ws = Workspace::new(root)?;
    let target = ws.resolve_abs_readwrite(path)?;
    let seen = expected.map(decode).transpose()?;
    ws.swap_if_unchanged(&target, &bytes, seen.as_deref().map_or(LastSeen::Absent, LastSeen::Bytes))
}

/// The sheet editor's own words for a conflict: what to do about it there.
fn save_error(error: WriteError) -> String {
    match error {
        WriteError::Failed(message) => message,
        WriteError::Conflict { conflict, .. } => match conflict {
            Conflict::Changed => "This file changed on disk. Reload it or save your edits under a new name.",
            Conflict::Missing => "The original file is no longer available. Save a copy instead.",
            Conflict::Exists => "A file already exists at that path. Choose a new name.",
        }
        .to_string(),
    }
}

#[tauri::command]
pub async fn save_spreadsheet(
    workspace_root: String,
    path: String,
    content: String,
    expected: Option<String>,
) -> Result<(), String> {
    crate::blocking::run(move || {
        save(&workspace_root, &path, &content, expected.as_deref()).map_err(save_error)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn saves_create_only_and_detects_external_edits() {
        let root = std::env::temp_dir().join(format!("klide-sheet-save-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let path = root.join("budget.sheet.json");
        let _ = std::fs::remove_file(&path);
        let original = base64::engine::general_purpose::STANDARD.encode(b"original");
        let updated = base64::engine::general_purpose::STANDARD.encode(b"updated");
        let root_s = root.to_str().unwrap();
        let path_s = path.to_str().unwrap();
        save(root_s, path_s, &original, None).unwrap();
        assert!(save(root_s, path_s, &updated, None)
            .map_err(save_error)
            .unwrap_err()
            .contains("already exists"));
        save(root_s, path_s, &updated, Some(&original)).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"updated");
        assert!(save(root_s, path_s, &original, Some(&original))
            .map_err(save_error)
            .unwrap_err()
            .contains("changed on disk"));
        assert!(save(
            root_s,
            root.join("../outside-sheet.xlsx").to_str().unwrap(),
            &original,
            None
        )
        .is_err());
        assert!(save(
            root_s,
            root.join("script.js").to_str().unwrap(),
            &original,
            None
        )
        .is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinks_outside_workspace() {
        let root = std::env::temp_dir().join(format!("klide-sheet-link-{}", std::process::id()));
        let inside = root.join("inside");
        std::fs::create_dir_all(&inside).unwrap();
        let inside = inside.canonicalize().unwrap();
        let outside = root.join("outside.xlsx");
        std::fs::write(&outside, b"keep").unwrap();
        let link = inside.join("link.xlsx");
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert!(save(
            inside.to_str().unwrap(),
            link.to_str().unwrap(),
            "bmV3",
            Some("a2VlcA==")
        )
        .is_err());
        assert_eq!(std::fs::read(outside).unwrap(), b"keep");
        std::fs::remove_dir_all(root).unwrap();
    }
}
