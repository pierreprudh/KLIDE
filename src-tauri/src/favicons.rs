//! The icon of the site a link points at.
//!
//! A link that reads as its name still leaves a reader asking "which place is
//! this?" — and a message carrying five addresses is a wall of slugs until each
//! one wears its site's own mark. So the mark comes from the site itself:
//! `https://<host>/favicon.ico`, or the `<link rel="icon">` its front page
//! names when that first door is shut.
//!
//! Never from a third-party favicon service. A conversation that mentions a
//! host tells that host what it already knows; routing the same host through a
//! favicon aggregator would tell a stranger every site the conversation was
//! about, and a local-first editor does not trade that for a 16-pixel picture.
//!
//! The bytes reach the renderer as a `data:` URI, so the webview's CSP stays as
//! narrow as it was (`img-src 'self' data: blob:`) and nothing an answer writes
//! can make the app load a remote image. Fetching is bounded — one request per
//! icon, six seconds, 96 KB — and cached on disk under `<app data>/favicons/`,
//! so a thread reopened a week later paints its icons without a network at all.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use tauri::Manager;

/// Long enough for a slow host, short enough that a dead one never holds a
/// conversation's paint.
const TIMEOUT: Duration = Duration::from_secs(6);
/// An icon is a thumbnail, and 256 KB is already a generous thumbnail: a site
/// that answers with more is answering with something else. Hugging Face's own
/// `.ico` is 205 KB — a dozen sizes in one file — which is why the cap is not
/// the 16 KB it looks like it should be.
const MAX_ICON_BYTES: usize = 256 * 1024;
/// Enough of a front page to reach its `<head>`. A page longer than this is
/// read only this far: its icons are named near the top, and the rest is the
/// body of a document nobody is going to look at.
const MAX_HTML_BYTES: usize = 128 * 1024;
/// An icon that has not changed in a month is not about to.
const FRESH_FOR: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// Icons resolved this session, keyed by host: reopening a thread re-renders
/// the same links, and the second paint must not wait on anything.
fn memory() -> &'static Mutex<HashMap<String, String>> {
    static MEMORY: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    MEMORY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The host a link names, when it names one worth asking about.
///
/// Only `http(s)` URLs: the caller is a link, and a link that is not a web
/// address has no site to wear. Credentials and ports are dropped, because a
/// favicon request goes to the site, not to whoever the URL pretends to be.
/// Address literals and `.local` names are refused — they are this machine or
/// the room it sits in, not a website with an icon, and an app that runs
/// locally has no business knocking on its own doors on a model's say-so.
pub fn host_of(url: &str) -> Option<String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    let rest = if let Some(rest) = lower.strip_prefix("https://") {
        &trimmed[trimmed.len() - rest.len()..]
    } else if let Some(rest) = lower.strip_prefix("http://") {
        &trimmed[trimmed.len() - rest.len()..]
    } else {
        return None;
    };
    // The authority ends where the path, the query or the fragment begins.
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let after_user = authority.rsplit('@').next().unwrap_or("");
    let host = after_user.split(':').next().unwrap_or("");
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 || !host.contains('.') {
        return None;
    }
    if host == "localhost" || host.ends_with(".local") || host.ends_with(".localhost") {
        return None;
    }
    let labels_ok = host.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    });
    if !labels_ok {
        return None;
    }
    // `192.168.1.5` and `[::1]` both end in something that is not a name.
    let tld = host.rsplit('.').next().unwrap_or("");
    if tld.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(host)
}

/// What the bytes are. A site's `Content-Type` is a claim, and `/favicon.ico`
/// answering with an HTML error page is common enough to matter, so the magic
/// bytes get the last word. `None` means "this is not an image", which is how a
/// page pretending to be an icon gets dropped.
pub fn sniff_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0x00, 0x00, 0x01, 0x00]) || bytes.starts_with(&[0x00, 0x00, 0x02, 0x00]) {
        return Some("image/x-icon");
    }
    if bytes.starts_with(b"GIF8") {
        return Some("image/gif");
    }
    if bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("image/jpeg");
    }
    // SVG is text, and may open with a declaration, a comment or a doctype
    // before the element itself. In an <img> at a data: URI it is inert: no
    // script runs, and nothing it says reaches the document.
    let head = &bytes[..bytes.len().min(300)];
    if head.starts_with(b"<svg") || head.starts_with(b"<?xml") || head.starts_with(b"<!--") {
        return Some("image/svg+xml");
    }
    if head.starts_with(b"<!DOCTYPE svg") || head.starts_with(b"<!doctype svg") {
        return Some("image/svg+xml");
    }
    None
}

/// A front page's own declaration of its icon, as a URL to fetch.
///
/// Scanned by hand rather than by a parser: the `<head>` of a page is one line
/// of well-formed markup for every site that has an icon, and a dependency that
/// walks a whole document to find one attribute would be the larger moving
/// part.
pub fn icon_href(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let mut from = 0;
    while let Some(at) = lower[from..].find("<link") {
        let start = from + at;
        let end = lower[start..].find('>')? + start;
        let tag = &lower[start..end];
        // `rel="icon"`, `rel="shortcut icon"`, `rel="apple-touch-icon"`: all of
        // them say "icon" in the rel, and `mask-icon` is the only one that
        // could be confused for a word.
        let names_an_icon = tag
            .split_once("rel=")
            .map(|(_, rest)| {
                let rest = rest.trim_start_matches(['"', '\'']);
                rest.starts_with("icon")
                    || rest.starts_with("shortcut")
                    || rest.starts_with("apple-touch-icon")
            })
            .unwrap_or(false);
        if names_an_icon {
            // Read from the original, so the path's own casing survives: paths
            // are case-sensitive even when tags are not.
            if let Some(href) = attribute(&html[start..end], "href") {
                if !href.trim().is_empty() {
                    return Some(href.trim().to_string());
                }
            }
        }
        from = end;
    }
    None
}

/// One attribute's value from a tag's source, quoted either way.
fn attribute<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let lower = tag.to_ascii_lowercase();
    let at = lower.find(&format!("{name}="))?;
    let rest = &tag[at + name.len() + 1..];
    let quote = rest.chars().next()?;
    if quote != '"' && quote != '\'' {
        // An unquoted value ends at whitespace or the tag's own close.
        return Some(rest.split(|c: char| c.is_whitespace() || c == '>').next().unwrap_or(""));
    }
    let rest = &rest[1..];
    let end = rest.find(quote)?;
    Some(&rest[..end])
}

/// Where a declared href points, given the host whose page declared it.
fn absolute(href: &str, host: &str) -> Option<String> {
    let href = href.trim();
    let lower = href.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") {
        return Some(href.to_string());
    }
    // Protocol-relative (`//cdn.example/icon.png`) and root-relative
    // (`/static/icon.svg`) both come from a page served over https.
    if let Some(rest) = href.strip_prefix("//") {
        return Some(format!("https://{rest}"));
    }
    if href.starts_with('/') {
        return Some(format!("https://{host}{href}"));
    }
    if href.is_empty() || href.starts_with("data:") || href.contains("://") {
        return None;
    }
    Some(format!("https://{host}/{href}"))
}

/// `<app data>/favicons` — beside the attachments, and for the same reason: it
/// belongs to this machine's copies of conversations, not to any project.
fn cache_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("favicons"))
}

/// A host is already limited to letters, digits, dots and hyphens by
/// `host_of`, so it is safe to spell a file with.
fn cache_file(dir: &Path, host: &str) -> PathBuf {
    dir.join(format!("{host}.txt"))
}

fn fresh(path: &Path) -> bool {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|at| SystemTime::now().duration_since(at).ok())
        .map(|age| age < FRESH_FOR)
        .unwrap_or(false)
}

fn data_uri(mime: &str, bytes: &[u8]) -> String {
    use base64::Engine;
    format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .user_agent("Klide/1.0 (favicon)")
        .timeout(TIMEOUT)
        .build()
        .map_err(|e| format!("Unable to prepare the icon fetch: {e}"))
}

/// At most `cap` bytes from `url`, or nothing at all.
///
/// `prefix_is_useful` is what an over-long body means: a front page is worth
/// having from its first byte — the `<head>` and its icon links come first —
/// while half an image is not an icon at all, so an oversized one is refused
/// rather than cut.
fn get(
    client: &reqwest::blocking::Client,
    url: &str,
    cap: usize,
    prefix_is_useful: bool,
) -> Option<Vec<u8>> {
    let response = client.get(url).send().ok()?;
    if !response.status().is_success() {
        return None;
    }
    if !prefix_is_useful && response.content_length().is_some_and(|len| len > cap as u64) {
        return None;
    }
    // One byte past the cap, so "too long" is distinguishable from "exactly
    // long enough".
    let mut bytes = Vec::new();
    response.take(cap as u64 + 1).read_to_end(&mut bytes).ok()?;
    if bytes.is_empty() {
        return None;
    }
    if bytes.len() > cap {
        if !prefix_is_useful {
            return None;
        }
        bytes.truncate(cap);
    }
    Some(bytes)
}

/// The site's own icon, fetched: its named icon, else the well-known path.
fn fetch(host: &str) -> Option<String> {
    let client = client().ok()?;
    let page = format!("https://{host}/");
    let mut candidates: Vec<String> = Vec::new();
    // The front page knows best — it names the 180-pixel touch icon on the
    // sites that bother, which reads far better than a 16-pixel .ico.
    if let Some(html) = get(&client, &page, MAX_HTML_BYTES, true) {
        if let Ok(text) = String::from_utf8(html) {
            candidates.extend(icon_href(&text).and_then(|href| absolute(&href, host)));
        }
    }
    candidates.push(format!("https://{host}/favicon.ico"));
    for url in candidates {
        let Some(bytes) = get(&client, &url, MAX_ICON_BYTES, false) else {
            continue;
        };
        if let Some(mime) = sniff_mime(&bytes) {
            return Some(data_uri(mime, &bytes));
        }
    }
    None
}

/// The icon for `url`, from this session's memory, the disk, or the site.
fn resolve(app: &tauri::AppHandle, url: &str) -> Option<String> {
    let host = host_of(url)?;
    if let Ok(cache) = memory().lock() {
        if let Some(hit) = cache.get(&host) {
            return Some(hit.clone());
        }
    }
    let dir = cache_dir(app)?;
    let file = cache_file(&dir, &host);
    if fresh(&file) {
        if let Ok(uri) = std::fs::read_to_string(&file) {
            if uri.starts_with("data:image/") {
                if let Ok(mut cache) = memory().lock() {
                    cache.insert(host, uri.clone());
                }
                return Some(uri);
            }
        }
    }
    let uri = fetch(&host)?;
    let _ = std::fs::create_dir_all(&dir);
    let _ = crate::durable::write_atomic(&file, uri.as_bytes());
    if let Ok(mut cache) = memory().lock() {
        cache.insert(host, uri.clone());
    }
    Some(uri)
}

/// The icon of the site `url` points at, as a `data:` URI.
///
/// `None` is a state, not a failure: a site with no icon Klide can read keeps
/// the neutral globe, and the caller draws nothing else. Nothing here surfaces
/// a network error to a conversation — a picture beside a link may be missing,
/// and that is all there is to say about it.
#[tauri::command]
pub async fn favicon_for(app: tauri::AppHandle, url: String) -> Option<String> {
    crate::blocking::run(move || Ok::<_, String>(resolve(&app, &url)))
        .await
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_host_of_a_link() {
        assert_eq!(
            host_of("https://huggingface.co/blog/harness-adapters-at-scale").as_deref(),
            Some("huggingface.co")
        );
        assert_eq!(
            host_of("https://HuggingFace.co:443/x?y=1#z").as_deref(),
            Some("huggingface.co")
        );
        assert_eq!(
            host_of("http://user:secret@example.com/").as_deref(),
            Some("example.com")
        );
        assert_eq!(host_of("https://tauri.app.").as_deref(), Some("tauri.app"));
    }

    #[test]
    fn refuses_what_is_not_a_web_site() {
        for url in [
            "mailto:a@b.co",
            "javascript:alert(1)",
            "data:image/png;base64,AA",
            "https://localhost:1420/",
            "https://192.168.1.5/",
            "https://printer.local/",
            "https://",
            "https://somedotlessname/path",
            "not a url",
        ] {
            assert_eq!(host_of(url), None, "{url} should not be fetched");
        }
    }

    #[test]
    fn tells_an_image_from_a_page() {
        assert_eq!(sniff_mime(b"\x89PNG\r\n\x1a\nrest"), Some("image/png"));
        assert_eq!(sniff_mime(b"\x00\x00\x01\x00\x20\x20"), Some("image/x-icon"));
        assert_eq!(sniff_mime(b"GIF89a"), Some("image/gif"));
        assert_eq!(sniff_mime(b"RIFF\x00\x00\x00\x00WEBPVP8"), Some("image/webp"));
        assert_eq!(sniff_mime(b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>"), Some("image/svg+xml"));
        assert_eq!(sniff_mime(b"<?xml version=\"1.0\"?><svg/>"), Some("image/svg+xml"));
        assert_eq!(sniff_mime(b"<!DOCTYPE html><html>"), None);
        assert_eq!(sniff_mime(b""), None);
    }

    #[test]
    fn finds_the_icon_a_page_names() {
        let page = r#"<head><meta charset="utf-8">
            <link rel="stylesheet" href="/app.css">
            <link rel="shortcut icon" href="/static/favicon.ico">
            <link rel="apple-touch-icon" href="https://cdn.example.com/touch.png">
        </head>"#;
        assert_eq!(icon_href(page).as_deref(), Some("/static/favicon.ico"));

        // Casing in a path survives; the tag's own casing does not matter.
        let page = r#"<LINK REL="Icon" HREF="/Static/Brand.svg">"#;
        assert_eq!(icon_href(page).as_deref(), Some("/Static/Brand.svg"));

        assert_eq!(icon_href("<head></head>"), None);
        assert_eq!(icon_href(r#"<link rel="stylesheet" href="/a.css">"#), None);
    }

    #[test]
    fn resolves_a_declared_href_against_its_host() {
        assert_eq!(
            absolute("/static/icon.svg", "example.com").as_deref(),
            Some("https://example.com/static/icon.svg")
        );
        assert_eq!(
            absolute("//cdn.example.com/i.png", "example.com").as_deref(),
            Some("https://cdn.example.com/i.png")
        );
        assert_eq!(
            absolute("icon.png", "example.com").as_deref(),
            Some("https://example.com/icon.png")
        );
        assert_eq!(absolute("data:image/png;base64,AA", "example.com"), None);
        assert_eq!(absolute("", "example.com"), None);
    }

    #[test]
    fn spells_a_cache_file_with_the_host() {
        assert_eq!(
            cache_file(Path::new("/tmp/favicons"), "huggingface.co"),
            PathBuf::from("/tmp/favicons/huggingface.co.txt")
        );
    }
}
