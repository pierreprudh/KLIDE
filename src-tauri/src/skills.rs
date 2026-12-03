// Skills — instruction bundles loaded from four well-known directories
// (workspace `.agents/skills` + `.klide/skills`, user `.agents/skills` +
// `.claude/skills`). We parse each `SKILL.md`'s frontmatter, group by
// provenance (author / GitHub repo owner), and shell out to `npx skills`
// for install/uninstall. The frontend toggles which are active and folds
// them into the system prompt.

use tokio::process::Command as TokioCommand;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SkillCommandResult {
    ok: bool,
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
}

/// One skill discovered on disk. Mirrors the shape the frontend builds
/// locally so the UI can drop these into the same Skill[] list.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileSystemSkill {
    id: String,
    name: String,
    description: String,
    instructions: String,
    /// Path to the SKILL.md, absolute. Display-only — the frontend
    /// hands it back to `uninstall_skill` by folder name.
    from_file: String,
    /// "workspace-agents" | "workspace-klide" | "home-agents" | "home-claude"
    source: String,
    /// Human-readable provenance label for grouping in the modal — e.g.
    /// "Vercel", "Matt Pocock", "Personal", "Workspace".
    group: String,
    /// What the person's "on" is remembered under. A workspace skill comes
    /// with the repository, so an agent or a clone can write it: its key is
    /// the SKILL.md's path plus a hash of its text, and turning a `deploy`
    /// skill on in one project neither turns on another project's `deploy`
    /// nor survives an edit to the file. A home skill is the person's own
    /// install and keeps its folder id.
    opt_in_key: String,
}

fn parse_skill_md(raw: &str, folder: &str) -> (String, String, String) {
    // Returns (name, description, instructions).
    let mut name = folder.to_string();
    let mut description = String::new();
    let mut instructions = raw.to_string();
    if let Some(stripped) = raw.strip_prefix("---\n") {
        if let Some(end) = stripped.find("\n---\n") {
            let frontmatter = &stripped[..end];
            for line in frontmatter.lines() {
                if let Some((k, v)) = line.split_once(':') {
                    let key = k.trim();
                    let value = v.trim();
                    if key == "name" {
                        name = value.to_string();
                    }
                    if key == "description" {
                        description = value.to_string();
                    }
                }
            }
            instructions = stripped[end + 5..].trim().to_string();
        }
    }
    (name, description, instructions)
}

/// Extract provenance metadata from a SKILL.md frontmatter. Returns
/// (author, repository) — both are best-effort and may be empty. We
/// support the flat `metadata:` block that `npx skills` packages use:
///
/// ```text
/// metadata:
///   author: vercel
///   version: "1.0.0"
/// ```
fn parse_skill_provenance(raw: &str) -> (String, String) {
    let Some(stripped) = raw.strip_prefix("---\n") else {
        return (String::new(), String::new());
    };
    let Some(end) = stripped.find("\n---\n") else {
        return (String::new(), String::new());
    };
    let frontmatter = &stripped[..end];
    let mut in_metadata = false;
    let mut author = String::new();
    let mut repository = String::new();
    for line in frontmatter.lines() {
        if line.starts_with("metadata:") {
            in_metadata = true;
            continue;
        }
        if in_metadata {
            // End of the metadata block when we hit a non-indented line.
            if !line.starts_with(' ') && !line.starts_with('\t') && !line.trim().is_empty() {
                in_metadata = false;
            } else if let Some((k, v)) = line.trim().split_once(':') {
                let key = k.trim();
                let value = v.trim().trim_matches('"');
                if key == "author" {
                    author = value.to_string();
                }
                if key == "repository" {
                    repository = value.to_string();
                }
            }
        }
    }
    (author, repository)
}

/// Map (source, author, repository) to a display group label for the
/// modal. The grouping is "where did this come from" — so install
/// paths, publisher, and self-authored all show up distinctly.
/// See [`FileSystemSkill::opt_in_key`].
fn skill_opt_in_key(source: &str, id: &str, skill_file: &std::path::Path, text: &str) -> String {
    use sha2::{Digest, Sha256};
    if !source.starts_with("workspace-") {
        return id.to_string();
    }
    let path = std::fs::canonicalize(skill_file).unwrap_or_else(|_| skill_file.to_path_buf());
    let hash: String = Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    format!("{}#{hash}", path.to_string_lossy())
}

fn skill_group_label(source: &str, author: &str, repository: &str) -> String {
    // Workspace folders always show as their own group, regardless of author.
    if source == "workspace-agents" {
        return "Workspace".to_string();
    }
    if source == "workspace-klide" {
        return "Workspace (auto-generated)".to_string();
    }

    // Author takes precedence — it's the most reliable signal.
    let a = author.to_lowercase();
    if !a.is_empty() {
        match a.as_str() {
            "vercel" => return "Vercel".to_string(),
            "anthropic" | "anthropics" => return "Anthropic".to_string(),
            "mattpocock" | "matt pocock" => return "Matt Pocock".to_string(),
            _ => {
                // Unknown author: title-case it for display.
                let mut chars = a.chars();
                let titled = match chars.next() {
                    Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
                    None => String::new(),
                };
                return titled;
            }
        }
    }

    // Fall back to the GitHub repo's owner if we have it.
    if !repository.is_empty() {
        // e.g. "https://github.com/vercel-labs/agent-skills" -> "Vercel"
        let path = repository.trim_end_matches('/');
        let lower = path.to_lowercase();
        if let Some(rest) = lower
            .strip_prefix("https://github.com/")
            .or_else(|| lower.strip_prefix("github.com/"))
        {
            let owner = rest.split('/').next().unwrap_or("");
            let clean = owner.trim_start_matches('@');
            match clean {
                "vercel-labs" | "vercel" => return "Vercel".to_string(),
                "anthropics" | "anthropic" => return "Anthropic".to_string(),
                "mattpocock" => return "Matt Pocock".to_string(),
                _ => {
                    if !clean.is_empty() {
                        // Title-case the owner for display.
                        let mut chars = clean.chars();
                        return match chars.next() {
                            Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
                            None => String::new(),
                        };
                    }
                }
            }
        }
    }

    // No author and no repository — distinguish home vs. personal.
    if source == "home-agents" {
        return "Personal".to_string();
    }
    "Personal".to_string()
}

/// Walk the four well-known skill locations and return everything we
/// can find on disk. The Rust side runs unsandboxed, so it can read
/// the user's home directory without a Tauri fs scope entry.
#[tauri::command]
pub(crate) async fn list_filesystem_skills(
    workspace_root: Option<String>,
) -> Result<Vec<FileSystemSkill>, String> {
    // Four directories and one read per SKILL.md on every workspace change —
    // off the main thread (blocking.rs).
    crate::blocking::run(move || scan_filesystem_skills(workspace_root)).await
}

/// The synchronous scan behind `list_filesystem_skills` — the interface the
/// tests use.
pub(crate) fn scan_filesystem_skills(
    workspace_root: Option<String>,
) -> Result<Vec<FileSystemSkill>, String> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(std::path::PathBuf::from)
        .ok_or_else(|| "Could not resolve home directory.".to_string())?;
    let home = home.to_string_lossy().to_string();

    let sources: [(&str, std::path::PathBuf); 4] = [
        (
            "workspace-agents",
            std::path::PathBuf::from(format!(
                "{}/.agents/skills",
                workspace_root.clone().unwrap_or_default()
            )),
        ),
        (
            "workspace-klide",
            std::path::PathBuf::from(format!(
                "{}/.klide/skills",
                workspace_root.clone().unwrap_or_default()
            )),
        ),
        (
            "home-agents",
            std::path::PathBuf::from(format!("{home}/.agents/skills")),
        ),
        (
            "home-claude",
            crate::delegate::ClaudeCode
                .skills_dir(&crate::delegate::ProcessEnv)
                .unwrap_or_default(),
        ),
    ];

    let mut out: Vec<FileSystemSkill> = Vec::new();
    for (source, dir) in sources.iter() {
        // Skip the two workspace paths when no workspace is open — the
        // `format!` above produced an empty workspace_root, which would
        // otherwise resolve to a stray `/.agents/skills` on macOS.
        if source.starts_with("workspace-") && workspace_root.is_none() {
            continue;
        }
        let Ok(read) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in read.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if !file_type.is_dir() {
                continue;
            }
            let folder = match entry.file_name().into_string() {
                Ok(s) => s,
                Err(_) => continue,
            };
            let skill_file = entry.path().join("SKILL.md");
            if !skill_file.exists() {
                continue;
            }
            let raw = match std::fs::read_to_string(&skill_file) {
                Ok(s) => s,
                Err(_) => continue,
            };
            let (name, description, instructions) = parse_skill_md(&raw, &folder);
            let (author, repository) = parse_skill_provenance(&raw);
            let group = skill_group_label(source, &author, &repository);
            let id = format!("file-{source}-{folder}");
            let opt_in_key = skill_opt_in_key(source, &id, &skill_file, &raw);
            out.push(FileSystemSkill {
                id,
                name: if name.is_empty() {
                    folder.clone()
                } else {
                    name
                },
                description: if description.is_empty() {
                    format!("Skill from {}", skill_file.display())
                } else {
                    description
                },
                instructions,
                from_file: skill_file.to_string_lossy().to_string(),
                source: (*source).to_string(),
                group,
                opt_in_key,
            });
        }
    }
    Ok(first_of_each_name(out))
}

/// One row per skill name. The same skill installed twice — copied into the
/// workspace and also under `~/.claude/skills` — answers one `/` command, so
/// the most specific copy wins: the sources are scanned workspace-first, and a
/// later copy with a name already seen is the one it shadows.
fn first_of_each_name(skills: Vec<FileSystemSkill>) -> Vec<FileSystemSkill> {
    let mut seen = std::collections::HashSet::new();
    skills
        .into_iter()
        .filter(|s| seen.insert(s.name.trim().to_lowercase()))
        .collect()
}

/// argv for `npx skills add`. The package is one argv entry (no shell), and
/// `--ignore-scripts` keeps npm from running any lifecycle script while it
/// fetches the `skills` CLI and its dependencies. `skills add` itself clones
/// the skill's repository and copies its files — it never `npm install`s it —
/// so the install runs no code from the skill.
fn skill_install_args(package: &str) -> Vec<String> {
    vec![
        "--yes".into(),
        "--ignore-scripts".into(),
        "skills".into(),
        "add".into(),
        package.into(),
        "-g".into(), // global: ~/.claude/skills
        "-y".into(), // non-interactive
    ]
}

/// A package spec the renderer may hand to `skills add`: non-empty, one line,
/// and not something the CLI would read as a flag.
fn validate_skill_package(package: &str) -> Result<&str, String> {
    let trimmed = package.trim();
    if trimmed.is_empty() {
        return Err("Package is required.".into());
    }
    if trimmed.starts_with('-') || trimmed.len() > 300 || trimmed.chars().any(char::is_control) {
        return Err("Not a skill package.".into());
    }
    Ok(trimmed)
}

/// Install a skill from a GitHub-style package spec (e.g. `anthropics/skills`,
/// `anthropics/skills/skills/frontend-design`) into the global skills folders
/// via the `npx skills add` CLI. Returns the captured output so the UI can
/// surface it.
///
/// The spec comes from the webview, and installing puts instructions in front
/// of every agent, so a person confirms each install in a native dialog opened
/// here — the renderer has no way to answer it.
#[tauri::command]
pub(crate) async fn install_skill(app: tauri::AppHandle, package: String) -> Result<SkillCommandResult, String> {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

    let trimmed = validate_skill_package(&package)?.to_string();
    let prompt = format!(
        "Install the skill\n\n{trimmed}\n\ninto your global skills folder? Every agent will be able to read its instructions."
    );
    let dialog_app = app.clone();
    let approved = crate::blocking::run(move || {
        Ok(dialog_app
            .dialog()
            .message(prompt)
            .title("Install Skill")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom("Install".into(), "Cancel".into()))
            .blocking_show())
    })
    .await?;
    if !approved {
        return Err("The skill install was not approved.".into());
    }
    let output = TokioCommand::new("npx")
        .args(skill_install_args(&trimmed))
        // Belt and braces with `--ignore-scripts`: npm reads either.
        .env("npm_config_ignore_scripts", "true")
        .output()
        .await
        .map_err(|e| format!("Failed to run `npx skills add`: {e}"))?;
    Ok(SkillCommandResult {
        ok: output.status.success(),
        exit_code: output.status.code(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

/// A skill folder name must be a single plain path component — no separators,
/// no parent refs — so the renderer can only ever address a direct child of
/// `~/.claude/skills`. Without this check `{"name": "../../.ssh"}` would make
/// `uninstall_skill` delete an arbitrary user directory.
fn validate_skill_folder_name(name: &str) -> Result<(), String> {
    let mut components = std::path::Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(std::path::Component::Normal(_)), None) => Ok(()),
        _ => Err("Invalid skill name.".into()),
    }
}

/// Remove a globally-installed skill by its folder name. Removes the
/// `~/.claude/skills/<name>` directory if it exists.
#[tauri::command]
pub(crate) async fn uninstall_skill(name: String) -> Result<SkillCommandResult, String> {
    let trimmed = name.trim().to_string();
    if trimmed.is_empty() {
        return Err("Skill name is required.".into());
    }
    validate_skill_folder_name(&trimmed)?;
    let trimmed_skill_name = trimmed.clone();
    let target = crate::delegate::ClaudeCode
        .skills_dir(&crate::delegate::ProcessEnv)
        .ok_or_else(|| "Could not resolve home directory.".to_string())?
        .join(&trimmed_skill_name);
    if !target.exists() {
        return Ok(SkillCommandResult {
            ok: true,
            exit_code: Some(0),
            stdout: format!(
                "Skill `{}` was not installed; nothing to do.",
                trimmed_skill_name
            ),
            stderr: String::new(),
        });
    }
    std::fs::remove_dir_all(&target)
        .map_err(|e| format!("Failed to remove {}: {e}", target.display()))?;
    Ok(SkillCommandResult {
        ok: true,
        exit_code: Some(0),
        stdout: format!("Removed {}.", target.display()),
        stderr: String::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The package is one argv entry, and npm runs no lifecycle script.
    #[test]
    fn skill_install_runs_npm_without_lifecycle_scripts() {
        let args = skill_install_args("anthropics/skills; rm -rf ~");
        assert!(args.iter().any(|a| a == "--ignore-scripts"));
        let package_at = args.iter().position(|a| a == "add").unwrap() + 1;
        assert_eq!(args[package_at], "anthropics/skills; rm -rf ~");
        // npx flags come before the package name, so npx reads them itself.
        assert!(args.iter().position(|a| a == "--ignore-scripts").unwrap() < args.iter().position(|a| a == "skills").unwrap());
    }

    #[test]
    fn a_skill_package_cannot_be_a_flag_or_span_lines() {
        assert_eq!(validate_skill_package("  anthropics/skills  ").unwrap(), "anthropics/skills");
        assert!(validate_skill_package("").is_err());
        assert!(validate_skill_package("--global-agent=x").is_err());
        assert!(validate_skill_package("a/b\nc").is_err());
    }

    const FM: &str = "---\nname: My Skill\ndescription: does a thing\n---\nThe body.\nMore body.";

    #[test]
    fn parse_skill_md_reads_frontmatter_and_body() {
        let (name, desc, instructions) = parse_skill_md(FM, "folder-name");
        assert_eq!(name, "My Skill");
        assert_eq!(desc, "does a thing");
        assert_eq!(instructions, "The body.\nMore body.");
    }

    #[test]
    fn parse_skill_md_without_frontmatter_falls_back_to_folder() {
        let (name, desc, instructions) = parse_skill_md("just a body", "my-folder");
        assert_eq!(name, "my-folder");
        assert_eq!(desc, "");
        assert_eq!(instructions, "just a body");
    }

    #[test]
    fn parse_provenance_reads_metadata_block() {
        let raw = "---\nname: x\nmetadata:\n  author: vercel\n  repository: https://github.com/vercel/skills\n  version: \"1.0\"\n---\nbody";
        let (author, repo) = parse_skill_provenance(raw);
        assert_eq!(author, "vercel");
        assert_eq!(repo, "https://github.com/vercel/skills");
    }

    #[test]
    fn parse_provenance_empty_when_no_metadata() {
        assert_eq!(parse_skill_provenance(FM), (String::new(), String::new()));
        assert_eq!(
            parse_skill_provenance("no frontmatter"),
            (String::new(), String::new())
        );
    }

    #[test]
    fn group_label_workspace_sources_win_over_author() {
        assert_eq!(
            skill_group_label("workspace-agents", "vercel", ""),
            "Workspace"
        );
        assert_eq!(
            skill_group_label("workspace-klide", "anthropic", ""),
            "Workspace (auto-generated)"
        );
    }

    #[test]
    fn group_label_maps_known_authors() {
        assert_eq!(skill_group_label("home-claude", "vercel", ""), "Vercel");
        assert_eq!(
            skill_group_label("home-claude", "anthropics", ""),
            "Anthropic"
        );
        assert_eq!(
            skill_group_label("home-claude", "matt pocock", ""),
            "Matt Pocock"
        );
        // Unknown author is title-cased for display.
        assert_eq!(skill_group_label("home-claude", "acme", ""), "Acme");
    }

    #[test]
    fn group_label_falls_back_to_repo_owner_then_personal() {
        assert_eq!(
            skill_group_label(
                "home-claude",
                "",
                "https://github.com/vercel-labs/agent-skills"
            ),
            "Vercel"
        );
        assert_eq!(
            skill_group_label("home-claude", "", "github.com/someone/repo"),
            "Someone"
        );
        // No author, no repo → Personal.
        assert_eq!(skill_group_label("home-agents", "", ""), "Personal");
        assert_eq!(skill_group_label("home-claude", "", ""), "Personal");
    }

    #[test]
    fn a_workspace_copy_shadows_the_same_skill_installed_for_the_user() {
        let row = |source: &str, name: &str| FileSystemSkill {
            id: format!("file-{source}-{name}"),
            name: name.to_string(),
            description: String::new(),
            instructions: String::new(),
            from_file: String::new(),
            source: source.to_string(),
            group: String::new(),
            opt_in_key: String::new(),
        };
        let kept = first_of_each_name(vec![
            row("workspace-agents", "software-factory"),
            row("home-agents", "tdd"),
            row("home-claude", "Software-Factory"),
        ]);
        let ids: Vec<&str> = kept.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["file-workspace-agents-software-factory", "file-home-agents-tdd"]);
    }

    #[test]
    fn a_workspace_skill_opt_in_follows_its_path_and_text() {
        let dir = std::env::temp_dir().join(format!("klide-skill-key-{}", std::process::id()));
        let (a, b) = (dir.join("a/.klide/skills/deploy/SKILL.md"), dir.join("b/.klide/skills/deploy/SKILL.md"));
        for file in [&a, &b] {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "deploy").unwrap();
        }
        let id = "file-workspace-klide-deploy";
        let key_a = skill_opt_in_key("workspace-klide", id, &a, "deploy");
        // Same folder name in another project: not the same opt-in.
        assert_ne!(key_a, skill_opt_in_key("workspace-klide", id, &b, "deploy"));
        // One edit to the file: asked again.
        assert_ne!(key_a, skill_opt_in_key("workspace-klide", id, &a, "deploy, and push"));
        assert_eq!(key_a, skill_opt_in_key("workspace-klide", id, &a, "deploy"));
        // The person's own install keeps its folder id.
        assert_eq!(skill_opt_in_key("home-claude", "file-home-claude-tdd", &a, "x"), "file-home-claude-tdd");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn skill_folder_name_accepts_plain_names() {
        assert!(validate_skill_folder_name("frontend-design").is_ok());
        assert!(validate_skill_folder_name("my_skill.v2").is_ok());
    }

    #[test]
    fn skill_folder_name_rejects_traversal_and_separators() {
        assert!(validate_skill_folder_name("..").is_err());
        assert!(validate_skill_folder_name("../../.ssh").is_err());
        assert!(validate_skill_folder_name("a/b").is_err());
        assert!(validate_skill_folder_name("/etc").is_err());
        assert!(validate_skill_folder_name(".").is_err());
        assert!(validate_skill_folder_name("").is_err());
    }
}
