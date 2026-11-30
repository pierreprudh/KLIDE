//! Every Stored conversation in one `.zip` a person can keep, move or read.
//!
//! The archive is built from the conversation index itself (SQLite, read
//! through `conversation_store::load`), not from what the renderer happens to
//! hold, so nothing the rail hides is left out. Inside one dated folder:
//!
//! - `conversations.json` — the index exactly as `conversations_load` returns
//!   it (metadata + messages), the copy a later import reads;
//! - `markdown/<project>/<date> <title>.md` — one readable file per
//!   conversation: who said what, when, and which tools ran (results are left
//!   to the Run transcripts — they are the bulk and rarely worth reading);
//! - `README.md` — what the two are.
//!
//! The file is written beside its destination and renamed into place, so a
//! failed export never leaves a half-written archive under the chosen name.

use serde_json::Value;
use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportSummary {
    pub conversations: usize,
    /// Rows the index could not decode; left out, as the rail leaves them out.
    pub skipped: usize,
    pub bytes: u64,
}

fn local_time(ms: i64, format: &str) -> Option<String> {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|t| t.with_timezone(&chrono::Local).format(format).to_string())
}

fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.trim().is_empty())
}

/// A file-name-safe piece: letters, digits, `-` and `_`, at most `max` chars.
fn slug(s: &str, max: usize) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if c.is_alphanumeric() || c == '-' || c == '_' {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
        if out.chars().count() >= max {
            break;
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() { "untitled".into() } else { out }
}

fn started_at(c: &Value) -> Option<i64> {
    c.get("createdAt").and_then(Value::as_i64).or_else(|| {
        c.get("msgs")?
            .as_array()?
            .iter()
            .find_map(|m| m.get("ts").and_then(Value::as_i64))
    }).or_else(|| c.get("updatedAt").and_then(Value::as_i64))
}

fn title(c: &Value) -> &str {
    text(c, "title").unwrap_or("Untitled conversation")
}

/// One conversation as a Markdown page.
fn markdown(c: &Value) -> String {
    let mut out = format!("# {}\n\n", title(c).trim());
    let started = started_at(c).and_then(|ms| local_time(ms, "%Y-%m-%d %H:%M"));
    let agent = match (text(c, "provider"), text(c, "model")) {
        (Some(p), Some(m)) => Some(format!("{p} · {m}")),
        (p, m) => p.or(m).map(str::to_string),
    };
    for (label, value) in [
        ("Started", started),
        ("Agent", agent),
        ("Folder", text(c, "cwd").map(str::to_string)),
        ("Branch", text(c, "branch").map(str::to_string)),
        ("Id", text(c, "id").map(str::to_string)),
    ] {
        if let Some(value) = value {
            out.push_str(&format!("- **{label}:** {value}\n"));
        }
    }
    out.push_str("\n---\n");
    let msgs = c.get("msgs").and_then(Value::as_array).cloned().unwrap_or_default();
    for m in &msgs {
        let when = m
            .get("ts")
            .and_then(Value::as_i64)
            .and_then(|ms| local_time(ms, "%Y-%m-%d %H:%M"))
            .map(|t| format!(" · {t}"))
            .unwrap_or_default();
        let content = text(m, "content").unwrap_or("").trim();
        match m.get("role").and_then(Value::as_str) {
            Some("user") => {
                let names: Vec<&str> = m
                    .get("attachments")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(|x| text(x, "name")).collect())
                    .unwrap_or_default();
                if content.is_empty() && names.is_empty() {
                    continue; // a wake turn: nobody spoke
                }
                out.push_str(&format!("\n### You{when}\n\n"));
                if !content.is_empty() {
                    out.push_str(content);
                    out.push('\n');
                }
                if !names.is_empty() {
                    out.push_str(&format!("\n_Attached: {}_\n", names.join(", ")));
                }
            }
            Some("assistant") => {
                let tools: BTreeSet<&str> = m
                    .get("toolCalls")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(|t| text(t, "name")).collect())
                    .unwrap_or_default();
                if content.is_empty() && tools.is_empty() {
                    continue;
                }
                let who = text(m, "model").map(|m| format!("Assistant ({m})"));
                out.push_str(&format!("\n### {}{when}\n\n", who.as_deref().unwrap_or("Assistant")));
                if !content.is_empty() {
                    out.push_str(content);
                    out.push('\n');
                }
                if !tools.is_empty() {
                    let list: Vec<String> = tools.iter().map(|t| format!("`{t}`")).collect();
                    out.push_str(&format!("\n_Tools: {}_\n", list.join(", ")));
                }
            }
            Some("system") if m.get("steering").is_none() && !content.is_empty() => {
                out.push('\n');
                for line in content.lines() {
                    out.push_str(&format!("> {line}\n"));
                }
            }
            _ => {} // tool results stay in the Run transcript
        }
    }
    out
}

const README: &str = "# Klide conversations\n\n\
- `conversations.json` — every conversation as Klide stores it (metadata and messages). Keep this one to restore or import later.\n\
- `markdown/` — one readable page per conversation, grouped by project folder. Tool results are left out; each page lists which tools ran.\n\n\
Full Run transcripts (every tool call and result) stay in Klide's runs folder and are not part of this archive.\n";

/// Write the archive for `conversations` (as `load` returns them) to `dest`.
fn write_archive(conversations: &[Value], dest: &Path, day: &str) -> Result<u64, String> {
    let root = format!("klide-conversations-{day}");
    let partial = dest.with_extension("zip.partial");
    let result = (|| -> Result<(), String> {
        let file = std::fs::File::create(&partial)
            .map_err(|e| format!("Unable to create {}: {e}", partial.display()))?;
        let mut zip = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        let mut put = |name: String, body: &[u8]| -> Result<(), String> {
            zip.start_file(name, options).map_err(|e| e.to_string())?;
            zip.write_all(body).map_err(|e| e.to_string())
        };
        put(format!("{root}/README.md"), README.as_bytes())?;
        let json = serde_json::to_vec_pretty(conversations).map_err(|e| e.to_string())?;
        put(format!("{root}/conversations.json"), &json)?;
        let mut used = BTreeSet::new();
        for c in conversations {
            let project = text(c, "cwd")
                .and_then(|p| Path::new(p).file_name())
                .map(|n| slug(&n.to_string_lossy(), 60))
                .unwrap_or_else(|| "no-project".into());
            let day = started_at(c)
                .and_then(|ms| local_time(ms, "%Y-%m-%d"))
                .unwrap_or_else(|| "undated".into());
            let base = format!("{root}/markdown/{project}/{day} {}", slug(title(c), 60));
            // Two threads with one title on one day keep both pages — compared
            // without case, since macOS and Windows unzip "Hello" over "hello".
            let mut name = format!("{base}.md");
            let mut n = 2;
            while !used.insert(name.to_lowercase()) {
                name = format!("{base} ({n}).md");
                n += 1;
            }
            put(name, markdown(c).as_bytes())?;
        }
        let file = zip.finish().map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&partial);
        return Err(e);
    }
    std::fs::rename(&partial, dest).map_err(|e| {
        let _ = std::fs::remove_file(&partial);
        format!("Unable to save {}: {e}", dest.display())
    })?;
    std::fs::metadata(dest).map(|m| m.len()).map_err(|e| e.to_string())
}

fn export(store_dir: &Path, dest: &Path) -> Result<ExportSummary, String> {
    if dest.extension().and_then(|e| e.to_str()) != Some("zip") {
        return Err("The export must be saved as a .zip file".into());
    }
    let loaded = crate::conversation_store::load(store_dir)?;
    let conversations: Vec<Value> = serde_json::from_str(&loaded.json).map_err(|e| e.to_string())?;
    let day = chrono::Local::now().format("%Y-%m-%d").to_string();
    let bytes = write_archive(&conversations, dest, &day)?;
    Ok(ExportSummary { conversations: conversations.len(), skipped: loaded.skipped, bytes })
}

#[tauri::command]
pub async fn conversations_export(app: tauri::AppHandle, path: String) -> Result<ExportSummary, String> {
    crate::blocking::run(move || {
        export(&crate::conversation_store::conversations_dir(&app)?, &PathBuf::from(path))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::conversation_store::{write, ConversationRecord};
    use std::io::Read;

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("klide-export-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn entries(zip_path: &Path) -> BTreeMap<String, String> {
        let mut archive = zip::ZipArchive::new(std::fs::File::open(zip_path).unwrap()).unwrap();
        (0..archive.len())
            .map(|i| {
                let mut f = archive.by_index(i).unwrap();
                let mut s = String::new();
                f.read_to_string(&mut s).unwrap();
                (f.name().unwrap().to_string(), s)
            })
            .collect()
    }
    use std::collections::BTreeMap;

    #[test]
    fn every_conversation_lands_as_json_and_a_readable_page() {
        let store = temp("store");
        let out = temp("out").join("all.zip");
        let convo = |id: &str, title: &str, cwd: &str| ConversationRecord {
            id: id.into(),
            json: serde_json::json!({
                "id": id, "title": title, "updatedAt": 1_795_000_000_000i64,
                "createdAt": 1_795_000_000_000i64, "cwd": cwd, "provider": "anthropic",
                "model": "claude", "msgs": [
                    {"role": "user", "content": "Fix the build", "ts": 1_795_000_000_000i64},
                    {"role": "user", "content": "", "wake": true},
                    {"role": "assistant", "content": "Done.", "model": "claude",
                     "toolCalls": [{"id": "t1", "name": "read_file", "args": {}}]},
                    {"role": "tool", "toolName": "read_file", "content": "SECRET FILE BODY"},
                    {"role": "system", "content": "Run failed: boom"}
                ]
            })
            .to_string(),
        };
        write(
            &store,
            &[
                convo("a", "Fix the build", "/Users/x/KIDE"),
                convo("b", "Fix the build", "/Users/x/KIDE"),
                convo("c", "Notes / ideas?", ""),
                convo("d", "fix the build", "/Users/x/KIDE"),
            ],
            &[],
        )
        .unwrap();

        let summary = export(&store, &out).unwrap();
        assert_eq!(summary.conversations, 4);
        assert!(summary.bytes > 0);
        assert!(!out.with_extension("zip.partial").exists());

        let files = entries(&out);
        let names: Vec<&str> = files.keys().map(String::as_str).collect();
        let root = names[0].split('/').next().unwrap();
        assert!(root.starts_with("klide-conversations-"));
        let json: Vec<Value> = serde_json::from_str(&files[&format!("{root}/conversations.json")]).unwrap();
        assert_eq!(json.len(), 4);
        assert_eq!(json[0]["msgs"].as_array().unwrap().len(), 5, "the JSON keeps every message");

        let pages: Vec<&str> = names.iter().copied().filter(|n| n.ends_with(".md") && n.contains("/markdown/")).collect();
        assert_eq!(pages.len(), 4);
        let lower: BTreeSet<String> = pages.iter().map(|n| n.to_lowercase()).collect();
        assert_eq!(lower.len(), 4, "no two pages differ only by case");
        assert!(pages.iter().any(|n| n.contains("/markdown/KIDE/") && n.ends_with("Fix-the-build.md")));
        assert!(pages.iter().any(|n| n.ends_with("Fix-the-build (2).md")), "same title, same day: both kept");
        assert!(pages.iter().any(|n| n.contains("/markdown/no-project/") && n.ends_with("Notes-ideas.md")));

        let page = &files[*pages.iter().find(|n| n.contains("/KIDE/")).unwrap()];
        assert!(page.starts_with("# Fix the build\n"));
        assert!(page.contains("- **Agent:** anthropic · claude"));
        assert!(page.contains("### You") && page.contains("Fix the build"));
        assert!(page.contains("### Assistant (claude)") && page.contains("_Tools: `read_file`_"));
        assert!(page.contains("> Run failed: boom"));
        assert!(!page.contains("SECRET FILE BODY"), "tool results stay in the transcript");
        assert_eq!(page.matches("### You").count(), 1, "a wake turn is not a message");
    }

    #[test]
    fn only_a_zip_is_written_and_a_failure_leaves_nothing_behind() {
        let store = temp("store-fail");
        write(&store, &[], &[]).unwrap();
        assert!(export(&store, &temp("out-fail").join("all.txt")).is_err());
        let missing = temp("out-missing").join("no/such/dir/all.zip");
        assert!(export(&store, &missing).is_err());
        assert!(!missing.with_extension("zip.partial").exists());
    }

    #[test]
    fn slugs_are_file_safe_and_never_empty() {
        assert_eq!(slug("Notes / ideas?", 60), "Notes-ideas");
        assert_eq!(slug("../../etc", 60), "etc");
        assert_eq!(slug("???", 60), "untitled");
        assert_eq!(slug("été café", 60), "été-café");
    }
}
