// Provider streaming — the seam between "Klide wants a completion" and
// each provider's wire format. One trait, one shared HTTP/line loop, one
// adapter per wire (Ollama JSON-lines, OpenAI SSE, Anthropic SSE).
//
// New provider = one adapter, not another copy of the streaming
// infrastructure. `parse_line` takes a `&dyn Fn` sink (not a Tauri
// `Channel`) so the parsers stay unit-testable without a webview — the
// fixture tests at the bottom of this file pin each wire contract.

use crate::providers::{
    response_error, text_from_message, AiChatResponse, AiUsage, StreamChunk,
    ANTHROPIC_VERSION, OLLAMA_URL,
};
use std::sync::OnceLock;
use std::time::Duration;
use tauri::ipc::Channel;

// One shared HTTP client for every provider turn. A fresh client per turn paid
// a full DNS + TCP + TLS handshake each time and threw the connection pool
// away — noticeable hundreds of ms in an agent loop that makes dozens of
// sequential calls. `reqwest::Client` is an `Arc` internally; sharing it is the
// intended use.
fn shared_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| client_with_idle(STREAM_IDLE))
}

/// How long a provider may send nothing before the turn gives up on it.
/// Idle, not total: a reqwest `timeout` caps the whole request, streamed body
/// included, so a long answer was cut off at three minutes however steadily
/// it streamed ("error decoding response body"). A read timeout resets on
/// every chunk. Generous, because a local model loading, or a large prompt's
/// prefill, can be silent for minutes before the first token; OpenRouter
/// sends keep-alive comments while it waits, so only a dead stream trips it.
const STREAM_IDLE: Duration = Duration::from_secs(300);

fn client_with_idle(idle: Duration) -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .read_timeout(idle)
        .build()
        .unwrap_or_default()
}

/// A stream that broke after it started, said in words: a silent provider
/// is named as one, rather than as reqwest's "error decoding response body".
fn stream_error(provider: &str, idle: Duration, e: &reqwest::Error) -> String {
    if e.is_timeout() {
        format!("{provider} stopped sending — nothing for {} s. Try again.", idle.as_secs())
    } else {
        format!("{provider}'s stream broke: {e}")
    }
}

// ── Provider streaming trait + shared loop ──────────────────────────────

trait StreamingProvider {
    type ToolAccumulator: Default;

    fn name(&self) -> &str;

    fn build_request(&self, client: &reqwest::Client) -> Result<reqwest::RequestBuilder, String>;

    fn buffers_response(&self) -> bool {
        false
    }

    /// Parse one streamed line. Err means the provider reported a fatal
    /// mid-stream error (delivered over HTTP 200) — the whole request fails.
    /// `on_chunk` is a closure so unit tests can record chunks without
    /// spinning up a Tauri `Channel`.
    fn parse_line(
        &mut self,
        line: &str,
        content: &mut String,
        thinking: &mut String,
        tools: &mut Self::ToolAccumulator,
        on_chunk: &dyn Fn(StreamChunk),
    ) -> Result<(), String>;

    /// Takes `self` so adapters can attach usage stats accumulated while
    /// parsing the stream (final Ollama frame, OpenAI/Anthropic usage blocks).
    fn finalize_response(
        self,
        content: String,
        thinking: String,
        tools: Self::ToolAccumulator,
    ) -> AiChatResponse;
}

async fn stream_provider<S: StreamingProvider>(
    provider: S,
    on_chunk: &Channel<StreamChunk>,
) -> Result<AiChatResponse, String> {
    let client = shared_client();
    // Send with retry on transient throttling. A 429 (rate limit) or 503
    // (overloaded) arrives BEFORE any streamed bytes, so retrying the whole
    // request is safe — no chunks have been emitted yet. We honor the server's
    // own backoff hint (Retry-After header, or OpenAI's "try again in Xs"
    // body) and fall back to exponential backoff. The run only fails if the
    // throttling outlasts our retries.
    const MAX_RETRIES: u32 = 3;
    let mut attempt: u32 = 0;
    let res = loop {
        let request = provider.build_request(client)?;
        #[cfg(debug_assertions)]
        crate::agent::design_pilot::before_send(&request, provider.name()).await?;
        let res = request
            .send()
            .await
            .map_err(|e| format!("Unable to reach {}: {e}", provider.name()))?;
        let status = res.status();
        if status.is_success() {
            break res;
        }
        let transient = matches!(status.as_u16(), 429 | 503);
        let header_wait = retry_after_header(res.headers());
        // Reading the body consumes `res`; we need it for both the backoff
        // hint and the final error, so read it once here.
        let body = res.text().await.unwrap_or_default();
        if transient && attempt < MAX_RETRIES {
            let wait = header_wait
                .or_else(|| retry_after_from_body(&body))
                .unwrap_or_else(|| Duration::from_millis(500 * 2u64.pow(attempt)))
                .min(Duration::from_secs(30)); // never sleep absurdly long
            attempt += 1;
            tokio::time::sleep(wait).await;
            continue;
        }
        return Err(response_error(provider.name(), status, &body));
    };

    let mut content = String::new();
    let mut thinking = String::new();
    let mut tools = S::ToolAccumulator::default();
    // Buffer raw bytes and only decode complete lines: a multi-byte UTF-8
    // char can be split across network chunks, and decoding each chunk
    // separately would corrupt it into U+FFFD (and break the line's JSON).
    let mut buf: Vec<u8> = Vec::new();

    // Bridge the Tauri `Channel` (a one-shot sink) to the `&dyn Fn` sink the
    // trait expects. `send` returns a Result we deliberately swallow: a
    // dropped webview should fail the request, not the individual chunk.
    let send = |chunk: StreamChunk| {
        let _ = on_chunk.send(chunk);
    };

    let mut stream = res;
    let mut provider = provider;
    if provider.buffers_response() {
        let body = stream
            .json::<serde_json::Value>()
            .await
            .map_err(|e| format!("Invalid {} completion response: {e}", provider.name()))?;
        // The OpenAI parser accepts a full message as well as a streamed delta.
        provider.parse_line(&format!("data: {body}"), &mut content, &mut thinking, &mut tools, &send)?;
        return Ok(provider.finalize_response(content, thinking, tools));
    }
    let mut guard = RepetitionGuard::default();
    let mut looped = false;
    // Scan offset: a line spanning many chunks must not be re-scanned from
    // byte 0 on every chunk (that made the read O(n²) in the buffer).
    let mut scanned = 0usize;
    'read: while let Some(bytes) = stream.chunk().await.map_err(|e| stream_error(provider.name(), STREAM_IDLE, &e))? {
        buf.extend_from_slice(&bytes);
        while let Some(rel) = buf[scanned..].iter().position(|b| *b == b'\n') {
            let nl = scanned + rel;
            let line_bytes: Vec<u8> = buf.drain(..=nl).collect();
            scanned = 0;
            let line = String::from_utf8_lossy(&line_bytes);
            provider.parse_line(&line, &mut content, &mut thinking, &mut tools, &send)?;
            if guard.looping(&content, &thinking) {
                looped = true;
                break 'read;
            }
        }
        scanned = buf.len();
    }
    if looped {
        // Dropping the response closes the connection, which is what makes a
        // local server stop generating. Keep the text up to the loop's first
        // copy; the panel reconciles its streamed view against this return.
        drop(stream);
        for text in [&mut content, &mut thinking] {
            if let Some(cut) = repetition_cut(text) {
                text.truncate(cut);
            }
        }
        let mut response = provider.finalize_response(content, thinking, tools);
        response.stop_reason = Some("repetition".to_string());
        return Ok(response);
    }
    if buf.iter().any(|b| !b.is_ascii_whitespace()) {
        let line = String::from_utf8_lossy(&buf).to_string();
        provider.parse_line(&line, &mut content, &mut thinking, &mut tools, &send)?;
    }

    Ok(provider.finalize_response(content, thinking, tools))
}

/// Watches a streaming reply for a model stuck repeating itself — a small
/// local model can loop on one line until the window fills, minutes of
/// output nobody reads. Rechecks only every `CHECK_EVERY` new bytes.
#[derive(Default)]
struct RepetitionGuard {
    content_checked: usize,
    thinking_checked: usize,
}

impl RepetitionGuard {
    const CHECK_EVERY: usize = 256;

    fn looping(&mut self, content: &str, thinking: &str) -> bool {
        let mut looping = false;
        for (text, checked) in [(content, &mut self.content_checked), (thinking, &mut self.thinking_checked)] {
            if text.len() >= *checked + Self::CHECK_EVERY {
                *checked = text.len();
                looping |= repetition_cut(text).is_some();
            }
        }
        looping
    }
}

/// Where to cut a reply whose tail is one unit repeated: the byte after the
/// unit's first copy. A unit is up to `MAX_PERIOD` bytes (one line, a few
/// lines, or a phrase with no newline at all), and only a long run counts —
/// at least `MIN_RUN` bytes and `MIN_REPEATS` copies — so a table rule, a
/// run of closing braces or a short refrain never trips it. A whitespace-only
/// unit never does either.
fn repetition_cut(text: &str) -> Option<usize> {
    const MAX_PERIOD: usize = 400;
    const MIN_RUN: usize = 2000;
    const MIN_REPEATS: usize = 10;
    // A loop lives at the tail; analyzing only the last window keeps a long
    // looping reply from costing O(period × len) per check over the whole text.
    const TAIL_WINDOW: usize = 64 * 1024;
    let base = text.len().saturating_sub(TAIL_WINDOW);
    let s = &text.as_bytes()[base..];
    let len = s.len();
    for period in 1..=MAX_PERIOD {
        let need = MIN_RUN.max(period * MIN_REPEATS);
        if need > len {
            break;
        }
        if !(len - need + period..len).all(|i| s[i] == s[i - period]) {
            continue;
        }
        if s[len - period..].iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let mut start = len - need;
        while start > 0 && s[start - 1] == s[start - 1 + period] {
            start -= 1;
        }
        // The run can begin inside the text before the loop when that text
        // ends the way the unit does (`plan.\n` before `…main.rs.\n`), which
        // puts `start + period` mid-line. Finish the line rather than cut it.
        let mut cut = start + period;
        if s[cut - 1] != b'\n' {
            if let Some(nl) = s[cut..cut + period].iter().position(|b| *b == b'\n') {
                cut += nl + 1;
            }
        }
        while !text.is_char_boundary(base + cut) {
            cut += 1;
        }
        return Some(base + cut);
    }
    None
}

/// Parse a `Retry-After` response header. Per HTTP it's either a number of
/// seconds or an HTTP-date; we only handle the seconds form (what OpenAI /
/// Anthropic send), returning `None` for anything else so the caller falls
/// back to its own backoff.
fn retry_after_header(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    let raw = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    let secs: f64 = raw.trim().parse().ok()?;
    (secs.is_finite() && secs >= 0.0).then(|| Duration::from_millis((secs * 1000.0) as u64))
}

/// Pull a backoff hint out of OpenAI's error body, which phrases it as
/// "Please try again in 3.353s" (or "…in 412ms"). Best-effort: returns `None`
/// if the phrase isn't found, so the caller uses exponential backoff instead.
fn retry_after_from_body(body: &str) -> Option<Duration> {
    let rest = body.split("try again in ").nth(1)?;
    // The number (digits + decimal point) then the unit letters right after it,
    // parsed separately so a trailing sentence period can't contaminate either.
    let num: String = rest
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    let unit: String = rest[num.len()..]
        .chars()
        .take_while(|c| c.is_ascii_alphabetic())
        .collect();
    let value: f64 = num.parse().ok()?;
    match unit.as_str() {
        "ms" => Some(Duration::from_millis(value as u64)),
        "s" => Some(Duration::from_millis((value * 1000.0) as u64)),
        _ => None,
    }
}

// ── Ollama adapter ──

// Ollama's native `/api/chat` takes images as a message-level `images` array of
// RAW base64 (no `data:` prefix). Rewrite any data-URI images the harness
// attached into that shape; messages without images pass through untouched.
// It also wants a tool call's `arguments` as an object, where the harness's
// history carries the OpenAI wire's JSON string.
fn normalize_ollama_messages(messages: &[serde_json::Value]) -> Vec<serde_json::Value> {
    messages
        .iter()
        .map(|m| {
            let mut m = m.clone();
            if m["role"] == "tool" {
                if let Some(name) = m.get("name").cloned() {
                    m["tool_name"] = name;
                }
                if let Some(object) = m.as_object_mut() {
                    object.remove("name");
                    object.remove("tool_call_id");
                }
            }
            if let Some(calls) = m.get_mut("tool_calls").and_then(|v| v.as_array_mut()) {
                for call in calls {
                    let arguments = &mut call["function"]["arguments"];
                    if let Some(parsed) = arguments.as_str().and_then(|a| serde_json::from_str::<serde_json::Value>(a).ok()) {
                        *arguments = parsed;
                    }
                }
            }
            if let Some(imgs) = m.get("images").and_then(|v| v.as_array()) {
                let stripped: Vec<serde_json::Value> = imgs
                    .iter()
                    .filter_map(|i| {
                        let uri = i.as_str()?;
                        let b64 = uri.split_once(";base64,").map(|(_, d)| d).unwrap_or(uri);
                        Some(serde_json::Value::String(b64.to_string()))
                    })
                    .collect();
                m["images"] = serde_json::Value::Array(stripped);
            }
            m
        })
        .collect()
}

struct OllamaAdapter {
    model: String,
    messages: Vec<serde_json::Value>,
    tools: Option<Vec<serde_json::Value>>,
    /// Context window (num_ctx) to request. `None` falls back to a generous
    /// default; the caller normally resolves the model's real trained window
    /// (or a user override) and passes it here.
    num_ctx: Option<usize>,
    /// Reply budget for Ollama (`num_predict`). `None` keeps Ollama's default.
    num_predict: Option<usize>,
    /// Ollama's documented thinking control is boolean. Klide stores richer
    /// labels for future providers; for Ollama, explicit non-off levels map to
    /// `think: true`, `off` maps to `false`, and Auto omits the field.
    think: Option<bool>,
    usage: AiUsage,
    /// Ollama's `done_reason` from the final frame: `"stop"` (finished) or
    /// `"length"` (cut off at num_ctx). Surfaced so the harness can flag a
    /// truncated answer.
    stop_reason: Option<String>,
}

impl StreamingProvider for OllamaAdapter {
    type ToolAccumulator = Vec<serde_json::Value>;

    fn name(&self) -> &str {
        "Ollama"
    }

    fn build_request(&self, client: &reqwest::Client) -> Result<reqwest::RequestBuilder, String> {
        let mut body = serde_json::json!({
            "model": self.model,
            "messages": normalize_ollama_messages(&self.messages),
            "stream": true,
            // Ollama defaults num_ctx to 4096 regardless of what the model can
            // actually handle. Agent turns (system prompt + tool schemas + a
            // few messages) blow past that instantly, and Ollama then returns
            // a 400 "exceeds the available context size" error. The caller
            // resolves each model's real trained window (or a user override)
            // and passes it as `num_ctx`; we fall back to a generous default
            // when it's absent. Ollama clamps to the model's trained max, so
            // an over-large value is safe.
            "options": { "num_ctx": self.num_ctx.unwrap_or(32768) },
        });
        if let Some(num_predict) = self.num_predict {
            body["options"]["num_predict"] = serde_json::json!(num_predict);
        }
        if let Some(think) = self.think {
            body["think"] = serde_json::json!(think);
        }
        if let Some(tools) = &self.tools {
            body["tools"] = serde_json::Value::Array(tools.clone());
        }
        Ok(client.post(format!("{OLLAMA_URL}/api/chat")).json(&body))
    }

    fn parse_line(
        &mut self,
        line: &str,
        content: &mut String,
        thinking: &mut String,
        tools: &mut Self::ToolAccumulator,
        on_chunk: &dyn Fn(StreamChunk),
    ) -> Result<(), String> {
        let line = line.trim();
        if line.is_empty() {
            return Ok(());
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            return Ok(());
        };
        if let Some(error) = value.get("error").and_then(|v| v.as_str()) {
            return Err(format!("Ollama error: {error}"));
        }
        let Some(message) = value.get("message") else {
            return Ok(());
        };
        let c = message
            .get("content")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        let t = message
            .get("thinking")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        if !c.is_empty() || !t.is_empty() {
            content.push_str(c);
            thinking.push_str(t);
            on_chunk(StreamChunk {
                usage: None,
                content: c.to_string(),
                thinking: t.to_string(),
                observed: None,
                title: None,
            });
        }
        if let Some(calls) = message.get("tool_calls").and_then(|v| v.as_array()) {
            tools.extend(calls.iter().cloned());
        }
        // The final frame (done: true) carries the real token accounting.
        // Durations are nanoseconds on the wire.
        if value.get("done").and_then(|v| v.as_bool()) == Some(true) {
            let count = |k: &str| value.get(k).and_then(|v| v.as_u64());
            self.usage = AiUsage {
                prompt_tokens: count("prompt_eval_count"),
                completion_tokens: count("eval_count"),
                eval_duration_ms: count("eval_duration").map(|ns| ns / 1_000_000),
                prompt_eval_duration_ms: count("prompt_eval_duration").map(|ns| ns / 1_000_000),
                // Local models are free — no billed cost to report.
                cost_usd: None,
                // The window this request ran in — what `build_request` sent.
                context_window: self.num_ctx.map(|n| n as u64),
                context_tokens: None,
                cache_read_tokens: count("prompt_eval_cached_count"),
                cache_write_tokens: None,
                cache_write_long_tokens: None,
            };
            self.stop_reason = value
                .get("done_reason")
                .and_then(|v| v.as_str())
                .map(str::to_string);
        }
        Ok(())
    }

    fn finalize_response(
        self,
        content: String,
        thinking: String,
        tools: Self::ToolAccumulator,
    ) -> AiChatResponse {
        AiChatResponse {
            content,
            thinking: if thinking.is_empty() {
                None
            } else {
                Some(thinking)
            },
            tool_calls: tools,
            usage: if self.usage.is_empty() {
                None
            } else {
                Some(self.usage)
            },
            stop_reason: self.stop_reason,
            answered_model: None,
        }
    }
}

/// The flat working window `working_num_ctx` starts from. Below this we don't
/// bother shrinking — the saving isn't worth the reloads/truncation. The
/// renderer predicts the same number before a turn has reported one
/// (`WORKING_WINDOW_DEFAULT` in src/components/ai/contextWindow.ts);
/// `frontend_working_window_default_matches` keeps the two equal.
pub(crate) const WORKING_DEFAULT: usize = 32_768;

/// A comfortable, flat working window for num_ctx.
///
/// Background: Ollama allocates the KV cache at model-load time, sized to
/// num_ctx — real RAM, reserved up front. We *used* to ramp num_ctx up from a
/// tiny tier per conversation to keep that cache small. But measurements on an
/// 8B model showed the cache is cheap (32k ≈ +0.5 GB over weights, 128k ≈
/// +1.8 GB) — the memory floor is the model weights, not the cache. Ramping
/// saved ~1 GB while causing two real problems: long answers were *truncated*
/// when a too-small cache filled mid-generation, and every conversation that
/// crossed a tier forced a model reload.
///
/// So instead: default to a roomy 32k working window (proven safe on a 17 GB
/// Mac), grow past it only for genuinely large conversations, and cap at the
/// model's real trained window (`ceiling`, which a user override also sets to
/// dial memory up or down). The result loads once and never truncates a normal
/// answer.
fn working_num_ctx(
    messages: &[serde_json::Value],
    tools: Option<&Vec<serde_json::Value>>,
    ceiling: usize,
) -> usize {
    // ~4 chars per token is the usual rough estimate. Count BOTH the messages
    // and the tool schemas — the schemas are sent separately from `messages`
    // but still occupy the prompt. Omitting them under-sizes the window, Ollama
    // truncates, the tool defs fall off the end, and the model "loses" its
    // tools and starts hallucinating its own call protocol.
    let msg_chars: usize = messages
        .iter()
        .filter_map(|m| m.get("content").and_then(|c| c.as_str()))
        .map(|s| s.len())
        .sum();
    let tool_chars: usize = tools
        .map(|t| t.iter().map(|s| s.to_string().len()).sum())
        .unwrap_or(0);
    let needed = (msg_chars + tool_chars) / 4 + 4096; // + response headroom
                                                      // At least the comfortable default; grow to fit a large conversation;
                                                      // never exceed the model's real window.
    needed.max(WORKING_DEFAULT).min(ceiling).max(1024)
}

fn reflection_level_to_ollama_think(level: Option<&str>) -> Option<bool> {
    match level.map(str::trim).filter(|s| !s.is_empty()) {
        None => None,
        Some("auto") => None,
        Some("minimal" | "low" | "medium" | "high" | "xhigh") => Some(true),
        // Legacy values from older Klide builds.
        Some("off") => Some(false),
        Some("max") => Some(true),
        // Unknown future labels should be inert rather than surprising users.
        Some(_) => None,
    }
}

pub(crate) fn reflection_level_to_openai_effort(level: Option<&str>) -> Option<String> {
    match level.map(str::trim).filter(|s| !s.is_empty()) {
        None => None,
        Some("auto" | "off") => None,
        Some("minimal") => Some("minimal".to_string()),
        Some("low") => Some("low".to_string()),
        Some("medium") => Some("medium".to_string()),
        Some("high") => Some("high".to_string()),
        Some("xhigh") => Some("xhigh".to_string()),
        // Legacy value from older Klide builds.
        Some("max") => Some("xhigh".to_string()),
        Some(_) => None,
    }
}

/// How a turn asks Claude to think. Two generations of the API: models from
/// Opus/Sonnet 4.6 on take adaptive thinking steered by an effort level — a
/// fixed `budget_tokens` is refused outright from Opus 4.7 and Sonnet 5 on
/// (measured: Sonnet 5.5 answers 400 "thinking.type.enabled is not
/// supported") — and the older models take only a token budget.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum AnthropicThinking {
    /// No `thinking` field: the model's own default.
    Default,
    Budget(usize),
    /// `effort` rides in `output_config`; `summarized` asks for readable
    /// thinking where the model's default is to omit it, so the panel's
    /// thinking stream is not a silent pause.
    Adaptive { effort: Option<String>, summarized: bool },
}

/// `(major, minor)` of a Claude model id: `claude-opus-5-5` → (5, 5),
/// `claude-sonnet-4-20250514` → (4, 0) (a date is not a minor version).
fn claude_version(model: &str) -> Option<(u32, u32)> {
    let m = model.trim().to_ascii_lowercase();
    let rest = ["claude-opus-", "claude-sonnet-", "claude-haiku-", "claude-fable-", "claude-mythos-"]
        .iter()
        .find_map(|family| m.strip_prefix(family))?;
    let mut parts = rest.split('-');
    let major: u32 = parts.next()?.parse().ok()?;
    let minor = parts
        .next()
        .filter(|p| p.len() <= 2)
        .and_then(|p| p.parse().ok())
        .unwrap_or(0);
    Some((major, minor))
}

/// The thinking request for a model at the reflection level the user picked.
pub(crate) fn anthropic_thinking(model: &str, level: Option<&str>) -> AnthropicThinking {
    let level = level.map(str::trim).filter(|s| !s.is_empty());
    let adaptive = match claude_version(model) {
        Some(version) => version >= (4, 6),
        // An id we can't read (an alias, a future family) is current, not legacy.
        None => !model.trim().to_ascii_lowercase().starts_with("claude-3"),
    };
    if !adaptive {
        return reflection_level_to_anthropic_budget(level).map_or(AnthropicThinking::Default, AnthropicThinking::Budget);
    }
    let effort = match level {
        None | Some("auto" | "off") => return AnthropicThinking::Default,
        Some("minimal") => "low",
        Some(other @ ("low" | "medium" | "high" | "xhigh" | "max")) => other,
        Some(_) => return AnthropicThinking::Default,
    };
    AnthropicThinking::Adaptive {
        effort: Some(effort.to_string()),
        // 4.6 summarizes by default; from 4.7 on the default is omitted.
        summarized: claude_version(model).is_none_or(|v| v >= (4, 7)),
    }
}

fn reflection_level_to_anthropic_budget(level: Option<&str>) -> Option<usize> {
    match level.map(str::trim).filter(|s| !s.is_empty()) {
        None => None,
        Some("auto" | "off") => None,
        Some("minimal") => Some(1024),
        Some("low") => Some(2048),
        Some("medium") => Some(4096),
        Some("high") => Some(8192),
        Some("xhigh") => Some(16_384),
        // Legacy value from older Klide builds.
        Some("max") => Some(16_384),
        Some(_) => None,
    }
}

pub(crate) async fn ollama_chat(
    model: String,
    messages: Vec<serde_json::Value>,
    tools: Option<Vec<serde_json::Value>>,
    num_ctx: Option<usize>,
    num_predict: Option<usize>,
    reflection_level: Option<String>,
    on_chunk: &Channel<StreamChunk>,
) -> Result<AiChatResponse, String> {
    let ceiling = num_ctx.unwrap_or(32768);
    let sized = working_num_ctx(&messages, tools.as_ref(), ceiling);
    let think = reflection_level_to_ollama_think(reflection_level.as_deref());
    let adapter = OllamaAdapter {
        model,
        messages,
        tools,
        num_ctx: Some(sized),
        num_predict,
        think,
        usage: AiUsage::default(),
        stop_reason: None,
    };
    stream_provider(adapter, on_chunk).await
}

// ── OpenAI-compatible adapter ──

#[derive(Default)]
struct OpenAiToolAcc {
    id: String,
    name: String,
    args: String,
}

fn accumulate_openai_tool_calls(calls: &[serde_json::Value], tools: &mut Vec<OpenAiToolAcc>) {
    for (fallback_index, call) in calls.iter().enumerate() {
        let index = call
            .get("index")
            .and_then(|v| v.as_u64())
            .map(|v| v as usize)
            .unwrap_or(fallback_index);
        while tools.len() <= index {
            tools.push(OpenAiToolAcc::default());
        }
        let acc = &mut tools[index];
        if let Some(id) = call.get("id").and_then(|v| v.as_str()) {
            acc.id = id.to_string();
        }
        if let Some(function) = call.get("function") {
            if let Some(name) = function.get("name").and_then(|v| v.as_str()) {
                acc.name.push_str(name);
            }
            if let Some(args) = function.get("arguments") {
                if let Some(args) = args.as_str() {
                    acc.args.push_str(args);
                } else {
                    acc.args.push_str(&args.to_string());
                }
            }
        }
    }
}

struct OpenAiAdapter {
    /// Provider id, used for error messages (`"openai error: …"`). Owned
    /// because custom self-hosted providers have a runtime id.
    provider: String,
    /// The chat-completions endpoint. Owned because it comes from either
    /// the static registry (a `&'static str`, copied in) or a custom
    /// self-hosted provider (a runtime `String`).
    chat_url: String,
    /// Whether to include `tools` in the request body. MLX's local
    /// server doesn't honour them the same way; everyone else does.
    /// Comes from `OpenAiConfig::include_tools` in the registry.
    include_tools: bool,
    /// Whether to set `stream_options.include_usage`. The hosted OpenAI
    /// family honours it; local proxies may reject the field, so we
    /// leave it off there. Comes from `OpenAiConfig::include_usage_in_stream`.
    include_usage_in_stream: bool,
    /// Whether to request explicit cost accounting (`usage.include` +
    /// `stream_options.include_usage`). From `OpenAiConfig::include_cost_accounting`.
    include_cost_accounting: bool,
    /// Whether to send Klide app-attribution headers. From
    /// `OpenAiConfig::send_attribution`.
    send_attribution: bool,
    /// The header the key travels in, when it is not `Authorization: Bearer`
    /// (Cloudflare AI Gateway's `cf-aig-authorization`). From
    /// `OpenAiConfig::auth_header`.
    auth_header: Option<&'static str>,
    model: String,
    /// OpenRouter's router only: restrict its choice to these models.
    allowed_models: Vec<String>,
    messages: Vec<serde_json::Value>,
    tools: Option<Vec<serde_json::Value>>,
    key: Option<String>,
    reasoning_effort: Option<String>,
    max_output_tokens: Option<usize>,
    cache: OpenAiCache,
    usage: AiUsage,
    /// The `model` the stream named — OpenRouter's router puts its choice
    /// on every chunk.
    answered_model: Option<String>,
    stop_reason: Option<String>,
}

/// What an OpenAI-wire request does for the provider's prompt cache. Most of
/// these caches are automatic prefix matches that need nothing but a prompt
/// whose opening bytes don't change; two want a hint.
#[derive(Clone, Debug, Default)]
pub(crate) struct OpenAiCache {
    /// OpenAI's `prompt_cache_key`: requests that share one land on the same
    /// cache shard, so a conversation keeps hitting its own prefix. The
    /// conversation's Run id; only sent to OpenAI itself.
    pub(crate) key: Option<String>,
    /// Mark explicit breakpoints (`cache_control` on content parts), for an
    /// aggregator passing the request to a model whose cache is opt-in —
    /// Claude or Gemini through OpenRouter.
    pub(crate) breakpoints: bool,
    /// The header that keeps a conversation's requests on one upstream, so they
    /// meet the cache the last one filled, and the id it carries (the
    /// conversation's Run id). Two aggregators read one:
    /// - OpenCode Go's `x-opencode-session`, which it refuses to do without; it
    ///   also asks for Klide's own user agent.
    /// - OpenRouter's `x-session-id`. Left out, OpenRouter pins an upstream only
    ///   after it has seen a cache hit, so the first requests of a conversation
    ///   can each land on a different one and pay for the whole prompt again.
    pub(crate) session: Option<(&'static str, String)>,
}

/// OpenRouter's sticky-routing header, and the longest id it takes.
const OPENROUTER_SESSION: &str = "x-session-id";
const OPENROUTER_SESSION_MAX: usize = 256;

impl OpenAiCache {
    /// The hints a provider/model pair takes. Everything else gets the
    /// automatic cache and no extra fields: a strict endpoint may refuse a
    /// field it does not know, and a failed turn costs more than a cold cache.
    pub(crate) fn for_turn(provider: &str, model: &str, run_id: Option<&str>) -> Self {
        let model = model.to_ascii_lowercase();
        Self {
            key: (provider == "openai").then(|| run_id.map(str::to_string)).flatten(),
            breakpoints: provider == "openrouter"
                && (model.starts_with("anthropic/") || model.starts_with("google/gemini")),
            session: match provider {
                crate::providers::OPENCODE_GO => {
                    Some((crate::providers::OPENCODE_GO_SESSION, crate::providers::opencode_go_session(run_id)))
                }
                // A one-off call has no conversation to keep together, and an id
                // the header can't carry costs a cold cache, not the turn.
                "openrouter" => run_id
                    .filter(|id| !id.is_empty() && id.len() <= OPENROUTER_SESSION_MAX && id.bytes().all(|b| b.is_ascii_graphic()))
                    .map(|id| (OPENROUTER_SESSION, id.to_string())),
                _ => None,
            },
        }
    }
}

/// OpenRouter's breakpoints, in Anthropic's shape on content parts: the end
/// of the system prompt, and the newest text part. A message with string
/// content becomes one text part so it can carry the marker.
fn mark_openai_breakpoints(messages: &mut [serde_json::Value]) {
    let mark = |message: &mut serde_json::Value| {
        if let Some(text) = message["content"].as_str().map(str::to_string) {
            if text.is_empty() {
                return false;
            }
            message["content"] = serde_json::json!([{ "type": "text", "text": text }]);
        }
        let Some(part) = message["content"]
            .as_array_mut()
            .and_then(|parts| parts.iter_mut().rev().find(|p| p["type"] == "text"))
        else {
            return false;
        };
        part["cache_control"] = serde_json::json!({ "type": "ephemeral" });
        true
    };
    if let Some(first) = messages.first_mut().filter(|m| m["role"] == "system") {
        mark(first);
    }
    // The newest user or tool turn: what the next request reads up to.
    if let Some(last) = messages
        .iter_mut()
        .skip(1)
        .rev()
        .find(|m| m["role"] == "user" || m["role"] == "tool")
    {
        mark(last);
    }
}

impl StreamingProvider for OpenAiAdapter {
    type ToolAccumulator = Vec<OpenAiToolAcc>;

    fn name(&self) -> &str {
        &self.provider
    }

    fn buffers_response(&self) -> bool {
        // MLX-VLM can reject LFM3 tool calls when the final arguments differ
        // from the partial arguments it already sent to the client.
        self.provider == "mlx"
            && self.model.to_ascii_lowercase().contains("lfm3")
            && self.include_tools
            && self.tools.as_ref().is_some_and(|tools| !tools.is_empty())
    }

    fn build_request(&self, client: &reqwest::Client) -> Result<reqwest::RequestBuilder, String> {
        let mut body = openai_chat_body(
            &self.model,
            self.messages.clone(),
            self.tools.clone(),
            self.include_tools,
        );
        if self.buffers_response() {
            body["stream"] = serde_json::Value::Bool(false);
        }
        if let Some(effort) = &self.reasoning_effort {
            body["reasoning_effort"] = serde_json::Value::String(effort.clone());
        }
        if let Some(limit) = self.max_output_tokens {
            // OpenAI reasoning models use the replacement field; custom and
            // other compatible endpoints keep the ordinary max_tokens wire.
            let field = if self.provider == "openai" || self.provider == "azure" {
                "max_completion_tokens"
            } else { "max_tokens" };
            body[field] = serde_json::json!(limit.max(1));
        }
        if let Some(key) = &self.cache.key {
            body["prompt_cache_key"] = serde_json::Value::String(key.clone());
        }
        if !self.allowed_models.is_empty() {
            body["plugins"] = serde_json::json!([{ "id": "auto-router", "allowed_models": self.allowed_models }]);
        }
        if self.cache.breakpoints {
            if let Some(messages) = body["messages"].as_array_mut() {
                mark_openai_breakpoints(messages);
            }
        }
        if self.include_usage_in_stream {
            body["stream_options"] = serde_json::json!({ "include_usage": true });
        }
        // OpenRouter only attaches the real charged `usage.cost` when usage
        // accounting is explicitly requested. Without this it returns token
        // counts but no cost, and we silently fall back to a price-table
        // estimate that doesn't match what OpenRouter actually bills (markup,
        // prompt caching, BYOK). Asking for it makes cost ground-truth again.
        // `stream_options.include_usage` also ensures the cost-bearing usage
        // block arrives on the final streamed chunk.
        if self.include_cost_accounting {
            body["usage"] = serde_json::json!({ "include": true });
            body["stream_options"] = serde_json::json!({ "include_usage": true });
        }
        let mut req = client.post(&self.chat_url).json(&body);
        if let Some(key) = &self.key {
            req = match self.auth_header {
                Some(header) => req.header(header, format!("Bearer {key}")),
                None => req.bearer_auth(key),
            };
        }
        // App-attribution headers — they identify Klide on the provider's
        // activity dashboard and public usage rankings (OpenRouter). Harmless
        // for other OpenAI-wire providers (they ignore unknown headers), but
        // scoped via the flag to keep requests to other endpoints byte-for-byte
        // unchanged.
        if self.send_attribution {
            req = req
                .header("HTTP-Referer", "https://github.com/pierreprudh/KLIDE")
                .header("X-Title", "Klide");
        }
        if self.provider == crate::providers::OPENCODE_GO {
            req = req.header(reqwest::header::USER_AGENT, crate::providers::KLIDE_AGENT);
        }
        if let Some((header, id)) = &self.cache.session {
            req = req.header(*header, id);
        }
        Ok(req)
    }

    fn parse_line(
        &mut self,
        line: &str,
        content: &mut String,
        thinking: &mut String,
        tools: &mut Self::ToolAccumulator,
        on_chunk: &dyn Fn(StreamChunk),
    ) -> Result<(), String> {
        let Some(data) = line.trim().strip_prefix("data:") else {
            return Ok(());
        };
        let data = data.trim();
        if data.is_empty() || data == "[DONE]" {
            return Ok(());
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(data) else {
            return Ok(());
        };
        if self.answered_model.is_none() {
            self.answered_model = value.get("model").and_then(|m| m.as_str()).map(str::to_string);
        }
        if let Some(error) = value.get("error") {
            let message = error
                .get("message")
                .and_then(|v| v.as_str())
                // MLX-VLM also sends stream errors as a JSON string.
                .or_else(|| error.as_str())
                .unwrap_or("stream error");
            // An aggregator puts the upstream's status on the error; keep it,
            // so a broken upstream reads apart from a refused request.
            return Err(match error.get("code").and_then(|code| code.as_u64()) {
                Some(code) if code >= 500 => format!("{} error: {message} (HTTP {code})", self.provider),
                _ => format!("{} error: {message}", self.provider),
            });
        }
        // Usage arrives on the final chunk (or a trailing choices-less chunk
        // when stream_options.include_usage is set). Parse it wherever it
        // appears — OpenRouter and Mistral attach it without being asked.
        if let Some(usage) = value.get("usage").filter(|u| u.is_object()) {
            let count = |k: &str| usage.get(k).and_then(|v| v.as_u64());
            if count("prompt_tokens").is_some() || count("completion_tokens").is_some() {
                // The cached share is already inside `prompt_tokens` on this
                // wire. OpenAI, xAI and OpenRouter report it in the details;
                // DeepSeek beside the total. OpenRouter also counts what an
                // opt-in cache wrote.
                let details = usage.get("prompt_tokens_details");
                let detail = |k: &str| details.and_then(|d| d.get(k)).and_then(|v| v.as_u64());
                self.usage = AiUsage {
                    prompt_tokens: count("prompt_tokens"),
                    completion_tokens: count("completion_tokens"),
                    eval_duration_ms: None,
                    prompt_eval_duration_ms: None,
                    // OpenRouter reports the real charged cost here; other
                    // OpenAI-wire providers omit it (priced from the table).
                    cost_usd: usage.get("cost").and_then(|v| v.as_f64()),
                    // A hosted window is the model's, not the request's.
                    context_window: None,
                    context_tokens: None,
                    cache_read_tokens: detail("cached_tokens").or_else(|| count("prompt_cache_hit_tokens")),
                    cache_write_tokens: detail("cache_write_tokens"),
                    cache_write_long_tokens: None,
                };
            }
        }
        let Some(choice) = value
            .get("choices")
            .and_then(|c| c.as_array())
            .and_then(|c| c.first())
        else {
            return Ok(());
        };
        if let Some(reason) = choice.get("finish_reason").and_then(|v| v.as_str()) {
            self.stop_reason = Some(reason.to_string());
        }
        let Some(delta) = choice.get("delta").or_else(|| choice.get("message")) else {
            return Ok(());
        };
        if let Some(c) = delta.get("content").and_then(|v| v.as_str()) {
            if !c.is_empty() {
                content.push_str(c);
                on_chunk(StreamChunk {
                    usage: None,
                    content: c.to_string(),
                    thinking: String::new(),
                    observed: None,
                    title: None,
                });
            }
        }
        // Reasoning models stream their chain-of-thought in a separate field,
        // not in `content`: `reasoning_content` (DeepSeek, vLLM, Ollama's
        // reasoning models) or `reasoning` (OpenRouter). Surface it on the
        // thinking channel so it streams live, just like Anthropic/Ollama.
        if let Some(r) = delta
            .get("reasoning_content")
            .or_else(|| delta.get("reasoning"))
            .and_then(|v| v.as_str())
        {
            if !r.is_empty() {
                thinking.push_str(r);
                on_chunk(StreamChunk {
                    usage: None,
                    content: String::new(),
                    thinking: r.to_string(),
                    observed: None,
                    title: None,
                });
            }
        }
        if let Some(calls) = delta.get("tool_calls").and_then(|v| v.as_array()) {
            accumulate_openai_tool_calls(calls, tools);
        }
        Ok(())
    }

    fn finalize_response(
        self,
        content: String,
        reasoning: String,
        tools: Self::ToolAccumulator,
    ) -> AiChatResponse {
        // Two thinking sources: reasoning deltas streamed into a separate
        // field (`reasoning`), and inline `<think>…</think>` tags some models
        // emit inside `content`. Combine both.
        let (content, tag_thinking) = split_thinking_tags(&content);
        let mut thinking = reasoning;
        if !tag_thinking.trim().is_empty() {
            if !thinking.is_empty() {
                thinking.push('\n');
            }
            thinking.push_str(&tag_thinking);
        }
        let tool_calls: Vec<serde_json::Value> = tools
            .into_iter()
            .filter(|t| !t.name.is_empty())
            .filter(|t| self.stop_reason.as_deref() != Some("length")
                || serde_json::from_str::<serde_json::Value>(&t.args).is_ok_and(|v| v.is_object()))
            .map(|t| {
                serde_json::json!({
                    "id": t.id, "type": "function",
                    "function": { "name": t.name, "arguments": t.args },
                })
            })
            .collect();
        AiChatResponse {
            content,
            thinking: if thinking.trim().is_empty() {
                None
            } else {
                Some(thinking)
            },
            tool_calls,
            usage: if self.usage.is_empty() {
                None
            } else {
                Some(self.usage)
            },
            stop_reason: self.stop_reason,
            answered_model: self.answered_model.filter(|m| *m != self.model),
        }
    }
}

pub(crate) fn openai_chat_body(
    model: &str,
    messages: Vec<serde_json::Value>,
    tools: Option<Vec<serde_json::Value>>,
    include_tools: bool,
) -> serde_json::Value {
    let mut body = serde_json::json!({
        "model": model,
        "messages": normalize_openai_messages(messages),
        "stream": true,
    });
    if include_tools {
        if let Some(tools) = tools {
            if !tools.is_empty() {
                body["tools"] = serde_json::Value::Array(tools);
                body["tool_choice"] = serde_json::json!("auto");
            }
        }
    }
    body
}

pub(crate) fn split_thinking_tags(raw: &str) -> (String, String) {
    const OPEN: &str = "<think>";
    const CLOSE: &str = "</think>";
    let mut thinking = String::new();
    let mut content = String::new();
    let mut rest = raw;
    loop {
        let Some(open) = rest.find(OPEN) else {
            content.push_str(rest);
            break;
        };
        content.push_str(&rest[..open]);
        let after_open = &rest[open + OPEN.len()..];
        let Some(close) = after_open.find(CLOSE) else {
            thinking.push_str(after_open);
            break;
        };
        thinking.push_str(&after_open[..close]);
        rest = &after_open[close + CLOSE.len()..];
    }
    (content.trim_start().to_string(), thinking)
}

/// Stream a chat completion over the OpenAI wire. The endpoint, the two
/// policy flags, and the (optional) bearer key are all resolved by the
/// caller (`ai_chat`) — from the static registry for built-in providers,
/// or from the custom-provider store for self-hosted ones. The adapter
/// itself stays oblivious to where the config came from.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn openai_compatible_chat(
    provider: String,
    chat_url: String,
    include_tools: bool,
    include_usage_in_stream: bool,
    include_cost_accounting: bool,
    send_attribution: bool,
    auth_header: Option<&'static str>,
    key: Option<String>,
    reasoning_effort: Option<String>,
    max_output_tokens: Option<usize>,
    cache: OpenAiCache,
    model: String,
    allowed_models: Vec<String>,
    messages: Vec<serde_json::Value>,
    tools: Option<Vec<serde_json::Value>>,
    on_chunk: &Channel<StreamChunk>,
) -> Result<AiChatResponse, String> {
    let adapter = OpenAiAdapter {
        stop_reason: None,
        provider,
        chat_url,
        include_tools,
        include_usage_in_stream,
        include_cost_accounting,
        send_attribution,
        auth_header,
        model,
        messages,
        tools,
        key,
        reasoning_effort,
        max_output_tokens,
        cache,
        usage: AiUsage::default(),
        allowed_models,
        answered_model: None,
    };
    stream_provider(adapter, on_chunk).await
}

fn normalize_openai_messages(messages: Vec<serde_json::Value>) -> Vec<serde_json::Value> {
    messages
        .into_iter()
        .map(|mut message| {
            if let Some(calls) = message
                .get_mut("tool_calls")
                .and_then(|calls| calls.as_array_mut())
            {
                for call in calls {
                    if let Some(arguments) = call
                        .get_mut("function")
                        .and_then(|function| function.get_mut("arguments"))
                    {
                        // OpenAI wants `arguments` as a JSON-encoded string.
                        // Some models (esp. local ones over Ollama's OpenAI
                        // shim) emit a raw object, or stream truncated/invalid
                        // JSON — Ollama then 400s on the echo with "can't find
                        // closing '}'". Normalise to a string AND guarantee it
                        // parses, falling back to "{}" when the model produced
                        // junk, so one bad tool call can't kill the whole run.
                        let as_string = if let Some(s) = arguments.as_str() {
                            s.to_string()
                        } else {
                            arguments.to_string()
                        };
                        let valid = serde_json::from_str::<serde_json::Value>(&as_string).is_ok();
                        *arguments = serde_json::Value::String(if valid {
                            as_string
                        } else {
                            "{}".to_string()
                        });
                    }
                }
            }
            // OpenAI-wire vision: a user turn's neutral `images` array (data
            // URIs) becomes a content array of `image_url` parts alongside the
            // text part. The `images` key is then dropped — OpenAI ignores it
            // and some strict shims 400 on unknown fields.
            if let Some(images) = message
                .get("images")
                .and_then(|v| v.as_array())
                .filter(|a| !a.is_empty())
                .cloned()
            {
                let text = message
                    .get("content")
                    .and_then(|c| c.as_str())
                    .unwrap_or("")
                    .to_string();
                let mut parts: Vec<serde_json::Value> = Vec::new();
                if !text.is_empty() {
                    parts.push(serde_json::json!({ "type": "text", "text": text }));
                }
                for img in images {
                    if let Some(url) = img.as_str() {
                        // A data URI must carry a format the API accepts; a
                        // plain URL passes through (the provider fetches it).
                        if let Some(rest) = url.strip_prefix("data:") {
                            let forwardable = rest
                                .split_once(";base64,")
                                .is_some_and(|(mime, _)| forwardable_image_media_type(mime));
                            if !forwardable {
                                continue;
                            }
                        }
                        parts.push(serde_json::json!({
                            "type": "image_url",
                            "image_url": { "url": url }
                        }));
                    }
                }
                message["content"] = serde_json::Value::Array(parts);
            }
            if let Some(obj) = message.as_object_mut() {
                obj.remove("images");
            }
            message
        })
        .collect()
}

// ── Anthropic helpers ──

fn anthropic_push(
    turns: &mut Vec<(String, Vec<serde_json::Value>)>,
    role: &str,
    blocks: Vec<serde_json::Value>,
) {
    if blocks.is_empty() {
        return;
    }
    if let Some(last) = turns.last_mut() {
        if last.0 == role {
            last.1.extend(blocks);
            return;
        }
    }
    turns.push((role.to_string(), blocks));
}

/// The image formats the hosted wires actually accept — both Anthropic and
/// the OpenAI-compatible APIs document jpeg/png/gif/webp. Anything else an
/// attachment can carry (svg, bmp, avif, tiff…) comes back as a 400 that
/// fails the *whole turn*, so an unsupported image is dropped at this seam
/// instead of being forwarded to sink the request. Ollama is not gated: it
/// decodes locally and reports its own per-model errors.
/// The image formats every wire Klide speaks accepts. The one owner of that
/// fact: the OpenAI and Anthropic translations below filter on it, and the
/// harness's attachment clamp refuses anything outside it up front rather than
/// letting a translation drop it in silence.
pub(crate) fn forwardable_image_media_type(media_type: &str) -> bool {
    matches!(
        media_type.trim().to_ascii_lowercase().as_str(),
        "image/jpeg" | "image/jpg" | "image/png" | "image/gif" | "image/webp"
    )
}

// Turn a `data:<mime>;base64,…` URI into an Anthropic image block, or None if
// it isn't a base64 data URI in a format the API accepts.
fn anthropic_image_block(data_uri: Option<&str>) -> Option<serde_json::Value> {
    let rest = data_uri?.strip_prefix("data:")?;
    let (media_type, data) = rest.split_once(";base64,")?;
    if data.is_empty() || !forwardable_image_media_type(media_type) {
        return None;
    }
    Some(serde_json::json!({
        "type": "image",
        "source": { "type": "base64", "media_type": media_type, "data": data }
    }))
}

#[cfg(test)]
mod stream_idle_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// A local server that answers with a chunked body, one `chunk` every
    /// `every`, `count` times, then holds the connection open for `stall`.
    async fn trickle(every: Duration, count: usize, stall: Duration) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req = [0u8; 1024];
            let _ = sock.read(&mut req).await;
            let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n").await;
            for _ in 0..count {
                tokio::time::sleep(every).await;
                let _ = sock.write_all(b"6\r\ndata:\n\r\n").await;
            }
            tokio::time::sleep(stall).await;
            let _ = sock.write_all(b"0\r\n\r\n").await;
        });
        format!("http://{addr}/")
    }

    async fn drain(client: &reqwest::Client, url: &str, idle: Duration) -> Result<usize, String> {
        let mut res = client.get(url).send().await.map_err(|e| e.to_string())?;
        let mut n = 0;
        while let Some(bytes) = res.chunk().await.map_err(|e| stream_error("Test", idle, &e))? {
            n += bytes.len();
        }
        Ok(n)
    }

    #[tokio::test]
    async fn a_stream_that_keeps_sending_outlives_the_idle_window() {
        // Six chunks 300 ms apart: 1.8 s in all against a 1 s window. A cap
        // on the whole request (the old `timeout`) would have cut it off.
        let idle = Duration::from_secs(1);
        let url = trickle(Duration::from_millis(300), 6, Duration::ZERO).await;
        assert_eq!(drain(&client_with_idle(idle), &url, idle).await, Ok(36));
    }

    #[tokio::test]
    async fn a_silent_stream_is_named_as_one() {
        let idle = Duration::from_millis(500);
        let url = trickle(Duration::ZERO, 1, Duration::from_secs(5)).await;
        let err = drain(&client_with_idle(idle), &url, idle).await.unwrap_err();
        assert!(err.starts_with("Test stopped sending"), "{err}");
    }
}

#[cfg(test)]
mod repetition_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn a_line_repeated_until_the_window_fills_is_cut_after_its_first_copy() {
        let answer = "Here is the plan.\n";
        let line = "I will now read the file src/main.rs.\n";
        let text = format!("{answer}{}", line.repeat(80));
        assert_eq!(repetition_cut(&text), Some(answer.len() + line.len()));
    }

    #[test]
    fn a_loop_with_no_newline_or_over_several_lines_is_caught() {
        let phrase = format!("Hello{}", " the".repeat(600));
        let cut = repetition_cut(&phrase).unwrap();
        assert!(cut <= "Hello the the".len(), "{cut}");
        let block = "fn a() {}\nfn b() {}\nfn c() {}\n".repeat(80);
        assert_eq!(repetition_cut(&block), Some(30));
    }

    #[test]
    fn ordinary_replies_are_left_alone() {
        // Short refrains, a markdown table, a whitespace run and a long answer
        // with no repeating tail never trip it.
        assert_eq!(repetition_cut(&"ok\n".repeat(20)), None);
        let table = format!("| a | b |\n{}", "|---|---|\n".repeat(30));
        assert_eq!(repetition_cut(&table), None);
        assert_eq!(repetition_cut(&format!("done{}", " ".repeat(5000))), None);
        let prose: String = (0..400).map(|i| format!("Line {i} says something new.\n")).collect();
        assert_eq!(repetition_cut(&prose), None);
    }

    #[test]
    fn the_cut_lands_on_a_character_boundary() {
        let text = format!("Résumé:\n{}", "é répété\n".repeat(400));
        let cut = repetition_cut(&text).unwrap();
        assert!(text.is_char_boundary(cut));
    }

    /// Appends each streamed line to the reply, as a provider's text deltas.
    struct LinesProvider {
        url: String,
    }

    impl StreamingProvider for LinesProvider {
        type ToolAccumulator = ();
        fn name(&self) -> &str {
            "Test"
        }
        fn build_request(&self, client: &reqwest::Client) -> Result<reqwest::RequestBuilder, String> {
            Ok(client.get(&self.url))
        }
        fn parse_line(&mut self, line: &str, content: &mut String, _: &mut String, _: &mut (), _: &dyn Fn(StreamChunk)) -> Result<(), String> {
            content.push_str(line);
            Ok(())
        }
        fn finalize_response(self, content: String, thinking: String, _: ()) -> AiChatResponse {
            AiChatResponse {
                content,
                thinking: (!thinking.is_empty()).then_some(thinking),
                tool_calls: vec![],
                usage: None,
                stop_reason: Some("stop".into()),
                answered_model: None,
            }
        }
    }

    #[tokio::test]
    async fn a_looping_stream_is_closed_early_and_reported() {
        // A server that would repeat one line forever.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req = [0u8; 1024];
            let _ = sock.read(&mut req).await;
            let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n").await;
            let _ = sock.write_all(b"6\r\nIntro\n\r\n").await;
            let line = b"the same line again\n";
            loop {
                let chunk = format!("{:x}\r\n{}\r\n", line.len(), std::str::from_utf8(line).unwrap());
                if sock.write_all(chunk.as_bytes()).await.is_err() {
                    break;
                }
            }
        });
        let channel = Channel::new(|_| Ok(()));
        let response = tokio::time::timeout(Duration::from_secs(10), stream_provider(LinesProvider { url }, &channel))
            .await
            .expect("the guard ends the stream")
            .unwrap();
        assert_eq!(response.stop_reason.as_deref(), Some("repetition"));
        assert_eq!(response.content, "Intro\nthe same line again\n");
    }
}

#[cfg(test)]
fn anthropic_messages(messages: Vec<serde_json::Value>) -> (String, Vec<serde_json::Value>) {
    anthropic_request_messages(messages, false)
}

/// Models that read a `role: "system"` turn inside `messages`. On these, an
/// instruction the loop adds mid-run (a TODO refresh, a steering nudge) sits
/// where it was added, after the history it follows. Everywhere else it rides
/// as text inside the user turn it follows. Either way it never moves into
/// the top-level `system`: that field opens the prompt, and changing it would
/// throw away the cached copy of everything after it.
fn anthropic_reads_mid_conversation_system(model: &str) -> bool {
    let m = model.trim().to_ascii_lowercase();
    // `claude-sonnet-5` alone is not on the list; `claude-sonnet-5-5` is.
    ["claude-opus-5", "claude-opus-4-8", "claude-fable-5", "claude-mythos-5", "claude-sonnet-5-5", "claude-haiku-5-5"]
        .iter()
        .any(|prefix| m.starts_with(prefix))
}

/// The neutral message list as Anthropic turns. Only the *first* message, when
/// it is a system message, becomes the top-level `system`: that is the frozen
/// prompt every request of every conversation in a project opens with, and
/// keeping it byte-identical is what lets the cache serve it. Every later
/// system message — a compaction summary, a TODO snapshot, a nudge — stays in
/// its place in the conversation, as a `system` turn where the model reads one
/// there and the placement is legal, as fenced text in the user turn
/// otherwise.
fn anthropic_request_messages(
    messages: Vec<serde_json::Value>,
    mid_system: bool,
) -> (String, Vec<serde_json::Value>) {
    let mut system = String::new();
    let mut turns: Vec<(String, Vec<serde_json::Value>)> = Vec::new();
    for (index, message) in messages.iter().enumerate() {
        let role = message
            .get("role")
            .and_then(|r| r.as_str())
            .unwrap_or("user");
        match role {
            "system" => {
                let text = text_from_message(message);
                if text.trim().is_empty() {
                    continue;
                }
                if index == 0 {
                    system = text;
                } else {
                    anthropic_push(&mut turns, "system", vec![serde_json::json!({ "type": "text", "text": text })]);
                }
            }
            "tool" => {
                let id = message
                    .get("tool_call_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default();
                let block = serde_json::json!({ "type": "tool_result", "tool_use_id": id, "content": text_from_message(message) });
                anthropic_push(&mut turns, "user", vec![block]);
            }
            "assistant" => {
                let mut blocks = Vec::new();
                let text = text_from_message(message);
                if !text.trim().is_empty() {
                    blocks.push(serde_json::json!({ "type": "text", "text": text }));
                }
                if let Some(calls) = message.get("tool_calls").and_then(|v| v.as_array()) {
                    for call in calls {
                        let id = call.get("id").and_then(|v| v.as_str()).unwrap_or_default();
                        let function = call.get("function");
                        let name = function
                            .and_then(|f| f.get("name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or_default();
                        let input = match function.and_then(|f| f.get("arguments")) {
                            Some(serde_json::Value::String(s)) => {
                                serde_json::from_str(s).unwrap_or_else(|_| serde_json::json!({}))
                            }
                            Some(other) => other.clone(),
                            None => serde_json::json!({}),
                        };
                        blocks.push(serde_json::json!({ "type": "tool_use", "id": id, "name": name, "input": input }));
                    }
                }
                anthropic_push(&mut turns, "assistant", blocks);
            }
            _ => {
                let mut blocks = Vec::new();
                let text = text_from_message(message);
                if !text.trim().is_empty() {
                    blocks.push(serde_json::json!({ "type": "text", "text": text }));
                }
                // Vision: forward any neutral `images` (data URIs) as Anthropic
                // image blocks. Image before text reads best for Claude, but a
                // trailing image is also fine; keep text-then-image for a stable
                // order alongside the tool_result blocks above.
                if let Some(images) = message.get("images").and_then(|v| v.as_array()) {
                    for img in images {
                        if let Some(block) = anthropic_image_block(img.as_str()) {
                            blocks.push(block);
                        }
                    }
                }
                anthropic_push(&mut turns, "user", blocks);
            }
        }
    }
    // A `system` turn is legal right after a user turn, and only as the last
    // turn or before an assistant one. Placement is read off the original
    // sequence, so the same history renders the same way on every request.
    let legal: Vec<bool> = (0..turns.len())
        .map(|i| {
            mid_system
                && turns[i].0 == "system"
                && i > 0
                && turns[i - 1].0 == "user"
                && turns.get(i + 1).is_none_or(|next| next.0 == "assistant")
        })
        .collect();
    let mut placed: Vec<(String, Vec<serde_json::Value>)> = Vec::new();
    for ((role, blocks), legal) in turns.into_iter().zip(legal) {
        if role == "system" && !legal {
            let text = blocks
                .iter()
                .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join("\n\n");
            let fenced = format!("<system-reminder>\n{text}\n</system-reminder>");
            anthropic_push(&mut placed, "user", vec![serde_json::json!({ "type": "text", "text": fenced })]);
        } else {
            anthropic_push(&mut placed, &role, blocks);
        }
    }
    let out = placed
        .into_iter()
        .map(|(role, blocks)| {
            if role == "system" {
                let text = blocks
                    .iter()
                    .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                    .collect::<Vec<_>>()
                    .join("\n\n");
                serde_json::json!({ "role": "system", "content": text })
            } else {
                serde_json::json!({ "role": role, "content": blocks })
            }
        })
        .collect();
    (system, out)
}

/// The prompt cache's read and write points (at most four per request; this
/// uses up to three):
///
/// - the end of the frozen prefix — tools, then system — on the hour TTL.
///   Every conversation in the project in this mode opens with the same
///   bytes, so one write serves them all;
/// - the newest block: what the next request reads up to, and pays to write
///   only what the last turn added;
/// - in a conversation a person is in (`hour`), also the last turn somebody
///   *sent* — an operator message, a delivery, a goal retry — so a tail that
///   outgrew the API's 20-block lookback still has a read point near it.
///
/// One lifetime for the whole conversation, because a breakpoint on the hour
/// TTL does not read an entry written on five minutes (measured: it rewrote
/// the five-minute span at the hour's 2× price instead). A person's
/// conversation is all on the hour — a diff review or a reply ten minutes
/// later still reads it. A headless Run is all on five minutes — its next
/// request comes seconds later, and the five-minute write is the cheaper one;
/// a five-minute breakpoint reads the hour-long prefix fine. A `system` turn
/// carries no marker — its content is plain text — so the tail lands on the
/// turn before it, and the next request's tail covers it.
fn anthropic_cache_breakpoints(
    system: &str,
    tools: &mut [serde_json::Value],
    messages: &mut [serde_json::Value],
    hour_conversation: bool,
) -> Option<serde_json::Value> {
    let hour = serde_json::json!({ "type": "ephemeral", "ttl": "1h" });
    let conversation = if hour_conversation { hour.clone() } else { serde_json::json!({ "type": "ephemeral" }) };
    let system_blocks = (!system.trim().is_empty()).then(|| {
        serde_json::json!([{ "type": "text", "text": system, "cache_control": hour.clone() }])
    });
    if system_blocks.is_none() {
        if let Some(last) = tools.last_mut() {
            last["cache_control"] = hour.clone();
        }
    }
    let markable = |m: &serde_json::Value| m["role"] != "system" && m["content"].as_array().is_some_and(|c| !c.is_empty());
    let sent = |m: &serde_json::Value| {
        m["role"] == "user"
            && m["content"]
                .as_array()
                .and_then(|c| c.first())
                .is_some_and(|b| b["type"] != "tool_result")
    };
    let tail = messages.iter().rposition(markable);
    let boundary = hour_conversation
        .then(|| messages.iter().rposition(|m| markable(m) && sent(m)))
        .flatten();
    for i in [boundary, tail].into_iter().flatten() {
        if let Some(block) = messages[i]["content"].as_array_mut().and_then(|c| c.last_mut()) {
            block["cache_control"] = conversation.clone();
        }
    }
    system_blocks
}

fn anthropic_tools(tools: Vec<serde_json::Value>) -> Vec<serde_json::Value> {
    tools
        .into_iter()
        .filter_map(|t| {
            let function = t.get("function")?;
            let name = function.get("name")?.as_str()?;
            let mut tool = serde_json::json!({ "name": name });
            if let Some(desc) = function.get("description") {
                tool["description"] = desc.clone();
            }
            tool["input_schema"] = function
                .get("parameters")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({ "type": "object", "properties": {} }));
            Some(tool)
        })
        .collect()
}

// ── Anthropic adapter ──

#[derive(Default)]
struct AnthropicToolAcc {
    id: String,
    name: String,
    args: String,
}

struct AnthropicAdapter {
    model: String,
    messages: Vec<serde_json::Value>,
    tools: Option<Vec<serde_json::Value>>,
    key: String,
    thinking: AnthropicThinking,
    usage: AiUsage,
    /// Why the model stopped, from the closing `message_delta`. `max_tokens`
    /// is the one that matters: a tool call cut off mid-JSON must not be
    /// dropped in silence.
    stop_reason: Option<String>,
    /// The reply budget sent as `max_tokens`. Starts at the ceiling below; a
    /// model whose own limit is lower says so in a 400, and one retry sends
    /// exactly that.
    max_output_tokens: usize,
    /// Send mid-run system messages as `system` turns and use the hour TTL.
    /// Off only for the one retry after a 400 that names either feature: the
    /// plain shape every model reads, so caching can never fail a turn.
    full_cache_shape: bool,
    /// The conversation's breakpoints on the hour TTL; see
    /// [`anthropic_cache_breakpoints`].
    hour_conversation: bool,
    /// The three parts of the prompt as `message_start` counts them: full
    /// price, read from the cache, written to it.
    input_uncached: u64,
    input_cache_read: u64,
    input_cache_write: u64,
}

/// The reply budget to ask for. The API requires a number; nothing in Klide
/// wants to cap a worker below what its model can do, so this is the largest
/// limit any current Claude model accepts, and a model with a lower ceiling
/// is asked again at its own — see [`anthropic_allowed_output_tokens`]. 4096
/// was the API's example value and cut a test file in half; 16k cut the next
/// one.
const ANTHROPIC_MAX_OUTPUT_TOKENS: usize = 128_000;

/// The limit a model states when asked for more than it allows: Anthropic
/// answers "max_tokens: 128000 > 64000, which is the maximum allowed number
/// of output tokens for claude-…". `None` for any other error.
fn anthropic_allowed_output_tokens(error: &str) -> Option<usize> {
    let at = error.find("max_tokens")?;
    let rest = &error[at..];
    let gt = rest.find('>')?;
    let digits: String = rest[gt + 1..]
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    let allowed: usize = digits.parse().ok()?;
    (allowed > 0).then_some(allowed)
}

impl StreamingProvider for AnthropicAdapter {
    type ToolAccumulator = Vec<AnthropicToolAcc>;

    fn name(&self) -> &str {
        "Anthropic"
    }

    fn build_request(&self, client: &reqwest::Client) -> Result<reqwest::RequestBuilder, String> {
        let mid_system = self.full_cache_shape && anthropic_reads_mid_conversation_system(&self.model);
        let (system, mut msgs) = anthropic_request_messages(self.messages.clone(), mid_system);
        let mut tools = self.tools.clone().map(anthropic_tools).unwrap_or_default();
        let mut system_blocks = anthropic_cache_breakpoints(&system, &mut tools, &mut msgs, self.hour_conversation);
        if !self.full_cache_shape {
            strip_long_ttl(&mut tools, &mut msgs, system_blocks.as_mut());
        }
        let mut body = serde_json::json!({
            "model": self.model,
            "max_tokens": self.max_output_tokens,
            "stream": true,
            "messages": msgs,
        });
        match &self.thinking {
            AnthropicThinking::Default => {}
            AnthropicThinking::Budget(budget) => {
                // Thinking spends from the same budget and must leave room for the
                // answer: the budget is clamped under the ceiling, never added to it.
                let budget = (*budget).min(self.max_output_tokens.saturating_sub(1024)).max(1024);
                body["thinking"] = serde_json::json!({
                    "type": "enabled",
                    "budget_tokens": budget,
                });
            }
            AnthropicThinking::Adaptive { effort, summarized } => {
                body["thinking"] = if *summarized {
                    serde_json::json!({ "type": "adaptive", "display": "summarized" })
                } else {
                    serde_json::json!({ "type": "adaptive" })
                };
                if let Some(effort) = effort {
                    body["output_config"] = serde_json::json!({ "effort": effort });
                }
            }
        }
        if let Some(system) = system_blocks {
            body["system"] = system;
        }
        if !tools.is_empty() {
            body["tools"] = serde_json::Value::Array(tools);
            body["tool_choice"] = serde_json::json!({ "type": "auto" });
        }
        Ok(client
            .post("https://api.anthropic.com/v1/messages")
            .header("x-api-key", &self.key)
            .header("anthropic-version", ANTHROPIC_VERSION)
            .json(&body))
    }

    fn parse_line(
        &mut self,
        line: &str,
        content: &mut String,
        thinking: &mut String,
        tools: &mut Self::ToolAccumulator,
        on_chunk: &dyn Fn(StreamChunk),
    ) -> Result<(), String> {
        let Some(data) = line.trim().strip_prefix("data:") else {
            return Ok(());
        };
        let data = data.trim();
        if data.is_empty() {
            return Ok(());
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(data) else {
            return Ok(());
        };
        // Token accounting: message_start carries the prompt's counts, the
        // closing message_delta carries cumulative usage.output_tokens.
        // `input_tokens` is only the part billed at full price; the cache's
        // reads and writes are counted beside it. The prompt is all three, so
        // the gauge reads the same size whether or not the cache hit.
        if let Some(usage) = value
            .get("message")
            .and_then(|m| m.get("usage"))
            .or_else(|| value.get("usage"))
        {
            let count = |k: &str| usage.get(k).and_then(|v| v.as_u64());
            let mut prompt_seen = false;
            if let Some(n) = count("input_tokens") {
                self.input_uncached = n;
                prompt_seen = true;
            }
            if let Some(n) = count("cache_read_input_tokens") {
                self.input_cache_read = n;
                prompt_seen = true;
            }
            if let Some(n) = count("cache_creation_input_tokens") {
                self.input_cache_write = n;
                prompt_seen = true;
            }
            if let Some(n) = usage
                .get("cache_creation")
                .and_then(|c| c.get("ephemeral_1h_input_tokens"))
                .and_then(|v| v.as_u64())
            {
                self.usage.cache_write_long_tokens = (n > 0).then_some(n);
            }
            if prompt_seen {
                self.usage.prompt_tokens =
                    Some(self.input_uncached + self.input_cache_read + self.input_cache_write);
                self.usage.cache_read_tokens = Some(self.input_cache_read);
                self.usage.cache_write_tokens = Some(self.input_cache_write);
            }
            if let Some(n) = count("output_tokens") {
                self.usage.completion_tokens = Some(n);
            }
        }
        match value
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
        {
            // The closing delta says why the model stopped. Recorded so a
            // reply cut off at the output cap can be told apart from one that
            // ended on its own.
            "message_delta" => {
                if let Some(reason) = value
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(|v| v.as_str())
                {
                    self.stop_reason = Some(reason.to_string());
                }
            }
            // Anthropic delivers mid-stream failures as `error` events over
            // HTTP 200 — they must fail the request, not vanish.
            "error" => {
                let message = value
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("stream error");
                return Err(format!("Anthropic error: {message}"));
            }
            "content_block_start" => {
                let index = value.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                while tools.len() <= index {
                    tools.push(AnthropicToolAcc::default());
                }
                if let Some(cb) = value.get("content_block") {
                    let kind = cb.get("type").and_then(|v| v.as_str()).unwrap_or("?");
                    // A block the adapter does not read would otherwise vanish
                    // with everything streamed into it. Name it in the dev log,
                    // so a reply that spends its whole budget on one leaves a
                    // trace of what it was.
                    if !matches!(kind, "text" | "tool_use" | "thinking") {
                        eprintln!("anthropic: unread content block type `{kind}` at index {index}");
                    }
                    if kind == "tool_use" {
                        let acc = &mut tools[index];
                        acc.id = cb
                            .get("id")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string();
                        acc.name = cb
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string();
                    }
                }
            }
            "content_block_delta" => {
                let index = value.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                while tools.len() <= index {
                    tools.push(AnthropicToolAcc::default());
                }
                let Some(delta) = value.get("delta") else {
                    return Ok(());
                };
                match delta.get("type").and_then(|v| v.as_str()) {
                    Some("text_delta") => {
                        if let Some(t) = delta.get("text").and_then(|v| v.as_str()) {
                            if !t.is_empty() {
                                content.push_str(t);
                                on_chunk(StreamChunk {
                                    usage: None,
                                    content: t.to_string(),
                                    thinking: String::new(),
                                    observed: None,
                                    title: None,
                                });
                            }
                        }
                    }
                    // Extended thinking streams as `thinking_delta` blocks.
                    Some("thinking_delta") => {
                        if let Some(t) = delta.get("thinking").and_then(|v| v.as_str()) {
                            if !t.is_empty() {
                                thinking.push_str(t);
                                on_chunk(StreamChunk {
                                    usage: None,
                                    content: String::new(),
                                    thinking: t.to_string(),
                                    observed: None,
                                    title: None,
                                });
                            }
                        }
                    }
                    Some("input_json_delta") => {
                        if let Some(p) = delta.get("partial_json").and_then(|v| v.as_str()) {
                            tools[index].args.push_str(p);
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn finalize_response(
        self,
        mut content: String,
        thinking: String,
        tools: Self::ToolAccumulator,
    ) -> AiChatResponse {
        // A reply that hit the output cap mid-tool-call leaves JSON that never
        // closed. Passing it on would fail as a malformed call; dropping it in
        // silence left a worker "done" with nothing to show and no reason why.
        // So: drop it, and say so in the reply, where the model reads it next
        // turn and the parent reads it as the report.
        let cut_off = self.stop_reason.as_deref() == Some("max_tokens");
        let mut truncated: Vec<String> = Vec::new();
        let tool_calls: Vec<serde_json::Value> = tools
            .into_iter()
            .filter(|b| !b.name.is_empty())
            .filter(|b| {
                let whole = b.args.is_empty()
                    || serde_json::from_str::<serde_json::Value>(&b.args).is_ok();
                if !whole && cut_off {
                    truncated.push(b.name.clone());
                }
                whole || !cut_off
            })
            .map(|b| {
                serde_json::json!({
                    "id": b.id, "type": "function",
                    "function": {
                        "name": b.name,
                        "arguments": if b.args.is_empty() { "{}".to_string() } else { b.args },
                    },
                })
            })
            .collect();
        let spent = self.usage.completion_tokens.unwrap_or(ANTHROPIC_MAX_OUTPUT_TOKENS as u64);
        if !truncated.is_empty() {
            if !content.trim().is_empty() {
                content.push_str("\n\n");
            }
            content.push_str(&format!(
                "The reply hit the output limit ({spent} tokens) in the middle of a `{}` call, so that \
                 call was not made and nothing was changed. Do it in smaller pieces: write the \
                 file in parts, or make one focused edit at a time.",
                truncated.join("`, `")
            ));
        } else if cut_off && content.trim().is_empty() && tool_calls.is_empty() {
            // The whole budget went somewhere the adapter could not read — a
            // block type it does not parse, or a loop of nothing. Silence here
            // ended a worker "done" with an empty message; say what happened.
            content.push_str(&format!(
                "The reply hit the output limit ({spent} tokens) without any readable text or a \
                 usable tool call, so nothing was done. Try the task in smaller steps, or on \
                 another model."
            ));
        }
        AiChatResponse {
            content,
            thinking: if thinking.trim().is_empty() {
                None
            } else {
                Some(thinking)
            },
            tool_calls,
            usage: if self.usage.is_empty() {
                None
            } else {
                Some(self.usage)
            },
            // `length` is the loop's word for "the provider hit its cap";
            // reported so its own cut-off handling applies here too.
            stop_reason: cut_off.then(|| "length".to_string()),
            answered_model: None,
        }
    }
}

pub(crate) async fn anthropic_chat(
    key: String,
    model: String,
    messages: Vec<serde_json::Value>,
    tools: Option<Vec<serde_json::Value>>,
    reflection_level: Option<String>,
    cache_hour: bool,
    on_chunk: &Channel<StreamChunk>,
) -> Result<AiChatResponse, String> {
    let thinking = anthropic_thinking(&model, reflection_level.as_deref());
    let adapter = |max_output_tokens: usize, full_cache_shape: bool| AnthropicAdapter {
        model: model.clone(),
        messages: messages.clone(),
        tools: tools.clone(),
        key: key.clone(),
        thinking: thinking.clone(),
        usage: AiUsage::default(),
        stop_reason: None,
        max_output_tokens,
        full_cache_shape,
        hour_conversation: cache_hour,
        input_uncached: 0,
        input_cache_read: 0,
        input_cache_write: 0,
    };
    let mut max_output_tokens = ANTHROPIC_MAX_OUTPUT_TOKENS;
    let mut full_cache_shape = true;
    // At most one retry for each reason, each answered exactly: a model with
    // a lower output ceiling said what it is, and a model that refused the
    // cache shape gets the plain one every model reads.
    for _ in 0..3 {
        match stream_provider(adapter(max_output_tokens, full_cache_shape), on_chunk).await {
            Err(error) => match anthropic_allowed_output_tokens(&error) {
                Some(allowed) if allowed < max_output_tokens => max_output_tokens = allowed,
                _ if full_cache_shape && anthropic_refused_cache_shape(&error) => {
                    full_cache_shape = false;
                }
                _ => return Err(error),
            },
            ok => return ok,
        }
    }
    stream_provider(adapter(max_output_tokens, full_cache_shape), on_chunk).await
}

/// A 400 that names one of the two shapes only some models and accounts
/// accept: a `system` turn inside `messages`, or the hour cache lifetime.
fn anthropic_refused_cache_shape(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("role 'system'")
        || lower.contains("role \"system\"")
        || (lower.contains("ttl") && lower.contains("cache_control"))
}

/// The retry shape keeps every breakpoint but on the default lifetime.
fn strip_long_ttl(
    tools: &mut [serde_json::Value],
    messages: &mut [serde_json::Value],
    system: Option<&mut serde_json::Value>,
) {
    let strip = |block: &mut serde_json::Value| {
        if let Some(control) = block.get_mut("cache_control").and_then(|c| c.as_object_mut()) {
            control.remove("ttl");
        }
    };
    tools.iter_mut().for_each(strip);
    for message in messages.iter_mut() {
        if let Some(blocks) = message["content"].as_array_mut() {
            blocks.iter_mut().for_each(strip);
        }
    }
    if let Some(blocks) = system.and_then(|s| s.as_array_mut()) {
        blocks.iter_mut().for_each(strip);
    }
}

#[cfg(test)]
mod tests {
    //! Unit tests for the streaming adapter parsers.
    //!
    //! Each provider's `parse_line` is the choke point that turns raw
    //! `data: …` lines into typed deltas — a regression here silently
    //! corrupts every chat completion. These tests pin the contract using
    //! fixture strings recorded from real provider responses, so we don't
    //! need network access to lock the behaviour in.
    use super::*;

    #[test]
    fn frontend_working_window_default_matches() {
        // The renderer predicts the working window before a turn reports one;
        // the number it predicts with is this constant. Same seam as
        // `routing::tests::frontend_auto_sentinel_matches`.
        let ts = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../src/components/ai/contextWindow.ts"),
        )
        .expect("read src/components/ai/contextWindow.ts");
        let line = ts
            .lines()
            .find(|l| l.contains("export const WORKING_WINDOW_DEFAULT ="))
            .expect("WORKING_WINDOW_DEFAULT in contextWindow.ts");
        let value: usize = line
            .split('=')
            .nth(1)
            .expect("a value")
            .trim()
            .trim_end_matches(';')
            .replace('_', "")
            .parse()
            .expect("a numeric literal");
        assert_eq!(value, WORKING_DEFAULT, "WORKING_WINDOW_DEFAULT drifted: ts={line}");
    }

    #[test]
    fn anthropic_forwards_a_user_image_as_a_base64_block() {
        let messages = vec![serde_json::json!({
            "role": "user",
            "content": "what's this?",
            "images": ["data:image/png;base64,ABC123"],
        })];
        let (_system, turns) = anthropic_messages(messages);
        let blocks = turns[0]["content"].as_array().unwrap();
        // text first, then the image block.
        assert_eq!(blocks[0]["type"], "text");
        assert_eq!(blocks[1]["type"], "image");
        assert_eq!(blocks[1]["source"]["type"], "base64");
        assert_eq!(blocks[1]["source"]["media_type"], "image/png");
        assert_eq!(blocks[1]["source"]["data"], "ABC123");
    }

    #[test]
    fn openai_turns_images_into_image_url_parts_and_drops_the_field() {
        let messages = vec![serde_json::json!({
            "role": "user",
            "content": "caption this",
            "images": ["data:image/jpeg;base64,ZZ"],
        })];
        let out = normalize_openai_messages(messages);
        let parts = out[0]["content"].as_array().unwrap();
        assert_eq!(parts[0]["type"], "text");
        assert_eq!(parts[1]["type"], "image_url");
        assert_eq!(parts[1]["image_url"]["url"], "data:image/jpeg;base64,ZZ");
        // The neutral field is removed so strict shims don't 400 on it.
        assert!(out[0].get("images").is_none());
    }

    #[test]
    fn unsupported_image_formats_are_dropped_instead_of_sinking_the_turn() {
        // Anthropic 400s the whole request on an svg/bmp/avif image block;
        // dropping the image keeps the turn alive. The text must survive.
        let messages = vec![serde_json::json!({
            "role": "user",
            "content": "what's this?",
            "images": ["data:image/svg+xml;base64,PHN2Zz4="],
        })];
        let (_system, turns) = anthropic_messages(messages);
        let blocks = turns[0]["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0]["type"], "text");

        // Same seam on the OpenAI wire: the bmp data URI is dropped, a plain
        // URL passes through untouched (the provider fetches it itself).
        let messages = vec![serde_json::json!({
            "role": "user",
            "content": "caption this",
            "images": [
                "data:image/bmp;base64,Qk0=",
                "https://example.com/photo.png",
            ],
        })];
        let out = normalize_openai_messages(messages);
        let parts = out[0]["content"].as_array().unwrap();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0]["type"], "text");
        assert_eq!(parts[1]["image_url"]["url"], "https://example.com/photo.png");
    }

    #[test]
    fn ollama_translates_structured_tool_history_to_its_native_wire() {
        let messages = vec![
            serde_json::json!({"role":"assistant", "content":"Reading.", "tool_calls":[
                {"id":"a", "type":"function", "function":{"name":"read_file", "arguments":"{\"path\":\"a.txt\"}"}},
                {"id":"b", "type":"function", "function":{"name":"read_file", "arguments":{"path":"b.txt"}}}
            ]}),
            serde_json::json!({"role":"tool", "name":"read_file", "tool_call_id":"a", "content":"alpha"}),
            serde_json::json!({"role":"tool", "name":"read_file", "tool_call_id":"b", "content":"beta"}),
        ];
        let out = normalize_ollama_messages(&messages);
        assert_eq!(out[0]["tool_calls"][0]["function"]["arguments"], serde_json::json!({"path":"a.txt"}));
        assert_eq!(out[0]["tool_calls"][1]["function"]["arguments"], serde_json::json!({"path":"b.txt"}));
        assert_eq!(out[1]["tool_name"], "read_file");
        assert_eq!(out[2]["tool_name"], "read_file");
        assert_eq!(out[1]["content"], "alpha");
        assert_eq!(out[2]["content"], "beta");
        assert!(out[1].get("tool_call_id").is_none());
        assert!(messages[0]["tool_calls"][0]["function"]["arguments"].is_string(), "translation must not mutate the cached neutral history");
    }

    #[test]
    fn ollama_strips_the_data_uri_prefix_to_raw_base64() {
        let messages = vec![serde_json::json!({
            "role": "user",
            "content": "look",
            "images": ["data:image/png;base64,RAWDATA"],
        })];
        let out = normalize_ollama_messages(&messages);
        assert_eq!(out[0]["images"][0], "RAWDATA");
    }

    #[test]
    fn retry_after_from_body_parses_openai_hint() {
        // The exact phrasing OpenAI's 429 uses.
        let s = Duration::from_millis(3353);
        assert_eq!(
            retry_after_from_body("Rate limit reached. Please try again in 3.353s. Visit…"),
            Some(s)
        );
        // Sub-second hints come back as milliseconds.
        assert_eq!(
            retry_after_from_body("try again in 412ms."),
            Some(Duration::from_millis(412))
        );
        // No hint → None, so the caller uses exponential backoff.
        assert_eq!(retry_after_from_body("some other error"), None);
    }

    #[test]
    fn ollama_final_frame_reports_the_window_the_request_ran_in() {
        // The gauge divides by this number. It must be the `num_ctx` that
        // `build_request` sent — the sized working window — not the model's
        // trained max the frontend detected.
        let mut adapter = OllamaAdapter {
            model: "llama3.1:8b".into(),
            messages: vec![],
            tools: None,
            num_ctx: Some(32_768),
            num_predict: None,
            think: None,
            usage: AiUsage::default(),
            stop_reason: None,
        };
        let mut content = String::new();
        let mut thinking = String::new();
        let mut tools = Vec::new();
        adapter
            .parse_line(
                r#"{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop","prompt_eval_count":900,"prompt_eval_cached_count":800,"eval_count":40}"#,
                &mut content,
                &mut thinking,
                &mut tools,
                &|_| {},
            )
            .expect("final frame parses");
        let usage = adapter.finalize_response(content, thinking, tools).usage.expect("usage");
        assert_eq!(usage.context_window, Some(32_768));
        assert_eq!(usage.prompt_tokens, Some(900));
        assert_eq!(usage.cache_read_tokens, Some(800));
    }

    #[test]
    fn working_num_ctx_uses_flat_default_grows_for_big_chats_and_caps_at_ceiling() {
        let msg = |s: &str| serde_json::json!({ "role": "user", "content": s });
        // Tiny chat → the flat comfortable working default, not a shrunk tier.
        assert_eq!(working_num_ctx(&[msg("hi")], None, 131_072), 32_768);
        // A conversation below the default still gets the full default.
        assert_eq!(
            working_num_ctx(&[msg(&"x".repeat(40_000))], None, 131_072),
            32_768
        );
        // A conversation larger than the default grows past it (≈130k chars ≈
        // 32.5k tokens + headroom).
        assert_eq!(
            working_num_ctx(&[msg(&"x".repeat(130_000))], None, 131_072),
            36_596
        );
        // The model's real window (or a user override that dials down) is the
        // hard cap — never exceeded, even for a default-sized request.
        assert_eq!(working_num_ctx(&[msg("hi")], None, 8192), 8192);
        // A huge conversation is still capped at the ceiling.
        assert_eq!(
            working_num_ctx(&[msg(&"x".repeat(500_000))], None, 16_384),
            16_384
        );
    }

    #[test]
    fn ollama_request_includes_context_and_reply_budget_options() {
        let adapter = OllamaAdapter {
            model: "test".to_string(),
            messages: vec![serde_json::json!({ "role": "user", "content": "hi" })],
            tools: None,
            num_ctx: Some(8192),
            num_predict: Some(1024),
            think: Some(true),
            usage: AiUsage::default(),
            stop_reason: None,
        };
        let request = adapter
            .build_request(&reqwest::Client::new())
            .unwrap()
            .build()
            .unwrap();
        let body = request.body().and_then(|b| b.as_bytes()).unwrap();
        let value: serde_json::Value = serde_json::from_slice(body).unwrap();
        assert_eq!(value["options"]["num_ctx"], 8192);
        assert_eq!(value["options"]["num_predict"], 1024);
        assert_eq!(value["think"], true);
    }

    #[test]
    fn reflection_levels_map_to_ollama_think_flag() {
        assert_eq!(reflection_level_to_ollama_think(None), None);
        assert_eq!(reflection_level_to_ollama_think(Some("auto")), None);
        assert_eq!(
            reflection_level_to_ollama_think(Some("minimal")),
            Some(true)
        );
        assert_eq!(reflection_level_to_ollama_think(Some("low")), Some(true));
        assert_eq!(reflection_level_to_ollama_think(Some("medium")), Some(true));
        assert_eq!(reflection_level_to_ollama_think(Some("high")), Some(true));
        assert_eq!(reflection_level_to_ollama_think(Some("xhigh")), Some(true));
        assert_eq!(reflection_level_to_ollama_think(Some("surprise")), None);
        assert_eq!(reflection_level_to_openai_effort(None), None);
        assert_eq!(
            reflection_level_to_openai_effort(Some("minimal")).as_deref(),
            Some("minimal")
        );
        assert_eq!(
            reflection_level_to_openai_effort(Some("low")).as_deref(),
            Some("low")
        );
        assert_eq!(
            reflection_level_to_openai_effort(Some("medium")).as_deref(),
            Some("medium")
        );
        assert_eq!(
            reflection_level_to_openai_effort(Some("high")).as_deref(),
            Some("high")
        );
        assert_eq!(
            reflection_level_to_openai_effort(Some("xhigh")).as_deref(),
            Some("xhigh")
        );
        assert_eq!(reflection_level_to_anthropic_budget(None), None);
        assert_eq!(
            reflection_level_to_anthropic_budget(Some("minimal")),
            Some(1024)
        );
        assert_eq!(
            reflection_level_to_anthropic_budget(Some("low")),
            Some(2048)
        );
        assert_eq!(
            reflection_level_to_anthropic_budget(Some("medium")),
            Some(4096)
        );
        assert_eq!(
            reflection_level_to_anthropic_budget(Some("high")),
            Some(8192)
        );
        assert_eq!(
            reflection_level_to_anthropic_budget(Some("xhigh")),
            Some(16_384)
        );
        assert_eq!(
            reflection_level_to_openai_effort(Some("max")).as_deref(),
            Some("xhigh")
        );
        assert_eq!(
            reflection_level_to_anthropic_budget(Some("max")),
            Some(16_384)
        );
    }

    #[test]
    fn tool_call_arguments_are_coerced_to_valid_json_strings() {
        // An object → JSON-encoded string; valid string → kept; invalid /
        // truncated JSON → "{}" so Ollama can't 400 the echo. This pins the
        // guard added after a local model streamed `{"analysis": …` (no close).
        let messages = vec![serde_json::json!({
            "role": "assistant",
            "tool_calls": [
                { "function": { "name": "a", "arguments": { "x": 1 } } },
                { "function": { "name": "b", "arguments": "{\"y\": 2}" } },
                { "function": { "name": "c", "arguments": "{\"z\": " } },
                { "function": { "name": "d", "arguments": "" } },
            ]
        })];
        let out = normalize_openai_messages(messages);
        let calls = out[0]["tool_calls"].as_array().unwrap();
        let arg = |i: usize| calls[i]["function"]["arguments"].as_str().unwrap();
        // Every arguments value is a string, and every string parses as JSON.
        for i in 0..4 {
            assert!(
                serde_json::from_str::<serde_json::Value>(arg(i)).is_ok(),
                "arg {i} not valid JSON: {}",
                arg(i)
            );
        }
        assert_eq!(arg(0), "{\"x\":1}");
        assert_eq!(arg(1), "{\"y\": 2}");
        assert_eq!(arg(2), "{}"); // truncated → fallback
        assert_eq!(arg(3), "{}"); // empty → fallback
    }
    use std::cell::RefCell;

    /// A chunk sink the test can introspect. Mirrors what
    /// `tauri::ipc::Channel::send` would deliver to the frontend.
    #[derive(Default)]
    struct Recorder {
        chunks: RefCell<Vec<StreamChunk>>,
    }
    impl Recorder {
        fn record(&self) -> Vec<StreamChunk> {
            self.chunks.borrow().iter().cloned().collect()
        }
        fn as_sink(&self) -> impl Fn(StreamChunk) + '_ {
            |c| self.chunks.borrow_mut().push(c)
        }
    }

    fn run_ollama(lines: &[&str]) -> (String, String, Vec<serde_json::Value>, Vec<StreamChunk>) {
        let mut adapter = OllamaAdapter {
            model: "test".to_string(),
            messages: vec![],
            tools: None,
            num_ctx: None,
            num_predict: None,
            think: None,
            usage: AiUsage::default(),
            stop_reason: None,
        };
        let mut content = String::new();
        let mut thinking = String::new();
        let mut tools: Vec<serde_json::Value> = Vec::new();
        let rec = Recorder::default();
        for line in lines {
            adapter
                .parse_line(
                    line,
                    &mut content,
                    &mut thinking,
                    &mut tools,
                    &rec.as_sink(),
                )
                .unwrap();
        }
        (content, thinking, tools, rec.record())
    }

    #[test]
    fn ollama_accumulates_content_thinking_and_tool_calls() {
        let lines = [
            r#"{"message":{"content":"Hello","thinking":""},"done":false}"#,
            r#"{"message":{"content":" world","thinking":"hmm"},"done":false}"#,
            r#"{"message":{"content":"","tool_calls":[{"function":{"name":"read_file","arguments":{"path":"a.rs"}}}]},"done":false}"#,
            r#"{"done":true}"#,
        ];
        let (content, thinking, tools, chunks) = run_ollama(&lines);
        assert_eq!(content, "Hello world");
        assert_eq!(thinking, "hmm");
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["function"]["name"], "read_file");
        // StreamChunk should carry only the latest deltas, not accumulated state.
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].content, "Hello");
        assert_eq!(chunks[1].content, " world");
        assert_eq!(chunks[1].thinking, "hmm");
    }

    #[test]
    fn ollama_skips_empty_and_non_json_lines() {
        let (content, _, tools, chunks) = run_ollama(&["", "not json", "   \n"]);
        assert!(content.is_empty());
        assert!(tools.is_empty());
        assert!(chunks.is_empty());
    }

    #[test]
    fn ollama_surfaces_mid_stream_error() {
        let mut adapter = OllamaAdapter {
            model: "test".to_string(),
            messages: vec![],
            tools: None,
            num_ctx: None,
            num_predict: None,
            think: None,
            usage: AiUsage::default(),
            stop_reason: None,
        };
        let mut content = String::new();
        let mut thinking = String::new();
        let mut tools: Vec<serde_json::Value> = Vec::new();
        let rec = Recorder::default();
        let err = adapter
            .parse_line(
                r#"{"error":"model not found"}"#,
                &mut content,
                &mut thinking,
                &mut tools,
                &rec.as_sink(),
            )
            .unwrap_err();
        assert!(err.contains("model not found"), "got: {err}");
    }

    fn run_openai(lines: &[&str]) -> (String, Option<String>, Vec<serde_json::Value>, Vec<StreamChunk>) {
        let (response, chunks) = openai_response(lines);
        (response.content, response.thinking, response.tool_calls, chunks)
    }

    fn openai_response(lines: &[&str]) -> (AiChatResponse, Vec<StreamChunk>) {
        let mut adapter = OpenAiAdapter {
            stop_reason: None,
            allowed_models: Vec::new(),
            answered_model: None,
            provider: "openai".to_string(),
            chat_url: "https://api.openai.com/v1/chat/completions".to_string(),
            include_tools: true,
            include_usage_in_stream: true,
            include_cost_accounting: false,
            send_attribution: false,
            auth_header: None,
            model: "gpt-4.1".to_string(),
            messages: vec![],
            tools: None,
            key: Some("sk-test".to_string()),
            reasoning_effort: None,
            max_output_tokens: None,
            usage: AiUsage::default(),cache: Default::default(),
        };
        let mut content = String::new();
        let mut thinking = String::new();
        let mut tools: Vec<OpenAiToolAcc> = Vec::new();
        let rec = Recorder::default();
        for line in lines {
            adapter
                .parse_line(
                    line,
                    &mut content,
                    &mut thinking,
                    &mut tools,
                    &rec.as_sink(),
                )
                .unwrap();
        }
        (adapter.finalize_response(content, thinking, tools), rec.record())
    }

    #[test]
    fn hosted_cutoffs_preserve_finish_reason_and_drop_incomplete_calls() {
        let (response, _) = openai_response(&[
            r#"data: {"choices":[{"delta":{"reasoning":"still thinking","tool_calls":[{"index":0,"id":"partial","function":{"name":"run_command","arguments":"{\"command\":"}}]}}]}"#,
            r#"data: {"choices":[{"finish_reason":"length"}]}"#,
            r#"data: {"choices":[],"usage":{"completion_tokens":8192}}"#,
        ]);
        assert_eq!(response.stop_reason.as_deref(), Some("length"));
        assert!(response.tool_calls.is_empty(), "partial JSON must never become an empty-input command");
        assert_eq!(response.usage.unwrap().completion_tokens, Some(8192));
    }

    #[test]
    fn capped_streams_keep_complete_tool_calls() {
        let (response, _) = openai_response(&[
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"complete","function":{"name":"read_file","arguments":"{\"path\":\"a.txt\"}"}}]}}]}"#,
            r#"data: {"choices":[{"delta":{},"finish_reason":"length"}]}"#,
        ]);
        assert_eq!(response.tool_calls.len(), 1);
        assert_eq!(response.tool_calls[0]["id"], "complete");
        assert_eq!(response.stop_reason.as_deref(), Some("length"));
    }

    #[test]
    fn openai_chat_body_omits_tools_when_include_tools_false() {
        let tools = vec![serde_json::json!({
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read a file",
                "parameters": { "type": "object", "properties": {} },
            },
        })];
        let body = openai_chat_body(
            "mlx-community/Llama-3.1-8B-Instruct-4bit",
            vec![serde_json::json!({ "role": "user", "content": "hi" })],
            Some(tools),
            false,
        );
        assert!(body.get("tools").is_none());
        assert!(body.get("tool_choice").is_none());
        assert_eq!(body["stream"], true);
    }

    #[test]
    fn openai_request_body_includes_tools_when_supported() {
        let tools = vec![serde_json::json!({
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read a file",
                "parameters": { "type": "object", "properties": {} },
            },
        })];
        let body = openai_chat_body(
            "gpt-4.1",
            vec![serde_json::json!({ "role": "user", "content": "hi" })],
            Some(tools),
            true,
        );
        assert!(body.get("tools").is_some());
        assert_eq!(body["tool_choice"], "auto");
    }

    #[test]
    fn openai_request_body_includes_reasoning_effort_when_configured() {
        let adapter = OpenAiAdapter {
        stop_reason: None,
            allowed_models: Vec::new(),
            answered_model: None,
            provider: "openai".to_string(),
            chat_url: "https://api.openai.com/v1/chat/completions".to_string(),
            include_tools: true,
            include_usage_in_stream: true,
            include_cost_accounting: false,
            send_attribution: false,
            auth_header: None,
            model: "gpt-5".to_string(),
            messages: vec![serde_json::json!({ "role": "user", "content": "hi" })],
            tools: None,
            key: Some("sk-test".to_string()),
            reasoning_effort: Some("high".to_string()),
            max_output_tokens: Some(1024),
            usage: AiUsage::default(),cache: Default::default(),
        };
        let request = adapter
            .build_request(&reqwest::Client::new())
            .unwrap()
            .build()
            .unwrap();
        let body = request.body().and_then(|b| b.as_bytes()).unwrap();
        let value: serde_json::Value = serde_json::from_slice(body).unwrap();
        assert_eq!(value["reasoning_effort"], "high");
        assert_eq!(value["max_completion_tokens"], 1024);
        assert!(value.get("max_tokens").is_none());
        let mut adapter = adapter;
        adapter.provider = "azure".into();
        let request = adapter.build_request(&reqwest::Client::new()).unwrap().build().unwrap();
        let azure: serde_json::Value = serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(azure["max_completion_tokens"], 1024, "Azure's registered provider id uses the same completion-budget field");
        assert!(azure.get("max_tokens").is_none());
    }

    #[test]
    fn openrouters_router_gets_the_pool_and_says_which_model_answered() {
        let mut adapter = OpenAiAdapter {
            stop_reason: None,
            allowed_models: vec!["deepseek/deepseek-v4-flash".into(), "anthropic/claude-opus-4.8".into()],
            answered_model: None,
            provider: "openrouter".to_string(),
            chat_url: "https://openrouter.ai/api/v1/chat/completions".to_string(),
            include_tools: true,
            include_usage_in_stream: true,
            include_cost_accounting: true,
            send_attribution: true,
            auth_header: None,
            model: "openrouter/auto".to_string(),
            messages: vec![serde_json::json!({ "role": "user", "content": "hi" })],
            tools: None,
            key: Some("sk-test".to_string()),
            reasoning_effort: None,
            max_output_tokens: None,
            usage: AiUsage::default(),
            cache: Default::default(),
        };
        let request = adapter.build_request(&reqwest::Client::new()).unwrap().build().unwrap();
        let value: serde_json::Value = serde_json::from_slice(request.body().and_then(|b| b.as_bytes()).unwrap()).unwrap();
        assert_eq!(
            value["plugins"],
            serde_json::json!([{ "id": "auto-router", "allowed_models": ["deepseek/deepseek-v4-flash", "anthropic/claude-opus-4.8"] }])
        );
        // Every chunk names the model the router chose — the shape OpenRouter streams.
        let (mut content, mut thinking, mut tools) = (String::new(), String::new(), Vec::new());
        for line in [
            r#"data: {"model":"deepseek/deepseek-v4-flash","choices":[{"index":0,"delta":{"content":"Hi"}}]}"#,
            r#"data: {"model":"deepseek/deepseek-v4-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}"#,
        ] {
            adapter.parse_line(line, &mut content, &mut thinking, &mut tools, &|_| {}).unwrap();
        }
        let response = adapter.finalize_response(content, thinking, tools);
        assert_eq!(response.answered_model.as_deref(), Some("deepseek/deepseek-v4-flash"));
    }

    #[test]
    fn a_model_that_answers_as_itself_names_no_other() {
        let mut adapter = OpenAiAdapter {
            stop_reason: None,
            allowed_models: Vec::new(),
            answered_model: None,
            provider: "openrouter".to_string(),
            chat_url: "https://openrouter.ai/api/v1/chat/completions".to_string(),
            include_tools: true,
            include_usage_in_stream: true,
            include_cost_accounting: true,
            send_attribution: true,
            auth_header: None,
            model: "z-ai/glm-5.2".to_string(),
            messages: vec![],
            tools: None,
            key: None,
            reasoning_effort: None,
            max_output_tokens: None,
            usage: AiUsage::default(),
            cache: Default::default(),
        };
        let request = adapter.build_request(&reqwest::Client::new()).unwrap().build().unwrap();
        let value: serde_json::Value = serde_json::from_slice(request.body().and_then(|b| b.as_bytes()).unwrap()).unwrap();
        assert!(value.get("plugins").is_none(), "no pool, no plugin");
        let (mut content, mut thinking, mut tools) = (String::new(), String::new(), Vec::new());
        adapter
            .parse_line(r#"data: {"model":"z-ai/glm-5.2","choices":[{"index":0,"delta":{"content":"ok"}}]}"#, &mut content, &mut thinking, &mut tools, &|_| {})
            .unwrap();
        assert_eq!(adapter.finalize_response(content, thinking, tools).answered_model, None);
    }

    fn build_flagged_request(
        include_cost_accounting: bool,
        send_attribution: bool,
    ) -> reqwest::Request {
        let adapter = OpenAiAdapter {
        stop_reason: None,
            allowed_models: Vec::new(),
            answered_model: None,
            provider: "any-openai-wire".to_string(),
            chat_url: "https://example.test/v1/chat/completions".to_string(),
            include_tools: true,
            include_usage_in_stream: false,
            include_cost_accounting,
            send_attribution,
            auth_header: None,
            model: "some-model".to_string(),
            messages: vec![serde_json::json!({ "role": "user", "content": "hi" })],
            tools: None,
            key: Some("sk-test".to_string()),
            reasoning_effort: None,
            max_output_tokens: None,
            usage: AiUsage::default(),cache: Default::default(),
        };
        adapter
            .build_request(&reqwest::Client::new())
            .unwrap()
            .build()
            .unwrap()
    }

    #[test]
    fn cost_accounting_flag_drives_usage_body_not_the_provider_id() {
        let on = build_flagged_request(true, false);
        let body: serde_json::Value =
            serde_json::from_slice(on.body().and_then(|b| b.as_bytes()).unwrap()).unwrap();
        assert_eq!(body["usage"], serde_json::json!({ "include": true }));
        assert_eq!(
            body["stream_options"],
            serde_json::json!({ "include_usage": true })
        );

        let off = build_flagged_request(false, false);
        let body: serde_json::Value =
            serde_json::from_slice(off.body().and_then(|b| b.as_bytes()).unwrap()).unwrap();
        assert!(body.get("usage").is_none());
        assert!(body.get("stream_options").is_none());
    }

    #[test]
    fn attribution_flag_drives_headers_not_the_provider_id() {
        let on = build_flagged_request(false, true);
        assert_eq!(
            on.headers().get("HTTP-Referer").unwrap(),
            "https://github.com/pierreprudh/KLIDE"
        );
        assert_eq!(on.headers().get("X-Title").unwrap(), "Klide");

        let off = build_flagged_request(false, false);
        assert!(off.headers().get("HTTP-Referer").is_none());
        assert!(off.headers().get("X-Title").is_none());
    }

    #[test]
    fn opencode_go_gets_klides_name_and_the_conversation_and_no_one_else_does() {
        let request = |provider: &str| {
            let adapter = OpenAiAdapter {
                stop_reason: None,
                allowed_models: Vec::new(),
                answered_model: None,
                provider: provider.to_string(),
                chat_url: "https://example.test/v1/chat/completions".to_string(),
                include_tools: true,
                include_usage_in_stream: true,
                include_cost_accounting: false,
                send_attribution: false,
                auth_header: None,
                model: "kimi-k3".to_string(),
                messages: vec![serde_json::json!({ "role": "user", "content": "hi" })],
                tools: None,
                key: Some("sk-test".to_string()),
                reasoning_effort: None,
                max_output_tokens: None,
                usage: AiUsage::default(),
                cache: OpenAiCache::for_turn(provider, "kimi-k3", Some("run-1")),
            };
            adapter.build_request(&reqwest::Client::new()).unwrap().build().unwrap()
        };
        let go = request("opencode-go");
        assert_eq!(go.headers().get("x-opencode-session").unwrap(), "run-1");
        assert_eq!(go.headers().get("user-agent").unwrap(), crate::providers::KLIDE_AGENT);
        let router = request("openrouter");
        assert_eq!(router.headers().get("x-session-id").unwrap(), "run-1");
        assert!(router.headers().get("x-opencode-session").is_none());
        let other = request("moonshot");
        assert!(other.headers().get("x-opencode-session").is_none());
        assert!(other.headers().get("x-session-id").is_none());
        assert!(other.headers().get("user-agent").is_none());
    }

    #[test]
    fn a_named_auth_header_carries_the_key_instead_of_authorization() {
        let bearer = build_flagged_request(false, false);
        assert_eq!(bearer.headers().get("authorization").unwrap(), "Bearer sk-test");

        let adapter_request = |header: Option<&'static str>| {
            let adapter = OpenAiAdapter {
        stop_reason: None,
                allowed_models: Vec::new(),
                answered_model: None,
                provider: "cloudflare-ai-gateway".to_string(),
                chat_url: "https://example.test/v1/chat/completions".to_string(),
                include_tools: true,
                include_usage_in_stream: false,
                include_cost_accounting: false,
                send_attribution: false,
                auth_header: header,
                model: "openai/gpt-test".to_string(),
                messages: vec![serde_json::json!({ "role": "user", "content": "hi" })],
                tools: None,
                key: Some("cf-token".to_string()),
                reasoning_effort: None,
                max_output_tokens: None,
                usage: AiUsage::default(),
                cache: Default::default(),
            };
            adapter.build_request(&reqwest::Client::new()).unwrap().build().unwrap()
        };
        let gateway = adapter_request(Some("cf-aig-authorization"));
        assert_eq!(gateway.headers().get("cf-aig-authorization").unwrap(), "Bearer cf-token");
        // The upstream's own `Authorization` is left for the gateway's stored keys.
        assert!(gateway.headers().get("authorization").is_none());
    }

    #[test]
    fn openai_accumulates_content_across_chunks() {
        let lines = [
            r#"data: {"choices":[{"index":0,"delta":{"content":"Hel"}}]}"#,
            r#"data: {"choices":[{"index":0,"delta":{"content":"lo "}}]}"#,
            r#"data: {"choices":[{"index":0,"delta":{"content":"there"}}]}"#,
            r#"data: [DONE]"#,
        ];
        let (content, thinking, tools, chunks) = run_openai(&lines);
        assert_eq!(content, "Hello there");
        assert!(thinking.is_none());
        assert!(tools.is_empty());
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].content, "Hel");
    }

    #[test]
    fn openai_splits_think_tags_into_thinking() {
        let lines = [
            r#"data: {"choices":[{"index":0,"delta":{"content":"<think>checking MLX</think>\nAnswer"}}]}"#,
            r#"data: [DONE]"#,
        ];
        let (content, thinking, tools, _chunks) = run_openai(&lines);
        assert_eq!(content, "Answer");
        assert_eq!(thinking.as_deref(), Some("checking MLX"));
        assert!(tools.is_empty());
    }

    #[test]
    fn openai_streams_reasoning_content_as_thinking() {
        // Reasoning models (DeepSeek/vLLM/Ollama) put the chain-of-thought in
        // a separate `reasoning_content` field that must surface as thinking,
        // streamed live, while `content` stays the visible answer. The
        // `reasoning` alias (OpenRouter) is accepted too.
        let lines = [
            r#"data: {"choices":[{"delta":{"reasoning_content":"Let me "}}]}"#,
            r#"data: {"choices":[{"delta":{"reasoning":"think…"}}]}"#,
            r#"data: {"choices":[{"delta":{"content":"42"}}]}"#,
            r#"data: [DONE]"#,
        ];
        let (content, thinking, tools, chunks) = run_openai(&lines);
        assert_eq!(content, "42");
        assert_eq!(thinking.as_deref(), Some("Let me think…"));
        assert!(tools.is_empty());
        // Reasoning streams live on the thinking channel, separate from content.
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].thinking, "Let me ");
        assert_eq!(chunks[0].content, "");
        assert_eq!(chunks[2].content, "42");
        assert_eq!(chunks[2].thinking, "");
    }

    #[test]
    fn openai_stitches_streamed_tool_call_args() {
        // Mimics what the OpenAI Chat Completions API sends when streaming
        // a tool call: `index` ties the deltas together, `arguments` arrives
        // as a sequence of JSON fragments that have to be concatenated
        // before they're valid JSON.
        let lines = [
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{\"pa"}}]}}]}"#,
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\":"}}]}}]}"#,
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"x.rs\"}"}}]}}]}"#,
            r#"data: [DONE]"#,
        ];
        let (content, thinking, tools, chunks) = run_openai(&lines);
        assert!(content.is_empty());
        assert!(thinking.is_none());
        assert!(chunks.is_empty());
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["id"], "call_1");
        assert_eq!(tools[0]["function"]["name"], "read");
        let args: serde_json::Value =
            serde_json::from_str(tools[0]["function"]["arguments"].as_str().unwrap()).unwrap();
        assert_eq!(args["path"], "x.rs");
    }

    #[test]
    fn openai_accepts_complete_message_tool_calls_from_local_servers() {
        // Some OpenAI-compatible local servers send a complete assistant
        // `message` chunk instead of streaming `delta.tool_calls`. MLX can
        // use this shape when it has already parsed a full tool call.
        let lines = [
            r#"data: {"choices":[{"message":{"role":"assistant","content":"","tool_calls":[{"id":"call_mlx_1","type":"function","function":{"name":"read_file","arguments":{"path":"src/App.tsx"}}},{"type":"function","function":{"name":"list_dir","arguments":{"path":"src"}}}]}}]}"#,
            r#"data: [DONE]"#,
        ];
        let (content, thinking, tools, chunks) = run_openai(&lines);
        assert!(content.is_empty());
        assert!(thinking.is_none());
        assert!(chunks.is_empty());
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0]["id"], "call_mlx_1");
        assert_eq!(tools[0]["function"]["name"], "read_file");
        assert_eq!(tools[1]["function"]["name"], "list_dir");
        let first_args: serde_json::Value =
            serde_json::from_str(tools[0]["function"]["arguments"].as_str().unwrap()).unwrap();
        let second_args: serde_json::Value =
            serde_json::from_str(tools[1]["function"]["arguments"].as_str().unwrap()).unwrap();
        assert_eq!(first_args["path"], "src/App.tsx");
        assert_eq!(second_args["path"], "src");
    }

    #[test]
    fn openai_ignores_prefixless_and_done_lines() {
        let (content, thinking, tools, chunks) =
            run_openai(&["event: ping", ":heartbeat", "data: [DONE]", ""]);
        assert!(content.is_empty());
        assert!(thinking.is_none());
        assert!(tools.is_empty());
        assert!(chunks.is_empty());
    }

    #[test]
    fn openai_surfaces_mid_stream_error() {
        let mut adapter = OpenAiAdapter {
            stop_reason: None,
            allowed_models: Vec::new(),
            answered_model: None,
            provider: "mistral".to_string(),
            chat_url: "https://api.mistral.ai/v1/chat/completions".to_string(),
            include_tools: true,
            include_usage_in_stream: false,
            include_cost_accounting: false,
            send_attribution: false,
            auth_header: None,
            model: "mistral-large".to_string(),
            messages: vec![],
            tools: None,
            key: Some("k".to_string()),
            reasoning_effort: None,
            max_output_tokens: None,
            usage: AiUsage::default(),cache: Default::default(),
        };
        let mut content = String::new();
        let mut thinking = String::new();
        let mut tools: Vec<OpenAiToolAcc> = Vec::new();
        let rec = Recorder::default();
        let err = adapter
            .parse_line(
                r#"data: {"error":{"message":"rate limited"}}"#,
                &mut content,
                &mut thinking,
                &mut tools,
                &rec.as_sink(),
            )
            .unwrap_err();
        assert!(err.contains("mistral"), "provider tag missing: {err}");
        assert!(err.contains("rate limited"), "got: {err}");
        let err = adapter
            .parse_line(
                r#"data: {"error":"generation failed"}"#,
                &mut content,
                &mut thinking,
                &mut tools,
                &rec.as_sink(),
            )
            .unwrap_err();
        assert_eq!(err, "mistral error: generation failed");
        // An upstream's own status rides along when the aggregator gives one.
        let err = adapter
            .parse_line(
                r#"data: {"error":{"code":502,"message":"Provider disconnected"}}"#,
                &mut content,
                &mut thinking,
                &mut tools,
                &rec.as_sink(),
            )
            .unwrap_err();
        assert!(err.ends_with("Provider disconnected (HTTP 502)"), "got: {err}");
    }

    fn run_anthropic(lines: &[&str]) -> (String, Vec<serde_json::Value>, Vec<StreamChunk>) {
        let mut adapter = AnthropicAdapter {
            model: "claude-sonnet-4-6".to_string(),
            messages: vec![],
            tools: None,
            key: "sk-ant-test".to_string(),
            thinking: AnthropicThinking::Default,
            usage: AiUsage::default(),
            stop_reason: None,
            max_output_tokens: ANTHROPIC_MAX_OUTPUT_TOKENS,
            full_cache_shape: true,
            hour_conversation: true,
            input_uncached: 0,
            input_cache_read: 0,
            input_cache_write: 0,
        };
        let mut content = String::new();
        let mut thinking = String::new();
        let mut tools: Vec<AnthropicToolAcc> = Vec::new();
        let rec = Recorder::default();
        for line in lines {
            adapter
                .parse_line(
                    line,
                    &mut content,
                    &mut thinking,
                    &mut tools,
                    &rec.as_sink(),
                )
                .unwrap();
        }
        let response = adapter.finalize_response(content, thinking, tools);
        (response.content, response.tool_calls, rec.record())
    }

    #[test]
    fn anthropic_text_stream_round_trip() {
        let lines = [
            r#"data: {"type":"message_start","message":{"id":"m_1"}}"#,
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" there"}}"#,
            r#"data: {"type":"content_block_stop","index":0}"#,
            r#"data: {"type":"message_stop"}"#,
        ];
        let (content, tools, chunks) = run_anthropic(&lines);
        assert_eq!(content, "Hello there");
        assert!(tools.is_empty());
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].content, "Hello");
        assert_eq!(chunks[1].content, " there");
    }

    #[test]
    fn anthropic_request_body_includes_thinking_budget_when_configured() {
        let adapter = AnthropicAdapter {
            model: "claude-haiku-4-5".to_string(),
            messages: vec![serde_json::json!({ "role": "user", "content": "hi" })],
            tools: None,
            key: "sk-ant-test".to_string(),
            thinking: AnthropicThinking::Budget(4096),
            usage: AiUsage::default(),
            stop_reason: None,
            max_output_tokens: ANTHROPIC_MAX_OUTPUT_TOKENS,
            full_cache_shape: true,
            hour_conversation: true,
            input_uncached: 0,
            input_cache_read: 0,
            input_cache_write: 0,
        };
        let request = adapter
            .build_request(&reqwest::Client::new())
            .unwrap()
            .build()
            .unwrap();
        let body = request.body().and_then(|b| b.as_bytes()).unwrap();
        let value: serde_json::Value = serde_json::from_slice(body).unwrap();
        assert_eq!(value["thinking"]["type"], "enabled");
        assert_eq!(value["thinking"]["budget_tokens"], 4096);
        assert_eq!(value["max_tokens"], ANTHROPIC_MAX_OUTPUT_TOKENS, "thinking spends from the budget, it is not added to it");
    }

    #[test]
    fn current_claude_models_think_adaptively_and_old_ones_on_a_budget() {
        let adaptive = |effort: &str| AnthropicThinking::Adaptive { effort: Some(effort.into()), summarized: true };
        assert_eq!(anthropic_thinking("claude-sonnet-5-5", Some("high")), adaptive("high"));
        assert_eq!(anthropic_thinking("claude-opus-5-5", Some("minimal")), adaptive("low"));
        assert_eq!(anthropic_thinking("claude-fable-5-1", Some("max")), adaptive("max"));
        assert_eq!(anthropic_thinking("claude-opus-4-7", Some("xhigh")), adaptive("xhigh"));
        assert_eq!(
            anthropic_thinking("claude-sonnet-4-6", Some("medium")),
            AnthropicThinking::Adaptive { effort: Some("medium".into()), summarized: false },
            "4.6 summarizes by default and predates `display`"
        );
        assert_eq!(anthropic_thinking("claude-haiku-4-5", Some("medium")), AnthropicThinking::Budget(4096));
        assert_eq!(anthropic_thinking("claude-sonnet-4-20250514", Some("low")), AnthropicThinking::Budget(2048), "a date is not a minor version");
        assert_eq!(anthropic_thinking("claude-3-7-sonnet-latest", Some("high")), AnthropicThinking::Budget(8192));
        assert_eq!(anthropic_thinking("claude-opus-5-5", None), AnthropicThinking::Default);
        assert_eq!(anthropic_thinking("claude-opus-5-5", Some("off")), AnthropicThinking::Default, "thinking can't be disabled there; the model's default stands");
    }

    #[test]
    fn adaptive_thinking_sends_effort_in_output_config() {
        let adapter = AnthropicAdapter {
            model: "claude-sonnet-5-5".to_string(),
            messages: vec![serde_json::json!({ "role": "user", "content": "hi" })],
            tools: None,
            key: "k".to_string(),
            thinking: anthropic_thinking("claude-sonnet-5-5", Some("high")),
            usage: AiUsage::default(),
            stop_reason: None,
            max_output_tokens: 1024,
            full_cache_shape: true,
            hour_conversation: true,
            input_uncached: 0,
            input_cache_read: 0,
            input_cache_write: 0,
        };
        let request = adapter.build_request(&reqwest::Client::new()).unwrap().build().unwrap();
        let body: serde_json::Value = serde_json::from_slice(request.body().and_then(|b| b.as_bytes()).unwrap()).unwrap();
        assert_eq!(body["thinking"], serde_json::json!({ "type": "adaptive", "display": "summarized" }));
        assert_eq!(body["output_config"]["effort"], "high");
        assert!(body["thinking"].get("budget_tokens").is_none());
    }

    #[test]
    fn anthropic_reads_the_limit_a_model_states() {
        assert_eq!(
            anthropic_allowed_output_tokens(r#"Anthropic returned 400 Bad Request: {"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 128000 > 64000, which is the maximum allowed number of output tokens for claude-sonnet-4-5"}}"#),
            Some(64_000)
        );
        assert_eq!(anthropic_allowed_output_tokens("Anthropic returned 429 Too Many Requests"), None);
        assert_eq!(anthropic_allowed_output_tokens("max_tokens: something else entirely"), None);
    }

    #[test]
    fn anthropic_tool_call_cut_off_at_the_output_cap_is_dropped_out_loud() {
        // The JSON never closes; the closing delta says max_tokens. Passing the
        // half-call on would fail as malformed; dropping it silently left a
        // worker "done" with nothing. The reply must say what happened.
        let lines = [
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"write_file"}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"src/time.test.ts\",\"content\":\"import { describe"}}"#,
            r#"data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":4096}}"#,
        ];
        let (content, tools, _chunks) = run_anthropic(&lines);
        assert!(tools.is_empty(), "a half call is not a call");
        assert!(content.contains("output limit"), "{content}");
        assert!(content.contains("write_file"), "{content}");
        assert!(content.contains("4096"), "{content}");
    }

    #[test]
    fn anthropic_capped_reply_with_nothing_readable_says_so() {
        // 16k tokens streamed into a block the adapter does not read, then
        // max_tokens. The old result was an empty message and a "done" run.
        let lines = [
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"mystery_block"}}"#,
            r#"data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":16384}}"#,
        ];
        let (content, tools, _chunks) = run_anthropic(&lines);
        assert!(tools.is_empty());
        assert!(content.contains("output limit") && content.contains("16384"), "{content}");
        assert!(content.contains("nothing was done"), "{content}");
    }

    #[test]
    fn anthropic_whole_tool_call_survives_a_max_tokens_stop() {
        // Cut off *after* the call closed — the call is real, only the prose
        // after it is missing.
        let lines = [
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file"}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"a.rs\"}"}}"#,
            r#"data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":4096}}"#,
        ];
        let (content, tools, _chunks) = run_anthropic(&lines);
        assert_eq!(tools.len(), 1);
        assert!(content.is_empty(), "{content}");
    }

    #[test]
    fn anthropic_streams_thinking_delta_separate_from_text() {
        // Extended thinking arrives as `thinking_delta` blocks; they must
        // stream on the thinking channel, not pollute the visible content.
        let lines = [
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"weigh "}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"options"}}"#,
            r#"data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Done"}}"#,
            r#"data: {"type":"message_stop"}"#,
        ];
        let (content, _tools, chunks) = run_anthropic(&lines);
        assert_eq!(content, "Done");
        let thinking: String = chunks.iter().map(|c| c.thinking.as_str()).collect();
        assert_eq!(thinking, "weigh options");
        let visible: String = chunks.iter().map(|c| c.content.as_str()).collect();
        assert_eq!(visible, "Done");
    }

    #[test]
    fn anthropic_tool_use_args_assembled_from_partial_json() {
        let lines = [
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"write_file"}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":"}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\"a.rs\","}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\"old_str\":"}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"null}"}}"#,
        ];
        let (content, tools, chunks) = run_anthropic(&lines);
        assert!(content.is_empty());
        assert!(chunks.is_empty());
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["id"], "toolu_1");
        assert_eq!(tools[0]["function"]["name"], "write_file");
        let args: serde_json::Value =
            serde_json::from_str(tools[0]["function"]["arguments"].as_str().unwrap()).unwrap();
        assert_eq!(args["path"], "a.rs");
        assert!(args.get("old_str").is_some());
    }

    #[test]
    fn anthropic_surfaces_mid_stream_error_event() {
        let mut adapter = AnthropicAdapter {
            model: "claude-sonnet-4-6".to_string(),
            messages: vec![],
            tools: None,
            key: "k".to_string(),
            thinking: AnthropicThinking::Default,
            usage: AiUsage::default(),
            stop_reason: None,
            max_output_tokens: ANTHROPIC_MAX_OUTPUT_TOKENS,
            full_cache_shape: true,
            hour_conversation: true,
            input_uncached: 0,
            input_cache_read: 0,
            input_cache_write: 0,
        };
        let mut content = String::new();
        let mut thinking = String::new();
        let mut tools: Vec<AnthropicToolAcc> = Vec::new();
        let rec = Recorder::default();
        let err = adapter
            .parse_line(
                r#"data: {"type":"error","error":{"type":"overloaded_error","message":"server is overloaded"}}"#,
                &mut content,
                &mut thinking,
                &mut tools,
                &rec.as_sink(),
            )
            .unwrap_err();
        assert!(err.contains("Anthropic"), "got: {err}");
        assert!(err.contains("overloaded"), "got: {err}");
    }

    #[test]
    fn anthropic_finalize_skips_empty_tool_blocks() {
        // A text-only response must not surface a phantom tool call.
        let adapter = AnthropicAdapter {
            model: "claude-sonnet-4-6".to_string(),
            messages: vec![],
            tools: None,
            key: "k".to_string(),
            thinking: AnthropicThinking::Default,
            usage: AiUsage::default(),
            stop_reason: None,
            max_output_tokens: ANTHROPIC_MAX_OUTPUT_TOKENS,
            full_cache_shape: true,
            hour_conversation: true,
            input_uncached: 0,
            input_cache_read: 0,
            input_cache_write: 0,
        };
        let content = String::new();
        let thinking = String::new();
        let tools: Vec<AnthropicToolAcc> = vec![AnthropicToolAcc::default()];
        let response = adapter.finalize_response(content, thinking, tools);
        assert!(response.tool_calls.is_empty());
    }

    // ── Prompt caching ──

    fn anthropic_body(model: &str, messages: Vec<serde_json::Value>, tools: Option<Vec<serde_json::Value>>) -> serde_json::Value {
        let adapter = AnthropicAdapter {
            model: model.to_string(),
            messages,
            tools,
            key: "sk-ant-test".to_string(),
            thinking: AnthropicThinking::Default,
            usage: AiUsage::default(),
            stop_reason: None,
            max_output_tokens: ANTHROPIC_MAX_OUTPUT_TOKENS,
            full_cache_shape: true,
            hour_conversation: true,
            input_uncached: 0,
            input_cache_read: 0,
            input_cache_write: 0,
        };
        let request = adapter.build_request(&reqwest::Client::new()).unwrap().build().unwrap();
        serde_json::from_slice(request.body().and_then(|b| b.as_bytes()).unwrap()).unwrap()
    }

    /// The request with every `cache_control` removed: the moving markers
    /// differ between requests by design and are not part of what must match.
    fn without_markers(mut value: serde_json::Value) -> serde_json::Value {
        fn strip(v: &mut serde_json::Value) {
            match v {
                serde_json::Value::Object(map) => {
                    map.remove("cache_control");
                    map.values_mut().for_each(strip);
                }
                serde_json::Value::Array(items) => items.iter_mut().for_each(strip),
                _ => {}
            }
        }
        strip(&mut value);
        value
    }

    fn markers(body: &serde_json::Value) -> Vec<(String, Option<String>)> {
        let mut out = Vec::new();
        fn walk(v: &serde_json::Value, path: String, out: &mut Vec<(String, Option<String>)>) {
            match v {
                serde_json::Value::Object(map) => {
                    if let Some(control) = map.get("cache_control") {
                        out.push((path.clone(), control["ttl"].as_str().map(str::to_string)));
                    }
                    for (k, v) in map {
                        walk(v, format!("{path}.{k}"), out);
                    }
                }
                serde_json::Value::Array(items) => {
                    for (i, v) in items.iter().enumerate() {
                        walk(v, format!("{path}[{i}]"), out);
                    }
                }
                _ => {}
            }
        }
        walk(body, String::new(), &mut out);
        out
    }

    fn tool_schema(name: &str) -> serde_json::Value {
        serde_json::json!({ "type": "function", "function": { "name": name, "description": "d", "parameters": { "type": "object", "properties": {} } } })
    }

    /// One Run's requests as the loop builds them: the operator's message and a
    /// TODO snapshot, then a tool turn, then a refreshed snapshot and a nudge.
    fn loop_requests() -> Vec<Vec<serde_json::Value>> {
        let sys = serde_json::json!({ "role": "system", "content": "You are Kit." });
        let user = serde_json::json!({ "role": "user", "content": "fix the bug" });
        let todo = serde_json::json!({ "role": "system", "content": "[TODO list]\n- [ ] fix" });
        let call = serde_json::json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "c1", "type": "function", "function": { "name": "read_file", "arguments": "{\"path\":\"a.rs\"}" } }] });
        let result = serde_json::json!({ "role": "tool", "content": "fn main() {}", "name": "read_file", "tool_call_id": "c1" });
        let todo2 = serde_json::json!({ "role": "system", "content": "[TODO list]\n- [x] fix" });
        let answer = serde_json::json!({ "role": "assistant", "content": "Done." });
        let follow_up = serde_json::json!({ "role": "user", "content": "thanks, now the docs" });
        let first = vec![sys, user, todo];
        let mut second = first.clone();
        second.extend([call, result]);
        let mut third = second.clone();
        third.push(todo2);
        let mut fourth = third.clone();
        fourth.extend([answer, follow_up]);
        vec![first, second, third, fourth]
    }

    #[test]
    fn each_request_opens_with_the_previous_one_byte_for_byte() {
        // The whole point of a prompt cache: request N+1 must start with every
        // byte of request N. A later system message hoisted into the top-level
        // `system` breaks that at position 0 — the bug this guards.
        for model in ["claude-opus-5-5", "claude-sonnet-4-6"] {
            let tools = Some(vec![tool_schema("read_file"), tool_schema("write_file")]);
            let bodies: Vec<_> = loop_requests()
                .into_iter()
                .map(|m| without_markers(anthropic_body(model, m, tools.clone())))
                .collect();
            for pair in bodies.windows(2) {
                assert_eq!(pair[0]["system"], pair[1]["system"], "{model}: system moved");
                assert_eq!(pair[0]["tools"], pair[1]["tools"], "{model}: tools moved");
                let (before, after) = (pair[0]["messages"].as_array().unwrap(), pair[1]["messages"].as_array().unwrap());
                assert!(after.len() >= before.len(), "{model}: history shrank");
                // Every whole turn but the last is fixed; the last may only
                // grow (the next tool results join that same user turn).
                assert_eq!(&after[..before.len() - 1], &before[..before.len() - 1], "{model}: an earlier turn changed");
                let (last_before, same_turn) = (&before[before.len() - 1], &after[before.len() - 1]);
                assert_eq!(last_before["role"], same_turn["role"], "{model}");
                match (last_before["content"].as_array(), same_turn["content"].as_array()) {
                    (Some(old), Some(new)) => assert_eq!(&new[..old.len()], &old[..], "{model}: the open turn was rewritten"),
                    _ => assert_eq!(last_before, same_turn, "{model}"),
                }
            }
            assert_eq!(bodies[0]["system"][0]["text"], "You are Kit.", "{model}: only the first message is the system prompt");
        }
    }

    #[test]
    fn a_later_system_message_stays_where_it_was_added() {
        let requests = loop_requests();
        // A model that reads system turns gets one, after the user turn.
        let body = anthropic_body("claude-opus-5-5", requests[0].clone(), None);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages[0]["role"], "user");
        assert_eq!(messages[1], serde_json::json!({ "role": "system", "content": "[TODO list]\n- [ ] fix" }));
        // An older model reads it as fenced text in the user turn it follows.
        let body = anthropic_body("claude-sonnet-4-6", requests[0].clone(), None);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["content"][1]["text"], "<system-reminder>\n[TODO list]\n- [ ] fix\n</system-reminder>");
        // A system turn followed by a user turn would be refused: fenced.
        let mut odd = requests[3].clone();
        odd.insert(odd.len() - 1, serde_json::json!({ "role": "system", "content": "note" }));
        let body = anthropic_body("claude-opus-5-5", odd, None);
        let last = body["messages"].as_array().unwrap().last().unwrap().clone();
        assert_eq!(last["role"], "user");
        assert!(last["content"][0]["text"].as_str().unwrap().contains("note"));
    }

    fn anthropic_body_headless(messages: Vec<serde_json::Value>, tools: Option<Vec<serde_json::Value>>) -> serde_json::Value {
        let adapter = AnthropicAdapter {
            model: "claude-opus-5-5".to_string(),
            messages,
            tools,
            key: "k".to_string(),
            thinking: AnthropicThinking::Default,
            usage: AiUsage::default(),
            stop_reason: None,
            max_output_tokens: 1024,
            full_cache_shape: true,
            hour_conversation: false,
            input_uncached: 0,
            input_cache_read: 0,
            input_cache_write: 0,
        };
        let request = adapter.build_request(&reqwest::Client::new()).unwrap().build().unwrap();
        serde_json::from_slice(request.body().and_then(|b| b.as_bytes()).unwrap()).unwrap()
    }

    #[test]
    fn a_conversation_is_cached_on_one_lifetime() {
        let tools = Some(vec![tool_schema("read_file")]);
        let requests = loop_requests();
        let hour = Some("1h".to_string());
        // A person's conversation: everything on the hour — an hour
        // breakpoint can't read a five-minute entry, so mixing them would
        // rewrite the tool loop at every new message.
        let first = anthropic_body("claude-opus-5-5", requests[0].clone(), tools.clone());
        assert_eq!(markers(&first), vec![
            (".messages[0].content[0]".to_string(), hour.clone()),
            (".system[0]".to_string(), hour.clone()),
        ]);
        let third = anthropic_body("claude-opus-5-5", requests[2].clone(), tools.clone());
        assert_eq!(markers(&third), vec![
            (".messages[0].content[0]".to_string(), hour.clone()),
            (".messages[3].content[0]".to_string(), hour.clone()),
            (".system[0]".to_string(), hour.clone()),
        ], "the boundary and the tool-result tail");
        // A headless Run: the shared prefix on the hour, its loop on five minutes.
        let headless = anthropic_body_headless(requests[2].clone(), tools.clone());
        assert_eq!(markers(&headless), vec![
            (".messages[3].content[0]".to_string(), None),
            (".system[0]".to_string(), hour.clone()),
        ]);
        // No system prompt: the tools carry the prefix marker.
        let bare = anthropic_body("claude-opus-5-5", vec![serde_json::json!({ "role": "user", "content": "hi" })], tools);
        assert_eq!(bare["tools"][0]["cache_control"]["ttl"], "1h");
    }

    #[test]
    fn the_retry_shape_is_plain() {
        let adapter_body = |full: bool| {
            let adapter = AnthropicAdapter {
                model: "claude-opus-5-5".to_string(),
                messages: loop_requests()[2].clone(),
                tools: Some(vec![tool_schema("read_file")]),
                key: "k".to_string(),
                thinking: AnthropicThinking::Default,
                usage: AiUsage::default(),
                stop_reason: None,
                max_output_tokens: 1024,
                full_cache_shape: full,
                hour_conversation: true,
                input_uncached: 0,
                input_cache_read: 0,
                input_cache_write: 0,
            };
            let request = adapter.build_request(&reqwest::Client::new()).unwrap().build().unwrap();
            serde_json::from_slice::<serde_json::Value>(request.body().and_then(|b| b.as_bytes()).unwrap()).unwrap()
        };
        let plain = adapter_body(false);
        assert!(markers(&plain).iter().all(|(_, ttl)| ttl.is_none()), "no hour TTL");
        assert!(plain["messages"].as_array().unwrap().iter().all(|m| m["role"] != "system"), "no system turns");
        assert!(anthropic_refused_cache_shape("Anthropic returned 400: role 'system' is not supported on this model"));
        assert!(anthropic_refused_cache_shape("Anthropic returned 400: cache_control.ttl: invalid value"));
        assert!(!anthropic_refused_cache_shape("Anthropic returned 429 Too Many Requests"));
    }

    #[test]
    fn anthropic_prompt_is_every_part_the_cache_counted() {
        let lines = [
            r#"data: {"type":"message_start","message":{"id":"m_1","usage":{"input_tokens":120,"cache_read_input_tokens":40000,"cache_creation_input_tokens":2000,"cache_creation":{"ephemeral_5m_input_tokens":1500,"ephemeral_1h_input_tokens":500},"output_tokens":1}}}"#,
            r#"data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}"#,
        ];
        let mut adapter = AnthropicAdapter {
            model: "claude-opus-5-5".to_string(),
            messages: vec![],
            tools: None,
            key: "k".to_string(),
            thinking: AnthropicThinking::Default,
            usage: AiUsage::default(),
            stop_reason: None,
            max_output_tokens: 1024,
            full_cache_shape: true,
            hour_conversation: true,
            input_uncached: 0,
            input_cache_read: 0,
            input_cache_write: 0,
        };
        let (mut content, mut thinking, mut tools) = (String::new(), String::new(), Vec::new());
        let rec = Recorder::default();
        for line in lines {
            adapter.parse_line(line, &mut content, &mut thinking, &mut tools, &rec.as_sink()).unwrap();
        }
        let usage = adapter.finalize_response(content, thinking, tools).usage.unwrap();
        assert_eq!(usage.prompt_tokens, Some(42_120), "the gauge reads the whole prompt");
        assert_eq!(usage.cache_read_tokens, Some(40_000));
        assert_eq!(usage.cache_write_tokens, Some(2_000));
        assert_eq!(usage.cache_write_long_tokens, Some(500));
        assert_eq!(usage.completion_tokens, Some(42));
    }

    #[test]
    fn openai_wire_reads_the_cached_share() {
        let parse = |provider: &str, line: &str| {
            let mut adapter = OpenAiAdapter {
            stop_reason: None,
                allowed_models: Vec::new(),
                answered_model: None,
                provider: provider.to_string(),
                chat_url: String::new(),
                include_tools: true,
                include_usage_in_stream: true,
                include_cost_accounting: false,
                send_attribution: false,
                auth_header: None,
                model: "m".to_string(),
                messages: vec![],
                tools: None,
                key: None,
                reasoning_effort: None,
                max_output_tokens: None,
                cache: OpenAiCache::default(),
                usage: AiUsage::default(),
            };
            let (mut content, mut thinking, mut tools) = (String::new(), String::new(), Vec::new());
            let rec = Recorder::default();
            adapter.parse_line(line, &mut content, &mut thinking, &mut tools, &rec.as_sink()).unwrap();
            adapter.usage
        };
        let openai = parse("openai", r#"data: {"choices":[],"usage":{"prompt_tokens":9000,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":8192}}}"#);
        assert_eq!((openai.prompt_tokens, openai.cache_read_tokens), (Some(9000), Some(8192)));
        let deepseek = parse("deepseek", r#"data: {"choices":[],"usage":{"prompt_tokens":5000,"completion_tokens":10,"prompt_cache_hit_tokens":4096,"prompt_cache_miss_tokens":904}}"#);
        assert_eq!(deepseek.cache_read_tokens, Some(4096));
        let openrouter = parse("openrouter", r#"data: {"choices":[],"usage":{"prompt_tokens":5000,"completion_tokens":10,"cost":0.01,"prompt_tokens_details":{"cached_tokens":0,"cache_write_tokens":4800}}}"#);
        assert_eq!((openrouter.cache_read_tokens, openrouter.cache_write_tokens), (Some(0), Some(4800)));
    }

    #[test]
    fn openai_cache_hints_go_only_where_they_are_read() {
        let hints = OpenAiCache::for_turn("openai", "gpt-5", Some("run-1"));
        assert_eq!(hints.key.as_deref(), Some("run-1"));
        assert!(!hints.breakpoints);
        assert!(OpenAiCache::for_turn("mistral", "mistral-large", Some("run-1")).key.is_none(), "a strict endpoint never sees the field");
        assert!(OpenAiCache::for_turn("openrouter", "anthropic/claude-opus-5-5", None).breakpoints);
        assert!(!OpenAiCache::for_turn("openrouter", "deepseek/deepseek-v4", None).breakpoints, "automatic caches need no markers");
        let session = |provider: &str, run: Option<&str>| OpenAiCache::for_turn(provider, "kimi-k3", run).session;
        assert_eq!(session("opencode-go", Some("run-1")), Some(("x-opencode-session", "run-1".to_string())));
        assert_eq!(session("openrouter", Some("run-1")), Some(("x-session-id", "run-1".to_string())));
        assert!(session("openrouter", None).is_none(), "a one-off call is no conversation");
        for unsendable in ["", "run 1", "run\n1", "ré", "r".repeat(257).as_str()] {
            assert!(session("openrouter", Some(unsendable)).is_none(), "{unsendable:?} must not fail the turn");
        }
        assert!(session("mistral", Some("run-1")).is_none());
        let one_off = || session("opencode-go", None).unwrap().1;
        assert!(one_off().starts_with("klide-") && one_off() != one_off(), "Go refuses a request with no session");

        let mut messages = vec![
            serde_json::json!({ "role": "system", "content": "You are Kit." }),
            serde_json::json!({ "role": "user", "content": "hi" }),
            serde_json::json!({ "role": "assistant", "content": "", "tool_calls": [] }),
            serde_json::json!({ "role": "tool", "content": "result", "tool_call_id": "c1" }),
        ];
        mark_openai_breakpoints(&mut messages);
        assert_eq!(messages[0]["content"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(messages[3]["content"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(messages[1]["content"], "hi", "only the newest turn is marked");
    }


    /// Opt-in: exercise the real native adapter with a structured tool
    /// exchange, then continue it without rewriting that history. Uses an
    /// installed model only; no tool is executed and no model is downloaded.
    #[tokio::test]
    #[ignore = "calls a local Ollama server with an installed tool-capable model"]
    async fn live_ollama_structured_continuation() {
        let model = std::env::var("KLIDE_LIVE_OLLAMA_MODEL").unwrap_or_else(|_| "pierreprudh/klide-8b".into());
        let tools = Some(vec![serde_json::json!({"type":"function", "function":{
            "name":"read_file", "description":"Read a file", "parameters":{
                "type":"object", "properties":{"path":{"type":"string"}}, "required":["path"]
            }
        }})]);
        let mut messages = vec![
            serde_json::json!({"role":"system", "content":"Answer briefly using the tool result already provided. Do not call a tool again."}),
            serde_json::json!({"role":"user", "content":"Read token.txt and tell me its exact contents."}),
            serde_json::json!({"role":"assistant", "content":"", "tool_calls":[
                {"id":"read_token", "type":"function", "function":{"name":"read_file", "arguments":"{\"path\":\"token.txt\"}"}}
            ]}),
            serde_json::json!({"role":"tool", "name":"read_file", "tool_call_id":"read_token", "content":"cache-proof-alpha"}),
        ];
        let channel = Channel::new(|_| Ok(()));
        for turn in 0..2 {
            let response = ollama_chat(model.clone(), messages.clone(), tools.clone(), Some(8192), Some(96), Some("off".into()), &channel).await.expect("native tool history accepted");
            assert!(response.tool_calls.is_empty(), "the existing result should be reused");
            assert!(response.content.contains("cache-proof-alpha"), "turn {turn}: {}", response.content);
            eprintln!("Ollama turn {turn}: prompt={}, cached={:?}", response.usage.as_ref().and_then(|u| u.prompt_tokens).unwrap_or(0), response.usage.as_ref().and_then(|u| u.cache_read_tokens));
            messages.push(serde_json::json!({"role":"assistant", "content":response.content}));
            messages.push(serde_json::json!({"role":"user", "content":"Repeat the exact token from that same result."}));
        }
    }

    /// Live: the request shape Anthropic accepts, and the cache it builds.
    /// Opt-in and billed (three short requests on a small model, well under a
    /// cent): `ANTHROPIC_API_KEY=… cargo test --lib live_anthropic_prompt_cache -- --ignored`.
    /// `KLIDE_LIVE_ANTHROPIC_MODEL` picks another model.
    #[tokio::test]
    #[ignore = "calls the Anthropic API with a real key"]
    async fn live_anthropic_prompt_cache() {
        let key = std::env::var("ANTHROPIC_API_KEY").expect("ANTHROPIC_API_KEY");
        let model = std::env::var("KLIDE_LIVE_ANTHROPIC_MODEL").unwrap_or_else(|_| "claude-haiku-5-5".into());
        // A system prompt comfortably past every model's cacheable minimum,
        // with a nonce so a previous run's entry can't answer for this one.
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let rules: String = (0..400).map(|i| format!("Rule {i}: keep answers short and exact.\n")).collect();
        let system = format!("You are Kit. Session {nonce}.\n{rules}");
        let tools = Some(vec![tool_schema("read_file")]);
        let mut requests = loop_requests();
        for messages in &mut requests {
            messages[0] = serde_json::json!({ "role": "system", "content": system });
        }
        let channel = Channel::new(|_| Ok(()));
        let mut usages = Vec::new();
        for messages in [&requests[0], &requests[2], &requests[3]] {
            let response = anthropic_chat(key.clone(), model.clone(), messages.clone(), tools.clone(), None, true, &channel)
                .await
                .expect("Anthropic accepts the cache shape");
            let usage = response.usage.expect("usage");
            eprintln!(
                "prompt {:?} read {:?} write {:?} (1h {:?})",
                usage.prompt_tokens, usage.cache_read_tokens, usage.cache_write_tokens, usage.cache_write_long_tokens
            );
            usages.push(usage);
        }
        assert!(usages[0].cache_write_tokens.unwrap_or(0) > 0, "the first request writes the prefix");
        assert!(usages[0].cache_write_long_tokens.unwrap_or(0) > 0, "on the hour TTL");
        for later in &usages[1..] {
            let read = later.cache_read_tokens.unwrap_or(0);
            assert!(read * 10 >= later.prompt_tokens.unwrap() * 8, "a later request reads most of its prompt from the cache: {later:?}");
        }
    }


    /// Live: a reflection level reaches each Claude generation in the shape it
    /// accepts. Opt-in and billed (two tiny requests):
    /// `ANTHROPIC_API_KEY=… cargo test --lib live_anthropic_reflection_levels -- --ignored`.
    #[tokio::test]
    #[ignore = "calls the Anthropic API with a real key"]
    async fn live_anthropic_reflection_levels() {
        let key = std::env::var("ANTHROPIC_API_KEY").expect("ANTHROPIC_API_KEY");
        let channel = Channel::new(|_| Ok(()));
        for (model, level) in [("claude-sonnet-5-5", "high"), ("claude-haiku-4-5", "low")] {
            let messages = vec![serde_json::json!({ "role": "user", "content": "What is 17 * 23? Answer with the number." })];
            let response = anthropic_chat(key.clone(), model.into(), messages, Some(vec![tool_schema("read_file")]), Some(level.into()), true, &channel)
                .await
                .unwrap_or_else(|e| panic!("{model} at {level}: {e}"));
            eprintln!("{model} {level}: {:?} (thinking {} chars)", response.content, response.thinking.as_deref().map_or(0, str::len));
            assert!(response.content.contains("391"), "{model}: {:?}", response.content);
        }
    }

}

#[cfg(test)]
#[path = "local_inference_bench.rs"]
mod local_inference_bench;
