//! Klide's own macOS notifications, for the paths that have no app bundle to
//! post from: dev builds, the scheduled service, `klide ptyd`.
//!
//! Every simpler route was filed silently by macOS with no banner and no row in
//! System Settings › Notifications: `osascript` posts as Script Editor, an
//! `osacompile` applet never asks for permission, and the Tauri plugin doesn't
//! either. Only `UNUserNotificationCenter.requestAuthorization` brings up
//! "Klide would like to send notifications", so the helper is a tiny Swift app
//! (`resources/notifications.swift`, compiled by build.rs) with its own bundle
//! id, name and icon. It is unpacked into the user's Caches — usernoted refuses
//! a bundle launched from /tmp — signed ad hoc, registered, then launched once
//! per notification.

use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
};

const HELPER: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/klide-notifier"));
const ICON: &[u8] = include_bytes!("../../icons/icon.icns");
/// Permission is keyed on this id: changing it asks the person again.
const IDENTIFIER: &str = "com.pierre.klide.notifier";
const EXECUTABLE: &str = "klide-notifier";
static SENDER: Mutex<()> = Mutex::new(());

fn info_plist() -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>{IDENTIFIER}</string>
  <key>CFBundleName</key><string>Klide</string>
  <key>CFBundleDisplayName</key><string>Klide</string>
  <key>CFBundleExecutable</key><string>{EXECUTABLE}</string>
  <key>CFBundleIconFile</key><string>Klide</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
"#
    )
}

fn checked(command: &mut Command) -> Result<(), String> {
    let output = command.output().map_err(|e| e.to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!("{}: {}", output.status, String::from_utf8_lossy(&output.stderr).trim()))
    }
}

/// What the bundle is built from. codesign rewrites the binary in place, so a
/// prepared bundle is recognised by this stamp, never by comparing its bytes.
fn stamp() -> String {
    let mut h = Sha256::new();
    h.update(HELPER);
    h.update(ICON);
    h.update(info_plist().as_bytes());
    format!("{:x}", h.finalize())
}

fn prepare(root: &Path) -> Result<PathBuf, String> {
    let app = root.join("Klide.app");
    let bin = app.join("Contents/MacOS").join(EXECUTABLE);
    let stamp_file = root.join("stamp");
    let want = stamp();
    if std::fs::read_to_string(&stamp_file).ok().as_deref() == Some(want.as_str()) && bin.is_file() {
        return Ok(app);
    }
    std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
    // The stamp is written last: an interrupted preparation is redone.
    let _ = std::fs::remove_file(&stamp_file);
    if app.exists() {
        std::fs::remove_dir_all(&app).map_err(|e| e.to_string())?;
    }
    std::fs::create_dir_all(app.join("Contents/MacOS")).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(app.join("Contents/Resources")).map_err(|e| e.to_string())?;
    std::fs::write(&bin, HELPER).map_err(|e| e.to_string())?;
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
    }
    std::fs::write(app.join("Contents/Info.plist"), info_plist()).map_err(|e| e.to_string())?;
    std::fs::write(app.join("Contents/Resources/Klide.icns"), ICON).map_err(|e| e.to_string())?;
    checked(Command::new("/usr/bin/codesign").args(["--force", "--sign", "-"]).arg(&app))?;
    checked(
        Command::new("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister")
            .arg("-f")
            .arg(&app),
    )?;
    std::fs::write(&stamp_file, want).map_err(|e| e.to_string())?;
    Ok(app)
}

/// Post one notification as Klide: a bold title, an optional subtitle (empty
/// leaves it out) and the body — the three lines macOS gives every app. The first call asks the person for
/// permission (and waits up to two minutes for the answer); a refusal comes
/// back as an error, so callers can log it rather than assume it showed.
pub(super) fn send(title: &str, subtitle: &str, body: &str) -> Result<(), String> {
    // One launch at a time, in this process and across processes (the
    // scheduled service and other worktrees share the same bundle).
    let _guard = SENDER.lock().map_err(|e| e.to_string())?;
    let home = std::env::var_os("HOME").ok_or("HOME is unavailable")?;
    let root = PathBuf::from(home).join("Library/Caches/com.pierre.klide/notifications-v2");
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let lease = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join("sender.lock"))
        .map_err(|e| e.to_string())?;
    lease.lock().map_err(|e| e.to_string())?;
    let app = prepare(&root)?;
    let status_file = root.join("last-status");
    let _ = std::fs::remove_file(&status_file);
    checked(
        Command::new("/usr/bin/open")
            .args(["-g", "-n", "-W"])
            .arg(&app)
            .arg("--args")
            .arg("--klide-notification")
            .arg(&status_file)
            .args([title, subtitle, body]),
    )?;
    match std::fs::read_to_string(&status_file).unwrap_or_default().trim() {
        "posted" => Ok(()),
        "" => Err("the notification helper exited without a status".into()),
        other => Err(format!("notification not shown: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bundle_carries_klides_identity() {
        let plist = info_plist();
        assert!(plist.contains("<string>com.pierre.klide.notifier</string>"));
        assert!(plist.contains("<key>CFBundleExecutable</key><string>klide-notifier</string>"));
        assert!(plist.contains("<key>LSUIElement</key><true/>"));
        assert!(!HELPER.is_empty(), "build.rs compiled the Swift helper");
    }

    /// Builds and signs the bundle, never posts.
    #[test]
    #[ignore = "requires codesign and Launch Services"]
    fn a_prepared_bundle_is_signed_reused_and_repaired() {
        let home = std::env::var("HOME").unwrap();
        let root = PathBuf::from(home).join(format!(
            "Library/Caches/com.pierre.klide/notifications-test-{}",
            std::process::id()
        ));
        let app = prepare(&root).unwrap();
        checked(Command::new("/usr/bin/codesign").args(["--verify", "--strict"]).arg(&app)).unwrap();
        let bin = app.join("Contents/MacOS").join(EXECUTABLE);
        let modified = std::fs::metadata(&bin).unwrap().modified().unwrap();
        assert_eq!(prepare(&root).unwrap(), app);
        assert_eq!(std::fs::metadata(&bin).unwrap().modified().unwrap(), modified, "reused, not rebuilt");
        std::fs::remove_file(root.join("stamp")).unwrap();
        prepare(&root).unwrap();
        assert!(root.join("stamp").is_file(), "an interrupted preparation is redone");
        let _ = std::fs::remove_dir_all(root);
    }

    /// Posts a real notification: `cargo test --lib posts_a_klide_notification -- --ignored`.
    #[test]
    #[ignore = "posts a real notification"]
    fn posts_a_klide_notification() {
        send("Klide", "Test", "Notifications work.").unwrap();
    }
}
