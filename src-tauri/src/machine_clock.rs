//! A Linux machine's clock for scheduled Runs (docs/SCHEDULED_RUNS.md ›
//! Remote machine target, slice 1). The same `klide scheduled` process the
//! Mac keeps under launchd (`scheduled_service.rs`), kept here as a systemd
//! **user** unit of the worker account. Lingering (`loginctl enable-linger`,
//! root, done by Prepare this server) keeps it running with nobody signed in.
use std::path::Path;

pub const UNIT: &str = "klide-scheduled.service";

/// In `ptyd capabilities` when this helper keeps a clock and answers
/// `ptyd schedules`. An older helper would read that as `ptyd --data-dir`
/// and start a Run host, so the Mac asks for this word first.
pub const CAPABILITY: &str = "machine-schedules";
/// The clock can return an occurrence's final answer without its transcript.
pub const REPORT_CAPABILITY: &str = "schedule-reports";

/// What `klide ptyd clock-status` prints and the machine check reads.
pub const RUNNING: &str = "running";
pub const NEEDS_LINGER: &str = "needsLinger";
pub const STOPPED: &str = "stopped";
pub const UNSUPPORTED: &str = "unsupported";

/// systemd quoting for one ExecStart word: double quotes, `\` and `"`
/// escaped, `%` doubled (specifier), `$` doubled (variable expansion).
pub(crate) fn word(path: &Path) -> String {
    let text = path.to_string_lossy();
    let escaped = text.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%").replace('$', "$$");
    format!("\"{escaped}\"")
}

/// The unit file. Agents installed per user (`~/.local/bin`, OpenCode's own
/// folder) must be on PATH, as the launch agent's PATH is on macOS.
pub fn unit_text(binary: &Path, app_data: &Path) -> String {
    format!(
        "[Unit]\nDescription=Klide scheduled runs\n\n[Service]\nExecStart={} scheduled --data-dir {}\nEnvironment=PATH=%h/.local/bin:%h/.opencode/bin:/usr/local/bin:/usr/bin:/bin\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n",
        word(binary),
        word(app_data)
    )
}

#[cfg(target_os = "linux")]
pub(crate) fn systemctl(args: &[&str]) -> Result<String, String> {
    let out = std::process::Command::new("systemctl")
        .arg("--user")
        .args(args)
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("systemctl: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if out.status.success() { Ok(text) } else { Err(String::from_utf8_lossy(&out.stderr).trim().to_string()) }
}

#[cfg(target_os = "linux")]
pub(crate) fn lingering() -> bool {
    let user = std::env::var("USER").unwrap_or_default();
    std::process::Command::new("loginctl")
        .args(["show-user", &user, "--property=Linger", "--value"])
        .output()
        .is_ok_and(|out| String::from_utf8_lossy(&out.stdout).trim() == "yes")
}

/// Write and enable the unit, then make it run the binary just installed. A
/// running clock is stopped only while idle (`stop_idle_host`); systemd starts
/// it again from the new file. A busy one keeps the old binary until its Runs
/// settle and the next install.
#[cfg(target_os = "linux")]
pub fn install(binary: &Path, app_data: &Path) -> Result<(), String> {
    let home = crate::cli::home_dir_path().ok_or("No home folder")?;
    let dir = home.join(".config/systemd/user");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    crate::durable::write_atomic_private(&dir.join(UNIT), unit_text(binary, app_data).as_bytes())?;
    systemctl(&["daemon-reload"])?;
    systemctl(&["enable", UNIT])?;
    if systemctl(&["is-active", UNIT]).is_ok_and(|state| state == "active") {
        crate::pty_daemon::stop_idle_host(&app_data.join("scheduled-host"))?;
    }
    systemctl(&["start", UNIT]).map(|_| ())
}

#[cfg(not(target_os = "linux"))]
pub fn install(_binary: &Path, _app_data: &Path) -> Result<(), String> {
    Ok(())
}

/// `klide ptyd schedules`: the Mac editing the schedules this clock owns.
pub fn schedules_main(data: &Path) -> i32 {
    crate::agent::schedules::machine_main(data)
}

pub fn status() -> &'static str {
    #[cfg(target_os = "linux")]
    {
        if !lingering() {
            return NEEDS_LINGER;
        }
        return match systemctl(&["is-active", UNIT]) {
            Ok(state) if state == "active" => RUNNING,
            Ok(_) | Err(_) => STOPPED,
        };
    }
    #[allow(unreachable_code)]
    UNSUPPORTED
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_unit_runs_this_binary_as_the_scheduler_and_restarts_it() {
        let text = unit_text(Path::new("/home/klide/.klide/bin/klide"), Path::new("/home/klide/.klide"));
        assert!(text.contains("ExecStart=\"/home/klide/.klide/bin/klide\" scheduled --data-dir \"/home/klide/.klide\"\n"));
        assert!(text.contains("Restart=always\n"));
        assert!(text.contains("WantedBy=default.target\n"));
        assert!(text.contains("Environment=PATH=%h/.local/bin:"));
    }

    #[test]
    fn odd_paths_cannot_add_arguments_or_expand() {
        let text = unit_text(Path::new("/home/a b/k\"lide%$x"), Path::new("/d"));
        assert!(text.contains("ExecStart=\"/home/a b/k\\\"lide%%$$x\" scheduled"));
    }
}
