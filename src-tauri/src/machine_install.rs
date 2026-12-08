//! Install a CI-built native Run host through the user's existing SSH config.
//! Explicit Settings action only. No CLI login or Mac credential is copied.
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

fn run(command: &mut Command) -> Result<Output, String> { run_input(command, None) }

fn run_input(command: &mut Command, input: Option<Vec<u8>>) -> Result<Output, String> {
    use std::io::Read;
    use std::process::Stdio;
    if input.is_some() { command.stdin(std::process::Stdio::piped()); }
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let writer = input.map(|bytes| {
        let mut pipe = child.stdin.take().expect("piped SSH stdin");
        std::thread::spawn(move || { use std::io::Write; pipe.write_all(&bytes) })
    });
    let mut stdout = child.stdout.take().ok_or("No setup stdout")?;
    let mut stderr = child.stderr.take().ok_or("No setup stderr")?;
    let output = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).map(|_| bytes)
    });
    let errors = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        stderr.read_to_end(&mut bytes).map(|_| bytes)
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(180);
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(
                "Machine setup timed out. Check SSH and GitHub connectivity, then retry.".into(),
            );
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    };
    let out = Output {
        status,
        stdout: output
            .join()
            .map_err(|_| "Setup output reader stopped")?
            .map_err(|e| e.to_string())?,
        stderr: errors
            .join()
            .map_err(|_| "Setup error reader stopped")?
            .map_err(|e| e.to_string())?,
    };
    if let Some(writer) = writer { writer.join().map_err(|_| "SSH input writer stopped")?.map_err(|_| "Could not send the selected API key over SSH")?; }
    if out.status.success() {
        Ok(out)
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

pub(crate) fn ssh(host: &str, script: &str) -> Result<Output, String> {
    crate::machines::validate_ssh_host(host)?;
    run(Command::new("ssh").args(crate::machines::SSH_OPTS).args([
        "-o",
        "StrictHostKeyChecking=yes",
        "-T",
        "--",
        host,
        script,
    ]))
}

pub(crate) fn ssh_input(host: &str, script: &str, input: Vec<u8>) -> Result<Output, String> {
    crate::machines::validate_ssh_host(host)?;
    run_input(Command::new("ssh").args(crate::machines::SSH_OPTS).args(["-o", "StrictHostKeyChecking=yes", "-o", "ForwardAgent=no", "-T", "--", host, script]), Some(input))
}

pub(crate) fn detect_target(host: &str) -> Result<crate::remote_platform::HostTarget, String> {
    // A Unix probe also works when Windows has a POSIX default shell. Fall
    // back to native PowerShell for OpenSSH's default cmd.exe configuration.
    let first = ssh(host, "uname -sm");
    match &first {
        Ok(out) => {
            let system = String::from_utf8_lossy(&out.stdout);
            if matches!(system.split_whitespace().next(), Some("Linux" | "Darwin")) {
                return crate::remote_platform::parse_system(&system);
            }
        }
        Err(error)
            if error.contains("Permission denied")
                || error.contains("Host key")
                || error.contains("IDENTIFICATION HAS CHANGED")
                || error.contains("timed out")
                || error.contains("Could not resolve")
                || error.contains("Connection refused") =>
        {
            return Err(error.clone())
        }
        _ => {}
    }
    let out = ssh(
        host,
        &crate::remote_platform::powershell(crate::remote_platform::WINDOWS_SYSTEM_PROBE),
    )?;
    crate::remote_platform::parse_system(&String::from_utf8_lossy(&out.stdout))
}

/// The helper to send, and whether it is a copy made for this install alone
/// (the caller removes it once sent).
fn artifact(cache: &Path, target: crate::remote_platform::HostTarget) -> Result<(PathBuf, bool), String> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};
    static DOWNLOAD: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = DOWNLOAD.lock().map_err(|_| "Download lock unavailable")?;
    if let Some(binary) = current_app_artifact(target).and_then(|app| hardened_copy(cache, &app)) {
        return Ok((binary, true));
    }
    let asset = target.asset()?;
    let cache = cache.join(asset);
    let source = env!("KLIDE_HOST_SOURCE");
    if source.len() != 40 || !source.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("This development build has no published remote helper. In Advanced details, choose the klide binary built for this revision (for example from its CI run).".into());
    }
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(180))
        .user_agent("Klide-machine-setup")
        .build()
        .map_err(|e| e.to_string())?;
    let base = format!("https://github.com/pierreprudh/KLIDE/releases/download/host-{source}");
    let download_error = |e: reqwest::Error| {
        if e.status() == Some(reqwest::StatusCode::NOT_FOUND) {
            format!("The matching {} helper for host source {} has not been published yet. Retry when its build is available. This is not a connection problem.", asset, &source[..7])
        } else {
            format!("Could not download the matching remote helper. Check this computer’s connection and retry. {e}")
        }
    };
    let mut manifest = String::new();
    client
        .get(format!("{base}/{asset}.sha256"))
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(download_error)?
        .take(1024)
        .read_to_string(&mut manifest)
        .map_err(|e| e.to_string())?;
    let checksum = manifest.split_whitespace().next().unwrap_or("");
    if checksum.len() != 64 || !checksum.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid remote helper checksum manifest".into());
    }
    std::fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    let binary = cache.join("klide");
    if let Ok(mut file) = std::fs::File::open(&binary) {
        let mut digest = Sha256::new();
        std::io::copy(&mut file, &mut digest).map_err(|e| e.to_string())?;
        if format!("{:x}", digest.finalize()).eq_ignore_ascii_case(checksum) {
            return Ok((binary, false));
        }
    }
    let temporary = cache.join("klide.download");
    let result = (|| {
        let mut response = client
            .get(format!("{base}/{asset}"))
            .send()
            .and_then(|r| r.error_for_status())
            .map_err(download_error)?;
        let mut file = std::fs::File::create(&temporary).map_err(|e| e.to_string())?;
        let mut digest = Sha256::new();
        let mut buffer = [0u8; 65536];
        let mut size = 0usize;
        loop {
            let count = response.read(&mut buffer).map_err(|e| e.to_string())?;
            if count == 0 {
                break;
            }
            size += count;
            if size > 128 * 1024 * 1024 {
                return Err("Remote helper exceeds the download limit".into());
            }
            digest.update(&buffer[..count]);
            file.write_all(&buffer[..count])
                .map_err(|e| e.to_string())?;
        }
        if !format!("{:x}", digest.finalize()).eq_ignore_ascii_case(checksum) {
            return Err("Remote helper checksum did not match. Retry the download.".into());
        }
        file.sync_all().map_err(|e| e.to_string())?;
        std::fs::rename(&temporary, &binary).map_err(|e| e.to_string())?;
        Ok((binary, false))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temporary);
    }
    result
}

/// On Macs, the app executable is also the headless Run host. Reuse only
/// the same OS/CPU and exact package/protocol/source identity; never fall
/// back to a different release just because this revision is unpublished.
#[cfg(any(target_os = "macos", test))]
fn checked_local_artifact(
    target: crate::remote_platform::HostTarget,
    local: crate::remote_platform::HostTarget,
    executable: &Path,
    expected: &str,
) -> Option<PathBuf> {
    if target != local || target.os != crate::remote_platform::HostOs::Macos {
        return None;
    }
    let output = run(Command::new(executable).args(["ptyd", "version"])).ok()?;
    (String::from_utf8_lossy(&output.stdout).trim() == expected).then(|| executable.to_owned())
}

fn current_app_artifact(target: crate::remote_platform::HostTarget) -> Option<PathBuf> {
    #[cfg(all(target_os = "macos", not(test)))]
    {
        use crate::remote_platform::{HostArch, HostOs, HostTarget};
        let arch = match std::env::consts::ARCH {
            "aarch64" => HostArch::Aarch64,
            "x86_64" => HostArch::X86_64,
            _ => return None,
        };
        let executable = std::env::current_exe().ok()?;
        let expected = format!("{} {} {}", env!("CARGO_PKG_VERSION"), crate::pty_wire::PROTOCOL_VERSION, env!("KLIDE_HOST_SOURCE"));
        checked_local_artifact(target, HostTarget { os: HostOs::Macos, arch }, &executable, &expected)
    }
    #[cfg(any(not(target_os = "macos"), test))]
    { let _ = target; None }
}

/// A macOS helper holds synced API keys in its Run host's memory, and the
/// hardened runtime is what keeps a same-user process out of it (no library
/// injection, no task port). This app's own executable is not signed that way
/// in a dev build, so the copy sent to the machine is re-signed ad hoc with
/// the runtime flag, the same as the published helper (linux-host.yml). If it
/// can't be, the published helper is downloaded instead.
fn hardened_copy(cache: &Path, executable: &Path) -> Option<PathBuf> {
    std::fs::create_dir_all(cache).ok()?;
    // Its own name per install, removed once sent: a second install can't
    // rewrite the bytes this one is still copying over SSH.
    let staged = cache.join(format!("app-{}-{}", std::process::id(), crate::pty_host::now_ms()));
    std::fs::copy(executable, &staged).ok()?;
    if harden(&staged) { Some(staged) } else { let _ = std::fs::remove_file(&staged); None }
}

/// `binary` carries the hardened runtime: kept as it is when it already
/// does (the published helper), otherwise ad-hoc signed with it. False off
/// macOS, where codesign can't check it.
fn harden(binary: &Path) -> bool {
    if !cfg!(target_os = "macos") { return false; }
    let hardened = || run(Command::new("/usr/bin/codesign").args(["-dv"]).arg(binary)).is_ok_and(|out| {
        String::from_utf8_lossy(&out.stderr).lines().any(|line| line.contains("flags=") && line.contains("runtime"))
    });
    hardened() || (run(Command::new("/usr/bin/codesign").args(["-f", "-s", "-", "-o", "runtime"]).arg(binary)).is_ok() && hardened())
}

fn cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("remote-host")
        .join(env!("KLIDE_HOST_SOURCE")))
}

/// Download on this Mac only; the saved machine may be switched off.
#[tauri::command]
pub async fn machine_prepare_host(
    app: tauri::AppHandle,
    target: Option<crate::remote_platform::HostTarget>,
) -> Result<(), String> {
    let cache = cache_dir(&app)?;
    crate::blocking::run(move || {
        artifact(
            &cache,
            target.unwrap_or(crate::remote_platform::HostTarget {
                os: crate::remote_platform::HostOs::Linux,
                arch: crate::remote_platform::HostArch::X86_64,
            }),
        )
        .map(|(binary, temporary)| if temporary { let _ = std::fs::remove_file(binary); })
    })
    .await
}

/// Stage and validate before replacing anything. The remote advisory lock is
/// also held by `ptyd connect --ensure` through its version check and startup,
/// so a new Run cannot race the install's idle check.
fn install_script(staged: &str, os: crate::remote_platform::HostOs) -> String {
    use crate::remote_platform::{ps_path, ps_quote, HostOs};
    let expected = format!(
        "{} {} {}",
        env!("CARGO_PKG_VERSION"),
        crate::pty_wire::PROTOCOL_VERSION,
        env!("KLIDE_HOST_SOURCE")
    );
    if os == HostOs::Windows {
        os.command(&format!("$ErrorActionPreference='Stop'; $stage={}; try {{ & $stage ptyd install --expected {} --destination {} --data-dir {}; $code=$LASTEXITCODE }} finally {{ Remove-Item -LiteralPath $stage -Force -ErrorAction SilentlyContinue }}; exit $code", ps_path(staged), ps_quote(&expected), ps_path(os.binary()), ps_path("~/.klide/run-host")))
    } else {
        format!(
            "sh -c {} -- {} {}",
            crate::delegate::shell_quote(include_str!("../../scripts/remote-host/install-host.sh")),
            crate::machines::remote_path_word(staged),
            crate::delegate::shell_quote(&expected)
        )
    }
}

/// The person's own binary, from Advanced → "Choose downloaded host binary…".
/// The path comes from a native file dialog opened here, never from the
/// renderer, so the webview cannot name a file to send (`~/.ssh/id_*`). The
/// bytes are read once, checked, and staged as a private copy, so scp sends
/// exactly the bytes that were checked. A development build or a CI artifact
/// has no published checksum, so what this verifies is identity: a native
/// executable for the machine's OS that carries this revision's host source.
/// The staged helper re-checks the full package/protocol/source identity
/// (`ptyd install --expected`) before it replaces anything.
fn stage_chosen_binary(cache: &Path, target: crate::remote_platform::HostTarget, chosen: &Path) -> Result<PathBuf, String> {
    use std::io::{Read, Write};
    const LIMIT: u64 = 128 * 1024 * 1024;
    let file = std::fs::File::open(chosen).map_err(|e| format!("The chosen binary is not readable: {e}"))?;
    if !file.metadata().map_err(|e| e.to_string())?.is_file() {
        return Err("Choose the extracted native klide binary".into());
    }
    let mut bytes = Vec::new();
    file.take(LIMIT + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > LIMIT {
        return Err("The chosen file is larger than a Klide host binary".into());
    }
    check_chosen_binary(&bytes, target.os, env!("KLIDE_HOST_SOURCE"))?;
    std::fs::create_dir_all(cache).map_err(|e| e.to_string())?;
    let staged = cache.join(format!("chosen-{}-{}", std::process::id(), crate::pty_host::now_ms()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut copy = options.open(&staged).map_err(|e| e.to_string())?;
    let written = copy.write_all(&bytes).and_then(|_| copy.sync_all());
    if let Err(e) = written {
        let _ = std::fs::remove_file(&staged);
        return Err(e.to_string());
    }
    Ok(staged)
}

/// A native executable for `os` that embeds this revision's host source.
fn check_chosen_binary(bytes: &[u8], os: crate::remote_platform::HostOs, source: &str) -> Result<(), String> {
    use crate::remote_platform::HostOs;
    let native = match os {
        HostOs::Linux => bytes.starts_with(b"\x7fELF"),
        HostOs::Windows => bytes.starts_with(b"MZ"),
        HostOs::Macos => [b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe"].iter().any(|magic| bytes.starts_with(*magic)),
    };
    if !native {
        let name = match os { HostOs::Linux => "Linux", HostOs::Macos => "macOS", HostOs::Windows => "Windows" };
        return Err(format!("The chosen file is not a native {name} executable. Choose the extracted klide binary for that machine."));
    }
    if source.is_empty() || !bytes.windows(source.len()).any(|window| window == source.as_bytes()) {
        return Err(format!("The chosen binary was not built from this app revision (host source {}). Choose the helper built for this version of Klide.", &source[..source.len().min(7)]));
    }
    Ok(())
}

/// `choose_binary` opens the native file dialog here; `Ok(false)` means the
/// person cancelled it. Otherwise this revision's published helper is used.
#[tauri::command]
pub async fn machine_install_host(
    app: tauri::AppHandle,
    id: String,
    choose_binary: bool,
) -> Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;
    let cache = cache_dir(&app)?;
    crate::blocking::run(move || {
        let machine = crate::machines::get(&id).ok_or("Machine is no longer configured")?;
        crate::machines::validate_machine(&machine)?;
        let chosen = if choose_binary {
            let Some(file) = app.dialog().file().set_title("Choose the matching native Klide host binary").blocking_pick_file() else { return Ok(false) };
            Some(file.into_path().map_err(|e| e.to_string())?)
        } else { None };
        let target = detect_target(&machine.ssh_host)?;
        let (binary, staged_copy) = match chosen {
            Some(path) => {
                let staged = stage_chosen_binary(&cache, target, &path)?;
                if target.os == crate::remote_platform::HostOs::Macos && !harden(&staged) {
                    let _ = std::fs::remove_file(&staged);
                    return Err(if cfg!(target_os = "macos") {
                        "Could not sign the chosen helper with the hardened runtime (codesign). A macOS helper needs it to keep synced keys out of other processes' reach.".into()
                    } else {
                        "A helper for a Mac can only be chosen from Klide on a Mac, where it is checked for the hardened runtime. Let Klide download the published one instead.".into()
                    });
                }
                (staged.clone(), Some(staged))
            }
            None => { let (binary, temporary) = artifact(&cache, target)?; (binary.clone(), temporary.then_some(binary)) }
        };
        let result = (|| {
            let extension = if target.os == crate::remote_platform::HostOs::Windows { ".exe" } else { "" };
            let relative = format!(".klide/bin/klide-stage-{}-{}{extension}", std::process::id(), crate::pty_host::now_ms());
            let staged = format!("~/{relative}");
            let mkdir = if target.os == crate::remote_platform::HostOs::Windows {
                target.os.command("$ErrorActionPreference='Stop'; New-Item -ItemType Directory -Force -Path (Join-Path $HOME '.klide/bin') | Out-Null")
            } else { "umask 077; mkdir -p \"$HOME/.klide/bin\"".into() };
            ssh(&machine.ssh_host, &mkdir)?;
            // SFTP copies bytes without a PowerShell text pipeline. Keep the
            // destination relative to the OpenSSH user's home on every platform.
            let host = scp_host(&machine.ssh_host);
            run(Command::new("scp").args(crate::machines::SSH_OPTS).args(["-o", "StrictHostKeyChecking=yes", "--"]).arg(&binary).arg(format!("{host}:{relative}")))?;
            ssh(&machine.ssh_host, &install_script(&staged, target.os))?;
            // `ptyd install` copies itself byte for byte, so these are the
            // bytes now at ~/.klide/bin/klide. Key sync sends keys only to a
            // helper that still matches this pin.
            crate::machines::set_helper_sha256(&machine.id, &sha256_file(&binary)?)?;
            Ok(true)
        })();
        if let Some(copy) = staged_copy { let _ = std::fs::remove_file(copy); }
        result
    })
    .await
}

fn sha256_file(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let bytes = std::fs::read(path).map_err(|e| format!("Could not read the host binary to pin it: {e}"))?;
    Ok(Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect())
}

fn scp_host(host: &str) -> String {
    let (user, address) = host
        .rsplit_once('@')
        .map_or((String::new(), host), |(u, h)| (format!("{u}@"), h));
    if address.contains(':') && !address.starts_with('[') {
        format!("{user}[{address}]")
    } else {
        host.to_string()
    }
}

/// Executed by the staged native helper. A kernel lease replaces the Linux
/// flock utility so the same atomic admission rule works on macOS/Windows.
pub fn install_main(destination: &Path, data_dir: &Path, expected: &str) -> i32 {
    let result = (|| -> Result<(), String> {
        let actual = format!(
            "{} {} {}",
            env!("CARGO_PKG_VERSION"),
            crate::pty_wire::PROTOCOL_VERSION,
            env!("KLIDE_HOST_SOURCE")
        );
        if actual != expected {
            return Err("The host binary does not match this app's host source".into());
        }
        eprintln!("Waiting for installation access");
        let _lease = crate::process_lock::exclusive(&data_dir.join("upgrade.lock"))?;
        eprintln!("Checking the existing Run host");
        if crate::pty_daemon::prepare_upgrade_main(data_dir) != 0 {
            return Err("The existing Run host could not be safely stopped".into());
        }
        // The endpoint can disappear just before the old process releases its
        // executable and ownership lease. Wait for the process, not a delay.
        let owner = crate::process_lock::exclusive(&data_dir.join("daemon-owner.lock"))?;
        eprintln!("Installing the matching helper");
        let stage = std::env::current_exe().map_err(|e| e.to_string())?;
        let temporary = destination.with_extension("installing");
        std::fs::copy(&stage, &temporary).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| e.to_string())?;
        }
        // Windows cannot replace a mapped executable. The old daemon has now
        // exited, but a short-lived relay may still have its image open.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            match std::fs::rename(&temporary, destination) {
                Ok(()) => break,
                Err(_) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(std::time::Duration::from_millis(50))
                }
                Err(e) => {
                    let _ = std::fs::remove_file(&temporary);
                    return Err(format!("Cannot replace the host binary: {e}"));
                }
            }
        }
        drop(owner);
        eprintln!("Starting the Run host");
        let status = Command::new(destination)
            .arg("ptyd")
            .arg("ensure")
            .arg("--data-dir")
            .arg(data_dir)
            .stdin(std::process::Stdio::null())
            .status()
            .map_err(|e| e.to_string())?;
        if !status.success() {
            return Err("The installed Run host could not start".into());
        }
        eprintln!("Run host ready");
        Ok(())
    })();
    match result {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("{error}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn the_app_copy_sent_to_a_mac_is_signed_with_the_hardened_runtime() {
        let cache = std::env::temp_dir().join(format!("klide-harden-{}", std::process::id()));
        let staged = hardened_copy(&cache, Path::new("/usr/bin/true")).expect("hardened copy");
        let shown = Command::new("/usr/bin/codesign").args(["-dv"]).arg(&staged).output().unwrap();
        assert!(String::from_utf8_lossy(&shown.stderr).contains("runtime"));
        assert!(Command::new(&staged).status().unwrap().success(), "still runs");
        let _ = std::fs::remove_dir_all(&cache);
    }

    #[test]
    fn a_chosen_binary_must_be_a_native_executable_of_this_host_source() {
        use crate::remote_platform::HostOs;
        let source = "0123456789abcdef0123456789abcdef01234567";
        let helper = [b"\x7fELF".as_slice(), b"...", source.as_bytes(), b"..."].concat();
        assert!(check_chosen_binary(&helper, HostOs::Linux, source).is_ok());
        // A private key or any other readable file is not an executable.
        let key = b"-----BEGIN OPENSSH PRIVATE KEY-----\n".to_vec();
        assert!(check_chosen_binary(&key, HostOs::Linux, source).unwrap_err().contains("not a native Linux executable"));
        // The right format for another OS is refused.
        assert!(check_chosen_binary(&helper, HostOs::Windows, source).is_err());
        // A Klide helper from another revision is refused.
        let other = [b"\x7fELF".as_slice(), b"0000000000000000000000000000000000000000"].concat();
        assert!(check_chosen_binary(&other, HostOs::Linux, source).unwrap_err().contains("not built from this app revision"));
        let mac = [b"\xcf\xfa\xed\xfe".as_slice(), source.as_bytes()].concat();
        assert!(check_chosen_binary(&mac, HostOs::Macos, source).is_ok());
    }

    /// A real executable built from this crate passes the check meant for it.
    #[test]
    fn this_build_passes_its_own_identity_check() {
        use crate::remote_platform::HostOs;
        let os = if cfg!(target_os = "macos") { HostOs::Macos } else if cfg!(windows) { HostOs::Windows } else { HostOs::Linux };
        let bytes = std::fs::read(std::env::current_exe().unwrap()).unwrap();
        check_chosen_binary(&bytes, os, env!("KLIDE_HOST_SOURCE")).unwrap();
    }

    #[test]
    fn a_chosen_binary_is_staged_as_a_private_copy_of_the_checked_bytes() {
        let root = std::env::temp_dir().join(format!("klide-chosen-{}-{}", std::process::id(), crate::pty_host::now_ms()));
        std::fs::create_dir_all(&root).unwrap();
        let target = crate::remote_platform::HostTarget {
            os: crate::remote_platform::HostOs::Linux,
            arch: crate::remote_platform::HostArch::X86_64,
        };
        let chosen = root.join("klide");
        let bytes = [b"\x7fELF".as_slice(), env!("KLIDE_HOST_SOURCE").as_bytes()].concat();
        std::fs::write(&chosen, &bytes).unwrap();
        let cache = root.join("cache");
        let staged = stage_chosen_binary(&cache, target, &chosen).unwrap();
        assert!(staged.starts_with(&cache));
        assert_eq!(std::fs::read(&staged).unwrap(), bytes);
        std::fs::write(&chosen, b"not a binary").unwrap();
        assert!(stage_chosen_binary(&cache, target, &chosen).is_err());
        assert!(stage_chosen_binary(&cache, target, &root).is_err());
        std::fs::remove_dir_all(&root).ok();
    }
    #[cfg(unix)]
    #[test]
    fn local_mac_helper_requires_matching_platform_architecture_and_identity() {
        use crate::remote_platform::{HostArch, HostOs, HostTarget};
        use std::os::unix::fs::PermissionsExt;
        let directory = std::env::temp_dir().join(format!("klide-local-helper-{}", crate::agent::transcripts::run_id()));
        std::fs::create_dir(&directory).unwrap();
        let executable = directory.join("klide");
        let expected = "0.7.0 3 exact-source";
        std::fs::write(&executable, format!("#!/bin/sh\n[ \"$1\" = ptyd ] && [ \"$2\" = version ] || exit 1\nprintf '%s\\n' '{expected}'\n")).unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let mac = HostTarget { os: HostOs::Macos, arch: HostArch::Aarch64 };
        assert_eq!(checked_local_artifact(mac, mac, &executable, expected), Some(executable.clone()));
        assert_eq!(checked_local_artifact(mac, mac, &executable, "0.7.0 3 other-source"), None);
        assert_eq!(checked_local_artifact(HostTarget { arch: HostArch::X86_64, ..mac }, mac, &executable, expected), None);
        let linux = HostTarget { os: HostOs::Linux, ..mac };
        assert_eq!(checked_local_artifact(linux, linux, &executable, expected), None);
        std::fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn scp_addresses_preserve_usernames_and_bracket_ipv6() {
        assert_eq!(scp_host("dev@100.64.0.2"), "dev@100.64.0.2");
        assert_eq!(scp_host("dev@fd7a:115c:a1e0::1"), "dev@[fd7a:115c:a1e0::1]");
        assert_eq!(scp_host("[::1]"), "[::1]");
        assert_eq!(scp_host("my-mini"), "my-mini");
    }
}
