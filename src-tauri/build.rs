fn main() {
    // The SSH helper's identity: the trees it is built from, not the commit,
    // so a frontend or docs merge reuses the last published helper.
    println!("cargo:rerun-if-env-changed=KLIDE_HOST_SOURCE");
    println!("cargo:rerun-if-changed=../scripts/remote-host/source-paths");
    watch_head();
    mark_checkout();
    let source = std::env::var("KLIDE_HOST_SOURCE")
        .ok()
        .or_else(host_source)
        .unwrap_or_else(|| "unknown".into());
    println!("cargo:rustc-env=KLIDE_HOST_SOURCE={source}");
    // tauri-codegen resolves the directory's standard config filename, even
    // when generate_context! is passed another filename. TAURI_CONFIG is the
    // CLI's own `--config` channel: a JSON merge patch over tauri.conf.json,
    // read by both tauri-build and the proc macro. The parity file holds only
    // overrides.
    if std::env::var_os("CARGO_FEATURE_DESIGN_PARITY").is_some() {
        let config =
            std::fs::read_to_string("tauri.design-parity.conf.json").expect("design parity config");
        let compact: serde_json::Value = serde_json::from_str(&config).expect("valid parity JSON");
        let compact = compact.to_string();
        std::env::set_var("TAURI_CONFIG", &compact);
        println!("cargo:rustc-env=TAURI_CONFIG={compact}");
        println!("cargo:rerun-if-changed=tauri.design-parity.conf.json");
    }
    swift_helper("resources/notifications.swift", "klide-notifier");
    swift_helper("resources/companion_qr.swift", "klide-companion-qr");
    tauri_build::build()
}

/// Rerun when this checkout's HEAD moves: a commit, a pull, a switch.
///
/// Each worktree keeps its own HEAD log, so commits and fetches made in the
/// other worktrees of the repository do not count. `../.git/HEAD` is not the
/// path to watch: in a worktree `.git` is a file, that path never exists, and
/// Cargo reruns the script, then rebuilds the crate, on every command.
fn watch_head() {
    let git_path = |name: &str| {
        let out = std::process::Command::new("git").args(["rev-parse", "--git-path", name]).output().ok()?;
        let path = std::path::PathBuf::from(String::from_utf8(out.stdout).ok()?.trim());
        (out.status.success() && path.is_file()).then_some(path)
    };
    if let Some(path) = git_path("logs/HEAD").or_else(|| git_path("HEAD")) {
        println!("cargo:rerun-if-changed={}", path.display());
    }
}

/// Make Cargo notice when another checkout built into the same target dir.
///
/// Two worktrees sharing a `CARGO_TARGET_DIR` share this crate's cache too, and
/// Cargo compares file dates, not folders: it calls the other worktree's build
/// "fresh" and runs its code. The mark is named after this folder and watched
/// by a relative path, so it is missing from any other checkout, and a missing
/// file means a rebuild.
fn mark_checkout() {
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    std::env::var_os("CARGO_MANIFEST_DIR").hash(&mut hash);
    let mark = format!("gen/checkout-{:016x}", hash.finish());
    println!("cargo:rerun-if-changed={mark}");
    if std::path::Path::new(&mark).exists() {
        return;
    }
    // Dated in the past: a file newer than this run would cause one more.
    let _ = std::fs::create_dir_all("gen");
    if let Ok(file) = std::fs::File::create(&mark) {
        let _ = file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(86_400));
    }
}

/// Compile the macOS helpers that the Rust binary embeds at build time.
fn swift_helper(source: &str, name: &str) {
    println!("cargo:rerun-if-changed={source}");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap()).join(name);
    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64".to_owned(),
        other => other.to_owned(),
    };
    // An explicit floor: swiftc otherwise targets the build machine's macOS,
    // and an older Mac refuses to launch the helper (-10825).
    let status = std::process::Command::new("xcrun")
        .args(["swiftc", "-O", "-target", &format!("{arch}-apple-macos13.0"), "-o"])
        .arg(&out)
        .arg(source)
        .status()
        .expect("xcrun swiftc (Xcode Command Line Tools) builds the macOS helpers");
    assert!(status.success(), "compiling {source} failed");
}

/// `git ls-tree HEAD -- <source-paths> | git hash-object --stdin`, the same
/// command `linux-host.yml` names its release with. Uncommitted edits are not
/// part of it, exactly as a commit id never was.
fn host_source() -> Option<String> {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let list = std::fs::read_to_string("../scripts/remote-host/source-paths").ok()?;
    let paths: Vec<&str> = list
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    let tree = Command::new("git").args(["-C", "..", "ls-tree", "HEAD", "--"]).args(&paths).output().ok()?;
    if !tree.status.success() || tree.stdout.is_empty() {
        return None;
    }
    let mut hash = Command::new("git")
        .args(["hash-object", "--stdin"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .ok()?;
    hash.stdin.take()?.write_all(&tree.stdout).ok()?;
    let out = hash.wait_with_output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}
