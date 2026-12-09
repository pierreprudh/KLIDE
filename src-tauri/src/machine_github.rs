//! GitHub as klide-bot on a Remote machine: branches and pull requests,
//! never a merge.
//!
//! A machine with GitHub access on holds the klide-bot App's private key and
//! mints its own installation tokens — one hour long, narrowed to the one
//! repository a Run's checkout points at, `contents`, `pull_requests` and
//! `issues` write and nothing else. The "never merges" half is GitHub's, not ours: `main`
//! requires a PR and one approval after the last push, and GitHub never lets
//! an App approve a pull request it opened.
//!
//! **Where the key lives.** On the Mac, in the Keychain (`secrets.rs`); the
//! renderer only ever learns whether one is stored. On the machine, under the
//! secret wall (`~/.klide/remote-api/github-app/`, `secret_wall.rs`), so no
//! agent command can read it: the walled Run host reads it through the handle
//! it opened before walling, and mints.
//!
//! **What a Run gets.** Each command a Run starts and each Delegate CLI turn
//! ([`run_env`]) gets, in its own environment only: `GH_TOKEN`, a git
//! credential helper for `https://github.com` that is this binary
//! (`klide github-token get`), an `insteadOf` so an ssh origin uses it, and
//! klide-bot as author and committer. Nothing global is written: no
//! `~/.gitconfig`, no `gh auth`.
//!
//! **Never on the spawn path.** [`run_env`] runs for every command, so it
//! only reads the token cache; a mint (two GitHub calls) runs on a background
//! thread, one per repository at a time, and a failed one backs off before
//! it is tried again. A child that starts before its token lands gets the
//! helper and the shim, which find it later; while minting fails it gets no
//! GitHub access at all — never a late start.
//!
//! **Long runs.** A token lives an hour. The helper inside the wall cannot
//! mint (it can't see the key) — it reads the per-repository token cache the
//! host keeps fresh: every repository a Run used is refreshed while it is in
//! use. `gh` reads `GH_TOKEN` once per call, so a Run's `PATH` leads with a
//! small `gh` shim that asks the helper for the current token each call; a
//! process that kept `GH_TOKEN` from its start (a long-lived script) still
//! holds a token that expires.
//!
//! **Narrowing.** The repository comes from the Run's checkout, and inside the
//! wall the helper can only return tokens the host minted for those. More
//! repositories later need only the App installed on them.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The capability word `klide ptyd capabilities` prints when this host knows
/// `ptyd github-app` / `ptyd github-status` and `klide github-token`.
pub const CAPABILITY: &str = "github-app";
/// klide-bot's App id (also the repository variable `KLIDE_BOT_APP_ID`).
pub const DEFAULT_APP_ID: u64 = 5_890_720;
pub const BOT_NAME: &str = "klide-bot[bot]";
pub const BOT_EMAIL: &str = "360338153+klide-bot[bot]@users.noreply.github.com";
/// The folder under the wall's covered folder (`secret_wall::SECRETS`).
pub const DIR: &str = "github-app";
const KEY_FILE: &str = "private-key.pem";
const CONFIG_FILE: &str = "app.json";
const API: &str = "https://api.github.com";
/// A host hands a Run a token with at least this long left, and refreshes the
/// repositories in use before they drop below it.
const RUN_MIN_LEFT: i64 = 45 * 60;
/// `klide github-token` with the key at hand mints when less than this is left.
const CLI_MIN_LEFT: i64 = 10 * 60;
/// Inside the wall nothing can mint: any token still valid this long will do.
const WALLED_MIN_LEFT: i64 = 60;

// ── Repository ────────────────────────────────────────────────────────────

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Repo {
    pub owner: String,
    pub name: String,
}

impl Repo {
    pub fn slug(&self) -> String { format!("{}/{}", self.owner, self.name) }

    /// `owner/name`, with the characters GitHub allows and nothing that
    /// could walk out of the token cache folder.
    pub fn parse(slug: &str) -> Result<Repo, String> {
        let slug = slug.trim().trim_end_matches('/');
        let slug = slug.strip_suffix(".git").unwrap_or(slug);
        let (owner, name) = slug.split_once('/').ok_or("Name a repository as owner/name.")?;
        let ok = |part: &str| !part.is_empty() && part.len() <= 100 && !matches!(part, "." | "..")
            && part.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
        if !ok(owner) || !ok(name) || name.contains('/') { return Err("Name a repository as owner/name.".into()); }
        Ok(Repo { owner: owner.into(), name: name.into() })
    }

    /// From an `origin` URL: `https://github.com/o/r(.git)`, `git@github.com:o/r.git`
    /// or `ssh://git@github.com/o/r.git`. Anything not on github.com is `None`.
    pub fn from_origin(origin: &str) -> Option<Repo> {
        let origin = origin.trim();
        let path = if let Some(path) = origin.strip_prefix("git@github.com:") {
            path.to_string()
        } else {
            let url = reqwest::Url::parse(origin).ok()?;
            let plain = url.password().is_none() && url.query().is_none() && url.fragment().is_none();
            if url.host_str() != Some("github.com") || !matches!(url.scheme(), "https" | "ssh") || !plain { return None; }
            url.path().trim_start_matches('/').to_string()
        };
        Repo::parse(&path).ok()
    }
}

/// The repository a checkout's `origin` points at, when it is on github.com.
type OriginMemo = Mutex<HashMap<PathBuf, (Instant, Option<Repo>)>>;
const ORIGIN_TTL: Duration = Duration::from_secs(60);
/// A long-lived host sees worktrees come and go: the memo stays this small.
const ORIGIN_MEMO_MAX: usize = 256;

fn checkout_repo(cwd: &Path) -> Option<Repo> {
    static MEMO: OnceLock<OriginMemo> = OnceLock::new();
    let memo = MEMO.get_or_init(Default::default);
    // A command per tool call would otherwise pay a `git` spawn each time.
    if let Some((at, repo)) = memo.lock().ok().and_then(|m| m.get(cwd).cloned()) {
        if at.elapsed() < ORIGIN_TTL { return repo; }
    }
    let repo = crate::machines::origin_repo(&cwd.to_string_lossy()).and_then(|o| Repo::from_origin(&o));
    if let Ok(mut m) = memo.lock() { remember_origin(&mut m, cwd, repo.clone(), Instant::now()); }
    repo
}

/// Insert one answer, dropping expired ones and then the oldest past the cap.
fn remember_origin(memo: &mut HashMap<PathBuf, (Instant, Option<Repo>)>, cwd: &Path, repo: Option<Repo>, now: Instant) {
    memo.retain(|_, (at, _)| now.saturating_duration_since(*at) < ORIGIN_TTL);
    while memo.len() >= ORIGIN_MEMO_MAX {
        let Some(oldest) = memo.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone()) else { break };
        memo.remove(&oldest);
    }
    memo.insert(cwd.to_path_buf(), (now, repo));
}

// ── The App key ───────────────────────────────────────────────────────────

#[derive(Clone)]
pub struct AppKey {
    pub app_id: u64,
    pub pem: String,
}

impl AppKey {
    /// A one-way name for this key + App id: enough to tell "the machine holds
    /// the Mac's key" from "a different one", useless to sign anything.
    pub fn fingerprint(&self) -> String {
        crate::machine_inference::fingerprint(&format!("{}:{}", self.app_id, self.pem.trim()))
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppConfig { app_id: u64 }

/// The DER inside a PEM block, and its label.
fn pem_der(pem: &str) -> Result<(String, Vec<u8>), String> {
    use base64::Engine;
    let text = pem.trim();
    let begin = text.find("-----BEGIN ").ok_or("Not a PEM private key.")?;
    let rest = &text[begin + 11..];
    let label_end = rest.find("-----").ok_or("Not a PEM private key.")?;
    let label = rest[..label_end].to_string();
    let body_start = label_end + 5;
    let end = rest.find(&format!("-----END {label}-----")).ok_or("The PEM private key is incomplete.")?;
    let body: String = rest[body_start..end].chars().filter(|c| !c.is_whitespace()).collect();
    let der = base64::engine::general_purpose::STANDARD.decode(body).map_err(|_| "The PEM private key is not valid base64.")?;
    Ok((label, der))
}

/// An RSA private key from a GitHub App `.pem` (PKCS#1, as GitHub downloads
/// it, or PKCS#8).
pub fn parse_key(pem: &str) -> Result<ring::signature::RsaKeyPair, String> {
    let (label, der) = pem_der(pem)?;
    let parsed = match label.as_str() {
        "RSA PRIVATE KEY" => ring::signature::RsaKeyPair::from_der(&der),
        "PRIVATE KEY" => ring::signature::RsaKeyPair::from_pkcs8(&der),
        "ENCRYPTED PRIVATE KEY" => return Err("The private key is encrypted; use the .pem GitHub downloaded.".into()),
        _ => return Err("That file is not an RSA private key.".into()),
    };
    parsed.map_err(|e| format!("That file is not a usable RSA private key ({e})."))
}

fn b64url(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// The App's JWT: RS256, issued a minute in the past (clock drift), valid
/// nine minutes — GitHub's limit is ten.
pub fn app_jwt(app_id: u64, key: &ring::signature::RsaKeyPair, now: i64) -> Result<String, String> {
    let header = b64url(br#"{"alg":"RS256","typ":"JWT"}"#);
    let claims = b64url(serde_json::json!({ "iat": now - 60, "exp": now + 540, "iss": app_id.to_string() }).to_string().as_bytes());
    let input = format!("{header}.{claims}");
    let mut signature = vec![0; key.public().modulus_len()];
    key.sign(&ring::signature::RSA_PKCS1_SHA256, &ring::rand::SystemRandom::new(), input.as_bytes(), &mut signature)
        .map_err(|_| "Could not sign the App token.")?;
    Ok(format!("{input}.{}", b64url(&signature)))
}

#[cfg_attr(not(unix), allow(dead_code))]
fn private_mode_ok(mode: u32) -> bool { matches!(mode & 0o777, 0o600 | 0o400) }

/// A private file by path: missing is `None`; it must be a regular file of
/// mode 600 or 400 (the key gives whoever reads it the App).
fn read_private(path: &Path) -> Result<Option<Vec<u8>>, String> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(format!("Cannot read {}.", path.display())),
    };
    if !meta.file_type().is_file() || meta.len() > 16384 { return Err(format!("{} must be a regular file.", path.display())); }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode();
        if !private_mode_ok(mode) { return Err(format!("{} must have mode 600 or 400 (it is {:o}).", path.display(), mode & 0o777)); }
    }
    std::fs::read(path).map(Some).map_err(|_| format!("Cannot read {}.", path.display()))
}

fn key_dir(home: &Path) -> PathBuf { home.join(crate::secret_wall::SECRETS).join(DIR) }

/// The App this machine holds: through the walled host's handle when this is
/// one, by path otherwise (`klide github-token` in a login shell, a status
/// probe). `None` when GitHub access isn't on here.
pub fn load_app(home: &Path) -> Result<Option<AppKey>, String> {
    let read = |name: &str| -> Result<Option<Vec<u8>>, String> {
        match crate::secret_wall::read_file(&format!("{DIR}/{name}")) {
            Some(result) => result,
            None => read_private(&key_dir(home).join(name)),
        }
    };
    let Some(pem) = read(KEY_FILE)? else { return Ok(None) };
    let pem = String::from_utf8(pem).map_err(|_| "The klide-bot key is not text.")?;
    let app_id = match read(CONFIG_FILE)? {
        Some(bytes) => serde_json::from_slice::<AppConfig>(&bytes).map_err(|_| "The klide-bot App config is not valid.")?.app_id,
        None => DEFAULT_APP_ID,
    };
    Ok(Some(AppKey { app_id, pem }))
}

// ── Tokens ────────────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct Cached {
    token: String,
    /// Unix seconds.
    expires: i64,
}

fn now() -> i64 { chrono::Utc::now().timestamp() }

/// Outside the wall: the agents may read it, and that's fine — each Run is
/// handed the same token as `GH_TOKEN` anyway.
fn cache_path(home: &Path, repo: &Repo) -> PathBuf {
    home.join(".klide/github/tokens").join(&repo.owner).join(format!("{}.json", repo.name))
}

/// Missing is `Ok(None)`; a cache readable by others, or one that isn't a
/// token, is an error the caller reports (and a host overwrites at 0600).
fn read_cache(path: &Path) -> Result<Option<Cached>, String> {
    let Some(bytes) = read_private(path)? else { return Ok(None) };
    serde_json::from_slice(&bytes).map(Some).map_err(|_| format!("{} is not a token cache.", path.display()))
}

fn write_cache(path: &Path, cached: &Cached) -> Result<(), String> {
    let mut dir = path.parent();
    // Down from `.klide` (home is the fifth ancestor): every folder 0700.
    let stop = path.ancestors().nth(5);
    let mut dirs = Vec::new();
    while let Some(d) = dir { if Some(d) == stop { break; } dirs.push(d); dir = d.parent(); }
    for d in dirs.into_iter().rev() { private_dir(d)?; }
    crate::durable::write_atomic_private(path, &serde_json::to_vec(cached).map_err(|e| e.to_string())?)
}

fn private_dir(dir: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        if !dir.exists() { std::fs::DirBuilder::new().mode(0o700).create(dir).map_err(|e| e.to_string())?; }
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())
    }
    #[cfg(not(unix))]
    { std::fs::create_dir_all(dir).map_err(|e| e.to_string()) }
}

#[derive(Debug, PartialEq)]
pub enum MintError {
    /// The App is not installed on that repository (or can't see it).
    NotInstalled,
    /// No key on this machine, and no usable cached token.
    NoKey,
    Other(String),
}

impl std::fmt::Display for MintError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            MintError::NotInstalled => write!(f, "klide-bot isn't installed on this repository"),
            MintError::NoKey => write!(f, "no klide-bot key on this machine (and no current token)"),
            MintError::Other(why) => write!(f, "{why}"),
        }
    }
}

/// What a token request asks GitHub for: this one repository, and no more
/// than a branch, a pull request and an issue (an overnight recap) need.
fn token_request_body(repo: &Repo) -> serde_json::Value {
    serde_json::json!({
        "repositories": [repo.name],
        "permissions": { "contents": "write", "pull_requests": "write", "issues": "write", "metadata": "read" },
    })
}

fn github_error(response: reqwest::blocking::Response) -> String {
    let status = response.status();
    let message = response.json::<serde_json::Value>().ok()
        .and_then(|v| v["message"].as_str().map(String::from))
        .unwrap_or_default();
    let message: String = message.chars().filter(|c| !c.is_control()).take(200).collect();
    format!("GitHub answered {status}{}", if message.is_empty() { String::new() } else { format!(": {message}") })
}

/// Two calls: the App's installation on `repo`, then a token for it.
fn mint_now(app: &AppKey, repo: &Repo) -> Result<Cached, MintError> {
    let key = parse_key(&app.pem).map_err(MintError::Other)?;
    let jwt = app_jwt(app.app_id, &key, now()).map_err(MintError::Other)?;
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("klide")
        .build()
        .map_err(|e| MintError::Other(e.to_string()))?;
    let call = |request: reqwest::blocking::RequestBuilder| request
        .bearer_auth(&jwt)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .map_err(|e| MintError::Other(format!("Could not reach GitHub: {e}")));
    let found = call(client.get(format!("{API}/repos/{}/{}/installation", repo.owner, repo.name)))?;
    if found.status() == reqwest::StatusCode::NOT_FOUND { return Err(MintError::NotInstalled); }
    if !found.status().is_success() { return Err(MintError::Other(github_error(found))); }
    let installation = found.json::<serde_json::Value>().map_err(|e| MintError::Other(e.to_string()))?["id"].as_u64()
        .ok_or_else(|| MintError::Other("GitHub returned no installation id".into()))?;
    let minted = call(client.post(format!("{API}/app/installations/{installation}/access_tokens")).json(&token_request_body(repo)))?;
    if !minted.status().is_success() { return Err(MintError::Other(github_error(minted))); }
    let body = minted.json::<serde_json::Value>().map_err(|e| MintError::Other(e.to_string()))?;
    let token = body["token"].as_str().filter(|t| !t.is_empty() && !t.chars().any(char::is_control))
        .ok_or_else(|| MintError::Other("GitHub returned no token".into()))?;
    let expires = body["expires_at"].as_str()
        .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
        .map(|at| at.timestamp())
        .ok_or_else(|| MintError::Other("GitHub returned no expiry".into()))?;
    Ok(Cached { token: token.into(), expires })
}

/// Mint on a plain thread: blocking reqwest must not run on (or drop its
/// runtime inside) a tokio worker, and a Run's spawn path may be on one.
fn mint(app: &AppKey, repo: &Repo) -> Result<Cached, MintError> {
    let (app, repo) = (app.clone(), repo.clone());
    std::thread::spawn(move || mint_now(&app, &repo)).join()
        .unwrap_or_else(|_| Err(MintError::Other("Minting the token stopped unexpectedly".into())))
}

/// Is a cached token good for at least `min_left` more seconds?
fn fresh(cached: &Cached, now: i64, min_left: i64) -> bool { cached.expires - now >= min_left }

/// One lock per repository: two mints for the same repository wait for each
/// other (the second finds the first's token), different ones never do.
fn repo_lock(repo: &Repo) -> std::sync::Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<Repo, std::sync::Arc<Mutex<()>>>>> = OnceLock::new();
    let mut locks = LOCKS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    locks.entry(repo.clone()).or_default().clone()
}

/// A token for `repo`: the cached one when it has `min_left` to go, a fresh
/// one when this process can read the key, else (inside the wall) whatever
/// cached token is still valid. This one may wait on GitHub: it is for the
/// CLI, a status probe and the host's background refresh — never a spawn.
pub fn token(home: &Path, repo: &Repo, min_left: i64) -> Result<String, MintError> {
    let path = cache_path(home, repo);
    let lock = repo_lock(repo);
    let _one_at_a_time = lock.lock().unwrap_or_else(|e| e.into_inner());
    let cached = match read_cache(&path) {
        Ok(cached) => cached,
        Err(problem) => { eprintln!("klide-bot: {problem}"); None }
    };
    if let Some(cached) = cached.as_ref().filter(|c| fresh(c, now(), min_left)) { return Ok(cached.token.clone()); }
    match load_app(home).map_err(MintError::Other)? {
        Some(app) => {
            let minted = mint(&app, repo)?;
            write_cache(&path, &minted).map_err(MintError::Other)?;
            Ok(minted.token)
        }
        None => cached.filter(|c| fresh(c, now(), WALLED_MIN_LEFT)).map(|c| c.token).ok_or(MintError::NoKey),
    }
}

// ── The Run host ──────────────────────────────────────────────────────────

static HOST: AtomicBool = AtomicBool::new(false);

/// Called once by `secret_wall::host_start`: this process is a Run host, so
/// the Runs it starts may get GitHub access (when the key is here).
pub fn mark_host() { HOST.store(true, Ordering::SeqCst); }

/// A Run's child is handed a cached token with at least this long left; a
/// shorter one is not worth starting with (the helper and shim still find
/// the refreshed one).
const HAND_OUT_MIN_LEFT: i64 = 5 * 60;

/// A mint that failed, and when to try again: a host must not ask GitHub per
/// command while it is unreachable or the App isn't installed.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Failure { at: Instant, wait: Duration }

const BACKOFF_FIRST: Duration = Duration::from_secs(60);
const BACKOFF_MAX: Duration = Duration::from_secs(30 * 60);

impl Failure {
    /// The next failure after `previous`: a minute, doubling to half an hour;
    /// half an hour at once when retrying can't help (no App on the repository,
    /// no key).
    fn after(previous: Option<Failure>, error: &MintError, at: Instant) -> Failure {
        let wait = match error {
            MintError::NotInstalled | MintError::NoKey => BACKOFF_MAX,
            MintError::Other(_) => previous.map_or(BACKOFF_FIRST, |p| (p.wait * 2).min(BACKOFF_MAX)),
        };
        Failure { at, wait }
    }

    fn waiting(&self, now: Instant) -> bool { now.saturating_duration_since(self.at) < self.wait }
}

fn failures() -> &'static Mutex<HashMap<Repo, Failure>> {
    static FAILURES: OnceLock<Mutex<HashMap<Repo, Failure>>> = OnceLock::new();
    FAILURES.get_or_init(Default::default)
}

fn backing_off(repo: &Repo) -> bool {
    failures().lock().ok().and_then(|f| f.get(repo).copied()).is_some_and(|f| f.waiting(Instant::now()))
}

/// The host's own mint for `repo`, off the spawn path: skipped while a recent
/// failure is backing off, and remembered either way.
fn refresh(home: &Path, repo: &Repo) {
    if backing_off(repo) { return; }
    let result = token(home, repo, RUN_MIN_LEFT);
    let Ok(mut failures) = failures().lock() else { return };
    match result {
        Ok(_) => { failures.remove(repo); }
        Err(error) => {
            eprintln!("klide-bot: could not mint a token for {}: {error}", repo.slug());
            let next = Failure::after(failures.get(repo).copied(), &error, Instant::now());
            failures.insert(repo.clone(), next);
        }
    }
}

/// Mint `repo` on a background thread, at most one at a time per repository.
fn request_mint(home: &Path, repo: &Repo) {
    static IN_FLIGHT: OnceLock<Mutex<std::collections::HashSet<Repo>>> = OnceLock::new();
    let in_flight = IN_FLIGHT.get_or_init(Default::default);
    if !in_flight.lock().is_ok_and(|mut set| set.insert(repo.clone())) { return; }
    let (home, repo) = (home.to_path_buf(), repo.clone());
    std::thread::spawn(move || {
        refresh(&home, &repo);
        if let Ok(mut set) = in_flight.lock() { set.remove(&repo); }
    });
}

/// Repositories a Run used, and when — the refresher keeps their tokens
/// fresh for the helper inside the wall, and drops one unused for 12 hours.
static IN_USE: OnceLock<Mutex<HashMap<Repo, Instant>>> = OnceLock::new();

fn keep_fresh(home: &Path, repo: &Repo) {
    let in_use = IN_USE.get_or_init(|| {
        let home = home.to_path_buf();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(5 * 60));
            let repos: Vec<Repo> = match IN_USE.get().and_then(|m| m.lock().ok()) {
                Some(mut map) => {
                    map.retain(|_, used| used.elapsed() < Duration::from_secs(12 * 3600));
                    map.keys().cloned().collect()
                }
                None => Vec::new(),
            };
            for repo in repos { request_mint(&home, &repo); }
        });
        Mutex::new(HashMap::new())
    });
    if let Ok(mut map) = in_use.lock() { map.insert(repo.clone(), Instant::now()); }
}

/// This binary's path for a git config line or a shim. A host whose binary
/// was replaced under it reads `… (deleted)`; the path is still the helper's.
fn this_binary() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let text = exe.to_string_lossy();
    Some(match text.strip_suffix(" (deleted)") { Some(path) => PathBuf::from(path), None => exe })
}

/// The `gh` a Run's PATH leads with: asks the helper for the current token
/// on every call, so a run longer than the token still opens its PR.
fn gh_shim(binary: &Path, real_gh: &Path) -> String {
    let q = |p: &Path| crate::delegate::shell_quote(&p.to_string_lossy());
    format!(
        "#!/bin/sh\n# klide-bot: a current token on every call (src-tauri/src/machine_github.rs)\n\
         if t=$({} github-token 2>/dev/null) && [ -n \"$t\" ]; then GH_TOKEN=\"$t\"; export GH_TOKEN; fi\n\
         exec {} \"$@\"\n",
        q(binary), q(real_gh)
    )
}

/// Find `gh` on `path`, skipping the shim's own folder.
fn find_gh(path: Option<&OsStr>, shim_dir: &Path) -> Option<PathBuf> {
    std::env::split_paths(path?).filter(|dir| dir != shim_dir).map(|dir| dir.join("gh")).find(|candidate| {
        #[cfg(unix)]
        { use std::os::unix::fs::PermissionsExt; candidate.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0) }
        #[cfg(not(unix))]
        { candidate.is_file() }
    })
}

/// Write the shim when its text changed; its folder, or `None` when there is
/// no `gh` to wrap.
fn ensure_gh_shim(home: &Path, binary: &Path, path: Option<&OsStr>) -> Option<PathBuf> {
    let dir = home.join(".klide/github/bin");
    let real = find_gh(path, &dir)?;
    let text = gh_shim(binary, &real);
    let shim = dir.join("gh");
    if std::fs::read_to_string(&shim).ok().as_deref() != Some(text.as_str()) {
        private_dir(&home.join(".klide/github")).ok()?;
        private_dir(&dir).ok()?;
        crate::durable::write_atomic_private(&shim, text.as_bytes()).ok()?;
        #[cfg(unix)]
        { use std::os::unix::fs::PermissionsExt; std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o700)).ok()?; }
    }
    Some(dir)
}

/// What a child's environment already holds, by name — `None` when unset.
pub type EnvLookup<'a> = &'a dyn Fn(&str) -> Option<OsString>;

/// One variable as `cmd` will hand it to its child: set or removed on the
/// command, else inherited from this process unless `inherits` is false
/// (the command's environment was cleared).
pub fn command_var(cmd: &std::process::Command, inherits: bool, key: &str) -> Option<OsString> {
    match cmd.get_envs().find(|(k, _)| *k == key) {
        Some((_, value)) => value.map(OsStr::to_os_string),
        None if inherits => std::env::var_os(key),
        None => None,
    }
}

/// How many `GIT_CONFIG_KEY_n` entries the child already carries, so ours
/// go after them rather than over them. An unreadable count is git's error
/// to report; ours then start at 0 as git would have.
fn existing_config_count(env: EnvLookup<'_>) -> usize {
    env("GIT_CONFIG_COUNT").and_then(|v| v.to_str()?.trim().parse::<usize>().ok()).filter(|n| *n <= 1000).unwrap_or(0)
}

/// The environment GitHub access adds to one child of a Run — exactly these
/// keys, plus `GH_TOKEN` when a current token is at hand. `GIT_CONFIG_*`
/// entries already in `env` are kept: ours follow them (and, coming later,
/// win). `shim_dir` leads `PATH` when there is a `gh` to wrap.
pub fn env_pairs(binary: &Path, repo: &Repo, token: Option<&str>, shim_dir: Option<&Path>, env: EnvLookup<'_>) -> Vec<(OsString, OsString)> {
    let helper = format!("!{} github-token get", crate::delegate::shell_quote(&binary.to_string_lossy()));
    // An empty helper first clears any configured ones (a personal login, an
    // older setup), so git asks ours and nothing else for github.com.
    let config: [(&str, &str); 5] = [
        ("credential.https://github.com.helper", ""),
        ("credential.https://github.com.helper", &helper),
        ("credential.https://github.com.useHttpPath", "true"),
        ("url.https://github.com/.insteadOf", "git@github.com:"),
        ("url.https://github.com/.insteadOf", "ssh://git@github.com/"),
    ];
    let first = existing_config_count(env);
    let mut pairs: Vec<(OsString, OsString)> = Vec::new();
    if let Some(token) = token { pairs.push(("GH_TOKEN".into(), token.into())); }
    pairs.extend([
        ("KLIDE_GITHUB_REPO".into(), repo.slug().into()),
        ("GIT_TERMINAL_PROMPT".into(), "0".into()),
        ("GIT_AUTHOR_NAME".into(), BOT_NAME.into()),
        ("GIT_AUTHOR_EMAIL".into(), BOT_EMAIL.into()),
        ("GIT_COMMITTER_NAME".into(), BOT_NAME.into()),
        ("GIT_COMMITTER_EMAIL".into(), BOT_EMAIL.into()),
        ("GIT_CONFIG_COUNT".into(), (first + config.len()).to_string().into()),
    ]);
    for (i, (key, value)) in config.iter().enumerate() {
        pairs.push((format!("GIT_CONFIG_KEY_{}", first + i).into(), (*key).into()));
        pairs.push((format!("GIT_CONFIG_VALUE_{}", first + i).into(), (*value).into()));
    }
    if let Some(dir) = shim_dir {
        let mut paths = vec![dir.to_path_buf()];
        if let Some(path) = env("PATH") { paths.extend(std::env::split_paths(&path)); }
        if let Ok(joined) = std::env::join_paths(paths) { pairs.push(("PATH".into(), joined)); }
    }
    pairs
}

/// What a Run's child started in `cwd` adds to its environment: nothing
/// unless this process is a Run host holding the klide-bot key and `cwd` is
/// a checkout whose `origin` is on github.com. `env` reads the child's
/// environment as it stands (`PATH`, `GIT_CONFIG_COUNT`).
///
/// **Never waits on GitHub.** This runs on the spawn path of every command,
/// so it only reads the token cache; minting happens on a background thread
/// (asked for here, and every five minutes by the refresher). The child starts
/// without GitHub access rather than late: with no token yet it still gets
/// the helper and the shim, which find the token once it lands; while a mint
/// is failing (backing off) it gets nothing.
pub fn run_env(cwd: &Path, env: EnvLookup<'_>) -> Vec<(OsString, OsString)> {
    if !HOST.load(Ordering::SeqCst) { return Vec::new(); }
    let Some(home) = crate::cli::home_dir_path() else { return Vec::new() };
    match load_app(&home) {
        Ok(Some(_)) => {}
        Ok(None) => return Vec::new(),
        Err(error) => { eprintln!("klide-bot: {error}"); return Vec::new(); }
    }
    let Some(repo) = checkout_repo(cwd) else { return Vec::new() };
    let Some(binary) = this_binary() else { return Vec::new() };
    keep_fresh(&home, &repo);
    let shim = |path: Option<OsString>| ensure_gh_shim(&home, &binary, path.as_deref());
    let (pairs, needs_mint) = env_from_cache(&home, &binary, &repo, env, &shim);
    if needs_mint { request_mint(&home, &repo); }
    pairs
}

/// [`run_env`] past its gates: the pairs from the cache alone, and whether a
/// background mint should be asked for. Touches no lock a mint holds.
fn env_from_cache(home: &Path, binary: &Path, repo: &Repo, env: EnvLookup<'_>, shim: &dyn Fn(Option<OsString>) -> Option<PathBuf>) -> (Vec<(OsString, OsString)>, bool) {
    let cached = match read_cache(&cache_path(home, repo)) {
        Ok(cached) => cached,
        Err(problem) => { eprintln!("klide-bot: {problem}"); None }
    };
    let now = now();
    let failing = backing_off(repo);
    let needs_mint = !failing && !cached.as_ref().is_some_and(|c| fresh(c, now, RUN_MIN_LEFT));
    let token = cached.filter(|c| fresh(c, now, HAND_OUT_MIN_LEFT)).map(|c| c.token);
    if token.is_none() && failing {
        eprintln!("klide-bot: no GitHub token for {} (minting is failing; retrying in the background)", repo.slug());
        return (Vec::new(), false);
    }
    let shim_dir = shim(env("PATH"));
    (env_pairs(binary, repo, token.as_deref(), shim_dir.as_deref(), env), needs_mint)
}

// ── `klide github-token` ──────────────────────────────────────────────────

/// What git asked a credential helper: `key=value` lines up to a blank one.
pub fn parse_credential_request(input: &str) -> HashMap<String, String> {
    input.lines()
        .take_while(|line| !line.is_empty())
        .filter_map(|line| line.split_once('='))
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

/// Which repository a `get` is for — `None` when this helper should stay
/// silent (another host, plain http). `fallback` is `--repo` / the Run's
/// repository / the cwd's origin, for a git that sent no path.
pub fn credential_repo(request: &HashMap<String, String>, fallback: Option<Repo>) -> Option<Result<Repo, String>> {
    if request.get("host").map(String::as_str) != Some("github.com") { return None; }
    if request.get("protocol").is_some_and(|p| p != "https") { return None; }
    match request.get("path") {
        Some(path) => Some(Repo::parse(path)),
        None => Some(fallback.ok_or_else(|| "No repository to fetch a token for.".to_string())),
    }
}

pub fn credential_answer(token: &str) -> String { format!("username=x-access-token\npassword={token}\n") }

/// `klide github-token [get|store|erase] [--repo owner/name]`.
pub fn cli_main(args: &[String]) -> i32 {
    let mut repo_arg = None;
    let mut op = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--repo" => repo_arg = iter.next().cloned(),
            other if op.is_none() => op = Some(other.to_string()),
            _ => {}
        }
    }
    let Some(home) = crate::cli::home_dir_path() else { eprintln!("klide github-token: no home directory"); return 1 };
    let fallback = || -> Result<Repo, String> {
        if let Some(slug) = &repo_arg { return Repo::parse(slug); }
        if let Some(slug) = std::env::var("KLIDE_GITHUB_REPO").ok().filter(|s| !s.is_empty()) { return Repo::parse(&slug); }
        let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
        checkout_repo(&cwd).ok_or_else(|| "This folder's origin is not on github.com; pass --repo owner/name.".into())
    };
    // The key is at hand outside the wall: mint early. Inside, the host keeps
    // the cache fresh, and `token` settles for any valid token.
    match op.as_deref() {
        None => match fallback().map_err(|e| e.to_string()).and_then(|repo| token(&home, &repo, CLI_MIN_LEFT).map_err(|e| format!("{}: {e}", repo.slug()))) {
            Ok(token) => { println!("{token}"); 0 }
            Err(error) => { eprintln!("klide github-token: {error}"); 1 }
        },
        Some("get") => {
            use std::io::Read;
            let mut input = String::new();
            let _ = std::io::stdin().take(64 * 1024).read_to_string(&mut input);
            let request = parse_credential_request(&input);
            let Some(repo) = credential_repo(&request, fallback().ok()) else { return 0 };
            // Failing quietly lets git report "authentication failed" itself.
            match repo.map_err(|e| e.to_string()).and_then(|repo| token(&home, &repo, CLI_MIN_LEFT).map_err(|e| format!("{}: {e}", repo.slug()))) {
                Ok(token) => { print!("{}", credential_answer(&token)); 0 }
                Err(error) => { eprintln!("klide github-token: {error}"); 0 }
            }
        }
        // store / erase: the token is ours, there is nothing to keep or forget.
        Some("store" | "erase") => 0,
        Some(other) => { eprintln!("usage: klide github-token [get] [--repo owner/name] (not {other:?})"); 2 }
    }
}

// ── Machine side: `ptyd github-app` / `ptyd github-status` ───────────────

/// What a machine says about GitHub access, one JSON line, never a secret.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct BotStatus {
    /// `off` (no key here), `ready`, `notInstalled`, `unverified` (no
    /// repository to try), `error`.
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Mint (or find a current token) for `repo` — the proof, with no write.
pub fn status(home: &Path, repo: Option<&Repo>) -> BotStatus {
    let app = match load_app(home) {
        Ok(Some(app)) => app,
        Ok(None) => return BotStatus { state: "off".into(), ..Default::default() },
        Err(error) => return BotStatus { state: "error".into(), detail: Some(error), ..Default::default() },
    };
    let mut status = BotStatus { fingerprint: Some(app.fingerprint()), repo: repo.map(Repo::slug), ..Default::default() };
    status.state = match repo.map(|repo| token(home, repo, CLI_MIN_LEFT)) {
        None => "unverified".into(),
        Some(Ok(_)) => "ready".into(),
        Some(Err(MintError::NotInstalled)) => "notInstalled".into(),
        Some(Err(error)) => { status.detail = Some(error.to_string()); "error".into() }
    };
    status
}

/// `klide ptyd github-status [--repo owner/name]`.
pub fn status_main(args: &[String]) -> i32 {
    let repo = args.iter().position(|a| a == "--repo").and_then(|i| args.get(i + 1)).map(|s| Repo::parse(s));
    let status = match (crate::cli::home_dir_path(), repo) {
        (None, _) => BotStatus { state: "error".into(), detail: Some("No home directory".into()), ..Default::default() },
        (_, Some(Err(error))) => BotStatus { state: "error".into(), detail: Some(error), ..Default::default() },
        (Some(home), repo) => status(&home, repo.and_then(Result::ok).as_ref()),
    };
    println!("{}", serde_json::to_string(&status).unwrap_or_default());
    0
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Bundle {
    version: u32,
    app_id: u64,
    /// The App's private key; `None` removes GitHub access from the machine.
    key: Option<String>,
    /// A repository to verify against once stored.
    repo: Option<String>,
}
const BUNDLE_VERSION: u32 = 1;

/// Store (or, with no key, remove) the App on this machine. Every value is
/// checked before anything is written.
fn apply(home: &Path, bundle: &Bundle) -> Result<(), String> {
    let dir = key_dir(home);
    let Some(key) = bundle.key.as_deref() else {
        if dir.exists() { std::fs::remove_dir_all(&dir).map_err(|e| format!("Could not remove the klide-bot key: {e}"))?; }
        let tokens = home.join(".klide/github/tokens");
        if tokens.exists() { let _ = std::fs::remove_dir_all(tokens); }
        return Ok(());
    };
    parse_key(key)?;
    if bundle.app_id == 0 { return Err("The App id is not valid.".into()); }
    private_dir(&home.join(".klide"))?;
    private_dir(&home.join(crate::secret_wall::SECRETS))?;
    private_dir(&dir)?;
    crate::durable::write_atomic_private(&dir.join(KEY_FILE), key.trim().as_bytes())?;
    crate::durable::write_atomic_private(&dir.join(CONFIG_FILE), &serde_json::to_vec(&AppConfig { app_id: bundle.app_id }).map_err(|e| e.to_string())?)?;
    // A new key or App makes every cached token someone else's.
    let tokens = home.join(".klide/github/tokens");
    if tokens.exists() { let _ = std::fs::remove_dir_all(tokens); }
    Ok(())
}

/// `klide ptyd github-app`: the bundle on stdin, a [`BotStatus`] on stdout.
pub fn sync_main() -> i32 {
    use std::io::Read;
    let mut input = String::new();
    if std::io::stdin().take(64 * 1024).read_to_string(&mut input).is_err() { eprintln!("Could not read the klide-bot bundle"); return 1; }
    let result = serde_json::from_str::<Bundle>(&input).map_err(|_| "The klide-bot bundle is not valid".to_string()).and_then(|bundle| {
        if bundle.version != BUNDLE_VERSION { return Err("This helper does not understand the klide-bot bundle; update it in Settings → Machines".into()); }
        let home = crate::cli::home_dir_path().ok_or("No home directory")?;
        // Removing needs no wall; storing a key does.
        if bundle.key.is_some() {
            crate::secret_wall::check().map_err(|_| crate::secret_wall::REFUSED.to_string())?;
            crate::secret_wall::ensure_no_unwalled_host(&home.join(".klide/run-host"))?;
        }
        apply(&home, &bundle)?;
        let repo = bundle.repo.as_deref().map(Repo::parse).transpose()?;
        Ok(status(&home, repo.as_ref()))
    });
    match result {
        Ok(status) => { println!("{}", serde_json::to_string(&status).unwrap_or_default()); 0 }
        Err(error) => { eprintln!("{error}"); 1 }
    }
}

/// The probe line `machine_check` adds (Unix hosts that know this feature).
pub(crate) fn status_probe(repo: Option<&Repo>) -> String {
    let arg = repo.map(|r| format!(" --repo {}", crate::delegate::shell_quote(&r.slug()))).unwrap_or_default();
    format!(
        "if {helper} ptyd capabilities 2>/dev/null | grep -qw {CAPABILITY}; then \
         printf 'githubBot=%s\\n' \"$({helper} ptyd github-status{arg} 2>/dev/null)\"; fi; ",
        helper = crate::remote_platform::UNIX_HELPER,
    )
}

// ── Mac side: the key, the App id, the per-machine switch ─────────────────

const KEYCHAIN_SERVICE: &str = "com.klide.app";
const KEYCHAIN_ACCOUNT: &str = "github-app-key:klide-bot";

fn mac_config_path() -> Option<PathBuf> { crate::cli::home_dir_path().map(|h| h.join(".klide/github-app.json")) }

fn mac_app_id() -> u64 {
    mac_config_path().and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice::<AppConfig>(&b).ok())
        .map(|c| c.app_id).filter(|id| *id > 0).unwrap_or(DEFAULT_APP_ID)
}

/// The App this Mac holds, `None` when no key is stored.
pub(crate) fn mac_app() -> Option<AppKey> {
    crate::secrets::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).map(|pem| AppKey { app_id: mac_app_id(), pem })
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BotSettings {
    has_key: bool,
    app_id: u64,
    default_app_id: u64,
}

#[tauri::command]
pub async fn klide_bot_app_settings() -> Result<BotSettings, String> {
    crate::blocking::run(|| Ok(BotSettings { has_key: mac_app().is_some(), app_id: mac_app_id(), default_app_id: DEFAULT_APP_ID })).await
}

/// Pick the App's `.pem` in a native dialog (the webview never names a path
/// or sees the key), check it is an RSA private key, keep it in the Keychain.
/// `false` when the person cancelled.
#[tauri::command]
pub async fn klide_bot_app_choose_key(app: tauri::AppHandle) -> Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;
    crate::blocking::run(move || {
        let Some(file) = app.dialog().file().set_title("Choose the klide-bot App private key (.pem)").add_filter("Private key", &["pem"]).blocking_pick_file() else { return Ok(false) };
        let path = file.into_path().map_err(|e| e.to_string())?;
        let meta = std::fs::metadata(&path).map_err(|e| format!("The key is not readable: {e}"))?;
        if !meta.is_file() || meta.len() > 16384 { return Err("That file is not a GitHub App private key.".into()); }
        let pem = std::fs::read_to_string(&path).map_err(|_| "That file is not a GitHub App private key.")?;
        parse_key(&pem)?;
        crate::secrets::set(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, pem.trim())?;
        Ok(true)
    }).await
}

#[tauri::command]
pub async fn klide_bot_app_set_id(app_id: u64) -> Result<(), String> {
    crate::blocking::run(move || {
        if app_id == 0 || app_id > 1 << 53 { return Err("Enter the App id GitHub shows on the App's page.".into()); }
        let path = mac_config_path().ok_or("Home directory unavailable")?;
        private_dir(path.parent().ok_or("No .klide folder")?)?;
        crate::durable::write_atomic(&path, &serde_json::to_vec_pretty(&AppConfig { app_id }).map_err(|e| e.to_string())?)
    }).await
}

/// Forget the key on this Mac. Refused while a machine still opens PRs as
/// klide-bot: that copy could no longer be checked or replaced from here.
#[tauri::command]
pub async fn klide_bot_app_remove_key() -> Result<(), String> {
    crate::blocking::run(|| {
        if let Some(machine) = crate::machines::list().into_iter().find(|m| m.github_bot) {
            return Err(format!("Turn off “Opens PRs as klide-bot” on {} first.", machine.label()));
        }
        crate::secrets::delete(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
    }).await
}

/// Held while deciding what a machine should hold and pushing it, by the
/// switch and by a check alike (as `machine_inference`'s key sync).
static PUSH_LOCK: Mutex<()> = Mutex::new(());

fn push(ssh_host: &str, app: Option<&AppKey>, repo: Option<&Repo>) -> Result<BotStatus, String> {
    let bundle = Bundle { version: BUNDLE_VERSION, app_id: app.map_or(DEFAULT_APP_ID, |a| a.app_id), key: app.map(|a| a.pem.clone()), repo: repo.map(Repo::slug) };
    let out = crate::machine_install::ssh_input(ssh_host, &format!("{} ptyd github-app", crate::remote_platform::UNIX_HELPER), serde_json::to_vec(&bundle).map_err(|e| e.to_string())?)?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let last = stdout.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("");
    serde_json::from_str(last.trim()).map_err(|_| "The machine did not confirm GitHub access".into())
}

/// What a machine check pushes when the switch is on and the machine holds a
/// different key (or none): re-read the switch under the lock first.
pub(crate) fn push_if_still_on(id: &str, repo: Option<&Repo>) -> Result<Option<BotStatus>, String> {
    let _held = PUSH_LOCK.lock().map_err(|_| "GitHub sync lock unavailable")?;
    match (crate::machines::get(id).filter(|m| m.github_bot), mac_app()) {
        (Some(machine), Some(app)) => push(&machine.ssh_host, Some(&app), repo).map(Some),
        _ => Ok(None),
    }
}

/// Take the key back from a machine being removed, under the lock.
pub(crate) fn revoke(ssh_host: &str) -> Result<(), String> {
    let _held = PUSH_LOCK.lock().map_err(|_| "GitHub sync lock unavailable")?;
    push(ssh_host, None, None).map(|_| ())
}

/// The repository a workspace's `origin` names, when it is on github.com.
pub(crate) fn workspace_repo(workspace_root: &str) -> Option<Repo> {
    crate::machines::origin_repo(workspace_root).and_then(|origin| Repo::from_origin(&origin))
}

/// "Opens PRs as klide-bot": on sends this Mac's App key to the machine
/// (behind its secret wall) and verifies it against the workspace's
/// repository; off removes it. Either way the switch is saved on the Machine.
#[tauri::command]
pub async fn machine_github_bot(id: String, enabled: bool, workspace_root: Option<String>) -> Result<BotStatus, String> {
    crate::blocking::run(move || {
        let machine = crate::machines::get(&id).ok_or("Machine is no longer configured")?;
        crate::machines::validate_machine(&machine)?;
        let app = if enabled { Some(mac_app().ok_or("Add the klide-bot App key in Settings → Machines first.")?) } else { None };
        // The secret wall that keeps the key from agents exists on Linux only.
        if enabled && crate::machine_install::detect_target(&machine.ssh_host)?.os != crate::remote_platform::HostOs::Linux {
            return Err("GitHub as klide-bot is available on Linux machines for now.".into());
        }
        let repo = workspace_root.as_deref().and_then(workspace_repo);
        let _held = PUSH_LOCK.lock().map_err(|_| "GitHub sync lock unavailable")?;
        let status = push(&machine.ssh_host, app.as_ref(), repo.as_ref())?;
        crate::machines::set_github_bot(&machine.id, enabled)?;
        Ok(status)
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("klide-gh-{label}-{}-{}", std::process::id(), crate::pty_host::now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn openssl(args: &[&str]) -> std::process::Output {
        std::process::Command::new("openssl").args(args).output().expect("openssl is needed to generate a test key")
    }

    /// A throwaway 2048-bit key from `openssl`, in whichever PEM form this
    /// openssl writes (LibreSSL: PKCS#1, OpenSSL 3: PKCS#8), plus its public half.
    fn keypair(dir: &Path) -> (String, PathBuf) {
        let key = dir.join("key.pem");
        let public = dir.join("public.pem");
        assert!(openssl(&["genrsa", "-out", key.to_str().unwrap(), "2048"]).status.success());
        assert!(openssl(&["rsa", "-in", key.to_str().unwrap(), "-pubout", "-out", public.to_str().unwrap()]).status.success());
        (std::fs::read_to_string(&key).unwrap(), public)
    }

    #[test]
    fn the_app_jwt_is_rs256_with_githubs_claims_and_verifies_with_the_public_key() {
        use base64::Engine;
        let dir = temp("jwt");
        let (pem, public) = keypair(&dir);
        let jwt = app_jwt(5890720, &parse_key(&pem).unwrap(), 1_700_000_000).unwrap();
        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);
        let decode = |s: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(s).unwrap();
        let header: serde_json::Value = serde_json::from_slice(&decode(parts[0])).unwrap();
        assert_eq!(header, serde_json::json!({ "alg": "RS256", "typ": "JWT" }));
        let claims: serde_json::Value = serde_json::from_slice(&decode(parts[1])).unwrap();
        assert_eq!(claims, serde_json::json!({ "iat": 1_700_000_000 - 60, "exp": 1_700_000_000 + 540, "iss": "5890720" }));
        // Verified by openssl, not by the code that signed it.
        std::fs::write(dir.join("input"), format!("{}.{}", parts[0], parts[1])).unwrap();
        std::fs::write(dir.join("sig"), decode(parts[2])).unwrap();
        let verify = |input: &str| openssl(&["dgst", "-sha256", "-verify", public.to_str().unwrap(), "-signature", dir.join("sig").to_str().unwrap(), dir.join(input).to_str().unwrap()]);
        assert!(verify("input").status.success(), "{}", String::from_utf8_lossy(&verify("input").stdout));
        std::fs::write(dir.join("tampered"), format!("{}.{}x", parts[0], parts[1])).unwrap();
        assert!(!verify("tampered").status.success());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn both_pem_forms_parse_and_anything_else_is_refused() {
        let dir = temp("pem");
        let (pem, _) = keypair(&dir);
        let key = dir.join("key.pem");
        let pkcs8 = openssl(&["pkcs8", "-topk8", "-nocrypt", "-in", key.to_str().unwrap()]);
        assert!(pkcs8.status.success());
        let pkcs8 = String::from_utf8(pkcs8.stdout).unwrap();
        assert!(pkcs8.contains("BEGIN PRIVATE KEY"));
        assert!(parse_key(&pkcs8).is_ok());
        assert!(parse_key(&pem).is_ok());
        if pem.contains("BEGIN PRIVATE KEY") {
            // OpenSSL 3 wrote PKCS#8; check GitHub's PKCS#1 form too.
            let rsa = openssl(&["rsa", "-in", key.to_str().unwrap(), "-traditional"]);
            if rsa.status.success() { assert!(parse_key(&String::from_utf8(rsa.stdout).unwrap()).is_ok()); }
        }
        assert!(parse_key("not a key").is_err());
        assert!(parse_key("-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----").is_err());
        assert!(parse_key("-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----").is_err());
        assert!(parse_key("-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----").unwrap_err().contains("encrypted"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_credential_helper_answers_github_com_gets_only() {
        let req = parse_credential_request("protocol=https\nhost=github.com\npath=pierreprudh/KLIDE.git\n\nhost=evil\n");
        assert_eq!(req.get("host").map(String::as_str), Some("github.com"));
        assert_eq!(credential_repo(&req, None).unwrap().unwrap(), Repo { owner: "pierreprudh".into(), name: "KLIDE".into() });
        // No path (git without useHttpPath): the Run's repository.
        let fallback = Repo::parse("o/r").unwrap();
        let bare = parse_credential_request("protocol=https\nhost=github.com\n");
        assert_eq!(credential_repo(&bare, Some(fallback.clone())).unwrap().unwrap(), fallback);
        assert!(credential_repo(&bare, None).unwrap().is_err());
        for other in ["protocol=https\nhost=gitlab.com\n", "protocol=http\nhost=github.com\n", "protocol=https\nhost=github.com.evil.com\n", "protocol=https\nhost=api.github.com\n", ""] {
            assert!(credential_repo(&parse_credential_request(other), Some(fallback.clone())).is_none(), "{other:?}");
        }
        assert!(credential_repo(&parse_credential_request("host=github.com\npath=../../etc\n"), None).unwrap().is_err());
        assert_eq!(credential_answer("ghs_x"), "username=x-access-token\npassword=ghs_x\n");
        // store / erase do nothing and say nothing.
        assert_eq!(cli_main(&["store".into()]), 0);
        assert_eq!(cli_main(&["erase".into()]), 0);
    }

    #[test]
    fn an_origin_names_its_github_repository_in_every_form() {
        let want = Repo { owner: "pierreprudh".into(), name: "KLIDE".into() };
        for origin in ["https://github.com/pierreprudh/KLIDE", "https://github.com/pierreprudh/KLIDE.git", "https://github.com/pierreprudh/KLIDE/", "git@github.com:pierreprudh/KLIDE.git", "ssh://git@github.com/pierreprudh/KLIDE.git"] {
            assert_eq!(Repo::from_origin(origin), Some(want.clone()), "{origin}");
        }
        for origin in ["https://gitlab.com/a/b", "git@gitlab.com:a/b.git", "https://user:pw@github.com/a/b", "https://github.com/a", "https://github.com/a/b/c", "https://github.com/../b", "http://github.com/a/b", "/local/path", "https://github.com/a/b?x=1"] {
            assert_eq!(Repo::from_origin(origin), None, "{origin}");
        }
        assert!(Repo::parse("a/b c").is_err());
        assert!(Repo::parse("a/..").is_err());
    }

    fn lookup(vars: &[(&str, &str)]) -> impl Fn(&str) -> Option<OsString> {
        let vars: HashMap<String, OsString> = vars.iter().map(|(k, v)| (k.to_string(), OsString::from(v))).collect();
        move |key| vars.get(key).cloned()
    }

    fn as_map(env: &[(OsString, OsString)]) -> HashMap<String, String> {
        env.iter().map(|(k, v)| (k.to_string_lossy().into(), v.to_string_lossy().into())).collect()
    }

    #[test]
    fn a_run_gets_exactly_the_github_keys_and_the_shim_leads_path() {
        let repo = Repo::parse("pierreprudh/KLIDE").unwrap();
        let env = env_pairs(Path::new("/home/k/.klide/bin/klide"), &repo, Some("ghs_t"), Some(Path::new("/home/k/.klide/github/bin")), &lookup(&[("PATH", "/usr/bin:/bin")]));
        let map = as_map(&env);
        assert_eq!(map.len(), env.len(), "no key twice");
        let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
        keys.sort();
        let mut want = vec!["GH_TOKEN", "KLIDE_GITHUB_REPO", "GIT_TERMINAL_PROMPT", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_CONFIG_COUNT", "PATH"];
        for i in 0..5 { want.push(Box::leak(format!("GIT_CONFIG_KEY_{i}").into_boxed_str())); want.push(Box::leak(format!("GIT_CONFIG_VALUE_{i}").into_boxed_str())); }
        want.sort();
        assert_eq!(keys, want);
        assert_eq!(map["GH_TOKEN"], "ghs_t");
        assert_eq!(map["KLIDE_GITHUB_REPO"], "pierreprudh/KLIDE");
        assert_eq!(map["GIT_AUTHOR_EMAIL"], "360338153+klide-bot[bot]@users.noreply.github.com");
        assert_eq!(map["GIT_COMMITTER_NAME"], "klide-bot[bot]");
        assert_eq!(map["GIT_CONFIG_COUNT"], "5");
        assert_eq!((map["GIT_CONFIG_KEY_0"].as_str(), map["GIT_CONFIG_VALUE_0"].as_str()), ("credential.https://github.com.helper", ""));
        assert_eq!((map["GIT_CONFIG_KEY_1"].as_str(), map["GIT_CONFIG_VALUE_1"].as_str()), ("credential.https://github.com.helper", "!'/home/k/.klide/bin/klide' github-token get"));
        assert_eq!((map["GIT_CONFIG_KEY_3"].as_str(), map["GIT_CONFIG_VALUE_3"].as_str()), ("url.https://github.com/.insteadOf", "git@github.com:"));
        assert_eq!(map["PATH"], "/home/k/.klide/github/bin:/usr/bin:/bin");
        // No gh to wrap: PATH is left alone. No token yet: no GH_TOKEN, the rest stays.
        let bare = env_pairs(Path::new("/k"), &repo, None, None, &lookup(&[("PATH", "/usr/bin")]));
        assert!(!bare.iter().any(|(k, _)| k == "PATH" || k == "GH_TOKEN"));
        assert_eq!(as_map(&bare)["GIT_CONFIG_COUNT"], "5");
    }

    #[test]
    fn a_childs_own_git_config_entries_are_kept_and_ours_follow() {
        let repo = Repo::parse("o/r").unwrap();
        let incoming = lookup(&[("GIT_CONFIG_COUNT", "2"), ("GIT_CONFIG_KEY_0", "core.pager"), ("GIT_CONFIG_VALUE_0", "cat"), ("GIT_CONFIG_KEY_1", "user.signingkey"), ("GIT_CONFIG_VALUE_1", "x")]);
        let map = as_map(&env_pairs(Path::new("/k"), &repo, Some("t"), None, &incoming));
        assert_eq!(map["GIT_CONFIG_COUNT"], "7");
        assert!(!map.contains_key("GIT_CONFIG_KEY_0") && !map.contains_key("GIT_CONFIG_KEY_1"), "the child's own entries are not rewritten");
        assert_eq!((map["GIT_CONFIG_KEY_2"].as_str(), map["GIT_CONFIG_VALUE_2"].as_str()), ("credential.https://github.com.helper", ""));
        assert_eq!(map["GIT_CONFIG_KEY_6"], "url.https://github.com/.insteadOf");
        // An unreadable count is git's to report; ours start at 0.
        assert_eq!(as_map(&env_pairs(Path::new("/k"), &repo, Some("t"), None, &lookup(&[("GIT_CONFIG_COUNT", "many")])))["GIT_CONFIG_COUNT"], "5");
    }

    #[test]
    fn the_command_sees_the_variable_its_child_will() {
        let mut cmd = std::process::Command::new("true");
        cmd.env("KLIDE_TEST_SET", "yes").env_remove("PATH");
        assert_eq!(command_var(&cmd, true, "KLIDE_TEST_SET").as_deref(), Some(OsStr::new("yes")));
        assert_eq!(command_var(&cmd, true, "PATH"), None, "removed on the command");
        assert_eq!(command_var(&cmd, false, "HOME"), None, "a cleared environment inherits nothing");
        assert_eq!(command_var(&cmd, true, "HOME"), std::env::var_os("HOME"));
    }

    #[test]
    fn the_spawn_path_reads_the_cache_and_never_waits_for_a_mint() {
        let home = temp("spawn");
        let binary = Path::new("/h/.klide/bin/klide");
        let no_shim = |_: Option<OsString>| None;
        let env = lookup(&[("PATH", "/usr/bin")]);
        // No cache, and a mint for this repository holding its lock (as one
        // stuck on an unreachable GitHub would): the child starts at once,
        // with the helper but no token, and a background mint is asked for.
        let repo = Repo::parse("spawn-test/no-cache").unwrap();
        let lock = repo_lock(&repo);
        let held = lock.lock().unwrap();
        let started = Instant::now();
        let (pairs, needs_mint) = env_from_cache(&home, binary, &repo, &env, &no_shim);
        assert!(started.elapsed() < Duration::from_secs(1), "took {:?}", started.elapsed());
        drop(held);
        assert!(needs_mint);
        let map = as_map(&pairs);
        assert!(!map.contains_key("GH_TOKEN"));
        assert_eq!(map["KLIDE_GITHUB_REPO"], "spawn-test/no-cache");
        // A current token is handed out; one past the refresh line asks for another.
        let fresh_repo = Repo::parse("spawn-test/fresh").unwrap();
        write_cache(&cache_path(&home, &fresh_repo), &Cached { token: "ghs_fresh".into(), expires: now() + 3600 }).unwrap();
        let (pairs, needs_mint) = env_from_cache(&home, binary, &fresh_repo, &env, &no_shim);
        assert_eq!(as_map(&pairs)["GH_TOKEN"], "ghs_fresh");
        assert!(!needs_mint);
        write_cache(&cache_path(&home, &fresh_repo), &Cached { token: "ghs_aging".into(), expires: now() + 20 * 60 }).unwrap();
        let (pairs, needs_mint) = env_from_cache(&home, binary, &fresh_repo, &env, &no_shim);
        assert_eq!(as_map(&pairs)["GH_TOKEN"], "ghs_aging");
        assert!(needs_mint);
        // A failing mint backs off: no token means no GitHub env, and no retry per command.
        let failing = Repo::parse("spawn-test/failing").unwrap();
        failures().lock().unwrap().insert(failing.clone(), Failure::after(None, &MintError::Other("unreachable".into()), Instant::now()));
        let (pairs, needs_mint) = env_from_cache(&home, binary, &failing, &env, &no_shim);
        assert!(pairs.is_empty());
        assert!(!needs_mint);
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_failed_mint_backs_off_doubling_to_half_an_hour() {
        let t0 = Instant::now();
        let other = MintError::Other("x".into());
        let first = Failure::after(None, &other, t0);
        assert_eq!(first.wait, BACKOFF_FIRST);
        assert!(first.waiting(t0 + Duration::from_secs(59)));
        assert!(!first.waiting(t0 + Duration::from_secs(61)));
        let second = Failure::after(Some(first), &other, t0);
        assert_eq!(second.wait, BACKOFF_FIRST * 2);
        let mut f = second;
        for _ in 0..10 { f = Failure::after(Some(f), &other, t0); }
        assert_eq!(f.wait, BACKOFF_MAX);
        assert_eq!(Failure::after(None, &MintError::NotInstalled, t0).wait, BACKOFF_MAX);
    }

    #[test]
    fn the_origin_memo_stays_bounded() {
        let mut memo = HashMap::new();
        let t0 = Instant::now();
        for i in 0..(ORIGIN_MEMO_MAX + 50) {
            remember_origin(&mut memo, Path::new(&format!("/w/{i}")), None, t0 + Duration::from_millis(i as u64));
        }
        assert_eq!(memo.len(), ORIGIN_MEMO_MAX);
        assert!(!memo.contains_key(Path::new("/w/0")), "the oldest went first");
        // Expired entries go on the next insert.
        remember_origin(&mut memo, Path::new("/w/late"), None, t0 + ORIGIN_TTL * 2);
        assert_eq!(memo.len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_cache_readable_by_others_or_not_a_token_is_reported() {
        use std::os::unix::fs::PermissionsExt;
        let home = temp("badcache");
        let path = cache_path(&home, &Repo::parse("o/r").unwrap());
        write_cache(&path, &Cached { token: "t".into(), expires: now() + 3600 }).unwrap();
        assert!(read_cache(&path).unwrap().is_some());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(read_cache(&path).unwrap_err().contains("mode 600"));
        std::fs::write(&path, "nope").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(read_cache(&path).unwrap_err().contains("not a token cache"));
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn nothing_is_added_off_a_host_without_a_key_or_off_github() {
        // Not a Run host (tests never call mark_host): nothing, whatever the folder.
        assert!(run_env(Path::new(env!("CARGO_MANIFEST_DIR")), &lookup(&[("PATH", "/usr/bin")])).is_empty());
        // A host without the key, and a key with a non-GitHub checkout, both
        // stop before minting: `load_app` says off, `from_origin` says None.
        let home = temp("nokey");
        assert!(load_app(&home).unwrap().is_none());
        assert_eq!(status(&home, None).state, "off");
        assert_eq!(Repo::from_origin("https://gitlab.com/a/b"), None);
        std::fs::remove_dir_all(home).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_key_readable_by_others_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let home = temp("mode");
        let dir = key_dir(&home);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(KEY_FILE), "-----BEGIN RSA PRIVATE KEY-----\n-----END RSA PRIVATE KEY-----\n").unwrap();
        for (mode, ok) in [(0o644, false), (0o640, false), (0o604, false), (0o700, false), (0o600, true), (0o400, true)] {
            std::fs::set_permissions(dir.join(KEY_FILE), std::fs::Permissions::from_mode(mode)).unwrap();
            assert_eq!(load_app(&home).is_ok(), ok, "mode {mode:o}");
        }
        let app = load_app(&home).unwrap().unwrap();
        assert_eq!(app.app_id, DEFAULT_APP_ID, "no config: klide-bot's App");
        assert_eq!(status(&home, None).state, "unverified");
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_cached_token_is_used_until_it_runs_short_and_walled_settles_for_any_valid_one() {
        let home = temp("cache");
        let repo = Repo::parse("o/r").unwrap();
        let path = cache_path(&home, &repo);
        assert!(path.starts_with(home.join(".klide/github/tokens/o")));
        write_cache(&path, &Cached { token: "ghs_cached".into(), expires: now() + 30 * 60 }).unwrap();
        assert_eq!(token(&home, &repo, CLI_MIN_LEFT).unwrap(), "ghs_cached");
        // Wants 45 min, has 30, and there's no key to mint with: inside the
        // wall a still-valid token is the best there is.
        assert_eq!(token(&home, &repo, RUN_MIN_LEFT).unwrap(), "ghs_cached");
        write_cache(&path, &Cached { token: "ghs_old".into(), expires: now() + 10 }).unwrap();
        assert_eq!(token(&home, &repo, CLI_MIN_LEFT), Err(MintError::NoKey));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(std::fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        }
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_token_asks_for_one_repository_issues_included_and_no_admin_rights() {
        assert_eq!(token_request_body(&Repo::parse("pierreprudh/KLIDE").unwrap()), serde_json::json!({
            "repositories": ["KLIDE"],
            "permissions": { "contents": "write", "pull_requests": "write", "issues": "write", "metadata": "read" },
        }));
    }

    #[test]
    fn the_gh_shim_asks_for_a_current_token_and_execs_the_real_gh() {
        let shim = gh_shim(Path::new("/h/.klide/bin/klide"), Path::new("/usr/bin/gh"));
        assert!(shim.starts_with("#!/bin/sh\n"));
        assert!(shim.contains("'/h/.klide/bin/klide' github-token"));
        assert!(shim.trim_end().ends_with("exec '/usr/bin/gh' \"$@\""));
    }

    #[test]
    fn storing_checks_the_key_first_and_removing_takes_it_and_the_tokens() {
        let home = temp("apply");
        let bad = Bundle { version: 1, app_id: 1, key: Some("nope".into()), repo: None };
        assert!(apply(&home, &bad).is_err());
        assert!(!key_dir(&home).exists(), "a refused bundle writes nothing");
        let dir = temp("apply-key");
        let (pem, _) = keypair(&dir);
        apply(&home, &Bundle { version: 1, app_id: 42, key: Some(pem.clone()), repo: None }).unwrap();
        let app = load_app(&home).unwrap().unwrap();
        assert_eq!((app.app_id, app.pem.trim()), (42, pem.trim()));
        write_cache(&cache_path(&home, &Repo::parse("o/r").unwrap()), &Cached { token: "t".into(), expires: now() + 3600 }).unwrap();
        apply(&home, &Bundle { version: 1, app_id: 42, key: None, repo: None }).unwrap();
        assert!(load_app(&home).unwrap().is_none());
        assert!(!home.join(".klide/github/tokens").exists());
        std::fs::remove_dir_all(home).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_status_probe_runs_only_on_a_host_that_knows_it() {
        let probe = status_probe(Some(&Repo::parse("o/r").unwrap()));
        assert!(probe.contains("grep -qw github-app"));
        assert!(probe.contains("ptyd github-status --repo 'o/r'"));
        assert!(!status_probe(None).contains("--repo"));
    }
}
