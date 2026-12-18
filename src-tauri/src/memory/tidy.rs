//! Tidy memory: suggestions to merge duplicate notes and retire stale ones.
//!
//! Nothing here changes memory on its own. `memory_tidy` returns suggestions;
//! the person reviews each one and `memory_tidy_apply` carries out only what
//! they accepted. Retired and merged-away notes are demoted (`stale` /
//! `superseded`), never deleted, so they stay inspectable as evidence.
//!
//! Two sources of suggestions:
//! - a check that needs no model: a note whose every listed file is gone;
//! - one tool-less call to the model the person chose, over the active notes.

use super::{
    demote, list_workspace_memory, write_memory, MemoryEntry, MemoryInput, MemoryReviewState,
};
use crate::workspace::Workspace;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use std::time::Duration;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum TidySuggestion {
    /// Several notes say the same thing: replace them with one.
    #[serde(rename_all = "camelCase")]
    Merge { ids: Vec<String>, title: String, notes: String, why: String },
    /// A note is outdated or contradicted: hide it from recall.
    #[serde(rename_all = "camelCase")]
    Retire { id: String, why: String },
    /// A note that is a rule in the rules file says something a newer note
    /// changed: reword the rule's lines.
    #[serde(rename_all = "camelCase")]
    UpdateRule { id: String, rule: String, why: String },
    /// A rule note is outdated: take its lines out of the rules file. The
    /// note stays and is recalled again when relevant.
    #[serde(rename_all = "camelCase")]
    RemoveRule { id: String, why: String },
}

impl TidySuggestion {
    /// The notes a suggestion is about.
    fn ids(&self) -> Vec<&str> {
        match self {
            Self::Merge { ids, .. } => ids.iter().map(String::as_str).collect(),
            Self::Retire { id, .. } | Self::UpdateRule { id, .. } | Self::RemoveRule { id, .. } => vec![id.as_str()],
        }
    }
}

/// A rule note is never retired behind the person's back: hiding the note
/// would leave its lines in the rules file with nothing behind them. Tidy
/// offers to remove the rule instead.
fn retire_or_remove_rule(entry: &MemoryEntry, why: String) -> TidySuggestion {
    if entry.rule_active {
        TidySuggestion::RemoveRule { id: entry.id.clone(), why }
    } else {
        TidySuggestion::Retire { id: entry.id.clone(), why }
    }
}

const MAX_NOTES: usize = 60;
const MAX_PROMPT_CHARS: usize = 30_000;
const NOTE_CHARS: usize = 600;
const MAX_SUGGESTIONS: usize = 12;
const TIDY_TIMEOUT: Duration = Duration::from_secs(180);

const SYSTEM_PROMPT: &str = "You tidy a software project's memory: short notes an AI coding assistant \
keeps about the project. You only suggest; a person reviews every suggestion. Reply with JSON only.";

/// Notes recall still returns: reviewed, and not claimed by another note's
/// `supersedes` pointer (the store is hand-editable).
fn active(entries: Vec<MemoryEntry>) -> Vec<MemoryEntry> {
    let claimed: BTreeSet<String> = entries.iter().filter_map(|e| e.supersedes.clone()).collect();
    entries
        .into_iter()
        .filter(|e| e.review_state == MemoryReviewState::Reviewed && !claimed.contains(&e.id))
        .collect()
}

fn text_of(entry: &MemoryEntry) -> String {
    let mut parts = vec![entry.goal.trim().to_string()];
    parts.extend(entry.decisions.iter().map(|d| d.trim().to_string()));
    parts.push(entry.notes.trim().to_string());
    let text = parts.into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" · ");
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() > NOTE_CHARS {
        format!("{}…", text.chars().take(NOTE_CHARS).collect::<String>())
    } else {
        text
    }
}

/// A workspace-relative path a note can name: not absolute, no `..`.
fn plain_relative(file: &str) -> bool {
    let path = std::path::Path::new(file);
    !file.is_empty()
        && !path.is_absolute()
        && !file.starts_with('\\')
        && !file.contains(':')
        && path.components().all(|part| matches!(part, std::path::Component::Normal(_) | std::path::Component::CurDir))
}

/// Notes whose every listed file is gone from the checkout. A note naming a
/// path that could leave the workspace is skipped, not judged; existence goes
/// through `Workspace::resolve_existing`, so a symlink out counts as absent
/// rather than as the file being there.
fn gone_files(entries: &[MemoryEntry], workspaces: &[&Workspace]) -> Vec<TidySuggestion> {
    entries
        .iter()
        .filter(|e| !e.files_touched.is_empty())
        .filter(|e| e.files_touched.iter().all(|file| plain_relative(file)))
        .filter(|e| {
            e.files_touched
                .iter()
                .all(|file| workspaces.iter().all(|ws| ws.resolve_existing(file).is_err()))
        })
        .map(|e| {
            retire_or_remove_rule(e, format!(
                "Every file it is about is gone: {}.",
                e.files_touched.iter().take(4).cloned().collect::<Vec<_>>().join(", ")
            ))
        })
        .collect()
}

fn prompt(entries: &[MemoryEntry]) -> String {
    let mut list = String::new();
    for entry in entries.iter().take(MAX_NOTES) {
        let mut block = format!(
            "- id: {}\n  date: {}  kind: {}\n  title: {}\n  text: {}\n",
            entry.id,
            entry.date_iso.get(..10).unwrap_or(&entry.date_iso),
            entry.kind.as_str(),
            entry.title.trim(),
            text_of(entry),
        );
        if let (true, Some(rule)) = (entry.rule_active, entry.rule.as_deref()) {
            block.push_str(&format!(
                "  RULE in {} (every agent follows it): {}\n",
                entry.promoted_to.as_deref().unwrap_or("the rules file"),
                rule.split_whitespace().collect::<Vec<_>>().join(" ")
            ));
        }
        if list.len() + block.len() > MAX_PROMPT_CHARS {
            break;
        }
        list.push_str(&block);
    }
    format!(
        "Here are the project's memory notes, newest first:\n\n{list}\n\
Find two things:\n\
1. Notes that say the same thing. Suggest ONE merged note that keeps every useful detail.\n\
2. Notes that are outdated or contradicted by a newer note. Suggest retiring the older one.\n\
3. Notes marked RULE whose rule a NEWER note contradicts or changes. Suggest new rule text \
(one to five short imperative lines) or removing the rule. Never merge two RULE notes.\n\
Only suggest what the notes themselves show. A few sure suggestions beat many guesses; \
when nothing needs tidying, return empty lists.\n\n\
Reply with this JSON and nothing else:\n\
{{\"merge\":[{{\"ids\":[\"<id>\",\"<id>\"],\"title\":\"<short title>\",\"notes\":\"<merged note>\",\"why\":\"<one sentence>\"}}],\
\"retire\":[{{\"id\":\"<id>\",\"why\":\"<one sentence: what replaced or contradicts it>\"}}],\
\"rules\":[{{\"id\":\"<id of a RULE note>\",\"action\":\"update\" or \"remove\",\"rule\":\"<new rule text, for update>\",\"why\":\"<one sentence: which newer note changes it>\"}}]}}"
    )
}

fn str_field(value: &serde_json::Value, key: &str) -> String {
    value.get(key).and_then(|v| v.as_str()).unwrap_or("").trim().to_string()
}

/// The model's reply, held to the notes that exist. Anything malformed,
/// unknown or oversized is dropped rather than repaired.
fn parse_reply(reply: &str, known: &HashMap<&str, &MemoryEntry>) -> Vec<TidySuggestion> {
    let without_think = match reply.rfind("</think>") {
        Some(end) => &reply[end + "</think>".len()..],
        None => reply,
    };
    let (Some(start), Some(end)) = (without_think.find('{'), without_think.rfind('}')) else {
        return Vec::new();
    };
    let Ok(plan) = serde_json::from_str::<serde_json::Value>(&without_think[start..=end.max(start)]) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut merged: BTreeSet<String> = BTreeSet::new();
    for item in plan.get("merge").and_then(|v| v.as_array()).into_iter().flatten() {
        let mut ids: Vec<String> = Vec::new();
        for id in item.get("ids").and_then(|v| v.as_array()).into_iter().flatten().filter_map(|v| v.as_str()) {
            if known.contains_key(id) && !merged.contains(id) && !ids.iter().any(|seen| seen == id) {
                ids.push(id.to_string());
            }
        }
        let (title, notes, why) = (str_field(item, "title"), str_field(item, "notes"), str_field(item, "why"));
        if ids.len() < 2 || title.is_empty() || notes.is_empty() || title.chars().count() > 120 || notes.chars().count() > 4000 {
            continue;
        }
        // One note can carry one rule: two rules never fold into one note.
        if ids.iter().filter(|id| known[id.as_str()].rule_active).count() > 1 {
            continue;
        }
        merged.extend(ids.iter().cloned());
        out.push(TidySuggestion::Merge { ids, title, notes, why: why.chars().take(400).collect() });
    }
    for item in plan.get("retire").and_then(|v| v.as_array()).into_iter().flatten() {
        let id = str_field(item, "id");
        if !known.contains_key(id.as_str()) || merged.contains(&id) {
            continue;
        }
        merged.insert(id.clone());
        out.push(retire_or_remove_rule(known[id.as_str()], str_field(item, "why").chars().take(400).collect()));
    }
    for item in plan.get("rules").and_then(|v| v.as_array()).into_iter().flatten() {
        let id = str_field(item, "id");
        let Some(entry) = known.get(id.as_str()).filter(|e| e.rule_active) else { continue };
        if merged.contains(&id) {
            continue;
        }
        let mut why: String = str_field(item, "why").chars().take(400).collect();
        if why.is_empty() {
            why = "A newer note changes this rule.".into();
        }
        let suggestion = match str_field(item, "action").as_str() {
            "remove" => TidySuggestion::RemoveRule { id: id.clone(), why },
            "update" => {
                let rule = str_field(item, "rule");
                let same = entry.rule.as_deref().is_some_and(|old| super::rules::same_rule(old, &rule));
                if same || !super::rules::valid_rule(&rule) {
                    continue;
                }
                TidySuggestion::UpdateRule { id: id.clone(), rule, why }
            }
            _ => continue,
        };
        merged.insert(id);
        out.push(suggestion);
    }
    out
}

/// Gone-file retirements first (certain), then the model's, without repeats.
fn combine(mut certain: Vec<TidySuggestion>, model: Vec<TidySuggestion>) -> Vec<TidySuggestion> {
    let retired: BTreeSet<String> = certain.iter().flat_map(|s| s.ids()).map(str::to_string).collect();
    for suggestion in model {
        let overlaps = suggestion.ids().iter().any(|id| retired.contains(*id));
        if !overlaps {
            certain.push(suggestion);
        }
    }
    certain.truncate(MAX_SUGGESTIONS);
    certain
}

async fn ask_model(provider: &str, model: &str, root: &str, entries: &[MemoryEntry]) -> Result<String, String> {
    let turn = crate::providers::ProviderTurn {
        provider: provider.to_string(),
        model: model.to_string(),
        allowed_models: Vec::new(),
        messages: vec![
            serde_json::json!({ "role": "system", "content": SYSTEM_PROMPT }),
            serde_json::json!({ "role": "user", "content": prompt(entries) }),
        ],
        tools: None,
        workspace_root: Some(root.to_string()),
        run_id: None,
        delegate_session: None,
        allowed_commands: Vec::new(),
        native_permission_mode: None,
        mcp: None,
        num_ctx: None,
        // Room for a reasoning model to think before it answers.
        num_predict: Some(8192),
        reflection_level: None,
        cache_hour: false,
    };
    let sink = tauri::ipc::Channel::new(|_| Ok(()));
    match tokio::time::timeout(TIDY_TIMEOUT, crate::providers::dispatch(turn, &sink)).await {
        Ok(Ok(response)) => Ok(response.content),
        Ok(Err(error)) => Err(format!("{provider}/{model} could not tidy: {error}")),
        Err(_) => Err(format!("{provider}/{model} took longer than {}s.", TIDY_TIMEOUT.as_secs())),
    }
}

/// Suggestions for the workspace's memory. Reads only; changes nothing.
#[tauri::command]
pub async fn memory_tidy(workspace_root: String, provider: String, model: String) -> Result<Vec<TidySuggestion>, String> {
    let root = workspace_root.clone();
    let (entries, certain) = crate::blocking::run(move || {
        let base = Workspace::new(&root)?;
        let owner = super::resolve_memory_workspace(&base);
        let mut entries = active(list_workspace_memory(&base, 500)?);
        // Which notes are rules lives in this checkout's rules file.
        super::rules::mark_active(&base, &mut entries);
        let workspaces: Vec<&Workspace> = std::iter::once(&base).chain(owner.as_ref()).collect();
        let certain = gone_files(&entries, &workspaces);
        Ok((entries, certain))
    })
    .await?;
    if entries.len() < 2 {
        return Ok(certain);
    }
    let reply = ask_model(&provider, &model, &workspace_root, &entries).await?;
    let known: HashMap<&str, &MemoryEntry> = entries.iter().map(|e| (e.id.as_str(), e)).collect();
    Ok(combine(certain, parse_reply(&reply, &known)))
}

fn apply(workspace_root: String, suggestion: TidySuggestion) -> Result<Option<MemoryEntry>, String> {
    let base = Workspace::new(&workspace_root)?;
    let mut entries = active(list_workspace_memory(&base, 500)?);
    super::rules::mark_active(&base, &mut entries);
    let find = |id: &str| {
        entries
            .iter()
            .find(|e| e.id == id)
            .ok_or_else(|| "That note changed since the suggestion was made. Run Tidy up again.".to_string())
    };
    match suggestion {
        TidySuggestion::Retire { id, .. } => {
            let entry = find(&id)?;
            if entry.rule_active {
                return Err("This note is a rule now. Run Tidy up again to remove the rule instead.".into());
            }
            demote(std::path::Path::new(&entry.path), MemoryReviewState::Stale)?;
            Ok(None)
        }
        TidySuggestion::UpdateRule { id, rule, .. } => {
            super::rules::change(&workspace_root, find(&id)?, &entries, Some(&rule))?;
            Ok(None)
        }
        TidySuggestion::RemoveRule { id, .. } => {
            super::rules::change(&workspace_root, find(&id)?, &entries, None)?;
            Ok(None)
        }
        TidySuggestion::Merge { ids, title, notes, .. } => {
            if ids.len() < 2 || title.trim().is_empty() || notes.trim().is_empty() {
                return Err("A merge needs two notes, a title and the merged text.".into());
            }
            let sources = ids.iter().map(|id| find(id)).collect::<Result<Vec<_>, _>>()?;
            let rules: Vec<&MemoryEntry> = sources.iter().copied().filter(|e| e.rule_active).collect();
            if rules.len() > 1 {
                return Err("Two of these notes are rules; one note can carry one rule.".into());
            }
            let carried = rules.first().copied();
            let union = |pick: &dyn Fn(&MemoryEntry) -> &Vec<String>| {
                let mut seen = BTreeSet::new();
                sources.iter().flat_map(|e| pick(e).iter()).filter(|v| seen.insert((*v).clone())).cloned().collect::<Vec<_>>()
            };
            let mut refs = Vec::new();
            for entry in &sources {
                for r in &entry.source_refs {
                    if !refs.contains(r) {
                        refs.push(r.clone());
                    }
                }
            }
            let merged = write_memory(workspace_root, MemoryInput {
                title: title.trim().to_string(),
                kind: sources[0].kind,
                tags: union(&|e| &e.tags),
                source_refs: refs,
                // With a rule to carry, `supersedes` is stamped only once the
                // rule is: no source is hidden before the new note holds it.
                supersedes: carried.is_none().then(|| sources[0].id.clone()),
                goal: String::new(),
                plan: Vec::new(),
                decisions: Vec::new(),
                files_touched: union(&|e| &e.files_touched),
                next_steps: Vec::new(),
                notes: format!(
                    "{}\n\nMerged from: {}",
                    notes.trim(),
                    sources.iter().map(|e| e.id.as_str()).collect::<Vec<_>>().join(", ")
                ),
                run_id: None,
                provider: None,
                model: None,
                mode: None,
                status: None,
            })?;
            // The merged note takes over the rule its source was, so the
            // rule's lines keep a note behind them and are not recalled
            // twice. It holds the rule before any source is hidden.
            let mut merged = merged;
            if let Some(source) = carried {
                let path = std::path::Path::new(&merged.path);
                super::rules::carry(path, source)?;
                super::stamp_frontmatter(path, &[("supersedes", Some(sources[0].id.clone()))])?;
                demote(std::path::Path::new(&sources[0].path), MemoryReviewState::Superseded)?;
                merged.rule = source.rule.clone();
                merged.promoted_to = source.promoted_to.clone();
                merged.rule_active = true;
                merged.supersedes = Some(sources[0].id.clone());
            }
            // The first source is demoted by `supersedes`; the rest here.
            for entry in &sources[1..] {
                demote(std::path::Path::new(&entry.path), MemoryReviewState::Superseded)?;
            }
            Ok(Some(merged))
        }
    }
}

/// Carry out one suggestion the person accepted (possibly edited).
#[tauri::command]
pub async fn memory_tidy_apply(workspace_root: String, suggestion: TidySuggestion) -> Result<Option<MemoryEntry>, String> {
    crate::blocking::run(move || apply(workspace_root, suggestion)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::MemoryKind;

    fn scratch(name: &str) -> std::path::PathBuf {
        let base = std::env::temp_dir().join(format!("klide-tidy-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join(".klide/memory")).unwrap();
        base
    }

    fn note(root: &std::path::Path, title: &str, notes: &str, files: &[&str]) -> MemoryEntry {
        write_memory(root.to_string_lossy().into(), MemoryInput {
            title: title.into(),
            kind: MemoryKind::Decision,
            tags: vec![title.to_lowercase()],
            source_refs: Vec::new(),
            supersedes: None,
            goal: String::new(),
            plan: Vec::new(),
            decisions: Vec::new(),
            files_touched: files.iter().map(|f| f.to_string()).collect(),
            next_steps: Vec::new(),
            notes: notes.into(),
            run_id: None,
            provider: None,
            model: None,
            mode: None,
            status: None,
        })
        .unwrap()
    }

    #[test]
    fn the_reply_is_held_to_known_notes() {
        let root = scratch("parse");
        let a = note(&root, "Use pnpm", "Install with pnpm.", &[]);
        let b = note(&root, "Package manager", "pnpm, not npm.", &[]);
        let c = note(&root, "Old build", "Run make.", &[]);
        let entries = vec![a.clone(), b.clone(), c.clone()];
        let known: HashMap<&str, &MemoryEntry> = entries.iter().map(|e| (e.id.as_str(), e)).collect();
        let reply = format!(
            "<think>hmm {{}}</think>Sure:\n{{\"merge\":[{{\"ids\":[\"{a}\",\"{b}\",\"ghost\",\"{a}\"],\"title\":\"Use pnpm\",\"notes\":\"Install with pnpm, never npm.\",\"why\":\"Same rule twice.\"}},\
             {{\"ids\":[\"{c}\"],\"title\":\"x\",\"notes\":\"y\"}}],\
             \"retire\":[{{\"id\":\"{c}\",\"why\":\"Builds use cargo now.\"}},{{\"id\":\"{a}\",\"why\":\"already merged\"}},{{\"id\":\"ghost\",\"why\":\"\"}}]}}",
            a = a.id, b = b.id, c = c.id
        );
        let got = parse_reply(&reply, &known);
        assert_eq!(got, vec![
            TidySuggestion::Merge { ids: vec![a.id.clone(), b.id.clone()], title: "Use pnpm".into(), notes: "Install with pnpm, never npm.".into(), why: "Same rule twice.".into() },
            TidySuggestion::Retire { id: c.id.clone(), why: "Builds use cargo now.".into() },
        ]);
        assert!(parse_reply("no json here", &known).is_empty());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    #[cfg(unix)] // builds a symlink
    fn a_note_whose_files_are_all_gone_is_suggested_for_retirement() {
        let root = scratch("gone");
        std::fs::write(root.join("kept.rs"), "").unwrap();
        let gone = note(&root, "Old module", "About old.rs", &["src/old.rs", "src/older.rs"]);
        let partly = note(&root, "Kept module", "About kept.rs", &["kept.rs", "src/old.rs"]);
        let none = note(&root, "General", "No files", &[]);
        let escape = note(&root, "Escape", "Outside", &["../elsewhere.rs"]);
        let absolute = note(&root, "Absolute", "Outside", &["/etc/hosts"]);
        // A symlink that leaves the workspace is not "the file is still here".
        let outside = std::env::temp_dir().join(format!("klide-tidy-outside-{}", std::process::id()));
        std::fs::write(&outside, "").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link.rs")).unwrap();
        let linked = note(&root, "Linked", "Via a link", &["link.rs"]);
        let ws = Workspace::new(root.to_str().unwrap()).unwrap();
        let got = gone_files(&[gone.clone(), partly, none, escape, absolute, linked.clone()], &[&ws]);
        let _ = std::fs::remove_file(&outside);
        let ids: Vec<String> = got.iter().filter_map(|s| match s { TidySuggestion::Retire { id, .. } => Some(id.clone()), _ => None }).collect();
        assert_eq!(ids, vec![gone.id.clone(), linked.id.clone()]);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn applying_a_merge_writes_one_note_and_hides_its_sources() {
        let root = scratch("merge");
        let ws = root.to_string_lossy().to_string();
        let a = note(&root, "Use pnpm", "Install with pnpm.", &["package.json"]);
        let b = note(&root, "Package manager", "pnpm, not npm.", &["pnpm-lock.yaml"]);
        let merged = apply(ws.clone(), TidySuggestion::Merge {
            ids: vec![a.id.clone(), b.id.clone()],
            title: "Use pnpm".into(),
            notes: "Install with pnpm, never npm.".into(),
            why: String::new(),
        })
        .unwrap()
        .unwrap();
        assert_eq!(merged.files_touched, vec!["package.json".to_string(), "pnpm-lock.yaml".to_string()]);
        assert!(merged.notes.contains(&a.id) && merged.notes.contains(&b.id));
        let still = active(list_workspace_memory(&Workspace::new(&ws).unwrap(), 50).unwrap());
        assert_eq!(still.iter().map(|e| e.id.clone()).collect::<Vec<_>>(), vec![merged.id.clone()]);
        // Sources are demoted, not deleted.
        assert!(std::fs::read_to_string(&b.path).unwrap().contains("reviewState: superseded"));
        // A stale suggestion (its notes already merged) is refused.
        assert!(apply(ws, TidySuggestion::Retire { id: a.id, why: String::new() }).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn applying_a_retirement_marks_the_note_stale() {
        let root = scratch("retire");
        let ws = root.to_string_lossy().to_string();
        let a = note(&root, "Old build", "Run make.", &[]);
        assert!(apply(ws.clone(), TidySuggestion::Retire { id: a.id.clone(), why: String::new() }).unwrap().is_none());
        assert!(std::fs::read_to_string(&a.path).unwrap().contains("reviewState: stale"));
        assert!(active(list_workspace_memory(&Workspace::new(&ws).unwrap(), 50).unwrap()).is_empty());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn rule_notes_are_never_retired_and_their_rules_can_be_reworded() {
        let root = scratch("rules");
        let mut rule = note(&root, "Package manager", "We use pnpm.", &[]);
        rule.rule = Some("Use pnpm.".into());
        rule.rule_active = true;
        let mut rule2 = note(&root, "Prod", "Never touch prod.", &[]);
        rule2.rule = Some("Never touch prod.".into());
        rule2.rule_active = true;
        let plain = note(&root, "Bun", "We moved to bun.", &[]);
        let entries = vec![rule.clone(), rule2.clone(), plain.clone()];
        let known: HashMap<&str, &MemoryEntry> = entries.iter().map(|e| (e.id.as_str(), e)).collect();
        let reply = format!(
            "{{\"merge\":[{{\"ids\":[\"{r}\",\"{r2}\"],\"title\":\"t\",\"notes\":\"n\"}}],\
             \"retire\":[{{\"id\":\"{r2}\",\"why\":\"old\"}}],\
             \"rules\":[{{\"id\":\"{r}\",\"action\":\"update\",\"rule\":\"Use bun.\",\"why\":\"Moved to bun.\"}},\
             {{\"id\":\"{p}\",\"action\":\"remove\"}},{{\"id\":\"{r}\",\"action\":\"remove\"}}]}}",
            r = rule.id, r2 = rule2.id, p = plain.id
        );
        assert_eq!(parse_reply(&reply, &known), vec![
            TidySuggestion::RemoveRule { id: rule2.id.clone(), why: "old".into() },
            TidySuggestion::UpdateRule { id: rule.id.clone(), rule: "Use bun.".into(), why: "Moved to bun.".into() },
        ], "no merge of two rules, retire becomes remove, a plain note has no rule, one suggestion per note");
        let ws = Workspace::new(root.to_str().unwrap()).unwrap();
        let mut gone = rule.clone();
        gone.files_touched = vec!["src/gone.rs".into()];
        assert!(matches!(gone_files(&[gone], &[&ws])[..], [TidySuggestion::RemoveRule { .. }]));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn applying_rule_changes_edits_the_file_and_merges_carry_the_rule() {
        let root = scratch("rules-apply");
        let ws = root.to_string_lossy().to_string();
        std::fs::write(root.join("AGENTS.md"), "# P\n").unwrap();
        let rule = note(&root, "Package manager", "We use pnpm.", &[]);
        let other = note(&root, "Installing", "Install deps with pnpm install.", &[]);
        super::super::rules::promote(&ws, &rule.id, "Use pnpm.").unwrap();
        // Retiring a rule note directly is refused.
        assert!(apply(ws.clone(), TidySuggestion::Retire { id: rule.id.clone(), why: String::new() }).is_err());
        apply(ws.clone(), TidySuggestion::UpdateRule { id: rule.id.clone(), rule: "Use bun.".into(), why: String::new() }).unwrap();
        let file = std::fs::read_to_string(root.join("AGENTS.md")).unwrap();
        assert!(file.contains("- Use bun.") && !file.contains("- Use pnpm."), "{file}");
        // A merge with the rule note keeps the rule on the merged note.
        let merged = apply(ws.clone(), TidySuggestion::Merge {
            ids: vec![rule.id.clone(), other.id.clone()], title: "Bun".into(), notes: "We use bun.".into(), why: String::new(),
        }).unwrap().unwrap();
        assert_eq!(merged.rule.as_deref(), Some("- Use bun."), "stored as the bullet lines written");
        let listed = super::super::list_memory(ws.clone(), None).unwrap();
        let again = listed.iter().find(|e| e.id == merged.id).unwrap();
        assert!(again.rule_active && again.promoted_to.as_deref() == Some("AGENTS.md"));
        apply(ws.clone(), TidySuggestion::RemoveRule { id: merged.id.clone(), why: String::new() }).unwrap();
        assert!(!std::fs::read_to_string(root.join("AGENTS.md")).unwrap().contains("- Use bun."));
        let after = super::super::list_memory(ws, None).unwrap();
        assert!(!after.iter().find(|e| e.id == merged.id).unwrap().rule_active, "back to normal recall");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_rule_is_changed_in_the_file_it_was_written_to() {
        let root = scratch("rules-file");
        let ws = root.to_string_lossy().to_string();
        std::fs::write(root.join("CLAUDE.md"), "# C\n").unwrap();
        let rule = note(&root, "Package manager", "We use pnpm.", &[]);
        super::super::rules::promote(&ws, &rule.id, "Use pnpm.").unwrap();
        // An AGENTS.md appears later; the rule still lives in CLAUDE.md.
        std::fs::write(root.join("AGENTS.md"), "# A\n").unwrap();
        let mut entry = super::super::list_memory(ws.clone(), None).unwrap().into_iter().find(|e| e.id == rule.id).unwrap();
        entry.rule_active = true;
        // A rule that shares a line with another active rule is refused.
        let mut other = entry.clone();
        other.id = "other".into();
        other.rule = Some("Use pnpm.\nRun tests.".into());
        assert!(super::super::rules::change(&ws, &entry, &[other], None).is_err());
        super::super::rules::change(&ws, &entry, &[], None).unwrap();
        assert!(!std::fs::read_to_string(root.join("CLAUDE.md")).unwrap().contains("- Use pnpm."));
        assert_eq!(std::fs::read_to_string(root.join("AGENTS.md")).unwrap(), "# A\n");
        let _ = std::fs::remove_dir_all(root);
    }
}
