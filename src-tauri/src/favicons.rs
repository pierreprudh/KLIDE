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
    // SVG is text, and may open with an XML declaration or a comment before
    // the element itself, so the element is looked for rather than required
    // first. In an `<img>` at a `data:` URI it is inert: no script runs.
    // A document with no `<svg` in its head is not an icon — an RSS feed and
    // an XHTML error page open with `<?xml` exactly like an SVG does.
    let head = &bytes[..bytes.len().min(300)];
    if head.windows(4).any(|w| w.eq_ignore_ascii_case(b"<svg")) {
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
        // Read from the original, so the path's own casing survives: paths are
        // case-sensitive even when tags are not.
        let tag = &html[start..end];
        if names_an_icon(tag) {
            if let Some(href) = attribute(tag, "href") {
                if !href.trim().is_empty() {
                    return Some(href.trim().to_string());
                }
            }
        }
        from = end;
    }
    None
}

/// Whether a `<link>` tag's `rel` names an icon.
///
/// `rel` is a whitespace-separated list of link types, so `icon`,
/// `shortcut icon` and `apple-touch-icon` all name one and `rel="iconic"` names
/// none. Matching the value's tokens rather than a substring is what keeps a
/// stylesheet from being read as a favicon.
fn names_an_icon(tag: &str) -> bool {
    let Some(rel) = attribute(tag, "rel") else {
        return false;
    };
    rel.split_ascii_whitespace().any(|token| {
        // The tag was found case-insensitively, but its value kept its own
        // casing: `REL="Icon"` is still an icon.
        let token = token.to_ascii_lowercase();
        token == "icon" || token == "apple-touch-icon" || token == "mask-icon"
    })
}

/// One attribute's value from a tag's source, quoted either way.
///
/// The name has to start a word: `data-rel=` is not `rel=`, and an attribute's
/// position in the tag is irrelevant — the whole tag is searched.
fn attribute<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let lower = tag.to_ascii_lowercase();
    let needle = format!("{name}=");
    let mut from = 0;
    while let Some(at) = lower[from..].find(&needle) {
        let start = from + at;
        from = start + needle.len();
        let boundary = tag[..start]
            .chars()
            .next_back()
            .is_none_or(|c| c.is_ascii_whitespace() || c == '<' || c == '/');
        if !boundary {
            continue;
        }
        let rest = &tag[start + needle.len()..];
        let quote = rest.chars().next()?;
        if quote != '"' && quote != '\'' {
            // An unquoted value ends at whitespace or the tag's own close.
            return Some(rest.split(|c: char| c.is_whitespace() || c == '>').next().unwrap_or(""));
        }
        let rest = &rest[1..];
        let end = rest.find(quote)?;
        return Some(&rest[..end]);
    }
    None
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

/// At most `cap` bytes from `url`.
///
/// Three answers, and the difference matters to the caller: `Ok(Some(bytes))`
/// is content, `Ok(None)` is "the site answered and has nothing here", and
/// `Err` is "couldn't ask" — offline, timed out, refused. The last must never be
/// mistaken for the second: a laptop opened without a network would otherwise
/// pin a globe onto every link it could not reach, for the rest of the session.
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
) -> Result<Option<Vec<u8>>, String> {
    let response = client
        .get(url)
        .send()
        .map_err(|e| format!("Couldn't reach {url}: {e}"))?;
    if !response.status().is_success() {
        return Ok(None);
    }
    if !prefix_is_useful && response.content_length().is_some_and(|len| len > cap as u64) {
        return Ok(None);
    }
    // One byte past the cap, so "too long" is distinguishable from "exactly
    // long enough".
    let mut bytes = Vec::new();
    response
        .take(cap as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Couldn't read {url}: {e}"))?;
    if bytes.is_empty() {
        return Ok(None);
    }
    if bytes.len() > cap {
        if !prefix_is_useful {
            return Ok(None);
        }
        bytes.truncate(cap);
    }
    Ok(Some(bytes))
}

/// The site's own icon, fetched: its named icon, else the well-known path.
///
/// `Ok(None)` — the site has no icon Klide can read. `Err` — the site could not
/// be asked this time, which says nothing about whether it has one.
fn fetch(host: &str) -> Result<Option<String>, String> {
    let client = client()?;
    let page = format!("https://{host}/");
    let mut candidates: Vec<String> = Vec::new();
    // The front page knows best — it names the 180-pixel touch icon on the
    // sites that bother, which reads far better than a 16-pixel .ico. A front
    // page that can't be reached is not fatal on its own: `/favicon.ico` often
    // answers from the same host, so the failure is only reported if nothing
    // else worked.
    let mut page_error: Option<String> = None;
    match get(&client, &page, MAX_HTML_BYTES, true) {
        Ok(Some(html)) => {
            if let Ok(text) = String::from_utf8(html) {
                candidates.extend(icon_href(&text).and_then(|href| absolute(&href, host)));
            }
        }
        Ok(None) => {}
        Err(e) => page_error = Some(e),
    }
    candidates.push(format!("https://{host}/favicon.ico"));
    for url in candidates {
        match get(&client, &url, MAX_ICON_BYTES, false) {
            Ok(Some(bytes)) => {
                if let Some(mime) = sniff_mime(&bytes) {
                    return Ok(Some(data_uri(mime, &bytes)));
                }
                // The site answered with something that is not an image — an
                // HTML error page where an icon should be. That is a site with
                // no icon Klide can read, not a failure.
            }
            Ok(None) => {}
            Err(e) => page_error = Some(e),
        }
    }
    match page_error {
        Some(e) => Err(e),
        None => Ok(None),
    }
}

/// The icon for `url`, from this session's memory, the disk, or the site.
fn resolve(app: &tauri::AppHandle, url: &str) -> Result<Option<String>, String> {
    let Some(host) = host_of(url) else {
        // Not a website: nothing to ask, and nothing that could answer later.
        return Ok(None);
    };
    if let Ok(cache) = memory().lock() {
        if let Some(hit) = cache.get(&host) {
            return Ok(Some(hit.clone()));
        }
    }
    let Some(dir) = cache_dir(app) else {
        return Ok(None);
    };
    let file = cache_file(&dir, &host);
    if fresh(&file) {
        if let Ok(uri) = std::fs::read_to_string(&file) {
            if uri.starts_with("data:image/") {
                if let Ok(mut cache) = memory().lock() {
                    cache.insert(host, uri.clone());
                }
                return Ok(Some(uri));
            }
        }
    }
    let Some(uri) = fetch(&host)? else {
        return Ok(None);
    };
    let _ = std::fs::create_dir_all(&dir);
    let _ = crate::durable::write_atomic(&file, uri.as_bytes());
    if let Ok(mut cache) = memory().lock() {
        cache.insert(host, uri.clone());
    }
    Ok(Some(uri))
}

/// The icon of the site `url` points at, as a `data:` URI.
///
/// Three answers, because the caller caches them differently:
///
/// * `Ok(Some(uri))` — the icon, and it is good for a month on disk.
/// * `Ok(None)` — the site has no icon Klide can read. Final for the session;
///   asking again would only cost a request.
/// * `Err(why)` — the site could not be asked just now (offline, timed out,
///   refused). Nothing is known about its icon, so the renderer keeps the
///   neutral globe and tries again later rather than pinning it.
#[tauri::command]
pub async fn favicon_for(app: tauri::AppHandle, url: String) -> Result<Option<String>, String> {
    // `run` hands back the closure's own `Result`, which is already the shape
    // the renderer needs: `Ok(None)` and `Err` stay distinguishable.
    crate::blocking::run(move || resolve(&app, &url)).await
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
        // An XML prolog is not enough to be an icon: a feed and an error page
        // both open that way.
        assert_eq!(sniff_mime(b"<?xml version=\"1.0\"?><rss version=\"2.0\">"), None);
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

        // `rel` comes after `href` on plenty of real pages.
        let page = r#"<link href="/brand.svg" rel="icon" type="image/svg+xml">"#;
        assert_eq!(icon_href(page).as_deref(), Some("/brand.svg"));

        // `rel` is a token list: `iconic` is not `icon`, and `data-rel` is not
        // `rel`.
        let page = r#"<link rel="iconic" href="/nope.png">"#;
        assert_eq!(icon_href(page), None);
        let page = r#"<link data-rel="icon" href="/nope.png">"#;
        assert_eq!(icon_href(page), None);
        let page = r#"<link rel="preload stylesheet" href="/a.css">"#;
        assert_eq!(icon_href(page), None);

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
