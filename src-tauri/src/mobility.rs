//! An MCP request can open a review, never start a move. The request is a
//! short-lived, single-use file; the running app picks it up itself (`watch`),
//! so a dev build and the installed app never take each other's requests.
mod vibe_receipt;
pub(crate) mod receipt;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Source {
    Conversation { run: String, root: String },
    Native { provider: String, session: String },
    // Internal only, resolved before returning a request to the webview.
    Receipt { provider: String, receipt: String },
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request {
    source: Source,
    machine: String,
    created: i64,
}

fn directory() -> Result<PathBuf, String> {
    Ok(crate::cli::home_dir_path()
        .ok_or("Home directory unavailable")?
        .join(if cfg!(debug_assertions) { ".klide/move-requests-dev" } else { ".klide/move-requests" }))
}

pub(crate) fn destination(machine: &str) -> Result<String, String> {
    let name = machine.trim();
    if name.is_empty() || name.len() > 160 || name.chars().any(char::is_control) {
        return Err("Use a configured Klide machine name.".into());
    }
    Ok(name.into())
}

/// Kit's own request. Kit can read the answer and try again, so what the card
/// would only fail on later is refused here, with the names to choose from.
pub(crate) fn request_from_kit(source: Source, provider: &str, machine: &str) -> Result<serde_json::Value, String> {
    if !crate::machine_inference::remote_api_provider(provider) {
        return Err(format!("This conversation runs on {provider}, which only works on this Mac. Nothing has moved. Tell the user to choose a hosted model first, and end this turn."));
    }
    let id = saved_machine(&crate::machines::saved()?, machine)?;
    request(source, &id)
}

/// The saved machine `name` means: its id or the name Klide shows for it, else
/// the only one sharing a word with it ("my VPS" is klide-vps). A loose match
/// is safe because the card names the machine before anything moves.
fn saved_machine(machines: &[crate::machines::Machine], name: &str) -> Result<String, String> {
    fn shown(m: &crate::machines::Machine) -> &str {
        m.label.as_deref().map(str::trim).filter(|l| !l.is_empty()).unwrap_or(&m.id)
    }
    let name = name.trim();
    fn words(s: &str) -> Vec<String> {
        s.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(String::from).collect()
    }
    let asked = words(name);
    let exact: Vec<_> = machines.iter().filter(|m| m.id == name || shown(m) == name).collect();
    let same: Vec<_> = machines.iter().filter(|m| !asked.is_empty() && (words(&m.id) == asked || words(shown(m)) == asked)).collect();
    let alike: Vec<_> = machines.iter().filter(|m| words(shown(m)).iter().any(|w| asked.contains(w))).collect();
    // Several matches at one step are a question for the user, never a guess.
    if let Some([only]) = [&exact, &same, &alike].into_iter().find(|found| !found.is_empty()).map(|found| &found[..]) {
        return Ok(only.id.clone());
    }
    if machines.is_empty() {
        return Err("No machine is saved in Klide. Nothing has moved. Tell the user to add one in Settings → Machines, and end this turn.".into());
    }
    let names: Vec<_> = machines.iter().map(shown).collect();
    Err(format!(
        "No single saved machine is named \"{name}\". Saved machines: {}. If one is clearly what the user meant, call again with its exact name; otherwise ask them which.",
        names.join(", ")
    ))
}

pub(crate) fn request(source: Source, machine: &str) -> Result<serde_json::Value, String> {
    if !cfg!(target_os = "macos") {
        return Err("Request a move from Klide on the source Mac.".into());
    }
    let req = Request {
        source,
        machine: destination(machine)?,
        created: crate::agent::transcripts::now_ms(),
    };
    let dir = directory()?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let ticket = format!("{:032x}", u128::from_le_bytes(random));
    let path = dir.join(&ticket);
    crate::durable::write_atomic_private(
        &path,
        &serde_json::to_vec(&req).map_err(|e| e.to_string())?,
    )?;
    // Bring the installed app forward (or launch it); `watch` delivers the
    // ticket. A dev build is already running and must not launch the other.
    if !cfg!(debug_assertions) {
        let opened = std::process::Command::new("/usr/bin/open")
            .args(["-b", "com.pierre.klide"])
            .status();
        if !opened.is_ok_and(|s| s.success()) {
            let _ = std::fs::remove_file(path);
            return Err("Could not open the Klide app for approval.".into());
        }
    }
    Ok(
        serde_json::json!({"status":"requested","text":"Requested a move in Klide. Nothing has moved yet. End this turn now and ask the user to review the destination in Klide. Do not retry or continue working here."}),
    )
}

pub(crate) fn valid_ticket(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn take(dir: &Path, ticket: &str, now: i64) -> Result<Request, String> {
    if !valid_ticket(ticket) {
        return Err("Invalid move request".into());
    }
    let path = dir.join(ticket);
    let expired = "This move request expired or was already opened.";
    let bytes = std::fs::read(&path).map_err(|_| expired)?;
    std::fs::remove_file(path).map_err(|_| expired)?;
    let req: Request = serde_json::from_slice(&bytes).map_err(|_| "Invalid move request")?;
    if !(0..300_000).contains(&now.saturating_sub(req.created)) {
        return Err(expired.into());
    }
    Ok(req)
}

#[tauri::command]
pub(crate) async fn take_move_request(ticket: String) -> Result<Request, String> {
    crate::blocking::run(move || {
        let mut request = take(&directory()?, &ticket, crate::agent::transcripts::now_ms())?;
        if let Source::Receipt { provider, receipt } = &request.source {
            request.source = receipt::resolve(provider, receipt, &request.machine, request.created)?;
        }
        if let Source::Native { provider, session } = &request.source {
            if let Some(run) = crate::delegate::run_sessions::hosted_run(provider, session)? {
                let root = crate::delegate::find_run(&crate::delegate::ProcessEnv, provider, session)
                    .and_then(|row| row.cwd)
                    .ok_or("Could not verify the project for this Klide conversation.")?;
                request.source = Source::Conversation { run, root };
            }
        }
        Ok(request)
    }).await
}

/// Tickets waiting in `dir` that this app has not handed to the window yet.
fn fresh(dir: &Path, seen: &mut std::collections::HashSet<String>) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let names: Vec<String> = entries.flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| valid_ticket(n))
        // A request nobody reviewed in time (the app was closed) is dropped
        // quietly instead of surfacing as an error on the next launch.
        .filter(|n| {
            let old = std::fs::metadata(dir.join(n)).and_then(|m| m.modified()).ok()
                .and_then(|t| t.elapsed().ok()).is_some_and(|age| age.as_secs() >= 300);
            if old { let _ = std::fs::remove_file(dir.join(n)); }
            !old
        })
        .collect();
    seen.retain(|n| names.contains(n));
    names.into_iter().filter(|n| seen.insert(n.clone())).collect()
}

/// Hand each new move request to the window as a `klide://move` link, the
/// same review path a link takes. Polls once a second: a request is rare and
/// the directory is tiny.
pub(crate) fn watch(app: tauri::AppHandle) {
    let Ok(dir) = directory() else { return };
    std::thread::spawn(move || {
        let mut seen = std::collections::HashSet::new();
        loop {
            let urls: Vec<String> = fresh(&dir, &mut seen).into_iter()
                .map(|t| format!("klide://move?ticket={t}")).collect();
            if !urls.is_empty() { crate::deep_link::receive(&app, urls); }
            std::thread::sleep(std::time::Duration::from_secs(1));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn move_tickets_are_local_single_use_and_expire() {
        let dir = std::env::temp_dir().join(crate::agent::transcripts::run_id());
        std::fs::create_dir_all(&dir).unwrap();
        let id = "ab".repeat(16);
        let write = || {
            std::fs::write(dir.join(&id),br#"{"source":{"kind":"native","provider":"codex","session":"abc"},"machine":"box","created":12}"#).unwrap()
        };
        write();
        assert!(take(&dir, "../escape", 13).is_err());
        assert_eq!(take(&dir, &id, 13).unwrap().machine, "box");
        assert!(take(&dir, &id, 13).is_err());
        write();
        assert!(take(&dir, &id, 300012).is_err());
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn kit_names_a_saved_machine_or_learns_the_names() {
        let machines: Vec<crate::machines::Machine> = serde_json::from_value(serde_json::json!([
            {"id": "machine-1", "label": "klide-vps", "sshHost": "secret-host"},
            {"id": "klide-box", "sshHost": "klide-box"},
        ])).unwrap();
        assert_eq!(saved_machine(&machines, "klide-vps").unwrap(), "machine-1");
        assert_eq!(saved_machine(&machines, " klide-box ").unwrap(), "klide-box");
        for name in ["Klide-vps", "klide vps", "vps", "my VPS"] {
            assert_eq!(saved_machine(&machines, name).unwrap(), "machine-1", "{name}");
        }
        assert!(saved_machine(&machines, "klide").is_err(), "two machines share that word");
        assert!(saved_machine(&machines, "").is_err());
        let error = saved_machine(&machines, "the gaming pc").unwrap_err();
        assert!(error.contains("klide-vps, klide-box"), "{error}");
        assert!(!error.contains("secret-host"), "{error}");
        assert!(saved_machine(&[], "klide-vps").unwrap_err().contains("Settings"));
        let source = Source::Conversation { run: "r".into(), root: "/w".into() };
        assert!(request_from_kit(source, "ollama", "klide-vps").unwrap_err().contains("only works on this Mac"));
    }

    #[test]
    fn the_watcher_delivers_each_ticket_once() {
        let dir = std::env::temp_dir().join(crate::agent::transcripts::run_id());
        std::fs::create_dir_all(&dir).unwrap();
        let id = "cd".repeat(16);
        std::fs::write(dir.join(&id), b"{}").unwrap();
        std::fs::write(dir.join("not-a-ticket"), b"{}").unwrap();
        let mut seen = Default::default();
        assert_eq!(fresh(&dir, &mut seen), vec![id.clone()]);
        assert!(fresh(&dir, &mut seen).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
