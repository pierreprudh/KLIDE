//! Which paths look like they hold credentials — the one list every consumer
//! reads: the file Tools' refusal, the command preflight, what a Git diff
//! leaves out, the stores a contained command may not open, and what the
//! editor sends with a message (`src/sensitivePaths.ts`).
//!
//! The list is data (`sensitive_paths.json`), so Rust and TypeScript share it
//! rather than mirror it. `dirs` are folders, `files` are file names; `*`
//! stands for any run of characters and case never matters. `unaskedFiles`
//! are only maybe secrets: an agent may read one, but their text does not
//! leave by itself, and only the editor sends text by itself.

use crate::agent::glob_match::wildcard_match;
use std::path::Path;
use std::sync::LazyLock;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SensitivePaths {
    dirs: Vec<String>,
    files: Vec<String>,
}

static LIST: LazyLock<SensitivePaths> =
    LazyLock::new(|| serde_json::from_str(include_str!("sensitive_paths.json")).expect("sensitive_paths.json is valid"));

/// Credential folders, relative to a home or a project.
pub fn dirs() -> impl Iterator<Item = &'static str> {
    LIST.dirs.iter().map(String::as_str)
}

/// Whether `path` is shaped like a credential. Checked against its form
/// relative to `root`, so a nested `configs/.env.local` is caught the same as
/// a top-level one, and a project kept under such a folder still opens.
pub fn is_sensitive_path(root: &Path, path: &Path) -> bool {
    let relative = path.strip_prefix(root).unwrap_or(path);
    let parts: Vec<String> = relative
        .components()
        .filter_map(|component| component.as_os_str().to_str())
        .map(str::to_ascii_lowercase)
        .collect();
    let in_dir = dirs().any(|dir| {
        let dir: Vec<&str> = dir.split('/').collect();
        parts.windows(dir.len()).any(|window| window.iter().eq(dir.iter()))
    });
    in_dir || parts.last().is_some_and(|name| LIST.files.iter().any(|pattern| wildcard_match(pattern, name)))
}

/// Git pathspecs that keep the same paths out of a diff, whatever it covers.
pub fn git_exclusions() -> Vec<String> {
    let dirs = dirs().map(|dir| format!(":(exclude,glob,icase)**/{dir}/**"));
    let files = LIST.files.iter().map(|file| format!(":(exclude,glob,icase)**/{file}"));
    dirs.chain(files).collect()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Shared with `src/sensitivePaths.test.ts`, so the two matchers agree.
    #[derive(serde::Deserialize)]
    pub(crate) struct Cases {
        pub sensitive: Vec<String>,
        pub unasked: Vec<String>,
        pub ordinary: Vec<String>,
    }

    pub(crate) fn cases() -> Cases {
        serde_json::from_str(include_str!("sensitive_paths.cases.json")).unwrap()
    }

    #[test]
    fn the_shared_cases_hold() {
        let root = Path::new("/w");
        let cases = cases();
        for path in &cases.sensitive {
            assert!(is_sensitive_path(root, &root.join(path)), "{path} should be sensitive");
        }
        for path in cases.unasked.iter().chain(&cases.ordinary) {
            assert!(!is_sensitive_path(root, &root.join(path)), "{path} should be readable");
        }
        // Where the project sits says nothing about what is in it.
        assert!(!is_sensitive_path(Path::new("/h/.ssh/w"), Path::new("/h/.ssh/w/a.rs")));
    }
}
