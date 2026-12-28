// Model discovery — what models each provider offers. Ollama and OpenAI-style
// endpoints get queried live (with a short cache for Ollama tags);
// subscription CLIs read their on-disk model caches with static fallbacks;
// MLX serves its presets. All read-only metadata, no chat traffic.
//
// What a model *can do* — window, tools, vision, reasoning levels, price
// class, maker — is `model_capabilities`'s one answer; the `ai_model_*`
// commands here are thin wrappers over it, kept so the frontend's existing
// wire keeps working. The Provider-published facts this module reads (the
// Codex manifest, an OpenAI-wire `/models` listing) feed that answer.

use crate::cli::{ensure_command_available, resolve_command};
use crate::delegate::Delegate;
use crate::providers;
use crate::providers::{provider_key, response_error, ANTHROPIC_VERSION, OLLAMA_URL};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;
use std::time::Instant;

static OLLAMA_MODELS_CACHE: LazyLock<Mutex<Option<(Instant, Vec<String>)>>> =
    LazyLock::new(|| Mutex::new(None));

/// Per-model metadata harvested from an OpenAI-wire `/models` listing.
/// Aggregators like OpenRouter report the real context window and the
/// per-model parameter list; plain OpenAI does not. All fields optional —
/// `None` means "the endpoint didn't say", so callers keep their heuristic.
#[derive(Clone, Debug, Default)]
pub(crate) struct ModelMeta {
    pub(crate) context_length: Option<usize>,
    /// `Some(true/false)` when the endpoint advertises `supported_parameters`;
    /// `None` when it doesn't (caller falls back to its optimistic default).
    pub(crate) supports_tools: Option<bool>,
    /// Prompt / completion price in USD per *million* tokens, when the
    /// listing reports it (OpenRouter). `None` for endpoints that don't.
    pub(crate) input_per_million: Option<f64>,
    pub(crate) output_per_million: Option<f64>,
    pub(crate) supports_vision: Option<bool>,
    pub(crate) reasoning_levels: Option<Vec<String>>,
    /// What the model is for, when the endpoint says: `chat`, `embedding`,
    /// `ocr`. Read from a row's `task` (ontraak-llm-api writes it), else from
    /// an Ollama-style `capabilities` *array* — `embedding` without
    /// `completion` is an embedding model — else from OpenCode Go's `type`,
    /// which adds `decision`. `None` = the endpoint didn't say.
    pub(crate) task: Option<String>,
}

impl ModelMeta {
    /// False only when the endpoint said the model is for something other
    /// than chat — an embedding or OCR model offered beside the chat ones.
    pub(crate) fn chats(&self) -> bool {
        !matches!(self.task.as_deref(), Some("embedding" | "ocr" | "decision"))
    }
}

/// A row's task, from its explicit `task` field or its Ollama capabilities.
pub(crate) fn listed_task(row: &serde_json::Value) -> Option<String> {
    if let Some(task) = row.get("task").and_then(|v| v.as_str()) {
        return Some(task.to_ascii_lowercase());
    }
    if let Some(kind @ ("chat" | "embedding" | "decision")) = row.get("type").and_then(|v| v.as_str()) {
        return Some(kind.to_string());
    }
    let caps = row.get("capabilities").and_then(|v| v.as_array())?;
    let has = |name: &str| caps.iter().any(|c| c.as_str() == Some(name));
    Some(
        if has("embedding") && !has("completion") {
            "embedding"
        } else {
            "chat"
        }
        .to_string(),
    )
}

/// Cached `/models` metadata, keyed by provider id. OpenRouter's listing is
/// 339 models, so we fetch it at most once per `MODEL_META_TTL` and serve the
/// rest from memory — model switching shouldn't re-hit the network.
/// Unit tests never fetch a provider's live `/models` listing: with a real key
/// in `~/.klide/.env` or the Keychain, the answer depended on the machine and
/// the network. A test that needs listing data seeds the cache.
const LISTINGS_OFFLINE: bool = cfg!(test);

static OPENAI_MODEL_META_CACHE: LazyLock<
    Mutex<HashMap<String, (Instant, HashMap<String, ModelMeta>)>>,
> = LazyLock::new(|| Mutex::new(HashMap::new()));

const MODEL_META_TTL: Duration = Duration::from_secs(300);

/// A listed id as chat completions takes it. Gemini's OpenAI-compatible
/// `/models` names every model `models/gemini-…`, while its chat route takes
/// the bare name, so the resource prefix is dropped.
fn listed_model_id(id: &str) -> &str {
    id.strip_prefix("models/").unwrap_or(id)
}

fn normalize_model_ids(value: &serde_json::Value) -> Vec<String> {
    value
        .get("data")
        .and_then(|data| data.as_array())
        .map(|models| {
            models
                .iter()
                .filter_map(|m| m.get("id").and_then(|id| id.as_str()))
                .map(|id| listed_model_id(id).to_string())
                .collect()
        })
        .unwrap_or_default()
}

#[tauri::command]
pub(crate) async fn ai_provider_models(provider: String) -> Result<Vec<String>, String> {
    // The `auto` Provider serves exactly one "model": the sentinel the router
    // replaces at run start (`agent::routing`). Nothing to list, nothing to fetch.
    if crate::agent::routing::is_auto(&provider) {
        return Ok(vec![crate::agent::routing::AUTO_MODEL.to_string()]);
    }
    if provider == "llamacpp" {
        return tokio::task::spawn_blocking(|| Ok(vec![crate::llamacpp_models::launch_model()]))
            .await
            .map_err(|e| e.to_string())?;
    }
    // A registry miss falls through to the custom (self-hosted) store —
    // those endpoints expose the OpenAI `/v1/models` listing, queried
    // with their (optional) keychain token.
    let Some(entry) = providers::lookup(&provider) else {
        if let Some(cli) = crate::custom_cli::get(&provider) {
            return Ok(cli.model_list());
        }
        let cp = crate::custom_providers::get(&provider)
            .ok_or_else(|| format!("Provider \"{provider}\" is not wired yet"))?;
        let key = providers::custom_token(&cp.id, None);
        return fetch_openai_compatible_models(&cp.id, &cp.models_url(), key).await;
    };

    if let Some(spec) = entry.subscription {
        // Blocking work (login-shell PATH resolution, transcript scans) must
        // not run on the async runtime — a slow scan here stalls every other
        // pending invoke() and the whole app feels frozen.
        return tokio::task::spawn_blocking(move || subscription_models(&spec))
            .await
            .map_err(|e| format!("Model listing task failed: {e}"))?;
    }

    match entry.models {
        providers::ModelsHandler::Subscription => {
            // Defensive: subscription rows should be caught above.
            unreachable!("subscription rows are handled before the models match")
        }
        providers::ModelsHandler::OllamaTags => fetch_ollama_tags().await,
        providers::ModelsHandler::AnthropicModels => fetch_anthropic_models().await,
        providers::ModelsHandler::OpenAiModels => {
            let openai = match entry.wire {
                providers::WireFormat::OpenAi(cfg) => cfg,
                _ => {
                    return Err(format!(
                        "Provider \"{}\" declares OpenAi models but a non-OpenAI wire",
                        provider
                    ))
                }
            };
            // Hosted providers require a key (errors when missing); local
            // OpenAI-wire ones (LM Studio) return Ok(None) → no auth header.
            let url = providers::openai_models_url(entry.id, &openai, None)?;
            let key = provider_key(entry.id)?;
            fetch_openai_compatible_models(entry.id, &url, key).await
        }
        providers::ModelsHandler::StaticPresets(presets) => {
            Ok(presets.iter().map(|m| (*m).to_string()).collect())
        }
        providers::ModelsHandler::HuggingFaceCache => crate::blocking::run(|| Ok(mlx_installed_models())).await,
    }
}

/// The Hugging Face hub cache, where `mlx_lm` downloads models:
/// `$HF_HUB_CACHE`, else `$HF_HOME/hub`, else `~/.cache/huggingface/hub` —
/// the same order `huggingface_hub` resolves it.
fn hf_hub_cache() -> Option<std::path::PathBuf> {
    let set = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty()).map(std::path::PathBuf::from);
    set("HF_HUB_CACHE")
        .or_else(|| set("HF_HOME").map(|home| home.join("hub")))
        .or_else(|| crate::cli::home_dir_path().map(|home| home.join(".cache/huggingface/hub")))
}

/// The MLX models downloaded on this Mac — what `mlx_lm.server --model <repo>`
/// loads without fetching anything. Read from disk on every call, so a model
/// deleted or downloaded outside Klide shows up (or goes) at the next listing.
pub(crate) fn mlx_installed_models() -> Vec<String> {
    hf_hub_cache().map(|hub| mlx_models_in(&hub)).unwrap_or_default()
}

/// Repo ids (`org/name`) under one hub cache that hold a complete MLX model:
/// a snapshot with `config.json` and at least one readable `.safetensors`
/// (a broken blob link means the download never finished). MLX, because the
/// cache also holds models `mlx_lm` can't serve (layout detectors, GGUF,
/// full-precision PyTorch checkpoints): the repo is under `mlx-community`,
/// names MLX, or its config carries MLX's `quantization` block.
pub(crate) fn mlx_models_in(hub: &std::path::Path) -> Vec<String> {
    let Ok(repos) = std::fs::read_dir(hub) else { return Vec::new() };
    let mut found: Vec<String> = repos
        .flatten()
        .filter_map(|repo| {
            let dir = repo.file_name().to_string_lossy().into_owned();
            let (org, name) = dir.strip_prefix("models--")?.split_once("--")?;
            let snapshot = std::fs::read_dir(repo.path().join("snapshots"))
                .ok()?
                .flatten()
                .map(|s| s.path())
                .find(|s| is_complete_snapshot(s))?;
            let config = std::fs::read_to_string(snapshot.join("config.json")).unwrap_or_default();
            let quantized = serde_json::from_str::<serde_json::Value>(&config)
                .ok()
                .is_some_and(|c| c.get("quantization").is_some());
            let mlx = org == "mlx-community" || name.to_ascii_lowercase().contains("mlx") || quantized;
            mlx.then(|| format!("{org}/{name}"))
        })
        .collect();
    found.sort_by_key(|id| id.to_ascii_lowercase());
    found
}

fn is_complete_snapshot(snapshot: &std::path::Path) -> bool {
    // `metadata` follows the snapshot's symlink into `blobs/`, so a link whose
    // blob is missing counts as absent.
    snapshot.join("config.json").metadata().is_ok()
        && std::fs::read_dir(snapshot).is_ok_and(|files| {
            files.flatten().any(|f| {
                f.path().extension().is_some_and(|e| e == "safetensors") && f.path().metadata().is_ok_and(|m| m.len() > 0)
            })
        })
}

/// A provider's prepaid balance, in USD. All fields optional: a provider may
/// report usage without a cap, and most hosted providers don't expose a
/// balance at all (then the command returns `Ok(None)`).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCredits {
    /// Credits/limit granted, USD. `None` when the key has no cap.
    pub total: Option<f64>,
    /// Spent so far, USD.
    pub used: Option<f64>,
    /// `total - used` when both are known; `None` for uncapped keys.
    pub remaining: Option<f64>,
}

/// Live prepaid balance for a provider. Only providers with a public balance
/// endpoint return `Some` — today that's OpenRouter (`/api/v1/credits`).
/// Anthropic, OpenAI, Mistral and xAI don't expose a key balance over the
/// API, so they return `Ok(None)` and the UI omits the gauge for them.
#[tauri::command]
pub(crate) async fn ai_provider_credits(
    provider: String,
) -> Result<Option<ProviderCredits>, String> {
    // The row says which balance endpoint (if any) a provider has; the match
    // is exhaustive, so a new `CreditsSource` cannot land as a silent `None`.
    let source = providers::lookup(&provider)
        .map(|entry| entry.credits)
        .unwrap_or(providers::CreditsSource::None);
    match source {
        providers::CreditsSource::OpenRouter => fetch_openrouter_credits().await.map(Some),
        providers::CreditsSource::DeepSeek => fetch_deepseek_credits().await,
        providers::CreditsSource::None => Ok(None),
    }
}

/// `GET https://openrouter.ai/api/v1/credits` →
/// `{ "data": { "total_credits": f64, "total_usage": f64 } }`.
async fn fetch_openrouter_credits() -> Result<ProviderCredits, String> {
    let key = provider_key("openrouter")?.ok_or_else(|| "Missing API key".to_string())?;
    let res = reqwest::Client::new()
        .get("https://openrouter.ai/api/v1/credits")
        .bearer_auth(key)
        .send()
        .await
        .map_err(|e| format!("Unable to reach OpenRouter: {e}"))?;
    let status = res.status();
    let body = res.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(response_error("OpenRouter", status, &body));
    }
    let value: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let data = value.get("data").unwrap_or(&value);
    let total = data.get("total_credits").and_then(|v| v.as_f64());
    let used = data.get("total_usage").and_then(|v| v.as_f64());
    let remaining = match (total, used) {
        (Some(t), Some(u)) => Some(t - u),
        _ => None,
    };
    Ok(ProviderCredits {
        total,
        used,
        remaining,
    })
}

/// `GET https://api.deepseek.com/user/balance` →
/// `{ "is_available": bool, "balance_infos": [{ "currency": "USD",
///    "total_balance": "12.34", "granted_balance": "…", "topped_up_balance": "…" }] }`
///
/// Two things differ from OpenRouter: the amounts are decimal *strings*, and a
/// DeepSeek account can be denominated in CNY. There's no spend figure, so
/// `used` stays `None` and the gauge shows the balance as "remaining". We only
/// report the USD entry — rendering a CNY balance under a `$` label would be a
/// wrong number, so a CNY-only account returns `Ok(None)` and the UI falls back
/// to the manual top-up donut like Anthropic/OpenAI.
async fn fetch_deepseek_credits() -> Result<Option<ProviderCredits>, String> {
    let key = provider_key("deepseek")?.ok_or_else(|| "Missing API key".to_string())?;
    let res = reqwest::Client::new()
        .get("https://api.deepseek.com/user/balance")
        .bearer_auth(key)
        .send()
        .await
        .map_err(|e| format!("Unable to reach DeepSeek: {e}"))?;
    let status = res.status();
    let body = res.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(response_error("DeepSeek", status, &body));
    }
    let value: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    Ok(deepseek_usd_balance(&value).map(|total| ProviderCredits {
        total: Some(total),
        used: None,
        remaining: Some(total),
    }))
}

/// Pull the USD `total_balance` out of a `/user/balance` payload. `None` when
/// the account reports no USD entry (or the field isn't a parseable number).
fn deepseek_usd_balance(value: &serde_json::Value) -> Option<f64> {
    value
        .get("balance_infos")?
        .as_array()?
        .iter()
        .find(|info| {
            info.get("currency")
                .and_then(|c| c.as_str())
                .is_some_and(|c| c.eq_ignore_ascii_case("USD"))
        })
        .and_then(|info| info.get("total_balance"))
        .and_then(|b| {
            b.as_f64()
                .or_else(|| b.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
        })
}

/// The models Ollama has installed right now — what Auto routing may fall back
/// to when nothing starred fits. `Err` means the daemon isn't reachable.
pub(crate) async fn installed_ollama_models() -> Result<Vec<String>, String> {
    fetch_ollama_tags().await
}

/// Does this key's own `/models` listing name the model? `None` when it
/// can't say — no listing for the Provider, or the listing came back empty —
/// so only a listing that loaded and leaves the model out rules it out. A
/// dated snapshot (`claude-haiku-4-5-20251001`) counts for its alias.
pub(crate) async fn key_lists_model(provider: &str, model: &str) -> Option<bool> {
    let entry = providers::lookup(provider)?;
    let listed = match entry.models {
        providers::ModelsHandler::AnthropicModels => anthropic_model_meta().await,
        providers::ModelsHandler::OpenAiModels => openai_model_meta(provider).await,
        _ => return None,
    };
    if listed.is_empty() {
        return None;
    }
    Some(listing_names(listed.keys(), model))
}

/// Test-only: stand in for a `/models` listing — the cache a test seeds, per
/// the offline rule above.
#[cfg(test)]
pub(crate) fn seed_listing(provider: &str, ids: &[String]) {
    let meta = ids
        .iter()
        .map(|id| (id.clone(), ModelMeta::default()))
        .collect();
    OPENAI_MODEL_META_CACHE
        .lock()
        .unwrap()
        .insert(provider.to_string(), (Instant::now(), meta));
}

/// Test-only, live: fill the cache from the key's real listing, prices and
/// windows included — what the running app holds after a picker opens.
#[cfg(test)]
pub(crate) async fn load_listing_live(provider: &str) -> Result<Vec<String>, String> {
    let ids = ai_provider_models(provider.to_string()).await?;
    let is_openai_wire = providers::lookup(provider)
        .is_some_and(|e| matches!(e.models, providers::ModelsHandler::OpenAiModels));
    if is_openai_wire {
        fetch_openai_model_meta(provider).await;
    }
    Ok(ids)
}

fn listing_names<'a>(mut ids: impl Iterator<Item = &'a String>, model: &str) -> bool {
    ids.any(|id| {
        id == model
            || id
                .strip_prefix(model)
                .and_then(|rest| rest.strip_prefix('-'))
                .is_some_and(|date| date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit()))
    })
}

/// USD per million tokens for one hosted model, blended the way an agent
/// turn spends them: three input tokens to every output token. Input alone
/// misranks — OpenRouter lists `z-ai/glm-5.2` at $0.03/M in (its cheapest
/// endpoint) and $7/M out. From the Provider's price class first (a list
/// price for Anthropic, OpenAI, …) and its `/models` metadata second
/// (OpenRouter reports prices per model); an unknown output price blends as
/// the input one. `None` when neither knows — the router ranks an unpriced
/// model after every priced one.
pub(crate) async fn model_blended_price(provider: &str, model: &str) -> Option<f64> {
    if let crate::model_capabilities::PriceClass::Priced(price) =
        crate::model_capabilities::price_class(provider, model)
    {
        return Some(blend(
            price.input_per_million,
            Some(price.output_per_million),
        ));
    }
    if let Some(entry) = providers::lookup(provider) {
        if matches!(entry.models, providers::ModelsHandler::OpenAiModels) {
            return openai_model_meta(provider)
                .await
                .get(model)
                .and_then(|m| Some(blend(m.input_per_million?, m.output_per_million)));
        }
    }
    None
}

pub(crate) fn blend(input: f64, output: Option<f64>) -> f64 {
    (3.0 * input + output.unwrap_or(input)) / 4.0
}

/// `GET {OLLAMA_URL}/api/tags` with a 10-second in-process cache.
async fn fetch_ollama_tags() -> Result<Vec<String>, String> {
    {
        let cache = OLLAMA_MODELS_CACHE.lock().unwrap();
        if let Some((ts, names)) = cache.as_ref() {
            if ts.elapsed() < Duration::from_secs(10) {
                return Ok(names.clone());
            }
        }
    }
    let res = reqwest::get(format!("{OLLAMA_URL}/api/tags"))
        .await
        .map_err(|e| format!("Unable to reach Ollama: {e}"))?;
    let status = res.status();
    let body = res.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(response_error("Ollama", status, &body));
    }
    let value: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let names: Vec<String> = value
        .get("models")
        .and_then(|models| models.as_array())
        .map(|models| {
            models
                .iter()
                .filter_map(|m| m.get("name").and_then(|name| name.as_str()))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    *OLLAMA_MODELS_CACHE.lock().unwrap() = Some((Instant::now(), names.clone()));
    Ok(names)
}

pub(crate) fn parse_anthropic_model(row: &serde_json::Value) -> ModelMeta {
    let capabilities = row.get("capabilities");
    let supported = |name: &str| {
        capabilities
            .and_then(|c| c.get(name))
            .and_then(|v| v.get("supported"))
            .and_then(|v| v.as_bool())
    };
    let reasoning_levels = capabilities
        .and_then(|c| c.get("effort"))
        .and_then(|e| e.as_object())
        .map(|e| {
            e.iter()
                .filter(|(key, value)| {
                    key.as_str() != "supported"
                        && value
                            .get("supported")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false)
                })
                .map(|(key, _)| key.clone())
                .collect()
        });
    ModelMeta {
        context_length: row
            .get("max_input_tokens")
            .and_then(|v| v.as_u64())
            .map(|v| v as usize),
        supports_tools: None,
        input_per_million: None,
        output_per_million: None,
        supports_vision: supported("image_input"),
        reasoning_levels,
        task: None,
    }
}

async fn fetch_anthropic_models() -> Result<Vec<String>, String> {
    let key = provider_key("anthropic")?.ok_or_else(|| "Missing API key".to_string())?;
    let res = reqwest::Client::new()
        .get("https://api.anthropic.com/v1/models?limit=1000")
        .header("x-api-key", key)
        .header("anthropic-version", ANTHROPIC_VERSION)
        .send()
        .await
        .map_err(|e| format!("Unable to reach Anthropic: {e}"))?;
    let status = res.status();
    let body = res.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(response_error("Anthropic", status, &body));
    }
    let value: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let rows = value
        .get("data")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut metadata = HashMap::new();
    for row in &rows {
        if let Some(id) = row.get("id").and_then(|v| v.as_str()) {
            metadata.insert(id.to_string(), parse_anthropic_model(row));
        }
    }
    OPENAI_MODEL_META_CACHE
        .lock()
        .unwrap()
        .insert("anthropic".into(), (Instant::now(), metadata));
    Ok(rows
        .iter()
        .filter_map(|m| m.get("id").and_then(|v| v.as_str()).map(str::to_string))
        .collect())
}

pub(crate) async fn anthropic_model_meta() -> HashMap<String, ModelMeta> {
    if let Some((ts, meta)) = OPENAI_MODEL_META_CACHE.lock().unwrap().get("anthropic") {
        if ts.elapsed() < MODEL_META_TTL {
            return meta.clone();
        }
    }
    if LISTINGS_OFFLINE {
        return HashMap::new();
    }
    let _ = fetch_anthropic_models().await;
    OPENAI_MODEL_META_CACHE
        .lock()
        .unwrap()
        .get("anthropic")
        .map(|(_, m)| m.clone())
        .unwrap_or_default()
}

async fn fetch_openai_compatible_models(
    provider: &str,
    url: &str,
    key: Option<String>,
) -> Result<Vec<String>, String> {
    let mut req = reqwest::Client::new().get(url);
    if let Some(key) = key {
        req = req.bearer_auth(key);
    }
    let res = req
        .send()
        .await
        .map_err(|e| format!("Unable to reach {provider}: {e}"))?;
    let status = res.status();
    let body = res.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(response_error(provider, status, &body));
    }
    let value: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    // The same response is the metadata listing: keep it, so a self-hosted
    // endpoint (no registry row for `fetch_openai_model_meta` to read) has
    // its per-model facts too.
    OPENAI_MODEL_META_CACHE.lock().unwrap().insert(
        provider.to_string(),
        (Instant::now(), parse_openai_models_meta(&value)),
    );
    Ok(normalize_model_ids(&value))
}

/// Pull per-model metadata out of an OpenAI-wire `/models` response.
/// OpenRouter shape: `data: [{ id, context_length, top_provider:
/// { context_length }, supported_parameters: ["tools", …] }]`. Mistral says
/// the same things under other names: `max_context_length`, and
/// `capabilities: { function_calling, vision }` as booleans. OpenCode Go nests
/// them: `limit.context`, `capabilities.tools.supported`, `modalities.input`,
/// `capabilities.reasoning.effort`. Models the endpoint doesn't describe
/// simply don't appear in the map.
fn parse_openai_models_meta(value: &serde_json::Value) -> HashMap<String, ModelMeta> {
    let mut out = HashMap::new();
    let Some(arr) = value.get("data").and_then(|d| d.as_array()) else {
        return out;
    };
    for m in arr {
        let Some(id) = m.get("id").and_then(|v| v.as_str()).map(listed_model_id) else {
            continue;
        };
        // Top-level `context_length` is the model's window; `top_provider`
        // can carry a (sometimes smaller) per-route value. Prefer top-level.
        let context_length = m
            .get("context_length")
            .and_then(|v| v.as_u64())
            .or_else(|| {
                m.get("top_provider")
                    .and_then(|tp| tp.get("context_length"))
                    .and_then(|v| v.as_u64())
            })
            .or_else(|| m.get("max_context_length").and_then(|v| v.as_u64()))
            .or_else(|| m.pointer("/limit/context").and_then(|v| v.as_u64()))
            .map(|n| n as usize);
        let capability = |key: &str| {
            m.get("capabilities")
                .and_then(|c| c.get(key))
                .and_then(|v| v.as_bool())
        };
        // The model supports tool calling iff `supported_parameters` lists
        // "tools". Absent array → `None` (unknown), not `false`.
        let supports_tools = m
            .get("supported_parameters")
            .and_then(|v| v.as_array())
            .map(|params| params.iter().any(|p| p.as_str() == Some("tools")))
            .or_else(|| capability("function_calling"))
            .or_else(|| m.pointer("/capabilities/tools/supported").and_then(|v| v.as_bool()));
        let takes_images = || {
            let inputs = m.pointer("/modalities/input")?.as_array()?;
            Some(inputs.iter().filter_map(|v| v.as_str()).any(|kind| kind.starts_with("image")))
        };
        // OpenRouter prices are USD *per token*, encoded as strings
        // (e.g. "0.000001") — sometimes numbers. Accept both, scale to
        // per-million to match the local pricing table's units.
        let price = |key: &str| -> Option<f64> {
            m.get("pricing")
                .and_then(|p| p.get(key))
                .and_then(|v| {
                    v.as_f64()
                        .or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok()))
                })
                // OpenRouter writes `-1` on a model whose price is decided per
                // request (`openrouter/auto`): not a price, so not "cheapest".
                .filter(|per_token| *per_token >= 0.0)
                .map(|per_token| per_token * 1_000_000.0)
        };
        out.insert(
            id.to_string(),
            ModelMeta {
                context_length,
                supports_tools,
                input_per_million: price("prompt"),
                output_per_million: price("completion"),
                supports_vision: capability("vision").or_else(takes_images),
                reasoning_levels: crate::harness_source::gateway_efforts(m),
                task: listed_task(m),
            },
        );
    }
    out
}

/// Fetch (and cache) `/models` metadata for an OpenAI-wire provider.
/// Best-effort: returns an empty map for non-OpenAI-wire providers, when no
/// key is configured, or on any network/parse failure — callers then fall
/// back to their heuristics. Never errors.
pub(crate) async fn openai_model_meta(provider: &str) -> HashMap<String, ModelMeta> {
    {
        let cache = OPENAI_MODEL_META_CACHE.lock().unwrap();
        if let Some((ts, meta)) = cache.get(provider) {
            if ts.elapsed() < MODEL_META_TTL {
                return meta.clone();
            }
        }
    }
    if LISTINGS_OFFLINE {
        return HashMap::new();
    }
    fetch_openai_model_meta(provider).await
}

/// The network half of `openai_model_meta`: fetch, parse, and fill the cache.
pub(crate) async fn fetch_openai_model_meta(provider: &str) -> HashMap<String, ModelMeta> {
    let Some(entry) = providers::lookup(provider) else {
        // A self-hosted endpoint: its model listing fills the cache.
        let Some(cp) = crate::custom_providers::get(provider) else {
            return HashMap::new();
        };
        let key = providers::custom_token(&cp.id, None);
        let _ = fetch_openai_compatible_models(&cp.id, &cp.models_url(), key).await;
        return OPENAI_MODEL_META_CACHE
            .lock()
            .unwrap()
            .get(provider)
            .map(|(_, meta)| meta.clone())
            .unwrap_or_default();
    };
    let url = match entry.wire {
        providers::WireFormat::OpenAi(cfg) => {
            match providers::openai_models_url(entry.id, &cfg, None) {
                Ok(url) => url,
                Err(_) => return HashMap::new(),
            }
        }
        _ => return HashMap::new(),
    };
    // No key (or an unresolved reference) → skip auth; OpenRouter's listing
    // is public, but a key keeps it consistent with the chat path.
    let key = provider_key(entry.id).ok().flatten();
    let mut req = reqwest::Client::new().get(url);
    if let Some(key) = key {
        req = req.bearer_auth(key);
    }
    let Ok(res) = req.send().await else {
        return HashMap::new();
    };
    if !res.status().is_success() {
        return HashMap::new();
    }
    let Ok(body) = res.text().await else {
        return HashMap::new();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&body) else {
        return HashMap::new();
    };
    let meta = parse_openai_models_meta(&value);
    OPENAI_MODEL_META_CACHE
        .lock()
        .unwrap()
        .insert(provider.to_string(), (Instant::now(), meta.clone()));
    meta
}

/// One model's metadata, flattened for the frontend model picker so it can
/// show context window / tool support / price badges per row.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelMetaWire {
    pub id: String,
    pub context_length: Option<usize>,
    pub supports_tools: Option<bool>,
    pub input_per_million: Option<f64>,
    pub output_per_million: Option<f64>,
    pub task: Option<String>,
}

/// Per-model metadata for a provider's picker. Empty for providers whose
/// `/models` listing doesn't expose the richer fields (plain OpenAI), or when
/// no key is set — the picker simply renders no badges then.
#[tauri::command]
pub(crate) async fn ai_provider_model_meta(provider: String) -> Result<Vec<ModelMetaWire>, String> {
    let meta = openai_model_meta(&provider).await;
    Ok(meta
        .into_iter()
        .map(|(id, m)| ModelMetaWire {
            id,
            context_length: m.context_length,
            supports_tools: m.supports_tools,
            input_per_million: m.input_per_million,
            output_per_million: m.output_per_million,
            task: m.task,
        })
        .collect())
}

pub(crate) fn subscription_models(
    spec: &providers::SubscriptionSpec,
) -> Result<Vec<String>, String> {
    // Confirm the CLI is reachable before returning any model list.
    // Without this guard, a "Check the Claude Code install" UI
    // (or the AiPanel's provider chip) would happily display a stale
    // cache from a Claude install that's been moved or uninstalled.
    ensure_command_available(spec.cmd())?;
    let cached = (spec.cached_models)();
    Ok(cached.unwrap_or_else(|| {
        spec.default_models
            .iter()
            .map(|m| (*m).to_string())
            .collect()
    }))
}

pub(crate) fn opencode_cached_models() -> Option<Vec<String>> {
    let cli = resolve_command(crate::delegate::OpenCode.binary()).ok()?;
    opencode_models_from(&cli)
}

#[derive(Clone, Debug, Default)]
pub(crate) struct OpenCodeModelFacts {
    pub supports_vision: Option<bool>,
    pub reasoning_levels: Vec<String>,
    pub context_window: Option<usize>,
    pub max_output_tokens: Option<usize>,
}
type OpenCodeVariants = HashMap<String, OpenCodeModelFacts>;
static OPENCODE_VARIANTS: LazyLock<Mutex<Option<(String, Instant, OpenCodeVariants)>>> =
    LazyLock::new(|| Mutex::new(None));

fn opencode_catalog(value: &serde_json::Value) -> Option<OpenCodeVariants> {
    let mut catalog = HashMap::new();
    for model in value.get("data")?.as_array()? {
        let (Some(provider), Some(id)) = (
            model.get("providerID").and_then(|v| v.as_str()),
            model.get("id").and_then(|v| v.as_str()),
        ) else {
            continue;
        };
        let levels = model
            .get("variants")
            .and_then(|v| v.as_array())
            .into_iter()
            .flatten()
            .filter_map(|variant| {
                let settings = variant.get("settings")?.as_object()?;
                if ![
                    "reasoningEffort",
                    "reasoning_effort",
                    "effort",
                    "thinking",
                    "thinkingBudget",
                    "thinkingLevel",
                ]
                .iter()
                .any(|key| settings.contains_key(*key))
                {
                    return None;
                }
                variant
                    .get("id")?
                    .as_str()
                    .filter(|id| !id.trim().is_empty())
                    .map(str::to_owned)
            })
            .collect();
        let limit = |key: &str| {
            model
                .get("limit")?
                .get(key)?
                .as_u64()
                .and_then(|v| usize::try_from(v).ok())
                .filter(|v| *v > 0)
        };
        catalog.insert(
            format!("{provider}/{id}"),
            OpenCodeModelFacts {
                reasoning_levels: levels,
                context_window: limit("context"),
                max_output_tokens: limit("output"),
                supports_vision: model
                    .pointer("/capabilities/input")
                    .and_then(|v| v.as_array())
                    .map(|inputs| inputs.iter().any(|v| v.as_str() == Some("image"))),
            },
        );
    }
    Some(catalog)
}

pub(crate) fn opencode_model_facts(model: &str) -> Option<OpenCodeModelFacts> {
    if !model.contains('/') {
        return None;
    }
    let cli = resolve_command(crate::delegate::OpenCode.binary()).ok()?;
    if let Some((binary, at, catalog)) = OPENCODE_VARIANTS.lock().unwrap().as_ref() {
        if binary == &cli && at.elapsed() < Duration::from_secs(300) {
            return catalog
                .get(model.split('#').next().unwrap_or(model))
                .cloned();
        }
    }
    opencode_models_from(&cli)?;
    OPENCODE_VARIANTS
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|(_, _, catalog)| {
            catalog
                .get(model.split('#').next().unwrap_or(model))
                .cloned()
        })
}

pub(crate) fn cached_opencode_model_facts(model: &str) -> Option<OpenCodeModelFacts> {
    OPENCODE_VARIANTS
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|(_, at, catalog)| {
            (at.elapsed() < Duration::from_secs(300))
                .then(|| catalog.get(model).cloned())
                .flatten()
        })
}

/// Called off the async runtime by subscription discovery. V2's shared
/// service can outlive its config and binary; a private query reads today's
/// providers and credentials without depending on that service's health.
pub(crate) fn opencode_models_from(cli: &str) -> Option<Vec<String>> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .ok()?;
    runtime.block_on(async {
        let mut version = tokio::process::Command::new(cli);
        version.arg("--version").kill_on_drop(true);
        let version = tokio::time::timeout(Duration::from_secs(3), version.output())
            .await
            .ok()?
            .ok()?;
        if !version.status.success() {
            return None;
        }
        let v2 = crate::delegate::first_version_token(&String::from_utf8_lossy(&version.stdout))?
            .starts_with("2.");
        let mut query = tokio::process::Command::new(cli);
        query.kill_on_drop(true);
        if v2 {
            query.args(["api", "get", "/api/model", "--standalone"]);
        } else {
            query.arg("models");
        }
        let output = tokio::time::timeout(Duration::from_secs(20), query.output())
            .await
            .ok()?
            .ok()?;
        if !output.status.success() {
            return None;
        }
        if v2 {
            let value = serde_json::from_slice(&output.stdout).ok()?;
            let catalog = opencode_catalog(&value)?;
            let mut models: Vec<String> = catalog.keys().cloned().collect();
            models.sort();
            if models.is_empty() {
                return None;
            }
            *OPENCODE_VARIANTS.lock().unwrap() = Some((cli.to_string(), Instant::now(), catalog));
            return Some(models);
        }
        *OPENCODE_VARIANTS.lock().unwrap() =
            Some((cli.to_string(), Instant::now(), HashMap::new()));
        let mut models: Vec<String> = String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect();
        models.sort();
        models.dedup();
        (!models.is_empty()).then_some(models)
    })
}

pub(crate) fn omp_cached_models() -> Option<Vec<String>> {
    let db = crate::delegate::Omp.models_cache(&crate::delegate::ProcessEnv)?;
    if !db.exists() {
        return None;
    }
    let conn = rusqlite::Connection::open(&db).ok()?;
    // `authoritative = 1` marks providers whose model list omp actually
    // fetched live (its credentials worked). The static bundles it ships for
    // every other provider (google-vertex, llama.cpp, …) would flood the
    // picker with models the user can't reach, so they stay out.
    let mut stmt = conn
        .prepare("SELECT provider_id, models FROM model_cache WHERE authoritative = 1")
        .ok()?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .ok()?;
    // Local models first, then hosted APIs, aggregators last — mirrors the
    // Klide provider-group order so the top of the picker is the useful part.
    fn provider_rank(id: &str) -> u8 {
        match id {
            "ollama" => 0,
            "anthropic" => 1,
            "openai" => 2,
            "openrouter" => 4,
            _ => 3,
        }
    }
    let mut groups: Vec<(String, Vec<String>)> = Vec::new();
    for (provider, json) in rows.flatten() {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&json) else {
            continue;
        };
        let Some(arr) = value.as_array() else {
            continue;
        };
        // omp's `--model` accepts the qualified "provider/model" form, which
        // also keeps same-named models from colliding across providers.
        let ids: Vec<String> = arr
            .iter()
            .filter_map(|m| m.get("id").and_then(|i| i.as_str()))
            .map(|id| format!("{provider}/{id}"))
            .collect();
        if !ids.is_empty() {
            groups.push((provider, ids));
        }
    }
    groups.sort_by_key(|(p, _)| provider_rank(p));
    let models: Vec<String> = groups.into_iter().flat_map(|(_, ids)| ids).collect();
    if models.is_empty() {
        None
    } else {
        Some(models)
    }
}

/// How many of the most recent Claude Code transcripts to scan for model
/// ids, and how much of each. `~/.claude/projects` can run to hundreds of
/// megabytes — reading ALL of it (the old behaviour) blocked the runtime
/// for seconds every time the model list loaded.
const CLAUDE_RECENT_TRANSCRIPTS: usize = 12;
const CLAUDE_TRANSCRIPT_SCAN_BYTES: u64 = 256 * 1024;

pub(crate) fn claude_cached_models() -> Option<Vec<String>> {
    let env = crate::delegate::ProcessEnv;
    let claude_dir = crate::delegate::ClaudeCode.config_home(&env)?;
    let mut models = Vec::new();

    // Recent transcripts first — the models the user actually runs today.
    let mut transcripts: Vec<(std::time::SystemTime, std::path::PathBuf)> = Vec::new();
    collect_jsonl_paths(
        &crate::delegate::ClaudeCode.sessions_dir(&env)?,
        &mut transcripts,
        0,
    );
    transcripts.sort_by_key(|(mtime, _)| std::cmp::Reverse(*mtime));
    for (_, path) in transcripts.into_iter().take(CLAUDE_RECENT_TRANSCRIPTS) {
        scan_for_claude_models(&path, &mut models);
    }

    // Then the stats cache — it can lag months behind, so it only fills in
    // models the recent transcripts didn't mention.
    let stats_path = claude_dir.join("stats-cache.json");
    if let Ok(text) = std::fs::read_to_string(stats_path) {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
            if let Some(usage) = value.get("modelUsage").and_then(|usage| usage.as_object()) {
                models.extend(
                    usage
                        .keys()
                        .filter(|model| is_claude_model_id(model))
                        .cloned(),
                );
            }
        }
    }

    // Dedup keeping first-seen order, so recency (not a hardcoded family
    // ranking) decides what tops the picker.
    let mut seen = std::collections::HashSet::new();
    models.retain(|m| seen.insert(m.clone()));
    if models.is_empty() {
        None
    } else {
        Some(models)
    }
}

fn collect_jsonl_paths(
    path: &std::path::Path,
    out: &mut Vec<(std::time::SystemTime, std::path::PathBuf)>,
    depth: usize,
) {
    if depth > 4 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(path) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_jsonl_paths(&path, out, depth + 1);
            continue;
        }
        if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
        out.push((mtime, path));
    }
}

/// Scan the head of one transcript for Claude model ids. Model ids repeat on
/// every assistant message, so the first chunk is enough — never read whole
/// files here (transcripts can be tens of megabytes each).
fn scan_for_claude_models(path: &std::path::Path, models: &mut Vec<String>) {
    use std::io::Read;
    let Ok(file) = std::fs::File::open(path) else {
        return;
    };
    let mut buf = Vec::new();
    if file
        .take(CLAUDE_TRANSCRIPT_SCAN_BYTES)
        .read_to_end(&mut buf)
        .is_err()
    {
        return;
    }
    let text = String::from_utf8_lossy(&buf);
    for token in text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '-')) {
        if is_claude_model_id(token) {
            models.push(token.to_string());
        }
    }
}

fn is_claude_model_id(model: &str) -> bool {
    let Some(rest) = model.strip_prefix("claude-") else {
        return false;
    };
    let family = rest.split('-').next().unwrap_or_default();
    // Fable/Mythos ids carry a single version digit ("claude-fable-5"), the
    // older families two ("claude-sonnet-4-6") — require at least one.
    if !matches!(family, "sonnet" | "opus" | "haiku" | "fable" | "mythos") {
        return false;
    }
    let parts: Vec<&str> = rest.split('-').skip(1).collect();
    if parts.is_empty() {
        return false;
    }
    parts
        .iter()
        .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()))
}

/// The Codex CLI's own model manifest (`~/.codex/models_cache.json`), which it
/// refreshes from OpenAI and then obeys. Klide reads that file rather than
/// keeping a second table of OpenAI model facts — a private copy would be
/// wrong the day a model ships or an effort is renamed.
/// The read takes the manifest's path explicitly — so the parsing is
/// exercised by a test with a fixture rather than by whatever sits in the
/// developer's Codex home. Where that file is, is the adapter's to say.
fn codex_manifest_models_in(manifest: &std::path::Path) -> Option<Vec<serde_json::Value>> {
    let text = std::fs::read_to_string(manifest).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    Some(value.get("models")?.as_array()?.clone())
}

/// `models_cache.json` under the Codex home the CLI itself uses.
fn codex_home() -> Option<std::path::PathBuf> {
    crate::delegate::Codex.models_cache(&crate::delegate::ProcessEnv)
}

/// One manifest row, by the slug the CLI takes on `-m`.
fn codex_manifest_entry_in(home: &std::path::Path, model: &str) -> Option<serde_json::Value> {
    codex_manifest_models_in(home)?
        .into_iter()
        .find(|entry| entry.get("slug").and_then(|slug| slug.as_str()) == Some(model))
}

/// The reasoning efforts one Codex model accepts, weakest first, straight from
/// the manifest. The sets differ per model — `gpt-6-astra` takes low…ultra and
/// no `minimal`, `gpt-5.5` stops at `xhigh` — so Klide offers exactly the set
/// the CLI published for the chosen model, or no dial at all.
pub(crate) fn codex_reasoning_levels(model: &str) -> Option<Vec<String>> {
    codex_reasoning_levels_in(&codex_home()?, model)
}

fn codex_reasoning_levels_in(home: &std::path::Path, model: &str) -> Option<Vec<String>> {
    reasoning_levels_of(&codex_manifest_entry_in(home, model)?)
}

/// The `supported_reasoning_levels` of one manifest row. Split out from the
/// file read so the shape this depends on is pinned by a test instead of by
/// whatever happens to sit in the developer's `~/.codex`.
fn reasoning_levels_of(entry: &serde_json::Value) -> Option<Vec<String>> {
    let levels: Vec<String> = entry
        .get("supported_reasoning_levels")?
        .as_array()?
        .iter()
        .filter_map(|level| level.get("effort").and_then(|effort| effort.as_str()))
        .map(str::to_string)
        .collect();
    (!levels.is_empty()).then_some(levels)
}

pub(crate) fn codex_cached_models() -> Option<Vec<String>> {
    codex_cached_models_in(&codex_home()?)
}

fn codex_cached_models_in(home: &std::path::Path) -> Option<Vec<String>> {
    // In the CLI's own order — the manifest's `priority`, its default first —
    // not alphabetical: a card that shows the first few rows should show the
    // ones Codex itself would lead with, and the manifest says nothing about
    // which a given plan may run, so the CLI's ranking is the best signal.
    let mut ranked: Vec<(u64, String)> = codex_manifest_models_in(home)?
        .iter()
        .filter(|model| model.get("visibility").and_then(|v| v.as_str()) != Some("hide"))
        .filter_map(|model| {
            let slug = model.get("slug").and_then(|slug| slug.as_str())?;
            let priority = model
                .get("priority")
                .and_then(|p| p.as_u64())
                .unwrap_or(u64::MAX);
            Some((priority, slug.to_string()))
        })
        .collect();
    ranked.sort();
    let mut models: Vec<String> = ranked.into_iter().map(|(_, slug)| slug).collect();
    models.dedup();
    if models.is_empty() {
        None
    } else {
        Some(models)
    }
}

pub(crate) fn codex_context_window(model: &str) -> Option<usize> {
    codex_context_window_in(&codex_home()?, model)
}

pub(crate) fn vibe_cached_models() -> Option<Vec<String>> {
    vibe_cached_models_in(&crate::delegate::Vibe.models_cache(&crate::delegate::ProcessEnv)?)
}

/// Vibe caches the account's model catalogue at
/// `$VIBE_HOME/model_catalog_cache.json`, keyed by the login's `oidc:v1:…`
/// id — the first entry's `payload.models` is the list the CLI's own picker
/// shows, in the CLI's order (recommended models first).
fn vibe_cached_models_in(cache: &std::path::Path) -> Option<Vec<String>> {
    let models = vibe_catalog_models(cache)?;
    let mut out: Vec<String> = models
        .iter()
        .filter_map(|m| {
            let id = m.get("id")?.as_str()?;
            (!id.trim().is_empty()).then(|| id.to_string())
        })
        .collect();
    out.dedup();
    (!out.is_empty()).then_some(out)
}

pub(crate) fn vibe_model_context_window(model: &str) -> Option<usize> {
    vibe_model_context_window_in(&crate::delegate::Vibe.models_cache(&crate::delegate::ProcessEnv)?, model)
}

/// The limit Vibe publishes for one of its catalogue models —
/// `max_context_length` on the model's entry in the same
/// `$VIBE_HOME/model_catalog_cache.json`. The picker may name an alias
/// (`mistral-large-4` for `mistral-large-4-0`), so `id` and every `aliases`
/// entry match.
fn vibe_model_context_window_in(cache: &std::path::Path, model: &str) -> Option<usize> {
    vibe_catalog_entry(cache, model)?
        .get("max_context_length")
        .and_then(|v| v.as_u64())
        .map(|v| v as usize)
}

pub(crate) fn vibe_reasoning_levels(model: &str) -> Option<Vec<String>> {
    vibe_reasoning_levels_in(&crate::delegate::Vibe.models_cache(&crate::delegate::ProcessEnv)?, model)
}

/// Vibe's catalog prefers high, then the last level in the original catalog order.
pub(crate) fn vibe_default_reasoning_level(levels: &[String]) -> Option<&str> {
    levels.iter().find(|level| level.as_str() == "high")
        .or_else(|| levels.last())
        .map(String::as_str)
}

fn vibe_reasoning_levels_in(cache: &std::path::Path, model: &str) -> Option<Vec<String>> {
    let entry = vibe_catalog_entry(cache, model)?;
    let levels = entry.get("parameters")?.get("reasoning")?.as_array()?;
    let mut choices = Vec::new();
    for level in levels.iter().filter_map(|value| value.as_str()) {
        let level = match level.trim() {
            "" => continue,
            // The catalog uses the API spelling. Vibe's own catalog layer
            // (_thinking_levels in core/config/layers/model_catalog.py)
            // converts it to the CLI spelling documented by --thinking.
            "none" => "off",
            level => level,
        };
        if !choices.iter().any(|choice| choice == level) {
            choices.push(level.to_string());
        }
    }
    Some(choices)
}

fn vibe_catalog_models(cache: &std::path::Path) -> Option<Vec<serde_json::Value>> {
    let bytes = std::fs::read(cache).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    // One entry per login Vibe has seen; a stale one from an older login
    // stays behind. serde_json sorts keys, so "first" is alphabetical, not
    // the live account: take the most recently stored entry instead.
    value
        .as_object()?
        .values()
        .max_by_key(|entry| entry.get("stored_at_timestamp").and_then(|t| t.as_f64()).unwrap_or(0.0) as i64)?
        .get("payload")?
        .get("models")?
        .as_array()
        .cloned()
}

fn vibe_catalog_entry(cache: &std::path::Path, model: &str) -> Option<serde_json::Value> {
    vibe_catalog_models(cache)?.into_iter().find(|m| {
        m.get("id").and_then(|v| v.as_str()) == Some(model)
            || m
                .get("aliases")
                .and_then(|v| v.as_array())
                .is_some_and(|aliases| aliases.iter().any(|a| a.as_str() == Some(model)))
    })
}

fn codex_context_window_in(home: &std::path::Path, model: &str) -> Option<usize> {
    codex_manifest_entry_in(home, model)?
        .get("context_window")
        .and_then(|window| window.as_u64())
        .map(|window| window as usize)
}

pub(crate) fn find_context_window(value: &serde_json::Value) -> Option<usize> {
    match value {
        serde_json::Value::Number(n) => n.as_u64().map(|n| n as usize),
        serde_json::Value::Object(map) => {
            for key in [
                "context_window",
                "max_context_window",
                "context_length",
                "num_ctx",
                "n_ctx",
            ] {
                if let Some(window) = map.get(key).and_then(find_context_window) {
                    return Some(window);
                }
            }
            // GGUF reports the window under an architecture-prefixed key, e.g.
            // "llama.context_length", "gemma.context_length",
            // "lfm2moe.context_length". Match the suffix so we don't have to
            // enumerate every model family.
            for (key, child) in map {
                if key.ends_with(".context_length") {
                    if let Some(window) = find_context_window(child) {
                        return Some(window);
                    }
                }
            }
            // Last resort: recurse, but only accept a plausible window. Without
            // the ceiling a stray field like "general.parameter_count"
            // (8.4 billion) gets mistaken for the window, and Ollama is then
            // asked to size an absurd KV cache — which silently kills the run.
            for child in map.values() {
                if let Some(window) = find_context_window(child) {
                    if (1024..=10_000_000).contains(&window) {
                        return Some(window);
                    }
                }
            }
            None
        }
        serde_json::Value::Array(items) => items.iter().find_map(find_context_window),
        _ => None,
    }
}

/// The one answer, on the wire: what this provider + model can do. The
/// `ai_model_*` commands below each read one field of it and exist so older
/// callers keep working; a surface that needs several facts asks this once.
/// `allow_activation_probe` false keeps the call passive (no chat probe that
/// would load a cold local model).
#[tauri::command]
pub(crate) async fn ai_model_capabilities(
    provider: String,
    model: String,
    allow_activation_probe: Option<bool>,
) -> Result<crate::model_capabilities::ModelCapabilities, String> {
    crate::model_capabilities::capabilities(
        &provider,
        &model,
        allow_activation_probe.unwrap_or(true),
    )
    .await
}

/// The model's trained context window, or `None` when nobody published one.
#[tauri::command]
pub(crate) async fn ai_context_window(
    provider: String,
    model: String,
) -> Result<Option<usize>, String> {
    Ok(
        crate::model_capabilities::capabilities(&provider, &model, false)
            .await?
            .context_window,
    )
}

#[tauri::command]
pub(crate) async fn ai_model_supports_tools(
    provider: String,
    model: String,
) -> Result<bool, String> {
    Ok(
        crate::model_capabilities::capabilities(&provider, &model, false)
            .await?
            .supports_tools,
    )
}

/// Whether the model can accept image input, so the composer only offers
/// image attach where the model can actually see it. Conservative on the
/// unknown side — a wrong `false` just hides the attach button, whereas a
/// wrong `true` sends an image to a blind model and errors.
#[tauri::command]
pub(crate) async fn ai_model_supports_vision(
    provider: String,
    model: String,
) -> Result<bool, String> {
    Ok(
        crate::model_capabilities::capabilities(&provider, &model, false)
            .await?
            .supports_vision,
    )
}

/// Which reasoning efforts this provider+model actually accepts, weakest
/// first. Empty means "no dial here", and every surface reads it that way — a
/// picker that offers a level the model ignores is worse than no picker.
#[tauri::command]
pub(crate) async fn ai_model_reflection_levels(
    provider: String,
    model: String,
) -> Result<Vec<String>, String> {
    Ok(
        crate::model_capabilities::capabilities(&provider, &model, true)
            .await?
            .reasoning_levels,
    )
}

#[tauri::command]
pub(crate) async fn ai_model_supports_reflection(
    provider: String,
    model: String,
) -> Result<bool, String> {
    Ok(
        crate::model_capabilities::capabilities(&provider, &model, true)
            .await?
            .supports_reasoning(),
    )
}

/// Exact token count for a single message's text under a specific model's own
/// tokenizer, where the provider exposes one; otherwise a clearly-marked
/// estimate. `exact: false` means the caller should render the number as
/// approximate (≈). This counts message *content* — the chat-template wrapper
/// (role tags, tool framing, special tokens) the model also sees is not
/// attributed here, so per-message counts won't sum to a full-prompt count.
#[derive(serde::Serialize)]
pub(crate) struct TokenCount {
    pub tokens: u64,
    pub exact: bool,
}

/// Mirror of the frontend `estimateTokens` heuristic (~3.7 chars/token) so the
/// fallback path agrees with the live context gauge.
fn estimate_tokens(text: &str) -> u64 {
    if text.trim().is_empty() {
        return 0;
    }
    (text.chars().count() as f64 / 3.7).ceil() as u64
}

#[tauri::command]
pub(crate) async fn ai_count_tokens(
    provider: String,
    model: String,
    text: String,
) -> Result<TokenCount, String> {
    if text.trim().is_empty() {
        return Ok(TokenCount {
            tokens: 0,
            exact: true,
        });
    }

    // Ollama exposes a local, free, instant tokenizer for the loaded model.
    if provider == "ollama" {
        let res = reqwest::Client::new()
            .post(format!("{OLLAMA_URL}/api/tokenize"))
            .json(&serde_json::json!({ "model": model, "text": text }))
            .send()
            .await;
        // Older Ollama builds lack /api/tokenize — degrade to the estimate
        // rather than erroring the whole call.
        if let Ok(res) = res {
            if res.status().is_success() {
                if let Ok(value) = res.json::<serde_json::Value>().await {
                    if let Some(tokens) = value.get("tokens").and_then(|t| t.as_array()) {
                        return Ok(TokenCount {
                            tokens: tokens.len() as u64,
                            exact: true,
                        });
                    }
                }
            }
        }
        return Ok(TokenCount {
            tokens: estimate_tokens(&text),
            exact: false,
        });
    }

    // Anthropic's count_tokens endpoint is exact for Claude.
    if provider == "anthropic" {
        if let Some(key) = provider_key("anthropic")? {
            let res = reqwest::Client::new()
                .post("https://api.anthropic.com/v1/messages/count_tokens")
                .header("x-api-key", key)
                .header("anthropic-version", ANTHROPIC_VERSION)
                .json(&serde_json::json!({
                    "model": model,
                    "messages": [{ "role": "user", "content": text }],
                }))
                .send()
                .await
                .map_err(|e| format!("Unable to reach Anthropic: {e}"))?;
            if res.status().is_success() {
                if let Ok(value) = res.json::<serde_json::Value>().await {
                    if let Some(n) = value.get("input_tokens").and_then(|v| v.as_u64()) {
                        return Ok(TokenCount {
                            tokens: n,
                            exact: true,
                        });
                    }
                }
            }
        }
        return Ok(TokenCount {
            tokens: estimate_tokens(&text),
            exact: false,
        });
    }

    // OpenAI-wire providers (openai/mistral/xai/mlx/self-hosted) expose no
    // count endpoint — exact counting would need a bundled per-model
    // tokenizer. Best-effort estimate, marked approximate.
    Ok(TokenCount {
        tokens: estimate_tokens(&text),
        exact: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_listing_names_a_model_by_id_or_by_its_dated_snapshot() {
        let ids = [
            "claude-haiku-4-5-20251001".to_string(),
            "mistral-medium-latest".to_string(),
        ];
        assert!(listing_names(ids.iter(), "mistral-medium-latest"));
        assert!(listing_names(ids.iter(), "claude-haiku-4-5"));
        assert!(!listing_names(ids.iter(), "mistral-large-latest"));
        // A longer name is another model, not a snapshot.
        assert!(!listing_names(ids.iter(), "claude-haiku-4"));
        assert!(!listing_names(ids.iter(), "mistral-medium"));
    }

    #[tokio::test]
    async fn only_a_listing_that_loaded_can_rule_a_model_out() {
        assert_eq!(key_lists_model("deepseek", "deepseek-chat").await, None);
        seed_listing("deepseek", &["deepseek-chat".to_string()]);
        assert_eq!(
            key_lists_model("deepseek", "deepseek-chat").await,
            Some(true)
        );
        assert_eq!(
            key_lists_model("deepseek", "deepseek-reasoner").await,
            Some(false)
        );
        assert_eq!(key_lists_model("ollama", "anything").await, None);
    }

    #[test]
    fn opencode_variants_follow_each_models_metadata() {
        let catalog = opencode_catalog(&serde_json::json!({"data":[
            {"providerID":"opencode-go","id":"minimax-m3","variants":[{"id":"none","settings":{"thinking":{"type":"disabled"}}},{"id":"thinking","settings":{"thinking":{"type":"adaptive"}}}]},
            {"providerID":"opencode-go","id":"glm-5.3-flash","variants":[{"id":"low","settings":{"reasoningEffort":"low"}},{"id":"high","settings":{"reasoningEffort":"high"}}]},
            {"providerID":"mock","id":"plain","capabilities":{"input":["text","image"]},"limit":{"context":1000000,"output":131072},"variants":[{"id":"batch","body":{"service_tier":"flex"}}]}
        ]})).unwrap();
        assert_eq!(
            catalog["opencode-go/minimax-m3"].reasoning_levels,
            ["none", "thinking"]
        );
        assert_eq!(
            catalog["opencode-go/glm-5.3-flash"].reasoning_levels,
            ["low", "high"]
        );
        assert!(catalog["mock/plain"].reasoning_levels.is_empty());
        assert_eq!(catalog["mock/plain"].supports_vision, Some(true));
        assert_eq!(catalog["opencode-go/minimax-m3"].supports_vision, None);
        assert_eq!(catalog["mock/plain"].context_window, Some(1_000_000));
        assert_eq!(catalog["mock/plain"].max_output_tokens, Some(131_072));
        assert_eq!(catalog["opencode-go/minimax-m3"].context_window, None);
    }

    #[test]
    fn claude_model_id_accepts_the_modern_naming_only() {
        // Modern: claude-<family>-<num>[-<num>…].
        assert!(is_claude_model_id("claude-sonnet-4-6"));
        assert!(is_claude_model_id("claude-opus-4-6"));
        assert!(is_claude_model_id("claude-haiku-4-5"));
        assert!(is_claude_model_id("claude-sonnet-4-6-20251114")); // dated build
        assert!(is_claude_model_id("claude-fable-5")); // single version digit
        assert!(is_claude_model_id("claude-mythos-5"));
        // Old date-style / 3.x naming and non-Claude ids are rejected.
        assert!(!is_claude_model_id("claude-3-5-sonnet")); // family slot is "3"
        assert!(!is_claude_model_id("gpt-5")); // no claude- prefix
        assert!(!is_claude_model_id("claude-fable")); // no version at all
        assert!(!is_claude_model_id("claude-sonnet-latest")); // non-numeric tail
        assert!(!is_claude_model_id("claude-sonnet-4-x"));
    }

    #[test]
    fn deepseek_balance_parses_string_amounts_and_skips_non_usd() {
        // DeepSeek returns the amounts as decimal strings.
        let usd = serde_json::json!({
            "is_available": true,
            "balance_infos": [
                { "currency": "USD", "total_balance": "12.34",
                  "granted_balance": "0.00", "topped_up_balance": "12.34" }
            ]
        });
        assert_eq!(deepseek_usd_balance(&usd), Some(12.34));
        // A CNY-only account has no dollar figure to show — better no gauge
        // than a yuan amount rendered behind a `$`.
        let cny = serde_json::json!({
            "is_available": true,
            "balance_infos": [{ "currency": "CNY", "total_balance": "88.00" }]
        });
        assert_eq!(deepseek_usd_balance(&cny), None);
        // Malformed / empty payloads degrade to "no balance", never a panic.
        assert_eq!(deepseek_usd_balance(&serde_json::json!({})), None);
        assert_eq!(
            deepseek_usd_balance(&serde_json::json!({ "balance_infos": [] })),
            None
        );
    }

    #[test]
    fn find_context_window_walks_known_keys_and_nests() {
        // A bare number is taken as-is (no floor).
        assert_eq!(
            find_context_window(&serde_json::json!({ "context_length": 512 })),
            Some(512)
        );
        // Direct key on the top object.
        assert_eq!(
            find_context_window(&serde_json::json!({ "context_window": 200_000 })),
            Some(200_000)
        );
        // Nested under an unknown key — recursion finds n_ctx (≥1024 floor met).
        assert_eq!(
            find_context_window(&serde_json::json!({ "details": { "n_ctx": 8192 } })),
            Some(8192)
        );
        // A small stray number nested under unknown keys is below the 1024
        // floor for the recursive branch, so it's ignored rather than returned.
        assert_eq!(
            find_context_window(&serde_json::json!({ "foo": { "bar": 10 } })),
            None
        );
    }

    #[test]
    fn find_context_window_handles_gguf_prefix_and_ignores_param_count() {
        // Real shape of Ollama /api/show model_info for LFM2.5-8B-A1B: the
        // window lives under an architecture-prefixed key, and there is a far
        // larger "parameter_count" that must NOT be mistaken for the window.
        let value = serde_json::json!({
            "model_info": {
                "general.parameter_count": 8_467_856_832_u64,
                "lfm2moe.context_length": 128_000,
                "lfm2moe.vocab_size": 128_000,
            }
        });
        assert_eq!(find_context_window(&value), Some(128_000));
    }

    #[test]
    fn parse_openai_models_meta_reads_mistral_shape() {
        // Mistral `/v1/models`: the window is `max_context_length`, tools and
        // vision are booleans under `capabilities`.
        let value = serde_json::json!({
            "data": [
                {
                    "id": "mistral-large-latest",
                    "max_context_length": 262_144,
                    "capabilities": { "completion_chat": true, "function_calling": true, "vision": true }
                },
                {
                    "id": "mistral-embed",
                    "max_context_length": 8_192,
                    "capabilities": { "completion_chat": false, "function_calling": false, "vision": false }
                }
            ]
        });
        let meta = parse_openai_models_meta(&value);
        assert_eq!(meta["mistral-large-latest"].context_length, Some(262_144));
        assert_eq!(meta["mistral-large-latest"].supports_tools, Some(true));
        assert_eq!(meta["mistral-large-latest"].supports_vision, Some(true));
        assert_eq!(meta["mistral-embed"].supports_tools, Some(false));
        assert_eq!(meta["mistral-embed"].supports_vision, Some(false));
        // An object of booleans is Mistral's shape, not Ollama's list: no task.
        assert_eq!(meta["mistral-large-latest"].task, None);
    }

    #[test]
    fn parse_openai_models_meta_reads_opencode_go_shape() {
        // Rows from https://opencode.ai/inference/go/v1/models, 2026-12-24.
        let value = serde_json::json!({ "data": [
            { "id": "glm-5.3-flash", "type": "chat", "modalities": { "input": ["text", "image/png"], "output": ["text"] },
              "capabilities": { "tools": { "supported": true }, "reasoning": { "supported": true, "effort": ["low", "high", "max"] } },
              "limit": { "context": 1000000, "output": 131072 }, "cost": { "text": { "input": { "price": 0.15 } } } },
            { "id": "glm-5.3", "type": "chat", "modalities": { "input": ["text"] }, "capabilities": { "reasoning": { "supported": true, "toggle": true } } },
            { "id": "jev-1.16", "type": "decision" },
            { "id": "qwen3-embedding-8b", "type": "embedding" }
        ] });
        let meta = parse_openai_models_meta(&value);
        let flash = &meta["glm-5.3-flash"];
        assert_eq!((flash.context_length, flash.supports_tools, flash.supports_vision), (Some(1_000_000), Some(true), Some(true)));
        assert_eq!(flash.reasoning_levels.as_deref(), Some(&["low".to_string(), "high".into(), "max".into()][..]));
        // The plan is flat: its token prices are not a bill.
        assert_eq!(flash.input_per_million, None);
        assert!(flash.chats());
        assert_eq!(meta["glm-5.3"].supports_vision, Some(false));
        assert_eq!(meta["glm-5.3"].reasoning_levels.as_deref(), Some(&[][..]));
        assert!(!meta["jev-1.16"].chats() && !meta["qwen3-embedding-8b"].chats());
    }

    #[test]
    fn parse_openai_models_meta_reads_what_a_model_is_for() {
        // ontraak-llm-api writes `task`; a bare Ollama listing only has the
        // capabilities array. A row that says neither is assumed to chat.
        let value = serde_json::json!({
            "data": [
                { "id": "qwen3.8:27b-mlx", "task": "chat", "capabilities": ["completion", "tools"] },
                { "id": "bge-m3:latest", "task": "embedding", "capabilities": ["embedding"] },
                { "id": "glm-ocr:latest", "task": "ocr", "capabilities": ["completion", "vision"] },
                { "id": "nomic-embed-text", "capabilities": ["embedding"] },
                { "id": "gpt-oss:20b" }
            ]
        });
        let meta = parse_openai_models_meta(&value);
        assert!(meta["qwen3.8:27b-mlx"].chats());
        assert_eq!(meta["bge-m3:latest"].task.as_deref(), Some("embedding"));
        assert!(!meta["bge-m3:latest"].chats());
        assert!(!meta["glm-ocr:latest"].chats());
        assert_eq!(meta["nomic-embed-text"].task.as_deref(), Some("embedding"));
        assert_eq!(meta["gpt-oss:20b"].task, None);
        assert!(meta["gpt-oss:20b"].chats());
    }

    #[test]
    fn parse_openai_models_meta_reads_window_and_tool_support() {
        // OpenRouter `/models` shape: per-model context_length +
        // supported_parameters. Tool support is true iff "tools" is listed.
        let value = serde_json::json!({
            "data": [
                {
                    "id": "google/gemini-3.5-flash",
                    "context_length": 1_048_576,
                    "supported_parameters": ["tools", "tool_choice", "response_format"],
                    // OpenRouter encodes per-token prices as strings.
                    "pricing": { "prompt": "0.0000015", "completion": "0.000009" }
                },
                {
                    "id": "some/base-model",
                    "context_length": 8_192,
                    "supported_parameters": ["temperature", "top_p"]
                },
                {
                    // Window only under top_provider; no supported_parameters.
                    "id": "vendor/quiet",
                    "top_provider": { "context_length": 32_768 }
                },
                {
                    // OpenRouter's router: price decided per request, written -1.
                    "id": "openrouter/auto",
                    "context_length": 2_000_000,
                    "supported_parameters": ["tools"],
                    "pricing": { "prompt": "-1", "completion": "-1" }
                },
                { "noid": 1 }
            ]
        });
        let meta = parse_openai_models_meta(&value);
        assert_eq!(
            meta["google/gemini-3.5-flash"].context_length,
            Some(1_048_576)
        );
        assert_eq!(meta["google/gemini-3.5-flash"].supports_tools, Some(true));
        // String prices scale per-token → per-million: 0.0000015 → 1.5.
        assert_eq!(meta["google/gemini-3.5-flash"].input_per_million, Some(1.5));
        assert_eq!(
            meta["google/gemini-3.5-flash"].output_per_million,
            Some(9.0)
        );
        // No pricing block → None, never 0.
        assert_eq!(meta["vendor/quiet"].input_per_million, None);
        // A -1 price is "decided per request", not a price — never "cheapest".
        assert_eq!(meta["openrouter/auto"].input_per_million, None);
        assert_eq!(meta["openrouter/auto"].output_per_million, None);
        assert_eq!(meta["openrouter/auto"].supports_tools, Some(true));
        assert_eq!(meta["some/base-model"].supports_tools, Some(false));
        // Falls back to top_provider.context_length; tool support unknown.
        assert_eq!(meta["vendor/quiet"].context_length, Some(32_768));
        assert_eq!(meta["vendor/quiet"].supports_tools, None);
        // Entry without an id is skipped, never panics.
        assert_eq!(meta.len(), 4);
    }

    #[test]
    fn normalize_model_ids_pulls_string_ids_from_data() {
        let value = serde_json::json!({
            "data": [{ "id": "a" }, { "id": "b" }, { "noid": 1 }]
        });
        assert_eq!(normalize_model_ids(&value), vec!["a", "b"]);
        // Gemini lists `models/…`; chat takes the bare name.
        let gemini = serde_json::json!({ "data": [{ "id": "models/gemini-flash-latest" }] });
        assert_eq!(normalize_model_ids(&gemini), vec!["gemini-flash-latest"]);
        // No data array → empty, never panics.
        assert!(normalize_model_ids(&serde_json::json!({})).is_empty());
        assert!(normalize_model_ids(&serde_json::json!({ "data": "nope" })).is_empty());
    }

    /// A throwaway HOME holding a `~/.codex/models_cache.json`, so the
    /// manifest reads are exercised against a fixture rather than against
    /// whatever the developer's Codex last cached.
    fn codex_home_fixture(name: &str, manifest: &str) -> std::path::PathBuf {
        let home = std::env::temp_dir().join(format!("klide-models-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let path = crate::delegate::Codex
            .models_cache(&crate::delegate::home::test_env(&home))
            .unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, manifest).unwrap();
        path
    }

    /// Trimmed to the fields Klide reads, in the shape the CLI writes: a
    /// listed model, a hidden one, and one the manifest gives no efforts.
    const CODEX_MANIFEST: &str = r#"{
      "fetched_at": "2026-09-10T21:34:08Z",
      "client_version": "0.154.0",
      "models": [
        {
          "slug": "gpt-6-astra",
          "visibility": "list",
          "context_window": 272000,
          "default_reasoning_level": "low",
          "supported_reasoning_levels": [
            { "effort": "low" }, { "effort": "medium" }, { "effort": "high" },
            { "effort": "xhigh" }, { "effort": "max" }, { "effort": "ultra" }
          ]
        },
        {
          "slug": "gpt-reserve",
          "visibility": "hide",
          "context_window": 200000,
          "supported_reasoning_levels": [{ "effort": "low" }]
        },
        { "slug": "gpt-plain", "visibility": "list", "context_window": 128000 }
      ]
    }"#;

    #[test]
    fn codex_manifest_reads_levels_models_and_windows_from_one_file() {
        let home = codex_home_fixture("manifest", CODEX_MANIFEST);

        assert_eq!(
            codex_reasoning_levels_in(&home, "gpt-6-astra").unwrap(),
            vec!["low", "medium", "high", "xhigh", "max", "ultra"]
        );
        // A row the manifest gives no efforts has no dial — not an empty one.
        assert!(codex_reasoning_levels_in(&home, "gpt-plain").is_none());
        // A model that isn't in the manifest at all is unknown, not empty.
        assert!(codex_reasoning_levels_in(&home, "gpt-9-imaginary").is_none());

        // The picker lists what the CLI would show, in the CLI's order: hidden
        // rows stay hidden, a ranked row leads an unranked one.
        assert_eq!(
            codex_cached_models_in(&home).unwrap(),
            vec!["gpt-6-astra", "gpt-plain"]
        );

        // The window comes from the same row, so one file answers all three.
        assert_eq!(codex_context_window_in(&home, "gpt-6-astra"), Some(272_000));
        assert_eq!(codex_context_window_in(&home, "gpt-9-imaginary"), None);
    }

    #[test]
    fn a_missing_or_corrupt_manifest_is_silence_not_a_panic() {
        // Codex may never have run on this machine, and the cache is written
        // by another process — a half-written file must not take Klide down.
        let empty = std::env::temp_dir().join(format!("klide-models-test-absent-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&empty);
        assert!(codex_reasoning_levels_in(&empty, "gpt-6-astra").is_none());
        assert!(codex_cached_models_in(&empty).is_none());

        let torn = codex_home_fixture("torn", r#"{"models": [{"slug": "gpt-6-as"#);
        assert!(codex_reasoning_levels_in(&torn, "gpt-6-astra").is_none());
        assert!(codex_cached_models_in(&torn).is_none());

        // Well-formed JSON of the wrong shape reads the same way.
        let wrong = codex_home_fixture("wrong-shape", r#"{"models": "soon"}"#);
        assert!(codex_cached_models_in(&wrong).is_none());
    }

    #[test]
    fn codex_reasoning_levels_come_from_the_cli_manifest() {
        // The shape of ~/.codex/models_cache.json, trimmed to what Klide reads.
        let entry = serde_json::json!({
            "slug": "gpt-6-astra",
            "default_reasoning_level": "low",
            "supported_reasoning_levels": [
                { "effort": "low", "description": "Fast responses" },
                { "effort": "medium", "description": "Balances speed and depth" },
                { "effort": "high", "description": "Greater depth" },
                { "effort": "xhigh", "description": "Extra depth" },
                { "effort": "max", "description": "Maximum depth" },
                { "effort": "ultra", "description": "Maximum depth, delegating" },
            ]
        });
        // Note what is NOT here: `minimal`. Klide's own five-level list would
        // have offered it and hidden `max`/`ultra`, so the set is read, never
        // assumed.
        assert_eq!(
            reasoning_levels_of(&entry).unwrap(),
            vec!["low", "medium", "high", "xhigh", "max", "ultra"]
        );
        // A model row without the field means "no dial", not an empty dial.
        assert!(reasoning_levels_of(&serde_json::json!({ "slug": "x" })).is_none());
        assert!(
            reasoning_levels_of(&serde_json::json!({ "supported_reasoning_levels": [] })).is_none()
        );
    }

    /// One fake repo in a hub cache: snapshots link into `blobs/` on Unix.
    /// Elsewhere use copies, as the hub does without symlink privileges.
    /// A `None` body leaves a dangling link or missing file (an interrupted download).
    fn hub_repo(hub: &std::path::Path, repo: &str, files: &[(&str, Option<&str>)]) {
        let root = hub.join(repo);
        let snapshot = root.join("snapshots/abc123");
        std::fs::create_dir_all(&snapshot).unwrap();
        std::fs::create_dir_all(root.join("blobs")).unwrap();
        for (name, body) in files {
            let blob = root.join("blobs").join(format!("blob-{name}"));
            if let Some(body) = body {
                std::fs::write(&blob, body).unwrap();
            }
            #[cfg(unix)]
            std::os::unix::fs::symlink(&blob, snapshot.join(name)).unwrap();
            #[cfg(not(unix))]
            if body.is_some() { std::fs::copy(&blob, snapshot.join(name)).unwrap(); }
        }
    }

    #[test]
    fn mlx_models_are_the_complete_mlx_downloads_in_the_hub_cache() {
        let hub = std::env::temp_dir().join(format!("klide-hf-hub-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&hub);
        let weights = Some("weights");
        hub_repo(&hub, "models--LiquidAI--LFM3-1.7B-MLX-4bit", &[("config.json", Some("{}")), ("model.safetensors", weights)]);
        hub_repo(&hub, "models--mlx-community--gemma-4-E2B-it-qat-4bit", &[("config.json", Some("{}")), ("model.safetensors", weights)]);
        // Quantized by mlx_lm.convert, uploaded under a name that doesn't say MLX.
        hub_repo(&hub, "models--someone--tiny-q4", &[("config.json", Some(r#"{"quantization":{"bits":4}}"#)), ("model.safetensors", weights)]);
        // Not MLX: a full-precision checkpoint mlx_lm would have to convert.
        hub_repo(&hub, "models--Qwen--Qwen3-8B", &[("config.json", Some("{}")), ("model.safetensors", weights)]);
        // Download interrupted: the weights link points at no blob.
        hub_repo(&hub, "models--mlx-community--half-done", &[("config.json", Some("{}")), ("model.safetensors", None)]);
        // No weights at all, and a dataset beside the models.
        hub_repo(&hub, "models--mlx-community--config-only", &[("config.json", Some("{}"))]);
        hub_repo(&hub, "datasets--mlx-community--traces", &[("config.json", Some("{}")), ("data.safetensors", weights)]);

        assert_eq!(
            mlx_models_in(&hub),
            vec!["LiquidAI/LFM3-1.7B-MLX-4bit", "mlx-community/gemma-4-E2B-it-qat-4bit", "someone/tiny-q4"]
        );
        assert!(mlx_models_in(&hub.join("missing")).is_empty());
        std::fs::remove_dir_all(&hub).unwrap();
    }

    /// A throwaway VIBE_HOME holding a `model_catalog_cache.json`, so the
    /// catalogue reads run against a fixture rather than the developer's
    /// actual Vibe login.
    fn vibe_cache_fixture(name: &str, catalog: &str) -> std::path::PathBuf {
        let home = std::env::temp_dir().join(format!("klide-models-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let path = crate::delegate::Vibe
            .models_cache(&crate::delegate::home::test_env(&home))
            .unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, catalog).unwrap();
        path
    }

    /// The shape of `$VIBE_HOME/model_catalog_cache.json`, trimmed to the
    /// fields Klide reads: one entry keyed by the login's `oidc:v1:…` id.
    const VIBE_CATALOG: &str = r#"{
      "oidc:v1:abc123": {
        "stored_at_timestamp": 1795018595,
        "payload": {
          "models": [
            {
              "id": "mistral-large-4-0",
              "aliases": ["mistral-large-4-0-3", "mistral-large-4"],
              "max_context_length": 1048576,
              "capabilities": { "completion_chat": true, "function_calling": true, "vision": true }
            },
            {
              "id": "mistral-medium-latest",
              "aliases": ["mistral-medium", "mistral-medium-3.5"],
              "max_context_length": 262144,
              "parameters": { "reasoning": ["none", "high", "high", ""] },
              "capabilities": { "completion_chat": true, "function_calling": true, "vision": true }
            }
          ]
        }
      }
    }"#;

    #[test]
    fn vibe_catalog_reads_the_window_by_id_and_by_alias() {
        let cache = vibe_cache_fixture("vibe-catalog", VIBE_CATALOG);
        assert_eq!(vibe_model_context_window_in(&cache, "mistral-large-4-0"), Some(1_048_576));
        // The picker may show an alias; the limit follows the real entry.
        assert_eq!(vibe_model_context_window_in(&cache, "mistral-large-4"), Some(1_048_576));
        assert_eq!(vibe_model_context_window_in(&cache, "mistral-medium-latest"), Some(262_144));
        // A model the catalogue doesn't list is unknown, not zero.
        assert_eq!(vibe_model_context_window_in(&cache, "gpt-9-imaginary"), None);
    }

    #[test]
    fn vibe_catalog_reads_the_newest_login_not_the_first_key() {
        // A stale login's entry sorts first ("63fa…" < "oidc…"); the live
        // one is newer and lists more models.
        let cache = vibe_cache_fixture("vibe-two-logins", r#"{
          "63fa44d2": { "stored_at_timestamp": 1797347355,
            "payload": { "models": [ { "id": "mistral-large-4-0" } ] } },
          "oidc:v1:96dd": { "stored_at_timestamp": 1797779939,
            "payload": { "models": [ { "id": "mistral-large-4-0" }, { "id": "mistral-5-0-flash" } ] } }
        }"#);
        assert_eq!(
            vibe_cached_models_in(&cache).unwrap(),
            ["mistral-large-4-0", "mistral-5-0-flash"]
        );
    }

    #[test]
    fn vibe_catalog_reads_advertised_thinking_levels_by_alias() {
        let cache = vibe_cache_fixture("vibe-thinking", VIBE_CATALOG);
        assert_eq!(
            vibe_reasoning_levels_in(&cache, "mistral-medium"),
            Some(vec!["off".into(), "high".into()])
        );
        assert_eq!(vibe_reasoning_levels_in(&cache, "mistral-large-4"), None);
    }

    #[test]
    fn vibe_default_thinking_prefers_high_then_catalog_order() {
        assert_eq!(vibe_default_reasoning_level(&["low".into(), "high".into(), "max".into()]), Some("high"));
        assert_eq!(vibe_default_reasoning_level(&["custom".into(), "medium".into()]), Some("medium"));
        assert_eq!(vibe_default_reasoning_level(&[]), None);
    }

    #[test]
    fn a_missing_or_corrupt_vibe_catalog_is_silence_not_a_panic() {
        let empty = std::env::temp_dir().join(format!("klide-models-test-vibe-absent-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&empty);
        assert!(vibe_model_context_window_in(&empty.join("model_catalog_cache.json"), "mistral-large-4-0").is_none());

        // The cache is written by another process — a half-written file must
        // not take Klide down.
        let torn = vibe_cache_fixture("vibe-torn", r#"{"oidc:v1:abc": {"payload": {"models": [{"id": "#);
        assert!(vibe_model_context_window_in(&torn, "mistral-large-4-0").is_none());
    }
}
