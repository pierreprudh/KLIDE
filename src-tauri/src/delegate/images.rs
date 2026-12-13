//! Photos for a Delegate CLI. A headless CLI takes no bytes on stdin, so each
//! photo is written to a private temp folder for this turn only (server/stdout
//! fallback and cold session retry included) and handed over the CLI's own
//! way: a flag where it has one (`Delegate::image_flag` — OpenCode `--file`,
//! Codex `-i`, Copilot `--attachment`), otherwise the paths in the prompt for
//! the CLI's own file reader to open, with the folder granted where the CLI
//! fences reads to its workspace (`Delegate::image_dir_flag`).
use base64::Engine;
use serde_json::Value;
use std::path::PathBuf;
use tokio::process::Command;

pub(super) struct Images {
    root: Option<PathBuf>,
    paths: Vec<PathBuf>,
}

impl Images {
    pub(super) fn attach(&self, adapter: &dyn super::Delegate, command: &mut Command) {
        match (adapter.image_flag(), adapter.image_dir_flag(), &self.root) {
            (Some(flag), _, _) => {
                for path in &self.paths {
                    command.arg(flag).arg(path);
                }
            }
            (None, Some(flag), Some(root)) => {
                command.arg(flag).arg(root);
            }
            _ => {}
        }
    }

    /// The prompt as a CLI without an image flag must receive it: the paths
    /// follow the message, so its own file reader opens each photo.
    pub(super) fn with_prompt_note(&self, adapter: &dyn super::Delegate, prompt: String) -> String {
        if self.paths.is_empty() || adapter.image_flag().is_some() {
            return prompt;
        }
        let list = self
            .paths
            .iter()
            .map(|p| format!("- {}", p.display()))
            .collect::<Vec<_>>()
            .join("\n");
        format!(
            "{prompt}\n\n[Images attached by the user]\nOpen each with your file-reading tool before answering; they are part of the request.\n{list}"
        )
    }

    pub(super) async fn stage(messages: &[Value], resumed: bool) -> Result<Self, String> {
        let mut images = Self {
            root: None,
            paths: Vec::new(),
        };
        let users: Vec<_> = messages.iter().filter(|m| m["role"] == "user").collect();
        let selected = if resumed {
            &users[users.len().saturating_sub(1)..]
        } else {
            &users[..]
        };
        let mut total = 0;
        for message in selected {
            for uri in message["images"].as_array().into_iter().flatten() {
                let (mime, encoded) = uri
                    .as_str()
                    .and_then(|s| s.strip_prefix("data:"))
                    .and_then(|s| s.split_once(";base64,"))
                    .ok_or("An attached image must be a base64 data URI")?;
                let ext = match mime {
                    "image/png" => "png",
                    "image/jpeg" | "image/jpg" => "jpg",
                    "image/gif" => "gif",
                    "image/webp" => "webp",
                    _ => return Err("This image format is not supported (PNG, JPEG, GIF or WebP)".into()),
                };
                if encoded.len() > 14_000_000 {
                    return Err("An attached image is too large".into());
                }
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(encoded)
                    .map_err(|_| "Invalid image data")?;
                total += bytes.len();
                if bytes.is_empty() || total > 64_000_000 {
                    return Err("Attached images are too large together".into());
                }
                if images.root.is_none() {
                    let mut nonce = [0_u8; 16];
                    getrandom::fill(&mut nonce)
                        .map_err(|e| format!("Unable to create image staging id: {e}"))?;
                    let id: String = nonce.iter().map(|b| format!("{b:02x}")).collect();
                    let root = std::env::temp_dir().join(format!("klide-images-{id}"));
                    let create_root = root.clone();
                    crate::blocking::run(move || {
                        let mut builder = std::fs::DirBuilder::new();
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::DirBuilderExt;
                            builder.mode(0o700);
                        }
                        builder
                            .create(&create_root)
                            .map_err(|e| format!("Unable to stage images: {e}"))
                    })
                    .await?;
                    images.root = Some(root);
                }
                let path = images.root.as_ref().unwrap().join(format!(
                    "image-{}.{}",
                    images.paths.len() + 1,
                    ext
                ));
                tokio::fs::write(&path, bytes)
                    .await
                    .map_err(|e| format!("Unable to stage an image: {e}"))?;
                images.paths.push(path);
            }
        }
        Ok(images)
    }
}

impl Drop for Images {
    fn drop(&mut self) {
        if let Some(root) = self.root.take() {
            tokio::task::spawn_blocking(move || {
                let _ = std::fs::remove_dir_all(root);
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cold_turn_attaches_history_while_resume_only_attaches_latest_images() {
        let messages = serde_json::json!([
            {"role":"user", "content":"before", "images":["data:image/png;base64,AQID"]},
            {"role":"assistant", "content":"seen"},
            {"role":"user", "content":"", "images":["data:image/jpeg;base64,BAUG"]}
        ]);
        let messages = messages.as_array().unwrap();
        let cold = Images::stage(messages, false).await.unwrap();
        assert_eq!(cold.paths.len(), 2);
        let resumed = Images::stage(messages, true).await.unwrap();
        assert_eq!(resumed.paths.len(), 1);
        assert_eq!(tokio::fs::read(&resumed.paths[0]).await.unwrap(), [4, 5, 6]);
        let mut command = Command::new("opencode");
        resumed.attach(&super::super::opencode::OpenCode, &mut command);
        let args: Vec<_> = command.as_std().get_args().collect();
        assert_eq!(args[0], "--file");
        assert_eq!(args[1], resumed.paths[0].as_os_str());
    }

    #[tokio::test]
    async fn each_cli_receives_photos_its_own_way() {
        let messages = serde_json::json!([{"role":"user", "content":"look", "images":["data:image/png;base64,AQID"]}]);
        let images = Images::stage(messages.as_array().unwrap(), false).await.unwrap();
        let path = images.paths[0].as_os_str().to_owned();
        let root = images.root.clone().unwrap().into_os_string();
        let args = |adapter: &dyn super::super::Delegate| {
            let mut command = Command::new("cli");
            images.attach(adapter, &mut command);
            command.as_std().get_args().map(|a| a.to_owned()).collect::<Vec<_>>()
        };
        assert_eq!(args(&super::super::codex::Codex), ["-i".into(), path.clone()]);
        assert_eq!(args(&super::super::copilot::Copilot), ["--attachment".into(), path.clone()]);
        assert_eq!(args(&super::super::claude_code::ClaudeCode), ["--add-dir".into(), root.clone()]);
        assert_eq!(args(&super::super::vibe::Vibe), ["--add-dir".into(), root]);
        assert!(args(&super::super::omp::Omp).is_empty());

        let noted = images.with_prompt_note(&super::super::omp::Omp, "look".into());
        assert!(noted.starts_with("look\n\n[Images attached by the user]"));
        assert!(noted.contains(&*images.paths[0].to_string_lossy()));
        assert_eq!(images.with_prompt_note(&super::super::codex::Codex, "look".into()), "look");
    }

    #[tokio::test]
    async fn resume_does_not_reattach_old_images_and_bad_data_is_refused() {
        let messages = serde_json::json!([
            {"role":"user", "images":["data:image/png;base64,AQID"]},
            {"role":"user", "content":"next"}
        ]);
        assert!(Images::stage(messages.as_array().unwrap(), true)
            .await
            .unwrap()
            .paths
            .is_empty());
        let bad = serde_json::json!([{"role":"user", "images":["https://example.com/image.png"]}]);
        assert!(Images::stage(bad.as_array().unwrap(), false).await.is_err());
    }
}
