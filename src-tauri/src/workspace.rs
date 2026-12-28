//! The Workspace module owns the Workspace-rooted invariant: every path an
//! agent Tool or a frontend command touches must resolve inside the open
//! workspace. Construct a `Workspace` once per command/tool dispatch, then
//! resolve paths through it — there is no other sanctioned way to turn a
//! user- or model-supplied path into a real filesystem path.
//!
//! Two path dialects cross this seam:
//! - Agent Tools speak workspace-relative paths ("src/main.rs", ".") →
//!   `resolve_existing` / `resolve_new`.
//! - Frontend commands speak absolute paths (the explorer tree hands them
//!   back verbatim) → `resolve_abs_read` / `resolve_abs_entry`.
//!
//! Symlink policy: reads follow the target and the *resolved* location must
//! land inside the root. Entry operations (create/rename/delete) validate the
//! parent directory instead and never follow the entry itself, so deleting a
//! symlink removes the link, not what it points to.

use crate::sensitive_paths::is_sensitive_path;
use std::path::{Component, Path, PathBuf};

/// Who is asking for the operation. The sensitive-path refusal is an *agent*
/// policy: a model must never read or write credential-shaped files, but the
/// human's own editor may — refusing the user their own `.env` would break
/// legitimate editing. Every Workspace operation takes the tier explicitly so
/// the policy difference is visible at the interface, never accidental.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Access {
    User,
    Agent,
}

/// Byte caps per access tier. The agent caps exist so a model can't pull a
/// huge file into its context or spray one onto disk; the user caps only
/// bound what the webview can survive rendering.
pub const AGENT_MAX_READ_BYTES: u64 = 220_000;
pub const AGENT_MAX_WRITE_BYTES: u64 = 220_000;
/// The largest file an agent may edit. Higher than the two above, which bound
/// text the model itself reads or writes whole: an edit carries a snippet.
/// Each one stores the file before and after, in the transcript and in its
/// checkpoint, which is what this bounds.
pub const AGENT_MAX_EDIT_BYTES: u64 = 1_000_000;
pub const USER_MAX_READ_BYTES: u64 = 20_000_000;
pub const USER_MAX_WRITE_BYTES: u64 = 20_000_000;

/// Klide's inbox of unreviewed Memory proposals. Pending lessons must not
/// reach a run until a person keeps them, so a run can't read the store
/// either — a read would be recall by the back door.
pub fn is_review_store(root: &Path, path: &Path) -> bool {
    let relative = path.strip_prefix(root).unwrap_or(path);
    let parts: Vec<_> = relative.components().map(|c| c.as_os_str()).collect();
    parts
        .windows(2)
        .any(|pair| pair[0] == ".klide" && pair[1] == "memory-proposals")
}

/// What a writer last saw at a path: the promise a guarded write
/// (`Workspace::write_if_unchanged`) checks before it replaces anything.
#[derive(Clone, Copy, Debug)]
pub enum LastSeen<'a> {
    /// No file was there, so one there now is somebody else's.
    Absent,
    /// The file held exactly these bytes.
    Bytes(&'a [u8]),
}

/// Why a guarded write was refused: the file is not what the writer last saw.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Conflict {
    Changed,
    Missing,
    Exists,
}

/// The end of every conflict message, and of nothing else. `isWriteConflict`
/// (`src/workspaceFs.ts`) recognises a conflict by it across IPC.
pub const WRITE_CONFLICT: &str = "so nothing was written.";

/// A guarded write that did not happen.
#[derive(Debug)]
pub enum WriteError {
    /// The file moved on. Its content is untouched.
    Conflict { path: String, conflict: Conflict },
    /// A guard refused the path or the size, or the disk failed.
    Failed(String),
}

impl From<String> for WriteError {
    fn from(message: String) -> Self {
        WriteError::Failed(message)
    }
}

impl std::fmt::Display for WriteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WriteError::Failed(message) => f.write_str(message),
            WriteError::Conflict { path, conflict } => {
                let happened = match conflict {
                    Conflict::Changed => "changed on disk since it was read",
                    Conflict::Missing => "is no longer there",
                    Conflict::Exists => "already exists",
                };
                write!(f, "{path} {happened}, {WRITE_CONFLICT}")
            }
        }
    }
}

impl From<WriteError> for String {
    fn from(error: WriteError) -> Self {
        error.to_string()
    }
}

/// One write at a time in this process, so nothing Klide writes here can land
/// between a guarded write's comparison and its rename. Another process (a
/// background run host, another editor) still has that instant.
static WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn write_lock() -> std::sync::MutexGuard<'static, ()> {
    // The lock protects no data of its own, so a panicked holder left nothing
    // half-changed behind it.
    WRITE_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn create_parent(path: &Path) -> Result<(), String> {
    match path.parent() {
        Some(parent) => {
            std::fs::create_dir_all(parent).map_err(|e| format!("Unable to create folder: {e}"))
        }
        None => Ok(()),
    }
}

/// Create `path`, never touching a file that is already there.
fn create_new(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(path)?;
    let written = file.write_all(contents).and_then(|_| file.sync_all());
    if written.is_err() {
        let _ = std::fs::remove_file(path);
    }
    written
}

/// The length of the file at `path`, once it is known to accept a write: a
/// rename would replace a read-only file without asking.
fn writable_length(path: &Path) -> std::io::Result<u64> {
    let metadata = std::fs::metadata(path)?;
    if !metadata.is_file() {
        return Err(std::io::Error::other("not a file"));
    }
    std::fs::OpenOptions::new().write(true).open(path)?;
    Ok(metadata.len())
}

/// A finished replacement waiting beside the file it is for. Dropping it
/// removes it; after the rename there is nothing left to remove.
struct Staged(PathBuf);

impl Staged {
    /// Starts as a copy, so the replacement keeps the file's permissions (and
    /// on macOS its Finder tags and other attributes).
    fn beside(path: &Path, contents: &[u8]) -> std::io::Result<Self> {
        use std::io::Write;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos());
        let staged = Staged(path.with_file_name(format!(".{}-{stamp}.klide-tmp", std::process::id())));
        std::fs::copy(path, &staged.0)?;
        let mut file = std::fs::OpenOptions::new().write(true).truncate(true).open(&staged.0)?;
        file.write_all(contents)?;
        file.sync_all()?;
        Ok(staged)
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

pub struct Workspace {
    /// Canonicalized at construction — `..` segments and symlinks in the
    /// root itself are resolved exactly once.
    root: PathBuf,
}

/// Cache of canonicalized workspace roots, keyed by the root string as passed
/// to `Workspace::new`. Every IPC command that touches the workspace used to
/// pay a `canonicalize` syscall on each call — with the Sidebar polling and
/// the editor watcher, that is several syscalls per second for a path that
/// does not change between calls. A tiny cache (typically one entry — there
/// is one open workspace) eliminates the repeated syscall.
///
/// Invalidation: a symlink in the root path itself changing on disk would
/// leave a stale entry. That is rare enough (and self-heals on the next
/// workspace switch) that the trade is worth it.
static ROOT_CANON_CACHE: std::sync::Mutex<Option<(String, PathBuf)>> =
    std::sync::Mutex::new(None);

impl Workspace {
    pub fn new(root: &str) -> Result<Self, String> {
        if root.trim().is_empty() {
            return Err("No workspace is open".to_string());
        }
        // Fast path: same root string as the last call → reuse the
        // canonicalized path without a syscall.
        {
            let cache = ROOT_CANON_CACHE.lock().unwrap();
            if let Some((cached_root, cached_path)) = cache.as_ref() {
                if cached_root == root {
                    return Ok(Self { root: cached_path.clone() });
                }
            }
        }
        let canonical =
            std::fs::canonicalize(root).map_err(|e| format!("Invalid workspace root: {e}"))?;
        {
            let mut cache = ROOT_CANON_CACHE.lock().unwrap();
            *cache = Some((root.to_string(), canonical.clone()));
        }
        Ok(Self { root: canonical })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Normalize a model-supplied path into a workspace-relative string.
    ///
    /// Models arrive with messy paths: surrounding whitespace, a leading "/"
    /// meaning "workspace root", empty meaning ".", or — very commonly with
    /// small local models, since the system prompt shows them the root as an
    /// absolute path — the *absolute* workspace root or a child of it. Rebase
    /// any absolute path that lands inside the root to relative so it doesn't
    /// get doubled onto the root by the join in `resolve_existing`/`resolve_new`
    /// (`/ws` → join → `/ws/ws`, which fails to resolve). Paths that don't sit
    /// under the root fall through unchanged; the caller's canonicalize +
    /// containment check still rejects them.
    fn clean_user_path(&self, user_path: &str) -> String {
        let trimmed = user_path.trim();
        if trimmed.is_empty() || trimmed == "/" {
            return ".".to_string();
        }
        let candidate = Path::new(trimmed);
        if candidate.is_absolute() {
            // Try a literal strip first (root is canonical), then a
            // canonicalized strip so /var vs /private/var (macOS) still matches.
            let rebased = candidate
                .strip_prefix(&self.root)
                .map(Path::to_path_buf)
                .ok()
                .or_else(|| {
                    std::fs::canonicalize(candidate)
                        .ok()
                        .and_then(|c| c.strip_prefix(&self.root).map(Path::to_path_buf).ok())
                });
            if let Some(rel) = rebased {
                let s = rel.to_string_lossy().to_string();
                return if s.is_empty() { ".".to_string() } else { s };
            }
        }
        trimmed.trim_start_matches('/').to_string()
    }

    /// Resolve a workspace-relative path that must already exist (read_file,
    /// list_dir, grep…). Follows symlinks: the canonical target must stay
    /// inside the root.
    pub fn resolve_existing(&self, user_path: &str) -> Result<PathBuf, String> {
        let cleaned = self.clean_user_path(user_path);
        let candidate = if cleaned == "." {
            self.root.clone()
        } else {
            self.root.join(cleaned)
        };
        let real = candidate
            .canonicalize()
            .map_err(|e| format!("Unable to resolve path \"{user_path}\": {e}"))?;
        if !real.starts_with(&self.root) {
            return Err(format!("Path \"{user_path}\" is outside the workspace"));
        }
        Ok(real)
    }

    /// Resolve a workspace-relative path that may not exist yet (create_file,
    /// apply_write). canonicalize() fails on non-existent paths, so instead we
    /// reject any `..`/absolute component outright, then canonicalize the
    /// deepest existing ancestor so a symlinked directory can't smuggle the
    /// write outside the root. The returned path is the *canonical* ancestor
    /// with the missing tail re-joined: returning the lexical candidate would
    /// let a symlink alias (`alias -> .git`) hide the real `.git` component
    /// from `guard_write` while the write itself follows the link.
    pub fn resolve_new(&self, user_path: &str) -> Result<PathBuf, String> {
        let cleaned = self.clean_user_path(user_path);
        let rel = Path::new(&cleaned);
        if rel
            .components()
            .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
        {
            return Err(format!("Path \"{user_path}\" is outside the workspace"));
        }
        let candidate = self.root.join(rel);
        let mut ancestor = candidate.clone();
        // `symlink_metadata`, not `exists()`: a link whose target is missing
        // does not "exist", and walking past it would hand back a path the
        // write then follows out of the workspace. Seen as the link it is,
        // it fails to resolve below.
        while ancestor.symlink_metadata().is_err() {
            match ancestor.parent() {
                Some(p) => ancestor = p.to_path_buf(),
                None => return Err(format!("Path \"{user_path}\" is outside the workspace")),
            }
        }
        let ancestor_real = ancestor
            .canonicalize()
            .map_err(|e| format!("Unable to resolve path \"{user_path}\": {e}"))?;
        if !ancestor_real.starts_with(&self.root) {
            return Err(format!("Path \"{user_path}\" is outside the workspace"));
        }
        let tail = candidate
            .strip_prefix(&ancestor)
            .map_err(|_| format!("Path \"{user_path}\" is outside the workspace"))?;
        // join("") would append a trailing separator and turn a file into a
        // "not a directory"; an existing target resolves to itself.
        if tail.as_os_str().is_empty() {
            return Ok(ancestor_real);
        }
        Ok(ancestor_real.join(tail))
    }

    /// Validate an absolute path the frontend wants to read (read_text_file,
    /// list_dir). Follows symlinks: the canonical target must stay inside the
    /// root. Returns the canonical path.
    pub fn resolve_abs_read(&self, path: &str) -> Result<PathBuf, String> {
        let real = std::fs::canonicalize(path).map_err(|e| format!("Invalid path: {e}"))?;
        if !real.starts_with(&self.root) {
            return Err("Path is outside the open workspace".to_string());
        }
        Ok(real)
    }

    /// Validate an absolute path for an operation on the entry itself
    /// (create/rename/delete). The entry may not exist yet and may be a
    /// symlink we must not follow, so the check canonicalizes its parent
    /// directory and returns the parent's canonical form with the entry name
    /// re-joined — a symlinked parent (`alias -> .git`) must not hide the
    /// real location from `guard_write` while the operation follows the link.
    pub fn resolve_abs_entry(&self, path: &str) -> Result<PathBuf, String> {
        let target = PathBuf::from(path);
        if !target.is_absolute()
            || target
                .components()
                .any(|component| matches!(component, Component::ParentDir))
            || !target.starts_with(&self.root)
        {
            return Err("Path is outside the open workspace".to_string());
        }
        let name = target
            .file_name()
            .ok_or_else(|| "Path has no entry name".to_string())?;
        let parent = target
            .parent()
            .ok_or_else(|| "Path has no parent folder".to_string())?;
        let parent = std::fs::canonicalize(parent).map_err(|e| format!("Invalid path: {e}"))?;
        if !parent.starts_with(&self.root) {
            return Err("Path is outside the open workspace".to_string());
        }
        Ok(parent.join(name))
    }

    /// Validate an absolute path that may not exist yet. This is the frontend
    /// twin of `resolve_new`: used for writes that may create parent folders.
    /// Returns the canonical ancestor with the missing tail re-joined, like
    /// `resolve_new`, so a symlinked (even dangling) parent can't smuggle the
    /// write outside the root or past the guards.
    pub fn resolve_abs_new(&self, path: &str) -> Result<PathBuf, String> {
        let target = PathBuf::from(path);
        if !target.is_absolute() {
            return Err("Path is outside the open workspace".to_string());
        }
        if target
            .components()
            .any(|c| matches!(c, Component::ParentDir))
        {
            return Err("Path is outside the open workspace".to_string());
        }
        if !target.starts_with(&self.root) {
            return Err("Path is outside the open workspace".to_string());
        }
        let mut ancestor = target.clone();
        // `symlink_metadata`, not `exists()`: a dangling symlink does not
        // "exist", and walking past it would hand back a path the write then
        // follows out of the workspace.
        while ancestor.symlink_metadata().is_err() {
            match ancestor.parent() {
                Some(p) => ancestor = p.to_path_buf(),
                None => return Err("Path is outside the open workspace".to_string()),
            }
        }
        let ancestor_real = ancestor
            .canonicalize()
            .map_err(|e| format!("Invalid path: {e}"))?;
        if !ancestor_real.starts_with(&self.root) {
            return Err("Path is outside the open workspace".to_string());
        }
        let tail = target
            .strip_prefix(&ancestor)
            .map_err(|_| "Path is outside the open workspace".to_string())?;
        // join("") would append a trailing separator; an existing target
        // resolves to itself.
        if tail.as_os_str().is_empty() {
            return Ok(ancestor_real);
        }
        Ok(ancestor_real.join(tail))
    }

    /// Resolve an absolute path for a read-or-write where the caller doesn't
    /// yet know whether it exists: an existing path is validated as a read
    /// (canonicalized, symlinks followed, containment checked), a not-yet-
    /// existing one as a new write target (ancestor containment, no traversal).
    /// Collapses the `if exists() { resolve_abs_read } else { resolve_abs_new }`
    /// dance so the read-or-new decision lives behind the Workspace interface,
    /// not in each caller.
    pub fn resolve_abs_readwrite(&self, path: &str) -> Result<PathBuf, String> {
        if std::path::Path::new(path).exists() {
            self.resolve_abs_read(path)
        } else {
            self.resolve_abs_new(path)
        }
    }

    pub fn is_sensitive(&self, path: &Path) -> bool {
        is_sensitive_path(&self.root, path)
    }

    /// The one place the sensitive-path policy is enforced. Agent access to a
    /// credential-shaped path is refused with the standard guidance; User
    /// access always passes.
    pub fn guard(&self, path: &Path, access: Access) -> Result<(), String> {
        if access == Access::Agent && self.is_sensitive(path) {
            return Err(format!(
                "Access to {} is blocked because it may contain credentials or private keys. \
Open it locally yourself if needed; do not send its contents to a model.",
                self.display(path)
            ));
        }
        if access == Access::Agent && is_review_store(&self.root, path) {
            return Err(format!(
                "{} holds Memory proposals awaiting review; a run can't read them.",
                self.display(path)
            ));
        }
        Ok(())
    }

    /// The write half of the agent policy: nothing under a `.git` folder.
    /// `.git/config` and `.git/hooks` name programs git runs by itself — on
    /// the next status poll, the next commit — so an edit there is a command
    /// that never met the command gate. A run changes a repository through
    /// git, where it is asked.
    pub fn guard_write(&self, path: &Path, access: Access) -> Result<(), String> {
        self.guard(path, access)?;
        let relative = path.strip_prefix(&self.root).unwrap_or(path);
        let in_git = relative.components().any(|c| {
            c.as_os_str()
                .to_str()
                .is_some_and(|name| name.eq_ignore_ascii_case(".git"))
        });
        if access == Access::Agent && in_git {
            return Err(format!(
                "{} is inside the repository's .git folder; a run can't write there. Use git commands instead.",
                self.display(path)
            ));
        }
        Ok(())
    }

    fn max_read_bytes(access: Access) -> u64 {
        match access {
            Access::User => USER_MAX_READ_BYTES,
            Access::Agent => AGENT_MAX_READ_BYTES,
        }
    }

    fn max_write_bytes(access: Access) -> u64 {
        match access {
            Access::User => USER_MAX_WRITE_BYTES,
            Access::Agent => AGENT_MAX_EDIT_BYTES,
        }
    }

    /// Read a resolved path as text with the tier's guard and byte cap applied.
    /// Callers resolve first (`resolve_existing` / `resolve_abs_read`) — the
    /// two path dialects stay at the seam; the policy lives here.
    pub fn read_text(&self, path: &Path, access: Access) -> Result<String, String> {
        self.read_capped(path, access, Self::max_read_bytes(access))
    }

    /// The text of a file an agent is about to edit. For the harness to match
    /// a snippet against, never to hand to the model whole.
    pub fn read_for_edit(&self, path: &Path) -> Result<String, String> {
        self.read_capped(path, Access::Agent, AGENT_MAX_EDIT_BYTES)
    }

    fn read_capped(&self, path: &Path, access: Access, max: u64) -> Result<String, String> {
        self.guard(path, access)?;
        let metadata =
            std::fs::metadata(path).map_err(|e| format!("Unable to read metadata: {e}"))?;
        if !metadata.is_file() {
            return Err(format!("{} is not a file", self.display(path)));
        }
        if metadata.len() > max {
            return Err(format!(
                "{} is too large to read safely ({} bytes, max {})",
                self.display(path),
                metadata.len(),
                max
            ));
        }
        std::fs::read_to_string(path)
            .map_err(|e| format!("Unable to read {} as text: {e}", self.display(path)))
    }

    /// Write text to a resolved path with the tier's guard and byte cap
    /// applied, creating parent folders as needed. Replaces whatever is there:
    /// a writer that has read the file first wants `write_if_unchanged`.
    pub fn write_text(&self, path: &Path, contents: &str, access: Access) -> Result<(), String> {
        self.admit_write(path, contents.len() as u64, access)?;
        create_parent(path)?;
        let _one_at_a_time = write_lock();
        std::fs::write(path, contents)
            .map_err(|e| format!("Unable to write {}: {e}", self.display(path)))
    }

    /// The guarded write: like `write_text`, but only while the file is still
    /// what the writer last saw, so text saved since is never erased.
    pub fn write_if_unchanged(
        &self,
        path: &Path,
        contents: &str,
        last_seen: LastSeen,
        access: Access,
    ) -> Result<(), WriteError> {
        self.admit_write(path, contents.len() as u64, access)?;
        self.swap_if_unchanged(path, contents.as_bytes(), last_seen)
    }

    /// Compare, then swap: the one implementation behind every guarded write.
    /// Applies no policy, so the caller has guarded the path and the size (a
    /// workbook has its own cap). The swap is atomic and keeps the file's
    /// permissions; a file that already holds `contents` is left as it is.
    pub(crate) fn swap_if_unchanged(
        &self,
        path: &Path,
        contents: &[u8],
        last_seen: LastSeen,
    ) -> Result<(), WriteError> {
        use std::io::ErrorKind;
        let refuse = |conflict| WriteError::Conflict { path: self.display(path), conflict };
        let failed = |e: std::io::Error| match e.kind() {
            ErrorKind::NotFound => refuse(Conflict::Missing),
            ErrorKind::AlreadyExists => refuse(Conflict::Exists),
            _ => WriteError::Failed(format!("Unable to write {}: {e}", self.display(path))),
        };
        let seen = match last_seen {
            LastSeen::Bytes(seen) => seen,
            LastSeen::Absent => {
                create_parent(path)?;
                let _one_at_a_time = write_lock();
                return create_new(path, contents).map_err(failed);
            }
        };
        let _one_at_a_time = write_lock();
        let length = writable_length(path).map_err(failed)?;
        if length != seen.len() as u64 && length != contents.len() as u64 {
            return Err(refuse(Conflict::Changed));
        }
        // The replacement is whole on disk before the comparison, so nothing
        // slow stands between the comparison and the swap.
        let staged = Staged::beside(path, contents).map_err(failed)?;
        let live = std::fs::read(path).map_err(failed)?;
        if live == contents {
            return Ok(());
        }
        if live != seen {
            return Err(refuse(Conflict::Changed));
        }
        std::fs::rename(&staged.0, path).map_err(failed)
    }

    /// The path guard and the byte cap every write passes first.
    fn admit_write(&self, path: &Path, bytes: u64, access: Access) -> Result<(), String> {
        self.guard_write(path, access)?;
        let max = Self::max_write_bytes(access);
        if bytes > max {
            return Err(format!(
                "Refusing to write {}: contents too large ({bytes} bytes, max {max})",
                self.display(path),
            ));
        }
        Ok(())
    }

    /// Delete a resolved entry with the tier's guard applied. Uses
    /// symlink_metadata so deleting a symlink removes the link, never what it
    /// points to.
    pub fn remove(&self, path: &Path, access: Access) -> Result<(), String> {
        self.guard_write(path, access)?;
        let meta =
            std::fs::symlink_metadata(path).map_err(|e| format!("Unable to read entry: {e}"))?;
        if meta.is_dir() {
            std::fs::remove_dir_all(path).map_err(|e| format!("Unable to delete folder: {e}"))
        } else {
            std::fs::remove_file(path).map_err(|e| format!("Unable to delete file: {e}"))
        }
    }

    /// Render a resolved path back as workspace-relative for messages shown
    /// to the model and the user. The root itself displays as ".".
    pub fn display(&self, path: &Path) -> String {
        match path.strip_prefix(&self.root) {
            Ok(p) if !p.as_os_str().is_empty() => p.to_string_lossy().to_string(),
            _ => ".".to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_workspace(name: &str) -> (PathBuf, Workspace) {
        let dir = std::env::temp_dir().join(format!("klide-ws-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let ws = Workspace::new(dir.to_str().unwrap()).unwrap();
        (dir, ws)
    }

    #[test]
    fn new_rejects_empty_and_missing_roots() {
        assert!(Workspace::new("").is_err());
        assert!(Workspace::new("   ").is_err());
        assert!(Workspace::new("/definitely/not/a/real/dir-klide").is_err());
    }

    #[test]
    fn resolve_existing_finds_files_and_rejects_escapes() {
        let (dir, ws) = temp_workspace("existing");
        std::fs::write(dir.join("a.txt"), "hi").unwrap();
        assert!(ws.resolve_existing("a.txt").is_ok());
        assert!(ws.resolve_existing(".").is_ok());
        assert!(ws.resolve_existing("../").is_err());
        assert!(ws.resolve_existing("../../etc/passwd").is_err());
        assert!(ws.resolve_existing("missing.txt").is_err());
    }

    #[test]
    fn resolve_existing_rebases_absolute_paths_inside_root() {
        let (dir, ws) = temp_workspace("abs-rebase");
        // canonicalize so the literal == the workspace root (macOS /var symlink).
        let dir = dir.canonicalize().unwrap();
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/a.txt"), "hi").unwrap();
        // A model that hands the absolute workspace root must resolve to root,
        // not get doubled into <root>/<root> (the "Unable to resolve path" bug).
        let root_abs = ws.root().to_str().unwrap();
        assert_eq!(ws.resolve_existing(root_abs).unwrap(), *ws.root());
        // An absolute child path rebases to its relative form.
        let child_abs = ws.root().join("src").to_str().unwrap().to_string();
        assert_eq!(
            ws.resolve_existing(&child_abs).unwrap(),
            ws.root().join("src")
        );
        // An absolute path outside the workspace is still rejected.
        assert!(ws.resolve_existing("/etc").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn resolve_existing_rejects_symlink_escape() {
        let (dir, ws) = temp_workspace("symlink");
        std::os::unix::fs::symlink("/etc", dir.join("sneaky")).unwrap();
        assert!(ws.resolve_existing("sneaky").is_err());
        assert!(ws.resolve_existing("sneaky/passwd").is_err());
    }

    #[test]
    fn resolve_abs_readwrite_picks_read_for_existing_and_new_otherwise() {
        let (dir, ws) = temp_workspace("readwrite");
        // Canonicalize so the test's absolute paths match the workspace root
        // (macOS temp_dir is /var/... but the root canonicalizes to /private/var/...).
        let dir = dir.canonicalize().unwrap();
        std::fs::write(dir.join("here.txt"), "x").unwrap();
        // Existing in-workspace path resolves (as a read).
        assert!(ws
            .resolve_abs_readwrite(dir.join("here.txt").to_str().unwrap())
            .is_ok());
        // Not-yet-existing path under the root resolves (as a new target).
        assert!(ws
            .resolve_abs_readwrite(dir.join("sub/child.txt").to_str().unwrap())
            .is_ok());
        // An existing path outside the workspace is rejected.
        assert!(ws.resolve_abs_readwrite("/etc/hosts").is_err());
    }

    #[test]
    fn resolve_new_rejects_traversal() {
        let (_dir, ws) = temp_workspace("new");
        assert!(ws.resolve_new("../escape.txt").is_err());
        assert!(ws.resolve_new("a/../../escape.txt").is_err());
        // Leading '/' is stripped → etc/passwd inside the root.
        assert!(ws.resolve_new("/etc/passwd").is_ok());
        assert!(ws.resolve_new("sub/dir/new.txt").is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn resolve_new_rejects_symlinked_ancestor_escape() {
        let (dir, ws) = temp_workspace("new-symlink");
        std::os::unix::fs::symlink("/tmp", dir.join("out")).unwrap();
        let escaped = ws.resolve_new("out/smuggled.txt");
        // /tmp canonicalizes outside the workspace root.
        assert!(escaped.is_err());
    }

    #[cfg(unix)]
    #[test]
    fn resolve_new_returns_canonical_path_through_alias() {
        let (dir, ws) = temp_workspace("new-alias");
        std::fs::create_dir_all(dir.join(".git/hooks")).unwrap();
        // A repo can ship this alias; the write must not hide the real .git.
        std::os::unix::fs::symlink(".git", dir.join("alias")).unwrap();
        let resolved = ws.resolve_new("alias/hooks/pre-commit").unwrap();
        assert_eq!(resolved, ws.root().join(".git/hooks/pre-commit"));
        // The agent-tier write guard sees the canonical .git and refuses.
        assert!(ws.guard_write(&resolved, Access::Agent).is_err());
        // ...and the write itself is refused before touching the real hook.
        assert!(ws
            .write_text(&resolved, "#!/bin/sh\n", Access::Agent)
            .is_err());
        assert!(!ws.root().join(".git/hooks/pre-commit").exists());
        // The user tier may still write there — they saw what they did.
        assert!(ws
            .write_text(&resolved, "#!/bin/sh\n", Access::User)
            .is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn resolve_new_alias_cannot_reach_review_store_or_secrets() {
        let (dir, ws) = temp_workspace("new-alias-guards");
        std::fs::create_dir_all(dir.join(".klide/memory-proposals")).unwrap();
        std::fs::create_dir_all(dir.join(".ssh")).unwrap();
        std::os::unix::fs::symlink(".klide", dir.join("notes")).unwrap();
        std::os::unix::fs::symlink(".ssh", dir.join("keys")).unwrap();
        let proposals = ws.resolve_new("notes/memory-proposals/state.json").unwrap();
        assert!(ws.guard(&proposals, Access::Agent).is_err());
        let ssh = ws.resolve_new("keys/id_rsa").unwrap();
        assert!(ws.guard_write(&ssh, Access::Agent).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn resolve_abs_entry_returns_canonical_parent_through_alias() {
        let (dir, ws) = temp_workspace("abs-entry-alias");
        let dir = dir.canonicalize().unwrap();
        std::fs::create_dir_all(dir.join(".git/hooks")).unwrap();
        std::os::unix::fs::symlink(".git", dir.join("alias")).unwrap();
        let target = dir.join("alias/hooks/pre-commit");
        let resolved = ws.resolve_abs_entry(target.to_str().unwrap()).unwrap();
        assert_eq!(resolved, dir.join(".git/hooks/pre-commit"));
        assert!(ws.guard_write(&resolved, Access::Agent).is_err());
        // A plain in-root entry still resolves under its real parent.
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let plain = ws
            .resolve_abs_entry(dir.join("sub/new.txt").to_str().unwrap())
            .unwrap();
        assert_eq!(plain, dir.join("sub/new.txt"));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_abs_new_does_not_walk_past_dangling_symlink() {
        let (dir, ws) = temp_workspace("abs-new-dangling");
        let dir = dir.canonicalize().unwrap();
        std::os::unix::fs::symlink("/definitely/not/here-klide", dir.join("dangling")).unwrap();
        // `exists()` would treat the dangling link as missing and walk past it;
        // symlink_metadata sees the link and canonicalize fails.
        assert!(ws
            .resolve_abs_new(dir.join("dangling/child.txt").to_str().unwrap())
            .is_err());
        // A real in-root target still resolves, canonically.
        let ok = ws
            .resolve_abs_new(dir.join("fresh/child.txt").to_str().unwrap())
            .unwrap();
        assert_eq!(ok, dir.join("fresh/child.txt"));
    }

    #[test]
    fn resolve_abs_read_checks_containment() {
        let (dir, ws) = temp_workspace("abs-read");
        std::fs::write(dir.join("a.txt"), "hi").unwrap();
        let inside = ws.root().join("a.txt");
        assert!(ws.resolve_abs_read(inside.to_str().unwrap()).is_ok());
        // The root itself is readable (list_dir on the workspace root).
        assert!(ws.resolve_abs_read(ws.root().to_str().unwrap()).is_ok());
        assert!(ws.resolve_abs_read("/etc/hosts").is_err());
    }

    #[test]
    fn resolve_abs_entry_checks_parent_not_target() {
        let (_dir, ws) = temp_workspace("abs-entry");
        // Target doesn't exist yet — fine, its parent (the root) does.
        let new_file = ws.root().join("brand-new.txt");
        assert!(ws.resolve_abs_entry(new_file.to_str().unwrap()).is_ok());
        assert!(ws.resolve_abs_entry("/etc/passwd").is_err());
        assert!(ws.resolve_abs_entry("brand-new.txt").is_err());
        assert!(ws
            .resolve_abs_entry(ws.root().join("../escape.txt").to_str().unwrap())
            .is_err());
    }

    #[test]
    fn resolve_abs_new_allows_nested_missing_paths_inside_workspace() {
        let (_dir, ws) = temp_workspace("abs-new");
        let nested = ws.root().join(".klide/skills/example/SKILL.md");
        assert!(ws.resolve_abs_new(nested.to_str().unwrap()).is_ok());
        assert!(ws.resolve_abs_new("/etc/klide-nope.txt").is_err());
        assert!(ws
            .resolve_abs_new(ws.root().join("../escape.txt").to_str().unwrap())
            .is_err());
    }

    #[test]
    fn agent_read_refuses_sensitive_paths_but_user_read_allows_them() {
        let (dir, ws) = temp_workspace("sensitive-read");
        std::fs::write(dir.join(".env"), "SECRET=1").unwrap();
        let env = ws.resolve_existing(".env").unwrap();
        let refused = ws.read_text(&env, Access::Agent).unwrap_err();
        assert!(refused.contains("blocked"), "got: {refused}");
        assert_eq!(ws.read_text(&env, Access::User).unwrap(), "SECRET=1");
    }

    #[test]
    fn agent_write_refuses_sensitive_paths_but_user_write_allows_them() {
        let (dir, ws) = temp_workspace("sensitive-write");
        let env = dir.canonicalize().unwrap().join(".env");
        let refused = ws.write_text(&env, "SECRET=1", Access::Agent).unwrap_err();
        assert!(refused.contains("blocked"), "got: {refused}");
        assert!(!env.exists(), "refused write must not create the file");
        ws.write_text(&env, "SECRET=1", Access::User).unwrap();
        assert_eq!(std::fs::read_to_string(&env).unwrap(), "SECRET=1");
    }

    #[test]
    fn sensitive_shapes_are_caught_in_nested_folders() {
        let (dir, ws) = temp_workspace("sensitive-shapes");
        let root = dir.canonicalize().unwrap();
        for rel in [
            "configs/.env.local",
            ".ssh/id_rsa",
            "certs/server.pem",
            ".config/gcloud/credentials.json",
            ".config/gh/hosts.yml",
            ".openclaw/agents/main/agent/auth-profiles.json",
        ] {
            assert!(
                ws.is_sensitive(&root.join(rel)),
                "{rel} should be sensitive"
            );
        }
        // A CLI home checked into a project: every login file its adapter
        // names is caught, without this test spelling the CLI's layout.
        let cli_logins =
            crate::delegate::secret_files(&crate::delegate::home::MapEnv::with_home(&root));
        assert!(!cli_logins.is_empty());
        for login in cli_logins {
            assert!(
                ws.is_sensitive(&login),
                "{} should be sensitive",
                login.display()
            );
        }
        assert!(!ws.is_sensitive(&root.join("src/env.rs")));
        assert!(!ws.is_sensitive(&root.join("docs/environment.md")));
    }

    #[test]
    fn read_text_applies_the_agent_byte_cap() {
        let (dir, ws) = temp_workspace("read-cap");
        let big = "x".repeat(AGENT_MAX_READ_BYTES as usize + 1);
        std::fs::write(dir.join("big.txt"), &big).unwrap();
        let full = ws.resolve_existing("big.txt").unwrap();
        let refused = ws.read_text(&full, Access::Agent).unwrap_err();
        assert!(refused.contains("too large"), "got: {refused}");
        // The user tier's cap is far higher — the same file reads fine.
        assert_eq!(ws.read_text(&full, Access::User).unwrap().len(), big.len());
    }

    #[test]
    fn write_text_applies_the_agent_byte_cap() {
        let (dir, ws) = temp_workspace("write-cap");
        let target = dir.canonicalize().unwrap().join("big.txt");
        let big = "x".repeat(AGENT_MAX_EDIT_BYTES as usize + 1);
        let refused = ws.write_text(&target, &big, Access::Agent).unwrap_err();
        assert!(refused.contains("too large"), "got: {refused}");
        assert!(!target.exists());
    }

    #[test]
    fn an_agent_cannot_write_or_delete_inside_the_git_folder() {
        let (dir, ws) = temp_workspace("git-folder");
        let root = dir.canonicalize().unwrap();
        std::fs::create_dir_all(root.join(".git/hooks")).unwrap();
        std::fs::write(root.join(".git/config"), "[core]\n").unwrap();
        for rel in [
            ".git/config",
            ".git/hooks/pre-commit",
            "vendor/lib/.GIT/config",
        ] {
            let refused = ws
                .write_text(&root.join(rel), "x", Access::Agent)
                .unwrap_err();
            assert!(refused.contains(".git folder"), "{rel}: {refused}");
        }
        assert!(ws.remove(&root.join(".git/config"), Access::Agent).is_err());
        assert_eq!(
            std::fs::read_to_string(root.join(".git/config")).unwrap(),
            "[core]\n"
        );
        ws.write_text(&root.join(".gitignore"), "target\n", Access::Agent)
            .unwrap();
        ws.write_text(&root.join(".git/config"), "[user]\n", Access::User)
            .unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_new_path_through_a_dangling_link_is_refused() {
        let (dir, ws) = temp_workspace("dangling-link");
        let root = dir.canonicalize().unwrap();
        let outside = root.parent().unwrap().join(format!(
            "{}-outside.txt",
            root.file_name().unwrap().to_string_lossy()
        ));
        let _ = std::fs::remove_file(&outside);
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        assert!(
            ws.resolve_new("link").is_err(),
            "the write would follow the link out of the workspace"
        );
        assert!(ws.resolve_new("link/child.txt").is_err());
        assert!(ws.resolve_new("fresh/child.txt").is_ok());
        assert!(!outside.exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_guarded_write_keeps_the_file_it_replaces() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, ws) = temp_workspace("guarded-write");
        let root = dir.canonicalize().unwrap();
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let swap = |path: &Path, seen: &str, new: &str| {
            ws.write_if_unchanged(path, new, LastSeen::Bytes(seen.as_bytes()), Access::User)
        };

        // Its permissions, and the link that leads to it.
        let script = root.join("run.sh");
        std::fs::write(&script, "a longer old text").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o750)).unwrap();
        std::os::unix::fs::symlink(&script, root.join("link.sh")).unwrap();
        let through_link = ws.resolve_abs_readwrite(root.join("link.sh").to_str().unwrap()).unwrap();
        swap(&through_link, "a longer old text", "new").unwrap();
        assert_eq!(std::fs::read_to_string(&script).unwrap(), "new");
        assert_eq!(mode(&script), 0o750);
        assert!(root.join("link.sh").symlink_metadata().unwrap().file_type().is_symlink());

        // A read-only file is refused as it always was, not renamed over.
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o440)).unwrap();
        let refused = swap(&script, "new", "newer").unwrap_err();
        assert!(matches!(refused, WriteError::Failed(_)), "{refused}");
        assert_eq!(std::fs::read_to_string(&script).unwrap(), "new");

        // The tier's guards still answer first, and are not a conflict.
        std::fs::write(root.join(".env"), "A=1").unwrap();
        let env = ws.write_if_unchanged(&root.join(".env"), "A=2", LastSeen::Bytes(b"A=1"), Access::Agent);
        assert!(!env.unwrap_err().to_string().ends_with(WRITE_CONFLICT));

        // Refused or done, nothing is left beside the files.
        assert!(swap(&root.join(".env"), "A=0", "A=2").is_err());
        let mut names: Vec<_> = std::fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name()).collect();
        names.sort();
        assert_eq!(names, [".env", "link.sh", "run.sh"]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn write_text_creates_missing_parent_folders() {
        let (dir, ws) = temp_workspace("write-parents");
        let target = dir.canonicalize().unwrap().join("a/b/c.txt");
        ws.write_text(&target, "hi", Access::User).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "hi");
    }

    #[cfg(unix)]
    #[test]
    fn remove_deletes_a_symlink_not_its_target() {
        let (dir, ws) = temp_workspace("remove-symlink");
        let root = dir.canonicalize().unwrap();
        std::fs::create_dir_all(root.join("real")).unwrap();
        std::fs::write(root.join("real/keep.txt"), "keep").unwrap();
        std::os::unix::fs::symlink(root.join("real"), root.join("link")).unwrap();
        ws.remove(&root.join("link"), Access::User).unwrap();
        assert!(!root.join("link").exists());
        assert!(root.join("real/keep.txt").exists());
    }

    #[test]
    fn display_strips_the_root_prefix() {
        let (dir, ws) = temp_workspace("display");
        std::fs::write(dir.join("a.txt"), "hi").unwrap();
        let full = ws.resolve_existing("a.txt").unwrap();
        assert_eq!(ws.display(&full), "a.txt");
        assert_eq!(ws.display(ws.root()), ".");
    }

    #[test]
    fn resolve_new_of_existing_file_returns_it_exactly() {
        let (dir, ws) = temp_workspace("new-existing");
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub/a.txt"), "hi").unwrap();
        // An existing target resolves to itself — no trailing separator, which
        // would read back as "not a directory".
        let resolved = ws.resolve_new("sub/a.txt").unwrap();
        assert_eq!(resolved, ws.root().join("sub/a.txt"));
        assert!(resolved.is_file());
    }
}
