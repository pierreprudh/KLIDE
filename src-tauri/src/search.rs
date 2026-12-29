//! Finding files and text in a workspace: the one walk behind quick open,
//! find-in-files and the agent's `grep` / `glob`, and the one scan behind both
//! searches.
//!
//! Find-in-files lives behind the Workspace seam, like every other file
//! access. `search_workspace` takes a constructed `Workspace`, walks from its
//! canonical root, and renders hits as workspace-relative paths through
//! `Workspace::display` — so the paths a search returns match exactly what
//! `list_dir` / `read_text_file` hand back, even when the workspace is opened
//! through a symlink.
//!
//! What a walk leaves out is a *search* policy, not a workspace-rooting rule:
//! `read_file` may still open a file inside `node_modules` on demand; we just
//! don't walk those trees during a scan.

use crate::workspace::Workspace;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

/// Stop after this many matches across the whole scan.
const MATCH_CAP: usize = 500;
/// Longest line shown for a match.
const MAX_LINE_CHARS: usize = 300;
/// What the person's search opens: any file the editor would.
const MAX_FILE_BYTES: u64 = crate::workspace::USER_MAX_READ_BYTES;
/// Directory names never descended into during a scan.
const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    ".next",
    ".cache",
    ".venv",
    "__pycache__",
];

// ── The walk ────────────────────────────────────────────────────────────────

/// What one walk leaves out, and where it stops.
pub(crate) struct Walk<'a> {
    /// Folder names never entered.
    pub ignored: &'a [&'a str],
    pub max_files: usize,
    pub max_depth: usize,
    /// List symlinks too. They are never followed.
    pub links: bool,
    /// Asked about every entry; true leaves it out.
    pub skip: &'a dyn Fn(&Path) -> bool,
}

impl Walk<'_> {
    /// The files under `start`: nearest folders first, by name within one. A
    /// walk that hits `max_files` therefore misses the deepest files, not every
    /// folder that sorts late.
    ///
    /// Another checkout of the same repository (an agent's worktree under
    /// `.claude/worktrees/`) is left out unless the walk starts inside it: it
    /// holds a second copy of every file, and it crowds out the first.
    pub fn files(&self, start: &Path) -> Vec<PathBuf> {
        let mut out = Vec::new();
        let mut level = vec![start.to_path_buf()];
        for _ in 0..=self.max_depth {
            let mut deeper = Vec::new();
            for dir in &level {
                let Ok(entries) = std::fs::read_dir(dir) else {
                    continue;
                };
                let mut entries: Vec<_> = entries
                    .flatten()
                    .filter_map(|e| Some((e.file_name(), e.file_type().ok()?)))
                    .collect();
                let git_file = entries.iter().any(|(name, kind)| name == ".git" && kind.is_file());
                if git_file && dir != start && is_linked_worktree(dir) {
                    continue;
                }
                entries.sort_by(|a, b| a.0.cmp(&b.0));
                for (name, kind) in entries {
                    let path = dir.join(&name);
                    if (self.skip)(&path) {
                        continue;
                    }
                    if kind.is_dir() {
                        if !self.ignored.iter().any(|ignored| name == *ignored) {
                            deeper.push(path);
                        }
                    } else if kind.is_file() || (self.links && kind.is_symlink()) {
                        out.push(path);
                        if out.len() >= self.max_files {
                            return out;
                        }
                    }
                }
            }
            if deeper.is_empty() {
                break;
            }
            level = deeper;
        }
        out
    }
}

/// A `git worktree` checkout: its `.git` is a file pointing into the main
/// repository's `worktrees/`. A submodule's points into `modules/`, and is
/// part of the project.
fn is_linked_worktree(dir: &Path) -> bool {
    std::fs::read_to_string(dir.join(".git")).is_ok_and(|text| {
        text.strip_prefix("gitdir:")
            .is_some_and(|to| to.replace('\\', "/").contains("/worktrees/"))
    })
}

// ── The scan ────────────────────────────────────────────────────────────────

pub(crate) struct Hit {
    /// Both 1-based; the column counts bytes.
    pub line: usize,
    pub column: usize,
    pub text: String,
}

/// The lines of `files` holding `needle`, read on every core. Each file with
/// something to say comes back once, in the order given: its hits, or why it
/// could not be searched. Files stop being opened once `want` hits are in, and
/// the first `want` are the same on every run: files are handed out in order,
/// and every one handed out is finished.
///
/// Only a file whose bytes hold the needle is checked for being text, so a
/// binary without it goes unmentioned — unless it is the only file asked about.
pub(crate) fn scan(
    files: &[PathBuf],
    needle: &str,
    want: usize,
    max_bytes: u64,
    clip: impl Fn(&str) -> String + Sync,
) -> Vec<(usize, Result<Vec<Hit>, String>)> {
    let finder = memchr::memmem::Finder::new(needle);
    let one = |path: &Path| -> Result<Vec<Hit>, String> {
        let bytes = read_scannable(path, max_bytes)?;
        if files.len() > 1 && finder.find(&bytes).is_none() {
            return Ok(Vec::new());
        }
        let text = String::from_utf8(bytes).map_err(|_| "not a text file".to_string())?;
        let hits = text.lines().enumerate().filter_map(|(at, line)| {
            let column = finder.find(line.as_bytes())?;
            Some(Hit { line: at + 1, column: column + 1, text: clip(line) })
        });
        Ok(hits.take(want).collect())
    };
    let next = AtomicUsize::new(0);
    let found = AtomicUsize::new(0);
    let work = || {
        let mut done = Vec::new();
        while found.load(Ordering::Relaxed) < want {
            let at = next.fetch_add(1, Ordering::Relaxed);
            let Some(path) = files.get(at) else { break };
            let result = one(path);
            match &result {
                Ok(hits) if hits.is_empty() => continue,
                Ok(hits) => _ = found.fetch_add(hits.len(), Ordering::Relaxed),
                Err(_) => {}
            }
            done.push((at, result));
        }
        done
    };
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get().min(MAX_SCAN_THREADS)).min(files.len());
    let mut done = if threads < 2 {
        work()
    } else {
        std::thread::scope(|scope| {
            let workers: Vec<_> = (0..threads).map(|_| scope.spawn(work)).collect();
            workers
                .into_iter()
                .flat_map(|w| w.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic)))
                .collect()
        })
    };
    done.sort_by_key(|(at, _)| *at);
    done
}

const MAX_SCAN_THREADS: usize = 8;

/// A file's bytes for a search, or why it can't be had. The caller has already
/// passed the workspace guard.
pub(crate) fn read_scannable(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("not a file".to_string());
    }
    if meta.len() > max_bytes {
        return Err(format!("too large ({} bytes, max {max_bytes})", meta.len()));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize + 1);
    file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes)
}

// ── Find in files ───────────────────────────────────────────────────────────

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub file: String,
    pub line: usize,
    pub column: usize,
    pub content: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub matches: Vec<SearchMatch>,
    pub file_count: usize,
    pub capped: bool,
}

/// Scan the workspace for a literal substring. `include` is an optional
/// filename suffix filter ("*.rs", ".rs", "rs" all mean "files ending .rs").
pub fn search_workspace(
    ws: &Workspace,
    pattern: &str,
    include: Option<&str>,
) -> Result<SearchResult, String> {
    if pattern.trim().is_empty() {
        return Err("Pattern cannot be empty".to_string());
    }

    let include_filter = include
        .filter(|s| !s.trim().is_empty() && *s != "*")
        .map(|s| s.trim().trim_start_matches('*').to_lowercase());

    let mut files = Walk {
        ignored: IGNORED_DIRS,
        max_files: usize::MAX,
        max_depth: usize::MAX,
        links: false,
        skip: &|_| false,
    }
    .files(ws.root());
    if let Some(suffix) = &include_filter {
        files.retain(|path| {
            path.file_name().is_some_and(|name| name.to_string_lossy().to_lowercase().ends_with(suffix))
        });
    }

    // One more than is shown, so a full list says whether it was cut.
    let found = scan(&files, pattern, MATCH_CAP + 1, MAX_FILE_BYTES, |line| {
        line.chars().take(MAX_LINE_CHARS).collect()
    });
    let mut matches: Vec<SearchMatch> = Vec::new();
    let mut file_count = 0usize;
    let mut capped = false;
    'files: for (at, hits) in found {
        let Ok(hits) = hits else { continue };
        let file = ws.display(&files[at]);
        for (n, hit) in hits.into_iter().enumerate() {
            if matches.len() == MATCH_CAP {
                capped = true;
                break 'files;
            }
            if n == 0 {
                file_count += 1;
            }
            matches.push(SearchMatch {
                file: file.clone(),
                line: hit.line,
                column: hit.column,
                content: hit.text,
            });
        }
    }

    Ok(SearchResult {
        matches,
        file_count,
        capped,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn temp_workspace(name: &str) -> (PathBuf, Workspace) {
        let dir = std::env::temp_dir().join(format!("klide-search-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let ws = Workspace::new(dir.to_str().unwrap()).unwrap();
        (dir, ws)
    }

    #[test]
    fn empty_pattern_is_rejected() {
        let (_dir, ws) = temp_workspace("empty");
        assert!(search_workspace(&ws, "   ", None).is_err());
    }

    #[test]
    fn finds_matches_with_relative_path_line_and_column() {
        let (dir, ws) = temp_workspace("hits");
        std::fs::write(dir.join("a.txt"), "hello world\nno match here\nhello again").unwrap();
        let res = search_workspace(&ws, "hello", None).unwrap();
        assert_eq!(res.file_count, 1);
        assert_eq!(res.matches.len(), 2);
        let first = &res.matches[0];
        assert_eq!(first.file, "a.txt"); // workspace-relative, via ws.display
        assert_eq!(first.line, 1);
        assert_eq!(first.column, 1);
        assert_eq!(res.matches[1].line, 3);
    }

    #[test]
    fn descends_subdirs_but_skips_ignored_ones() {
        let (dir, ws) = temp_workspace("ignore");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        std::fs::write(dir.join("src/keep.txt"), "needle").unwrap();
        std::fs::write(dir.join("node_modules/pkg/skip.txt"), "needle").unwrap();
        let res = search_workspace(&ws, "needle", None).unwrap();
        assert_eq!(res.file_count, 1);
        assert_eq!(res.matches[0].file, "src/keep.txt");
    }

    #[test]
    fn include_filter_matches_suffix_forms() {
        let (dir, ws) = temp_workspace("include");
        std::fs::write(dir.join("a.rs"), "target").unwrap();
        std::fs::write(dir.join("b.txt"), "target").unwrap();
        for filter in ["*.rs", ".rs", "rs"] {
            let res = search_workspace(&ws, "target", Some(filter)).unwrap();
            assert_eq!(res.matches.len(), 1, "filter {filter}");
            assert_eq!(res.matches[0].file, "a.rs");
        }
    }

    /// The limit is the editor's own, so a file you can open is a file you can
    /// find text in.
    #[test]
    fn searches_what_the_editor_opens_and_skips_what_it_does_not() {
        let (dir, ws) = temp_workspace("big");
        std::fs::write(dir.join("long.txt"), format!("{}needle", "x\n".repeat(400_000))).unwrap();
        let huge = std::fs::File::create(dir.join("huge.txt")).unwrap();
        (&huge).write_all(b"needle").unwrap();
        huge.set_len(MAX_FILE_BYTES + 1).unwrap();
        let res = search_workspace(&ws, "needle", None).unwrap();
        assert_eq!(res.matches.iter().map(|m| (m.file.as_str(), m.line)).collect::<Vec<_>>(), [("long.txt", 400_001)]);
    }

    #[test]
    fn a_binary_holding_the_text_is_not_a_match() {
        let (dir, ws) = temp_workspace("binary");
        std::fs::write(dir.join("a.bin"), b"\xff\xfeneedle").unwrap();
        std::fs::write(dir.join("b.txt"), "needle").unwrap();
        let res = search_workspace(&ws, "needle", None).unwrap();
        assert_eq!(res.matches.iter().map(|m| m.file.as_str()).collect::<Vec<_>>(), ["b.txt"]);
    }

    fn walk(start: &Path, max_files: usize) -> Vec<String> {
        Walk { ignored: IGNORED_DIRS, max_files, max_depth: usize::MAX, links: false, skip: &|_| false }
            .files(start)
            .iter()
            .map(|p| p.strip_prefix(start).unwrap().to_string_lossy().replace('\\', "/"))
            .collect()
    }

    /// An agent's worktree is a second copy of the project. A submodule and a
    /// clone of something else are part of what is open.
    #[test]
    fn leaves_out_linked_worktrees_only() {
        let (dir, ws) = temp_workspace("worktrees");
        let put = |path: &str, text: &str| {
            std::fs::create_dir_all(dir.join(path).parent().unwrap()).unwrap();
            std::fs::write(dir.join(path), text).unwrap();
        };
        put(".agent/worktrees/one/.git", "gitdir: /repo/.git/worktrees/one\n");
        put(".agent/worktrees/one/a.rs", "needle");
        put(".agent/notes.md", "needle");
        put("vendor/sub/.git", "gitdir: ../../.git/modules/sub\n");
        put("vendor/sub/b.rs", "needle");
        put("other/.git/HEAD", "ref: refs/heads/main\n");
        put("other/c.rs", "needle");
        let mut found: Vec<String> =
            search_workspace(&ws, "needle", None).unwrap().matches.into_iter().map(|m| m.file).collect();
        found.sort();
        assert_eq!(found, [".agent/notes.md", "other/c.rs", "vendor/sub/b.rs"]);

        // Opened itself, a worktree is the project.
        let inside = walk(&dir.join(".agent/worktrees/one"), usize::MAX);
        assert!(inside.contains(&"a.rs".to_string()), "{inside:?}");
    }

    /// Full, the walk has the nearest files of every folder rather than all of
    /// the first folder and nothing of the last.
    #[test]
    fn a_full_walk_keeps_the_nearest_files() {
        let (dir, _ws) = temp_workspace("nearest");
        std::fs::create_dir_all(dir.join("a/deep/deeper")).unwrap();
        std::fs::create_dir_all(dir.join("z")).unwrap();
        for n in 0..10 {
            std::fs::write(dir.join(format!("a/deep/deeper/{n}.txt")), "").unwrap();
        }
        std::fs::write(dir.join("z/main.txt"), "").unwrap();
        std::fs::write(dir.join("top.txt"), "").unwrap();
        assert_eq!(walk(&dir, 3), ["top.txt", "z/main.txt", "a/deep/deeper/0.txt"]);
    }

    /// Which 500 matches are shown must not depend on which core was quickest.
    #[test]
    fn a_capped_search_gives_the_same_matches_every_time() {
        let (dir, ws) = temp_workspace("stable");
        for n in 0..400 {
            std::fs::write(dir.join(format!("{n:03}.txt")), "needle\n".repeat(1 + n % 5)).unwrap();
        }
        let run = || {
            let res = search_workspace(&ws, "needle", None).unwrap();
            assert!(res.capped);
            assert_eq!(res.matches.len(), MATCH_CAP);
            res.matches.into_iter().map(|m| (m.file, m.line)).collect::<Vec<_>>()
        };
        let first = run();
        assert!(first.is_sorted());
        for _ in 0..10 {
            assert_eq!(run(), first);
        }
    }

    #[test]
    fn caps_the_match_count() {
        let (dir, ws) = temp_workspace("cap");
        let many = "x\n".repeat(MATCH_CAP + 100);
        std::fs::write(dir.join("many.txt"), many).unwrap();
        let res = search_workspace(&ws, "x", None).unwrap();
        assert!(res.capped);
        assert_eq!(res.matches.len(), MATCH_CAP);
    }
}
