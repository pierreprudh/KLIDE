//! Self-hosted models a Remote machine may use.
//!
//! A self-hosted endpoint (`custom_providers.rs`) lives on this Mac: its
//! address in `~/.klide/custom_providers.json`, its token in a `.env`. An
//! agent on a Remote machine needs both there. The person picks the endpoints
//! per machine; turning on key sync never sends one, because a model server
//! often belongs to a network the machine is not meant to know about.
//!
//! **The address is guarded like the token.** Both travel as one record and
//! land where synced API keys do: behind the Linux secret wall, or in a macOS
//! Run host's memory (`secret_wall.rs`). In a plain config file an agent's
//! command could rewrite the address and have the host send the token to a
//! server of its choice.
//!
//! An endpoint is tried from the machine before anything is stored there, so
//! "added" means the machine reached it.
use crate::custom_providers::{CustomProvider, CUSTOM_ID_PREFIX};
use crate::machine_inference::{self as inference, Manifest, Scope};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// A host that holds self-hosted endpoints beside its API keys.
pub const CAPABILITY: &str = "self-hosted";

/// One endpoint as a machine holds it, stored as the "key" of its id.
#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Held {
    pub label: String,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub default_model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

/// Never prints the token.
impl std::fmt::Debug for Held {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Held").field("label", &self.label).field("base_url", &self.base_url).field("token", &self.token.is_some()).finish()
    }
}

/// An id that can name a folder on the machine: `custom:` and a plain slug,
/// what Settings mints (`customIdFromLabel`).
pub fn is_id(id: &str) -> bool {
    id.strip_prefix(CUSTOM_ID_PREFIX).is_some_and(|slug| {
        (1..=64).contains(&slug.len()) && slug.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}

/// Read a stored or sent record, checked the way Settings checks an endpoint.
pub fn parse(id: &str, record: &str) -> Result<Held, String> {
    let invalid = || format!("The {id} endpoint is not valid");
    let held: Held = serde_json::from_str(record).map_err(|_| invalid())?;
    let provider = crate::custom_providers::normalize(provider(id, &held)).map_err(|_| invalid())?;
    let token_ok = held.token.as_deref().is_none_or(|t| !t.trim().is_empty() && !t.chars().any(char::is_control));
    if !is_id(id) || provider.base_url != held.base_url || !token_ok || held.label.chars().any(char::is_control) { return Err(invalid()); }
    Ok(held)
}

fn provider(id: &str, held: &Held) -> CustomProvider {
    CustomProvider { id: id.into(), label: held.label.clone(), base_url: held.base_url.clone(), default_model: held.default_model.clone(), token_ref: None }
}

/// The endpoint this machine was given for `id`. Only a Run host has any.
pub fn held(id: &str) -> Option<Held> {
    if !is_id(id) || !inference::is_run_host() { return None; }
    parse(id, &inference::stored(id).ok()??).ok()
}

/// [`held`] as the config every provider lookup reads.
pub fn held_provider(id: &str) -> Option<CustomProvider> {
    held(id).map(|h| provider(id, &h))
}

/// Refuse an address that means "this computer": on the machine it would
/// name the machine itself.
fn travels(label: &str, base_url: &str) -> Result<(), String> {
    use std::net::IpAddr;
    let url = reqwest::Url::parse(base_url).map_err(|_| format!("{label} has no valid address"))?;
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']).trim_end_matches('.').to_ascii_lowercase();
    let local = match host.parse::<IpAddr>() {
        Ok(ip) => { let ip = ip.to_canonical(); ip.is_loopback() || ip.is_unspecified() }
        Err(_) => host == "localhost" || host.ends_with(".localhost"),
    };
    if local { return Err(format!("{label} is at {host}, an address only this Mac can reach. Give it a network address, such as its Tailscale name, in Settings → API")); }
    Ok(())
}

/// The records of `ids` on this Mac. One no longer configured is left out, so
/// the next send removes it from the machine too. A token that does not
/// resolve now fails the set: sent without it, the endpoint would stop working.
pub fn local<'a>(ids: impl IntoIterator<Item = &'a String>) -> Result<BTreeMap<String, String>, String> {
    let configured = crate::custom_providers::list();
    ids.into_iter().filter_map(|id| configured.iter().find(|p| &p.id == id)).map(|p| {
        if !is_id(&p.id) { return Err(format!("{} can't be sent to a machine. Add it again in Settings → API, then choose it here", p.label)); }
        travels(&p.label, &p.base_url)?;
        let token = crate::providers::custom_token_for_config(p, None);
        if let (Some(reference), None) = (&p.token_ref, &token) {
            return Err(format!("{reference} for {} did not resolve on this Mac. Open the project whose .env holds it, or put it in ~/.klide/.env", p.label));
        }
        let record = Held { label: p.label.clone(), base_url: p.base_url.trim_end_matches('/').into(), default_model: p.default_model.clone(), token };
        Ok((p.id.clone(), serde_json::to_string(&record).map_err(|e| e.to_string())?))
    }).collect()
}

/// Host side, before storing: ask each endpoint in `ids` for its models.
pub fn try_from_here(records: &BTreeMap<String, String>, ids: &[String]) -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
    for id in ids {
        let held = parse(id, records.get(id).ok_or("The endpoint to try is not in the set")?)?;
        let url = provider(id, &held).models_url();
        runtime.block_on(crate::self_hosted_probe::probe(&url, held.token.clone()))
            .map_err(|error| format!("{} was not added. Tried from the machine: {error}", held.label))?;
    }
    Ok(())
}

/// What the person approves: the machine, and each new endpoint's address.
fn prompt(ssh_host: &str, records: &BTreeMap<String, String>, fresh: &[String]) -> String {
    let lines: Vec<String> = fresh.iter().filter_map(|id| parse(id, records.get(id)?).ok())
        .map(|h| format!("  {}  {}{}", h.label, h.base_url, if h.token.is_some() { "  with its token" } else { "" })).collect();
    format!("Let this machine use\n\n{}\n\non\n\n  {ssh_host}\n\nThe address and token are copied there over SSH. Conversations on the machine will send their messages and code to this server.", lines.join("\n"))
}

/// The endpoints whose record differs from what the person last approved.
fn fresh(records: &BTreeMap<String, String>, approved: &Manifest) -> Vec<String> {
    inference::manifest_of(records).into_iter().filter(|(id, print)| approved.get(id) != Some(print)).map(|(id, _)| id).collect()
}

/// Set which self-hosted endpoints a machine may use: exactly `endpoints`.
/// A new or changed one is confirmed in a native dialog drawn here, so no
/// renderer can send it unseen; taking one away just erases it there.
#[tauri::command]
pub async fn machine_share_endpoints(app: tauri::AppHandle, id: String, endpoints: Vec<String>) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let lookup = id.clone();
    let (approved_for, records) = crate::blocking::run(move || {
        let machine = crate::machines::get(&lookup).ok_or("Machine is no longer configured")?;
        crate::machines::validate_machine(&machine)?;
        let records = local(&endpoints)?;
        if !records.is_empty() {
            let os = crate::machine_connection::target(&machine.ssh_host)?.os;
            let out = crate::machine_connection::run(&machine.ssh_host, &format!("{} ptyd capabilities 2>/dev/null", os.helper_word()))?;
            let capabilities = String::from_utf8_lossy(&out.stdout).into_owned();
            inference::sync_supported(os, &capabilities)?;
            if !capabilities.split_whitespace().any(|c| c == CAPABILITY) || machine.helper_sha256.is_none() {
                return Err("Update the Klide helper on this machine to use self-hosted models there".into());
            }
        }
        Ok((machine, records))
    }).await?;
    let fresh = fresh(&records, &approved_for.endpoints);
    if !fresh.is_empty() {
        let text = prompt(&approved_for.ssh_host, &records, &fresh);
        let approved = crate::blocking::run(move || Ok(app.dialog().message(text)
            .title("Use Self-Hosted Model")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom("Allow".into(), "Cancel".into()))
            .blocking_show())).await?;
        if !approved { return Err("Cancelled; nothing was sent".into()); }
    }
    crate::blocking::run(move || {
        let _held = inference::sync_lock()?;
        let machine = crate::machines::get(&id).ok_or("Machine was removed; nothing was sent")?;
        if machine.ssh_host != approved_for.ssh_host || machine.helper_sha256 != approved_for.helper_sha256 || machine.endpoints != approved_for.endpoints {
            return Err("This machine changed while you were confirming; nothing was sent. Try again".into());
        }
        let held = inference::push(&machine.ssh_host, records, machine.helper_sha256.as_deref(), Scope::Endpoints, fresh)?;
        crate::machines::set_endpoints(&machine.id, held.clone())?;
        Ok(held.into_keys().collect())
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(url: &str, token: Option<&str>) -> String {
        serde_json::to_string(&Held { label: "Lab".into(), base_url: url.into(), default_model: "qwen".into(), token: token.map(Into::into) }).unwrap()
    }

    #[test]
    fn only_a_plain_slug_can_name_an_endpoint_on_a_machine() {
        for id in ["custom:lab", "custom:my-lab-2", "custom:a1"] { assert!(is_id(id), "{id}"); }
        for id in ["lab", "custom:", "custom:../x", "custom:a/b", "custom:A", "custom:a b", "openrouter", &format!("custom:{}", "a".repeat(65))] { assert!(!is_id(id), "{id}"); }
    }

    #[test]
    fn a_record_is_checked_before_it_is_stored_and_never_prints_its_token() {
        let held = parse("custom:lab", &record("https://lab.example/v1", Some("tok-secret"))).unwrap();
        assert_eq!(held.token.as_deref(), Some("tok-secret"));
        assert!(!format!("{held:?}").contains("tok-secret"));
        for bad in [
            record("file:///etc/passwd", None),
            record("https://user:pw@lab.example/v1", None),
            record("https://lab.example/v1/chat/completions", None),
            record("https://lab.example/v1", Some("a\nb")),
            record("https://lab.example/v1", Some(" ")),
            "sk-plain-key".into(),
        ] { assert!(parse("custom:lab", &bad).is_err(), "{bad}"); }
        assert!(parse("openrouter", &record("https://lab.example/v1", None)).is_err());
    }

    #[test]
    fn an_address_that_means_this_mac_is_refused() {
        for url in ["http://127.0.0.1:18080/v1", "http://localhost:8000/v1", "http://localhost.:8000/v1", "http://api.localhost/v1", "http://0.0.0.0:1/v1", "http://[::1]:8000/v1", "http://[::ffff:127.0.0.1]:8000/v1"] {
            assert!(travels("Lab", url).unwrap_err().contains("only this Mac"), "{url}");
        }
        for url in ["http://100.64.1.2:8000/v1", "https://lab.tail1234.ts.net/v1", "https://llm.example.com/v1"] { assert!(travels("Lab", url).is_ok(), "{url}"); }
    }

    #[test]
    fn only_a_new_or_changed_endpoint_asks_again_and_the_prompt_shows_no_token() {
        let records: BTreeMap<String, String> = [
            ("custom:lab".to_string(), record("https://lab.example/v1", Some("tok-secret"))),
            ("custom:open".to_string(), record("https://open.example/v1", None)),
        ].into();
        let mut approved = inference::manifest_of(&records);
        assert!(fresh(&records, &approved).is_empty());
        approved.insert("custom:lab".into(), "another address".into());
        assert_eq!(fresh(&records, &approved), ["custom:lab"]);
        let text = prompt("me@vps", &records, &["custom:lab".into()]);
        assert!(text.contains("https://lab.example/v1  with its token") && text.contains("me@vps"));
        assert!(!text.contains("tok-secret") && !text.contains("open.example"));
    }

    /// A tiny model server that answers one request and returns what it saw.
    fn serve(status: &'static str) -> (String, std::thread::JoinHandle<String>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let seen = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut head = [0u8; 2048];
            let n = stream.read(&mut head).unwrap();
            let body = r#"{"data":[{"id":"qwen"}]}"#;
            write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            String::from_utf8_lossy(&head[..n]).into_owned()
        });
        (url, seen)
    }

    #[test]
    fn an_endpoint_is_tried_with_its_token_and_a_refusal_names_it() {
        let (url, seen) = serve("200 OK");
        let records = [("custom:lab".to_string(), record(&url, Some("tok-secret")))].into();
        try_from_here(&records, &["custom:lab".into()]).unwrap();
        let request = seen.join().unwrap().to_ascii_lowercase();
        assert!(request.starts_with("get /v1/models") && request.contains("authorization: bearer tok-secret"), "{request}");

        let (url, seen) = serve("401 Unauthorized");
        let records = [("custom:lab".to_string(), record(&url, Some("tok-secret")))].into();
        let error = try_from_here(&records, &["custom:lab".into()]).unwrap_err();
        seen.join().unwrap();
        assert!(error.starts_with("Lab was not added") && error.contains("refused") && !error.contains("tok-secret"), "{error}");
        try_from_here(&records, &[]).unwrap();
    }
}
