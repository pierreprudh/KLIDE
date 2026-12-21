//! An opt-in companion for one live desktop conversation.
//! Tailscale Serve terminates HTTPS. The local listener accepts requests only
//! for that hostname and from the Mac owner's Tailscale login.
use crate::agent::{
    transcripts::validate_run_id,
    types::{AgentContentBlock, AgentEvent, AgentMode, ToolResult},
};
use crate::pty_wire::{
    CompanionReply, Request as DaemonRequest, Response as DaemonResponse,
    COMPANION_APPROVAL_REQUIRES_MAC,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    header,
    service::service_fn,
    HeaderMap, Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    convert::Infallible,
    io::{IsTerminal, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const PORT: u16 = 8443;
const OFFER_LIFETIME: Duration = Duration::from_secs(5 * 60);
const DEVICE_LIFETIME: u64 = 30 * 24 * 60 * 60;
/// A device in use renews its lifetime at most once a day.
const RENEW_AFTER: u64 = 24 * 60 * 60;
/// The machine's phone service (`start_service`): restarts on failure and at boot.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const SERVICE: &str = "klide-phone.service";
const MAX_DEVICES: usize = 16;
/// One transcript page: enough for a long conversation in a few round trips,
/// small enough to arrive over a phone connection before the page gives up.
const PAGE_EVENTS: usize = 4000;
const PAGE_BYTES: usize = 256 * 1024;
/// Transcripts kept read between polls.
const MAX_CACHED: usize = 128;
/// The sidebar's conversations the phone lists, beside those the background
/// host holds: the newest ones, not the whole archive.
const MAX_LISTED: usize = 50;
/// Lines of a waiting edit the phone shows.
const MAX_CARD_LINES: usize = 200;
const MAX_ANSWER_BODY: usize = 8192;
const PAGE: &str = include_str!("../resources/companion/index.html");
const SCRIPT: &str = include_str!("../resources/companion/companion.js");
const STYLE: &str = include_str!("../resources/companion/companion.css");
// Still from the Moonsea scene used by the v1 pairing prototype.
const MOONSEA: &[u8] = include_bytes!("../resources/companion/moonsea.png");
const KLIDE_LIGHT: &[u8] = include_bytes!("../../public/klide-logo-light.svg");
const KLIDE_DARK: &[u8] = include_bytes!("../../public/klide-logo-dark.svg");

/// An agent's own mark, as `ProviderLogo` draws it on the desktop: bare, in
/// its colours, or in the theme's ink when the brand is one flat shape.
fn agent_mark(provider: &str, dark: bool) -> (&'static str, Bytes) {
    macro_rules! mark {
        ($file:literal) => { Bytes::from_static(include_bytes!(concat!("../../public/", $file))) };
    }
    const PNG: &str = "image/png";
    const SVG: &str = "image/svg+xml";
    let ink = if dark { "#F0EFE9" } else { "#171715" };
    let drawn = |body: &str| (SVG, Bytes::from(body.replace("INK", ink)));
    match (provider, dark) {
        // Kit: the app's own mark, as on the desktop.
        ("kit", false) => (SVG, mark!("klide-logo-light.svg")),
        ("kit", true) => (SVG, mark!("klide-logo-dark.svg")),
        ("claude-code", _) => (PNG, mark!("claude-code-logo.png")),
        ("codex", _) => (PNG, mark!("codex-logo.png")),
        ("vibe", _) => (PNG, mark!("mistral-logo.png")),
        ("amp", _) => (SVG, mark!("amp-logo.svg")),
        ("cursor", _) => (SVG, mark!("cursor-logo.svg")),
        ("factory", _) => (SVG, mark!("factory-logo.svg")),
        ("antigravity", _) => (SVG, mark!("providers/antigravity.svg")),
        ("opencode", false) => (SVG, mark!("opencode-logo-light.svg")),
        ("opencode", true) => (SVG, mark!("opencode-logo-dark.svg")),
        ("hermes", false) => (PNG, mark!("hermes-logo.png")),
        ("hermes", true) => (PNG, mark!("hermes-logo-dark.png")),
        ("copilot", _) => drawn(&include_str!("../../public/copilot-logo.svg").replacen("<svg ", "<svg fill=\"INK\" ", 1)),
        ("omp", _) => drawn(r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 800" fill="#7C6BAE"><path fill-rule="evenodd" d="M165.29 165.29H517.36V400H400V517.36H282.65V634.72H165.29ZM282.65 282.65V400H400V282.65Z"/><path d="M517.36 400H634.72V634.72H517.36Z"/></svg>"##),
        // A CLI the user added: the desktop's terminal glyph.
        _ => drawn(r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="INK" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 9l3 3-3 3M12 15h5"/></svg>"##),
    }
}

/// Who answers in a conversation whose latest turn ran on `provider`: the
/// CLI itself, or Kit for any API or local model.
fn agent_id(provider: &str) -> &str {
    if crate::providers::is_subscription_provider(provider) { provider } else { "kit" }
}

/// The name a person knows the agent by.
fn agent_name(provider: &str) -> String {
    if provider == "kit" {
        return "Kit".into();
    }
    crate::providers::lookup(provider)
        .map(|row| row.label.to_owned())
        .or_else(|| crate::custom_cli::get(provider).map(|cli| cli.label))
        .unwrap_or_else(|| provider.to_owned())
}

type HttpResponse = Response<Full<Bytes>>;

#[derive(Clone, Deserialize, Serialize)]
struct Device {
    id: String,
    expires_at: u64,
    digest: [u8; 32],
}

#[derive(Clone)]
struct DeviceStore(PathBuf);

impl DeviceStore {
    fn read(&self) -> Result<Vec<Device>, String> {
        match std::fs::read(self.0.join("companion-devices.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| error.to_string()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(error.to_string()),
        }
    }

    fn update(
        &self,
        edit: impl FnOnce(&mut Vec<Device>) -> Result<(), String>,
    ) -> Result<(), String> {
        let _lease = crate::process_lock::exclusive(&self.0.join("companion-devices.lock"))?;
        let mut devices = self.read()?;
        devices.retain(|device| device.expires_at > unix_time());
        edit(&mut devices)?;
        let bytes = serde_json::to_vec(&devices).map_err(|error| error.to_string())?;
        crate::durable::write_atomic_private(&self.0.join("companion-devices.json"), &bytes)
    }

    /// A device in use stays paired: its 30 days start again (at most once a
    /// day), so only a month without use, or Remove, ends it.
    fn renew(&self, token: &str) {
        let Some((id, _)) = token.split_once('.') else { return };
        let stale = |device: &Device| device.id == id && device.expires_at + RENEW_AFTER < unix_time() + DEVICE_LIFETIME;
        if !self.read().is_ok_and(|devices| devices.iter().any(stale)) {
            return;
        }
        let _ = self.update(|devices| {
            for device in devices.iter_mut().filter(|device| stale(device)) {
                device.expires_at = unix_time() + DEVICE_LIFETIME;
            }
            Ok(())
        });
    }

    /// A device is paired with this Mac, not with one turn: it follows the
    /// served conversation across turns until it expires or is revoked.
    fn authorize(&self, token: &str) -> Result<bool, String> {
        let Some((id, secret)) = token.split_once('.') else {
            return Ok(false);
        };
        let presented = digest(secret);
        Ok(self.read()?.iter().any(|device| {
            device.id == id
                && device.expires_at > unix_time()
                && matches_digest(&device.digest, &presented)
        }))
    }
}

struct Offer {
    digest: [u8; 32],
    expires: Instant,
}

/// `companion/offer.json`: a one-time code for the running session, written by
/// `companion start` so pairing a phone never restarts the service.
#[derive(Deserialize, Serialize)]
struct HandedOffer {
    digest: [u8; 32],
    expires: u64,
}

#[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(dead_code))]
fn hand_offer(state_dir: &Path) -> Result<String, String> {
    let code = random::<24>()?;
    let offer = HandedOffer { digest: digest(&code), expires: unix_time() + OFFER_LIFETIME.as_secs() };
    let bytes = serde_json::to_vec(&offer).map_err(|error| error.to_string())?;
    crate::durable::write_atomic_private(&state_dir.join("offer.json"), &bytes)?;
    Ok(code)
}

struct Session {
    host: String,
    login: String,
    data: PathBuf,
    runs_dir: PathBuf,
    /// Which host holds a conversation (`run_location`; a stub in tests).
    locate_host: fn(&Path, &str) -> Option<PathBuf>,
    devices: DeviceStore,
    offer: Mutex<Option<Offer>>,
    /// Where the conversations run, for the page: this Mac's name, or the
    /// Remote machine's label in Klide.
    name: String,
    machine: bool,
    transcripts: Transcripts,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SendRequest {
    id: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StopRequest {
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewRequest {
    /// The conversation whose project, model and mode the new one takes.
    from: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AnswerRequest {
    id: String,
    card_id: String,
    reply: CompanionReply,
}

/// One phone request, whatever carried it: Tailscale Serve over HTTP today,
/// the relay's encrypted channel later (docs/COMPANION_RELAY.md). The `http`
/// types are plain values, so any transport can build one.
struct PhoneRequest {
    method: Method,
    uri: hyper::Uri,
    headers: HeaderMap,
    body: Bytes,
}

/// The routes that carry a JSON body, and how large it may be. Every other
/// request must come without one.
fn body_limit(method: &Method, path: &str) -> Option<usize> {
    (method == Method::POST && matches!(path, "/api/answer" | "/api/send" | "/api/new" | "/api/stop")).then_some(MAX_ANSWER_BODY)
}

impl Session {
    /// Every phone route, in one place: the transport only reads the request
    /// and writes back what this returns. Blocking (files, the daemon socket):
    /// call it off the async runtime.
    fn handle(&self, request: &PhoneRequest) -> HttpResponse {
        let PhoneRequest { method, uri, headers, body } = request;
        match (method, uri.path()) {
            (&Method::POST, "/api/send") => self.send_message(headers, body),
            (&Method::POST, "/api/new") => self.new_conversation(headers, body),
            (&Method::POST, "/api/answer") => self.answer_card(headers, body),
            (&Method::POST, "/api/stop") => self.stop_turn(headers, body),
            _ => self.response(method, uri, headers),
        }
    }

    fn redeem(&self, code: &str) -> Result<Option<String>, String> {
        let mut offer = self.offer.lock().map_err(|_| "Pairing is unavailable")?;
        // A running service takes a new code from `companion start` (`hand_offer`).
        let handed = self.devices.0.join("offer.json");
        let from_file = std::fs::read(&handed)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<HandedOffer>(&bytes).ok())
            .is_some_and(|handed| handed.expires > unix_time() && matches_digest(&handed.digest, &digest(code)));
        if !from_file && !offer.as_ref().is_some_and(|offer| {
            Instant::now() < offer.expires && matches_digest(&offer.digest, &digest(code))
        }) {
            return Ok(None);
        }
        if from_file {
            let _ = std::fs::remove_file(&handed);
        }
        let id = random::<12>()?;
        let secret = random::<32>()?;
        self.devices.update(|devices| {
            if devices.len() >= MAX_DEVICES {
                return Err("Revoke an existing companion device first".into());
            }
            devices.push(Device {
                id: id.clone(),
                expires_at: unix_time() + DEVICE_LIFETIME,
                digest: digest(&secret),
            });
            Ok(())
        })?;
        *offer = None;
        Ok(Some(format!("{id}.{secret}")))
    }

    fn response(&self, method: &Method, uri: &hyper::Uri, headers: &HeaderMap) -> HttpResponse {
        if let Some(response) = self.peer_error(headers) {
            return response;
        }
        if headers.contains_key(header::TRANSFER_ENCODING)
            || headers
                .get_all(header::CONTENT_LENGTH)
                .iter()
                .any(|value| value != "0")
        {
            return error(StatusCode::BAD_REQUEST, "Request bodies are unsupported.");
        }
        match (method, uri.path()) {
            (&Method::GET, "/") => reply(StatusCode::OK, "text/html; charset=utf-8", PAGE),
            (&Method::GET, "/companion.js") => {
                reply(StatusCode::OK, "text/javascript; charset=utf-8", SCRIPT)
            }
            (&Method::GET, "/companion.css") => {
                reply(StatusCode::OK, "text/css; charset=utf-8", STYLE)
            }
            (&Method::GET, "/moonsea.png") => picture("image/png", MOONSEA),
            (&Method::GET, "/klide-light.svg") => {
                picture("image/svg+xml", KLIDE_LIGHT)
            }
            (&Method::GET, "/klide-dark.svg") => picture("image/svg+xml", KLIDE_DARK),
            (&Method::GET, path) if path.starts_with("/marks/") => {
                let (content_type, mark) = agent_mark(&path["/marks/".len()..], uri.query() == Some("dark"));
                picture(content_type, mark)
            }
            // Before pairing too: the owner's own device may know where it is.
            (&Method::GET, "/api/host") => json_response(
                StatusCode::OK,
                json!({"name": self.name, "machine": self.machine}),
            ),
            (&Method::POST, "/api/pair") => {
                let origin = format!("https://{}", self.host);
                if single_header(headers, "origin") != Some(origin.as_str()) {
                    return error(StatusCode::FORBIDDEN, "Open the pairing link directly.");
                }
                let code = single_header(headers, "authorization")
                    .and_then(|value| value.strip_prefix("Pair "))
                    .unwrap_or_default();
                match self.redeem(code) {
                    Ok(Some(token)) => json_response(StatusCode::OK, json!({"token": token})),
                    Ok(None) => error(
                        StatusCode::UNAUTHORIZED,
                        "This pairing offer expired or was already used.",
                    ),
                    Err(_) => error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "Could not save the companion device.",
                    ),
                }
            }
            (&Method::GET, "/api/run") => {
                let token = single_header(headers, "authorization")
                    .and_then(|value| value.strip_prefix("Bearer "))
                    .unwrap_or_default();
                match self.devices.authorize(token) {
                    Ok(true) => self.read_page(uri.query()),
                    Ok(false) => error(
                        StatusCode::UNAUTHORIZED,
                        "Scan a new pairing code on the Mac.",
                    ),
                    Err(_) => error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "Device storage is unavailable.",
                    ),
                }
            }
            (&Method::GET, "/api/changes") => {
                let token = single_header(headers, "authorization")
                    .and_then(|value| value.strip_prefix("Bearer "))
                    .unwrap_or_default();
                match self.devices.authorize(token) {
                    Ok(true) => self.changes(uri.query()),
                    Ok(false) => error(
                        StatusCode::UNAUTHORIZED,
                        "Scan a new pairing code on the Mac.",
                    ),
                    Err(_) => error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "Device storage is unavailable.",
                    ),
                }
            }
            (&Method::GET, "/api/conversations") => {
                let token = single_header(headers, "authorization")
                    .and_then(|value| value.strip_prefix("Bearer "))
                    .unwrap_or_default();
                match self.devices.authorize(token) {
                    Ok(true) => {
                        // The drawer refreshes every 15 s: a phone in use renews here.
                        self.devices.renew(token);
                        match conversation_list(&self.data, &self.runs_dir, &self.transcripts) {
                            Ok(list) => json_response(StatusCode::OK, json!({"conversations": list})),
                            Err(_) => unavailable(),
                        }
                    }
                    Ok(false) => error(
                        StatusCode::UNAUTHORIZED,
                        "Scan a new pairing code on the Mac.",
                    ),
                    Err(_) => error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "Device storage is unavailable.",
                    ),
                }
            }
            _ => error(StatusCode::NOT_FOUND, "Page not found."),
        }
    }

    fn peer_error(&self, headers: &HeaderMap) -> Option<HttpResponse> {
        (single_header(headers, "host") != Some(self.host.as_str())
            || headers.contains_key("tailscale-funnel-request")
            || single_header(headers, "tailscale-user-login") != Some(self.login.as_str()))
        .then(|| {
            error(
                StatusCode::FORBIDDEN,
                "Open Klide from your Tailscale account.",
            )
        })
    }

    /// Every phone write: same tailnet owner, same origin, JSON, a paired
    /// device. Holds the device lock so a revoke on the Mac is never raced.
    fn authorize_write(
        &self,
        headers: &HeaderMap,
    ) -> Result<crate::process_lock::Lease, HttpResponse> {
        if let Some(response) = self.peer_error(headers) {
            return Err(response);
        }
        let origin = format!("https://{}", self.host);
        if single_header(headers, "origin") != Some(origin.as_str()) {
            return Err(error(StatusCode::FORBIDDEN, "Open the companion directly."));
        }
        if single_header(headers, "content-type") != Some("application/json") {
            return Err(error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Send JSON."));
        }
        let token = single_header(headers, "authorization")
            .and_then(|value| value.strip_prefix("Bearer "))
            .unwrap_or_default();
        // Revoke and submit are ordered across the two CLI processes.
        let lease = crate::process_lock::exclusive(&self.devices.0.join("companion-devices.lock"))
            .map_err(|_| unavailable())?;
        match self.devices.authorize(token) {
            Ok(true) => Ok(lease),
            Ok(false) => Err(error(
                StatusCode::UNAUTHORIZED,
                "Scan a new pairing code on the Mac.",
            )),
            Err(_) => Err(unavailable()),
        }
    }

    fn answer_card(&self, headers: &HeaderMap, body: &[u8]) -> HttpResponse {
        let _lease = match self.authorize_write(headers) {
            Ok(lease) => lease,
            Err(response) => return response,
        };
        let Ok(answer) = serde_json::from_slice::<AnswerRequest>(body) else {
            return error(StatusCode::BAD_REQUEST, "Invalid card answer.");
        };
        if !answer.card_id.starts_with("delegate-") || answer.card_id.len() > 128 {
            return error(StatusCode::BAD_REQUEST, "Invalid card.");
        }
        // Enforce the policy here too, before forwarding to a daemon that
        // might have been started by an older build.
        if matches!(&answer.reply, CompanionReply::Approve {}) {
            return error(StatusCode::FORBIDDEN, COMPANION_APPROVAL_REQUIRES_MAC);
        }
        let daemon_dir = match self.locate(&answer.id) {
            Ok(dir) => dir,
            Err(response) => return response,
        };
        let Ok(from_seq) = self.current_turn(&answer.id) else {
            return unavailable();
        };
        let request = DaemonRequest::CompanionAnswer {
            run_id: answer.id,
            from_seq,
            card_id: answer.card_id,
            reply: answer.reply,
        };
        match crate::pty_client::request(&daemon_dir, &request) {
            Ok(DaemonResponse::ChatControlled { answered: true }) => {
                json_response(StatusCode::OK, json!({"accepted":true}))
            }
            Ok(DaemonResponse::Err { .. }) => error(
                StatusCode::CONFLICT,
                "That card has changed or already been answered.",
            ),
            _ => unavailable(),
        }
    }

    /// The phone's next message, as a new turn of this conversation.
    fn send_message(&self, headers: &HeaderMap, body: &[u8]) -> HttpResponse {
        let _lease = match self.authorize_write(headers) {
            Ok(lease) => lease,
            Err(response) => return response,
        };
        let Ok(message) = serde_json::from_slice::<SendRequest>(body) else {
            return error(StatusCode::BAD_REQUEST, "Invalid message.");
        };
        if message.text.trim().is_empty() {
            return error(StatusCode::BAD_REQUEST, "Write a message first.");
        }
        let daemon_dir = match self.locate(&message.id) {
            Ok(dir) => dir,
            Err(response) => return response,
        };
        let request = DaemonRequest::CompanionSend { run_id: message.id, text: message.text };
        match crate::pty_client::request(&daemon_dir, &request) {
            Ok(DaemonResponse::ChatStarted { .. }) => {
                json_response(StatusCode::OK, json!({"accepted":true}))
            }
            Ok(DaemonResponse::Err { message }) if !message.starts_with("bad request") => {
                error(StatusCode::CONFLICT, &message)
            }
            Ok(DaemonResponse::Err { .. }) => error(
                StatusCode::CONFLICT,
                &format!("Restart Klide on {} so the phone can write to this conversation.", self.place()),
            ),
            _ => unavailable(),
        }
    }

    /// Stop the turn the conversation is running, as Stop does on the Mac.
    fn stop_turn(&self, headers: &HeaderMap, body: &[u8]) -> HttpResponse {
        let _lease = match self.authorize_write(headers) {
            Ok(lease) => lease,
            Err(response) => return response,
        };
        let Ok(stop) = serde_json::from_slice::<StopRequest>(body) else {
            return error(StatusCode::BAD_REQUEST, "Choose a conversation.");
        };
        let daemon_dir = match self.locate(&stop.id) {
            Ok(dir) => dir,
            Err(response) => return response,
        };
        let request = DaemonRequest::ChatControl { run_id: stop.id, control: crate::pty_wire::ChatControl::Stop };
        match crate::pty_client::request(&daemon_dir, &request) {
            // `answered` is about cards: an accepted Stop always reports `false`
            // (`run_host::answer`), so it says nothing here. A turn the host no
            // longer holds is an `Err` (`daemon::control`).
            Ok(DaemonResponse::ChatControlled { .. }) => json_response(StatusCode::OK, json!({"accepted":true})),
            Ok(DaemonResponse::Err { .. }) => error(StatusCode::CONFLICT, "That turn has already ended."),
            _ => unavailable(),
        }
    }

    /// The phone's new conversation, on the settings of `from`'s last turn.
    fn new_conversation(&self, headers: &HeaderMap, body: &[u8]) -> HttpResponse {
        let _lease = match self.authorize_write(headers) {
            Ok(lease) => lease,
            Err(response) => return response,
        };
        let Ok(message) = serde_json::from_slice::<NewRequest>(body) else {
            return error(StatusCode::BAD_REQUEST, "Invalid message.");
        };
        if message.text.trim().is_empty() {
            return error(StatusCode::BAD_REQUEST, "Write a message first.");
        }
        let daemon_dir = match self.locate(&message.from) {
            Ok(dir) => dir,
            Err(response) => return response,
        };
        let Ok(id) = conversation_id() else {
            return unavailable();
        };
        let request = DaemonRequest::CompanionNew { from_run_id: message.from, run_id: id.clone(), text: message.text };
        match crate::pty_client::request(&daemon_dir, &request) {
            Ok(DaemonResponse::ChatStarted { .. }) => json_response(StatusCode::OK, json!({"id": id})),
            Ok(DaemonResponse::Err { message }) if !message.starts_with("bad request") => {
                error(StatusCode::CONFLICT, &message)
            }
            Ok(DaemonResponse::Err { .. }) => error(
                StatusCode::CONFLICT,
                &format!("Restart Klide on {} so the phone can start conversations.", self.place()),
            ),
            _ => unavailable(),
        }
    }

    /// "the Mac", or the machine's label.
    fn place(&self) -> String {
        if self.machine { self.name.clone() } else { "the Mac".into() }
    }

    /// What the conversation's project holds uncommitted, read-only.
    fn changes(&self, query: Option<&str>) -> HttpResponse {
        let Some(id) = query.and_then(|query| query.split('&').find_map(|pair| pair.strip_prefix("id="))) else {
            return error(StatusCode::BAD_REQUEST, "Choose a conversation.");
        };
        if let Err(response) = self.readable(id) {
            return response;
        }
        let Some(root) = desktop_hosts(&self.data)
            .iter()
            .find_map(|dir| kept_request(dir, id))
            .and_then(|request| request.workspace_root)
            .or_else(|| self.sidebar().ok()?.into_iter().find(|listed| listed.id == id)?.cwd)
        else {
            return error(StatusCode::NOT_FOUND, "This conversation has no project.");
        };
        match workspace_changes(&root) {
            Ok(changes) => json_response(StatusCode::OK, changes),
            Err(_) => error(
                StatusCode::CONFLICT,
                &format!("{} could not read this project's changes.", capitalized(&self.place())),
            ),
        }
    }

    fn read_page(&self, query: Option<&str>) -> HttpResponse {
        let param = |key: &str| {
            query?.split('&').find_map(|pair| pair.strip_prefix(key)?.strip_prefix('='))
        };
        let Some(id) = param("id") else {
            return error(StatusCode::BAD_REQUEST, "Choose a conversation.");
        };
        let from = match param("from").map(str::parse::<u64>) {
            None => 0,
            Some(Ok(cursor)) => cursor,
            Some(Err(_)) => return error(StatusCode::BAD_REQUEST, "Invalid transcript position."),
        };
        if let Err(response) = self.readable(id) {
            return response;
        }
        match self.turn_page(id, from) {
            Ok(page) => json_response(StatusCode::OK, page),
            Err(_) => error(
                StatusCode::GONE,
                &format!("{} could not replay this conversation.", capitalized(&self.place())),
            ),
        }
    }

    fn gone(&self) -> HttpResponse {
        error(StatusCode::NOT_FOUND, &format!("This conversation is no longer on {}.", self.place()))
    }

    fn sidebar(&self) -> Result<Vec<crate::conversation_store::Listed>, String> {
        crate::conversation_store::listed(&self.data.join("conversations"))
    }

    /// The phone may read any conversation the sidebar lists or the
    /// background host holds, and nothing else: a Mission's or a subagent's
    /// Run has a transcript too, but no place in the list.
    fn readable(&self, id: &str) -> Result<(), HttpResponse> {
        validate_run_id(id).map_err(|_| self.gone())?;
        if (self.locate_host)(&self.data, id).is_some() {
            return Ok(());
        }
        // An unreadable sidebar is asked again; "gone" would close the conversation.
        if self.sidebar().map_err(|_| unavailable())?.iter().any(|listed| listed.id == id) {
            return Ok(());
        }
        Err(self.gone())
    }

    /// The host that takes the phone's messages and answers for this
    /// conversation, or why none does.
    fn locate(&self, id: &str) -> Result<PathBuf, HttpResponse> {
        self.readable(id)?;
        let on_mac = || error(StatusCode::CONFLICT, "Continue this conversation on the Mac.");
        let read = self.transcripts.read(&self.runs_dir, id).map_err(|_| self.gone())?;
        if !read.summary.agent.as_deref().is_some_and(crate::providers::is_subscription_provider) || on_a_machine(&self.data, id) {
            return Err(on_mac());
        }
        (self.locate_host)(&self.data, id).ok_or_else(on_mac)
    }

    /// Where the conversation's latest turn starts: the daemon answers a card
    /// only for the turn it is running.
    fn current_turn(&self, id: &str) -> Result<u64, String> {
        self.transcripts.read(&self.runs_dir, id)?.turn_start.ok_or_else(|| "The conversation has not started".into())
    }

    /// One page of the whole conversation, every turn, from `from`. Streamed
    /// text arrives joined: a phone catching up needs the words, not each token.
    fn turn_page(&self, id: &str, from: u64) -> Result<Value, String> {
        let read = self.transcripts.read(&self.runs_dir, id)?;
        let length = read.events.len();
        let from = usize::try_from(from).map_err(|error| error.to_string())?;
        if from > length {
            return Err("Position is outside the conversation".into());
        }
        let mut next = from;
        let mut bytes = 0;
        let mut visible: Vec<Value> = Vec::new();
        for event in read.events[from..].iter().take(PAGE_EVENTS) {
            if bytes >= PAGE_BYTES {
                break;
            }
            next += 1;
            let Some(event) = event else { continue };
            if let (Some(Value::Object(last)), "delta") = (visible.last_mut(), event["type"].as_str().unwrap_or_default()) {
                if last["type"] == "delta" && last["id"] == event["id"] {
                    if let (Some(Value::String(text)), Some(more)) = (last.get_mut("text"), event["text"].as_str()) {
                        text.push_str(more);
                        bytes += more.len();
                        continue;
                    }
                }
            }
            bytes += event.to_string().len();
            visible.push(event.clone());
        }
        // A turn with no end whose lease nobody holds died with its process.
        let live = !read.ended && run_is_live(&self.data, &self.runs_dir, id);
        Ok(json!({"events": visible, "next": next, "more": next < length, "live": live}))
    }
}

fn public_event(event: AgentEvent) -> Option<Value> {
    match event {
        AgentEvent::RunStarted { cwd, mode, ts, .. } => {
            let mode = match mode {
                AgentMode::Chat => "Chat",
                AgentMode::Plan => "Plan",
                AgentMode::Goal => "Work",
            };
            let workspace = cwd.as_deref().and_then(|path| Path::new(path).file_name());
            Some(json!({
                "type":"status", "text":"Running", "mode":mode, "ts":ts,
                "workspace":workspace.and_then(|name| name.to_str()),
            }))
        }
        AgentEvent::ConversationTitled { title, .. } if !title.trim().is_empty() => {
            Some(json!({"type":"title", "text":title}))
        }
        AgentEvent::UserMessage { text, .. } => Some(json!({"type": "user", "text": text})),
        AgentEvent::AssistantDelta {
            message_id, text, ..
        } if !text.is_empty() => Some(json!({"type": "delta", "id": message_id, "text": text})),
        AgentEvent::AssistantMessage {
            message_id,
            content,
            ..
        } => {
            let text: Vec<_> = content
                .into_iter()
                .filter_map(|block| match block {
                    AgentContentBlock::Text { text } => Some(text),
                    _ => None,
                })
                .collect();
            Some(json!({"type": "assistant", "id": message_id, "text": text.join("\n\n")}))
        }
        AgentEvent::PermissionRequested {
            request,
            auto_answered: false,
            ..
        } if request.id.starts_with("delegate-permission-") => {
            let mut details = request.input;
            let sandbox_status = details
                .as_object_mut()
                .and_then(|input| input.remove("delegateSandbox"));
            let sandbox =
                if sandbox_status.as_ref().and_then(Value::as_str) == Some("outside_requested") {
                    "outside_requested"
                } else {
                    "unverified"
                };
            Some(json!({
                "type":"permission", "id":request.id, "tool":request.tool_name,
                "summary":request.summary, "details":details, "sandbox":sandbox,
            }))
        }
        AgentEvent::UserQuestionRequested {
            request_id,
            question,
            choices,
            ..
        } => Some(json!({
            "type":"question", "mac": !request_id.starts_with("delegate-question-"), "id":request_id, "text":question,
            "options":choices.map(|choices| choices.options).unwrap_or_default(),
        })),
        // Kit's own cards: shown so the phone says what it waits for, and
        // answered on the Mac, where the app holds the Run.
        AgentEvent::PermissionRequested { request, auto_answered: false, .. } => Some(json!({
            "type":"permission", "mac":true, "id":request.id, "tool":request.tool_name,
            "summary":request.summary, "details":request.input,
        })),
        AgentEvent::DiffProposed { proposal, auto_applied: false, .. } => {
            // Klide's own diffs start at `@@`, with no `---`/`+++` file header: a
            // line that looks like one is a changed line (a removed `-- comment`).
            let mut lines = proposal.unified_diff.lines();
            let patch: Vec<&str> = lines.by_ref().take(MAX_CARD_LINES).collect();
            Some(json!({
                "type":"permission", "mac":true, "id":proposal.id, "tool":"Edit",
                "summary":proposal.reason.unwrap_or_default(),
                "details":{"file_path":proposal.path, "patch":patch.join("\n"), "cut":lines.count()},
            }))
        }
        AgentEvent::DiffResolved { proposal_id, decision, .. } => {
            let allowed = decision.get("behavior").and_then(Value::as_str) == Some("apply");
            Some(json!({"type":"resolved","id":proposal_id,"allowed":allowed}))
        }
        AgentEvent::PermissionResolved {
            request_id,
            decision,
            ..
        } => {
            let allowed = decision.get("behavior").and_then(Value::as_str) == Some("allow");
            Some(json!({"type":"resolved","id":request_id,"via":decision.get("via"),"allowed":allowed}))
        }
        AgentEvent::UserQuestionResolved {
            request_id, via, ..
        } => {
            Some(json!({"type":"resolved","id":request_id,"via":via}))
        }
        AgentEvent::ToolCallStarted {
            tool_call_id,
            name,
            summary,
            ..
        }
        | AgentEvent::ObservedToolCall {
            tool_call_id,
            name,
            summary,
            parent_tool_call_id: None,
            ..
        } => Some(json!({
            "type":"tool", "id":tool_call_id,
            "text": if summary.trim().is_empty() { name } else { summary },
        })),
        AgentEvent::ToolCallFinished {
            tool_call_id,
            result: ToolResult { ok, .. },
            ..
        }
        | AgentEvent::ObservedToolResult {
            tool_call_id,
            ok,
            parent_tool_call_id: None,
            ..
        } => Some(json!({"type":"tool-done", "id":tool_call_id, "ok":ok})),
        AgentEvent::RunResult { ts, .. } => {
            Some(json!({"type": "status", "text": "Finished", "ts":ts, "ended":true}))
        }
        AgentEvent::RunError { error, ts, .. } => {
            let text = if error.code == crate::agent::types::error_code::ABORTED { "Stopped" } else { "Ended with an error" };
            Some(json!({"type": "status", "text": text, "ts":ts, "ended":true}))
        }
        _ => None,
    }
}

/// A picture that only changes with the build: Safari keeps it, so the list
/// can redraw without asking for every mark again.
fn picture(content_type: &str, body: impl Into<Bytes>) -> HttpResponse {
    let mut response = reply(StatusCode::OK, content_type, body);
    response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("private, max-age=86400"));
    response
}

fn reply(status: StatusCode, content_type: &str, body: impl Into<Bytes>) -> HttpResponse {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-store")
        .header("referrer-policy", "no-referrer")
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        .body(Full::new(body.into())).expect("valid companion response")
}

fn json_response(status: StatusCode, value: Value) -> HttpResponse {
    reply(status, "application/json", value.to_string())
}

fn capitalized(text: &str) -> String {
    let mut chars = text.chars();
    chars.next().map_or_else(String::new, |first| first.to_uppercase().chain(chars).collect())
}

/// This Mac's own name ("MacBook Pro de Pierre"), as Settings › General › About shows it.
fn computer_name() -> Option<String> {
    let output = Command::new("/usr/sbin/scutil").args(["--get", "ComputerName"]).stdin(Stdio::null()).output().ok()?;
    let name = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    (output.status.success() && !name.is_empty()).then_some(name)
}

fn unavailable() -> HttpResponse {
    error(StatusCode::SERVICE_UNAVAILABLE, "Could not reach this conversation.")
}

fn error(status: StatusCode, message: &str) -> HttpResponse {
    json_response(status, json!({"error": message}))
}

fn single_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

fn unix_time() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn random<const N: usize>() -> Result<String, String> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

/// At most this many files, and this many diff lines per file, reach the phone.
const MAX_CHANGED_FILES: usize = 60;
const MAX_PATCH_LINES: usize = 400;
/// An untracked file larger than this is listed, not shown.
const MAX_NEW_FILE_BYTES: u64 = 256 * 1024;

/// A project's uncommitted work against HEAD: tracked edits and new files,
/// each with its counts and a capped patch. Symlinks are never followed, so
/// a link out of the project can't carry another file's contents to the phone.
fn workspace_changes(root: &str) -> Result<Value, String> {
    use crate::git::git_output;
    let branch = git_output(root, &["branch", "--show-current"]).unwrap_or_default().trim().to_owned();
    let has_head = git_output(root, &["rev-parse", "--verify", "--quiet", "HEAD"]).is_ok();
    let mut files = Vec::new();
    if has_head {
        let numstat = git_output(root, &["diff", "HEAD", "--numstat", "-z", "--no-renames", "--no-ext-diff"])?;
        for record in numstat.split('\0').filter(|record| !record.is_empty()) {
            let mut fields = record.splitn(3, '\t');
            let (Some(add), Some(remove), Some(path)) = (fields.next(), fields.next(), fields.next()) else { continue };
            files.push((path.to_owned(), add.parse::<u64>().ok(), remove.parse::<u64>().ok(), None::<String>, false));
        }
    }
    let untracked = git_output(root, &["ls-files", "--others", "--exclude-standard", "-z"])?;
    for path in untracked.split('\0').filter(|path| !path.is_empty()) {
        let full = Path::new(root).join(path);
        let meta = std::fs::symlink_metadata(&full).ok();
        let large = meta.as_ref().is_some_and(|meta| meta.is_file() && meta.len() > MAX_NEW_FILE_BYTES);
        let text = meta
            .filter(|meta| meta.is_file() && meta.len() <= MAX_NEW_FILE_BYTES)
            .and_then(|_| std::fs::read(&full).ok())
            .and_then(|bytes| String::from_utf8(bytes).ok());
        let lines = text.as_ref().map(|text| text.lines().count() as u64);
        let patch = text.map(|text| {
            let body: Vec<String> = text.lines().take(MAX_PATCH_LINES + 1).map(|line| format!("+{line}")).collect();
            format!("@@ new file @@\n{}", body.join("\n"))
        });
        files.push((path.to_owned(), lines, Some(0), patch, large));
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let total = files.len();
    let (mut added, mut removed) = (0, 0);
    let mut shown = Vec::new();
    for (path, add, remove, patch, large) in files {
        added += add.unwrap_or(0);
        removed += remove.unwrap_or(0);
        if shown.len() == MAX_CHANGED_FILES {
            continue;
        }
        let patch = match patch {
            Some(patch) => Some(patch),
            None if add.is_some() => git_output(root, &["diff", "HEAD", "--no-ext-diff", "--no-color", "-U2", "--", &path])
                .ok()
                .map(|diff| {
                    // Hunks only: the header repeats what the row says.
                    diff.lines()
                        .skip_while(|line| !line.starts_with("@@"))
                        .take(MAX_PATCH_LINES + 1)
                        .collect::<Vec<_>>()
                        .join("\n")
                }),
            None => None, // binary, or a new file too large to read
        };
        // One line past the cap says the patch was cut, without counting it all.
        let truncated = patch.as_ref().is_some_and(|patch| patch.lines().count() > MAX_PATCH_LINES);
        let patch = patch.map(|patch| if truncated { patch.lines().take(MAX_PATCH_LINES).collect::<Vec<_>>().join("\n") } else { patch });
        shown.push(json!({"path": path, "add": add, "remove": remove, "patch": patch, "truncated": truncated, "large": large}));
    }
    let project = Path::new(root).file_name().map(|name| name.to_string_lossy().into_owned());
    Ok(json!({
        "project": project,
        "branch": branch,
        "files": shown,
        "total": total,
        "add": added,
        "remove": removed,
    }))
}

/// A fresh conversation id, shaped like the app's (a v4 UUID).
fn conversation_id() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]))
}

fn digest(secret: &str) -> [u8; 32] {
    Sha256::digest(secret.as_bytes()).into()
}

#[allow(deprecated)]
fn matches_digest(stored: &[u8; 32], presented: &[u8; 32]) -> bool {
    ring::constant_time::verify_slices_are_equal(stored, presented).is_ok()
}

fn data_dir() -> Result<PathBuf, String> {
    let home = crate::cli::home_dir_path().ok_or("Could not locate the Klide data directory")?;
    Ok(home.join("Library/Application Support/com.pierre.klide"))
}

fn desktop_hosts(data: &Path) -> [PathBuf; 2] {
    [data.to_path_buf(), data.join("chat-host")]
}

/// The host a phone reaches this conversation through: one running it now,
/// or one that started its last turn (an older host knows only running ones).
fn run_location(data: &Path, run: &str) -> Option<PathBuf> {
    desktop_hosts(data)
        .into_iter()
        .find(|dir| host_conversations(dir).contains_key(run))
}

fn host_conversations(dir: &Path) -> std::collections::HashMap<String, String> {
    [DaemonRequest::CompanionRuns, DaemonRequest::ChatList]
        .iter()
        .find_map(|request| match crate::pty_client::request(dir, request) {
            Ok(DaemonResponse::ChatList { runs }) => Some(runs),
            _ => None,
        })
        .unwrap_or_default()
}

fn list_runs(data: &Path) -> Result<(), String> {
    for item in conversation_list(data, &crate::storage::runs_dir_for_data(data)?, &Transcripts::default())? {
        println!("{}", item["id"].as_str().unwrap_or_default());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Tailnet {
    backend_state: String,
    #[serde(rename = "Self")]
    node: Node,
    user: std::collections::HashMap<String, User>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Node {
    #[serde(rename = "DNSName")]
    dns_name: String,
    #[serde(rename = "UserID")]
    user_id: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct User {
    login_name: String,
}

fn tailscale_cli() -> Result<String, String> {
    // The macOS installer can place a shell wrapper on PATH. Use the actual
    // app binary so stopping the foreground proxy also closes its route.
    const APP_CLI: &str = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
    crate::cli::resolve_command(APP_CLI).or_else(|_| crate::cli::resolve_command("tailscale"))
}

fn tailscale_json(cli: &str, args: &[&str]) -> Result<Value, String> {
    let output = Command::new(cli)
        .env("TAILSCALE_BE_CLI", "1")
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(format!(
            "Tailscale: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("Could not read Tailscale status: {error}"))
}

fn tailnet_identity(cli: &str) -> Result<(String, String), String> {
    let status: Tailnet = serde_json::from_value(tailscale_json(cli, &["status", "--json"])?)
        .map_err(|_| "Sign in to Tailscale on the Mac and enable MagicDNS.")?;
    if status.backend_state != "Running" {
        return Err("Turn on Tailscale on the Mac first.".into());
    }
    let hostname = status.node.dns_name.trim_end_matches('.');
    if !hostname.ends_with(".ts.net")
        || !hostname
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
    {
        return Err("Enable Tailscale MagicDNS to use the companion.".into());
    }
    let user = status
        .user
        .get(&status.node.user_id.to_string())
        .filter(|user| !user.login_name.is_empty())
        .ok_or("Tailscale did not report the Mac owner's login.")?;
    Ok((format!("{hostname}:{PORT}"), user.login_name.clone()))
}

/// What phone access needs from Tailscale, checked before anything starts,
/// so Settings can name the one step to fix. `phone`: an iPhone of the same
/// owner online in the tailnet now.
#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Readiness {
    installed: bool,
    running: bool,
    magic_dns: bool,
    https: bool,
    phone: Option<String>,
    /// This Mac's phone agent is registered, running or between restarts.
    service: bool,
}

/// `serve.ready`: "<pid> <origin>", written by a service once Tailscale
/// serves it. An older build wrote the origin alone.
#[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(dead_code))]
fn read_ready(state_dir: &Path) -> Option<(Option<u32>, String)> {
    let body = std::fs::read_to_string(state_dir.join("serve.ready")).ok()?;
    let (pid, origin) = match body.split_once(' ') {
        Some((pid, origin)) if pid.parse::<u32>().is_ok() => (pid.parse().ok(), origin.to_owned()),
        _ => (None, body),
    };
    // A torn or foreign file never becomes a pairing link.
    origin.starts_with("https://").then_some((pid, origin))
}

fn readiness_from(status: &Value) -> Readiness {
    let running = status["BackendState"] == "Running";
    let owner = &status["Self"]["UserID"];
    let phone = status["Peer"].as_object().filter(|_| !owner.is_null()).and_then(|peers| {
        peers
            .values()
            .find(|peer| peer["OS"] == "iOS" && peer["Online"] == true && &peer["UserID"] == owner)
            .and_then(|peer| peer["HostName"].as_str().map(str::to_owned))
    });
    Readiness {
        installed: true,
        running,
        magic_dns: running && status["MagicDNSSuffix"].as_str().is_some_and(|suffix| !suffix.trim_end_matches('.').is_empty()),
        https: running && status["CertDomains"].as_array().is_some_and(|domains| !domains.is_empty()),
        phone: phone.filter(|_| running),
        service: false,
    }
}

fn readiness() -> Readiness {
    #[cfg(target_os = "macos")]
    // Registered: loaded now, or a plist that comes back at login.
    let service = data_dir().is_ok_and(|data| {
        launch_agent::exists(&data) || launch_agent::path(&data).is_ok_and(|plist| plist.exists())
    });
    #[cfg(not(target_os = "macos"))]
    let service = false;
    let Ok(cli) = tailscale_cli() else {
        return Readiness { service, ..Readiness::default() };
    };
    match tailscale_json(&cli, &["status", "--json"]) {
        Ok(status) => Readiness { service, ..readiness_from(&status) },
        // Installed but stopped or signed out: the CLI can't answer.
        Err(_) => Readiness { installed: true, service, ..Readiness::default() },
    }
}

#[tauri::command]
pub async fn companion_readiness() -> Result<Readiness, String> {
    crate::blocking::run(|| Ok(readiness())).await
}

fn serve_port_in_use(value: &Value, host: &str) -> bool {
    let Some(map) = value.as_object() else {
        return false;
    };
    map.get("TCP")
        .and_then(|tcp| tcp.get(PORT.to_string()))
        .is_some()
        || ["Web", "AllowFunnel"]
            .iter()
            .any(|key| map.get(*key).and_then(|routes| routes.get(host)).is_some())
        || map
            .get("Foreground")
            .and_then(Value::as_object)
            .is_some_and(|routes| routes.values().any(|route| serve_port_in_use(route, host)))
}

/// Draws the pairing QR in the terminal, or with `matrix` returns its module
/// rows ("0"/"1" per module) for Settings to draw.
/// Off macOS (a machine's session, `companion start`) there is no encoder:
/// the Mac that asked draws the code from the link, and a terminal shows the link.
#[cfg(not(target_os = "macos"))]
fn render_qr(url: &str, _state_dir: &Path, matrix: bool) -> Result<Vec<String>, String> {
    if !matrix {
        println!("{url}");
    }
    Ok(Vec::new())
}

#[cfg(target_os = "macos")]
fn render_qr(url: &str, state_dir: &Path, matrix: bool) -> Result<Vec<String>, String> {
    use std::os::unix::fs::PermissionsExt;
    let helper = state_dir.join("qr");
    let bytes = include_bytes!(concat!(env!("OUT_DIR"), "/klide-companion-qr"));
    crate::durable::write_atomic_private(&helper, bytes)?;
    std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700))
        .map_err(|error| error.to_string())?;
    let result = (|| {
        let mut command = Command::new(&helper);
        if matrix {
            command.arg("--matrix").stdout(Stdio::piped());
        }
        let mut process = command
            .stdin(Stdio::piped())
            .spawn()
            .map_err(|error| error.to_string())?;
        let mut input = process
            .stdin
            .take()
            .ok_or("QR encoder input is unavailable")?;
        let sent = writeln!(input, "{url}");
        drop(input);
        let output = process
            .wait_with_output()
            .map_err(|error| error.to_string())?;
        sent.map_err(|error| error.to_string())?;
        if !output.status.success() {
            return Err("Could not render the pairing QR code".into());
        }
        Ok(String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::to_owned)
            .collect())
    })();
    let _ = std::fs::remove_file(helper);
    result
}

/// `companion/serve.json`: the running session's pid, so Settings can show and stop it. Removed when the session ends.
#[derive(Deserialize, Serialize)]
struct SessionRecord {
    pid: u32,
}

struct SessionRecordGuard(PathBuf);

impl SessionRecord {
    fn write(state_dir: &Path) -> Result<SessionRecordGuard, String> {
        let path = state_dir.join("serve.json");
        let record = SessionRecord { pid: std::process::id() };
        let bytes = serde_json::to_vec(&record).map_err(|error| error.to_string())?;
        crate::durable::write_atomic_private(&path, &bytes)?;
        Ok(SessionRecordGuard(path))
    }

    /// The live session, if one holds the serve lock.
    fn live(state_dir: &Path) -> Option<SessionRecord> {
        let lock = state_dir.join("serve.lock");
        if !lock.exists() || crate::process_lock::try_exclusive(&lock).ok()?.is_some() {
            return None;
        }
        serde_json::from_slice(&std::fs::read(state_dir.join("serve.json")).ok()?).ok()
    }
}

impl Drop for SessionRecordGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/* ── Settings › Phone ─────────────────────────────────────────────────── */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionDevice {
    id: String,
    expires_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionConversation {
    id: String,
    title: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionState {
    devices: Vec<CompanionDevice>,
    /// A session is running: the phone can reach this Mac.
    serving: bool,
    /// The conversations the phone lists.
    conversations: Vec<CompanionConversation>,
}

#[derive(Serialize)]
pub struct CompanionOffer {
    url: String,
    qr: Vec<String>,
}

#[cfg(test)]
fn conversation_title(runs: &Path, id: &str) -> String {
    conversation_summary(runs, id).title
}

struct Summary {
    title: String,
    /// A card the phone can see is asked and not yet answered.
    open: bool,
    /// The provider of the latest turn.
    agent: Option<String>,
}

/// A transcript as the phone sees it: every event in its place (`None` where
/// one stays on the Mac), and what the list says about the conversation.
struct Conversation {
    /// Its file when read: length and modification time.
    stamp: (u64, Option<SystemTime>),
    events: Vec<Option<Value>>,
    summary: Summary,
    /// Where the latest turn starts: the daemon answers a card only for the
    /// turn it is running.
    turn_start: Option<u64>,
    /// The latest turn wrote its end.
    ended: bool,
}

/// The conversation continues on a Remote machine: a turn started here would
/// fork it. An unreadable placement counts, as it does for the app.
fn on_a_machine(data: &Path, id: &str) -> bool {
    !matches!(crate::agent::remote_machine::binding(data, id), Ok(None))
}

/// Whether a process holds this Run's admission lease (`run_host::admit`):
/// the app and the background host both keep it until the turn has settled.
/// A conversation moved to a Remote machine runs there, out of this lease's
/// sight, so its open turn is taken at its word.
fn run_is_live(data: &Path, runs: &Path, id: &str) -> bool {
    on_a_machine(data, id) || crate::process_lock::held(&runs.join("run-locks").join(format!("{id}.lock")))
}

/// Transcripts already read, so a poll that finds nothing new costs one
/// `stat` instead of parsing megabytes.
#[derive(Default)]
struct Transcripts(Mutex<std::collections::HashMap<String, Arc<Conversation>>>);

impl Transcripts {
    fn read(&self, runs: &Path, id: &str) -> Result<Arc<Conversation>, String> {
        validate_run_id(id)?;
        let meta = std::fs::metadata(runs.join(format!("{id}.jsonl"))).map_err(|error| error.to_string())?;
        // Taken before the read: a line written meanwhile is read again next time.
        let stamp = (meta.len(), meta.modified().ok());
        if let Some(read) = self.0.lock().map_err(|_| "Transcripts are unavailable")?.get(id) {
            if read.stamp == stamp {
                return Ok(read.clone());
            }
        }
        let events = crate::agent::transcripts::read_events(runs, id)?;
        let summary = summarize(&events);
        let turn_start = events.iter().rposition(|event| matches!(event, AgentEvent::RunStarted { .. })).map(|at| at as u64);
        let ended = events.iter().rev()
            .take_while(|event| !matches!(event, AgentEvent::RunStarted { .. }))
            .any(|event| matches!(event, AgentEvent::RunResult { .. } | AgentEvent::RunError { .. }));
        let read = Arc::new(Conversation { stamp, summary, turn_start, ended, events: events.into_iter().map(public_event).collect() });
        let mut kept = self.0.lock().map_err(|_| "Transcripts are unavailable")?;
        if kept.len() >= MAX_CACHED && !kept.contains_key(id) {
            kept.clear();
        }
        kept.insert(id.to_owned(), read.clone());
        Ok(read)
    }
}

#[cfg(test)]
fn conversation_summary(runs: &Path, id: &str) -> Summary {
    summarize(&crate::agent::transcripts::read_events(runs, id).unwrap_or_default())
}

/// One read of the transcript: what the phone's list says about it.
fn summarize(events: &[AgentEvent]) -> Summary {
    let mut title = None;
    let mut agent = None;
    let mut open = std::collections::HashSet::new();
    for event in events {
        match event {
            AgentEvent::RunStarted { provider, .. } => agent = Some(provider.clone()),
            AgentEvent::ConversationTitled { title: named, .. } if !named.trim().is_empty() => title = Some(named.clone()),
            // Most transcripts have no title event: the first message's first
            // line stands in, as the CLIs' own lists do.
            AgentEvent::UserMessage { text, .. }
                if title.is_none() && !text.trim().is_empty() => {
                    title = Some(crate::delegate::clean_title(text.trim()));
                }
            AgentEvent::PermissionRequested { request, auto_answered: false, .. } => { open.insert(request.id.clone()); }
            AgentEvent::DiffProposed { proposal, auto_applied: false, .. } => { open.insert(proposal.id.clone()); }
            AgentEvent::DiffResolved { proposal_id, .. } => { open.remove(proposal_id); }
            AgentEvent::UserQuestionRequested { request_id, .. } => { open.insert(request_id.clone()); }
            AgentEvent::PermissionResolved { request_id, .. } | AgentEvent::UserQuestionResolved { request_id, .. } => {
                open.remove(request_id);
            }
            _ => {}
        }
    }
    Summary {
        title: title.unwrap_or_else(|| "Untitled conversation".into()),
        open: !open.is_empty(),
        agent,
    }
}

/// The phone's drawer: each conversation it may open, newest first.
fn conversation_list(data: &Path, runs: &Path, transcripts: &Transcripts) -> Result<Vec<Value>, String> {
    let mut statuses = std::collections::HashMap::new();
    for dir in desktop_hosts(data) {
        statuses.extend(host_conversations(&dir));
    }
    // The sidebar's title first: it is the one a person sees and renames.
    let sidebar = crate::conversation_store::listed(&data.join("conversations"))?;
    let mut ids: std::collections::BTreeSet<&str> = statuses.keys().map(String::as_str).collect();
    ids.extend(sidebar.iter().take(MAX_LISTED).map(|listed| listed.id.as_str()));
    let sidebar: std::collections::HashMap<&str, _> = sidebar.iter().map(|listed| (listed.id.as_str(), listed)).collect();
    let mut list: Vec<(u128, Value)> = ids
        .into_iter()
        .filter_map(|id| {
            // `read` validates the id before it opens anything, so a malformed
            // sidebar row drops out here.
            let read = transcripts.read(runs, id).ok()?;
            let provider = read.summary.agent.as_deref()?;
            let agent = agent_id(provider);
            let listed = sidebar.get(id);
            let title = listed.map(|listed| listed.title.as_str()).filter(|title| !title.is_empty()).unwrap_or(&read.summary.title);
            let updated = read.stamp.1
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |since| since.as_millis());
            let held = statuses.get(id);
            let working = held.is_some_and(|status| status != "idle") || (!read.ended && run_is_live(data, runs, id));
            let project = desktop_hosts(data)
                .iter()
                .find_map(|dir| kept_request(dir, id))
                .and_then(|request| request.workspace_root)
                .or_else(|| listed?.cwd.clone())
                .and_then(|root| Path::new(&root).file_name().map(|name| name.to_string_lossy().into_owned()));
            // A turn that ended closed its cards on the phone; only a live one waits.
            Some((updated, json!({
                "id": id, "title": title, "updated": updated as u64, "working": working, "waiting": working && read.summary.open,
                "project": project, "agent": {"id": agent, "name": agent_name(agent)},
                // Who takes the phone's messages: the background host, for a CLI it ran.
                "reply": held.is_some() && agent != "kit" && !on_a_machine(data, id),
            })))
        })
        .collect();
    list.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(list.into_iter().map(|(_, value)| value).collect())
}

fn state() -> Result<CompanionState, String> {
    let data = data_dir()?;
    let state_dir = data.join("companion");
    let runs = crate::storage::runs_dir_for_data(&data)?;
    let devices = DeviceStore(state_dir.clone())
        .read()?
        .into_iter()
        .filter(|device| device.expires_at > unix_time())
        .map(|device| CompanionDevice { id: device.id, expires_at: device.expires_at })
        .collect();
    // Settings asks every few seconds: keep what was read between asks.
    static READ: std::sync::OnceLock<Transcripts> = std::sync::OnceLock::new();
    let conversations = conversation_list(&data, &runs, READ.get_or_init(Transcripts::default))?
        .into_iter()
        .filter_map(|item| Some(CompanionConversation { id: item["id"].as_str()?.to_owned(), title: item["title"].as_str()?.to_owned() }))
        .collect();
    Ok(CompanionState {
        devices,
        serving: SessionRecord::live(&state_dir).is_some(),
        conversations,
    })
}

fn stop_session(state_dir: &Path) -> Result<(), String> {
    let Some(record) = SessionRecord::live(state_dir) else {
        return Ok(());
    };
    let pid = libc::pid_t::try_from(record.pid).map_err(|error| error.to_string())?;
    // SIGINT is the session's own Ctrl-C: it ends Tailscale Serve cleanly.
    if unsafe { libc::kill(pid, libc::SIGINT) } != 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    while SessionRecord::live(state_dir).is_some() {
        if Instant::now() > deadline {
            return Err("The phone session did not stop.".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

/// Starts a session in its own session (`setsid`), so it keeps serving the
/// phone when Klide quits or the SSH connection that asked for it closes, and
/// returns its pairing offer. `machine`: a Remote machine's run host, whose
/// data directory is named on the command line.
fn start_session(data: &Path, machine: Option<&str>) -> Result<CompanionOffer, String> {
    use std::io::BufRead;
    use std::os::unix::process::CommandExt;
    let state_dir = data.join("companion");
    std::fs::create_dir_all(&state_dir).map_err(|error| error.to_string())?;
    stop_session(&state_dir)?;
    let log_path = state_dir.join("serve.log");
    let log = std::fs::File::create(&log_path).map_err(|error| error.to_string())?;
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let mut command = Command::new(exe);
    command.args(["companion", "serve", "--for-app"]);
    if let Some(label) = machine {
        command.arg("--data-dir").arg(data).args(["--name", label]);
    }
    // SAFETY: setsid is async-signal-safe and touches no parent state.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(log)
        .spawn()
        .map_err(|error| error.to_string())?;
    let stdout = child.stdout.take().ok_or("The phone session has no output")?;
    // Reap it whenever it ends, so it never lingers as a zombie.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    // The offer is the first JSON line; anything else is skipped.
    let mut reader = std::io::BufReader::new(stdout);
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line).map_err(|error| error.to_string())? == 0
            || line.trim_start().starts_with('{')
        {
            break;
        }
    }
    // Keep draining, so a later write never meets a closed pipe and ends the session.
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut reader, &mut std::io::sink());
    });
    if line.trim().is_empty() {
        let reason = std::fs::read_to_string(&log_path).unwrap_or_default();
        let reason = reason.trim();
        return Err(if reason.is_empty() { "The phone session ended before it could pair.".into() } else { reason.to_owned() });
    }
    let offer: Value = serde_json::from_str(&line).map_err(|error| error.to_string())?;
    Ok(CompanionOffer {
        url: offer["url"].as_str().unwrap_or_default().to_owned(),
        qr: serde_json::from_value(offer["qr"].clone()).map_err(|error| error.to_string())?,
    })
}

#[tauri::command]
pub async fn companion_state() -> Result<CompanionState, String> {
    crate::blocking::run(state).await
}

#[tauri::command]
pub async fn companion_start() -> Result<CompanionOffer, String> {
    crate::blocking::run(|| {
        let data = data_dir()?;
        // Phone access stays on after Klide quits: a background service where
        // there is one, a detached session otherwise.
        #[cfg(target_os = "macos")]
        let service = start_service(&data, "")?;
        #[cfg(not(target_os = "macos"))]
        let service: Option<String> = None;
        match service {
            Some(url) => {
                let qr = render_qr(&url, &data.join("companion"), true)?;
                Ok(CompanionOffer { url, qr })
            }
            None => start_session(&data, None),
        }
    })
    .await
}

/// The machine's phone session as a systemd user service: it outlives SSH,
/// restarts when Tailscale or the session drops, and starts again at boot.
/// Returns a pairing link handed to it, or None where there is no lingering
/// systemd user manager (the caller starts a detached session instead).
#[cfg(target_os = "linux")]
fn start_service(data: &Path, name: &str) -> Result<Option<String>, String> {
    use crate::machine_clock::{lingering, systemctl, word};
    if !lingering() || systemctl(&["--version"]).is_err() {
        return Ok(None);
    }
    let home = crate::cli::home_dir_path().ok_or("No home folder")?;
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let unit = format!(
        "[Unit]\nDescription=Klide phone session\nAfter=network-online.target\n\n[Service]\nExecStart={} companion serve --service --data-dir {} --name {}\nEnvironment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n",
        word(&exe),
        word(data),
        word(Path::new(name))
    );
    let path = home.join(".config/systemd/user").join(SERVICE);
    let changed = std::fs::read_to_string(&path).ok().as_deref() != Some(unit.as_str());
    let state_dir = data.join("companion");
    std::fs::create_dir_all(&state_dir).map_err(|error| error.to_string())?;
    if changed {
        std::fs::create_dir_all(path.parent().unwrap()).map_err(|error| error.to_string())?;
        crate::durable::write_atomic_private(&path, unit.as_bytes())?;
        systemctl(&["daemon-reload"])?;
    }
    systemctl(&["enable", SERVICE])?;
    // A session started by hand, or before this service, holds the port.
    let main = systemctl(&["show", "-p", "MainPID", "--value", SERVICE]).ok().and_then(|pid| pid.parse::<u32>().ok());
    if SessionRecord::live(&state_dir).is_some_and(|record| Some(record.pid) != main) {
        stop_session(&state_dir)?;
    }
    if changed {
        let _ = std::fs::remove_file(state_dir.join("serve.ready"));
        systemctl(&["restart", SERVICE])?;
    } else {
        systemctl(&["start", SERVICE])?;
    }
    let deadline = Instant::now() + Duration::from_secs(30);
    let origin = loop {
        // The running unit's own file; an older build's has no pid.
        let main = systemctl(&["show", "-p", "MainPID", "--value", SERVICE]).ok().and_then(|pid| pid.parse::<u32>().ok());
        match read_ready(&state_dir) {
            Some((Some(pid), origin)) if Some(pid) == main => break origin,
            Some((None, origin)) => break origin,
            _ => {}
        }
        if Instant::now() > deadline {
            let log = Command::new("journalctl")
                .args(["--user", "-u", SERVICE, "-n", "4", "--no-pager", "-o", "cat"])
                .output()
                .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
                .unwrap_or_default();
            return Err(if log.is_empty() { "The phone session did not start.".into() } else { log });
        }
        std::thread::sleep(Duration::from_millis(250));
    };
    Ok(Some(format!("{origin}/#pair={}", hand_offer(&state_dir)?)))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn start_service(_data: &Path, _name: &str) -> Result<Option<String>, String> {
    Ok(None)
}

/// This Mac's phone service: a launchd agent that serves the phone at login
/// and again if it ends, so the phone keeps reaching the Mac after Klide
/// quits or the Mac restarts. The Linux twin is the systemd unit above.
#[cfg(target_os = "macos")]
mod launch_agent {
    use super::*;
    use std::ffi::OsStr;

    pub(super) fn label(data: &Path) -> String {
        crate::scheduled_service::label(data).replacen("com.klide.scheduled", "com.klide.phone", 1)
    }

    pub(super) fn path(data: &Path) -> Result<PathBuf, String> {
        Ok(crate::cli::home_dir_path()
            .ok_or("Cannot locate your home directory")?
            .join("Library/LaunchAgents")
            .join(format!("{}.plist", label(data))))
    }

    fn job(data: &Path) -> String {
        format!("gui/{}/{}", unsafe { libc::geteuid() }, label(data))
    }

    /// No `--data-dir`: this Mac's transcripts live where its settings say.
    /// launchd starts jobs with a bare PATH; this one finds a Homebrew
    /// `tailscale` too. Fixed, so a different shell PATH never rewrites the
    /// plist (each rewrite is a new background-item notice).
    pub(super) fn definition(data: &Path, executable: &Path) -> String {
        use crate::scheduled_service::xml;
        let log = xml(&data.join("companion/service.log").to_string_lossy());
        let path = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>{label}</string>
<key>ProgramArguments</key><array><string>{exe}</string><string>companion</string><string>serve</string><string>--service</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer>
<key>ProcessType</key><string>Background</string>
<key>Umask</key><integer>63</integer>
<key>StandardOutPath</key><string>/dev/null</string>
<key>StandardErrorPath</key><string>{log}</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>{path}</string></dict>
</dict></plist>
"#,
            label = xml(&label(data)),
            exe = xml(&executable.to_string_lossy()),
        )
    }

    /// The pid launchd reports for the agent, when it runs.
    pub(super) fn pid(data: &Path) -> Option<u32> {
        let output = crate::scheduled_service::launchctl(&[OsStr::new("print"), OsStr::new(&job(data))]).ok()?;
        if !output.status.success() {
            return None;
        }
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .find_map(|line| line.trim().strip_prefix("pid = ")?.parse().ok())
    }

    fn loaded(data: &Path) -> bool {
        crate::scheduled_service::launchctl(&[OsStr::new("print"), OsStr::new(&job(data))])
            .is_ok_and(|output| output.status.success())
    }

    fn control(args: &[&OsStr], doing: &str) -> Result<(), String> {
        let output = crate::scheduled_service::launchctl(args)?;
        if output.status.success() {
            Ok(())
        } else {
            Err(format!("Could not {doing} phone access: {}", String::from_utf8_lossy(&output.stderr).trim()))
        }
    }

    /// The agent is registered with these exact bytes and has a process.
    pub(super) fn up_to_date(data: &Path) -> bool {
        let Ok(executable) = std::env::current_exe() else { return false };
        let Ok(plist) = path(data) else { return false };
        std::fs::read_to_string(plist).is_ok_and(|body| body == definition(data, &executable)) && pid(data).is_some()
    }

    /// A development build shares the installed app's data and label, so it
    /// would re-point the installed agent at `target/debug/klide`. It uses the
    /// agent as it is; `KLIDE_DEV_PHONE_SERVICE=1` opts in to registering it.
    pub(super) fn leaves_registration_alone() -> bool {
        cfg!(debug_assertions) && std::env::var_os("KLIDE_DEV_PHONE_SERVICE").is_none()
    }

    pub(super) fn exists(data: &Path) -> bool {
        path(data).is_ok_and(|plist| plist.exists()) && loaded(data)
    }

    /// Registers (or re-points) the agent and makes sure it runs. Identical
    /// bytes are never rewritten: macOS announces a background item on each change.
    pub(super) fn ensure(data: &Path) -> Result<(), String> {
        let executable = std::env::current_exe().map_err(|error| error.to_string())?;
        let contents = definition(data, &executable);
        let plist = path(data)?;
        let same = std::fs::read_to_string(&plist).is_ok_and(|body| body == contents);
        let was_loaded = loaded(data);
        if same && was_loaded {
            if pid(data).is_none() {
                control(&[OsStr::new("kickstart"), OsStr::new(&job(data))], "start")?;
            }
            return Ok(());
        }
        if !same {
            std::fs::create_dir_all(plist.parent().unwrap()).map_err(|error| error.to_string())?;
            crate::durable::write_atomic_private(&plist, contents.as_bytes())?;
        }
        if was_loaded {
            control(&[OsStr::new("bootout"), OsStr::new(&job(data))], "update")?;
        }
        // bootout returns before launchd lets the label go; bootstrapping
        // too soon fails ("Operation already in progress"), as on each update.
        let domain = format!("gui/{}", unsafe { libc::geteuid() });
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if !loaded(data) {
                match control(&[OsStr::new("bootstrap"), OsStr::new(&domain), plist.as_os_str()], "turn on") {
                    Ok(()) => return Ok(()),
                    Err(error) if Instant::now() > deadline => return Err(error),
                    Err(_) => {}
                }
            } else if Instant::now() > deadline {
                return Err("Could not turn on phone access: macOS is still stopping the previous one.".into());
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }

    /// Phone access off: launchd forgets the agent, and it won't come back at login.
    /// The plist goes first: even if launchd refuses, it won't come back at login.
    pub(super) fn remove(data: &Path) -> Result<(), String> {
        let removed = match std::fs::remove_file(path(data)?) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.to_string()),
            _ => Ok(()),
        };
        if loaded(data) {
            control(&[OsStr::new("bootout"), OsStr::new(&job(data))], "turn off")?;
        }
        removed
    }
}

#[cfg(target_os = "macos")]
fn start_service(data: &Path, name: &str) -> Result<Option<String>, String> {
    // The agent serves this Mac's own data. A Mac set up as someone's Remote
    // machine (`--data-dir`, with or without `--name`) keeps a detached session.
    if !name.is_empty() || data_dir().ok().as_deref() != Some(data) {
        return Ok(None);
    }
    // A dev build only uses an agent the installed app registered.
    if launch_agent::leaves_registration_alone() && !launch_agent::exists(data) {
        return Ok(None);
    }
    let state_dir = data.join("companion");
    std::fs::create_dir_all(&state_dir).map_err(|error| error.to_string())?;
    // Two Show codes at once would boot the same job out twice.
    let _lease = crate::process_lock::exclusive(&state_dir.join("install.lock"))?;
    // A session started by hand, or by an older Klide, holds the port.
    if SessionRecord::live(&state_dir).is_some_and(|record| Some(record.pid) != launch_agent::pid(data)) {
        stop_session(&state_dir)?;
    }
    if launch_agent::leaves_registration_alone() {
        if launch_agent::pid(data).is_none() {
            let _ = std::fs::remove_file(state_dir.join("serve.ready"));
        }
    } else {
        // A job about to be (re)started would leave the old one's file behind
        // (bootout ends it without its cleanup), and that would read as ready.
        if !launch_agent::up_to_date(data) {
            let _ = std::fs::remove_file(state_dir.join("serve.ready"));
        }
        launch_agent::ensure(data)?;
    }
    let log = state_dir.join("service.log");
    let deadline = Instant::now() + Duration::from_secs(30);
    let origin = loop {
        // Only the running job's own file: one killed without its cleanup
        // left an older pid's behind.
        if let (Some(pid), Some((Some(ready), origin))) = (launch_agent::pid(data), read_ready(&state_dir)) {
            if pid == ready {
                break origin;
            }
        }
        if Instant::now() > deadline {
            let reason = std::fs::read_to_string(&log).unwrap_or_default();
            let last = reason.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or_default().trim();
            return Err(if last.is_empty() { "Phone access did not start.".into() } else { last.to_owned() });
        }
        std::thread::sleep(Duration::from_millis(250));
    };
    Ok(Some(format!("{origin}/#pair={}", hand_offer(&state_dir)?)))
}

/// Ends the phone session for good: the service no longer starts at boot.
fn stop_everything(data: &Path) -> Result<(), String> {
    // Not while a Show code is registering the agent.
    #[cfg(target_os = "macos")]
    let _lease = {
        let state_dir = data.join("companion");
        std::fs::create_dir_all(&state_dir).map_err(|error| error.to_string())?;
        crate::process_lock::exclusive(&state_dir.join("install.lock"))?
    };
    #[cfg(target_os = "linux")]
    if crate::cli::home_dir_path().is_some_and(|home| home.join(".config/systemd/user").join(SERVICE).exists()) {
        crate::machine_clock::systemctl(&["disable", "--now", SERVICE])?;
    }
    // A job launchd still holds would only restart a stopped session, so
    // the error says so instead.
    #[cfg(target_os = "macos")]
    if launch_agent::leaves_registration_alone() {
        if launch_agent::exists(data) {
            return Err("A development build doesn't turn off the installed Klide's phone access. Turn it off there, or set KLIDE_DEV_PHONE_SERVICE=1.".into());
        }
    } else {
        launch_agent::remove(data)?;
    }
    stop_session(&data.join("companion"))
}

/// "Continue on phone" for a conversation on a Remote machine: the session
/// runs on the machine itself, so the phone reaches it with this Mac asleep.
/// The machine sends only the link; this Mac draws its code. `run`: the
/// conversation being handed over, whose last settings on this Mac go along,
/// so the phone can send its next turn before the Mac has sent one there.
fn start_on_machine(id: &str, run: &str) -> Result<CompanionOffer, String> {
    let machine = crate::machines::get(id).ok_or("This machine is no longer set up.")?;
    let host = &machine.ssh_host;
    if crate::machine_connection::target(host)?.os == crate::remote_platform::HostOs::Windows {
        return Err("The phone can't reach a Windows machine yet.".into());
    }
    let data = data_dir()?;
    let binding = crate::agent::remote_machine::binding(&data, run)?
        .filter(|binding| binding.machine_id == machine.id)
        .ok_or_else(|| format!("This conversation is not on {}.", machine.label()))?;
    if let Some(request) = desktop_hosts(&data).iter().find_map(|dir| kept_request(dir, run)) {
        // A machine that already ran a turn of it holds newer settings; this only fills the gap.
        if let Err(error) = crate::agent::remote_machine::keep_for_phone_on(&binding, request) {
            eprintln!("[companion] could not hand {run} to {}: {error}", machine.label());
        }
    }
    let script = format!(
        "~/.klide/bin/klide companion start --data-dir {} --name {}",
        crate::agent::remote_machine::HOST_DATA,
        crate::delegate::shell_quote(machine.label())
    );
    let output = crate::machine_connection::run(host, &script)?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let offer = stdout
        .lines()
        .find(|line| line.trim_start().starts_with('{'))
        .and_then(|line| serde_json::from_str::<Value>(line).ok());
    let Some(url) = offer.as_ref().and_then(|offer| offer["url"].as_str()) else {
        let reason = String::from_utf8_lossy(&output.stderr);
        let reason = reason.trim();
        return Err(if reason.contains("Usage: klide companion") {
            format!("Update the Klide helper on {} first.", machine.label())
        } else if reason.is_empty() {
            format!("{} did not start the phone session.", machine.label())
        } else {
            reason.to_owned()
        });
    };
    let origin = url.split('/').nth(2).unwrap_or_default();
    if !url.starts_with("https://") || !origin.split(':').next().unwrap_or_default().ends_with(".ts.net") {
        return Err(format!("{} offered a link outside your tailnet.", machine.label()));
    }
    let state_dir = data_dir()?.join("companion");
    std::fs::create_dir_all(&state_dir).map_err(|error| error.to_string())?;
    Ok(CompanionOffer { url: url.to_owned(), qr: render_qr(url, &state_dir, true)? })
}

/// The request a desktop host kept for `run` (`RunHost::keep_for_phone`).
fn kept_request(host: &Path, run: &str) -> Option<crate::agent::types::StartRunRequest> {
    validate_run_id(run).ok()?;
    let bytes = std::fs::read(host.join("companion-turns").join(format!("{run}.json"))).ok()?;
    let mut kept: Value = serde_json::from_slice(&bytes).ok()?;
    serde_json::from_value(kept.get_mut("request")?.take()).ok()
}

#[tauri::command]
pub async fn companion_start_on_machine(machine_id: String, run_id: String) -> Result<CompanionOffer, String> {
    crate::blocking::run(move || start_on_machine(&machine_id, &run_id)).await
}

#[tauri::command]
pub async fn companion_stop_on_machine(machine_id: String) -> Result<(), String> {
    crate::blocking::run(move || {
        let machine = crate::machines::get(&machine_id).ok_or("This machine is no longer set up.")?;
        let script = format!("~/.klide/bin/klide companion stop --data-dir {}", crate::agent::remote_machine::HOST_DATA);
        let output = crate::machine_connection::run(&machine.ssh_host, &script)?;
        if output.status.success() { Ok(()) } else { Err(String::from_utf8_lossy(&output.stderr).trim().to_owned()) }
    })
    .await
}

#[tauri::command]
pub async fn companion_stop() -> Result<(), String> {
    crate::blocking::run(|| stop_everything(&data_dir()?)).await
}

/// A conversation a phone started, for the app's sidebar.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartedConversation {
    id: String,
    workspace_root: Option<String>,
    provider: String,
    model: String,
}

/// A note that can't be read as a phone conversation is removed with a
/// logged reason, so it never hides the rest or comes back every pass.
fn started_conversations(data: &Path) -> Result<Vec<StartedConversation>, String> {
    let mut started = Vec::new();
    for host in desktop_hosts(data) {
        let dir = host.join(crate::agent::daemon::PHONE_STARTED_DIR);
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("Cannot read {}: {error}", dir.display())),
        };
        for entry in entries {
            let path = entry.map_err(|error| error.to_string())?.path();
            if crate::durable::is_tmp_path(&path) {
                continue;
            }
            let bytes = std::fs::read(&path).map_err(|error| format!("Cannot read {}: {error}", path.display()))?;
            match serde_json::from_slice::<StartedConversation>(&bytes) {
                Ok(note) if validate_run_id(&note.id).is_ok() => started.push(note),
                Ok(_) | Err(_) => {
                    eprintln!("klide: removing an unreadable phone conversation note {}", path.display());
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
    }
    Ok(started)
}

fn forget_started(data: &Path, id: &str) -> Result<(), String> {
    validate_run_id(id)?;
    for host in desktop_hosts(data) {
        let path = host.join(crate::agent::daemon::PHONE_STARTED_DIR).join(format!("{id}.json"));
        match std::fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

/// Conversations a paired phone started that the sidebar has not listed yet.
#[tauri::command]
pub async fn companion_started() -> Result<Vec<StartedConversation>, String> {
    crate::blocking::run(|| started_conversations(&data_dir()?)).await
}

/// The sidebar now lists `id`: stop offering it.
#[tauri::command]
pub async fn companion_started_listed(id: String) -> Result<(), String> {
    crate::blocking::run(move || forget_started(&data_dir()?, &id)).await
}

#[tauri::command]
pub async fn companion_revoke(id: String) -> Result<(), String> {
    crate::blocking::run(move || {
        DeviceStore(data_dir()?.join("companion")).update(|devices| {
            devices.retain(|device| device.id != id);
            Ok(())
        })
    })
    .await
}

async fn http_server(
    listener: tokio::net::TcpListener,
    session: Arc<Session>,
) -> Result<(), String> {
    let slots = Arc::new(tokio::sync::Semaphore::new(12));
    loop {
        // A busy moment waits its turn: dropping the connection showed the
        // phone a "Couldn't reach your Mac" that wasn't true.
        let slot = slots.clone().acquire_owned().await.map_err(|error| error.to_string())?;
        let (socket, _) = listener.accept().await.map_err(|error| error.to_string())?;
        let session = session.clone();
        tokio::spawn(async move {
            let _slot = slot;
            let serve = service_fn(move |request: Request<Incoming>| {
                let session = session.clone();
                async move {
                    let (parts, body) = request.into_parts();
                    let body = match body_limit(&parts.method, parts.uri.path()) {
                        Some(limit) => {
                            // A stranger's body is never read.
                            if let Some(response) = session.peer_error(&parts.headers) {
                                return Ok::<_, Infallible>(response);
                            }
                            match Limited::new(body, limit).collect().await {
                                Ok(body) => body.to_bytes(),
                                Err(_) => {
                                    return Ok(error(
                                        StatusCode::PAYLOAD_TOO_LARGE,
                                        "That message is too long.",
                                    ))
                                }
                            }
                        }
                        None => Bytes::new(),
                    };
                    let request = PhoneRequest { method: parts.method, uri: parts.uri, headers: parts.headers, body };
                    let response = tokio::task::spawn_blocking(move || session.handle(&request))
                    .await
                    .unwrap_or_else(|_| {
                        error(StatusCode::SERVICE_UNAVAILABLE, "Klide could not answer.")
                    });
                    Ok::<_, Infallible>(response)
                }
            });
            let serving = hyper::server::conn::http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(5))
                .keep_alive(false)
                .serve_connection(TokioIo::new(socket), serve);
            let _ = tokio::time::timeout(Duration::from_secs(15), serving).await;
        });
    }
}

fn foreground_proxy_is_ready(config: &Value, host: &str, target: &str) -> bool {
    if config
        .get("AllowFunnel")
        .and_then(|routes| routes.get(host))
        .is_some()
    {
        return false;
    }
    config
        .get("Foreground")
        .and_then(Value::as_object)
        .is_some_and(|routes| {
            routes.values().any(|route| {
                route
                    .get("AllowFunnel")
                    .and_then(|routes| routes.get(host))
                    .is_none()
                    && route
                        .get("Web")
                        .and_then(|web| web.get(host))
                        .and_then(|service| service.get("Handlers"))
                        .and_then(|handlers| handlers.get("/"))
                        .and_then(|handler| handler.get("Proxy"))
                        .and_then(Value::as_str)
                        == Some(target)
            })
        })
}

async fn wait_for_serve(cli: &str, host: &str, target: &str) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
        let path = cli.to_owned();
        // Confirm the exact mapping through the local Tailscale daemon. The
        // host may be unable to connect to its own tailnet IP through the VPN.
        let status = async {
            tokio::process::Command::new(path)
                .env("TAILSCALE_BE_CLI", "1")
                .args(["serve", "status", "--json"])
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output()
                .await
        };
        if let Ok(Ok(output)) = tokio::time::timeout(Duration::from_secs(3), status).await {
            if output.status.success()
                && serde_json::from_slice::<Value>(&output.stdout)
                    .is_ok_and(|config| foreground_proxy_is_ready(&config, host, target))
            {
                return Ok(());
            }
        }
        tokio::time::sleep(Duration::from_millis(350)).await;
    }
    Err("Tailscale did not register the private companion route. Check the Tailscale CLI output above.".into())
}

/// The session ends cleanly on Ctrl-C (Klide's own Stop), and on SIGTERM or
/// SIGHUP too (logout, a force quit, `kill`): returning drops the
/// `tailscale serve` child (`kill_on_drop`). Dying on the signal instead left
/// that child holding port 8443, so the next Show code found it taken.
async fn shutdown_signal() -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut terminate = signal(SignalKind::terminate())?;
        let mut hangup = signal(SignalKind::hangup())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result,
            _ = terminate.recv() => Ok(()),
            _ = hangup.recv() => Ok(()),
        }
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c().await
    }
}

/// `machine`: a Remote machine's session, with the label Klide gives it.
/// `service`: the machine's phone service (`start_service`), which prints
/// nothing and takes its codes from `companion start` (`hand_offer`).
async fn serve(data: &Path, runs_dir: PathBuf, for_app: bool, machine: Option<String>, service: bool) -> Result<(), String> {
    if !for_app && !service && !std::io::stdout().is_terminal() {
        return Err("Run companion serve in a terminal to display the QR code.".into());
    }
    let cli = tailscale_cli()?;
    let (host, login) = tailnet_identity(&cli)?;
    if serve_port_in_use(
        &tailscale_json(&cli, &["serve", "status", "--json"])?,
        &host,
    ) {
        return Err(format!("Tailscale port {PORT} is already in use."));
    }

    let state_dir = data.join("companion");
    let _lease = crate::process_lock::try_exclusive(&state_dir.join("serve.lock"))?
        .ok_or("A Klide companion session is already running.")?;
    let _record = SessionRecord::write(&state_dir)?;
    let listener = tokio::net::TcpListener::bind(std::net::SocketAddrV4::new(
        std::net::Ipv4Addr::LOCALHOST,
        0,
    ))
    .await
    .map_err(|error| error.to_string())?;
    let addr = listener.local_addr().map_err(|error| error.to_string())?;
    let short = host.split('.').next().unwrap_or_default().to_owned();
    let (name, machine) = match machine {
        Some(label) => (if label.trim().is_empty() { short } else { label }, true),
        None => (computer_name().unwrap_or(short), false),
    };
    let session = Arc::new(Session {
        name,
        machine,
        host: host.clone(),
        login,
        data: data.to_path_buf(),
        runs_dir,
        locate_host: run_location,
        devices: DeviceStore(state_dir.clone()),
        offer: Mutex::new(None),
        transcripts: Transcripts::default(),
    });

    let target = format!("http://{addr}");
    let mut proxy = tokio::process::Command::new(&cli)
        .env("TAILSCALE_BE_CLI", "1")
        .args(["serve", &format!("--https={PORT}"), &target])
        .stdin(Stdio::null())
        // Settings reads the offer from our stdout: Tailscale's own banner must not land there.
        .stdout(if for_app { Stdio::null() } else { Stdio::inherit() })
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| error.to_string())?;
    let origin = format!("https://{host}");
    let offer_session = session.clone();
    tokio::select! {
        result = http_server(listener, session) => result,
        result = shutdown_signal() => result.map_err(|error| error.to_string()),
        result = proxy.wait() => {
            let status = result.map_err(|error| error.to_string())?;
            Err(format!("Tailscale Serve exited ({status}). Check Tailscale HTTPS setup."))
        }
        result = async {
            wait_for_serve(&cli, &host, &target).await?;
            if service {
                // Removed when the session ends, so `companion start` never hands a code to a dead one.
                let ready = state_dir.join("serve.ready");
                crate::durable::write_atomic_private(&ready, format!("{} {origin}", std::process::id()).as_bytes())?;
                let _ready = SessionRecordGuard(ready);
                return std::future::pending::<Result<(), String>>().await;
            }
            let code = random::<24>()?;
            *offer_session.offer.lock().map_err(|_| "Pairing is unavailable")? = Some(Offer {
                digest: digest(&code), expires: Instant::now() + OFFER_LIFETIME,
            });
            let url = format!("{origin}/#pair={code}");
            if for_app {
                // One line for Settings, then silence: the app stops reading.
                let qr = render_qr(&url, &state_dir, true)?;
                println!("{}", json!({"url": url, "qr": qr}));
                std::io::stdout().flush().map_err(|error| error.to_string())?;
            } else {
                println!("Scan with your iPhone on Tailscale. The offer expires in five minutes.");
                render_qr(&url, &state_dir, false)?;
                println!("Press Ctrl-C to disconnect.");
            }
            std::future::pending::<Result<(), String>>().await
        } => result,
    }
}

fn run_cli(args: &[String]) -> Result<(), String> {
    // `--data-dir`: a Remote machine's run host (`~/.klide/run-host`), whose
    // transcripts sit in its own `runs/`, not where this Mac's settings say.
    let mut words: Vec<&str> = args.iter().map(String::as_str).collect();
    let machine = match words.iter().position(|word| *word == "--data-dir") {
        Some(at) if at + 1 < words.len() => {
            let dir = PathBuf::from(words[at + 1]);
            words.drain(at..at + 2);
            Some(dir)
        }
        Some(_) => return Err("--data-dir needs a folder.".into()),
        None => None,
    };
    let name = match words.iter().position(|word| *word == "--name") {
        Some(at) if at + 1 < words.len() => {
            let label = words[at + 1].to_owned();
            words.drain(at..at + 2);
            Some(label)
        }
        Some(_) => return Err("--name needs a label.".into()),
        None => None,
    };
    let data = match &machine {
        Some(dir) => dir.clone(),
        None => data_dir()?,
    };
    let runs_dir = || match &machine {
        Some(dir) => Ok(dir.join("runs")),
        None => crate::storage::runs_dir_for_data(&data),
    };
    let store = DeviceStore(data.join("companion"));
    match words.as_slice() {
        ["runs"] => list_runs(&data),
        // Detached, for `ssh <machine> klide companion start`: prints the offer and returns.
        ["start"] => {
            // No label: the session names itself after its MagicDNS host.
            let label = machine.as_ref().map(|_| name.clone().unwrap_or_default());
            let url = match &label {
                Some(label) => start_service(&data, label)?,
                // This Mac's own phone access: the launchd agent, as Settings starts it.
                #[cfg(target_os = "macos")]
                None => start_service(&data, "")?,
                #[cfg(not(target_os = "macos"))]
                None => None,
            };
            let url = match url {
                Some(url) => url,
                None => start_session(&data, label.as_deref())?.url,
            };
            println!("{}", json!({"url": url}));
            Ok(())
        }
        ["stop"] => stop_everything(&data),
        ["serve"] | ["serve", "--for-app"] | ["serve", "--service"] => {
            let for_app = words.get(1) == Some(&"--for-app");
            let service = words.get(1) == Some(&"--service");
            let runs_dir = runs_dir()?;
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .map_err(|error| error.to_string())?
                .block_on(serve(&data, runs_dir, for_app, machine.as_ref().map(|_| name.clone().unwrap_or_default()), service))
        }
        ["devices"] => {
            for device in store
                .read()?
                .iter()
                .filter(|device| device.expires_at > unix_time())
            {
                println!("{}", device.id);
            }
            Ok(())
        }
        ["revoke", id] => store.update(|devices| {
            let before = devices.len();
            devices.retain(|device| device.id != *id);
            if devices.len() == before {
                return Err("No paired device with that ID.".into());
            }
            Ok(())
        }),
        _ => Err(
            "Usage: klide companion runs | serve | start | stop | devices | revoke <device-id> [--data-dir <folder>] [--name <label>]".into(),
        ),
    }
}

pub fn cli_main(args: &[String]) -> i32 {
    match run_cli(args) {
        Ok(()) => 0,
        Err(message) => {
            eprintln!("{message}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[test]
    fn changes_list_edits_and_new_files_but_never_follow_a_link_out() {
        let dir = std::env::temp_dir().join(format!("klide-companion-changes-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let git = |args: &[&str]| assert!(std::process::Command::new("git").current_dir(&dir).args(args).output().unwrap().status.success());
        git(&["init", "-q", "-b", "work"]);
        git(&["config", "user.email", "t@example.com"]);
        git(&["config", "user.name", "t"]);
        std::fs::write(dir.join("kept.rs"), "one\ntwo\nthree\n").unwrap();
        git(&["add", "."]);
        git(&["commit", "-qm", "start"]);
        std::fs::write(dir.join("kept.rs"), "one\n2\nthree\n").unwrap();
        std::fs::write(dir.join("new.md"), "hello\nworld\n").unwrap();
        let secret = std::env::temp_dir().join(format!("klide-companion-secret-{}", std::process::id()));
        std::fs::write(&secret, "do not send").unwrap();
        std::os::unix::fs::symlink(&secret, dir.join("link")).unwrap();

        let changes = workspace_changes(dir.to_str().unwrap()).unwrap();
        assert_eq!(changes["branch"], "work");
        assert_eq!(changes["total"], 3);
        assert_eq!((changes["add"].as_u64(), changes["remove"].as_u64()), (Some(3), Some(1)));
        let files = changes["files"].as_array().unwrap();
        let file = |path: &str| files.iter().find(|file| file["path"] == path).unwrap().clone();
        assert!(file("kept.rs")["patch"].as_str().unwrap().contains("-two\n+2"));
        assert_eq!(file("new.md")["patch"], "@@ new file @@\n+hello\n+world");
        assert!(file("link")["patch"].is_null());
        assert!(!changes.to_string().contains("do not send"));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_file(secret);
    }

    use super::*;

    #[test]
    fn ready_file_names_its_pid_and_an_owner_is_required() {
        let dir = std::env::temp_dir().join(format!("klide-ready-{}", random::<12>().unwrap()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("serve.ready"), "42 https://mac.ts.net:8443").unwrap();
        assert_eq!(read_ready(&dir), Some((Some(42), "https://mac.ts.net:8443".into())));
        std::fs::write(dir.join("serve.ready"), "https://mac.ts.net:8443").unwrap();
        assert_eq!(read_ready(&dir), Some((None, "https://mac.ts.net:8443".into())));
        let _ = std::fs::remove_dir_all(&dir);
        let no_owner = json!({"BackendState": "Running", "Self": {}, "Peer": {"a": {"OS": "iOS", "Online": true, "HostName": "iphone"}}});
        assert_eq!(readiness_from(&no_owner).phone, None);
    }

    #[test]
    fn readiness_names_each_missing_step() {
        let ready = json!({
            "BackendState": "Running", "MagicDNSSuffix": "tail.ts.net", "CertDomains": ["mac.tail.ts.net"],
            "Self": {"UserID": 7},
            "Peer": {
                "a": {"OS": "iOS", "Online": true, "UserID": 8, "HostName": "someone-else"},
                "b": {"OS": "iOS", "Online": true, "UserID": 7, "HostName": "iphone"},
            },
        });
        assert_eq!(readiness_from(&ready), Readiness { installed: true, running: true, magic_dns: true, https: true, phone: Some("iphone".into()), service: false });
        let no_https = json!({"BackendState": "Running", "MagicDNSSuffix": "tail.ts.net", "CertDomains": null, "Self": {"UserID": 7}, "Peer": {}});
        assert_eq!(readiness_from(&no_https), Readiness { installed: true, running: true, magic_dns: true, https: false, phone: None, service: false });
        let custom = json!({"BackendState": "Running", "MagicDNSSuffix": "ts.example.com.", "CertDomains": ["mac.ts.example.com"], "Self": {"UserID": 7}, "Peer": {}});
        assert!(readiness_from(&custom).magic_dns);
        let stopped = json!({"BackendState": "Stopped", "MagicDNSSuffix": "tail.ts.net", "CertDomains": ["x"], "Self": {"UserID": 7}});
        assert_eq!(readiness_from(&stopped), Readiness { installed: true, ..Readiness::default() });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_phone_agent_is_a_valid_plist_that_quotes_its_paths() {
        let dir = std::env::temp_dir().join(format!("klide-phone-agent-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let body = launch_agent::definition(Path::new("/Users/me/Library/Application Support/a&b"), Path::new("/Applications/K<l>ide.app/Contents/MacOS/klide"));
        assert!(body.contains("a&amp;b/companion/service.log"));
        assert!(body.contains("K&lt;l&gt;ide.app"));
        assert!(!body.contains("--data-dir"));
        let plist = dir.join("agent.plist");
        std::fs::write(&plist, body).unwrap();
        assert!(Command::new("/usr/bin/plutil").arg("-lint").arg(&plist).output().unwrap().status.success());
        let _ = std::fs::remove_dir_all(dir);
    }
    use crate::agent::{transcripts::append_event, types::AgentMode};
    use http_body_util::BodyExt;

    const RUN: &str = "conversation";

    struct Fixture {
        root: PathBuf,
        session: Session,
    }

    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("klide-companion-{}", random::<12>().unwrap()));
            std::fs::create_dir(&root).unwrap();
            let session = Session {
                host: "mac.example.ts.net:8443".into(),
                login: "owner@example.test".into(),
                data: root.clone(),
                runs_dir: root.clone(),
                locate_host: |data, _| Some(data.to_path_buf()),
                devices: DeviceStore(root.clone()),
                name: "Test Mac".into(),
                machine: false,
                offer: Mutex::new(Some(Offer {
                    digest: digest("offer"),
                    expires: Instant::now() + OFFER_LIFETIME,
                })),
                transcripts: Transcripts::default(),
            };
            Self { root, session }
        }

        fn headers(&self) -> HeaderMap {
            let mut headers = HeaderMap::new();
            headers.insert("host", self.session.host.parse().unwrap());
            headers.insert("tailscale-user-login", self.session.login.parse().unwrap());
            headers.insert(
                "origin",
                format!("https://{}", self.session.host).parse().unwrap(),
            );
            headers
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    /// A request with no body, as the phone sends a read.
    fn bare(method: Method, uri: &hyper::Uri, headers: &HeaderMap) -> PhoneRequest {
        PhoneRequest { method, uri: uri.clone(), headers: headers.clone(), body: Bytes::new() }
    }

    fn start(provider: &str) -> AgentEvent {
        AgentEvent::RunStarted {
            run_id: "conversation".into(),
            cwd: None,
            mode: AgentMode::Chat,
            provider: provider.into(),
            model: "default".into(),
            ts: 1,
        }
    }

    #[test]
    fn phone_prefers_the_imported_title_and_recognizes_older_imports() {
        let fixture = Fixture::new();
        let id = "external-claude-code-abc";
        let message = AgentEvent::UserMessage {
            run_id: id.into(),
            message_id: "import-0".into(),
            text: "Check mobility\nPrivate details".into(),
            attachments: vec![],
            ts: 1,
        };
        let title = AgentEvent::ConversationTitled {
            run_id: id.into(),
            title: "Test handoff".into(),
            ts: 2,
        };
        append_event(&fixture.root, id, 0, &message).unwrap();
        assert_eq!(conversation_title(&fixture.root, id), "Check mobility");
        append_event(&fixture.root, id, 1, &title).unwrap();
        append_event(&fixture.root, id, 2, &message).unwrap();
        assert_eq!(conversation_title(&fixture.root, id), "Test handoff");
        // A conversation started in Klide has no title event either.
        append_event(&fixture.root, "native", 0, &message).unwrap();
        assert_eq!(conversation_title(&fixture.root, "native"), "Check mobility");
    }

    /// The app's conversation database, holding `rows`.
    fn sidebar(fixture: &Fixture, rows: &str) {
        let dir = fixture.root.join("conversations");
        std::fs::create_dir_all(&dir).unwrap();
        let db = rusqlite::Connection::open(dir.join("conversations.sqlite3")).unwrap();
        db.execute_batch(&format!("CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, metadata TEXT NOT NULL);
            INSERT INTO conversations VALUES {rows};")).unwrap();
    }

    #[test]
    fn the_sidebar_is_read_without_writing_the_database() {
        let fixture = Fixture::new();
        assert!(fixture.session.sidebar().unwrap().is_empty());
        assert!(!fixture.root.join("conversations").exists(), "reading creates nothing");
        sidebar(&fixture, r#"('a', 1, '{"title":" Renamed "}'), ('b', 2, '{}')"#);
        let rows: Vec<_> = fixture.session.sidebar().unwrap().into_iter().map(|row| (row.id, row.title)).collect();
        assert_eq!(rows, [("b".to_owned(), String::new()), ("a".to_owned(), "Renamed".to_owned())]);
    }

    #[test]
    fn the_phone_reads_kit_but_only_writes_to_a_cli_the_host_holds() {
        let mut fixture = Fixture::new();
        for (id, provider, writes) in [("a", "codex", true), ("b", "vibe", true), ("d", "openai", false), ("e", "ollama", false)] {
            append_event(&fixture.root, id, 0, &start(provider)).unwrap();
            assert_eq!(fixture.session.locate(id).is_ok(), writes, "{provider}");
            assert!(fixture.session.readable(id).is_ok());
        }
        // The latest turn decides.
        append_event(&fixture.root, "a", 1, &start("openai")).unwrap();
        assert_eq!(fixture.session.locate("a").unwrap_err().status(), StatusCode::CONFLICT);
        assert_eq!((agent_id("openai"), agent_name("kit").as_str(), agent_name("codex").as_str()), ("kit", "Kit", "Codex"));
        // Moved to a machine: a reply here would fork it.
        std::fs::create_dir_all(fixture.root.join("remote-runs")).unwrap();
        std::fs::write(fixture.root.join("remote-runs/b.json"), "{}").unwrap();
        assert_eq!(fixture.session.locate("b").unwrap_err().status(), StatusCode::CONFLICT);
        std::fs::remove_file(fixture.root.join("remote-runs/b.json")).unwrap();
        assert!(fixture.session.locate("b").is_ok());
        // Nothing held by the host: the sidebar decides what is readable, and
        // a transcript it doesn't list (a subagent's) stays on the Mac.
        fixture.session.locate_host = |_, _| None;
        sidebar(&fixture, r#"('b', 2, '{"title":"Listed"}')"#);
        assert!(fixture.session.readable("b").is_ok());
        assert_eq!(fixture.session.locate("b").unwrap_err().status(), StatusCode::CONFLICT);
        assert_eq!(fixture.session.readable("d").unwrap_err().status(), StatusCode::NOT_FOUND);
        // A malformed row costs only its title; an unreadable database is not "gone".
        sidebar(&fixture, r#"('e', 5, 'not json'), ('f', 6, '{"title":3,"cwd":[]}')"#);
        assert!(fixture.session.readable("b").is_ok() && fixture.session.readable("e").is_ok());
        std::fs::write(fixture.root.join("conversations/conversations.sqlite3"), "not a database").unwrap();
        assert_eq!(fixture.session.readable("b").unwrap_err().status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(conversation_list(&fixture.root, &fixture.root, &fixture.session.transcripts).is_err());
    }

    #[test]
    fn the_list_takes_kit_from_the_sidebar_and_knows_a_live_run_from_a_dead_one() {
        let fixture = Fixture::new();
        let ask = AgentEvent::UserQuestionRequested { run_id: "live".into(), request_id: "q_1".into(), question: "Which one?".into(), choices: None, ts: 2 };
        for id in ["live", "dead"] {
            append_event(&fixture.root, id, 0, &start("openrouter")).unwrap();
            append_event(&fixture.root, id, 1, &ask).unwrap();
        }
        append_event(&fixture.root, "subagent", 0, &start("openrouter")).unwrap();
        sidebar(&fixture, r#"('live', 2, '{"title":" My title ","cwd":"/w/KIDE"}'), ('dead', 1, '{}'), ('no-transcript', 3, '{}'), ('run-locks/../dead', 4, '{}')"#);
        let lease = crate::process_lock::exclusive(&fixture.root.join("run-locks/live.lock")).unwrap();
        let list = conversation_list(&fixture.root, &fixture.root, &fixture.session.transcripts).unwrap();
        assert!(fixture.root.join("run-locks/../dead.jsonl").exists(), "the malformed row names a real file");
        assert_eq!(list.len(), 2, "a row whose id is a path is refused, as is one with no transcript");
        let find = |id: &str| list.iter().find(|item| item["id"] == id).unwrap();
        let live = find("live");
        assert_eq!((&live["title"], &live["project"], &live["agent"]["name"]), (&json!("My title"), &json!("KIDE"), &json!("Kit")));
        assert_eq!((&live["working"], &live["waiting"], &live["reply"]), (&json!(true), &json!(true), &json!(false)));
        assert_eq!((&find("dead")["working"], &find("dead")["waiting"]), (&json!(false), &json!(false)));
        let page = |id: &str| fixture.session.turn_page(id, 0).unwrap();
        assert_eq!((&page("live")["live"], &page("dead")["live"]), (&json!(true), &json!(false)));
        assert_eq!(page("live")["events"][1]["mac"], true, "Kit's card is answered on the Mac");
        drop(lease);
        assert_eq!(page("live")["live"], false);
    }

    #[test]
    fn a_long_conversation_arrives_in_few_joined_pages_and_follows_appends() {
        let fixture = Fixture::new();
        let delta = |text: String| AgentEvent::AssistantDelta { run_id: RUN.into(), message_id: "m".into(), text, thinking: None, ts: 2 };
        append_event(&fixture.root, RUN, 0, &start("codex")).unwrap();
        // One real line, repeated: each append syncs to disk, 5000 would take a while.
        append_event(&fixture.root, RUN, 1, &delta("0 ".into())).unwrap();
        let path = fixture.root.join(format!("{RUN}.jsonl"));
        let written = std::fs::read_to_string(&path).unwrap();
        let line = written.lines().last().unwrap().to_owned();
        assert!(line.contains("\"0 \""));
        let rest: String = (1..5000).map(|index| line.replace("\"0 \"", &format!("\"{index} \"")) + "\n").collect();
        std::fs::write(&path, written + &rest).unwrap();
        let (mut from, mut pages, mut text) = (0, 0, String::new());
        loop {
            let page = fixture.session.turn_page(RUN, from).unwrap();
            pages += 1;
            let events = page["events"].as_array().unwrap();
            assert!(events.len() <= 2, "adjacent text is joined");
            text.extend(events.iter().filter(|event| event["type"] == "delta").map(|event| event["text"].as_str().unwrap()));
            from = page["next"].as_u64().unwrap();
            if page["more"] == false { break; }
        }
        assert_eq!(pages, 2);
        assert_eq!(text, (0..5000).map(|index| format!("{index} ")).collect::<String>());
        // Unchanged: the same read. Changed: the new line is there.
        let first = fixture.session.transcripts.read(&fixture.root, RUN).unwrap();
        assert!(Arc::ptr_eq(&first, &fixture.session.transcripts.read(&fixture.root, RUN).unwrap()));
        append_event(&fixture.root, RUN, 5001, &delta("end".into())).unwrap();
        assert_eq!(fixture.session.turn_page(RUN, from).unwrap()["events"][0]["text"], "end");
    }

    #[test]
    fn a_turn_the_user_stopped_does_not_read_as_an_error() {
        let ended = |code: &str| public_event(AgentEvent::RunError {
            run_id: RUN.into(),
            error: crate::agent::types::AgentError { code: code.into(), message: "x".into(), detail: None, retryable: false },
            ts: 1,
        }).unwrap()["text"].clone();
        assert_eq!(ended("aborted"), "Stopped");
        assert_eq!(ended("network"), "Ended with an error");
    }

    #[test]
    fn every_agent_cli_has_a_mark_of_its_own() {
        let fallback = agent_mark("cli:mine", false).1;
        for row in crate::providers::PROVIDERS.iter().filter(|row| row.subscription.is_some()) {
            assert_ne!(agent_mark(row.id, false).1, fallback, "{} needs a mark on the phone", row.id);
        }
        assert_ne!(agent_mark("copilot", false).1, agent_mark("copilot", true).1);
    }

    #[tokio::test]
    async fn the_handler_answers_writes_without_any_server() {
        let fixture = Fixture::new();
        let session = &fixture.session;
        append_event(&fixture.root, RUN, 0, &start("claude-code")).unwrap();
        let token = session.redeem("offer").unwrap().unwrap();
        let send: hyper::Uri = "/api/send".parse().unwrap();
        let post = |headers: &HeaderMap, body: &str| {
            session.handle(&PhoneRequest { method: Method::POST, uri: send.clone(), headers: headers.clone(), body: Bytes::from(body.to_owned()) })
        };
        let mut headers = fixture.headers();
        headers.insert("content-type", "application/json".parse().unwrap());
        // Not paired yet.
        assert_eq!(post(&headers, r#"{"id":"conversation","text":"hi"}"#).status(), StatusCode::UNAUTHORIZED);
        headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
        // Paired, but nothing to send, or not JSON, or from another page.
        let response = post(&headers, r#"{"id":"conversation","text":"  "}"#);
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        assert!(String::from_utf8_lossy(&body).contains("Write a message first."));
        assert_eq!(post(&headers, "not json").status(), StatusCode::BAD_REQUEST);
        let mut form = headers.clone();
        form.insert("content-type", "text/plain".parse().unwrap());
        assert_eq!(post(&form, r#"{"id":"conversation","text":"hi"}"#).status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
        let mut elsewhere = headers.clone();
        elsewhere.insert("origin", "https://unrelated.example".parse().unwrap());
        assert_eq!(post(&elsewhere, r#"{"id":"conversation","text":"hi"}"#).status(), StatusCode::FORBIDDEN);
        // Only the write routes take a body.
        assert_eq!(body_limit(&Method::POST, "/api/send"), Some(MAX_ANSWER_BODY));
        assert_eq!(body_limit(&Method::GET, "/api/send"), None);
        // Stop is a write like the others: paired devices only.
        assert_eq!(body_limit(&Method::POST, "/api/stop"), Some(MAX_ANSWER_BODY));
        let stop = |headers: &HeaderMap, body: &'static str| {
            session.handle(&PhoneRequest { method: Method::POST, uri: "/api/stop".parse().unwrap(), headers: headers.clone(), body: Bytes::from(body) }).status()
        };
        assert_eq!(stop(&elsewhere, r#"{"id":"conversation"}"#), StatusCode::FORBIDDEN);
        assert_eq!(stop(&headers, "{}"), StatusCode::BAD_REQUEST);
        assert_eq!(stop(&headers, r#"{"id":"unknown"}"#), StatusCode::NOT_FOUND);
        assert_eq!(body_limit(&Method::POST, "/api/pair"), None);
    }

    #[tokio::test]
    async fn pair_respects_tailnet_identity_origin_and_device_revocation() {
        let fixture = Fixture::new();
        let session = &fixture.session;
        append_event(&fixture.root, RUN, 0, &start("claude-code")).unwrap();
        let pairing = "/api/pair".parse().unwrap();
        let transcript = "/api/run?id=conversation".parse().unwrap();
        let mut headers = fixture.headers();
        assert_eq!(
            session.handle(&bare(Method::GET, &transcript, &headers))
                .status(),
            StatusCode::UNAUTHORIZED
        );

        headers.insert("authorization", "Pair offer".parse().unwrap());
        headers.remove("tailscale-user-login");
        assert_eq!(
            session.handle(&bare(Method::POST, &pairing, &headers)).status(),
            StatusCode::FORBIDDEN
        );
        headers.insert("tailscale-user-login", session.login.parse().unwrap());
        headers.insert("origin", "https://unrelated.example".parse().unwrap());
        assert_eq!(
            session.handle(&bare(Method::POST, &pairing, &headers)).status(),
            StatusCode::FORBIDDEN
        );
        headers.insert(
            "origin",
            format!("https://{}", session.host).parse().unwrap(),
        );

        let response = session.handle(&bare(Method::POST, &pairing, &headers));
        assert_eq!(response.status(), StatusCode::OK);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let pairing_response: Value = serde_json::from_slice(&body).unwrap();
        let token = pairing_response["token"].as_str().unwrap();
        let persisted =
            std::fs::read_to_string(fixture.root.join("companion-devices.json")).unwrap();
        assert!(!persisted.contains(token.split_once('.').unwrap().1));

        assert_eq!(
            session.handle(&bare(Method::POST, &pairing, &headers)).status(),
            StatusCode::UNAUTHORIZED
        );
        headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
        let response = session.handle(&bare(Method::GET, &transcript, &headers));
        assert_eq!(response.status(), StatusCode::OK);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        assert!(String::from_utf8_lossy(&body).contains("Running"));
        assert!(session.devices.authorize(token).unwrap());
        assert!(!session.devices.authorize("unknown.secret").unwrap());
        // In use, a device's 30 days start again; one renewed today is left alone.
        session.devices.update(|devices| { devices[0].expires_at = unix_time() + 3600; Ok(()) }).unwrap();
        session.devices.renew(token);
        let renewed = session.devices.read().unwrap()[0].expires_at;
        assert!(renewed + 60 >= unix_time() + DEVICE_LIFETIME);
        session.devices.renew(token);
        assert_eq!(session.devices.read().unwrap()[0].expires_at, renewed);

        session
            .devices
            .update(|devices| {
                devices.clear();
                Ok(())
            })
            .unwrap();
        assert_eq!(
            session.handle(&bare(Method::GET, &transcript, &headers))
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    async fn http_listener_allows_only_one_redemption_and_replays_over_http() {
        let fixture = Fixture::new();
        append_event(
            &fixture.root,
            RUN,
            0,
            &start("claude-code"),
        )
        .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let headers = fixture.headers();
        let serving = Arc::new(Session {
            host: fixture.session.host.clone(),
            login: fixture.session.login.clone(),
            data: fixture.root.clone(),
            runs_dir: fixture.root.clone(),
            locate_host: |data, _| Some(data.to_path_buf()),
            devices: fixture.session.devices.clone(),
            offer: Mutex::new(fixture.session.offer.lock().unwrap().take()),
            name: fixture.session.name.clone(),
            machine: fixture.session.machine,
            transcripts: Transcripts::default(),
        });
        let server = tokio::spawn(http_server(listener, serving));
        for (path, content_type) in [
            ("/companion.css", "text/css; charset=utf-8"),
            ("/moonsea.png", "image/png"),
            ("/klide-light.svg", "image/svg+xml"),
            ("/klide-dark.svg", "image/svg+xml"),
            ("/marks/claude-code", "image/png"),
            ("/marks/opencode?dark", "image/svg+xml"),
            ("/marks/cli%3Amine", "image/svg+xml"),
        ] {
            let asset = client
                .get(format!("{base}{path}"))
                .headers(headers.clone())
                .send()
                .await
                .unwrap();
            assert_eq!(asset.status(), StatusCode::OK);
            assert_eq!(asset.headers()[header::CONTENT_TYPE], content_type);
            assert!(!asset.bytes().await.unwrap().is_empty());
        }
        let redeem = || {
            client
                .post(format!("{base}/api/pair"))
                .headers(headers.clone())
                .header("authorization", "Pair offer")
                .send()
        };
        let (first, second) = tokio::join!(redeem(), redeem());
        let mut responses = [first.unwrap(), second.unwrap()];
        responses.sort_by_key(|response| response.status());
        assert_eq!(responses[0].status(), StatusCode::OK);
        assert_eq!(responses[1].status(), StatusCode::UNAUTHORIZED);

        let paired: Value = responses.into_iter().next().unwrap().json().await.unwrap();
        let replay = client
            .get(format!("{base}/api/run?id=conversation&from=0"))
            .headers(headers)
            .bearer_auth(paired["token"].as_str().unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(replay.status(), StatusCode::OK);
        let replay: Value = replay.json().await.unwrap();
        assert_eq!(replay["next"], 1);
        assert_eq!(replay["events"][0]["text"], "Running");
        let answer_url = format!("{base}/api/answer");
        let approval = json!({"id":"conversation","card_id":"delegate-permission-example","reply":{"type":"approve"}});
        let without_token = client
            .post(&answer_url)
            .headers(fixture.headers())
            .json(&approval)
            .send()
            .await
            .unwrap();
        assert_eq!(without_token.status(), StatusCode::UNAUTHORIZED);
        let mut wrong_origin = fixture.headers();
        wrong_origin.insert("origin", "https://unrelated.example".parse().unwrap());
        let cross_origin = client
            .post(&answer_url)
            .headers(wrong_origin)
            .bearer_auth(paired["token"].as_str().unwrap())
            .json(&approval)
            .send()
            .await
            .unwrap();
        assert_eq!(cross_origin.status(), StatusCode::FORBIDDEN);
        let mac_only = client
            .post(&answer_url)
            .headers(fixture.headers())
            .bearer_auth(paired["token"].as_str().unwrap())
            .json(&approval)
            .send()
            .await
            .unwrap();
        assert_eq!(mac_only.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            mac_only.json::<Value>().await.unwrap()["error"],
            COMPANION_APPROVAL_REQUIRES_MAC
        );
        let oversized = client
            .post(&answer_url)
            .headers(fixture.headers())
            .header("content-type", "application/json")
            .body("x".repeat(MAX_ANSWER_BODY + 1))
            .send()
            .await
            .unwrap();
        assert_eq!(oversized.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let standing_approval = client
            .post(&answer_url)
            .headers(fixture.headers())
            .bearer_auth(paired["token"].as_str().unwrap())
            .json(&json!({"id":"conversation","card_id":"delegate-permission-example","reply":{
                "type":"approve","scope":"project"
            }}))
            .send()
            .await
            .unwrap();
        assert_eq!(standing_approval.status(), StatusCode::BAD_REQUEST);
        server.abort();
    }

    #[test]
    fn an_edit_card_keeps_changed_lines_that_look_like_file_headers() {
        let patch = "@@ -1,2 +1,2 @@\n--- old comment\n+++i;\n same";
        let event: AgentEvent = serde_json::from_value(json!({
            "type":"diff_proposed", "runId":"conversation", "ts":1,
            "proposal":{
                "id":"diff-example", "runId":"conversation", "toolCallId":"tool-example",
                "path":"query.sql", "oldContent":"", "newContent":"", "oldHash":"a", "newHash":"b",
                "unifiedDiff":patch, "isCreate":false, "reason":null
            }
        })).unwrap();
        let card = public_event(event).unwrap();
        assert_eq!((&card["details"]["patch"], &card["details"]["cut"]), (&json!(patch), &json!(0)));
    }

    #[test]
    fn permission_replay_displays_only_supported_sandbox_status() {
        for (metadata, expected) in [
            (json!("outside_requested"), "outside_requested"),
            (json!("verified"), "unverified"),
            (Value::Null, "unverified"),
        ] {
            let event: AgentEvent = serde_json::from_value(json!({
                "type":"permission_requested", "runId":"conversation", "ts":1,
                "request":{
                    "id":"delegate-permission-example", "runId":"conversation",
                    "toolCallId":"tool-example", "toolName":"Bash", "summary":"Run command",
                    "reason":"Permission requested", "options":[], "input":{
                        "command":"printf fixture", "delegateSandbox":metadata
                    }
                }
            }))
            .unwrap();
            let visible = public_event(event).unwrap();
            assert_eq!(visible["sandbox"], expected);
            assert_eq!(visible["details"], json!({"command":"printf fixture"}));
        }
    }

    #[test]
    fn expired_offer_cannot_create_a_device() {
        let fixture = Fixture::new();
        fixture
            .session
            .offer
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .expires = Instant::now();
        assert!(fixture.session.redeem("offer").unwrap().is_none());
        assert!(fixture.session.devices.read().unwrap().is_empty());
    }

    #[test]
    fn a_handed_code_pairs_a_running_session_once() {
        let fixture = Fixture::new();
        let code = hand_offer(&fixture.root).unwrap();
        assert!(fixture.session.redeem("wrong").unwrap().is_none());
        assert!(fixture.session.redeem(&code).unwrap().is_some());
        assert!(fixture.session.redeem(&code).unwrap().is_none());
        assert_eq!(fixture.session.devices.read().unwrap().len(), 1);
    }

    #[test]
    fn replay_follows_every_turn_and_hides_reasoning() {
        let fixture = Fixture::new();
        let session = &fixture.session;
        let events = [
            start("claude-code"),
            AgentEvent::AssistantDelta {
                run_id: RUN.to_owned(),
                message_id: "message".into(),
                text: "Visible".into(),
                thinking: Some("private reasoning".into()),
                ts: 2,
            },
            AgentEvent::ObservedToolCall {
                run_id: RUN.to_owned(),
                tool_call_id: "tool".into(),
                provider: "claude-code".into(),
                name: "Bash".into(),
                input: json!({"command":"cargo test"}),
                summary: "cargo test".into(),
                parent_tool_call_id: None,
                ts: 2,
            },
            AgentEvent::ObservedToolCall {
                run_id: RUN.to_owned(),
                tool_call_id: "nested".into(),
                provider: "claude-code".into(),
                name: "Read".into(),
                input: json!({}),
                summary: "sub-agent step".into(),
                parent_tool_call_id: Some("tool".into()),
                ts: 2,
            },
            AgentEvent::RunResult {
                run_id: RUN.to_owned(),
                result: json!({}),
                ts: 3,
            },
            start("claude-code"),
            AgentEvent::UserMessage {
                run_id: RUN.to_owned(),
                message_id: "next".into(),
                text: "Next turn".into(),
                attachments: Vec::new(),
                ts: 4,
            },
        ];
        for (index, event) in events.iter().enumerate() {
            append_event(&fixture.root, RUN, index as u64, event).unwrap();
        }
        let page = session.turn_page(RUN, 0).unwrap();
        assert_eq!(page["next"], 7);
        assert_eq!(page["more"], false);
        let text = page.to_string();
        assert!(text.contains("Visible") && text.contains("Next turn"));
        assert!(text.contains("cargo test"));
        assert!(!text.contains("private") && !text.contains("sub-agent step"));
        assert_eq!(session.current_turn(RUN).unwrap(), 5);
        assert_eq!(session.turn_page(RUN, 7).unwrap()["events"], json!([]));
        assert!(session.turn_page(RUN, 8).is_err());
    }

    #[test]
    fn readiness_requires_exact_foreground_proxy_and_excludes_funnel() {
        let host = "mac.example.ts.net:8443";
        let target = "http://127.0.0.1:12345";
        let web = json!({ (host): {"Handlers": {"/": {"Proxy": target}}} });
        let config = json!({"Foreground":{"session":{"Web":web.clone()}}});
        assert!(foreground_proxy_is_ready(&config, host, target));
        assert!(!foreground_proxy_is_ready(
            &config,
            host,
            "http://127.0.0.1:9"
        ));
        assert!(!foreground_proxy_is_ready(
            &json!({"Web": web.clone()}),
            host,
            target
        ));
        assert!(!foreground_proxy_is_ready(
            &json!({
                "AllowFunnel": {(host): true},
                "Foreground":{"session":{"Web": web}}
            }),
            host,
            target
        ));
    }

    #[test]
    fn detect_port_conflicts_and_public_funnel_routes() {
        let host = "mac.example.ts.net:8443";
        assert!(!serve_port_in_use(&json!(null), host));
        assert!(!serve_port_in_use(&json!({"TCP":{"443":{}}}), host));
        assert!(serve_port_in_use(&json!({"TCP":{"8443":{}}}), host));
        assert!(serve_port_in_use(
            &json!({"AllowFunnel":{(host):true}}),
            host
        ));
        assert!(serve_port_in_use(
            &json!({"Foreground":{"active":{"Web":{(host):{}}}}}),
            host
        ));
    }
}
