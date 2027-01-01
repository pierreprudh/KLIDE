mod design_canvas;
#[cfg(debug_assertions)]
mod design_parity;
mod launch_readiness;
mod llamacpp_models;
mod llamacpp_setup;
mod local_model_catalog;
mod registry_models;
mod visual_export;
mod accounts;
mod usage;
mod adapters;
mod blocking;
mod bot_settings;
mod bot_mentions;
mod cli;
mod hermes_settings;
mod harness_source;
mod source_endpoint;
mod model_source_bridge;
mod responses_bridge_wire;
mod chat_anthropic_wire;
mod claude_nous_bridge;
mod anthropic_bridge_wire;
mod deep_link;
mod mobility;
pub mod mobility_clients;
mod cli_update;
mod agent;
mod coordination;
mod connectors;
mod conversation_export;
mod conversation_store;
// Unix: a Remote machine serves its own phone session (`companion start`).
#[cfg(unix)]
pub mod companion;
mod connector_pool;
pub mod connector_relay;
mod connector_oauth;
mod coordination_bridge;
mod loopback_server;
mod custom_cli;
mod machines;
mod machine_connection;
mod machine_project;
mod machine_skills;
pub mod machine_credentials;
pub mod machine_endpoints;
pub mod machine_inference;
pub mod machine_github;
pub mod secret_wall;
mod custom_providers;
mod self_hosted_probe;
mod delegate;
mod documents;
mod durable;
mod favicons;
mod file_memo;
mod gateway;
mod git;
mod local_servers;
mod local_onboarding;
mod local_setup;
mod mcp_client;
pub mod mcp_server;
mod memory;
mod missions;
mod model_capabilities;
mod models;
mod attachment_store;
mod pdf_text;
mod preview;
mod preview_snapshot;
mod spreadsheet;
mod run_documents;
mod pricing;
mod providers;
mod provider_keys;
mod pty;
mod pty_client;
pub mod machine_install;
pub mod machine_clock;
mod remote_platform;
#[cfg(windows)]
mod windows_detach;
mod machine_setup;
mod machine_files;
mod machine_repository;
mod machine_discovery;
mod pty_transport;
mod pty_frame;
mod pty_wire;
pub mod pty_daemon;
mod pty_host;
mod pty_io;
mod pty_spawn;
mod terminal_resume;
mod lsp;
mod search;
mod secrets;
mod sensitive_paths;
mod klide_skill;
mod services_menu;
mod skills;
mod storage;
mod process_lock;
mod scheduled_service;
mod workspace;
mod workspace_trust;
mod worktree_setup;

use crate::providers::{AiChatResponse, ProviderKeyStatus, StreamChunk};
use memory::{memory_list, memory_read, memory_write};
use pty::{
    delegate_daemon_set_enabled, delegate_daemon_status, delegate_pty_live_sessions,
    delegate_pty_recent_sessions, delegate_pty_resize, delegate_pty_snapshot, delegate_pty_spawn,
    delegate_pty_stop, delegate_pty_write, pty_close, pty_resize, pty_spawn, pty_write,
    PtyState,
};
use tauri::ipc::Channel;
use tauri::Emitter;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FsEntry {
    name: String,
    is_directory: bool,
}

/// Identity / host info used by the profile modal. All fields are
/// best-effort — failures during the shell-out become empty strings
/// rather than a hard error, so a missing `whoami` on some weird
/// container still returns a usable (if partial) struct.
#[derive(serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct AppUserInfo {
    username: String,
    hostname: String,
    home_dir: String,
}

#[tauri::command]
async fn app_user_info() -> AppUserInfo {
    // `whoami` + `hostname` shell-outs — off the main thread.
    blocking::run_infallible(move || {
        let username = cli::shell_one_line("whoami", "")
            .or_else(|| std::env::var("USER").ok())
            .or_else(|| std::env::var("USERNAME").ok())
            .unwrap_or_default();
        let hostname = cli::shell_one_line("hostname", "")
            .or_else(|| std::env::var("HOSTNAME").ok())
            .or_else(|| std::env::var("COMPUTERNAME").ok())
            .unwrap_or_default();
        let home = cli::home_dir_path()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        AppUserInfo {
            username,
            hostname,
            home_dir: home,
        }
    })
    .await
}

// Keychain service name lives in `providers` (single source of truth for
// key storage). `KEYCHAIN_SERVICE` was moved when the registry absorbed
// the keychain helpers.

// The `ProviderKeyStatus` struct lives in `providers` (single source of
// truth for the registry); this command is a thin shim that returns the
// registry's status unchanged.
//
// Report whether a usable key exists and where it comes from — never returns
// the key itself, so the value stays inside the Rust side.
#[tauri::command]
async fn ai_provider_key_status(provider: String, workspace: Option<String>) -> ProviderKeyStatus {
    // Reads the keychain-marker file; three surfaces probe all 16 providers at
    // once, so the reads stay off the main thread (blocking.rs).
    blocking::run(move || {
        let scope = workspace.filter(|w| !w.trim().is_empty()).map(std::path::PathBuf::from);
        providers::key_status_in(&provider, scope.as_deref())
    })
        .await
        .unwrap_or(ProviderKeyStatus {
            has_key: false,
            source: "none".to_string(),
        })
}

#[tauri::command]
async fn ai_set_provider_key(provider: String, key: String) -> Result<(), String> {
    blocking::run(move || {
        providers::set_keychain_key(&provider, &key)
    })
    .await
}

#[tauri::command]
async fn ai_clear_provider_key(provider: String) -> Result<(), String> {
    blocking::run(move || {
        providers::clear_keychain_key(&provider)
    })
    .await
}

// The pair's list price (USD per million in/out tokens), or null unless the
// Provider bills per token and the model is in the table — a subscription CLI
// or a local runtime is free whatever the model is called. The AI panel
// fetches this once per model and computes per-message + per-conversation
// cost from each turn's token usage.
#[tauri::command]
fn ai_model_pricing(provider: String, model: String) -> Option<pricing::ModelPricing> {
    match model_capabilities::price_class(&provider, &model) {
        model_capabilities::PriceClass::Priced(price) => Some(price),
        _ => None,
    }
}

// The second key method for built-in providers: a `${VAR}` env reference
// (resolved from the env / project `.env` / ~/.klide/.env), exactly like a
// self-hosted endpoint. Keychain-free, so it never pops a macOS prompt.
#[tauri::command]
async fn ai_set_provider_key_reference(provider: String, reference: String) -> Result<(), String> {
    blocking::run(move || {
        providers::set_provider_reference(&provider, Some(&reference))
    })
    .await
}

#[tauri::command]
async fn ai_clear_provider_key_reference(provider: String) -> Result<(), String> {
    blocking::run(move || {
        providers::set_provider_reference(&provider, None)
    })
    .await
}

// The account-scoped parts of a hosted endpoint (an Azure resource, an AWS
// region, a Cloudflare account) — names, not secrets, kept in
// ~/.klide/provider_endpoints.json beside the env / `.env` fallback.
#[tauri::command]
async fn ai_provider_endpoint_status(
    provider: String,
    workspace: Option<String>,
) -> Vec<providers::EndpointVarStatus> {
    blocking::run_infallible(move || {
        let scope = workspace.filter(|w| !w.trim().is_empty()).map(std::path::PathBuf::from);
        providers::endpoint_status(&provider, scope.as_deref())
    })
    .await
}

#[tauri::command]
async fn ai_set_provider_endpoint_value(name: String, value: Option<String>) -> Result<(), String> {
    blocking::run(move || providers::set_endpoint_value(&name, value.as_deref())).await
}

// A provider's saved keys (provider_keys.rs): several per provider, one main.
// The list carries ids, labels and `${VAR}` references, never a secret.
#[tauri::command]
async fn provider_keys_list(provider: String) -> provider_keys::ProviderKeys {
    blocking::run_infallible(move || provider_keys::list(&provider)).await
}

#[tauri::command]
async fn provider_keys_add(
    provider: String,
    label: Option<String>,
    key: Option<String>,
    reference: Option<String>,
    make_main: bool,
    replaces: Option<String>,
) -> Result<provider_keys::ProviderKeys, String> {
    blocking::run(move || {
        let new_key = match (key, reference) {
            (_, Some(r)) => provider_keys::NewKey::Reference(r),
            (Some(k), None) => provider_keys::NewKey::Secret(k),
            (None, None) => return Err("Nothing to save".to_string()),
        };
        provider_keys::add(&provider, label, new_key, make_main, replaces)
    })
    .await
}

#[tauri::command]
async fn provider_keys_set_main(provider: String, id: String) -> Result<provider_keys::ProviderKeys, String> {
    blocking::run(move || provider_keys::set_main(&provider, &id)).await
}

#[tauri::command]
async fn provider_keys_remove(provider: String, id: String) -> Result<provider_keys::ProviderKeys, String> {
    blocking::run(move || provider_keys::remove(&provider, &id)).await
}

/// Whether auto-approved commands are contained, for the Settings row.
#[tauri::command]
async fn command_sandbox_status() -> Result<agent::CommandSandboxStatus, String> {
    blocking::run(|| Ok(agent::command_sandbox_status())).await
}

#[tauri::command]
async fn command_sandbox_set(enabled: Option<bool>, network: Option<bool>) -> Result<agent::CommandSandboxStatus, String> {
    blocking::run(move || agent::command_sandbox_set(enabled, network)).await
}

/// Whether Code Mode (`run_script`) is on, for the Settings row.
#[tauri::command]
async fn code_mode_status() -> Result<agent::CodeModeStatus, String> {
    blocking::run(|| Ok(agent::code_mode_status())).await
}

#[tauri::command]
async fn code_mode_set(enabled: bool) -> Result<agent::CodeModeStatus, String> {
    blocking::run(move || agent::code_mode_set(enabled)).await
}

#[tauri::command]
async fn hermes_read_settings() -> Result<Option<hermes_settings::HermesSettings>, String> {
    blocking::run(hermes_settings::read).await
}
#[tauri::command]
async fn hermes_save_settings(settings: hermes_settings::HermesSettings, key: Option<String>) -> Result<(), String> {
    blocking::run(move || hermes_settings::save(settings, key)).await
}
#[tauri::command]
async fn hermes_clear_settings() -> Result<(), String> {
    blocking::run(hermes_settings::clear).await
}

#[tauri::command]
async fn hermes_own_setup() -> Result<hermes_settings::OwnSetup, String> {
    blocking::run(hermes_settings::own_setup).await
}
#[tauri::command]
async fn hermes_set_own_model(model: String) -> Result<hermes_settings::OwnSetup, String> {
    blocking::run(move || hermes_settings::set_own_model(&model)).await
}
#[tauri::command]
async fn hermes_env_overrides(provider: String) -> Result<Vec<hermes_settings::EnvOverride>, String> {
    blocking::run(move || hermes_settings::overrides_for(&provider)).await
}
#[tauri::command]
async fn hermes_env_align(provider: String, keep: hermes_settings::Keep) -> Result<Vec<hermes_settings::EnvOverride>, String> {
    blocking::run(move || hermes_settings::align_env(&provider, keep)).await
}
#[tauri::command]
async fn hermes_source_support(provider: String) -> Result<hermes_settings::SourceSupport, String> {
    blocking::run(move || Ok(hermes_settings::source_support(&provider))).await
}

#[tauri::command]
async fn harness_source_support(harness: String, provider: String) -> Result<hermes_settings::SourceSupport, String> {
    blocking::run(move || Ok(harness_source::support(&harness, &provider))).await
}
#[tauri::command]
async fn harness_source_models(harness: String, provider: String) -> Result<Vec<String>, String> {
    if !harness_source::support(&harness, &provider).supported {
        return Err("This source is not supported by the selected harness.".into());
    }
    if provider != harness_source::NOUS { return Err("Use the provider model catalog for this source.".into()); }
    blocking::run(move || claude_nous_bridge::models(harness == "claude-code")).await
}
#[tauri::command]
async fn harness_nous_login() -> Result<(), String> {
    blocking::run(claude_nous_bridge::login).await
}

// ── Custom (self-hosted) providers ──────────────────────────────────────
// The runtime sibling of the static `providers` registry. Config (label,
// base URL, default model) persists to `~/.klide/custom_providers.json`;
// the bearer token rides the existing `ai_set_provider_key` keychain path,
// keyed by the same `custom:` id.

#[tauri::command]
async fn custom_provider_list() -> Vec<custom_providers::CustomProvider> {
    blocking::run_infallible(move || {
        custom_providers::list()
    })
    .await
}

// Account snapshots for delegate CLIs (Codex / Claude Code / OpenCode). List
// saved snapshots with active-detection, and snapshot the current login. No
// activation/switching yet — see `accounts.rs`.
#[tauri::command]
fn accounts_list(provider: String) -> accounts::AccountsView {
    accounts::list(&provider)
}

#[tauri::command]
async fn account_save_current(provider: String, name: String) -> Result<accounts::Account, String> {
    blocking::run(move || {
        accounts::save_current(&provider, &name)
    })
    .await
}

#[tauri::command]
async fn delegate_save_api_key(provider: String, api_key: String) -> Result<(), String> {
    blocking::run(move || accounts::save_api_key(&provider, &api_key)).await
}

#[tauri::command]
async fn account_activate(app: tauri::AppHandle, provider: String, name: String) -> Result<(), String> {
    blocking::run(move || {
        // Live-run guard: a running delegate refreshes its token and writes back
        // to the store we're about to swap, so refuse while one is live. Asks both
        // hosts — a ptyd-hosted session is exactly the case that outlives the app.
        if pty::provider_has_live_session(&app, &provider) {
            return Err(format!(
                "A {} session is live in Klide — finish or stop it before switching accounts.",
                provider
            ));
        }
        accounts::activate(&provider, &name)
    })
    .await
}

/// How much of each subscription CLI's allowance is spent (`usage.rs`).
#[tauri::command]
async fn usage_snapshot() -> Vec<usage::ToolUsage> {
    usage::snapshot().await
}

/// Tell the backend which folder is open, so `${VAR}` token references can
/// resolve from that project's `.env`. Called by the frontend whenever the
/// workspace changes; `None` clears it.
#[tauri::command]
async fn set_active_workspace(app: tauri::AppHandle, root: Option<String>) -> Result<(), String> {
    providers::set_active_workspace(root.clone());
    if let Some(root) = root.filter(|root| !root.trim().is_empty()) {
        missions::reconcile_workspace(app, root).await?;
    }
    Ok(())
}

#[tauri::command]
async fn custom_provider_upsert(provider: custom_providers::CustomProvider) -> Result<(), String> {
    blocking::run(move || {
        custom_providers::upsert(provider)
    })
    .await
}

#[tauri::command]
async fn custom_provider_remove(id: String) -> Result<(), String> {
    blocking::run(move || {
        // Drop the keychain token alongside the config so a re-added id with
        // the same name doesn't silently inherit the old credential.
        let _ = providers::clear_keychain_key(&id);
        custom_providers::remove(&id)
    })
    .await
}

#[tauri::command]
async fn custom_cli_list() -> Vec<custom_cli::CustomCli> {
    blocking::run_infallible(move || {
        custom_cli::list()
    })
    .await
}

#[tauri::command]
async fn custom_cli_upsert(provider: custom_cli::CustomCli) -> Result<(), String> {
    blocking::run(move || {
        custom_cli::upsert(provider)
    })
    .await
}

#[tauri::command]
async fn custom_cli_remove(id: String) -> Result<(), String> {
    blocking::run(move || {
        custom_cli::remove(&id)
    })
    .await
}

#[tauri::command]
async fn ai_subscription_status(provider: String) -> Result<cli::AiConnectionStatus, String> {
    blocking::run(move || {
        cli::subscription_status(provider)
    })
    .await
}

fn agent_mode_from_wire(mode: &str) -> agent::types::AgentMode {
    match mode {
        "plan" => agent::types::AgentMode::Plan,
        "goal" => agent::types::AgentMode::Goal,
        _ => agent::types::AgentMode::Chat,
    }
}

#[tauri::command]
fn ai_list_tools(mode: String) -> Vec<serde_json::Value> {
    agent::tools::list_tools(&agent_mode_from_wire(&mode))
}

#[tauri::command]
fn ai_tool_catalog(mode: String) -> Vec<agent::tools::ToolCatalogEntry> {
    agent::tools::tool_catalog(&agent_mode_from_wire(&mode))
}

// ── Find in files ───────────────────────────────────────────────────────

#[tauri::command]
async fn search_in_files(
    workspace_root: String,
    pattern: String,
    include: Option<String>,
) -> Result<search::SearchResult, String> {
    blocking::run(move || {
        let ws = workspace::Workspace::new(&workspace_root)?;
        search::search_workspace(&ws, &pattern, include.as_deref())
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn ai_chat(
    provider: String,
    model: String,
    messages: Vec<serde_json::Value>,
    tools: Option<Vec<serde_json::Value>>,
    workspace_root: Option<String>,
    num_ctx: Option<usize>,
    num_predict: Option<usize>,
    reflection_level: Option<String>,
    on_chunk: Channel<StreamChunk>,
) -> Result<AiChatResponse, String> {
    providers::dispatch(
        providers::ProviderTurn {
            provider,
            model,
            allowed_models: Vec::new(),
            messages,
            tools,
            workspace_root,
            // A bare `ai_chat` is a one-shot (the summarizer); it has no
            // conversation to continue.
            run_id: None,
            delegate_session: None,
            // A one-shot has no project approvals to carry: it is the
            // summarizer, which asks the model for prose and runs no tools.
            allowed_commands: Vec::new(),
            native_permission_mode: None,
            mcp: None,
            num_ctx,
            num_predict,
            reflection_level,
            cache_hour: false,
        },
        &on_chunk,
    )
    .await
}

#[tauri::command]
async fn list_dir(workspace_root: String, path: String) -> Result<Vec<FsEntry>, String> {
    blocking::run(move || {
        let ws = workspace::Workspace::new(&workspace_root)?;
        let path = ws.resolve_abs_read(&path)?;
        let entries = std::fs::read_dir(path).map_err(|e| format!("Unable to read folder: {e}"))?;

        let mut out = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|e| format!("Unable to read folder entry: {e}"))?;
            let file_type = entry
                .file_type()
                .map_err(|e| format!("Unable to read folder entry type: {e}"))?;
            out.push(FsEntry {
                name: entry.file_name().to_string_lossy().to_string(),
                is_directory: file_type.is_dir(),
            });
        }

        Ok(out)
    })
    .await
}

/// Read several directories in one IPC call. Returns a map of the requested
/// path → its entries; a path that fails to read maps to an empty list.
///
/// The Sidebar's periodic refresh used to issue one `list_dir` call per
/// expanded folder every three seconds — with 20 folders open that is 21 IPC
/// round trips per tick, each paying a bridge crossing, a `Workspace::new`
/// canonicalize, and a `resolve_abs_read` canonicalize. Batching collapses
/// them into one call with one canonicalize of the workspace root.
#[tauri::command]
async fn list_dir_batch(
    workspace_root: String,
    paths: Vec<String>,
) -> Result<std::collections::HashMap<String, Vec<FsEntry>>, String> {
    blocking::run(move || {
        let ws = workspace::Workspace::new(&workspace_root)?;
        let mut out = std::collections::HashMap::new();
        for path in &paths {
            let entries = match ws.resolve_abs_read(path) {
                Ok(resolved) => match std::fs::read_dir(&resolved) {
                    Ok(read) => {
                        let mut items = Vec::new();
                        for entry in read.flatten() {
                            if let Ok(ft) = entry.file_type() {
                                items.push(FsEntry {
                                    name: entry.file_name().to_string_lossy().to_string(),
                                    is_directory: ft.is_dir(),
                                });
                            }
                        }
                        items
                    }
                    Err(_) => Vec::new(),
                },
                Err(_) => Vec::new(),
            };
            out.insert(path.clone(), entries);
        }
        Ok(out)
    })
    .await
}

/// Lightweight file metadata for change detection. Returns mtime (ms since
/// epoch) and size for each path; a missing/unreadable file gets `exists:
/// false`. Used by the editor's external-change watcher so the common case
/// (no file changed) costs one tiny IPC call instead of N full-file reads.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FileMetric {
    exists: bool,
    mtime_ms: u64,
    size: u64,
}

#[tauri::command]
async fn file_metrics(
    workspace_root: String,
    paths: Vec<String>,
) -> Result<std::collections::HashMap<String, FileMetric>, String> {
    blocking::run(move || {
        let ws = workspace::Workspace::new(&workspace_root)?;
        let mut out = std::collections::HashMap::new();
        for path in &paths {
            let metric = match ws.resolve_abs_read(path) {
                Ok(resolved) => match std::fs::metadata(&resolved) {
                    Ok(md) => {
                        let mtime_ms = md
                            .modified()
                            .ok()
                            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                            .map(|d| d.as_millis() as u64)
                            .unwrap_or(0);
                        FileMetric {
                            exists: true,
                            mtime_ms,
                            size: md.len(),
                        }
                    }
                    Err(_) => FileMetric { exists: false, mtime_ms: 0, size: 0 },
                },
                Err(_) => FileMetric { exists: false, mtime_ms: 0, size: 0 },
            };
            out.insert(path.clone(), metric);
        }
        Ok(out)
    })
    .await
}

/// Read several text files in one IPC call. Returns a map of the requested
/// path → its content; a path that fails to read is omitted from the map.
/// Used by the editor's external-change watcher for files whose metadata
/// changed, collapsing N read_text_file calls into one.
#[tauri::command]
async fn read_text_files_batch(
    workspace_root: String,
    paths: Vec<String>,
) -> Result<std::collections::HashMap<String, String>, String> {
    blocking::run(move || {
        let ws = workspace::Workspace::new(&workspace_root)?;
        let mut out = std::collections::HashMap::new();
        for path in &paths {
            if let Ok(resolved) = ws.resolve_abs_read(path) {
                if let Ok(content) = ws.read_text(&resolved, workspace::Access::User) {
                    out.insert(path.clone(), content);
                }
            }
        }
        Ok(out)
    })
    .await
}

/// Folders the workspace file walk never enters.
const WALK_IGNORE: &[&str] = &[
    "node_modules", ".git", "target", "dist", "build", ".next", ".turbo",
    ".cache", "out", "coverage", ".venv", "__pycache__", ".idea",
];

const WALK_MAX_FILES: usize = 20_000;
const WALK_MAX_DEPTH: usize = 8;

/// List every file under the workspace root (relative paths, sorted), up to
/// `WALK_MAX_FILES` files and 8 levels deep, skipping well-known non-source
/// directories and other checkouts of the repository (`search::Walk`).
///
/// One call for the whole tree: a walk made of `list_dir` calls paid a bridge
/// crossing and two canonicalizes per folder.
#[tauri::command]
async fn list_workspace_files(workspace_root: String) -> Result<Vec<String>, String> {
    blocking::run(move || {
        let ws = workspace::Workspace::new(&workspace_root)?;
        let files = search::Walk {
            ignored: WALK_IGNORE,
            max_files: WALK_MAX_FILES,
            max_depth: WALK_MAX_DEPTH,
            links: true,
            skip: &|_| false,
        }
        .files(ws.root());
        let mut out: Vec<String> = files.iter().map(|path| ws.display(path)).collect();
        out.sort();
        Ok(out)
    })
    .await
}

#[tauri::command]
async fn read_text_file(workspace_root: String, path: String) -> Result<String, String> {
    blocking::run(move || {
        let ws = workspace::Workspace::new(&workspace_root)?;
        let path = ws.resolve_abs_read(&path)?;
        // User tier: the human may open their own .env; the 20 MB cap only stops
        // a file Monaco couldn't render from freezing the webview.
        ws.read_text(&path, workspace::Access::User)
    })
    .await
}

fn mime_for_path(path: &str) -> &'static str {
    match path
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "apng" => "image/apng",
        _ => "application/octet-stream",
    }
}

/// Read a workspace file as a self-contained `data:<mime>;base64,…` URI, so the
/// editor can render binary files (images) that the text reader would corrupt.
/// MIME is guessed from the extension. Capped at 20 MB to keep one huge asset
/// from bloating the IPC payload and webview memory.
#[tauri::command]
async fn read_file_data_uri(workspace_root: String, path: String) -> Result<String, String> {
    blocking::run(move || {
        use base64::Engine;
        let ws = workspace::Workspace::new(&workspace_root)?;
        let abs = ws.resolve_abs_read(&path)?;
        let meta = std::fs::metadata(&abs).map_err(|e| format!("Unable to read file: {e}"))?;
        if meta.len() > workspace::USER_MAX_READ_BYTES {
            return Err("File is too large to preview (max 20 MB).".to_string());
        }
        let bytes = std::fs::read(&abs).map_err(|e| format!("Unable to read file: {e}"))?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Ok(format!("data:{};base64,{}", mime_for_path(&path), b64))
    })
    .await
}

#[tauri::command]
async fn path_exists(workspace_root: String, path: String) -> Result<bool, String> {
    blocking::run(move || {
        let ws = workspace::Workspace::new(&workspace_root)?;
        Ok(ws.resolve_abs_readwrite(&path)?.exists())
    })
    .await
}

/// What the window last saw at a path it now saves: `{ text }`, or
/// `{ text: null }` when no file was there.
#[derive(serde::Deserialize)]
struct LastSeenText {
    text: Option<String>,
}

/// Save text. With `last_seen` the write is guarded: a file that changed since
/// is left alone, and the error says so.
#[tauri::command]
async fn write_text_file(
    workspace_root: String,
    path: String,
    content: String,
    last_seen: Option<LastSeenText>,
) -> Result<(), String> {
    blocking::run(move || save_text_file(workspace_root, path, &content, last_seen)).await
}

fn save_text_file(
    workspace_root: String,
    path: String,
    content: &str,
    last_seen: Option<LastSeenText>,
) -> Result<(), String> {
    use workspace::{Access, LastSeen};
    let ws = workspace::Workspace::new(&workspace_root)?;
    let target = ws.resolve_abs_readwrite(&path)?;
    match &last_seen {
        None => ws.write_text(&target, content, Access::User)?,
        Some(seen) => {
            let seen = seen.text.as_ref().map_or(LastSeen::Absent, |text| LastSeen::Bytes(text.as_bytes()));
            ws.write_if_unchanged(&target, content, seen, Access::User)?
        }
    }
    // The operator's save is news for every live conversation here.
    coordination::feed::record(&workspace_root, coordination::feed::FeedFact::Saved { path });
    Ok(())
}

#[tauri::command]
async fn create_entry(workspace_root: String, path: String, is_directory: bool) -> Result<(), String> {
    blocking::run(move || {
        let ws = workspace::Workspace::new(&workspace_root)?;
        let target = ws.resolve_abs_entry(&path)?;
        if target.exists() {
            return Err("An entry with that name already exists".to_string());
        }
        if is_directory {
            std::fs::create_dir(&target).map_err(|e| format!("Unable to create folder: {e}"))
        } else {
            std::fs::write(&target, "").map_err(|e| format!("Unable to create file: {e}"))
        }
    })
    .await
}

#[tauri::command]
async fn rename_entry(workspace_root: String, from: String, to: String) -> Result<(), String> {
    blocking::run(move || {
        let ws = workspace::Workspace::new(&workspace_root)?;
        let from_path = ws.resolve_abs_entry(&from)?;
        let to_path = ws.resolve_abs_entry(&to)?;
        if to_path.exists() {
            return Err("An entry with that name already exists".to_string());
        }
        std::fs::rename(&from_path, &to_path).map_err(|e| format!("Unable to rename: {e}"))
    })
    .await
}

#[tauri::command]
async fn delete_entry(workspace_root: String, path: String) -> Result<(), String> {
    blocking::run(move || {
        let ws = workspace::Workspace::new(&workspace_root)?;
        let target = ws.resolve_abs_entry(&path)?;
        ws.remove(&target, workspace::Access::User)
    })
    .await
}

/// A picture of a document Klide cannot render — a deck, a spreadsheet, a PDF.
///
/// Drawn by macOS Quick Look and remembered per file and size in `preview.rs`,
/// so the card, the viewer's canvas and its rail pay for one render each and a
/// second look is a lookup. The PNG comes back as a `data:` URI so the webview
/// needs no file access of its own.
#[tauri::command]
async fn preview_file(workspace_root: String, path: String, size: Option<u32>) -> Result<String, String> {
    blocking::run(move || {
        let ws = workspace::Workspace::new(&workspace_root)?;
        let abs = ws.resolve_abs_read(&path)?;
        if !documents::is_previewable(&abs) {
            return Err("Klide does not preview this kind of file.".to_string());
        }
        preview::data_uri(&abs, preview::clamp_size(size), preview::quick_look)
    })
    .await
}

/// What a dropped PDF became: its text, one string per page, and where the
/// original was kept (`None` when keeping it failed — the text still stages).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PdfText {
    pages: Vec<String>,
    stored: Option<String>,
}

/// The text of a PDF dropped on a composer (see `pdf_text.rs`), and the file
/// kept under `attachments/` so the conversation can open it again
/// (`attachment_store.rs`). The bytes arrive as the raw invoke body — a
/// dropped `File` has no path, and a JSON array of a few million numbers is
/// no way to carry them — so the name rides a header, percent-encoded.
#[tauri::command]
async fn pdf_extract_text(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<PdfText, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected the PDF's bytes.".to_string());
    };
    let bytes = bytes.clone();
    let name = request
        .headers()
        .get("x-klide-name")
        .and_then(|v| v.to_str().ok())
        .map(attachment_store::percent_decode)
        .unwrap_or_default();
    let root = attachment_store::root(&app)?;
    blocking::run(move || {
        let pages = pdf_text::extract_pages(&bytes)?;
        // A refused scan is never kept; a kept file that fails to write
        // costs only the way back to it, not the text.
        let stored = attachment_store::store(&root, &name, &bytes)
            .map_err(|e| eprintln!("[attachments] keeping {name} failed: {e}"))
            .ok();
        Ok(PdfText { pages, stored })
    })
    .await
}

/// The folder dropped PDFs are kept in. The renderer opens a kept file as a
/// document under this root, through the same checked commands as any other.
#[tauri::command]
async fn attachments_root(app: tauri::AppHandle) -> Result<String, String> {
    attachment_store::root(&app).map(|p| p.to_string_lossy().into_owned())
}

/// Hand a file to the application the machine already opens it with — when
/// `documents.rs` says it is a document. A folder or an unknown kind is shown
/// in Finder instead, and anything macOS would execute is refused: the click
/// on a completion card must never be the click that runs what a Run wrote.
/// The answer tells the webview which of the two happened.
#[tauri::command]
async fn open_entry(workspace_root: String, path: String) -> Result<documents::Disposition, String> {
    blocking::run(move || {
        let ws = workspace::Workspace::new(&workspace_root)?;
        let target = ws.resolve_abs_read(&path)?;
        match documents::classify(&target)? {
            documents::Disposition::Open => tauri_plugin_opener::open_path(target, None::<&str>)
                .map(|()| documents::Disposition::Open)
                .map_err(|e| format!("Unable to open this file: {e}")),
            documents::Disposition::Reveal => tauri_plugin_opener::reveal_item_in_dir(target)
                .map(|()| documents::Disposition::Reveal)
                .map_err(|e| format!("Unable to reveal in Finder: {e}")),
            documents::Disposition::Refuse(reason) => {
                Err(format!("Klide does not launch this file. {reason}"))
            }
        }
    })
    .await
}

#[tauri::command]
async fn reveal_entry(workspace_root: String, path: String) -> Result<(), String> {
    blocking::run(move || {
        let ws = workspace::Workspace::new(&workspace_root)?;
        let target = ws.resolve_abs_read(&path)?;
        tauri_plugin_opener::reveal_item_in_dir(target)
            .map_err(|e| format!("Unable to reveal in Finder: {e}"))
    })
    .await
}

// ── Agent runs aggregation ──────────────────────────────────────────────
// Mission Control's board: every run a delegate CLI left on disk, plus the
// parent links recorded at dispatch time. All per-CLI discovery and parsing
// lives behind the Delegate seam (src/delegate/); these commands only add
// the Tauri glue.

use crate::delegate::{AgentRun, RunMessage};

/// Paging the board walks the delegate log directories and parses transcripts —
/// filesystem work measured in hundreds of megabytes on a busy machine. A sync
/// command would do all of that **on the main thread** and freeze the webview
/// (the `gh pr list` lesson), so the scan goes to the blocking pool and the
/// command only awaits it.
#[tauri::command]
async fn list_agent_runs(
    app: tauri::AppHandle,
    limit: Option<usize>,
    offset: Option<usize>,
    workspace_root: Option<String>,
) -> Result<Vec<AgentRun>, String> {
    let limit = limit.unwrap_or(10);
    let offset = offset.unwrap_or(0);
    let scope = workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|root| !root.is_empty())
        .map(str::to_string);
    // The spawn-mapping read and the scrollback-meta scan are filesystem work
    // too, so they ride the same blocking closure rather than running after
    // the await on the runtime thread.
    let scan_app = app.clone();
    let (mut runs, (by_delegate, by_external), hosted_statuses, mission_parents) = blocking::run(move || {
        let env = delegate::ProcessEnv;
        let mut mission_parents = std::collections::HashMap::new();
        let runs = match scope {
            Some(root) => {
                let mut roots = vec![delegate::normalize_path(&root)];
                // Use the journal even after acceptance removes an attempt's checkout.
                for bundle in missions::list_missions(&root).unwrap_or_default() {
                    for line in bundle.events {
                        if let missions::MissionEvent::AttemptCheckoutPrepared { path, .. } = line.event {
                            let path = delegate::normalize_path(&path);
                            if let Some(parent) = &bundle.mission.coordinator_run_id {
                                mission_parents.insert(path.clone(), parent.clone());
                            }
                            roots.push(path);
                        }
                    }
                }
                if roots.len() == 1 {
                    delegate::list_runs_for_workspace(&env, limit, offset, &roots[0])
                } else {
                    let roots = roots.iter().map(String::as_str).collect::<Vec<_>>();
                    delegate::list_runs_in_workspaces(&env, limit, offset, &roots)
                }
            }
            None => delegate::list_runs(&env, limit, offset),
        };
        // Inject parent ids from the spawn mappings recorded at dispatch time.
        // Try by Klide's internal ID first, then by the external session ID
        // (for cases where the CLI created its own session id different from
        // the one we passed to delegate_pty_spawn).
        Ok((
            runs,
            crate::pty::read_delegate_sessions_by_id(&scan_app),
            crate::pty::historical_delegate_statuses(&scan_app),
            mission_parents,
        ))
    })
    .await?;
    for run in runs.iter_mut() {
        // Evidence: surface the linked git worktree a run executed in (when its
        // cwd is one), so the board can answer "where did this happen?".
        crate::delegate::fill_worktree_evidence(&mut run.worktree, run.cwd.as_deref());
        // Adapter transcripts cover sessions launched anywhere. When Klide
        // hosted this exact provider thread, its hook/PTY exit record is the
        // higher-fidelity lifecycle source and settles stale rows immediately.
        if let Some(status) = hosted_statuses.get(&(run.source.clone(), run.id.clone())) {
            run.status = status.clone();
        }
        if run.parent_id.is_none() {
            if let Some(mapping) = by_delegate
                .get(&run.id)
                .or_else(|| by_external.get(&run.id))
            {
                run.parent_id = Some(mapping.parent_id.clone());
            } else if let Some(parent) = run.cwd.as_deref()
                .map(delegate::normalize_path)
                .and_then(|path| mission_parents.get(&path))
            {
                run.parent_id = Some(parent.clone());
            }
        }
    }
    Ok(runs)
}

/// Sandbox: only ever read a Delegate's own sessions directory — the roots
/// come from the adapters, so a moved home (`CODEX_HOME`) is honoured here
/// too. Both sides are canonicalized before the containment check — a raw
/// `starts_with` would pass `<sessions>/../../etc/x` (the prefix matches
/// textually while `..` escapes it) and would follow a symlink planted
/// inside a log dir.
fn resolve_agent_log_path(env: &dyn delegate::Env, path: &str) -> Result<std::path::PathBuf, String> {
    let canonical = std::path::Path::new(path)
        .canonicalize()
        .map_err(|e| format!("Unable to resolve run path: {e}"))?;
    let inside = delegate::ALL
        .iter()
        .filter(|d| d.run_key_is_path())
        .filter_map(|d| d.sessions_dir(env))
        .any(|root| delegate::home::is_under(&root, &canonical));
    if inside {
        Ok(canonical)
    } else {
        Err("Path is outside the agent log directories".to_string())
    }
}

#[tauri::command]
async fn read_agent_run(path: String, source: String) -> Result<Vec<RunMessage>, String> {
    blocking::run(move || {
        let env = delegate::ProcessEnv;
        // Route through the registry so every delegate uses its own parser — an
        // unknown source errors loudly instead of being mis-read as Claude.
        let adapter = delegate::lookup(&source)
            .ok_or_else(|| format!("No delegate adapter for source: {source}"))?;
        // A key that is a transcript path must sit inside the adapter's own
        // sessions dir; a key that is a session id (OpenCode's, looked up in
        // its DB) has no path to contain and goes to the parser as is.
        let key = if adapter.run_key_is_path() {
            resolve_agent_log_path(&env, &path)?.to_string_lossy().to_string()
        } else {
            path
        };
        adapter.read_run(&env, &key)
    })
    .await
}

/// The Delegate CLIs Klide knows, as the facts a surface shows: id, name,
/// binary, whether logins can be switched. `src/delegates.ts` keeps a pinned
/// mirror for the synchronous callers (type unions, label maps); this is the
/// same list over the wire. Pure — no IO, so nothing to send to the pool.
#[tauri::command]
async fn delegate_catalog() -> Vec<delegate::DelegateFacts> {
    delegate::catalog()
}

/// One Delegate session by the id its CLI resumes it under — the row Mission
/// Control would show for it, or `None`. What "Continue in Focus" needs to
/// carry a `klide://resume` / `open_cli_session` target into a conversation.
/// A stat walk plus one parse, on the blocking pool.
#[tauri::command]
async fn delegate_run_lookup(provider: String, session: String) -> Result<Option<delegate::AgentRun>, String> {
    blocking::run(move || Ok(delegate::find_run(&delegate::ProcessEnv, &provider, &session))).await
}

/// One tick of following a CLI session a terminal is driving, for the
/// conversation that carried it in (`continueRunInFocus`): status against the
/// clock, and the folded transcript only when it moved since `seen`. A stat
/// per tick, a parse when the file grew, on the blocking pool.
#[tauri::command]
async fn delegate_session_tail(provider: String, session: String, seen: Option<String>) -> Result<Option<delegate::SessionTail>, String> {
    blocking::run(move || delegate::session_tail(&delegate::ProcessEnv, &provider, &session, seen.as_deref())).await
}

/// The `/` commands a delegate CLI answers itself in this workspace, for the
/// composer's menu. Async and non-blocking: the one probe is a tokio child.
#[tauri::command]
async fn delegate_slash_commands(provider: String, workspace_root: String) -> Result<delegate::CliCommands, String> {
    let adapter = delegate::lookup(&provider).ok_or_else(|| format!("No delegate adapter for {provider}"))?;
    delegate::cli_commands(adapter, &workspace_root).await
}

/// Claude Code's current settings for the `/config` card (see
/// `delegate::claude_code_settings`).
#[tauri::command]
async fn claude_code_settings(workspace_root: String) -> Result<std::collections::HashMap<String, serde_json::Value>, String> {
    blocking::run(move || Ok(delegate::claude_code_settings(&delegate::ProcessEnv, &workspace_root)))
    .await
}

/// True when the process was launched by the bundle verification script
/// (scripts/verify-bundle.sh) rather than by a user.
fn smoke_test_mode() -> bool {
    std::env::var("KLIDE_SMOKE").as_deref() == Ok("1")
}

/// True in the development-only design-parity build (`--features
/// design-parity`): the window shows synthetic fixtures, so live sessions,
/// connectors and schedules stay off. Always false in release.
fn design_parity_mode() -> bool {
    #[cfg(debug_assertions)]
    { return design_parity::enabled(); }
    #[cfg(not(debug_assertions))]
    { false }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// Every fixed menu item, paired with the event it emits.
///
/// `build_app_menu` declares these ids and `on_menu_event` dispatched them ~180
/// lines apart, as two hand-maintained lists of the same strings. A typo in
/// either produced a menu item that silently did nothing — no error, no warning,
/// and the id it should have matched sat in the other list looking correct.
/// `every_menu_id_has_a_handler` reads this file's own source and fails if a
/// `with_id` literal is missing here.
///
/// Note `settings` emits `menu:open-settings`: the id and the event genuinely
/// differ, which is the kind of detail a second hand-written list gets wrong.
///
/// The project-switching entries are deliberately absent — they are dynamic
/// (`project:<path>` / `switch:<path>`) and dispatched by prefix.
const MENU_ITEMS: &[(&str, &str)] = &[
    ("command-palette", "menu:command-palette"),
    ("find-in-files", "menu:find-in-files"),
    ("toggle-terminal", "menu:toggle-terminal"),
    ("toggle-search", "menu:toggle-search"),
    ("zoom-in", "menu:zoom-in"),
    ("zoom-out", "menu:zoom-out"),
    ("zoom-reset", "menu:zoom-reset"),
    ("settings", "menu:open-settings"),
    ("close-tab", "menu:close-tab"),
    ("close-window", "menu:close-window"),
    ("open-folder", "menu:open-folder"),
    ("save", "menu:save"),
    ("welcome-screen", "menu:welcome-screen"),
];

/// Builds the whole application menu, Projects submenu included.
///
/// One owner on purpose. The Projects list used to be appended from the
/// frontend via `Menu.default().append(...).setAsAppMenu()`, but `Menu.default()`
/// is Tauri's *stock* menu — on macOS its File submenu holds nothing but Close
/// Window. So every rebuild (mount, and any change to recents or the active
/// project) silently replaced this menu with the stock one, taking Open Folder,
/// Save, Close Tab, Find in Files, the Command Palette and Settings with it.
/// The frontend now calls `menu_sync_projects` and Rust stays the only writer.
fn build_app_menu<R: tauri::Runtime>(
    handle: &tauri::AppHandle<R>,
    projects: &[String],
    active: Option<&str>,
) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{
        CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder,
    };

    let klide_menu = SubmenuBuilder::new(handle, "Klide")
        .item(
            &MenuItemBuilder::with_id("settings", "Settings…")
                .accelerator("CmdOrCtrl+,")
                .build(handle)?,
        )
        .separator()
        .item(&PredefinedMenuItem::hide(handle, None)?)
        .item(&PredefinedMenuItem::hide_others(handle, None)?)
        .item(&PredefinedMenuItem::show_all(handle, None)?)
        .separator()
        .item(&PredefinedMenuItem::quit(handle, None)?)
        .build()?;

    // Recents live here as well as in Projects: File ▸ Open Recent is where
    // macOS users look for them, and it costs nothing to list them twice.
    let mut open_recent = SubmenuBuilder::new(handle, "Open Recent");
    for path in projects {
        open_recent = open_recent.item(
            &CheckMenuItemBuilder::with_id(
                format!("project:{path}"),
                path.rsplit('/').find(|s| !s.is_empty()).unwrap_or(path),
            )
            .checked(active == Some(path.as_str()))
            .build(handle)?,
        );
    }
    let open_recent = open_recent.build()?;

    let file_menu = SubmenuBuilder::new(handle, "File")
        .item(
            &MenuItemBuilder::with_id("open-folder", "Open Project…")
                .accelerator("CmdOrCtrl+O")
                .build(handle)?,
        )
        .item(&open_recent)
        .separator()
        .item(
            &MenuItemBuilder::with_id("save", "Save")
                .accelerator("CmdOrCtrl+S")
                .build(handle)?,
        )
        .separator()
        .item(&MenuItemBuilder::with_id("welcome-screen", "Close Project").build(handle)?)
        .item(
            &MenuItemBuilder::with_id("close-tab", "Close Tab")
                .accelerator("CmdOrCtrl+W")
                .build(handle)?,
        )
        .item(
            &MenuItemBuilder::with_id("close-window", "Close Window")
                .accelerator("CmdOrCtrl+Shift+W")
                .build(handle)?,
        )
        .build()?;

    let edit_menu = SubmenuBuilder::new(handle, "Edit")
        .item(&PredefinedMenuItem::undo(handle, None)?)
        .item(&PredefinedMenuItem::redo(handle, None)?)
        .separator()
        .item(&PredefinedMenuItem::cut(handle, None)?)
        .item(&PredefinedMenuItem::copy(handle, None)?)
        .item(&PredefinedMenuItem::paste(handle, None)?)
        .item(&PredefinedMenuItem::select_all(handle, None)?)
        .separator()
        .item(
            &MenuItemBuilder::with_id("find-in-files", "Find in Files…")
                .accelerator("CmdOrCtrl+Shift+F")
                .build(handle)?,
        )
        .build()?;

    let view_menu = SubmenuBuilder::new(handle, "View")
        .item(
            &MenuItemBuilder::with_id("command-palette", "Command Palette…")
                .accelerator("CmdOrCtrl+Shift+P")
                .build(handle)?,
        )
        .item(
            &MenuItemBuilder::with_id("toggle-terminal", "Toggle Terminal")
                .accelerator("CmdOrCtrl+`")
                .build(handle)?,
        )
        .item(&MenuItemBuilder::with_id("toggle-search", "Toggle Search Panel").build(handle)?)
        .separator()
        .item(
            &MenuItemBuilder::with_id("zoom-reset", "Default Size")
                .accelerator("CmdOrCtrl+0")
                .build(handle)?,
        )
        .item(
            &MenuItemBuilder::with_id("zoom-in", "Zoom In")
                .accelerator("CmdOrCtrl+=")
                .build(handle)?,
        )
        .item(
            &MenuItemBuilder::with_id("zoom-out", "Zoom Out")
                .accelerator("CmdOrCtrl+-")
                .build(handle)?,
        )
        .separator()
        .item(&PredefinedMenuItem::fullscreen(handle, None)?)
        .build()?;

    let mut projects_menu = SubmenuBuilder::new(handle, "Projects");
    for path in projects {
        projects_menu = projects_menu.item(
            &CheckMenuItemBuilder::with_id(
                // Distinct id space from Open Recent, or the two entries for the
                // same project collide and only one of them fires.
                format!("switch:{path}"),
                path.rsplit('/').find(|s| !s.is_empty()).unwrap_or(path),
            )
            .checked(active == Some(path.as_str()))
            .build(handle)?,
        );
    }
    if !projects.is_empty() {
        projects_menu = projects_menu.separator();
    }
    let projects_menu = projects_menu
        .item(&MenuItemBuilder::with_id("open-folder", "Open Project…").build(handle)?)
        .item(&MenuItemBuilder::with_id("welcome-screen", "Welcome Screen").build(handle)?)
        .build()?;

    MenuBuilder::new(handle)
        .item(&klide_menu)
        .item(&file_menu)
        .item(&edit_menu)
        .item(&view_menu)
        .item(&projects_menu)
        .build()
}

/// Rebuild the menu with the current recents. Called by the frontend whenever
/// the recents list or the active project changes.
#[tauri::command]
fn menu_sync_projects(
    app: tauri::AppHandle,
    projects: Vec<String>,
    active: Option<String>,
) -> Result<(), String> {
    let menu = build_app_menu(&app, &projects, active.as_deref()).map_err(|e| e.to_string())?;
    app.set_menu(menu).map_err(|e| e.to_string())?;
    Ok(())
}

/// Sets the size of the whole interface. The frontend keeps the chosen value
/// and sends it here at startup and on every change (`src/appZoom.ts`).
#[tauri::command]
fn set_app_zoom(window: tauri::WebviewWindow, factor: f64) -> Result<(), String> {
    window.set_zoom(factor.clamp(0.5, 2.0)).map_err(|e| e.to_string())
}

fn app_context() -> tauri::Context<tauri::Wry> {
    #[cfg(all(feature = "design-parity", not(debug_assertions)))]
    compile_error!("design-parity is a development-only feature");
    // With `design-parity`, build.rs hands codegen the parity file as
    // TAURI_CONFIG — a merge patch over tauri.conf.json, so version, plugins
    // and bundle stay the app's own and only the overrides change.
    tauri::generate_context!()
}

pub use agent::command_env::forget_launching_session;

pub fn run() {
    // Read now: later, an update could already have replaced the file.
    crate::pty_wire::build_id();
    tauri::Builder::default()
        .manage(PtyState::default())
        .manage(crate::pty_host::SessionHost::default())
        .manage(pty::DaemonBridge::default())
        .manage(delegate::status::DelegateStatusState::default())
        .manage(agent::AgentSupervisorState::default())
        .manage(coordination::CoordinationStoreState::default())
        .manage(coordination_bridge::CoordinationBridgeState::default())
        .manage(missions::MissionStoreState::default())
        .manage(local_servers::LocalServerState::default())
        .plugin(tauri_plugin_dialog::init())
        // The crate's `open_path` / `reveal_item_in_dir` are called directly
        // from Rust above and need no registration — but the frontend's
        // `openUrl` is an IPC call to `plugin:opener|open_url`, and that
        // handler only exists once the plugin is initialized here. Without
        // this line a link in an answer answers "plugin opener not found".
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_deep_link::init())
        // KLIDE_SMOKE=1 is the bundle boot check (scripts/verify-bundle.sh):
        // the frontend finishing its first page load proves the packaged
        // binary, its dylibs, the webview entitlements, and the embedded
        // assets all work — the failure classes a signed-but-broken bundle
        // exhibits. Print the marker the script greps for and leave.
        .on_page_load(|_webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished && smoke_test_mode() {
                println!("KLIDE_SMOKE_OK");
                let _ = std::io::Write::flush(&mut std::io::stdout());
                // Hard exit on purpose: a smoke boot must terminate
                // deterministically, never hang in teardown.
                std::process::exit(0);
            }
        })
        .setup(|app| {
            use tauri::Manager;

            let handle = app.handle();

            // Something tried to run in a folder nobody trusted: the page shows
            // the trust notification again.
            {
                let app = handle.clone();
                git::cmd::on_restricted_attempt(Box::new(move |dir, paused| {
                    let _ = app.emit(
                        "workspace-trust:attempt",
                        serde_json::json!({ "root": dir.to_string_lossy(), "gitPaused": paused }),
                    );
                }));
            }

            // `klide://` links: a link that launched the app, then every one
            // that arrives while it runs. deep_link.rs parses and queues them.
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let links = handle.clone();
                app.deep_link().on_open_url(move |event| {
                    deep_link::receive(&links, event.urls().into_iter().map(|u| u.to_string()));
                });
                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    deep_link::receive(handle, urls.into_iter().map(|u| u.to_string()));
                }
            }
            #[cfg(target_os = "macos")]
            mobility::watch(handle.clone());

            // The login shell's environment for agent commands, captured now
            // so the first command of the session doesn't wait for it.
            agent::command_env::warm();

            // Persistent delegate sessions: reconnect to (or start) the ptyd
            // daemon when the toggle was left on last session. Skipped during
            // the smoke boot so a release check never touches live sessions.
            if !smoke_test_mode() && !design_parity_mode() {
                pty::init_daemon_bridge(handle.clone());
                // And republish the coordination bridge's endpoint, so those
                // sessions' agent tools reach this process, not the last one.
                pty::init_coordination_bridge(handle);
                // Start enabled connectors now, so the first Run doesn't wait
                // on an `npx` cold start.
                connector_pool::warm();
                agent::schedules::start(handle.clone());
                agent::ci_watch::start(handle.clone());
            }

            // Open at a comfortable fraction of the display the window lands on,
            // centered — like a native macOS app, rather than a fixed pixel size
            // that's cramped on a large screen and oversized on a laptop. The
            // window starts hidden (tauri.conf.json `visible: false`) so the user
            // never sees it snap from the config size to this one. Panels then
            // lay out against the real size (the workbench ResizeObserver clamps
            // every rect to it — see usePanelLayout).
            if let Some(window) = app.get_webview_window("main") {
                let monitor = window
                    .current_monitor()
                    .ok()
                    .flatten()
                    .or_else(|| window.primary_monitor().ok().flatten());
                if let Some(monitor) = monitor {
                    let screen = monitor.size().to_logical::<f64>(monitor.scale_factor());
                    // ~80% wide / ~85% tall leaves room for the menu bar + Dock,
                    // clamped so it never goes below the min size or absurdly big.
                    let w = (screen.width * 0.80).clamp(960.0, 1600.0);
                    let h = (screen.height * 0.85).clamp(640.0, 1040.0);
                    let _ = window.set_size(tauri::LogicalSize::new(w, h));
                }
                let _ = window.center();
                // Smoke boot stays invisible: the webview loads (and fires
                // on_page_load) without the window ever being shown.
                if !smoke_test_mode() {
                    let _ = window.show();
                    // Showing is not activating. A window shown while Klide is
                    // not the active app can leave WebKit thinking the page is
                    // hidden, which freezes its animation timeline at frame 0 —
                    // the Welcome fade-ins hold at opacity 0 and the window
                    // paints blank until something brings it to the front.
                    let _ = window.set_focus();
                }
            }

            let menu = build_app_menu(handle, &[], None)?;
            #[cfg(debug_assertions)]
            if design_parity_mode() { menu.append(&design_parity::menu(handle)?)?; }
            app.set_menu(menu)?;

            app.on_menu_event(move |_app_handle, event| {
                let id = event.id().as_ref();
                #[cfg(debug_assertions)]
                if design_parity_mode() && design_parity::handle(_app_handle, id) { return; }
                if let Some((_, event)) = MENU_ITEMS.iter().find(|(item, _)| *item == id) {
                    let _ = _app_handle.emit(*event, ());
                    return;
                }
                // Both the File ▸ Open Recent entries and the Projects menu
                // switch projects; they only differ by id prefix so the two
                // copies of a project do not collide.
                if let Some(path) = id
                    .strip_prefix("project:")
                    .or_else(|| id.strip_prefix("switch:"))
                {
                    let _ = _app_handle.emit("menu:open-project", path.to_string());
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            visual_export::save_visual_png,
            #[cfg(unix)]
            companion::companion_state,
            #[cfg(unix)]
            companion::companion_start,
            #[cfg(unix)]
            companion::companion_stop,
            #[cfg(unix)]
            companion::companion_start_on_machine,
            #[cfg(unix)]
            companion::companion_stop_on_machine,
            #[cfg(unix)]
            companion::companion_revoke,
            #[cfg(unix)]
            companion::companion_started,
            #[cfg(unix)]
            companion::companion_started_listed,
            #[cfg(unix)]
            companion::companion_readiness,
            pty_spawn,
            pty::pty_restore,
            pty::pty_resume_list,
            pty::pty_resume_report,
            pty_resize,
            pty_write,
            pty_close,
            delegate_pty_spawn,
            delegate_pty_write,
            delegate_pty_resize,
            delegate_pty_stop,
            delegate_daemon_status,
            delegate_daemon_set_enabled,
            delegate_pty_snapshot,
            delegate_pty_live_sessions,
            delegate_pty_recent_sessions,
            list_dir,
            list_dir_batch,
            list_workspace_files,
            file_metrics,
            read_text_files_batch,
            read_text_file,
            read_file_data_uri,
            favicons::favicon_for,
            spreadsheet::save_spreadsheet,
            spreadsheet::spreadsheet_version,
            path_exists,
            write_text_file,
            create_entry,
            rename_entry,
            delete_entry,
            open_entry,
            preview_file,
            pdf_extract_text,
            attachments_root,
            reveal_entry,
            conversation_store::conversations_load,
            conversation_store::conversations_write,
            conversation_export::conversations_export,
            design_canvas::design_canvas_open,
            design_canvas::design_canvas_close,
            design_canvas::design_canvas_alive,
            preview_snapshot::preview_snapshot,
            design_canvas::design_canvas_candidates,
            design_canvas::design_dev_run,
            design_canvas::design_dev_status,
            design_canvas::design_dev_stop,
            storage::app_storage_dirs,
            storage::app_storage_conversations,
            storage::app_storage_delete_conversation,
            storage::app_storage_reveal,
            storage::app_storage_set_runs_dir,
            storage::app_storage_reset_runs_dir,
            git::git_status,
            lsp::lsp_start,
            lsp::lsp_send,
            lsp::lsp_stop,
            workspace_trust::workspace_trust_status,
            workspace_trust::workspace_trust_grant,
            workspace_trust::workspace_trust_migrate,
            workspace_trust::workspace_trust_list,
            workspace_trust::workspace_trust_revoke,
            git::git_stage,
            git::git_unstage,
            git::git_commit,
            git::git_diff,
            git::git_diffs,
            git::git_branch_diff,
            list_agent_runs,
            read_agent_run,
            delegate_slash_commands,
            delegate_catalog,
            delegate_run_lookup,
            delegate_session_tail,
            claude_code_settings,
            providers::ai_list_providers,
            models::ai_provider_models,
            models::ai_provider_credits,
            models::ai_provider_model_meta,
            ai_subscription_status,
            command_sandbox_status,
            command_sandbox_set,
            code_mode_status,
            code_mode_set,
            hermes_read_settings,
            hermes_source_support,
            harness_source_support,
            harness_source_models,
            harness_nous_login,
            hermes_save_settings,
            hermes_clear_settings,
            hermes_env_overrides,
            hermes_env_align,
            hermes_own_setup,
            hermes_set_own_model,
            cli_update::cli_versions,
            cli_update::cli_version,
            cli_update::cli_check_updates,
            cli_update::cli_update,
            app_user_info,
            menu_sync_projects,
            set_app_zoom,
            models::ai_model_capabilities,
            models::ai_context_window,
            models::ai_model_supports_tools,
            models::ai_model_supports_vision,
            agent::sight::ai_sight_eyes,
            models::ai_model_supports_reflection,
            models::ai_model_reflection_levels,
            models::ai_count_tokens,
            ai_list_tools,
            ai_tool_catalog,
            search_in_files,
            ai_provider_key_status,
            ai_provider_endpoint_status,
            ai_set_provider_endpoint_value,
            ai_set_provider_key,
            ai_clear_provider_key,
            ai_set_provider_key_reference,
            ai_clear_provider_key_reference,
            provider_keys_list,
            provider_keys_add,
            provider_keys_set_main,
            provider_keys_remove,
            ai_model_pricing,
            custom_provider_list,
            custom_provider_upsert,
            self_hosted_probe::custom_provider_probe,
            custom_provider_remove,
            custom_cli_list,
            machines::machines_list,
            machine_inference::machine_key_sync,
            machine_endpoints::machine_share_endpoints,
            machine_github::klide_bot_app_settings,
            machine_github::klide_bot_app_choose_key,
            machine_github::klide_bot_app_set_id,
            machine_github::klide_bot_app_remove_key,
            machine_github::machine_github_bot,
            machines::machine_save,
            machines::machine_remove,
            machines::machine_check,
            machine_project::machine_prepare_project,
            machine_discovery::machine_discover,
            machine_discovery::machine_tailscale_ready,
            machine_install::machine_install_host,
            machine_install::machine_prepare_host,
            machine_setup::machine_setup_spawn,
            machine_setup::machine_setup_close,
            machine_files::machine_remote_directories,
            machine_files::machine_remote_create_directory,
            machine_repository::machine_repository_context,
            machine_repository::machine_repository_connect,
            machine_repository::machine_repository_configure,
            machine_repository::machine_github_accounts,
            machine_repository::machine_github_logout,
            agent::remote_machine::machine_run_changes,
            agent::remote_machine::peer::approve_machine_question,
            agent::remote_machine::agent_move_conversation,
            agent::remote_machine::agent_bring_back_conversation,
            agent::placement::agent_conversation_placements,
            agent::remote_machine::continuity::machine_conversations,
            agent::remote_machine::continuity::open_machine_conversation,
            custom_cli_upsert,
            custom_cli_remove,
            accounts_list,
            usage_snapshot,
            account_save_current,
            account_activate,
            delegate_save_api_key,
            set_active_workspace,
            ai_chat,
            llamacpp_setup::ai_llamacpp_install,
            local_model_catalog::ai_local_model_catalog,
            registry_models::ai_llamacpp_discover_models,
            llamacpp_models::ai_llamacpp_setup_info,
            llamacpp_models::ai_llamacpp_select_model,
            local_onboarding::ai_local_model_options,
            local_onboarding::ai_test_local_model,
            local_servers::ai_local_server_start,
            local_servers::ai_local_server_stop,
            local_servers::ai_local_server_status,
            local_servers::ai_local_server_details,
            local_setup::ai_local_setup_progress,
            local_servers::ollama_account_status,
            gateway::gateway_status,
            gateway::gateway_start,
            gateway::gateway_stop,
            connectors::connectors_list,
            connectors::connectors_upsert,
            connectors::connectors_remove,
            connectors::connectors_discover,
            connectors::connectors_probe,
            deep_link::deep_link_take,
            mobility::take_move_request,
            agent::remote_machine::general::native_move_workspace,
            services_menu::services_ask_kit_status,
            services_menu::services_ask_kit_set,
            mobility_clients::mobility_clients,
            klide_skill::klide_skill_status,
            klide_skill::klide_skill_set,
            connectors::connectors_add_github,
            connectors::connectors_status,
            connectors::connectors_sign_in,
            connectors::connectors_sign_in_cancel,
            connectors::connectors_sign_out,
            #[cfg(debug_assertions)]
            agent::design_feedback::agent_prepare_design_review,
            #[cfg(debug_assertions)]
            agent::design_feedback::agent_start_design_review,
            agent::agent_start_run,
            agent::schedules::agent_schedule_create,
            bot_settings::klide_bot_settings,
            bot_settings::klide_bot_set_model,
            bot_mentions::klide_bot_mentions,
            bot_mentions::klide_bot_look,
            agent::ci_watch::ci_watch_get,
            agent::ci_watch::ci_watch_set,
            agent::ci_watch::klide_bot_notify_opened,
            agent::ci_watch::klide_bot_notify_set,
            agent::ci_watch::klide_bot_notify_get,
            agent::ci_watch::ci_watch_take,
            agent::ci_watch::ci_watch_fix_prepare,
            agent::schedules::agent_schedule_update,
            agent::schedules::agent_schedule_list,
            agent::schedules::agent_schedule_list_machine,
            agent::schedules::agent_schedule_history,
            agent::schedules::agent_schedule_report,
            scheduled_service::agent_schedule_service_status,
            scheduled_service::agent_schedule_service_enable,
            agent::schedules::agent_schedule_action,
            agent::agent_resolve_permission,
            agent::agent_set_command_policy,
            agent::agent_set_edit_policy,
            agent::agent_notify_mac,
            agent::worker_slots::agent_worker_capacity,
            agent::agent_resolve_diff,
            agent::agent_resolve_question,
            agent::preview_inspect::agent_preview_asking,
            agent::preview_inspect::agent_preview_claim,
            agent::preview_inspect::agent_preview_reply,
            agent::agent_compact_conversation,
            agent::agent_abort_run,
            agent::agent_run_status,
            agent::agent_worker_statuses,
            agent::agent_list_observers,
            agent::agent_observer_github,
            agent::agent_delegate_github_watch,
            agent::agent_stop_observer,
            agent::agent_release_conversation,
            agent::agent_list_runs,
            agent::agent_run_origins,
            agent::agent_read_run,
            run_documents::agent_run_document_references,
            agent::agent_export_evidence,
            agent::checkpoints::agent_list_checkpoints,
            agent::checkpoints::agent_revert_checkpoint,
            agent::checkpoints::agent_revert_run_checkpoints,
            agent::checkpoints::agent_accept_run_checkpoints,
            skills::install_skill,
            skills::uninstall_skill,
            skills::list_filesystem_skills,
            memory::proposals::memory_proposals_list,
            memory::proposals::memory_proposal_review,
            memory::proposals::memory_propose_from_conversation,
            memory::rules::memory_promote,
            memory::tidy::memory_tidy,
            memory::tidy::memory_tidy_apply,
            memory_write,
            memory_list,
            memory_read,
            coordination::coordination_apply_command,
            coordination::coordination_snapshot,
            coordination::coordination_events,
            missions::mission_create,
            missions::mission_list,
            missions::mission_list_for_coordinator,
            missions::mission_save_task,
            missions::mission_approve,
            missions::mission_set_policy,
            missions::mission_request_task,
            missions::mission_review_attempt,
            git::github::create_pr,
            git::git_log,
            git::git_graph,
            git::git_commit_details,
            git::github::github_current_user,
            git::github::github_accounts,
            git::github::github_sign_in,
            git::github::github_repositories,
            git::github::github_set_account,
            git::github::github_commit_avatars,
            git::recaps::github_recaps,
            git::recaps::github_recap_merge,
            git::recaps::github_recap_request_fix,
            git::git_checkout_branch,
            git::git_fetch,
            git::git_pull,
            git::git_push,
            git::git_discard,
            git::git_stash,
            git::git_stash_list,
            git::github::git_pr_list,
            git::github::git_pr_view,
            git::github::git_pr_diff,
            git::github::git_pr_extras,
            git::github::git_pr_ready,
            git::github::git_pr_comment,
            git::github::git_pr_checkout,
            git::github::git_pr_merge,
            git::github::git_pr_open,
            git::github::git_pr_merged,
            git::outcomes::run_outcomes,
            git::git_worktree_add,
            git::git_worktree_list,
            git::git_worktree_merge,
            git::git_worktree_remove,
            git::project_create,
            git::project_clone
        ])
        .build(app_context())
        .expect("error while building tauri application")
        .run(|_, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                agent::shutdown_observers();
                connector_pool::shutdown();
                model_source_bridge::shutdown();
                claude_nous_bridge::shutdown();
                design_canvas::stop_dev();
                lsp::shutdown();
            }
        });
}

#[cfg(test)]
mod agent_log_path_tests {
    use super::resolve_agent_log_path;

    #[test]
    fn resolves_only_inside_the_known_log_dirs() {
        use crate::delegate::Delegate;
        let home = std::env::temp_dir().join(format!("klide-loghome-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let env = crate::delegate::home::test_env(&home);
        let logs = crate::delegate::ClaudeCode.sessions_dir(&env).unwrap();
        std::fs::create_dir_all(&logs).unwrap();
        let transcript = logs.join("run.jsonl");
        std::fs::write(&transcript, "{}").unwrap();
        let outside = home.join("secret.txt");
        std::fs::write(&outside, "x").unwrap();

        // A real transcript resolves.
        assert!(resolve_agent_log_path(&env, &transcript.to_string_lossy()).is_ok());
        // `..` escapes are caught even though the raw prefix matches.
        let traversal = format!("{}/../../secret.txt", logs.display());
        assert!(resolve_agent_log_path(&env, &traversal).is_err());
        // Paths outside the log dirs are refused.
        assert!(resolve_agent_log_path(&env, &outside.to_string_lossy()).is_err());
        // A symlink planted inside a log dir pointing outside is refused.
        #[cfg(unix)]
        {
            let link = logs.join("link.jsonl");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(resolve_agent_log_path(&env, &link.to_string_lossy()).is_err());
        }
        // A moved Codex home is honoured: its rollouts resolve, ~/.codex's don't.
        let moved = home.join("codex-elsewhere");
        let env = env.set("CODEX_HOME", &moved);
        let rollouts = crate::delegate::Codex.sessions_dir(&env).unwrap();
        std::fs::create_dir_all(&rollouts).unwrap();
        let rollout = rollouts.join("rollout-1.jsonl");
        std::fs::write(&rollout, "{}").unwrap();
        assert!(resolve_agent_log_path(&env, &rollout.to_string_lossy()).is_ok());
        let stale = crate::delegate::Codex
            .sessions_dir(&crate::delegate::home::test_env(&home))
            .unwrap();
        std::fs::create_dir_all(&stale).unwrap();
        std::fs::write(stale.join("old.jsonl"), "{}").unwrap();
        assert!(resolve_agent_log_path(&env, &stale.join("old.jsonl").to_string_lossy()).is_err());

        let _ = std::fs::remove_dir_all(&home);
    }
}

#[cfg(test)]
mod menu_tests {
    use super::MENU_ITEMS;

    #[test]
    fn every_menu_id_has_a_handler() {
        // Two hand-maintained lists of the same strings, ~180 lines apart, is
        // how a menu item ends up doing nothing at all: no error, no warning,
        // and the id it should have matched sitting in the other list looking
        // perfectly correct. `MENU_ITEMS` is now the only list, and this reads
        // the builder's own source to keep it complete.
        let src = include_str!("lib.rs");
        let body = &src[..src.find("mod menu_tests").expect("this module")];

        let needle = "with_id(\"";
        let mut declared: Vec<&str> = Vec::new();
        for (idx, _) in body.match_indices(needle) {
            let rest = &body[idx + needle.len()..];
            declared.push(&rest[..rest.find('"').expect("closing quote")]);
        }
        declared.sort_unstable();
        declared.dedup();
        assert!(
            declared.len() >= 9,
            "only found {} menu ids — the parse is wrong, not the code",
            declared.len()
        );

        let missing: Vec<&&str> = declared
            .iter()
            .filter(|id| !MENU_ITEMS.iter().any(|(item, _)| item == *id))
            .collect();
        assert!(
            missing.is_empty(),
            "menu ids built but absent from MENU_ITEMS: {missing:?} — these items \
would render and then do nothing when clicked"
        );

        // And nothing in the table is stale: every entry must be a real item.
        let unbuilt: Vec<&str> = MENU_ITEMS
            .iter()
            .map(|(item, _)| *item)
            .filter(|item| !declared.contains(item))
            .collect();
        assert!(unbuilt.is_empty(), "MENU_ITEMS lists absent items: {unbuilt:?}");

        // Every event stays under the one namespace the frontend listens on.
        for (_, event) in MENU_ITEMS {
            assert!(event.starts_with("menu:"), "{event} is not a menu event");
        }
    }
}

#[cfg(test)]
mod blocking_door_tests {
    //! A sync `#[tauri::command]` runs on the main thread (see blocking.rs).
    //! This test reads the command modules' own source so a new sync command
    //! that does IO cannot slip in unnoticed: either make it `async fn` and
    //! route the work through `blocking::run`, or add it to the allowlist on
    //! purpose, with a reason.

    /// Commands allowed to stay sync. Each is in-memory, a sub-millisecond
    /// mutex/handle touch, or a Mission write behind a state lock that a
    /// blocking closure cannot hold.
    const SYNC_COMMANDS: &[&str] = &[
        // lib.rs — pure or a table lookup
        "ai_model_pricing",
        "ai_list_tools",
        "ai_tool_catalog",
        // providers.rs — the registry as plain rows, no IO
        "ai_list_providers",
        // lib.rs — a small JSON read; user-driven, not polled
        "accounts_list",
        // lib.rs — hand off to the native menu
        "menu_sync_projects",
        // lib.rs — one property on the webview, which only the main thread may touch
        "set_app_zoom",
        // missions.rs — Mission writes are `async fn` now and take the store's
        // write gate inside a blocking closure (ADR-0002); nothing left here.
        // pty.rs — a mutex touch on an in-process session, or a spawn whose
        // cost is the fork itself
        "delegate_daemon_status",
        "delegate_daemon_set_enabled",
        "pty_spawn",
        "pty_resize",
        "delegate_pty_spawn",
        "delegate_pty_write",
        "delegate_pty_live_sessions",
        "delegate_pty_resize",
        "delegate_pty_stop",
        // local_servers.rs / agent/mod.rs — kill a child / read a status map
        "ai_local_server_stop",
        // Observer controls touch only the in-memory registry and a oneshot.
        "agent_list_observers",
        "agent_stop_observer",
        "agent_release_conversation",
    ];

    const COMMAND_SOURCES: &[(&str, &str)] = &[
        ("lib.rs", include_str!("lib.rs")),
        ("lsp.rs", include_str!("lsp.rs")),
        ("visual_export.rs", include_str!("visual_export.rs")),
        ("skills.rs", include_str!("skills.rs")),
        ("memory.rs", include_str!("memory.rs")),
        ("missions.rs", include_str!("missions.rs")),
        ("pty.rs", include_str!("pty.rs")),
        ("machine_setup.rs", include_str!("machine_setup.rs")),
        ("machine_inference.rs", include_str!("machine_inference.rs")),
        ("machine_github.rs", include_str!("machine_github.rs")),
        ("machine_discovery.rs", include_str!("machine_discovery.rs")),
        ("machine_install.rs", include_str!("machine_install.rs")),
        ("local_servers.rs", include_str!("local_servers.rs")),
        ("gateway.rs", include_str!("gateway.rs")),
        ("connectors.rs", include_str!("connectors.rs")),
        ("conversation_export.rs", include_str!("conversation_export.rs")),
        ("conversation_store.rs", include_str!("conversation_store.rs")),
        ("deep_link.rs", include_str!("deep_link.rs")),
        ("services_menu.rs", include_str!("services_menu.rs")),
        ("models.rs", include_str!("models.rs")),
        ("coordination/mod.rs", include_str!("coordination/mod.rs")),
        ("storage.rs", include_str!("storage.rs")),
        ("bot_mentions.rs", include_str!("bot_mentions.rs")),
        ("providers.rs", include_str!("providers.rs")),
        ("agent/mod.rs", include_str!("agent/mod.rs")),
        ("agent/schedules.rs", include_str!("agent/schedules.rs")),
        ("scheduled_service.rs", include_str!("scheduled_service.rs")),
        ("git/mod.rs", include_str!("git/mod.rs")),
        ("git/github.rs", include_str!("git/github.rs")),
    ];

    /// Names of every `#[tauri::command]` in `src` whose `fn` is not `async`.
    fn sync_commands_in(src: &str) -> Vec<String> {
        let lines: Vec<&str> = src.lines().collect();
        let mut out = Vec::new();
        for (i, line) in lines.iter().enumerate() {
            if !line.trim().starts_with("#[tauri::command") {
                continue;
            }
            let mut j = i + 1;
            while j < lines.len() && lines[j].trim_start().starts_with("#[") {
                j += 1;
            }
            let Some(sig) = lines.get(j) else { continue };
            if sig.contains("async fn ") {
                continue;
            }
            let Some(rest) = sig.split("fn ").nth(1) else { continue };
            let name: String = rest
                .chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_')
                .collect();
            if !name.is_empty() {
                out.push(name);
            }
        }
        out
    }

    #[test]
    fn every_sync_command_is_on_the_allowlist() {
        let mut found: Vec<(&str, String)> = Vec::new();
        for (file, src) in COMMAND_SOURCES {
            for name in sync_commands_in(src) {
                found.push((file, name));
            }
        }
        assert!(
            found.len() >= 5,
            "found only {} sync commands — the parse is wrong, not the code",
            found.len()
        );
        let unvouched: Vec<&(&str, String)> = found
            .iter()
            .filter(|(_, name)| !SYNC_COMMANDS.contains(&name.as_str()))
            .collect();
        assert!(
            unvouched.is_empty(),
            "sync #[tauri::command]s nobody vouched for: {unvouched:?} — a sync command \
runs on the main thread and freezes the window while it works. Make it `async fn` \
and route the body through blocking::run, or add it to SYNC_COMMANDS with a reason."
        );
        let stale: Vec<&&str> = SYNC_COMMANDS
            .iter()
            .filter(|name| !found.iter().any(|(_, f)| f == **name))
            .collect();
        assert!(stale.is_empty(), "SYNC_COMMANDS lists commands that are no longer sync: {stale:?}");
    }
}

#[cfg(test)]
mod plugin_registration_tests {
    //! A Tauri plugin has two halves, and using one does not register the
    //! other. Calling `tauri_plugin_opener::open_path` from Rust is a plain
    //! function call that works whether or not the plugin was initialized —
    //! but the frontend's `openUrl` is an IPC call to `plugin:opener|open_url`,
    //! and that handler exists only after `.plugin(..::init())` runs.
    //!
    //! So the app shipped for months able to open a *path* from Rust while
    //! every link the frontend tried to open answered "plugin opener not
    //! found". Nothing in the type system connects those two halves; this test
    //! does, by reading both sides' source.

    /// `@tauri-apps/plugin-<js>` on the frontend needs `tauri_plugin_<rust>`
    /// registered in the builder. Same name in practice, listed as a pair so a
    /// plugin whose crate is spelled differently can still be checked.
    const JS_TO_CRATE: &[(&str, &str)] = &[("opener", "opener"), ("dialog", "dialog")];

    #[test]
    fn every_plugin_the_frontend_calls_is_registered() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let lib = std::fs::read_to_string(root.join("src/lib.rs")).expect("read src/lib.rs");

        // Only the builder chain counts. A plugin named in a comment, or the
        // crate called directly as a function, proves nothing about IPC.
        let registered = |crate_name: &str| {
            lib.contains(&format!(".plugin(tauri_plugin_{crate_name}::init())"))
        };

        // Walk the frontend for imports of each plugin's JS package. A plugin
        // nobody imports needs no registration — this is about drift between
        // the two halves, not a checklist of everything in Cargo.toml.
        let src = root.join("../src");
        let mut sources = Vec::new();
        collect(&src, &mut sources);
        assert!(
            sources.len() > 50,
            "only walked {} frontend files — the walk is wrong, not the code",
            sources.len()
        );

        for (js, krate) in JS_TO_CRATE {
            let needle = format!("@tauri-apps/plugin-{js}");
            let importer = sources.iter().find(|(_, text)| text.contains(&needle));
            let Some((path, _)) = importer else { continue };
            assert!(
                registered(krate),
                "{} imports {needle}, but lib.rs never calls \
                 .plugin(tauri_plugin_{krate}::init()) — every IPC call into \
                 that plugin will fail at runtime with \"plugin {js} not found\"",
                path.display(),
            );
        }
    }

    fn collect(dir: &std::path::Path, out: &mut Vec<(std::path::PathBuf, String)>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                collect(&path, out);
                continue;
            }
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
            if matches!(ext, "ts" | "tsx") {
                if let Ok(text) = std::fs::read_to_string(&path) {
                    out.push((path, text));
                }
            }
        }
    }
}

#[cfg(debug_assertions)]
pub fn design_pilot_main() { agent::design_pilot::cli_main(); }
/// `klide run` — Klide's Harness as a one-shot CLI agent (agent/cli_run.rs).
pub fn cli_run_main() -> ! { agent::cli_run::main() }
/// Bare `klide` at a terminal: Kit's terminal UI (agent/kit_tui).
pub fn kit_wanted() -> bool { agent::cli_run::kit_wanted() }
pub fn kit_main() -> ! { agent::cli_run::kit_main() }
#[cfg(unix)]
pub fn install_cli_main() -> i32 { agent::cli_run::install_cli_main() }
