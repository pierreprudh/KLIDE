//! A Foundations note made into a project rule.
//!
//! The rule is a few bullet lines in the project's rules file, the one Klide
//! already reads (`AGENTS.md`, else `CLAUDE.md`), inside one section Klide
//! owns. Every agent reads that file, inside Klide and out, and it is in git:
//! there is no second store of "always on" knowledge. The note remembers the
//! rule text; while those lines are in the file the note stays out of recall
//! (the rule already reaches every run), and once they are deleted it comes
//! back. Klide writes only inside its section and never commits.
use super::{MemoryEntry, MemoryKind, MemoryReviewState};
use crate::workspace::Workspace;
use std::path::PathBuf;

pub const SECTION: &str = "## Rules kept in Klide Foundations";
const FILES: [&str; 2] = ["AGENTS.md", "CLAUDE.md"];
const MAX_RULE_CHARS: usize = 600;
const MAX_RULE_LINES: usize = 5;
const INTRO: &str = "Kept from Klide's Foundations. Edit or delete these lines freely.";

/// The rules file Klide reads, if the project has one: (name, path).
fn existing_file(ws: &Workspace) -> Option<(&'static str, PathBuf)> {
    FILES
        .iter()
        .find_map(|name| ws.resolve_existing(name).ok().filter(|p| p.is_file()).map(|p| (*name, p)))
}

/// The rule as the bullet lines it becomes in the file.
fn bullets(rule: &str) -> Vec<String> {
    rule.lines()
        .map(|l| l.trim().trim_start_matches("- ").trim_start_matches("* ").trim())
        .filter(|l| !l.is_empty())
        .map(|l| format!("- {l}"))
        .collect()
}

/// Klide's lines in the file: the section heading, the line its bullets
/// follow (the intro, else the heading) and the range of its contiguous
/// bullet block (empty when there are none). Anything past that block is the
/// person's own, even under the same heading. One boundary for reading,
/// adding, rewording and removing.
fn klide_block(all: &[&str]) -> Option<(usize, std::ops::Range<usize>)> {
    let start = all.iter().position(|l| l.trim() == SECTION)?;
    let anchor = (start + 1..all.len().min(start + 3))
        .find(|&i| all[i].trim() == INTRO)
        .unwrap_or(start);
    let mut i = anchor + 1;
    while i < all.len() && all[i].trim().is_empty() {
        i += 1;
    }
    let first = i;
    while i < all.len() && all[i].trim_start().starts_with("- ") {
        i += 1;
    }
    Some((anchor, first..i))
}

/// Every line of the rule is still in Klide's bullet block. The same words
/// elsewhere in the file are the person's own, not this rule.
pub fn is_active(file_text: &str, rule: &str) -> bool {
    let all: Vec<&str> = file_text.lines().collect();
    let Some((_, block)) = klide_block(&all) else { return false };
    let lines: Vec<&str> = all[block].iter().map(|l| l.trim()).collect();
    let wanted = bullets(rule);
    !wanted.is_empty() && wanted.iter().all(|b| lines.contains(&b.as_str()))
}

/// The rules file's text, for recall and listing. Empty when there is none or
/// it cannot be read: then notes are simply recalled as usual. Only reads.
pub fn file_text(ws: &Workspace) -> String {
    existing_file(ws)
        .and_then(|(_, path)| std::fs::read_to_string(path).ok())
        .unwrap_or_default()
}

/// Mark each listed note whose rule is still in this checkout's file.
pub fn mark_active(ws: &Workspace, entries: &mut [MemoryEntry]) {
    if !entries.iter().any(|e| e.rule.is_some()) {
        return;
    }
    let text = file_text(ws);
    for entry in entries {
        entry.rule_active = entry.rule.as_deref().is_some_and(|r| is_active(&text, r));
    }
}

/// Add `lines` to Klide's section, creating it right after the file's title.
/// Near the top on purpose: Klide reads only the first 6000 characters.
fn insert(text: &str, lines: &[String]) -> String {
    let all: Vec<&str> = text.lines().collect();
    let block = lines.join("\n");
    if let Some((anchor, block)) = klide_block(&all) {
        let (first, i) = (block.start, block.end);
        let mut out: Vec<String> = if i > first {
            all[..i].iter().map(|l| l.to_string()).collect()
        } else {
            let mut head: Vec<String> = all[..=anchor].iter().map(|l| l.to_string()).collect();
            head.push(String::new());
            head
        };
        out.extend(lines.iter().cloned());
        let rest: Vec<&str> = all[i..].iter().skip_while(|l| l.trim().is_empty()).copied().collect();
        if !rest.is_empty() {
            out.push(String::new());
            out.extend(rest.iter().map(|l| l.to_string()));
        }
        return out.join("\n") + "\n";
    }
    let section = format!("{SECTION}\n\n{INTRO}\n\n{block}\n");
    match all.iter().position(|l| !l.trim().is_empty()) {
        Some(first) if all[first].starts_with("# ") => {
            let head = all[..=first].join("\n");
            let rest = all[first + 1..].join("\n");
            let rest = rest.trim_start_matches('\n').trim_end();
            if rest.trim().is_empty() {
                format!("{head}\n\n{section}")
            } else {
                format!("{head}\n\n{section}\n{rest}\n")
            }
        }
        _ if text.trim().is_empty() => format!("# Project rules\n\n{section}"),
        _ => format!("{section}\n{}\n", text.trim_end()),
    }
}

fn check_rule(rule: &str) -> Result<Vec<String>, String> {
    let lines = bullets(rule);
    if lines.is_empty() || rule.chars().count() > MAX_RULE_CHARS || lines.len() > MAX_RULE_LINES {
        return Err(format!("A rule is 1 to {MAX_RULE_LINES} short lines ({MAX_RULE_CHARS} characters at most)."));
    }
    if lines.iter().any(|l| l.contains("<!--") || l[2..].starts_with('#')) {
        return Err("A rule line cannot be a heading or a comment.".into());
    }
    Ok(lines)
}

/// Write `rule` into the rules file and record it on the note.
pub fn promote(workspace_root: &str, memory_id: &str, rule: &str) -> Result<MemoryEntry, String> {
    if !super::valid_memory_id(memory_id) {
        return Err("Not a Project Memory id.".into());
    }
    let lines = check_rule(rule)?;
    let base = Workspace::new(workspace_root)?;
    let hop = super::resolve_memory_workspace(&base);
    let store = hop.as_ref().unwrap_or(&base);
    let note = store.resolve_existing(&format!(".klide/memory/{memory_id}.md"))?;
    let entry = super::parse_entry_from_file(&note, store.root())
        .ok_or_else(|| "Unable to read this note.".to_string())?;
    if entry.review_state != MemoryReviewState::Reviewed {
        return Err("Only a kept note can become a rule.".into());
    }
    if entry.kind == MemoryKind::Handoff {
        return Err("A handoff says where work stopped; make a decision or a fact a rule.".into());
    }
    // A file that exists but cannot be read stops here: writing would replace
    // the person's rules with Klide's section alone.
    let (name, path, text) = match existing_file(&base) {
        Some((name, path)) => {
            let text = std::fs::read_to_string(&path)
                .map_err(|e| format!("Unable to read {name}, so it was left unchanged: {e}"))?;
            (name, path, text)
        }
        None => ("AGENTS.md", base.resolve_new("AGENTS.md")?, String::new()),
    };
    let rule = lines.join("\n");
    if !is_active(&text, &rule) {
        crate::durable::write_atomic(&path, insert(&text, &lines).as_bytes())
            .map_err(|e| format!("Unable to write {name}: {e}"))?;
    }
    super::stamp_frontmatter(
        &note,
        &[("promotedTo", Some(name.to_string())), ("rule", serde_json::to_string(&rule).ok())],
    )?;
    let mut updated = super::parse_entry_from_file(&note, store.root())
        .ok_or_else(|| "Unable to read this note.".to_string())?;
    updated.rule_active = true;
    Ok(updated)
}

/// Replace a rule's lines (or, with `new: None`, remove them) inside Klide's
/// section only. `None` when its lines are no longer all there.
fn edit_section(text: &str, old: &[String], new: Option<&[String]>) -> Option<String> {
    let all: Vec<&str> = text.lines().collect();
    let (_, block) = klide_block(&all)?;
    // The rule's lines as one contiguous run, found exactly once: anything
    // less certain is not edited.
    let runs: Vec<usize> = (block.start..block.end.saturating_sub(old.len().saturating_sub(1)))
        .filter(|&s| !old.is_empty() && old.iter().enumerate().all(|(k, l)| all[s + k].trim() == l))
        .collect();
    let [run] = runs[..] else { return None };
    let hits: Vec<usize> = (run..run + old.len()).collect();
    let first = *hits.iter().min()?;
    let mut out: Vec<String> = Vec::with_capacity(all.len());
    for (i, line) in all.iter().enumerate() {
        if i == first {
            out.extend(new.unwrap_or(&[]).iter().cloned());
        }
        if !hits.contains(&i) {
            out.push((*line).to_string());
        }
    }
    Some(out.join("\n") + if text.ends_with('\n') { "\n" } else { "" })
}

/// Tidy's two rule changes, each confirmed by the person: reword the rule a
/// note became (`Some`), or take it out of the file (`None`). The note keeps
/// its `rule`, so a removed rule shows as removed and the note is recalled again.
pub(crate) fn change(workspace_root: &str, entry: &MemoryEntry, others: &[MemoryEntry], new_rule: Option<&str>) -> Result<(), String> {
    let old = entry.rule.as_deref().ok_or("This note is not a rule.")?;
    // A line another rule note also stands behind is not this rule's alone.
    let mine = bullets(old);
    let shared = others.iter().filter(|o| o.id != entry.id && o.rule_active).any(|o| {
        o.rule.as_deref().is_some_and(|r| bullets(r).iter().any(|b| mine.contains(b)))
    });
    if shared {
        return Err("Another rule shares a line with this one. Edit the rules file by hand.".into());
    }
    let new_lines = new_rule.map(check_rule).transpose()?;
    let base = Workspace::new(workspace_root)?;
    // The file the rule was written to, even if another rules file appeared
    // since (a later AGENTS.md beside the CLAUDE.md it went into).
    let recorded = entry.promoted_to.as_deref().and_then(|name| {
        FILES.iter().find(|f| **f == name).and_then(|f| base.resolve_existing(f).ok().filter(|p| p.is_file()).map(|p| (*f, p)))
    });
    let (name, path) = recorded.or_else(|| existing_file(&base)).ok_or("The rules file is gone. Run Tidy up again.")?;
    let text = std::fs::read_to_string(&path)
        .map_err(|e| format!("Unable to read {name}, so it was left unchanged: {e}"))?;
    let edited = edit_section(&text, &bullets(old), new_lines.as_deref())
        .ok_or_else(|| format!("The rule changed in {name} since the suggestion was made. Run Tidy up again."))?;
    crate::durable::write_atomic(&path, edited.as_bytes()).map_err(|e| format!("Unable to write {name}: {e}"))?;
    if let Some(lines) = new_lines {
        super::stamp_frontmatter(std::path::Path::new(&entry.path), &[("rule", serde_json::to_string(&lines.join("\n")).ok())])?;
    }
    Ok(())
}

/// Record on `path`'s note that it carries `from`'s rule (a Tidy merge).
pub(crate) fn carry(path: &std::path::Path, from: &MemoryEntry) -> Result<(), String> {
    super::stamp_frontmatter(path, &[
        ("promotedTo", from.promoted_to.clone()),
        ("rule", from.rule.as_ref().and_then(|r| serde_json::to_string(r).ok())),
    ])
}

/// The same rule, however its bullets are spelled.
pub(crate) fn same_rule(a: &str, b: &str) -> bool {
    bullets(a) == bullets(b)
}

/// A rule's text as Tidy may suggest it: the same limits as Make it a rule.
pub(crate) fn valid_rule(rule: &str) -> bool {
    check_rule(rule).is_ok()
}

#[tauri::command]
pub async fn memory_promote(workspace_root: String, memory_id: String, rule: String) -> Result<MemoryEntry, String> {
    crate::blocking::run(move || promote(&workspace_root, &memory_id, &rule)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_section_goes_under_the_title_and_grows_in_place() {
        let text = "# Klide\n\nIntro.\n\n## Build\n\nnpm run\n";
        let once = insert(text, &["- Use pnpm.".into()]);
        assert!(once.starts_with("# Klide\n\n## Rules kept in Klide Foundations\n"));
        assert!(once.contains("- Use pnpm.\n\nIntro.\n\n## Build"), "{once}");
        let twice = insert(&once, &["- Never touch prod.".into()]);
        assert!(twice.contains("- Use pnpm.\n- Never touch prod.\n\nIntro."), "{twice}");
        assert_eq!(twice.matches(SECTION).count(), 1);
        assert!(insert("", &["- A.".into()]).starts_with("# Project rules\n\n## Rules kept"));
        // The person's own blank lines and code are left as they were.
        let code = "# T\n\n```\na\n\n\n\nb\n```\n";
        assert!(insert(code, &["- A.".into()]).contains("a\n\n\n\nb"));
        assert_eq!(insert("# T\n", &["- A.".into()]).matches("\n\n\n").count(), 0);
    }

    #[test]
    fn a_rule_is_active_while_all_its_lines_are_in_the_file() {
        let text = format!("# X\n\n{SECTION}\n\n- Use pnpm.\n  - Never touch prod.  \n\n## Build\n\n- Run tests.\n");
        assert!(is_active(&text, "Use pnpm.\n- Never touch prod."));
        assert!(!is_active(&text, "Run tests."), "outside Klide's section");
        assert!(!is_active("- Use pnpm.\n", "Use pnpm."), "no section, no rule");
        assert!(!is_active(&text, "   "));
        assert!(check_rule("# heading").is_err());
        assert!(check_rule("a\nb\nc\nd\ne\nf").is_err());
    }

    #[test]
    fn promoting_writes_the_file_once_and_marks_the_note() {
        let dir = std::env::temp_dir().join(format!("klide-rules-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("CLAUDE.md"), "# Project\n\nNotes.\n").unwrap();
        let root = dir.to_string_lossy().to_string();
        let note = super::super::write_memory(
            root.clone(),
            serde_json::from_value(serde_json::json!({"title": "Package manager", "kind": "decision", "notes": "We use pnpm."})).unwrap(),
        )
        .unwrap();
        let promoted = promote(&root, &note.id, "Use pnpm, never npm.").unwrap();
        assert_eq!(promoted.promoted_to.as_deref(), Some("CLAUDE.md"), "the file Klide already reads");
        assert!(promoted.rule_active);
        promote(&root, &note.id, "Use pnpm, never npm.").unwrap();
        let file = std::fs::read_to_string(dir.join("CLAUDE.md")).unwrap();
        assert_eq!(file.matches("- Use pnpm, never npm.").count(), 1, "{file}");
        assert!(!dir.join("AGENTS.md").exists());
        // Deleting the line from the file retires the rule.
        std::fs::write(dir.join("CLAUDE.md"), "# Project\n").unwrap();
        let listed = super::super::list_memory(root.clone(), None).unwrap();
        assert!(!listed[0].rule_active && listed[0].rule.is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_rule_is_reworded_or_removed_inside_the_section_only() {
        let text = format!("# T\n\n{SECTION}\n\n{INTRO}\n\n- Use pnpm.\n- Never touch prod.\n\n## Mine\n\n- Use pnpm.\n");
        let old = bullets("Use pnpm.");
        let new = bullets("Use bun.");
        let edited = edit_section(&text, &old, Some(&new)).unwrap();
        assert!(edited.contains("- Use bun.\n- Never touch prod.\n\n## Mine\n\n- Use pnpm.\n"), "{edited}");
        let removed = edit_section(&text, &old, None).unwrap();
        assert!(removed.contains(&format!("{INTRO}\n\n- Never touch prod.")) && removed.ends_with("## Mine\n\n- Use pnpm.\n"), "{removed}");
        assert!(edit_section(&text, &bullets("Run tests."), None).is_none(), "gone from the section");
        assert!(edit_section("# T\n- Use pnpm.\n", &old, None).is_none(), "no section");
        let split = format!("# T\n\n{SECTION}\n\n- A.\n- B.\n- A.\n");
        assert!(edit_section(&split, &bullets("A."), None).is_none(), "found twice: ambiguous");
        assert!(edit_section(&split, &bullets("A.\nX."), None).is_none(), "not contiguous");
        assert!(edit_section(&split, &bullets("B.\nA."), None).is_some());
    }
}
