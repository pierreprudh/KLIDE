//! The Mac's own skills, on every machine a conversation runs on.
//!
//! Claude Code and Codex only load skills from folders on the machine they run
//! on, so a remote turn never saw a skill written on the Mac. Before each
//! remote turn the Mac sends its personal skills (Claude Code's and Codex's,
//! as their adapters locate them) over the same SSH connection; nothing crosses when they
//! haven't changed since the last send.
//!
//! The Mac is the source. On the machine, Klide only replaces or removes the
//! skills it sent itself (listed in `~/.klide/skills-sync/`); a skill made on
//! the machine stays. Claude Code's own account sync (`synced/`) and hidden
//! folders (`.trash`, Codex's `.system`) never move.
use crate::machine_connection::MachineConnection;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// (where the folder is on this Mac, where it sits under a machine's home).
pub(crate) type Roots = Vec<(PathBuf, String)>;
/// Never copied: dependencies, VCS data, Finder litter, and `.env*` files
/// (`.env`, `.env.local`, `.envrc`), which hold secrets.
const SKIP: [&str; 4] = ["node_modules", ".git", ".DS_Store", "__pycache__"];
/// A larger bundle is refused rather than sent before every turn.
const MAX_BYTES: u64 = 20 * 1024 * 1024;

fn skipped(name: &str) -> bool {
    SKIP.contains(&name) || name.starts_with(".env")
}

/// The skills under one root that travel: visible folders (or links to
/// folders) holding a `SKILL.md`, except Claude Code's own `synced/`.
fn skills_in(root: &Path) -> Vec<(String, PathBuf)> {
    let Ok(entries) = std::fs::read_dir(root) else { return Vec::new() };
    let mut found: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            if name.starts_with('.') || name == "synced" || name.contains(['\n', '\r']) {
                return None;
            }
            // A top-level link (an installer's shared copy) is followed once.
            let dir = std::fs::canonicalize(e.path()).ok()?;
            dir.join("SKILL.md").is_file().then_some((name, dir))
        })
        .collect();
    found.sort();
    found
}

/// Copy `from` into `to`, hashing each path and its bytes. Nested links are
/// left behind: they point at Mac paths.
fn copy_tree(from: &Path, to: &Path, rel: &str, hash: &mut Sha256, bytes: &mut u64) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| e.to_string())?;
    let mut entries: Vec<_> = std::fs::read_dir(from).map_err(|e| e.to_string())?.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let Ok(name) = entry.file_name().into_string() else { continue };
        if skipped(&name) {
            continue;
        }
        let Ok(kind) = entry.file_type() else { continue };
        let path = format!("{rel}/{name}");
        if kind.is_dir() {
            hash.update(format!("d {path}\n"));
            copy_tree(&entry.path(), &to.join(&name), &path, hash, bytes)?;
        } else if kind.is_file() {
            let data = std::fs::read(entry.path()).map_err(|e| e.to_string())?;
            *bytes += data.len() as u64;
            if *bytes > MAX_BYTES {
                return Err(format!("Skills are over {} MB; they were not sent.", MAX_BYTES / 1024 / 1024));
            }
            hash.update(format!("f {path} {}\n", data.len()));
            hash.update(&data);
            std::fs::write(to.join(&name), data).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// What one send carries: a staging folder laid out like the home folder,
/// and the digest of everything in it.
pub(crate) struct Bundle {
    pub stage: PathBuf,
    pub digest: String,
    pub count: usize,
}

impl Drop for Bundle {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.stage);
    }
}

pub(crate) fn bundle(roots: &Roots, stage: PathBuf) -> Result<Bundle, String> {
    // Dropped on any error below, which removes the staging folder.
    let mut b = Bundle { stage, digest: String::new(), count: 0 };
    let mut hash = Sha256::new();
    let mut bytes = 0;
    for (here, root) in roots {
        std::fs::create_dir_all(b.stage.join(root)).map_err(|e| e.to_string())?;
        for (name, dir) in skills_in(here) {
            hash.update(format!("s {root}/{name}\n"));
            copy_tree(&dir, &b.stage.join(root).join(&name), &format!("{root}/{name}"), &mut hash, &mut bytes)?;
            b.count += 1;
        }
    }
    b.digest = format!("{:x}", hash.finalize());
    Ok(b)
}

/// Unpack the bundle on the machine (stdin: a gzip tar of the staging
/// folder). Replaces the skills it lists, removes the ones Klide sent before
/// that are gone from the Mac, and leaves every other skill alone.
pub(crate) fn install_script(digest: &str, roots: &Roots) -> String {
    let roots = roots.iter().map(|(_, r)| format!("'{r}'")).collect::<Vec<_>>().join(" ");
    format!(
        r#"set -e
state="$HOME/.klide/skills-sync"
mkdir -p "$state"
if [ "$(cat "$state/digest" 2>/dev/null)" = "{digest}" ]; then cat >/dev/null; echo unchanged; exit 0; fi
tmp=$(mktemp -d "$state/in.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
tar -xzf - -C "$tmp"
for root in {roots}; do
  mkdir -p "$HOME/$root"
  list="$state/$(printf '%s' "$root" | tr '/.' '__').names"
  if [ -f "$list" ]; then
    while IFS= read -r name; do
      if [ -n "$name" ] && [ ! -d "$tmp/$root/$name" ]; then rm -rf "$HOME/$root/$name"; fi
    done < "$list"
  fi
  : > "$list.new"
  for dir in "$tmp/$root"/*/; do
    [ -d "$dir" ] || continue
    name=$(basename "$dir")
    # A skill made on this machine under the same name is never replaced.
    if [ -e "$HOME/$root/$name" ] && ! grep -Fxq "$name" "$list" 2>/dev/null; then
      echo "kept $root/$name" >&2
      continue
    fi
    rm -rf "$HOME/$root/$name"
    mv "$dir" "$HOME/$root/$name"
    printf '%s\n' "$name" >> "$list.new"
  done
  mv "$list.new" "$list"
done
printf '%s' "{digest}" > "$state/digest"
echo synced
"#
    )
}

/// The staging folder as a gzip tar, without macOS metadata.
fn archive(stage: &Path) -> Result<Vec<u8>, String> {
    let mut tar = std::process::Command::new("tar");
    tar.env("COPYFILE_DISABLE", "1");
    #[cfg(target_os = "macos")]
    tar.args(["--no-mac-metadata", "--no-xattrs"]);
    tar.arg("-czf").arg("-").arg("-C").arg(stage).arg(".");
    let out = tar.output().map_err(|e| format!("Could not pack skills: {e}"))?;
    if !out.status.success() {
        return Err(format!("Could not pack skills: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    Ok(out.stdout)
}

/// The last digest each host confirmed, so an unchanged set costs no SSH.
fn sent() -> &'static Mutex<HashMap<String, String>> {
    static SENT: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    SENT.get_or_init(Default::default)
}

/// Bring `host`'s skills in step with this Mac's. `Ok(false)`: nothing to do.
/// One sync per host at a time: two turns starting together on a machine
/// must not install over each other.
fn host_lock(host: &str) -> std::sync::Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, std::sync::Arc<Mutex<()>>>>> = OnceLock::new();
    let mut locks = LOCKS.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner());
    locks.entry(host.to_string()).or_default().clone()
}

pub(crate) fn sync(conn: &dyn MachineConnection, host: &str, roots: &Roots, stage: PathBuf) -> Result<bool, String> {
    let lock = host_lock(host);
    let _one_at_a_time = lock.lock().unwrap_or_else(|p| p.into_inner());
    let bundle = bundle(roots, stage)?;
    if sent().lock().map_err(|_| "Skill sync state unavailable")?.get(host) == Some(&bundle.digest) {
        return Ok(false);
    }
    let input = archive(&bundle.stage)?;
    let out = conn.run_input(host, &install_script(&bundle.digest, roots), input)?;
    let changed = String::from_utf8_lossy(&out.stdout).contains("synced");
    sent().lock().map_err(|_| "Skill sync state unavailable")?.insert(host.to_string(), bundle.digest.clone());
    Ok(changed)
}

/// Forget what `host` was sent: its alias may now point at another machine.
/// Called from [`crate::machine_connection::forget`].
pub(crate) fn forget(host: &str) {
    if let Ok(mut sent) = sent().lock() {
        sent.remove(host);
    }
}

/// [`sync`] before a remote turn: never blocks the turn, only logs.
pub(crate) fn sync_before_run(host: &str) {
    // The install script is POSIX shell.
    match crate::machine_connection::target(host) {
        Ok(t) if t.os != crate::remote_platform::HostOs::Windows => {}
        _ => return,
    }
    let roots = crate::delegate::home::machine_skill_roots(&crate::delegate::ProcessEnv);
    let stage = std::env::temp_dir().join(format!("klide-skills-{}", crate::agent::transcripts::run_id()));
    if let Err(error) = sync(crate::machine_connection::live(), host, &roots, stage) {
        eprintln!("skill sync to {host}: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("klide-skills-test-{tag}-{}", crate::agent::transcripts::run_id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn roots(home: &Path) -> Roots {
        crate::delegate::home::machine_skill_roots(&crate::delegate::home::test_env(home))
    }

    /// Claude Code's folder (0) or Codex's (1), under `home`.
    fn at(home: &Path, cli: usize) -> PathBuf {
        home.join(&roots(Path::new("/unused"))[cli].1)
    }

    fn skill(home: &Path, cli: usize, name: &str, body: &str) {
        let dir = at(home, cli).join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("SKILL.md"), body).unwrap();
    }

    #[test]
    fn bundles_only_the_macs_own_skills() {
        let home = temp("home");
        skill(&home, 0, "review", "a");
        std::fs::write(at(&home, 0).join("review/.env"), "SECRET=1").unwrap();
        std::fs::create_dir_all(at(&home, 0).join("review/node_modules/x")).unwrap();
        skill(&home, 0, "synced", "account");
        skill(&home, 0, ".trash", "old");
        std::fs::create_dir_all(at(&home, 0).join("notes")).unwrap();
        skill(&home, 1, ".system", "builtin");
        skill(&home, 1, "deploy", "b");
        let b = bundle(&roots(&home), temp("stage")).unwrap();
        assert_eq!(b.count, 2);
        assert!(at(&b.stage, 0).join("review/SKILL.md").is_file());
        assert!(at(&b.stage, 1).join("deploy/SKILL.md").is_file());
        for (cli, gone) in [(0, "review/.env"), (0, "review/node_modules"), (0, "synced"), (0, ".trash"), (0, "notes"), (1, ".system")] {
            assert!(!at(&b.stage, cli).join(gone).exists(), "{gone}");
        }
        let again = bundle(&roots(&home), temp("stage")).unwrap();
        assert_eq!(b.digest, again.digest);
        std::fs::write(at(&home, 0).join("review/SKILL.md"), "changed").unwrap();
        assert_ne!(b.digest, bundle(&roots(&home), temp("stage")).unwrap().digest);
        std::fs::remove_dir_all(home).unwrap();
    }

    /// The real script, run by `sh` against a fake remote home.
    #[cfg(unix)]
    #[test]
    fn the_machine_keeps_its_own_skills_and_drops_only_ours() {
        let mac = temp("mac");
        let remote = temp("remote");
        skill(&remote, 0, "made-there", "keep");
        skill(&remote, 0, "same-name", "machine's own");
        skill(&remote, 0, "synced", "account");
        let install = |mac: &Path| {
            let b = bundle(&roots(mac), temp("stage")).unwrap();
            let mut child = std::process::Command::new("sh")
                .arg("-c").arg(install_script(&b.digest, &roots(mac))).env("HOME", &remote)
                .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped())
                .spawn().unwrap();
            use std::io::Write;
            child.stdin.take().unwrap().write_all(&archive(&b.stage).unwrap()).unwrap();
            let out = child.wait_with_output().unwrap();
            assert!(out.status.success());
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        skill(&mac, 0, "review", "v1");
        skill(&mac, 0, "old", "x");
        skill(&mac, 0, "same-name", "mac's");
        assert_eq!(install(&mac), "synced");
        assert_eq!(std::fs::read_to_string(at(&remote, 0).join("review/SKILL.md")).unwrap(), "v1");
        assert_eq!(install(&mac), "unchanged");

        std::fs::remove_dir_all(at(&mac, 0).join("old")).unwrap();
        std::fs::write(at(&mac, 0).join("review/SKILL.md"), "v2").unwrap();
        assert_eq!(install(&mac), "synced");
        assert_eq!(std::fs::read_to_string(at(&remote, 0).join("review/SKILL.md")).unwrap(), "v2");
        assert!(!at(&remote, 0).join("old").exists());
        assert!(at(&remote, 0).join("made-there/SKILL.md").is_file());
        assert_eq!(std::fs::read_to_string(at(&remote, 0).join("same-name/SKILL.md")).unwrap(), "machine's own");
        assert!(at(&remote, 0).join("synced/SKILL.md").is_file());
        std::fs::remove_dir_all(mac).unwrap();
        std::fs::remove_dir_all(remote).unwrap();
    }

    #[test]
    fn an_unchanged_set_costs_no_ssh() {
        let home = temp("cache");
        skill(&home, 0, "review", "a");
        let fake = crate::machine_connection::Fake::new(|_| Err("unused".into()));
        fake.replies.lock().unwrap().push_back(Ok(crate::machine_connection::Fake::output("synced\n")));
        let host = format!("cache-{}", crate::agent::transcripts::run_id());
        assert!(sync(&fake, &host, &roots(&home), temp("stage")).unwrap());
        assert!(!sync(&fake, &host, &roots(&home), temp("stage")).unwrap());
        assert_eq!(fake.calls().iter().filter(|c| c.starts_with("run_input")).count(), 1);
        forget(&host);
        fake.replies.lock().unwrap().push_back(Ok(crate::machine_connection::Fake::output("unchanged\n")));
        assert!(!sync(&fake, &host, &roots(&home), temp("stage")).unwrap());
        assert_eq!(fake.calls().iter().filter(|c| c.starts_with("run_input")).count(), 2, "a forgotten host is asked again");
        std::fs::remove_dir_all(home).unwrap();
    }
}
