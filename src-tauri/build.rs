fn main() {
    println!("cargo:rerun-if-env-changed=KLIDE_SOURCE_COMMIT");
    println!("cargo:rerun-if-changed=../.git/HEAD");
    println!("cargo:rerun-if-changed=../.git/refs");
    let source = std::env::var("KLIDE_SOURCE_COMMIT")
        .ok()
        .or_else(|| {
            std::process::Command::new("git")
                .args(["rev-parse", "HEAD"])
                .output()
                .ok()
                .filter(|out| out.status.success())
                .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
        })
        .unwrap_or_else(|| "unknown".into());
    println!("cargo:rustc-env=KLIDE_SOURCE_COMMIT={source}");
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
    #[cfg(target_os = "macos")]
    notification_helper();
    tauri_build::build()
}

/// Compile the Swift notification helper (`resources/notifications.swift`).
/// The binary is embedded with `include_bytes!` and turned into a small app
/// bundle at runtime (`agent/mac_notifications.rs`), so macOS asks permission
/// and shows the notification under Klide's name and icon.
#[cfg(target_os = "macos")]
fn notification_helper() {
    const SOURCE: &str = "resources/notifications.swift";
    println!("cargo:rerun-if-changed={SOURCE}");
    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("klide-notifier");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        std::fs::write(&out, b"").unwrap();
        return;
    }
    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        other => other,
    }
    .to_owned();
    // An explicit floor: the SDK's own default is the build machine's macOS,
    // which an older Mac refuses to launch.
    let status = std::process::Command::new("xcrun")
        .args(["swiftc", "-O", "-target", &format!("{arch}-apple-macos13.0"), "-o"])
        .arg(&out)
        .arg(SOURCE)
        .status()
        .expect("xcrun swiftc (Xcode Command Line Tools) builds the notification helper");
    assert!(status.success(), "compiling {SOURCE} failed");
}
