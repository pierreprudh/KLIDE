//! `@file` mentions: the workspace's files, a forgiving match, and the
//! mentioned files attached to the message the model reads. The person's
//! own words stay as they typed them; attachments follow a marker so a
//! resumed conversation can show the message without them.
use std::path::Path;

/// Where the attachments start in a sent message.
pub const ATTACH: &str = "\n\n<attached-file path=\"";
const MAX_FILES: usize = 8;
const MAX_BYTES: usize = 100_000;

/// Tracked and untracked-but-not-ignored files; outside git, a capped walk.
pub fn list(root: &Path) -> Vec<String> {
    let git = crate::git::cmd::git_in(root)
        .ok()
        .and_then(|mut g| g.args(["ls-files", "-co", "--exclude-standard"]).output().ok())
        .filter(|o| o.status.success());
    if let Some(out) = git {
        let mut files: Vec<String> = String::from_utf8_lossy(&out.stdout).lines().map(str::to_string).collect();
        files.sort();
        return files;
    }
    let mut files = vec![];
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || matches!(name.as_str(), "node_modules" | "target" | "dist" | "build") {
                continue;
            }
            let path = e.path();
            if path.is_dir() {
                stack.push(path);
            } else if let Ok(rel) = path.strip_prefix(root) {
                files.push(rel.to_string_lossy().into_owned());
                if files.len() >= 20_000 {
                    return files;
                }
            }
        }
    }
    files.sort();
    files
}

/// The `@query` the caret is in: its start index and the query.
pub fn mention_at(input: &[char], caret: usize) -> Option<(usize, String)> {
    let mut i = caret;
    while i > 0 {
        let c = input[i - 1];
        if c.is_whitespace() {
            return None;
        }
        if c == '@' {
            let starts_word = i == 1 || input[i - 2].is_whitespace();
            return starts_word.then(|| (i - 1, input[i..caret].iter().collect()));
        }
        i -= 1;
    }
    None
}

/// Best matches first: a name match beats a path match beats letters in order.
pub fn matches<'a>(files: &'a [String], query: &str, limit: usize) -> Vec<&'a str> {
    let q = query.to_lowercase();
    let mut scored: Vec<(u32, usize, &str)> = files
        .iter()
        .filter_map(|f| {
            let lower = f.to_lowercase();
            let name = lower.rsplit('/').next().unwrap_or(&lower);
            let score = if q.is_empty() {
                3
            } else if name.starts_with(&q) {
                0
            } else if name.contains(&q) {
                1
            } else if lower.contains(&q) {
                2
            } else if in_order(&lower, &q) {
                3
            } else {
                return None;
            };
            Some((score, f.len(), f.as_str()))
        })
        .collect();
    scored.sort();
    scored.into_iter().take(limit).map(|(_, _, f)| f).collect()
}

fn in_order(hay: &str, needle: &str) -> bool {
    let mut it = hay.chars();
    needle.chars().all(|c| it.any(|h| h == c))
}

/// The files a message mentions, read for the model (inside the workspace,
/// text only, capped). Returns the message to send and the paths attached.
pub fn expand(root: &Path, text: &str) -> (String, Vec<(String, usize)>) {
    let mut out = text.to_string();
    let mut attached: Vec<(String, usize)> = vec![];
    let Ok(root) = root.canonicalize() else { return (out, attached) };
    for token in text.split_whitespace().filter_map(|t| t.strip_prefix('@')) {
        let rel = token.trim_end_matches([',', '.', ';', ':', ')', '!', '?']);
        if rel.is_empty() || attached.iter().any(|(p, _)| p == rel) || attached.len() >= MAX_FILES {
            continue;
        }
        let Ok(full) = root.join(rel).canonicalize() else { continue };
        if !full.starts_with(&root) || !full.is_file() {
            continue;
        }
        let Ok(bytes) = std::fs::read(&full) else { continue };
        let Ok(content) = String::from_utf8(bytes) else { continue };
        let mut end = content.len().min(MAX_BYTES);
        while !content.is_char_boundary(end) {
            end -= 1;
        }
        let cut = if end < content.len() { "\n[…truncated]" } else { "" };
        out.push_str(&format!("{ATTACH}{rel}\">\n{}{cut}\n</attached-file>", &content[..end]));
        attached.push((rel.to_string(), content[..end].lines().count()));
    }
    (out, attached)
}

/// A sent message as the person wrote it.
pub fn strip(text: &str) -> &str {
    text.split(ATTACH).next().unwrap_or(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mentions_are_found_only_at_a_word_start() {
        let s: Vec<char> = "look at @src/ma".chars().collect();
        assert_eq!(mention_at(&s, s.len()), Some((8, "src/ma".into())));
        let mail: Vec<char> = "me@x".chars().collect();
        assert_eq!(mention_at(&mail, mail.len()), None);
        let done: Vec<char> = "@a.rs now".chars().collect();
        assert_eq!(mention_at(&done, done.len()), None);
    }

    #[test]
    fn names_rank_before_paths() {
        let files: Vec<String> = ["src/agent/mod.rs", "src/main.rs", "docs/main-notes.md", "src/x/remain.rs"].map(String::from).to_vec();
        assert_eq!(matches(&files, "main", 3), vec!["src/main.rs", "docs/main-notes.md", "src/x/remain.rs"]);
        assert_eq!(matches(&files, "amr", 5), vec!["src/agent/mod.rs"]);
    }

    #[test]
    fn attachments_stay_in_the_workspace_and_strip_back() {
        let dir = std::env::temp_dir().join(format!("kit-files-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/a.rs"), "fn a() {}\n").unwrap();
        let (sent, attached) = expand(&dir, "explain @src/a.rs, and @../../etc/passwd please");
        assert_eq!(attached, vec![("src/a.rs".to_string(), 1)]);
        assert!(sent.contains("fn a() {}") && !sent.contains("root:"));
        assert_eq!(strip(&sent), "explain @src/a.rs, and @../../etc/passwd please");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
