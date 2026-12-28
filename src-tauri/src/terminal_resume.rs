//! OSC 7577 authentication and Vibe resume records for local terminal tabs.

use base64::{engine::general_purpose, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub(crate) const TOKEN_ENV: &str = "OSC7577_TOKEN";
pub(crate) const MAX_BODY: usize = 2040;

pub(crate) fn enabled() -> bool {
    #[cfg(unix)]
    {
        let uid = unsafe { libc::getuid() };
        uid != 0 && uid == unsafe { libc::geteuid() }
    }
    #[cfg(not(unix))]
    false
}

pub(crate) fn new_token() -> Option<String> {
    let mut bytes = [0; 32];
    enabled().then_some(())?;
    getrandom::fill(&mut bytes).ok()?;
    Some(general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResumeRecord {
    pub id: String,
    pub session_id: String,
    pub cwd: PathBuf,
    pub reported_at: u64,
}

pub(crate) struct Report {
    pub pid: u32,
    pub time: u64,
    pub session: Option<(String, Option<PathBuf>)>,
}

fn positive_number<T: std::str::FromStr>(s: &str) -> Option<T> {
    if s.starts_with('0') || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

fn decode(value: &str) -> Option<String> {
    let bytes = if value.ends_with('=') {
        general_purpose::STANDARD.decode(value)
    } else {
        general_purpose::STANDARD_NO_PAD.decode(value)
    };
    let value = String::from_utf8(bytes.ok()?).ok()?;
    (!value.chars().any(char::is_control)).then_some(value)
}

fn session_id_is_valid(id: &str) -> bool {
    // Use the full UUID. A short ID could resolve to a different session.
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn vibe_session(fields: HashMap<&str, &str>) -> Option<(String, Option<PathBuf>)> {
    if fields.contains_key("clear")
        || fields.get("need").is_some_and(|required| {
            required
                .split(',')
                .any(|key| !matches!(key, "pid" | "time" | "argv" | "cwd" | "clear"))
        })
    {
        return None;
    }
    let mut args = fields.get("argv")?.split(',');
    let program = decode(args.next()?)?;
    let path = Path::new(&program);
    if (program != "vibe" && (!path.is_absolute() || path.file_name()?.to_str()? != "vibe"))
        || decode(args.next()?)? != "--resume"
    {
        return None;
    }
    let session_id = decode(args.next()?)?;
    if args.next().is_some() || !session_id_is_valid(&session_id) {
        return None;
    }
    let cwd = match fields.get("cwd") {
        Some(value) => {
            let path = PathBuf::from(decode(value)?);
            if !path.is_absolute() {
                return None;
            }
            Some(path)
        }
        None => None,
    };
    Some((session_id, cwd))
}

fn mac(body: &str, token: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(body);
    digest.update(b":");
    digest.update(token);
    format!("{:x}", digest.finalize())
}

pub(crate) fn parse(body: &str, token: &str, now: u64) -> Option<Report> {
    if body.len() > MAX_BODY {
        return None;
    }
    let (body, claimed) = body.rsplit_once(":mac=")?;
    if claimed.len() != 64
        || !claimed
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    #[allow(deprecated)] // Constant-time byte comparison via the existing ring dependency.
    ring::constant_time::verify_slices_are_equal(mac(body, token).as_bytes(), claimed.as_bytes())
        .ok()?;

    let mut fields = HashMap::new();
    let mut valid = true;
    for pair in body.split(':') {
        let Some((key, value)) = pair.split_once('=') else {
            valid = false;
            continue;
        };
        if key.is_empty()
            || !key.bytes().all(|b| b.is_ascii_lowercase())
            || !value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.,+/=-".contains(&b))
            || fields.contains_key(key)
        {
            valid = false;
            continue;
        }
        fields.insert(key, value);
    }
    let pid = positive_number(fields.get("pid")?)?;
    let time = positive_number(fields.get("time")?)?;
    if now.abs_diff(time) > 60 {
        return None;
    }
    let session = if valid { vibe_session(fields) } else { None };
    Some(Report { pid, time, session })
}

fn record_path(dir: &Path, id: &str) -> Option<PathBuf> {
    (id.starts_with("term-")
        && id.len() <= 64
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
    .then(|| dir.join(format!("{id}.json")))
}

pub(crate) fn read(dir: &Path, id: &str) -> Option<ResumeRecord> {
    let path = record_path(dir, id)?;
    let bytes = std::fs::read(path).ok()?;
    let record: ResumeRecord = serde_json::from_slice(&bytes).ok()?;
    (record.id == id && session_id_is_valid(&record.session_id) && record.cwd.is_absolute())
        .then_some(record)
}

pub(crate) fn write(dir: &Path, record: &ResumeRecord) -> Result<(), String> {
    let path = record_path(dir, &record.id).ok_or("Invalid terminal ID")?;
    std::fs::create_dir_all(dir).map_err(|err| err.to_string())?;
    let bytes = serde_json::to_vec(record).map_err(|err| err.to_string())?;
    crate::durable::write_atomic_private(&path, &bytes)
}

pub(crate) fn remove(dir: &Path, id: &str) -> Result<(), String> {
    let Some(path) = record_path(dir, id) else {
        return Ok(());
    };
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}

pub(crate) fn list(dir: &Path) -> Vec<ResumeRecord> {
    let mut records: Vec<_> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let filename = entry.file_name();
            read(dir, filename.to_str()?.strip_suffix(".json")?)
        })
        .collect();
    records.sort_by(|a, b| {
        b.reported_at
            .cmp(&a.reported_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    records
}

#[cfg(test)]
mod tests {
    use super::*;
    const TOKEN: &str = "dummy-token-replace-me";
    const TIME: u64 = 1795543200;
    const ID: &str = "abcdef01-2345-6789-abcd-ef0123456789";

    fn sign(body: &str) -> String {
        format!("{body}:mac={}", mac(body, TOKEN))
    }

    #[test]
    fn verifies_spec_vector_and_time_window() {
        let body = "pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt";
        let signed =
            format!("{body}:mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b");
        assert_eq!(signed, sign(body));
        assert!(parse(&signed, TOKEN, TIME).is_some());
        assert!(parse(&signed, "a-different-token-value", TIME).is_none());
        assert!(parse(&signed, TOKEN, TIME + 61).is_none());
        assert!(parse(&signed.replace("74877", "74878"), TOKEN, TIME).is_none());
    }

    #[test]
    fn accepts_full_vibe_session_and_rejects_extra_arguments() {
        let encode = |s: &str| general_purpose::STANDARD_NO_PAD.encode(s);
        let body = format!(
            "pid=10:time={TIME}:argv={},{},{}:cwd={}",
            encode("/opt/bin/vibe"),
            encode("--resume"),
            encode(ID),
            encode("/tmp/my project")
        );
        let report = parse(&sign(&body), TOKEN, TIME).unwrap();
        assert_eq!(
            report.session,
            Some((ID.into(), Some("/tmp/my project".into())))
        );
        let extra = format!(
            "pid=10:time={TIME}:argv={},{},{},{}",
            encode("vibe"),
            encode("--resume"),
            encode(ID),
            encode("--auto-approve")
        );
        assert!(parse(&sign(&extra), TOKEN, TIME).unwrap().session.is_none());
        assert!(
            parse(&sign(&format!("pid=10:time={TIME}:clear=1")), TOKEN, TIME)
                .unwrap()
                .session
                .is_none()
        );
        assert!(
            parse(&sign(&format!("{body}:need=unsupported")), TOKEN, TIME)
                .unwrap()
                .session
                .is_none()
        );
    }

    #[test]
    fn files_survive_reopening_and_are_consumable_by_tab_id() {
        crate::durable::wait_for_disk_here();
        let path =
            std::env::temp_dir().join(format!("klide-terminal-resume-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        let record = ResumeRecord {
            id: "term-1-example".into(),
            session_id: ID.into(),
            cwd: "/tmp".into(),
            reported_at: TIME,
        };
        write(&path, &record).unwrap();
        assert_eq!(list(&path), vec![record.clone()]);
        assert!(read(&path, "term-../../escape").is_none());
        remove(&path, &record.id).unwrap();
        assert!(list(&path).is_empty());
        std::fs::remove_dir_all(path).unwrap();
    }
}
