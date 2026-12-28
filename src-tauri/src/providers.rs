//! Provider registry — one row per provider, every per-provider fact in
//! one place. Replaces the five+1 parallel `match provider { ... }`
//! statements that used to live in `lib.rs`.
//!
//! Adding a provider used to mean: edit `provider_key`, `provider_chat_url`,
//! `provider_models_url`, `is_subscription_provider`, `subscription_command`,
//! `ai_chat` dispatch, and `ai_provider_models` dispatch — by hand, with
//! the implicit "OpenAI-compatible" fallback as a tax for forgetting. Now
//! it means: add one row to `PROVIDERS`.
//!
//! The registry declares four per-provider facts:
//!
//! - `wire` — the streaming format (Ollama / Anthropic / OpenAI-family).
//!   Drives `ai_chat` dispatch. Subscription CLIs get a placeholder; the
//!   subscription branch in `ai_chat` returns first so the per-wire match
//!   is never reached for them.
//! - `key` — where the API key comes from (local / keychain-with-env-fallback).
//! - `models` — how `ai_provider_models` lists models. Ollama has its
//!   `/api/tags`, Anthropic has `/v1/models` with `x-api-key` +
//!   `anthropic-version`, OpenAI-family has `/v1/models` with bearer
//!   auth, MLX skips the server entirely and lists the Hugging Face cache.
//! - `subscription` — the CLI delegate spec, if any. Carries the
//!   per-CLI command builder and model cache as function pointers, since
//!   each CLI has its own argument shape.
//!
//! The row is the whole provider. Everything the renderer needs to *show* a
//! provider — its label, its group, its default model and presets, the env
//! var its key may come from, the brand key its logo hangs on, the run-loop
//! quirks (`ProviderCaps`) — is a field here too, and it reaches TypeScript
//! over one seam: `catalog()` is what `ai_list_providers` returns, and the
//! `provider_catalog_mirror_is_current` test writes the same rows into
//! `src/agent/providerCatalog.generated.ts` so the picker has them at first
//! paint without a round trip. TS reads that mirror; it never restates a fact.

use serde::Serialize;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

/// Streaming wire format the provider speaks. Drives `ai_chat` dispatch.
///
/// `OpenAi` is the catch-all "chat.completions" wire. Mistral, xAI,
/// OpenRouter, LM Studio, and MLX all speak it (with per-provider URL /
/// tool / usage flags in `OpenAiConfig`). The fact that they all share
/// the wire is what used to be implicit and is now explicit.
#[derive(Clone, Copy, Debug)]
pub enum WireFormat {
    /// Ollama's native /api/chat JSON-line stream (eval_count usage).
    Ollama,
    /// Anthropic's Messages API SSE (message_start/message_delta usage).
    Anthropic,
    /// OpenAI chat.completions SSE (prompt_tokens/completion_tokens usage).
    OpenAi(OpenAiConfig),
}

/// Per-provider config for the OpenAI wire. Each OpenAI-family provider
/// has slightly different policies around tools and the usage block;
/// those are the two knobs we expose.
#[derive(Clone, Copy, Debug)]
pub struct OpenAiConfig {
    /// Chat completions endpoint. Resolved at registry write time so the
    /// adapter never has to look it up by string.
    pub chat_url: &'static str,
    /// Models listing endpoint. Used by `ai_provider_models` when the
    /// entry's `models` is `OpenAiModels`.
    pub models_url: &'static str,
    /// Whether the provider accepts `tools` in the request body. MLX's
    /// local server doesn't honour them the same way; everyone else does.
    pub include_tools: bool,
    /// Whether to set `stream_options.include_usage` on the request. The
    /// hosted OpenAI family honours it; local proxies may reject the
    /// field, so leave it off there.
    pub include_usage_in_stream: bool,
    /// Whether this hosted OpenAI-wire provider accepts `reasoning_effort`.
    /// Local/custom OpenAI-compatible endpoints stay false unless explicitly
    /// proven compatible.
    pub supports_reasoning_effort: bool,
    /// Whether to request explicit cost accounting in the request body
    /// (`usage.include` + `stream_options.include_usage`). Aggregators like
    /// OpenRouter only return the real charged cost when asked; plain hosted
    /// APIs price from the table, so they leave this off. The single home for
    /// this quirk — the adapter reads the flag, never the provider id.
    pub include_cost_accounting: bool,
    /// Whether to send Klide app-attribution headers (`HTTP-Referer` /
    /// `X-Title`). OpenRouter surfaces these on its activity dashboard and
    /// public usage rankings; other endpoints ignore them, so we scope the
    /// headers to providers that use them rather than string-matching the id.
    pub send_attribution: bool,
    /// The header the key travels in when it is not `Authorization: Bearer`.
    /// Cloudflare AI Gateway reads its own token from `cf-aig-authorization`
    /// and leaves `Authorization` for an upstream key. `None` is bearer auth.
    pub auth_header: Option<&'static str>,
}

/// How a provider's API key is sourced. Local providers don't have one.
#[derive(Clone, Copy, Debug)]
pub enum KeySource {
    /// No key — local provider (Ollama, MLX, LM Studio, subscription CLIs).
    Local,
    /// Hosted provider — key from the keychain, with optional env-var
    /// fallback. `env_legacy` is for xAI's `GROK_API_KEY` alias.
    Hosted {
        env: Option<&'static str>,
        env_legacy: Option<&'static str>,
        /// The shape of a key from this provider, shown in the empty key
        /// field ("sk-ant-..."). A hint, never validated.
        placeholder: &'static str,
        /// A command whose stdout is a short-lived token, run when no key
        /// is saved anywhere — Vertex AI's `gcloud auth print-access-token`,
        /// whose tokens expire within the hour, so pasting one would not do.
        token_command: Option<&'static [&'static str]>,
    },
}

/// Which picker group a provider belongs to. Published to the renderer as a
/// lowercase word; the picker groups rows by it and never re-derives it from
/// the key source or the wire.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderGroup {
    /// Runs on this machine — a server Klide manages (Ollama, MLX) or one the
    /// user runs (LM Studio). No key.
    Local,
    /// A hosted API behind a key.
    Hosted,
    /// A CLI agent on the user's subscription, driven behind the Delegate seam.
    Subscription,
}

/// Which balance endpoint a hosted provider exposes, if any. `models.rs`
/// matches on this — exhaustively, so a new source is a compile error there,
/// not a silent `Ok(None)`. Published as the boolean `hasCredits`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CreditsSource {
    None,
    /// `GET /api/v1/credits` → `{ data: { total_credits, total_usage } }`.
    OpenRouter,
    /// `GET /user/balance` → `{ balance_infos: [{ total_balance, .. }] }`.
    DeepSeek,
}

/// The handful of provider quirks the run loop's behaviour depends on, on the
/// row so the loop asks about a capability instead of comparing provider
/// names inline. Add a quirk here rather than threading another
/// `provider == "..."` branch through the loop.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCaps {
    /// Replay continuation history as structured tool messages (assistant
    /// `tool_calls` + `role:"tool"`). The native Ollama adapter translates
    /// argument strings and result names at the wire boundary, so its replay
    /// can preserve the same structured history as the live loop too.
    pub structured_replay: bool,
    /// Keep Chat-mode context minimal — skip injecting the project TODO list,
    /// and let the renderer send its bare chat prompt. Small local backends
    /// (MLX, Ollama) made a bare "hello" feel broken when handed project
    /// metadata, so their chat turns stay tiny.
    pub minimal_chat_context: bool,
}

impl ProviderCaps {
    /// Hosted-API posture: faithful structured replay, full chat context.
    /// What a custom (`custom:*`) endpoint gets, since every one of those is
    /// OpenAI-wire, and what an unknown id falls back to.
    pub const HOSTED: ProviderCaps = ProviderCaps {
        structured_replay: true,
        minimal_chat_context: false,
    };

    /// The quirks for a provider id: the row's `caps`, or `HOSTED` for an id
    /// the registry doesn't hold (custom endpoints, stale ids).
    pub fn for_provider(provider: &str) -> Self {
        lookup(provider)
            .map(|entry| entry.caps)
            .unwrap_or(Self::HOSTED)
    }
}

/// How a provider's models are listed. Mirrors the 4 cases the old
/// `ai_provider_models` carried in if-chains.
#[derive(Clone, Copy, Debug)]
pub enum ModelsHandler {
    /// `GET {OLLAMA_URL}/api/tags`.
    OllamaTags,
    /// `GET https://api.anthropic.com/v1/models` with `x-api-key` +
    /// `anthropic-version` headers.
    AnthropicModels,
    /// `GET {models_url}` with bearer auth.
    OpenAiModels,
    /// No HTTP call — return a hardcoded preset list (e.g. Vertex).
    StaticPresets(&'static [&'static str]),
    /// No HTTP call — the MLX models downloaded into the Hugging Face cache
    /// (`models::mlx_installed_models`). The row's presets are still offered
    /// beside them, as not-yet-downloaded suggestions.
    HuggingFaceCache,
    /// Subscription CLI — handled by `subscription_models` (cache + fallback).
    Subscription,
}

/// Per-subscription-CLI spec: the models concern only (cache + fallback +
/// label). How the CLI is *invoked* — one-shot chat, PTY dispatch, resume —
/// is Delegate knowledge and lives behind the Delegate seam
/// (`src/delegate/`), one adapter per CLI.
#[derive(Clone, Copy)]
pub struct SubscriptionSpec {
    /// The Delegate adapter this row is the model-side of. Its binary and
    /// label are read from here rather than restated, so a CLI's name has
    /// one spelling.
    pub delegate: &'static dyn crate::delegate::Delegate,
    /// Static fallback list when the CLI's cache file is absent.
    pub default_models: &'static [&'static str],
    /// Read the CLI's on-disk model cache. Returns None if the file
    /// isn't there yet.
    pub cached_models: fn() -> Option<Vec<String>>,
}

impl SubscriptionSpec {
    /// Binary name as resolved by `resolve_command` (PATH + common
    /// install locations).
    pub fn cmd(&self) -> &'static str {
        self.delegate.binary()
    }

    /// Human-readable label for run output ("Claude Code", "Codex").
    pub fn label(&self) -> &'static str {
        self.delegate.label()
    }
}

/// One row of the registry. The whole provider lives here.
#[derive(Clone, Copy)]
pub struct ProviderEntry {
    /// The provider id used in Tauri commands and the frontend's
    /// `ProviderId`. Must be unique within `PROVIDERS`.
    pub id: &'static str,
    /// The name the picker shows ("MLX (Apple Silicon)", "xAI Grok").
    pub label: &'static str,
    /// The name for a dense row — a board cell, a subtitle — when `label` is
    /// deliberately fuller. `None` means `label` serves both.
    pub short_label: Option<&'static str>,
    pub group: ProviderGroup,
    pub wire: WireFormat,
    pub key: KeySource,
    pub models: ModelsHandler,
    pub subscription: Option<SubscriptionSpec>,
    /// The model Klide reaches for first on this provider. `None` on a
    /// subscription row: the CLI's own default wins (`delegate::CLI_DEFAULT_MODEL`).
    pub default_model: Option<&'static str>,
    /// Models offered in the picker before they are installed or listed —
    /// MLX's curated list, Klide's own Ollama fine-tune. Empty for most.
    pub presets: &'static [&'static str],
    /// The models Auto may pick here when nothing is starred, by rung.
    pub auto: AutoLadder,
    /// A stable key the renderer maps to a logo + colour (`src/components/ai/
    /// icons.tsx` owns the drawing). Usually the id; two providers may share
    /// one brand.
    pub brand: &'static str,
    /// Whether the provider exposes a prepaid balance Klide can read.
    pub credits: CreditsSource,
    /// A localhost server Klide itself starts, stops and reaps
    /// (`local_servers.rs`). LM Studio is local but not this.
    pub is_local_server: bool,
    /// Whether a request may size its own context window (`num_ctx`). Only
    /// Ollama; a hosted API's window is a property of the model.
    pub has_num_ctx: bool,
    /// The run-loop quirks. See `ProviderCaps`.
    pub caps: ProviderCaps,
    /// The provider's fixed context window, when every model it serves shares
    /// one (Claude Code = 200k, Codex = 272k, MLX = 128k). `None` when the
    /// window is model-dependent or discovered at runtime (hosted APIs,
    /// OpenRouter, local Ollama) — those fall back to the model-name heuristic
    /// in `models::fallback_context_window`. The single home for this fact.
    pub context_window: Option<usize>,
}

/// The default `ProviderCaps` for a hosted or user-run endpoint. Rows spell
/// the local exceptions out.
const HOSTED_CAPS: ProviderCaps = ProviderCaps::HOSTED;
const NO_PRESETS: &[&str] = &[];

pub(crate) const OPENCODE_GO: &str = "opencode-go";

/// How OpenCode Go asks a client to name itself, and the header that carries
/// a conversation's stable id: it routes and caches by it, and refuses a
/// request without one (`MissingSessionID`).
pub(crate) const OPENCODE_GO_SESSION: &str = "x-opencode-session";
pub(crate) const KLIDE_AGENT: &str = concat!("Klide/", env!("CARGO_PKG_VERSION"));

/// What a Provider offers Auto when the user starred nothing: one model per
/// rung, cheapest first (`agent/routing.rs` owns the rungs and the rule that
/// picks one from the task). A slot is `None` when the Provider has no good
/// answer at that rung — the router then takes the nearest rung that has one.
/// `NO_LADDER` on local rows (the bench is whatever is installed) and on
/// subscription rows (a Delegate is never an Auto candidate).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AutoLadder {
    pub light: Option<&'static str>,
    pub standard: Option<&'static str>,
    pub strong: Option<&'static str>,
}

impl AutoLadder {
    pub const fn is_empty(&self) -> bool {
        self.light.is_none() && self.standard.is_none() && self.strong.is_none()
    }
}

pub const NO_LADDER: AutoLadder = AutoLadder {
    light: None,
    standard: None,
    strong: None,
};

/// The hosted OpenAI-wire posture every newer row shares: tools on, usage on
/// the stream, no cost accounting or attribution, bearer auth. A row names
/// only what differs (`OpenAiConfig { auth_header: …, ..hosted_wire(…) }`).
const fn hosted_wire(
    chat_url: &'static str,
    models_url: &'static str,
    supports_reasoning_effort: bool,
    include_usage_in_stream: bool,
) -> OpenAiConfig {
    OpenAiConfig {
        chat_url,
        models_url,
        include_tools: true,
        include_usage_in_stream,
        supports_reasoning_effort,
        include_cost_accounting: false,
        send_attribution: false,
        auth_header: None,
    }
}

/// Vertex AI's OpenAI endpoint lists no models; these are the ones it serves
/// over chat completions (Gemini, and partner models under their publisher).
const VERTEX_MODELS: &[&str] = &[
    "google/gemini-flash-latest",
    "google/gemini-flash-lite-latest",
    "google/gemini-3.8-flash",
    "google/gemini-4-argon",
    "google/gemini-2.5-pro",
];

/// Cloudflare AI Gateway's `/compat` route takes `provider/model`; these are
/// common picks, and any other id the gateway routes works when typed.
const CLOUDFLARE_GATEWAY_MODELS: &[&str] = &[
    "anthropic/claude-sonnet-5.5",
    "anthropic/claude-haiku-5.5",
    "anthropic/claude-opus-5.5",
    "openai/gpt-6-sol",
    "openai/gpt-6-luna",
    "google/gemini-4-argon",
    "xai/grok-4.7",
];

/// The registry. One row per provider. Order is "local first, then hosted
/// API, then subscription CLIs" — purely cosmetic, `lookup` scans.
pub const LLAMACPP_DEFAULT_MODEL: &str = crate::llamacpp_models::KLIDE_MODEL;

pub const PROVIDERS: &[ProviderEntry] = &[
    // ── Local: no key, no subscription ──────────────────────────────────
    ProviderEntry {
        id: "ollama",
        label: "Ollama",
        short_label: None,
        group: ProviderGroup::Local,
        wire: WireFormat::Ollama,
        key: KeySource::Local,
        models: ModelsHandler::OllamaTags,
        subscription: None,
        default_model: None,
        presets: NO_PRESETS,
        auto: NO_LADDER,
        brand: "ollama",
        credits: CreditsSource::None,
        is_local_server: true,
        has_num_ctx: true,
        caps: ProviderCaps {
            structured_replay: true,
            minimal_chat_context: true,
        },
        context_window: None,
    },
    ProviderEntry {
        id: "mlx",
        label: "MLX (Apple Silicon)",
        short_label: Some("MLX"),
        group: ProviderGroup::Local,
        // MLX speaks the OpenAI wire (mlx_lm.server exposes
        // /v1/chat/completions). Modern mlx_lm.server parses tool calls for
        // models with a tool template (Qwen3, Llama-3.1) and returns proper
        // OpenAI `tool_calls`, so tools are on; its server still omits the
        // usage block, so that flag stays off.
        wire: WireFormat::OpenAi(OpenAiConfig {
            chat_url: "http://127.0.0.1:8080/v1/chat/completions",
            models_url: "http://127.0.0.1:8080/v1/models",
            include_tools: true,
            include_usage_in_stream: false,
            supports_reasoning_effort: false,
            include_cost_accounting: false,
            send_attribution: false,
            auth_header: None,
        }),
        key: KeySource::Local,
        // mlx_lm.server's /v1/models is expensive/noisy and can interfere
        // with prompt processing. Klide treats MLX model selection as
        // an explicit configured value instead of polling the server.
        models: ModelsHandler::HuggingFaceCache,
        subscription: None,
        default_model: Some(MLX_DEFAULT_MODEL),
        presets: MLX_MODEL_PRESETS,
        auto: NO_LADDER,
        brand: "mlx",
        credits: CreditsSource::None,
        is_local_server: true,
        has_num_ctx: false,
        caps: ProviderCaps {
            structured_replay: true,
            minimal_chat_context: true,
            // Prefix caches reuse history up to the first changed token.
        },
        context_window: Some(128_000),
    },
    ProviderEntry {
        id: "llamacpp",
        label: "llama.cpp",
        short_label: None,
        group: ProviderGroup::Local,
        wire: WireFormat::OpenAi(OpenAiConfig {
            chat_url: "http://127.0.0.1:8081/v1/chat/completions",
            models_url: "http://127.0.0.1:8081/v1/models",
            include_tools: true,
            include_usage_in_stream: true,
            supports_reasoning_effort: false,
            include_cost_accounting: false,
            send_attribution: false,
            auth_header: None,
        }),
        key: KeySource::Local,
        models: ModelsHandler::StaticPresets(&[LLAMACPP_DEFAULT_MODEL]),
        subscription: None,
        default_model: Some(LLAMACPP_DEFAULT_MODEL),
        presets: NO_PRESETS,
        auto: NO_LADDER,
        brand: "llamacpp",
        credits: CreditsSource::None,
        is_local_server: true,
        has_num_ctx: false,
        caps: ProviderCaps {
            structured_replay: true,
            minimal_chat_context: true,
        },
        context_window: Some(crate::llamacpp_models::LOCAL_CONTEXT),
    },
    // LM Studio is a one-row affair now. Previously it would have meant
    // adding to four match statements + the frontend's PROVIDER_GROUPS
    // + the local-provider predicate. The wire is OpenAI; everything else
    // is inherited.
    ProviderEntry {
        id: "lmstudio",
        label: "LM Studio",
        short_label: None,
        group: ProviderGroup::Local,
        wire: WireFormat::OpenAi(OpenAiConfig {
            chat_url: "http://127.0.0.1:1234/v1/chat/completions",
            models_url: "http://127.0.0.1:1234/v1/models",
            include_tools: true,
            // LM Studio rejects `stream_options` — leave it off so local
            // model users don't get 400s on first request.
            include_usage_in_stream: false,
            supports_reasoning_effort: false,
            include_cost_accounting: false,
            send_attribution: false,
            auth_header: None,
        }),
        key: KeySource::Local,
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("local-model"),
        presets: NO_PRESETS,
        auto: NO_LADDER,
        brand: "lmstudio",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "llamaapp",
        label: "Llama app",
        short_label: None,
        group: ProviderGroup::Local,
        wire: WireFormat::OpenAi(OpenAiConfig {
            chat_url: "http://127.0.0.1:9931/v1/chat/completions",
            models_url: "http://127.0.0.1:9931/v1/models",
            include_tools: true,
            include_usage_in_stream: true,
            supports_reasoning_effort: false,
            include_cost_accounting: false,
            send_attribution: false,
            auth_header: None,
        }),
        key: KeySource::Local,
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("local-model"),
        presets: NO_PRESETS,
        auto: NO_LADDER,
        brand: "llamacpp",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    // ── Hosted APIs: key required ──────────────────────────────────────
    ProviderEntry {
        id: "anthropic",
        label: "Anthropic",
        short_label: None,
        group: ProviderGroup::Hosted,
        wire: WireFormat::Anthropic,
        key: KeySource::Hosted {
            env: Some("ANTHROPIC_API_KEY"),
            env_legacy: None,
            placeholder: "sk-ant-...",
            token_command: None,
        },
        models: ModelsHandler::AnthropicModels,
        subscription: None,
        default_model: Some("claude-sonnet-4-6"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("claude-haiku-5-5"),
            standard: Some("claude-sonnet-5-5"),
            strong: Some("claude-opus-5-5"),
        },
        brand: "anthropic",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "openai",
        label: "OpenAI",
        short_label: None,
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(OpenAiConfig {
            chat_url: "https://api.openai.com/v1/chat/completions",
            models_url: "https://api.openai.com/v1/models",
            include_tools: true,
            include_usage_in_stream: true,
            supports_reasoning_effort: true,
            include_cost_accounting: false,
            send_attribution: false,
            auth_header: None,
        }),
        key: KeySource::Hosted {
            env: Some("OPENAI_API_KEY"),
            env_legacy: None,
            placeholder: "sk-...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("gpt-4.1"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("gpt-5-mini"),
            standard: Some("gpt-5"),
            strong: None,
        },
        brand: "openai",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "mistral",
        label: "Mistral",
        short_label: None,
        group: ProviderGroup::Hosted,
        // Mistral rides the OpenAI wire — was implicit before (it was
        // just "the openai-compatible fallback"). Now it's the explicit
        // wire format on this row, and a comment so the next reader
        // doesn't go looking for a mistral_chat function.
        wire: WireFormat::OpenAi(OpenAiConfig {
            chat_url: "https://api.mistral.ai/v1/chat/completions",
            models_url: "https://api.mistral.ai/v1/models",
            include_tools: true,
            // Mistral sends a usage block on the final chunk even
            // without `stream_options.include_usage`; asking for it is
            // harmless but unnecessary.
            include_usage_in_stream: false,
            supports_reasoning_effort: false,
            include_cost_accounting: false,
            send_attribution: false,
            auth_header: None,
        }),
        key: KeySource::Hosted {
            env: Some("MISTRAL_API_KEY"),
            env_legacy: None,
            placeholder: "...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("mistral-medium-latest"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("mistral-small-latest"),
            standard: Some("mistral-medium-latest"),
            strong: Some("mistral-large-latest"),
        },
        brand: "mistral",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "xai",
        label: "xAI Grok",
        short_label: Some("xAI"),
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(OpenAiConfig {
            chat_url: "https://api.x.ai/v1/chat/completions",
            models_url: "https://api.x.ai/v1/models",
            include_tools: true,
            include_usage_in_stream: true,
            supports_reasoning_effort: false,
            include_cost_accounting: false,
            send_attribution: false,
            auth_header: None,
        }),
        key: KeySource::Hosted {
            env: Some("XAI_API_KEY"),
            // Legacy alias — older setups used GROK_API_KEY.
            env_legacy: Some("GROK_API_KEY"),
            placeholder: "xai-...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        // xAI's model list (2026-10-29) names grok-4.7 / 4.6 / 4.5 / 4.3 /
        // 4.20-*, and no bare `grok-4`; name the newest it documents.
        default_model: Some("grok-4.7"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: None,
            standard: Some("grok-4.7"),
            strong: None,
        },
        brand: "xai",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "deepseek",
        label: "DeepSeek",
        short_label: None,
        group: ProviderGroup::Hosted,
        // DeepSeek's platform is OpenAI-wire (`/v1/chat/completions`, function
        // calling, `stream_options.include_usage`). A thinking model streams
        // its chain-of-thought in `reasoning_content`, which the shared OpenAI
        // adapter already routes to the thinking channel — no per-provider code.
        wire: WireFormat::OpenAi(OpenAiConfig {
            chat_url: "https://api.deepseek.com/v1/chat/completions",
            models_url: "https://api.deepseek.com/v1/models",
            include_tools: true,
            include_usage_in_stream: true,
            // The reasoner decides its own thinking budget; DeepSeek exposes no
            // `reasoning_effort` knob, so Klide never sends one.
            supports_reasoning_effort: false,
            include_cost_accounting: false,
            send_attribution: false,
            auth_header: None,
        }),
        key: KeySource::Hosted {
            env: Some("DEEPSEEK_API_KEY"),
            env_legacy: None,
            placeholder: "sk-...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        // DeepSeek's docs (2026-10-29) name two models, `deepseek-flash` and
        // `deepseek-v4-pro`; `deepseek-chat` / `deepseek-reasoner` are no
        // longer listed. A remembered older pick is the picker's to forget.
        default_model: Some("deepseek-flash"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("deepseek-flash"),
            standard: Some("deepseek-flash"),
            strong: Some("deepseek-v4-pro"),
        },
        brand: "deepseek",
        credits: CreditsSource::DeepSeek,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "openrouter",
        label: "OpenRouter",
        short_label: None,
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(OpenAiConfig {
            chat_url: "https://openrouter.ai/api/v1/chat/completions",
            models_url: "https://openrouter.ai/api/v1/models",
            include_tools: true,
            // `include_cost_accounting` below already sets
            // `stream_options.include_usage`, so the generic flag stays off.
            include_usage_in_stream: false,
            supports_reasoning_effort: true,
            // OpenRouter only returns the real charged cost when usage
            // accounting is requested; and it surfaces app-attribution headers.
            include_cost_accounting: true,
            send_attribution: true,
            auth_header: None,
        }),
        key: KeySource::Hosted {
            env: Some("OPENROUTER_API_KEY"),
            env_legacy: None,
            placeholder: "sk-or-...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("openai/gpt-4o"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("openrouter/auto"),
            standard: Some("openrouter/auto"),
            strong: Some("openrouter/auto"),
        },
        brand: "openrouter",
        credits: CreditsSource::OpenRouter,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    // Gemini's OpenAI-compatible surface (`/v1beta/openai`): chat, tools,
    // `reasoning_effort`, and a `/models` listing.
    ProviderEntry {
        id: "gemini",
        label: "Google Gemini",
        short_label: Some("Gemini"),
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
            "https://generativelanguage.googleapis.com/v1beta/openai/models",
            true,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("GEMINI_API_KEY"),
            env_legacy: Some("GOOGLE_API_KEY"),
            placeholder: "AIza...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("gemini-flash-latest"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("gemini-flash-lite-latest"),
            standard: Some("gemini-flash-latest"),
            strong: Some("gemini-4-argon"),
        },
        brand: "gemini",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    // Vertex AI's OpenAI-compatible endpoint, on the global location. It takes
    // an OAuth access token, not a key: with none saved, Klide asks `gcloud`.
    // The endpoint publishes no `/models`, so the picker offers a curated list.
    ProviderEntry {
        id: "google-vertex",
        label: "Google Vertex AI",
        short_label: Some("Vertex AI"),
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://aiplatform.googleapis.com/v1/projects/${GOOGLE_CLOUD_PROJECT}/locations/global/endpoints/openapi/chat/completions",
            "https://aiplatform.googleapis.com/v1/projects/${GOOGLE_CLOUD_PROJECT}/locations/global/endpoints/openapi/models",
            true,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("GOOGLE_VERTEX_ACCESS_TOKEN"),
            env_legacy: None,
            placeholder: "ya29... (empty: gcloud signs in)",
            token_command: Some(&["gcloud", "auth", "print-access-token"]),
        },
        models: ModelsHandler::StaticPresets(VERTEX_MODELS),
        subscription: None,
        default_model: Some("google/gemini-flash-latest"),
        presets: VERTEX_MODELS,
        auto: AutoLadder {
            light: Some("google/gemini-flash-lite-latest"),
            standard: Some("google/gemini-flash-latest"),
            strong: Some("google/gemini-4-argon"),
        },
        brand: "google-vertex",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    // Bedrock's OpenAI-compatible Mantle endpoint with a Bedrock API key
    // (bearer). Regional, so the URL names the region.
    ProviderEntry {
        id: "amazon-bedrock",
        label: "Amazon Bedrock",
        short_label: Some("Bedrock"),
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://bedrock-mantle.${AWS_REGION}.api.aws/v1/chat/completions",
            "https://bedrock-mantle.${AWS_REGION}.api.aws/v1/models",
            false,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("AWS_BEARER_TOKEN_BEDROCK"),
            env_legacy: None,
            placeholder: "ABSK...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("openai.gpt-oss-120b"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("openai.gpt-oss-20b"),
            standard: Some("openai.gpt-oss-120b"),
            strong: None,
        },
        brand: "amazon-bedrock",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    // Azure OpenAI's v1 API. The model is the deployment name.
    ProviderEntry {
        id: "azure",
        label: "Azure OpenAI",
        short_label: Some("Azure"),
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://${AZURE_RESOURCE_NAME}.openai.azure.com/openai/v1/chat/completions",
            "https://${AZURE_RESOURCE_NAME}.openai.azure.com/openai/v1/models",
            true,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("AZURE_OPENAI_API_KEY"),
            env_legacy: Some("AZURE_API_KEY"),
            placeholder: "...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("gpt-5-mini"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("gpt-5-mini"),
            standard: Some("gpt-5"),
            strong: None,
        },
        brand: "azure",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "groq",
        label: "Groq",
        short_label: None,
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://api.groq.com/openai/v1/chat/completions",
            "https://api.groq.com/openai/v1/models",
            false,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("GROQ_API_KEY"),
            env_legacy: None,
            placeholder: "gsk_...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("openai/gpt-oss-120b"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("openai/gpt-oss-20b"),
            standard: Some("openai/gpt-oss-120b"),
            strong: None,
        },
        brand: "groq",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "cerebras",
        label: "Cerebras",
        short_label: None,
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://api.cerebras.ai/v1/chat/completions",
            "https://api.cerebras.ai/v1/models",
            false,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("CEREBRAS_API_KEY"),
            env_legacy: None,
            placeholder: "csk-...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("gpt-oss-120b"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: None,
            standard: Some("gpt-oss-120b"),
            strong: None,
        },
        brand: "cerebras",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "fireworks",
        label: "Fireworks",
        short_label: None,
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://api.fireworks.ai/inference/v1/chat/completions",
            "https://api.fireworks.ai/inference/v1/models",
            false,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("FIREWORKS_API_KEY"),
            env_legacy: None,
            placeholder: "fw_...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("accounts/fireworks/routers/glm-latest"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("accounts/fireworks/models/deepseek-v4p1-flash"),
            standard: Some("accounts/fireworks/routers/glm-latest"),
            strong: Some("accounts/fireworks/routers/kimi-latest"),
        },
        brand: "fireworks",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    // Hugging Face Inference Providers' router.
    ProviderEntry {
        id: "huggingface",
        label: "Hugging Face",
        short_label: None,
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://router.huggingface.co/v1/chat/completions",
            "https://router.huggingface.co/v1/models",
            false,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("HF_TOKEN"),
            env_legacy: None,
            placeholder: "hf_...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("zai-org/GLM-5.3"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("deepseek-ai/DeepSeek-V4.1-Flash"),
            standard: Some("zai-org/GLM-5.3"),
            strong: Some("moonshotai/Kimi-K3"),
        },
        brand: "huggingface",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "vercel",
        label: "Vercel AI Gateway",
        short_label: Some("Vercel"),
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://ai-gateway.vercel.sh/v1/chat/completions",
            "https://ai-gateway.vercel.sh/v1/models",
            true,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("AI_GATEWAY_API_KEY"),
            env_legacy: None,
            placeholder: "vck_...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("anthropic/claude-sonnet-5.5"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("anthropic/claude-haiku-5.5"),
            standard: Some("anthropic/claude-sonnet-5.5"),
            strong: Some("anthropic/claude-opus-5.5"),
        },
        brand: "vercel",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    // Cloudflare AI Gateway's unified `/compat` endpoint. The Cloudflare token
    // rides `cf-aig-authorization`; the upstream is billed through the gateway
    // (Unified Billing or keys stored on it). Models are `provider/model`.
    ProviderEntry {
        id: "cloudflare-ai-gateway",
        label: "Cloudflare AI Gateway",
        short_label: Some("CF Gateway"),
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(OpenAiConfig {
            auth_header: Some("cf-aig-authorization"),
            ..hosted_wire(
                "https://gateway.ai.cloudflare.com/v1/${CLOUDFLARE_ACCOUNT_ID}/${CLOUDFLARE_GATEWAY_ID}/compat/chat/completions",
                "https://gateway.ai.cloudflare.com/v1/${CLOUDFLARE_ACCOUNT_ID}/${CLOUDFLARE_GATEWAY_ID}/compat/models",
                false,
                false,
            )
        }),
        key: KeySource::Hosted {
            env: Some("CLOUDFLARE_API_TOKEN"),
            env_legacy: None,
            placeholder: "...",
            token_command: None,
        },
        models: ModelsHandler::StaticPresets(CLOUDFLARE_GATEWAY_MODELS),
        subscription: None,
        default_model: Some("anthropic/claude-sonnet-5.5"),
        presets: CLOUDFLARE_GATEWAY_MODELS,
        auto: AutoLadder {
            light: Some("anthropic/claude-haiku-5.5"),
            standard: Some("anthropic/claude-sonnet-5.5"),
            strong: Some("anthropic/claude-opus-5.5"),
        },
        brand: "cloudflare-ai-gateway",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "moonshot",
        label: "Moonshot AI",
        short_label: Some("Moonshot"),
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://api.moonshot.ai/v1/chat/completions",
            "https://api.moonshot.ai/v1/models",
            false,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("MOONSHOT_API_KEY"),
            env_legacy: None,
            placeholder: "sk-...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("kimi-k2.7-code"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: None,
            standard: Some("kimi-k2.7-code"),
            strong: Some("kimi-k3"),
        },
        brand: "moonshot",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    // The Kimi Code subscription's own endpoint.
    ProviderEntry {
        id: "kimi-for-coding",
        label: "Kimi For Coding",
        short_label: Some("Kimi Code"),
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://api.kimi.ai/coding/v1/chat/completions",
            "https://api.kimi.ai/coding/v1/models",
            false,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("KIMI_API_KEY"),
            env_legacy: None,
            placeholder: "sk-kimi-...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("kimi-for-coding"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: None,
            standard: Some("kimi-for-coding"),
            strong: None,
        },
        brand: "kimi",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "minimax",
        label: "MiniMax",
        short_label: None,
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://api.minimax.io/v1/chat/completions",
            "https://api.minimax.io/v1/models",
            false,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("MINIMAX_API_KEY"),
            env_legacy: None,
            placeholder: "...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("MiniMax-M3"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: None,
            standard: Some("MiniMax-M3"),
            strong: None,
        },
        brand: "minimax",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "zai",
        label: "Z.AI",
        short_label: None,
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://api.z.ai/api/paas/v4/chat/completions",
            "https://api.z.ai/api/paas/v4/models",
            false,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("ZAI_API_KEY"),
            env_legacy: Some("ZHIPU_API_KEY"),
            placeholder: "...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("glm-5.3"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("glm-5.3-flash"),
            standard: Some("glm-5.3"),
            strong: None,
        },
        brand: "zai",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "xiaomi-mimo",
        label: "Xiaomi MiMo",
        short_label: Some("MiMo"),
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://api.xiaomimimo.com/v1/chat/completions",
            "https://api.xiaomimimo.com/v1/models",
            false,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("XIAOMI_API_KEY"),
            env_legacy: None,
            placeholder: "sk-...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("mimo-v2.6-pro"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("mimo-v2.6-flash"),
            standard: Some("mimo-v2.6-pro"),
            strong: None,
        },
        brand: "xiaomi-mimo",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "prime",
        label: "Prime Inference",
        short_label: Some("Prime"),
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://api.pinference.ai/api/v1/chat/completions",
            "https://api.pinference.ai/api/v1/models",
            false,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("PRIME_API_KEY"),
            env_legacy: None,
            placeholder: "pit_...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("anthropic/claude-sonnet-5.5"),
        presets: NO_PRESETS,
        auto: AutoLadder {
            light: Some("openai/gpt-6-luna"),
            standard: Some("anthropic/claude-sonnet-5.5"),
            strong: Some("anthropic/claude-opus-5.5"),
        },
        brand: "prime",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    // OpenCode's flat-price plan. Every text model on it answers chat
    // completions, whatever its native API: the gateway translates. No Auto
    // ladder: its key can come from OpenCode's own sign-in (`cli_held_key`),
    // and Auto must not start spending a plan nobody pointed it at.
    ProviderEntry {
        id: OPENCODE_GO,
        label: "OpenCode Go",
        short_label: None,
        group: ProviderGroup::Hosted,
        wire: WireFormat::OpenAi(hosted_wire(
            "https://opencode.ai/inference/go/openai/v1/chat/completions",
            "https://opencode.ai/inference/go/v1/models",
            true,
            true,
        )),
        key: KeySource::Hosted {
            env: Some("OPENCODE_API_KEY"),
            env_legacy: None,
            placeholder: "sk-...",
            token_command: None,
        },
        models: ModelsHandler::OpenAiModels,
        subscription: None,
        default_model: Some("kimi-k3"),
        presets: NO_PRESETS,
        auto: NO_LADDER,
        brand: "opencode",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    // ── Subscription CLIs: PTY / stdio delegates ──────────────────────
    //
    // `wire` is a placeholder; the subscription branch in `ai_chat`
    // returns before the wire match is reached. Subscription is the
    // only field that matters for these rows.
    ProviderEntry {
        id: "claude-code",
        label: "Claude Code",
        short_label: None,
        group: ProviderGroup::Subscription,
        wire: WireFormat::Ollama, // placeholder, never reached
        key: KeySource::Local,
        models: ModelsHandler::Subscription,
        subscription: Some(SubscriptionSpec {
            delegate: &crate::delegate::ClaudeCode,
            default_models: &["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
            cached_models: crate::models::claude_cached_models,
        }),
        default_model: None,
        presets: NO_PRESETS,
        auto: NO_LADDER,
        brand: "claude-code",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: Some(200_000),
    },
    ProviderEntry {
        id: "codex",
        label: "Codex",
        short_label: None,
        group: ProviderGroup::Subscription,
        wire: WireFormat::Ollama, // placeholder, never reached
        key: KeySource::Local,
        models: ModelsHandler::Subscription,
        subscription: Some(SubscriptionSpec {
            delegate: &crate::delegate::Codex,
            default_models: &["gpt-5", "gpt-5-mini", "gpt-5-nano", "o3", "o4-mini"],
            cached_models: crate::models::codex_cached_models,
        }),
        default_model: None,
        presets: NO_PRESETS,
        auto: NO_LADDER,
        brand: "codex",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: Some(272_000),
    },
    ProviderEntry {
        id: "opencode",
        label: "OpenCode",
        short_label: None,
        group: ProviderGroup::Subscription,
        wire: WireFormat::Ollama, // placeholder, never reached
        key: KeySource::Local,
        models: ModelsHandler::Subscription,
        subscription: Some(SubscriptionSpec {
            delegate: &crate::delegate::OpenCode,
            default_models: &["opencode"],
            cached_models: crate::models::opencode_cached_models,
        }),
        default_model: None,
        presets: NO_PRESETS,
        auto: NO_LADDER,
        brand: "opencode",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    // Oh My Pi routes to 40+ providers itself; keys come from the user's
    // shell environment, so "installed" is the whole auth story (OpenCode's
    // posture). Models come from its on-disk cache (`~/.omp/agent/models.db`),
    // with a fuzzy-matchable fallback list — omp resolves "claude-sonnet-4-6"
    // and "openai/gpt-5.2" alike.
    ProviderEntry {
        id: "omp",
        label: "Oh My Pi",
        short_label: None,
        group: ProviderGroup::Subscription,
        wire: WireFormat::Ollama, // placeholder, never reached
        key: KeySource::Local,
        models: ModelsHandler::Subscription,
        subscription: Some(SubscriptionSpec {
            delegate: &crate::delegate::Omp,
            default_models: &[
                "claude-sonnet-4-6",
                "claude-opus-4-6",
                "gpt-5",
                "gpt-5-mini",
            ],
            cached_models: crate::models::omp_cached_models,
        }),
        default_model: None,
        presets: NO_PRESETS,
        auto: NO_LADDER,
        brand: "omp",
        credits: CreditsSource::None,
        is_local_server: false,
        has_num_ctx: false,
        caps: HOSTED_CAPS,
        context_window: None,
    },
    ProviderEntry {
        id: "amp", label: "Amp", short_label: None,
        group: ProviderGroup::Subscription, wire: WireFormat::Ollama,
        key: KeySource::Local, models: ModelsHandler::Subscription,
        subscription: Some(SubscriptionSpec {
            delegate: &crate::delegate::AMP, default_models: &["default"],
            cached_models: || None,
        }),
        default_model: None, presets: NO_PRESETS, auto: NO_LADDER, brand: "amp",
        credits: CreditsSource::None, is_local_server: false, has_num_ctx: false,
        caps: HOSTED_CAPS, context_window: None,
    },
    ProviderEntry {
        id: "cursor", label: "Cursor", short_label: None,
        group: ProviderGroup::Subscription, wire: WireFormat::Ollama,
        key: KeySource::Local, models: ModelsHandler::Subscription,
        subscription: Some(SubscriptionSpec {
            delegate: &crate::delegate::CURSOR, default_models: &["default"],
            cached_models: || None,
        }),
        default_model: None, presets: NO_PRESETS, auto: NO_LADDER, brand: "cursor",
        credits: CreditsSource::None, is_local_server: false, has_num_ctx: false,
        caps: HOSTED_CAPS, context_window: None,
    },
    ProviderEntry {
        id: "factory", label: "Factory", short_label: None,
        group: ProviderGroup::Subscription, wire: WireFormat::Ollama,
        key: KeySource::Local, models: ModelsHandler::Subscription,
        subscription: Some(SubscriptionSpec {
            delegate: &crate::delegate::FACTORY, default_models: &["default"],
            cached_models: || None,
        }),
        default_model: None, presets: NO_PRESETS, auto: NO_LADDER, brand: "factory",
        credits: CreditsSource::None, is_local_server: false, has_num_ctx: false,
        caps: HOSTED_CAPS, context_window: None,
    },
    ProviderEntry {
        id: "antigravity", label: "Antigravity", short_label: None,
        group: ProviderGroup::Subscription, wire: WireFormat::Ollama,
        key: KeySource::Local, models: ModelsHandler::Subscription,
        subscription: Some(SubscriptionSpec {
            delegate: &crate::delegate::Antigravity, default_models: &["default"],
            cached_models: crate::delegate::antigravity::cached_models,
        }),
        default_model: None, presets: NO_PRESETS, auto: NO_LADDER, brand: "antigravity",
        credits: CreditsSource::None, is_local_server: false, has_num_ctx: false,
        caps: HOSTED_CAPS, context_window: None,
    },
    ProviderEntry {
        id: "copilot", label: "Copilot", short_label: None,
        group: ProviderGroup::Subscription, wire: WireFormat::Ollama,
        key: KeySource::Local, models: ModelsHandler::Subscription,
        subscription: Some(SubscriptionSpec {
            delegate: &crate::delegate::Copilot, default_models: &["default"],
            cached_models: || None,
        }),
        default_model: None, presets: NO_PRESETS, auto: NO_LADDER, brand: "copilot",
        credits: CreditsSource::None, is_local_server: false, has_num_ctx: false,
        caps: HOSTED_CAPS, context_window: None,
    },
    ProviderEntry {
        id: "hermes", label: "Hermes", short_label: None,
        group: ProviderGroup::Subscription, wire: WireFormat::Ollama,
        key: KeySource::Local, models: ModelsHandler::Subscription,
        subscription: Some(SubscriptionSpec {
            delegate: &crate::delegate::HERMES, default_models: &["default"],
            cached_models: crate::hermes_settings::cached_models,
        }),
        default_model: None, presets: NO_PRESETS, auto: NO_LADDER, brand: "hermes",
        credits: CreditsSource::None, is_local_server: false, has_num_ctx: false,
        caps: HOSTED_CAPS, context_window: None,
    },
    // Mistral Vibe — the `vibe` CLI on the user's Mistral subscription. Models
    // come from its on-disk catalogue cache (`$VIBE_HOME/model_catalog_cache.json`),
    // with the aliases below as the fallback before the first sync.
    ProviderEntry {
        id: "vibe", label: "Vibe", short_label: None,
        group: ProviderGroup::Subscription, wire: WireFormat::Ollama,
        key: KeySource::Local, models: ModelsHandler::Subscription,
        subscription: Some(SubscriptionSpec {
            delegate: &crate::delegate::Vibe,
            default_models: &["mistral-large-4-0", "mistral-medium-latest", "mistral-small-latest"],
            cached_models: crate::models::vibe_cached_models,
        }),
        default_model: None, presets: NO_PRESETS, auto: NO_LADDER, brand: "vibe",
        credits: CreditsSource::None, is_local_server: false, has_num_ctx: false,
        caps: HOSTED_CAPS, context_window: None,
    },
];

/// Look up a provider by id. O(n) over a 10–20 row registry — the
/// simplicity is worth more than the few nanoseconds a `phf::Map` would
/// save. (If we ever cross 50 providers, swap in `phf`.)
pub fn lookup(id: &str) -> Option<&'static ProviderEntry> {
    PROVIDERS.iter().find(|p| p.id == id)
}

/// True for subscription CLI providers. The dispatch in `ai_chat` and
/// `ai_provider_models` checks this first; subscription rows don't need
/// a usable `wire` or `models` handler.
pub fn is_subscription(id: &str) -> bool {
    lookup(id)
        .map(|p| p.subscription.is_some())
        .unwrap_or(false)
}

// ── The published catalog ──────────────────────────────────────────────
//
// One row of `PROVIDERS` as the renderer reads it. Plain data: no function
// pointers, no URLs the renderer has no business dialing, no key material.
// `ai_list_providers` returns `Vec<ProviderRow>`, and the mirror test writes
// the same JSON into `src/agent/providerCatalog.generated.ts` so TypeScript
// has the rows synchronously at first paint. Add a field here when the
// renderer needs a new fact; never restate one over there.

/// The wire a row speaks, as a word. `delegate` for subscription CLIs, whose
/// `wire` field is a placeholder the dispatcher never reaches.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WireName {
    Ollama,
    Anthropic,
    OpenAi,
    Delegate,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRow {
    pub id: &'static str,
    pub label: &'static str,
    pub short_label: Option<&'static str>,
    pub group: ProviderGroup,
    pub wire: WireName,
    /// The env var a hosted key may come from; `None` for local/subscription.
    pub key_env: Option<&'static str>,
    pub key_env_legacy: Option<&'static str>,
    pub key_placeholder: Option<&'static str>,
    pub default_model: Option<&'static str>,
    pub presets: &'static [&'static str],
    pub brand: &'static str,
    pub has_credits: bool,
    pub is_local_server: bool,
    pub has_num_ctx: bool,
    pub caps: ProviderCaps,
    pub context_window: Option<usize>,
    /// The `${VAR}` names the endpoint URL needs (an Azure resource, an AWS
    /// region, a Cloudflare account) — Settings asks for each beside the key.
    pub endpoint_vars: Vec<&'static str>,
    /// The command that mints a token when no key is saved
    /// (`gcloud auth print-access-token`), for the key field's hint.
    pub key_command: Option<String>,
}

impl ProviderRow {
    pub fn from_entry(entry: &ProviderEntry) -> Self {
        let (key_env, key_env_legacy, key_placeholder, key_command) = match entry.key {
            KeySource::Hosted {
                env,
                env_legacy,
                placeholder,
                token_command,
            } => (
                env,
                env_legacy,
                Some(placeholder),
                token_command.map(|c| c.join(" ")),
            ),
            KeySource::Local => (None, None, None, None),
        };
        let endpoint_vars = match entry.wire {
            WireFormat::OpenAi(cfg) if entry.subscription.is_none() => template_vars(cfg.chat_url),
            _ => Vec::new(),
        };
        let wire = if entry.subscription.is_some() {
            WireName::Delegate
        } else {
            match entry.wire {
                WireFormat::Ollama => WireName::Ollama,
                WireFormat::Anthropic => WireName::Anthropic,
                WireFormat::OpenAi(_) => WireName::OpenAi,
            }
        };
        ProviderRow {
            id: entry.id,
            label: entry
                .subscription
                .map(|spec| spec.label())
                .unwrap_or(entry.label),
            short_label: entry.short_label,
            group: entry.group,
            wire,
            key_env,
            key_env_legacy,
            key_placeholder,
            default_model: entry.default_model,
            presets: entry.presets,
            brand: entry.brand,
            has_credits: entry.credits != CreditsSource::None,
            is_local_server: entry.is_local_server,
            has_num_ctx: entry.has_num_ctx,
            caps: entry.caps,
            context_window: entry.context_window,
            endpoint_vars,
            key_command,
        }
    }
}

/// Every registry row, in registry order, as the renderer reads it.
pub fn catalog() -> Vec<ProviderRow> {
    PROVIDERS.iter().map(ProviderRow::from_entry).collect()
}

/// The one seam through which the registry reaches the renderer. A pure
/// table read — sync is fine (see `SYNC_COMMANDS` in lib.rs).
#[tauri::command]
pub(crate) fn ai_list_providers() -> Vec<ProviderRow> {
    catalog()
}

/// The TypeScript mirror of `catalog()`, byte for byte what
/// `provider_catalog_mirror_is_current` expects on disk. A `.ts` rather than
/// a `.json` so the rows are `as const`: the renderer's `ProviderId` union is
/// then *derived* from the ids here instead of hand-kept beside them.
#[cfg(test)]
pub(crate) fn catalog_mirror_source() -> String {
    let json = serde_json::to_string_pretty(&catalog()).expect("catalog serializes");
    format!(
        "// GENERATED by `providers::catalog_mirror_source` in src-tauri/src/providers.rs.\n\
         // Do not edit: change the registry row and run\n\
         //   KLIDE_WRITE_MIRROR=1 cargo test provider_catalog_mirror_is_current\n\
         // The `provider_catalog_mirror_is_current` test fails the build when\n\
         // this file and the Rust registry disagree.\n\
         //\n\
         // Each row is one `ProviderEntry`, exactly as `ai_list_providers` returns\n\
         // it. See src/agent/providerCatalog.ts for the typed accessors.\n\
         export const PROVIDER_ROWS = {json} as const;\n"
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderKeyStatus {
    pub has_key: bool,
    /// "keychain" | "reference" | "env" | "cli" | "command" | "none"
    pub source: String,
}

/// Where the provider's env-var fallback lives. Returns None for local
/// providers, None when no env var is declared on a hosted entry, and
/// the env-var name otherwise. Used by `env_fallback` below.
fn env_fallback_names(entry: &ProviderEntry) -> (Option<&'static str>, Option<&'static str>) {
    match entry.key {
        KeySource::Hosted {
            env, env_legacy, ..
        } => (env, env_legacy),
        KeySource::Local => (None, None),
    }
}

/// The environment variable a hosted Provider's key can come from, for an
/// error that tells a terminal user what to set (`klide run`).
pub(crate) fn key_env_var(id: &str) -> Option<&'static str> {
    lookup(id).and_then(|entry| env_fallback_names(entry).0)
}

fn env_var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

/// Read the API key, in priority order: keychain → declared env →
/// legacy env. Returns Ok(None) for local providers (no key needed),
/// Ok(Some(key)) when one is found, Err when a hosted provider has
/// no key anywhere.
pub fn provider_key(id: &str) -> Result<Option<String>, String> {
    provider_key_in(id, None)
}

/// `provider_key`, but resolving `${VAR}` references against `scope`'s
/// `.env` before the folder the window has open. A Harness turn passes its
/// own run's workspace root, so a run in flight keeps reading its keys even
/// when the UI's active workspace is gone — closing the folder, switching
/// projects, or a plain window reload (which starts at "no folder open"
/// until the boot restore lands) would otherwise make a perfectly good
/// `.env` unreadable mid-run.
pub fn provider_key_in(
    id: &str,
    scope: Option<&std::path::Path>,
) -> Result<Option<String>, String> {
    // A Remote machine's host has no Keychain: it reads the one key the
    // person authorized for this provider (`machine_inference`), fresh.
    if crate::machine_inference::is_run_host() {
        if let Some(key) = crate::machine_inference::configured_key_for(id)? { return Ok(Some(key)); }
    }
    let entry = lookup(id).ok_or_else(|| format!("Provider \"{id}\" is not wired yet"))?;
    match entry.key {
        KeySource::Local => Ok(None),
        KeySource::Hosted { .. } => {
            // Env-reference method (keychain-free) wins when configured — the
            // same mechanism self-hosted endpoints use, so a built-in key can
            // live in `.env` as `${OPENAI_API_KEY}` and never pop a keychain
            // prompt. Reading it must NOT touch the keychain.
            if let Some(reference) = builtin_token_reference(id) {
                return match resolve_reference(&reference, scope) {
                    Some(key) => Ok(Some(key)),
                    None => Err(format!(
                        "Env reference {reference} for {id} did not resolve — checked {}",
                        reference_search_summary(scope)
                    )),
                };
            }
            // Only read the Keychain when the user actually pasted a key here
            // (recorded by a marker on save). No marker → don't even look, so
            // we never pop the macOS prompt for a provider that's configured
            // via .env / a process env var / nothing yet. This is what keeps
            // browsing or model-listing a provider from triggering a prompt.
            let keychain = if has_keychain_marker(id) {
                cached_keyring_lookup(id)
            } else {
                None
            };
            let (env, env_legacy) = env_fallback_names(entry);
            let from_env = env
                .and_then(env_var)
                .or_else(|| env_legacy.and_then(env_var));
            if let Some(key) = keychain.or(from_env).or_else(|| cli_held_key(id)) {
                return Ok(Some(key));
            }
            if let KeySource::Hosted {
                token_command: Some(command),
                ..
            } = entry.key
            {
                return command_token(id, command).map(Some);
            }
            Err(format!("No API key saved for {id}"))
        }
    }
}

/// The id for [`OPENCODE_GO_SESSION`]: the conversation's own, or a fresh one
/// for a request that belongs to none (a memory note, a rewrite).
pub(crate) fn opencode_go_session(conversation: Option<&str>) -> String {
    if let Some(id) = conversation.map(str::trim).filter(|id| !id.is_empty()) {
        return id.to_string();
    }
    let mut bytes = [0u8; 16];
    let _ = getrandom::fill(&mut bytes);
    format!("klide-{}", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>())
}

/// The key a CLI on this machine already holds for this provider: OpenCode's,
/// for its own Go plan. Read where OpenCode keeps it and never copied, so
/// signing out there ends it here too. Unit tests never see the real one.
fn cli_held_key(id: &str) -> Option<String> {
    if cfg!(test) || id != OPENCODE_GO {
        return None;
    }
    crate::usage::opencode_go_key(&crate::delegate::ProcessEnv)
}

/// Public version of the key status — used by `ai_provider_key_status`
/// to report where the key came from without revealing the value.
pub fn key_status(id: &str) -> Result<ProviderKeyStatus, String> {
    key_status_in(id, None)
}

/// `key_status` with a reference resolved from `scope`'s `.env` first — the
/// folder the asking surface has open, which the window may not have
/// announced to Rust yet (`set_active_workspace` lands after a child's
/// first read).
pub fn key_status_in(
    id: &str,
    scope: Option<&std::path::Path>,
) -> Result<ProviderKeyStatus, String> {
    let Some(entry) = lookup(id) else {
        // Custom (self-hosted) provider — not in the static registry. These
        // never use the keychain: their token comes from a `${VAR}` reference
        // or the `KLIDE_TOKEN_<SLUG>` env var, so the status never triggers a
        // keychain prompt.
        if let Some(reference) = custom_token_reference(id) {
            // `has_key` reflects whether the reference actually resolves, so
            // the UI can warn about a `${VAR}` with no matching `.env` entry.
            return Ok(ProviderKeyStatus {
                has_key: resolve_reference(&reference, scope).is_some(),
                source: "reference".to_string(),
            });
        }
        if env_var(&custom_env_var_name(id)).is_some() {
            return Ok(ProviderKeyStatus {
                has_key: true,
                source: "env".to_string(),
            });
        }
        return Ok(ProviderKeyStatus {
            has_key: false,
            source: "none".to_string(),
        });
    };
    if let KeySource::Local = entry.key {
        return Ok(ProviderKeyStatus {
            has_key: false,
            source: "none".to_string(),
        });
    }
    // Reference method first — checking it before the keychain keeps the
    // status read keychain-prompt-free when the user opted for `.env`.
    if let Some(reference) = builtin_token_reference(id) {
        return Ok(ProviderKeyStatus {
            has_key: resolve_reference(&reference, scope).is_some(),
            source: "reference".to_string(),
        });
    }
    // Marker check — NOT a Keychain read, so rendering the status never pops
    // the macOS access prompt. The secret itself is only touched at send time.
    if has_keychain_marker(id) {
        return Ok(ProviderKeyStatus {
            has_key: true,
            source: "keychain".to_string(),
        });
    }
    let (env, env_legacy) = env_fallback_names(entry);
    if env.and_then(env_var).is_some() || env_legacy.and_then(env_var).is_some() {
        return Ok(ProviderKeyStatus {
            has_key: true,
            source: "env".to_string(),
        });
    }
    if cli_held_key(id).is_some() {
        return Ok(ProviderKeyStatus {
            has_key: true,
            source: "cli".to_string(),
        });
    }
    // A token command counts when its binary is installed. Running it here
    // would cost a sign-in round trip per Settings render; whether the
    // session is live is the send's to find out, with the command's own error.
    if let KeySource::Hosted {
        token_command: Some(command),
        ..
    } = entry.key
    {
        if crate::cli::resolve_command(command[0]).is_ok() {
            return Ok(ProviderKeyStatus {
                has_key: true,
                source: "command".to_string(),
            });
        }
    }
    Ok(ProviderKeyStatus {
        has_key: false,
        source: "none".to_string(),
    })
}

// ── Short-lived tokens from a command ────────────────────────────────────
// Vertex AI takes an OAuth access token that expires within the hour, so a
// pasted one is useless by lunch. When no key is saved, the row's command
// (`gcloud auth print-access-token`) mints one; it is kept in memory for 45
// minutes and never written anywhere.

const COMMAND_TOKEN_TTL: std::time::Duration = std::time::Duration::from_secs(45 * 60);
/// A failed sign-in is remembered briefly too, so Auto weighing every
/// Provider doesn't run a doomed `gcloud` on each message.
const COMMAND_FAILURE_TTL: std::time::Duration = std::time::Duration::from_secs(60);

type CommandToken = (std::time::Instant, Result<String, String>);

static COMMAND_TOKENS: LazyLock<Mutex<HashMap<String, CommandToken>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn command_token(id: &str, command: &[&str]) -> Result<String, String> {
    if let Some((at, result)) = COMMAND_TOKENS.lock().unwrap().get(id) {
        let ttl = if result.is_ok() {
            COMMAND_TOKEN_TTL
        } else {
            COMMAND_FAILURE_TTL
        };
        if at.elapsed() < ttl {
            return result.clone();
        }
    }
    let result = run_token_command(id, command);
    COMMAND_TOKENS
        .lock()
        .unwrap()
        .insert(id.to_string(), (std::time::Instant::now(), result.clone()));
    result
}

fn run_token_command(id: &str, command: &[&str]) -> Result<String, String> {
    let (program, args) = command.split_first().ok_or("Empty token command")?;
    let binary = crate::cli::resolve_command(program).map_err(|_| {
        format!(
            "No key saved for {id}, and `{}` is not installed to sign in with",
            command.join(" ")
        )
    })?;
    let output = std::process::Command::new(binary)
        .args(args)
        .output()
        .map_err(|e| format!("`{}` failed to start: {e}", command.join(" ")))?;
    let token = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !output.status.success() || token.is_empty() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let reason = stderr
            .lines()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("no token printed");
        return Err(format!(
            "`{}` did not return a token: {}",
            command.join(" "),
            reason.trim()
        ));
    }
    Ok(token)
}

// ── Endpoint variables ───────────────────────────────────────────────────
// A few hosted endpoints live under the user's own account: an Azure
// resource, an AWS region, a Cloudflare account and gateway, a Google Cloud
// project. Their row's URL names the part as `${VAR}`, and the value comes
// from Settings (`~/.klide/provider_endpoints.json`, plain names, no secrets),
// then the environment, then a `.env` — the same places a key reference
// resolves from. A value is a name, never a URL: only letters, digits, `-`
// and `_`, so no value can move the host a key is sent to.

/// The `${VAR}` names in a URL template, in order of appearance.
pub fn template_vars(template: &'static str) -> Vec<&'static str> {
    let mut vars = Vec::new();
    let mut rest = template;
    while let Some(start) = rest.find("${") {
        let after = &rest[start + 2..];
        let Some(end) = after.find('}') else { break };
        let name = &after[..end];
        if !vars.contains(&name) {
            vars.push(name);
        }
        rest = &after[end + 1..];
    }
    vars
}

/// Every endpoint variable some row's URL names.
fn known_endpoint_vars() -> Vec<&'static str> {
    let mut vars = Vec::new();
    for entry in PROVIDERS {
        if let WireFormat::OpenAi(cfg) = entry.wire {
            for name in template_vars(cfg.chat_url)
                .into_iter()
                .chain(template_vars(cfg.models_url))
            {
                if !vars.contains(&name) {
                    vars.push(name);
                }
            }
        }
    }
    vars
}

fn endpoint_values_path() -> Option<std::path::PathBuf> {
    crate::cli::home_dir_path().map(|home| home.join(".klide").join("provider_endpoints.json"))
}

fn read_endpoint_values() -> HashMap<String, String> {
    endpoint_values_path()
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn valid_endpoint_value(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Save (or clear, with `None`/empty) one endpoint variable from Settings.
pub fn set_endpoint_value(name: &str, value: Option<&str>) -> Result<(), String> {
    if !known_endpoint_vars().contains(&name) {
        return Err(format!("{name} is not an endpoint setting"));
    }
    let mut values = read_endpoint_values();
    match value.map(str::trim).filter(|v| !v.is_empty()) {
        Some(v) if valid_endpoint_value(v) => {
            values.insert(name.to_string(), v.to_string());
        }
        Some(_) => {
            return Err(format!(
                "{name} takes a name — letters, digits, '-' and '_' — not a URL"
            ))
        }
        None => {
            values.remove(name);
        }
    }
    let path = endpoint_values_path().ok_or("Could not resolve home directory")?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_vec_pretty(&values).map_err(|e| e.to_string())?;
    crate::durable::write_atomic_private(&path, &json)
        .map_err(|e| format!("Could not write {path:?}: {e}"))
}

/// One endpoint variable as Settings shows it. The value is an account or
/// region name, not a secret, so it crosses to the renderer.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointVarStatus {
    pub name: String,
    pub value: Option<String>,
    /// "settings" | "env" | "none"
    pub source: &'static str,
}

fn endpoint_value(name: &str, scope: Option<&std::path::Path>) -> Option<(String, &'static str)> {
    if let Some(v) = read_endpoint_values().remove(name) {
        return Some((v, "settings"));
    }
    env_var(name)
        .or_else(|| dotenv_lookup(name, scope))
        .map(|v| (v.trim().to_string(), "env"))
}

/// The endpoint variables a provider's URL needs, with where each resolves.
pub fn endpoint_status(id: &str, scope: Option<&std::path::Path>) -> Vec<EndpointVarStatus> {
    let Some(WireFormat::OpenAi(cfg)) = lookup(id).map(|e| e.wire) else {
        return Vec::new();
    };
    template_vars(cfg.chat_url)
        .into_iter()
        .map(|name| match endpoint_value(name, scope) {
            Some((value, source)) => EndpointVarStatus {
                name: name.to_string(),
                value: Some(value),
                source,
            },
            None => EndpointVarStatus {
                name: name.to_string(),
                value: None,
                source: "none",
            },
        })
        .collect()
}

/// Fill a URL template's `${VAR}`s. A missing or malformed value is an
/// error that names the setting, before any request is made.
pub fn resolve_endpoint(
    id: &str,
    template: &'static str,
    scope: Option<&std::path::Path>,
) -> Result<String, String> {
    let mut url = template.to_string();
    for name in template_vars(template) {
        let label = lookup(id).map(|e| e.label).unwrap_or(id);
        let (value, _) = endpoint_value(name, scope)
            .ok_or_else(|| format!("{label} needs {name} — set it in Settings → API keys"))?;
        if !valid_endpoint_value(&value) {
            return Err(format!(
                "{name} must be a name (letters, digits, '-', '_'), got {value:?}"
            ));
        }
        url = url.replace(&format!("${{{name}}}"), &value);
    }
    Ok(url)
}

/// Whether every endpoint variable a row's URL names has a value — what the
/// router asks before it puts an account-scoped Provider on the bench.
pub fn endpoint_ready(id: &str) -> bool {
    endpoint_status(id, None)
        .iter()
        .all(|var| var.value.is_some())
}

/// A row's chat-completions URL with its endpoint variables filled.
pub fn openai_chat_url(
    id: &str,
    cfg: &OpenAiConfig,
    scope: Option<&std::path::Path>,
) -> Result<String, String> {
    resolve_endpoint(id, cfg.chat_url, scope)
}

/// A row's `/models` URL with its endpoint variables filled.
pub fn openai_models_url(
    id: &str,
    cfg: &OpenAiConfig,
    scope: Option<&std::path::Path>,
) -> Result<String, String> {
    resolve_endpoint(id, cfg.models_url, scope)
}

// ── Keychain plumbing (kept here so the registry is self-contained) ──

const KEYCHAIN_SERVICE: &str = "com.klide.app";

// Resolved-token cache, keyed by provider id. The keychain `get_password`
// call is what triggers macOS's "allow access" prompt, and `ai_chat` reads
// the token on every request — so we read each provider's keychain entry at
// most once per app launch and serve the rest from memory. `None` (no entry)
// is cached too, so a tokenless local endpoint doesn't re-prompt either.
// Invalidated whenever the entry is written or cleared. In-memory only —
// never persisted, never crosses into the webview.
static TOKEN_CACHE: LazyLock<Mutex<HashMap<String, Option<String>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

// The currently-open workspace root, so `${VAR}` token references can resolve
// from the project's own `.env`. Set by the frontend (`set_active_workspace`)
// whenever the open folder changes. `None` before any folder is opened.
static ACTIVE_WORKSPACE: LazyLock<Mutex<Option<std::path::PathBuf>>> =
    LazyLock::new(|| Mutex::new(None));

/// Record the open workspace root. `None`/empty clears it (no folder open).
pub fn set_active_workspace(root: Option<String>) {
    let next = root
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty())
        .map(std::path::PathBuf::from);
    *ACTIVE_WORKSPACE.lock().unwrap() = next;
}

fn keyring_lookup(provider: &str) -> Option<String> {
    crate::secrets::get(KEYCHAIN_SERVICE, provider)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Keychain read, memoised for the process lifetime (see `TOKEN_CACHE`).
fn cached_keyring_lookup(provider: &str) -> Option<String> {
    if let Some(hit) = TOKEN_CACHE.lock().unwrap().get(provider) {
        return hit.clone();
    }
    let value = keyring_lookup(provider);
    TOKEN_CACHE
        .lock()
        .unwrap()
        .insert(provider.to_string(), value.clone());
    value
}

/// Drop a provider's cached token so the next read re-hits the keychain.
fn invalidate_token_cache(provider: &str) {
    TOKEN_CACHE.lock().unwrap().remove(provider);
}

/// Long-lived background hosts must notice credentials changed by the app.
/// Re-read the Machine's own Keychain at the next scheduled occurrence.
pub(crate) fn refresh_background_credentials() {
    TOKEN_CACHE.lock().unwrap().clear();
}

/// Env-var name holding a custom provider's bearer token:
/// `KLIDE_TOKEN_<SLUG>`, where SLUG is the id minus the `custom:` prefix,
/// uppercased, with each run of non-alphanumerics collapsed to one `_`.
/// So `custom:ontraak-prod` → `KLIDE_TOKEN_ONTRAAK_PROD`. Lets a token be
/// supplied without ever touching the keychain (handy in dev, where every
/// rebuild re-prompts for keychain access).
fn custom_env_var_name(id: &str) -> String {
    let slug = id
        .strip_prefix(crate::custom_providers::CUSTOM_ID_PREFIX)
        .unwrap_or(id);
    let mut out = String::from("KLIDE_TOKEN_");
    let mut pending_sep = false;
    for ch in slug.chars() {
        if ch.is_ascii_alphanumeric() {
            if pending_sep {
                out.push('_');
                pending_sep = false;
            }
            out.push(ch.to_ascii_uppercase());
        } else {
            pending_sep = !out.ends_with('_');
        }
    }
    out
}

/// Extract the variable name from a `${VAR}` / `$VAR` reference. Returns
/// `None` for anything that isn't a reference (e.g. a literal token), so a
/// caller can tell "this is a reference" from "this is a raw value".
fn reference_var_name(reference: &str) -> Option<&str> {
    let r = reference.trim();
    let inner = r
        .strip_prefix("${")
        .and_then(|s| s.strip_suffix('}'))
        .or_else(|| r.strip_prefix('$'))?;
    let name = inner.trim();
    (!name.is_empty()).then_some(name)
}

/// Read one key out of a `.env` file. A tiny `KEY=VALUE` parser — enough for
/// the dotenv convention (blank lines, `#` comments, optional `export` prefix,
/// surrounding quotes) without pulling in a crate.
fn dotenv_lookup_in(path: &std::path::Path, name: &str) -> Option<String> {
    let contents = std::fs::read_to_string(path).ok()?;
    for line in contents.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line);
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.trim() != name {
            continue;
        }
        let value = value.trim();
        // Strip one layer of matching surrounding quotes.
        let value = value
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .or_else(|| value.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
            .unwrap_or(value)
            .trim();
        return (!value.is_empty()).then(|| value.to_string());
    }
    None
}

/// Resolve `name` from a `.env`: the open project's `.env` first (so each
/// project supplies its own tokens), then `~/.klide/.env` as a global
/// fallback. The files are the user's own, gitignorable secret stores;
/// Klide only reads them.
fn dotenv_lookup(name: &str, scope: Option<&std::path::Path>) -> Option<String> {
    dotenv_roots(scope)
        .into_iter()
        .find_map(|root| dotenv_lookup_in(&root.join(".env"), name))
}

/// The directories whose `.env` a reference resolves from, most specific
/// first: the caller's own scope (a run's workspace), then the folder open
/// in the window, then `~/.klide` as the global store. Duplicates are
/// dropped so the same file is never read twice.
fn dotenv_roots(scope: Option<&std::path::Path>) -> Vec<std::path::PathBuf> {
    let mut roots: Vec<std::path::PathBuf> = Vec::new();
    let mut push = |root: Option<std::path::PathBuf>| {
        if let Some(root) = root {
            if !roots.contains(&root) {
                roots.push(root);
            }
        }
    };
    push(scope.map(|p| p.to_path_buf()));
    push(ACTIVE_WORKSPACE.lock().unwrap().clone());
    push(crate::cli::home_dir_path().map(|home| home.join(".klide")));
    roots
}

/// Human-readable list of everywhere a reference was looked for, so a
/// "did not resolve" error names the files to go check instead of saying
/// "check your .env" when no project was open to hold one.
fn reference_search_summary(scope: Option<&std::path::Path>) -> String {
    let files: Vec<String> = dotenv_roots(scope)
        .iter()
        .map(|root| root.join(".env").display().to_string())
        .collect();
    if files.is_empty() {
        "the process env (no project open, no home directory)".to_string()
    } else {
        format!("the process env, {}", files.join(", "))
    }
}

/// Resolve a `${VAR}` reference: process environment first, then a `.env`
/// file (project, then global). No path touches the keychain, so no prompt.
pub(crate) fn resolve_reference(
    reference: &str,
    scope: Option<&std::path::Path>,
) -> Option<String> {
    let name = reference_var_name(reference)?;
    env_var(name).or_else(|| dotenv_lookup(name, scope))
}

/// Resolve a custom (self-hosted) provider's token. Order:
/// 1. a `${VAR}` reference on the provider → env / project `.env` / `~/.klide/.env`,
/// 2. the `KLIDE_TOKEN_<SLUG>` convention env var.
/// Self-hosted endpoints never touch the keychain — their tokens live in the
/// environment or a `.env`, so reading one never pops a macOS prompt. The
/// token is optional (a no-auth local endpoint has none), so this returns
/// `Option`, not `Result`. `id` is a raw `custom:` id, not in the static
/// registry.
pub fn custom_token(id: &str, scope: Option<&std::path::Path>) -> Option<String> {
    // On a machine, the token comes with the address it was approved for.
    if let Some(held) = crate::machine_endpoints::held(id) { return held.token; }
    if let Some(provider) = crate::custom_providers::get(id) {
        return custom_token_for_config(&provider, scope);
    }
    env_var(&custom_env_var_name(id))
}

/// Resolve an unsaved endpoint exactly as a saved endpoint, without writing it.
pub(crate) fn custom_token_for_config(
    provider: &crate::custom_providers::CustomProvider,
    scope: Option<&std::path::Path>,
) -> Option<String> {
    if let Some(reference) = &provider.token_ref {
        return resolve_reference(&reference, scope);
    }
    env_var(&custom_env_var_name(&provider.id))
}

/// The `${VAR}` reference configured for a custom provider, if any.
fn custom_token_reference(id: &str) -> Option<String> {
    crate::custom_providers::get(id).and_then(|p| p.token_ref)
}

// ── Built-in provider env-references (the keychain-free "second method") ──
// A built-in hosted provider (Anthropic, OpenAI, …) can take its key by one
// of two methods: the classic pasted key (keychain), or — exactly like a
// self-hosted endpoint — a `${VAR}` reference resolved from the env / project
// `.env` / `~/.klide/.env`. The reference itself (never a literal key) is
// stored in plaintext at `~/.klide/provider_refs.json`, keyed by provider id.

fn provider_refs_path() -> Option<std::path::PathBuf> {
    crate::cli::home_dir_path().map(|home| home.join(".klide").join("provider_refs.json"))
}

fn read_provider_refs() -> std::collections::HashMap<String, String> {
    let Some(path) = provider_refs_path() else {
        return std::collections::HashMap::new();
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return std::collections::HashMap::new();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

/// The `${VAR}` reference configured for a built-in hosted provider, if any.
fn builtin_token_reference(id: &str) -> Option<String> {
    read_provider_refs().remove(id)
}

// ── Keychain presence markers ────────────────────────────────────────────
// Reading a Keychain entry (`get_password`) is what pops the macOS "allow
// access" prompt — and in dev every rebuild re-prompts. We don't want the
// status pill ("Saved") to cost a prompt, so whenever a key is written/cleared
// through the app we record *just the provider id* (never the secret) in
// `~/.klide/keychain_providers.json`. `key_status` reads that marker instead of
// the Keychain, so opening Settings never prompts. The real secret is still
// only read at send time, in `provider_key`.

fn keychain_markers_path() -> Option<std::path::PathBuf> {
    crate::cli::home_dir_path().map(|home| home.join(".klide").join("keychain_providers.json"))
}

fn read_keychain_markers() -> std::collections::HashSet<String> {
    let Some(path) = keychain_markers_path() else {
        return std::collections::HashSet::new();
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return std::collections::HashSet::new();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn has_keychain_marker(id: &str) -> bool {
    read_keychain_markers().contains(id)
}

/// Record (or remove) a provider's "has a pasted key" marker. Best-effort:
/// a write failure must never block saving the actual key.
fn mark_keychain(id: &str, present: bool) {
    let mut set = read_keychain_markers();
    let changed = if present {
        set.insert(id.to_string())
    } else {
        set.remove(id)
    };
    if !changed {
        return;
    }
    let Some(path) = keychain_markers_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_vec_pretty(&set) {
        // Same store as the credentials it describes — same file mode. The
        // marker only carries provider ids, but a 0600 store shouldn't sit
        // next to a 0644 index of it.
        let _ = crate::durable::write_atomic_private(&path, &json);
    }
}

/// Set (or clear, with `None`/empty) a built-in provider's env reference.
/// Only genuine `${VAR}` / `$VAR` references are accepted, so a pasted literal
/// key can never end up sitting in this plaintext file by mistake — that path
/// belongs to the keychain. Clearing reverts the provider to the keychain
/// method.
pub fn set_provider_reference(id: &str, reference: Option<&str>) -> Result<(), String> {
    let mut refs = read_provider_refs();
    match reference.map(str::trim).filter(|r| !r.is_empty()) {
        Some(r) => {
            if reference_var_name(r).is_none() {
                return Err(
                    "Expected an env reference like ${OPENAI_API_KEY}, not a literal key"
                        .to_string(),
                );
            }
            refs.insert(id.to_string(), r.to_string());
        }
        None => {
            refs.remove(id);
        }
    }
    let path =
        provider_refs_path().ok_or_else(|| "Could not resolve home directory".to_string())?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_vec_pretty(&refs).map_err(|e| e.to_string())?;
    // Atomic + 0600: the file only ever holds `${VAR}` references (literals are
    // rejected above), but it names the user's secret sources — private mode,
    // same as every other store under `~/.klide`.
    crate::durable::write_atomic_private(&path, &json)
        .map_err(|e| format!("Could not write {path:?}: {e}"))?;
    invalidate_token_cache(id);
    Ok(())
}

/// Set or clear the keychain entry for a provider. `set` writes (after
/// rejecting empty values); `clear` deletes. Both invalidate the in-memory
/// token cache so the change takes effect on the next read.
///
/// The method saved last wins. A pasted key drops any `${VAR}` reference the
/// provider still had: `provider_key_in` reads the reference first, so leaving
/// it in place would make the fresh key unreachable and flip the Settings row
/// back to "Env ref" — a dangling reference nobody's `.env` resolves used to
/// trap the user there (2026-09-21).
pub fn set_keychain_key(provider: &str, key: &str) -> Result<(), String> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return Err("API key is empty".to_string());
    }
    crate::secrets::set(KEYCHAIN_SERVICE, provider, trimmed)?;
    mark_keychain(provider, true);
    if builtin_token_reference(provider).is_some() {
        set_provider_reference(provider, None).map_err(|e| {
            format!("Key saved, but its old env reference could not be removed: {e}")
        })?;
    }
    invalidate_token_cache(provider);
    Ok(())
}

pub fn clear_keychain_key(provider: &str) -> Result<(), String> {
    let result = crate::secrets::delete(KEYCHAIN_SERVICE, provider);
    mark_keychain(provider, false);
    invalidate_token_cache(provider);
    result
}

// ── The main slot, as `provider_keys` sees it ───────────────────────────
// A provider's saved keys (`provider_keys.rs`) each keep their secret under
// their own Keychain account; making one main copies it into the slot above,
// so key resolution never learns there is more than one.

/// Whether `r` is a `${VAR}` / `$VAR` reference rather than a literal key.
pub fn is_env_reference(r: &str) -> bool {
    reference_var_name(r).is_some()
}

/// The `${VAR}` reference in the main slot, if that's how the key is wired.
pub fn main_slot_reference(id: &str) -> Option<String> {
    builtin_token_reference(id)
}

/// Whether a pasted key sits in the main slot — the marker, not a Keychain
/// read, so asking never prompts.
pub fn main_slot_has_keychain_key(id: &str) -> bool {
    has_keychain_marker(id)
}

/// The pasted key in the main slot. A real Keychain read (may prompt).
pub fn read_main_slot_key(id: &str) -> Option<String> {
    keyring_lookup(id)
}

/// Write / read / delete a secret under its own Keychain account (a saved
/// key's `{provider}#{id}`), outside the main slot and its markers.
pub fn set_keychain_secret(account: &str, secret: &str) -> Result<(), String> {
    crate::secrets::set(KEYCHAIN_SERVICE, account, secret.trim())
}

pub fn read_keychain_secret(account: &str) -> Option<String> {
    keyring_lookup(account)
}

pub fn delete_keychain_secret(account: &str) -> Result<(), String> {
    crate::secrets::delete(KEYCHAIN_SERVICE, account)
}

// ── Provider wire vocabulary + dispatch ────────────────────────────────
// The types every adapter speaks and the one entry point that routes a
// chat turn: custom (self-hosted) providers first, then subscription CLIs,
// then the per-wire streaming adapters. Moved out of lib.rs so the crate
// root stays thin Tauri glue and the routing is a testable plan.

pub(crate) const OLLAMA_URL: &str = "http://localhost:11434";
pub(crate) const MLX_DEFAULT_MODEL: &str = "mlx-community/Llama-3.1-8B-Instruct-4bit";
pub(crate) const MLX_MODEL_PRESETS: &[&str] = &[
    MLX_DEFAULT_MODEL,
    "Qwen/Qwen3-4B-MLX-4bit",
    "mlx-community/gemma-2-9b-it-4bit",
    "mlx-community/gemma-4-E4B-it-qat-4bit",
    "mlx-community/gemma-4-12B-it-qat-4bit",
];
// Real token accounting reported by the provider (Ollama eval counts,
// OpenAI/Anthropic usage blocks). All fields optional — adapters fill what
// their wire format exposes; the UI falls back to estimates when absent.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiUsage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) prompt_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) completion_tokens: Option<u64>,
    /// Time spent generating the completion, ms (Ollama eval_duration).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) eval_duration_ms: Option<u64>,
    /// Time spent processing the prompt, ms (Ollama prompt_eval_duration).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) prompt_eval_duration_ms: Option<u64>,
    /// Real billed cost in USD, when the provider reports it directly.
    /// OpenRouter attaches `usage.cost` to every response (the actual
    /// charged amount, including any markup) — ground truth, not an
    /// estimate. `None` for providers that don't report cost; those are
    /// priced from the local table instead.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) cost_usd: Option<f64>,
    /// The context window this turn actually ran in, in tokens. Ollama sizes
    /// `num_ctx` per request (`adapters::working_num_ctx`): a flat working
    /// window that grows with the conversation up to the model's trained max
    /// or the user's cap. The gauge must divide by *this*, not by the trained
    /// max — a 30k conversation in a 32k window is nearly full, not 23% of
    /// 128k. `None` for hosted providers, whose window is fixed per model and
    /// not something a request can set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) context_window: Option<u64>,
    /// What the window holds once the turn settles, when a provider can say
    /// it exactly: the last call's prompt plus that call's output. A turn of
    /// several calls sums their output in `completion_tokens`, which would
    /// count every earlier step's output twice. The gauge prefers this.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) context_tokens: Option<u64>,
    /// Prompt tokens served from the provider's prompt cache. A *part* of
    /// `prompt_tokens`, never added to it: every adapter reports
    /// `prompt_tokens` as the whole prompt, so the gauge reads the same number
    /// whether or not the cache hit. Anthropic's `input_tokens` is only the
    /// uncached remainder; its adapter sums the three fields back up.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) cache_read_tokens: Option<u64>,
    /// Prompt tokens written to the cache this turn (Anthropic bills them at
    /// a premium over plain input). Also a part of `prompt_tokens`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) cache_write_tokens: Option<u64>,
    /// The share of `cache_write_tokens` written with the one-hour lifetime,
    /// which bills at twice the input price rather than 1.25×. Pricing only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) cache_write_long_tokens: Option<u64>,
}

impl AiUsage {
    pub(crate) fn is_empty(&self) -> bool {
        self.prompt_tokens.is_none()
            && self.completion_tokens.is_none()
            && self.eval_duration_ms.is_none()
            && self.prompt_eval_duration_ms.is_none()
            && self.cost_usd.is_none()
            && self.context_window.is_none()
            && self.context_tokens.is_none()
            && self.cache_read_tokens.is_none()
            && self.cache_write_tokens.is_none()
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiChatResponse {
    pub(crate) content: String,
    pub(crate) thinking: Option<String>,
    pub(crate) tool_calls: Vec<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) usage: Option<AiUsage>,
    /// Why generation stopped, as reported by the provider. Ollama's
    /// `done_reason` / hosted `finish_reason`: `"stop"` = a natural finish,
    /// `"length"` = generation was capped. `None` when unreported. The harness
    /// continues capped replies with bounded retries, then ends in error.
    /// `"repetition"` is Klide's own: the stream loop closed a reply that was
    /// repeating one unit over and over (`adapters::repetition_cut`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) stop_reason: Option<String>,
    /// The model that answered, when the provider names one other than the
    /// one asked for — OpenRouter's router says which model it chose.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) answered_model: Option<String>,
}

// One streamed delta pushed to the frontend through the per-request Channel.
// `content`/`thinking` are incremental fragments — the UI appends them for the
// live typing effect, then reconciles against ai_chat's authoritative return.
#[derive(Clone, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StreamChunk {
    pub(crate) content: String,
    pub(crate) thinking: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) usage: Option<AiUsage>,
    /// Tool work the *provider itself* performed and reported, rather than
    /// asked Klide to perform. Only the structured delegate-CLI path fills
    /// this; every wire adapter leaves it `None`, because a wire model asks for
    /// tools through `tool_calls` and Klide runs them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) observed: Option<ObservedToolActivity>,
    /// The name a delegate CLI gave its session, when it names its own.
    /// Only the structured delegate path fills this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) title: Option<String>,
}

impl StreamChunk {
    /// A plain text delta — the shape every wire adapter sends.
    pub(crate) fn text(content: impl Into<String>) -> Self {
        StreamChunk {
            content: content.into(),
            ..Default::default()
        }
    }
}

/// One piece of tool work a delegate CLI did on its own initiative, lifted out
/// of its structured output stream so the conversation can show it.
///
/// This is deliberately *not* modelled as a Klide tool call. Klide neither
/// chose nor gated these: they ran under the CLI's own permission mode, with no
/// capability, no permission prompt and no diff review behind them. Keeping
/// them a separate shape all the way to the UI is what stops a reader — human
/// or `summarize_validation` — from counting a delegate's `Bash` as a command
/// Klide verified.
#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub(crate) enum ObservedToolActivity {
    /// The CLI invoked a tool of its own. Carries its own `provider` and
    /// `summary` so the harness can forward the event without having to know
    /// anything about delegate tool vocabularies.
    Call {
        id: String,
        provider: String,
        name: String,
        input: serde_json::Value,
        summary: String,
        /// The CLI's own sub-agent call this step ran inside, when it did.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    /// …and this is what it got back.
    Result {
        id: String,
        ok: bool,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    /// Where one of the CLI's own sub-agents is (see `StreamItem::Subagent`).
    Subagent {
        id: String,
        status: crate::delegate::chat_stream::SubagentStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        activity: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        steps: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        item: Option<u32>,
    },
    /// The CLI finished its answer (Claude Code's `result` line). Usually
    /// the process exits right after; when it does not, it is waiting on
    /// background work it started (a `run_in_background` shell, a background
    /// sub-agent) and will answer again when that work ends.
    TurnEnded,
}

// Anthropic requires this header on every Messages API call; pinning a known
// version keeps the request/response shape stable as the API evolves.
pub(crate) const ANTHROPIC_VERSION: &str = "2023-06-01";

pub(crate) fn is_subscription_provider(provider: &str) -> bool {
    is_subscription(provider) || crate::custom_cli::get(provider).is_some()
}

pub(crate) fn response_error(provider: &str, status: reqwest::StatusCode, body: &str) -> String {
    // Cloudflare edge codes are opaque ("524 <unknown status code>"), and a
    // self-hosted endpoint behind a tunnel is the common case — translate the
    // ones we actually hit into an actionable hint instead of the raw code.
    let hint = match status.as_u16() {
        524 | 504 => Some(
            "timed out waiting for the model (~100s proxy limit) — it may be cold or busy. \
             Try a smaller or pre-warmed model, or a shorter conversation.",
        ),
        520..=523 => {
            Some("the endpoint's edge could not reach its origin server — check the host is up.")
        }
        _ => None,
    };
    if let Some(hint) = hint {
        return format!("{provider}: {hint} (HTTP {})", status.as_u16());
    }
    let trimmed = body.trim();
    if trimmed.is_empty() {
        format!("{provider} returned {status}")
    } else {
        format!("{provider} returned {status}: {trimmed}")
    }
}

pub(crate) fn text_from_message(message: &serde_json::Value) -> String {
    message
        .get("content")
        .and_then(|content| {
            if let Some(text) = content.as_str() {
                return Some(text.to_string());
            }
            content.as_array().map(|parts| {
                parts
                    .iter()
                    .filter_map(|part| part.get("text").and_then(|text| text.as_str()))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        })
        .unwrap_or_default()
}

/// One provider chat turn, as the harness and the `ai_chat` command hand it
/// over. The stream channel rides separately so this stays a plain value.
pub(crate) struct ProviderTurn {
    pub provider: String,
    pub model: String,
    /// When `model` is OpenRouter's router: the models it may choose from
    /// (`plugins: auto-router.allowed_models`). Empty everywhere else.
    pub allowed_models: Vec<String>,
    pub messages: Vec<serde_json::Value>,
    pub tools: Option<Vec<serde_json::Value>>,
    pub workspace_root: Option<String>,
    /// The Harness run this turn belongs to, when it has one. Only the
    /// subscription-CLI path reads it: a delegate keeps a session of its own
    /// per conversation, and the run id is what identifies the conversation.
    pub run_id: Option<String>,
    /// The CLI session a Focus conversation was carried in from, when one
    /// was: the subscription-CLI path resumes it on the first turn. `None`
    /// from a caller that is no turn of a conversation.
    pub delegate_session: Option<crate::delegate::CliThread>,
    /// Commands this project has already approved in Klide. Only the
    /// subscription-CLI path reads them: a delegate runs its own permission
    /// layer, and a headless turn has no terminal to answer it in.
    pub allowed_commands: Vec<String>,
    pub native_permission_mode: Option<String>,
    /// Klide's MCP server for this conversation, when the Harness registered
    /// the Delegate as a coordination Run. Only the subscription-CLI path
    /// reads it; every other provider gets Klide's native Tools instead.
    pub mcp: Option<crate::delegate::McpWiring>,
    pub num_ctx: Option<usize>,
    pub num_predict: Option<usize>,
    pub reflection_level: Option<String>,
    /// Cache this conversation for an hour rather than five minutes: a person
    /// is in it, and the gap before their next message — or a pause for a diff
    /// review — routinely outlasts the short lifetime. Headless Runs and
    /// one-off calls keep the short one; their next request comes seconds
    /// later. Only Anthropic reads it.
    pub cache_hour: bool,
}

/// Where a turn routes, decided before any network call — the pure half of
/// `dispatch`, so precedence (custom store fallthrough, subscription CLIs
/// before the wire match) and per-wire flags are testable.
#[derive(Debug)]
pub(crate) enum DispatchPlan {
    /// Self-hosted OpenAI-wire endpoint from the custom store.
    CustomProvider {
        id: String,
        chat_url: String,
    },
    /// A delegate CLI on a subscription; never reaches the wire match.
    SubscriptionCli {
        provider_id: &'static str,
        label: &'static str,
    },
    Ollama,
    /// The row's id rides the plan so the key is read for *that* row, never
    /// for a literal the dispatcher happens to spell the same way.
    Anthropic {
        provider_id: &'static str,
    },
    OpenAiWire {
        provider_id: &'static str,
        cfg: OpenAiConfig,
    },
}

pub(crate) fn plan_dispatch(provider: &str) -> Result<DispatchPlan, String> {
    // Built-in providers resolve through the static registry. A miss falls
    // through to the custom (self-hosted) store — those ids (prefixed
    // `custom:`) can't live in the `const` registry because their URLs are
    // typed in at runtime.
    let Some(entry) = lookup(provider) else {
        let cp = crate::custom_providers::get(provider)
            .ok_or_else(|| format!("Provider \"{provider}\" is not wired yet"))?;
        return Ok(DispatchPlan::CustomProvider {
            id: cp.id.clone(),
            chat_url: cp.chat_url(),
        });
    };
    // Subscription CLIs route first — the `wire` field on subscription rows
    // is a placeholder that's never reached.
    if let Some(spec) = entry.subscription {
        return Ok(DispatchPlan::SubscriptionCli {
            provider_id: entry.id,
            label: spec.label(),
        });
    }
    Ok(match entry.wire {
        WireFormat::Ollama => DispatchPlan::Ollama,
        WireFormat::Anthropic => DispatchPlan::Anthropic {
            provider_id: entry.id,
        },
        WireFormat::OpenAi(cfg) => DispatchPlan::OpenAiWire {
            provider_id: entry.id,
            cfg,
        },
    })
}

/// Route one chat turn to its adapter. The seam the Harness's real
/// `AgentProviderCaller` calls — no `#[tauri::command]` indirection.
pub(crate) async fn dispatch(
    turn: ProviderTurn,
    on_chunk: &tauri::ipc::Channel<StreamChunk>,
) -> Result<AiChatResponse, String> {
    let ProviderTurn {
        provider,
        model,
        allowed_models,
        messages,
        tools,
        workspace_root,
        run_id,
        delegate_session,
        allowed_commands,
        native_permission_mode,
        mcp,
        num_ctx,
        num_predict,
        reflection_level,
        cache_hour,
    } = turn;
    // Keys resolve against *this turn's* workspace, not whatever folder the
    // window has open — a run must not lose its `.env` because the UI moved
    // on (closed the folder, switched projects, reloaded).
    let key_scope = workspace_root.as_deref().map(std::path::PathBuf::from);
    match plan_dispatch(&provider)? {
        DispatchPlan::CustomProvider { id, chat_url } => {
            // Custom providers always speak the OpenAI wire. The token is
            // optional (a no-auth local endpoint has none); tools are sent
            // and stream usage is left off, matching the safe local-proxy
            // posture (LM Studio rejects `stream_options`).
            crate::adapters::openai_compatible_chat(
                id.clone(),
                chat_url,
                true,
                false,
                false,
                false,
                None,
                custom_token(&id, key_scope.as_deref()),
                None,
                num_predict,
                crate::adapters::OpenAiCache::default(),
                model,
                Vec::new(),
                messages,
                tools,
                on_chunk,
            )
            .await
        }
        DispatchPlan::SubscriptionCli { provider_id, label } => {
            let adapter = crate::delegate::lookup(provider_id)
                .ok_or_else(|| format!("\"{provider_id}\" has no delegate adapter"))?;
            crate::delegate::run_subscription_chat(
                adapter,
                label,
                model,
                reflection_level,
                messages,
                workspace_root,
                run_id,
                delegate_session,
                allowed_commands,
                native_permission_mode,
                mcp,
                on_chunk,
            )
            .await
        }
        DispatchPlan::Ollama => {
            crate::adapters::ollama_chat(
                model,
                messages,
                tools,
                num_ctx,
                num_predict,
                reflection_level,
                on_chunk,
            )
            .await
        }
        DispatchPlan::Anthropic { provider_id } => {
            let key = provider_key_in(provider_id, key_scope.as_deref())?
                .ok_or_else(|| "Missing API key".to_string())?;
            crate::adapters::anthropic_chat(
                key,
                model,
                messages,
                tools,
                reflection_level,
                cache_hour,
                on_chunk,
            )
            .await
        }
        DispatchPlan::OpenAiWire { provider_id, cfg } => {
            // Hosted providers require a key (`provider_key` errors when
            // missing); local OpenAI-wire ones (MLX, LM Studio) return
            // Ok(None) and send no auth header.
            let chat_url = openai_chat_url(provider_id, &cfg, key_scope.as_deref())?;
            let key = provider_key_in(provider_id, key_scope.as_deref())?;
            crate::adapters::openai_compatible_chat(
                provider_id.to_string(),
                chat_url,
                cfg.include_tools,
                cfg.include_usage_in_stream,
                cfg.include_cost_accounting,
                cfg.send_attribution,
                cfg.auth_header,
                key,
                if cfg.supports_reasoning_effort {
                    crate::adapters::reflection_level_to_openai_effort(reflection_level.as_deref())
                } else {
                    None
                },
                num_predict,
                crate::adapters::OpenAiCache::for_turn(provider_id, &model, run_id.as_deref()),
                model,
                allowed_models,
                messages,
                tools,
                on_chunk,
            )
            .await
        }
    }
}

#[cfg(test)]
mod tests {
    //! Pin the registry contract. These are the regressions that would
    //! have caught every bug the audit flagged:
    //!
    //! - Adding a provider is a single row, not a hunt.
    //! - Mistral-rides-OpenAI is testable (not just inferred from
    //!   "openai-compatible fallback").
    //! - Local providers don't get phantom keys.
    //! - Subscription CLIs are a closed set.

    use super::*;

    #[test]
    fn dispatch_plan_routes_subscription_clis_before_the_wire_match() {
        // A subscription row's `wire` is a placeholder — the plan must pick
        // the CLI route first or a placeholder wire would be dialed.
        match plan_dispatch("claude-code").expect("claude-code is registered") {
            DispatchPlan::SubscriptionCli { provider_id, .. } => {
                assert_eq!(provider_id, "claude-code")
            }
            other => panic!("expected SubscriptionCli, got {other:?}"),
        }
    }

    #[test]
    fn dispatch_plan_routes_each_wire_to_its_adapter() {
        assert!(matches!(
            plan_dispatch("ollama").unwrap(),
            DispatchPlan::Ollama
        ));
        assert!(matches!(
            plan_dispatch("anthropic").unwrap(),
            DispatchPlan::Anthropic {
                provider_id: "anthropic"
            }
        ));
        match plan_dispatch("openrouter").unwrap() {
            DispatchPlan::OpenAiWire { provider_id, cfg } => {
                assert_eq!(provider_id, "openrouter");
                // OpenRouter reports real billed cost; the flag rides the plan.
                assert!(cfg.include_cost_accounting);
            }
            other => panic!("expected OpenAiWire, got {other:?}"),
        }
        match plan_dispatch("mlx").unwrap() {
            // MLX is local OpenAI-wire: no stream usage, tools off per its cfg.
            DispatchPlan::OpenAiWire { cfg, .. } => {
                assert!(!cfg.include_usage_in_stream);
            }
            other => panic!("expected OpenAiWire, got {other:?}"),
        }
    }

    #[test]
    fn dispatch_plan_rejects_unknown_providers() {
        let err = plan_dispatch("definitely-not-wired").unwrap_err();
        assert!(err.contains("not wired"), "got: {err}");
    }

    // ── The published catalog ──

    fn mirror_path() -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../src/agent/providerCatalog.generated.ts")
    }

    #[test]
    fn provider_catalog_mirror_is_current() {
        // The renderer reads `src/agent/providerCatalog.generated.ts`, not
        // Rust, at first paint — so that file must be exactly what
        // `ai_list_providers` returns. Same seam as
        // `delegate::tests::frontend_delegate_ids_match_all`, but the whole
        // row rather than the id list: a changed label, default model, env
        // var or quirk fails here until the mirror is regenerated. This
        // replaces the hand-written id list that used to "mirror the
        // frontend's ProviderId union" without ever reading it.
        let expected = catalog_mirror_source();
        let path = mirror_path();
        if std::env::var_os("KLIDE_WRITE_MIRROR").is_some() {
            std::fs::write(&path, &expected).expect("write the catalog mirror");
            return;
        }
        let on_disk = std::fs::read_to_string(&path).unwrap_or_default();
        assert!(
            on_disk == expected,
            "src/agent/providerCatalog.generated.ts is stale — the Rust registry changed. \
Regenerate it with:\n  KLIDE_WRITE_MIRROR=1 cargo test provider_catalog_mirror_is_current"
        );
    }

    #[test]
    fn every_row_is_a_whole_provider() {
        // The renderer never restates a provider fact, so every row has to
        // carry the ones it shows: a label, a brand key, a group — and a
        // hosted row the env var and placeholder its key field needs.
        for entry in PROVIDERS {
            assert!(!entry.label.trim().is_empty(), "{}: empty label", entry.id);
            assert!(!entry.brand.trim().is_empty(), "{}: empty brand", entry.id);
            if let Some(short) = entry.short_label {
                assert!(!short.trim().is_empty(), "{}: empty short label", entry.id);
                assert_ne!(
                    short, entry.label,
                    "{}: short label equals label — drop it",
                    entry.id
                );
            }
            match entry.group {
                ProviderGroup::Hosted => {
                    let KeySource::Hosted {
                        env, placeholder, ..
                    } = entry.key
                    else {
                        panic!("{}: hosted row without a hosted key source", entry.id);
                    };
                    assert!(
                        env.is_some(),
                        "{}: hosted row without a key env var",
                        entry.id
                    );
                    assert!(
                        !placeholder.is_empty(),
                        "{}: hosted row without a key placeholder",
                        entry.id
                    );
                    assert!(
                        entry.default_model.is_some(),
                        "{}: hosted row without a default model",
                        entry.id
                    );
                    assert!(entry.subscription.is_none(), "{}", entry.id);
                    assert!(!entry.is_local_server, "{}", entry.id);
                }
                ProviderGroup::Local => {
                    assert!(
                        matches!(entry.key, KeySource::Local),
                        "{}: local row with a key",
                        entry.id
                    );
                    assert!(entry.subscription.is_none(), "{}", entry.id);
                    assert_eq!(entry.credits, CreditsSource::None, "{}", entry.id);
                }
                ProviderGroup::Subscription => {
                    assert!(
                        entry.subscription.is_some(),
                        "{}: subscription row without a spec",
                        entry.id
                    );
                    assert!(
                        entry.default_model.is_none(),
                        "{}: a CLI's own default wins (delegate::CLI_DEFAULT_MODEL)",
                        entry.id
                    );
                    assert!(matches!(entry.key, KeySource::Local), "{}", entry.id);
                }
            }
            // `num_ctx` is an Ollama request field; nothing else sizes its window.
            assert_eq!(
                entry.has_num_ctx,
                matches!(entry.wire, WireFormat::Ollama) && entry.subscription.is_none(),
                "{}",
                entry.id
            );
        }
    }

    #[test]
    fn published_row_carries_the_key_env_and_hides_the_rest() {
        let rows = catalog();
        assert_eq!(rows.len(), PROVIDERS.len());
        let xai = rows.iter().find(|r| r.id == "xai").unwrap();
        assert_eq!(xai.key_env, Some("XAI_API_KEY"));
        assert_eq!(xai.key_env_legacy, Some("GROK_API_KEY"));
        assert_eq!(xai.group, ProviderGroup::Hosted);
        assert_eq!(xai.wire, WireName::OpenAi);
        let ollama = rows.iter().find(|r| r.id == "ollama").unwrap();
        assert_eq!(ollama.key_env, None);
        assert_eq!(ollama.default_model, None);
        assert!(ollama.presets.is_empty());
        assert!(ollama.has_num_ctx && ollama.is_local_server);
        let cc = rows.iter().find(|r| r.id == "claude-code").unwrap();
        assert_eq!(
            cc.wire,
            WireName::Delegate,
            "a placeholder wire never leaks as Ollama"
        );
        assert!(rows
            .iter()
            .filter(|r| r.has_credits)
            .map(|r| r.id)
            .eq(["deepseek", "openrouter"]));
        // No URL, function pointer or secret rides the published row.
        let json = serde_json::to_string(&rows).unwrap();
        assert!(
            !json.contains("http"),
            "chat URLs are the adapter's business"
        );
    }

    #[test]
    fn provider_caps_come_from_the_row() {
        // The run loop asks the row, and a custom endpoint gets the hosted
        // posture — that used to be a `match` on the id in run_core.
        assert_eq!(
            ProviderCaps::for_provider("ollama"),
            lookup("ollama").unwrap().caps
        );
        assert_eq!(
            ProviderCaps::for_provider("custom:my-box"),
            ProviderCaps::HOSTED
        );
        assert_eq!(ProviderCaps::for_provider("auto"), ProviderCaps::HOSTED);
    }

    #[test]
    fn account_scoped_endpoints_name_their_variables() {
        let vars = |id: &str| {
            catalog()
                .into_iter()
                .find(|r| r.id == id)
                .unwrap()
                .endpoint_vars
        };
        assert_eq!(vars("azure"), vec!["AZURE_RESOURCE_NAME"]);
        assert_eq!(vars("amazon-bedrock"), vec!["AWS_REGION"]);
        assert_eq!(vars("google-vertex"), vec!["GOOGLE_CLOUD_PROJECT"]);
        assert_eq!(
            vars("cloudflare-ai-gateway"),
            vec!["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID"]
        );
        assert!(vars("groq").is_empty());
        assert!(vars("openai").is_empty());
        // The models URL never needs a variable the chat URL doesn't.
        for entry in PROVIDERS {
            if let WireFormat::OpenAi(cfg) = entry.wire {
                for name in template_vars(cfg.models_url) {
                    assert!(
                        template_vars(cfg.chat_url).contains(&name),
                        "{}: {name}",
                        entry.id
                    );
                }
            }
        }
    }

    #[test]
    fn an_endpoint_value_is_a_name_never_a_url() {
        assert!(valid_endpoint_value("my-resource_01"));
        assert!(valid_endpoint_value("us-east-1"));
        for bad in [
            "",
            "evil.com/",
            "a.b",
            "x?y",
            "x#",
            "a b",
            "user@host",
            "https://x",
        ] {
            assert!(!valid_endpoint_value(bad), "{bad:?}");
        }
        assert!(set_endpoint_value("HOME", Some("x"))
            .unwrap_err()
            .contains("not an endpoint setting"));
    }

    #[test]
    fn a_template_fills_from_the_environment_and_names_what_is_missing() {
        // A variable only this test sets, so the developer's settings file
        // can't answer for it.
        let template: &'static str =
            "https://${KLIDE_TEST_ENDPOINT_VAR}.example.test/v1/chat/completions";
        std::env::remove_var("KLIDE_TEST_ENDPOINT_VAR");
        let err = resolve_endpoint("azure", template, None).unwrap_err();
        assert!(err.contains("KLIDE_TEST_ENDPOINT_VAR"), "{err}");
        std::env::set_var("KLIDE_TEST_ENDPOINT_VAR", "acct-1");
        assert_eq!(
            resolve_endpoint("azure", template, None).unwrap(),
            "https://acct-1.example.test/v1/chat/completions"
        );
        std::env::set_var("KLIDE_TEST_ENDPOINT_VAR", "evil.com/");
        assert!(resolve_endpoint("azure", template, None).is_err());
        std::env::remove_var("KLIDE_TEST_ENDPOINT_VAR");
    }

    #[test]
    fn only_cloudflare_gateway_moves_the_key_out_of_authorization() {
        for entry in PROVIDERS {
            if let WireFormat::OpenAi(cfg) = entry.wire {
                let expected =
                    (entry.id == "cloudflare-ai-gateway").then_some("cf-aig-authorization");
                assert_eq!(cfg.auth_header, expected, "{}", entry.id);
            }
        }
        assert!(!crate::source_endpoint::available("cloudflare-ai-gateway"));
        assert!(crate::source_endpoint::available("groq"));
    }

    #[test]
    fn vertex_mints_its_token_with_gcloud_when_no_key_is_saved() {
        let row = catalog()
            .into_iter()
            .find(|r| r.id == "google-vertex")
            .unwrap();
        assert_eq!(
            row.key_command.as_deref(),
            Some("gcloud auth print-access-token")
        );
        assert!(catalog().iter().filter(|r| r.key_command.is_some()).count() == 1);
    }

    #[test]
    fn lookup_returns_none_for_unknown_ids() {
        assert!(lookup("not-a-provider").is_none());
        assert!(lookup("").is_none());
    }

    #[test]
    fn registry_ids_are_unique() {
        let mut seen = std::collections::HashSet::new();
        for entry in PROVIDERS {
            assert!(seen.insert(entry.id), "duplicate registry id: {}", entry.id);
        }
    }

    #[test]
    fn mistral_rides_the_openai_wire_explicitly() {
        // This is the bug the old code hid: Mistral was implicit
        // "the openai-compatible fallback". Now it's a registry fact.
        let entry = lookup("mistral").expect("mistral is registered");
        match entry.wire {
            WireFormat::OpenAi(cfg) => {
                assert_eq!(cfg.chat_url, "https://api.mistral.ai/v1/chat/completions");
                assert!(cfg.include_tools);
            }
            other => panic!("mistral must be OpenAI-wire, got {other:?}"),
        }
    }

    #[test]
    fn xai_and_openrouter_and_lmstudio_also_ride_openai() {
        // All three of these used to require edits in 4+ match
        // statements. Now they're rows — same shape, different urls.
        for id in ["xai", "openrouter", "lmstudio", "deepseek"] {
            let entry = lookup(id).expect(id);
            assert!(
                matches!(entry.wire, WireFormat::OpenAi(_)),
                "{id} should be OpenAI-wire, got {:?}",
                entry.wire
            );
        }
    }

    #[test]
    fn deepseek_is_openai_wire_without_a_reasoning_effort_knob() {
        // DeepSeek's platform is OpenAI-wire, so it lands as a row — but its
        // reasoner picks its own thinking budget. If a future edit flips
        // `supports_reasoning_effort` on, requests would carry a field DeepSeek
        // rejects, so pin it here.
        let entry = lookup("deepseek").expect("deepseek is registered");
        match entry.wire {
            WireFormat::OpenAi(cfg) => {
                assert_eq!(cfg.chat_url, "https://api.deepseek.com/v1/chat/completions");
                assert!(cfg.include_tools, "deepseek supports function calling");
                assert!(!cfg.supports_reasoning_effort);
                assert!(!cfg.include_cost_accounting, "priced from the table");
            }
            other => panic!("deepseek must be OpenAI-wire, got {other:?}"),
        }
        assert!(matches!(entry.models, ModelsHandler::OpenAiModels));
    }

    #[test]
    fn local_providers_have_no_key_source() {
        // ollama, mlx, lmstudio, and the subscription CLIs never
        // ask for a key — the old `provider_key` special-cased this
        // via a 2-arm match; the registry makes it a property.
        for id in [
            "ollama",
            "mlx",
            "lmstudio",
            "claude-code",
            "codex",
            "opencode",
            "omp",
        ] {
            let entry = lookup(id).expect(id);
            assert!(
                matches!(entry.key, KeySource::Local),
                "{id} should be KeySource::Local, got {:?}",
                entry.key
            );
        }
    }

    #[test]
    fn hosted_providers_carry_their_env_var() {
        // Each hosted entry declares its env. Mistral + xAI + the
        // rest no longer have to be remembered in `provider_env_name`.
        let expectations = [
            ("openai", Some("OPENAI_API_KEY"), None),
            ("anthropic", Some("ANTHROPIC_API_KEY"), None),
            ("mistral", Some("MISTRAL_API_KEY"), None),
            ("xai", Some("XAI_API_KEY"), Some("GROK_API_KEY")),
            ("deepseek", Some("DEEPSEEK_API_KEY"), None),
        ];
        for (id, env, env_legacy) in expectations {
            let entry = lookup(id).expect(id);
            match entry.key {
                KeySource::Hosted {
                    env: e,
                    env_legacy: l,
                    ..
                } => {
                    assert_eq!(e, env, "{id} env mismatch");
                    assert_eq!(l, env_legacy, "{id} env_legacy mismatch");
                }
                other => panic!("{id} should be Hosted, got {other:?}"),
            }
        }
    }

    #[test]
    fn subscription_predicate_matches_known_set() {
        // Every Delegate has a subscription row, and that row points back
        // at the same adapter — the registry never restates a CLI's facts.
        for d in crate::delegate::ALL {
            let id = d.id();
            assert!(is_subscription(id), "{id} should be subscription");
            let spec = lookup(id)
                .unwrap()
                .subscription
                .unwrap_or_else(|| panic!("{id} missing subscription spec"));
            assert_eq!(spec.delegate.id(), id, "{id}'s row names another adapter");
            assert_eq!(spec.cmd(), d.binary());
            assert_eq!(spec.label(), d.label());
            assert_eq!(
                ProviderRow::from_entry(lookup(id).unwrap()).label,
                d.label()
            );
        }
        for id in [
            "ollama",
            "mlx",
            "anthropic",
            "openai",
            "mistral",
            "xai",
            "deepseek",
            "openrouter",
            "lmstudio",
        ] {
            assert!(!is_subscription(id), "{id} must not be subscription");
        }
    }

    #[test]
    fn subscription_specs_have_cached_models_fn() {
        // `cached_models` is a fn pointer so it can run in a const
        // context (the entry is in a const slice). Catches a future
        // refactor that tries to inline the cache.
        for entry in PROVIDERS {
            if let Some(spec) = entry.subscription {
                // Calling the fn shouldn't panic — it just returns
                // None when no cache file exists, which is the
                // expected state in tests.
                let _ = (spec.cached_models)();
            }
        }
    }

    #[test]
    fn mlx_lists_its_downloads_not_the_server() {
        // mlx_lm.server reports only the model it loaded, so MLX lists the
        // Hugging Face cache — a property of the entry, not an id carve-out.
        let entry = lookup("mlx").expect("mlx");
        assert!(
            matches!(entry.models, ModelsHandler::HuggingFaceCache),
            "mlx models should come from the Hugging Face cache, got {:?}",
            entry.models
        );
    }

    #[test]
    fn llama_app_uses_external_openai_server_and_model_discovery() {
        let entry = lookup("llamaapp").expect("Llama app provider");
        assert!(matches!(entry.key, KeySource::Local));
        assert!(matches!(entry.models, ModelsHandler::OpenAiModels));
        assert!(!entry.is_local_server);
        assert_eq!(entry.default_model, Some("local-model"));
        match entry.wire {
            WireFormat::OpenAi(config) => {
                assert_eq!(config.chat_url, "http://127.0.0.1:9931/v1/chat/completions");
                assert_eq!(config.models_url, "http://127.0.0.1:9931/v1/models");
                assert!(config.include_tools && config.include_usage_in_stream);
            }
            _ => panic!("Llama app must use OpenAI wire"),
        }
    }

    #[test]
    fn lmstudio_lands_as_a_row_not_a_hunt() {
        // The whole point of the registry: one row, no edits to
        // 5+1 match statements. This test pins that LM Studio is
        // present and well-formed — if a future refactor accidentally
        // demotes it to "not wired", this catches it.
        let entry = lookup("lmstudio").expect("lmstudio must be in the registry");
        match entry.wire {
            WireFormat::OpenAi(cfg) => {
                assert!(
                    cfg.chat_url.contains("1234"),
                    "LM Studio default port is 1234"
                );
                assert!(
                    !cfg.include_usage_in_stream,
                    "LM Studio rejects stream_options"
                );
            }
            other => panic!("lmstudio must be OpenAI-wire, got {other:?}"),
        }
        assert!(matches!(entry.key, KeySource::Local));
    }

    #[test]
    fn reference_var_name_extracts_the_name() {
        // Both `${VAR}` and `$VAR` forms, whitespace-tolerant.
        assert_eq!(reference_var_name("${DEV_TOKEN}"), Some("DEV_TOKEN"));
        assert_eq!(reference_var_name("$DEV_TOKEN"), Some("DEV_TOKEN"));
        assert_eq!(reference_var_name("  ${ DEV_TOKEN } "), Some("DEV_TOKEN"));
        // A literal token (or empty) is not a reference.
        assert_eq!(reference_var_name("sk-abc123"), None);
        assert_eq!(reference_var_name("$"), None);
        assert_eq!(reference_var_name("${}"), None);
    }

    #[test]
    fn custom_env_var_name_slugifies_the_id() {
        // The env-var name is a user-facing contract — they type it to
        // supply a token without the keychain — so pin the mapping.
        assert_eq!(
            custom_env_var_name("custom:ontraak-prod"),
            "KLIDE_TOKEN_ONTRAAK_PROD"
        );
        assert_eq!(
            custom_env_var_name("custom:my.gateway 2"),
            "KLIDE_TOKEN_MY_GATEWAY_2"
        );
        // No `custom:` prefix is tolerated; trailing separators don't dangle.
        assert_eq!(custom_env_var_name("plain"), "KLIDE_TOKEN_PLAIN");
        assert_eq!(
            custom_env_var_name("custom:trailing-"),
            "KLIDE_TOKEN_TRAILING"
        );
    }

    #[test]
    fn provider_key_for_local_is_none_not_an_error() {
        // ollama / mlx / lmstudio have no key — provider_key returns
        // Ok(None), not Err. The old code had a 2-arm match that did
        // this; the registry makes it a property of the row.
        for id in [
            "ollama",
            "mlx",
            "lmstudio",
            "claude-code",
            "codex",
            "opencode",
            "omp",
        ] {
            let key = provider_key(id).unwrap_or_else(|e| panic!("{id}: {e}"));
            assert!(key.is_none(), "{id} should have no key, got {key:?}");
        }
    }

    #[test]
    fn provider_key_for_unknown_id_is_error() {
        let err = provider_key("nope").unwrap_err();
        assert!(err.contains("not wired"), "got: {err}");
    }

    #[test]
    fn key_status_for_local_is_none() {
        let status = key_status("ollama").expect("ollama is wired");
        assert!(!status.has_key);
        assert_eq!(status.source, "none");
    }

    #[test]
    fn key_status_for_custom_uses_env_var_only() {
        // Self-hosted endpoints never consult the keychain — status comes from
        // the `KLIDE_TOKEN_<SLUG>` env var (or a `${VAR}` reference), so no
        // keychain prompt is ever possible. Use a unique id per test to avoid
        // cross-test bleed under cargo's default parallel runner.
        let id = "custom:unit-test-env-only";
        let env_name = custom_env_var_name(id);
        std::env::remove_var(&env_name);

        let status = key_status(id).expect("custom ids always return a status");
        assert_eq!(status.source, "none");
        assert!(!status.has_key);

        std::env::set_var(&env_name, "test-token");
        let status = key_status(id).expect("custom ids always return a status");
        assert!(status.has_key);
        assert_eq!(status.source, "env");

        std::env::remove_var(&env_name);
    }

    #[test]
    fn custom_token_resolves_from_env_only() {
        // Self-hosted tokens come from the env (or a `${VAR}` reference),
        // never the keychain — so an unset env var yields `None` without any
        // keychain access, and a set one is returned verbatim.
        let id = "custom:unit-test-prefer-env";
        let env_name = custom_env_var_name(id);
        std::env::remove_var(&env_name);

        assert_eq!(custom_token(id, None), None);

        std::env::set_var(&env_name, "env-wins");
        assert_eq!(custom_token(id, None), Some("env-wins".to_string()));

        std::env::remove_var(&env_name);
    }

    #[test]
    fn a_reference_resolves_from_its_scope_with_no_folder_open() {
        // The regression: a key that lives only in the project's `.env` was
        // resolved through the UI-owned active workspace, so a run in flight
        // lost its key the moment the window had no folder open (a close, a
        // project switch, or the boot transient after a reload) and failed
        // with "did not resolve" while the `.env` sat there intact.
        let dir = std::env::temp_dir().join(format!(
            "klide-dotenv-scope-{}-{}",
            std::process::id(),
            line!()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        std::fs::write(dir.join(".env"), "KLIDE_SCOPED_TEST_KEY=\"from-project\"\n")
            .expect("write .env");

        assert!(
            ACTIVE_WORKSPACE.lock().unwrap().is_none(),
            "a test process has no folder open"
        );
        assert_eq!(resolve_reference("${KLIDE_SCOPED_TEST_KEY}", None), None);
        assert_eq!(
            resolve_reference("${KLIDE_SCOPED_TEST_KEY}", Some(dir.as_path())),
            Some("from-project".to_string()),
        );
        // The failure message names the files it read, not a bare "check
        // your .env" the user can't act on.
        assert!(reference_search_summary(Some(dir.as_path()))
            .contains(&dir.join(".env").display().to_string()));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
