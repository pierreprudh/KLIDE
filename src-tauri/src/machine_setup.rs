//! Fixed machine setup actions. SSH owns trust and authentication; the
//! OpenCode credential copy sends the selected key over SSH stdin.
use portable_pty::CommandBuilder;
use serde::Deserialize;
mod ssh_key;

// Closing setup must terminate SSH even while its PTY reader is still open.
// This registry belongs only to setup, never to detached remote Runs.
static PROCESSES: std::sync::LazyLock<
    std::sync::Mutex<
        std::collections::HashMap<String, Box<dyn portable_pty::ChildKiller + Send + Sync>>,
    >,
> = std::sync::LazyLock::new(Default::default);

pub(crate) fn track(id: &str, killer: Box<dyn portable_pty::ChildKiller + Send + Sync>) {
    PROCESSES.lock().unwrap().insert(id.to_string(), killer);
}
pub(crate) fn finished(id: &str) {
    PROCESSES.lock().unwrap().remove(id);
}

fn cancel(id: &str) -> Result<(), String> {
    if let Some(mut child) = PROCESSES
        .lock()
        .map_err(|_| "Setup process state unavailable")?
        .remove(id)
    {
        child.kill().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn machine_setup_close(app: tauri::AppHandle, id: String) -> Result<(), String> {
    crate::blocking::run(move || {
        use tauri::Manager;
        cancel(&id)?;
        app.state::<crate::pty::PtyState>()
            .shells
            .lock()
            .map_err(|_| "Terminal state unavailable")?
            .remove(&id);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn machine_copy_opencode_go(id: String) -> Result<(), String> {
    crate::blocking::run(move || {
        let machine = crate::machines::get(&id).ok_or("Machine is no longer configured")?;
        crate::machines::validate_machine(&machine)?;
        let key = crate::delegate::opencode::saved_go_key()?;
        let target = crate::machine_install::detect_target(&machine.ssh_host)?;
        if target.os == crate::remote_platform::HostOs::Windows {
            return Err("Copying an OpenCode Go credential requires a Linux or macOS machine.".into());
        }

        let script = format!(
            "export PATH=\"$HOME/.local/bin:$HOME/.opencode/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"\n\
             if ! command -v python3 >/dev/null 2>&1; then echo PYTHON_MISSING; exit 0; fi\n\
             case $(opencode --version </dev/null 2>/dev/null) in\n\
               1.*) exec python3 -I -c {} ;;\n\
               *) echo UNSUPPORTED_OPENCODE ;;\n\
             esac",
            crate::delegate::shell_quote(include_str!("../../scripts/remote-host/copy-opencode-go.py"))
        );
        let output = crate::machine_install::ssh_input(&machine.ssh_host, &script, key.into_bytes())
            .map_err(|_| "Could not copy the OpenCode Go key. Check SSH connectivity and retry.")?;
        match String::from_utf8_lossy(&output.stdout).lines().last() {
            Some("COPIED") => Ok(()),
            Some("PYTHON_MISSING") =>
                Err("Install Python 3 on the remote machine or use OpenCode Sign in.".into()),
            Some("UNSUPPORTED_OPENCODE") =>
                Err("Copying requires OpenCode 1 on the remote machine. Use Sign in for other versions.".into()),
            _ => Err("Could not save the key in OpenCode's remote credential store. Check its permissions or use Sign in.".into()),
        }
    }).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SetupAction {
    Connect,
    Authorize,
    Prepare,
    SignIn,
    GitHub,
    Clone,
    /// Allow the secret wall where AppArmor restricts user namespaces.
    ProtectKeys,
    InstallCodex,
    SignInCodex,
    InstallOpencode,
    SignInOpencode,
    InstallVibe,
    SignInVibe,
}

const INSTALL_VIBE: &str = r#"installer=$(mktemp)
trap 'rm -f "$installer"' EXIT HUP INT TERM
curl --fail --silent --show-error --location https://mistral.ai/vibe/install.sh -o "$installer"
bash "$installer"
vibe --version
printf '\nVibe installed. Sign in next.\n'"#;

/// The uv install owns its Python and auth libraries. The sign-in helper
/// displays the browser URL instead of opening a browser on the SSH machine.
pub(crate) fn vibe_login_script(status: bool) -> String {
    format!(
        "vibe_python=\"$(uv tool dir 2>/dev/null)/mistral-vibe/bin/python\"\nif [ ! -x \"$vibe_python\" ]; then {} ; fi\n\"$vibe_python\" - {} <<'KLIDE_VIBE_LOGIN'\n{}\nKLIDE_VIBE_LOGIN\n",
        if status { "exit 0" } else { "echo 'Reinstall Vibe using Install before signing in.' >&2; exit 1" },
        if status { "--status" } else { "" },
        include_str!("../../scripts/remote-host/vibe-login.py")
    )
}

/// Codex's own release binary for this machine — no Node, no sudo — into
/// `~/.local/bin`, where the host finds it (`Codex::install_paths`).
const INSTALL_CODEX: &str = r#"case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) t=x86_64-unknown-linux-musl ;;
  Linux-aarch64) t=aarch64-unknown-linux-musl ;;
  Darwin-arm64) t=aarch64-apple-darwin ;;
  Darwin-x86_64) t=x86_64-apple-darwin ;;
  *) echo 'No Codex build for this machine.'; exit 1 ;;
esac
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT HUP INT TERM
curl --fail --silent --show-error --location "https://github.com/openai/codex/releases/latest/download/codex-$t.tar.gz" | tar -xz -C "$d"
mkdir -p "$HOME/.local/bin"
install -m 0755 "$d/codex-$t" "$HOME/.local/bin/codex"
codex --version
printf '\nCodex installed. Sign in next, or route it to one of your synced API keys.\n'"#;

/// OpenCode's own installer, into `~/.opencode/bin` (`OpenCode::install_paths`).
const INSTALL_OPENCODE: &str = r#"installer=$(mktemp)
trap 'rm -f "$installer"' EXIT HUP INT TERM
curl --fail --silent --show-error --location https://opencode.ai/install -o "$installer"
bash "$installer" --no-modify-path
opencode --version
printf '\nOpenCode installed. Sign in next, or route it to one of your synced API keys.\n'"#;

fn script(
    action: &SetupAction,
    machine: &crate::machines::Machine,
    root: Option<&str>,
    os: crate::remote_platform::HostOs,
) -> Result<String, String> {
    if os == crate::remote_platform::HostOs::Windows {
        return windows_script(action, machine, root);
    }
    let body = match action {
        SetupAction::Connect => "echo SSH connected".into(),
        SetupAction::Authorize => return Err("SSH authorization must use a local public key".into()),
        SetupAction::Prepare => include_str!("../../scripts/remote-host/prepare-machine.sh").into(),
        SetupAction::SignIn => "exec claude auth login".into(),
        SetupAction::ProtectKeys => include_str!("../../scripts/remote-host/protect-keys.sh").into(),
        SetupAction::InstallCodex => INSTALL_CODEX.into(),
        // Device code: a browser on this Mac, nothing listening on the machine.
        SetupAction::SignInCodex => "exec codex login --device-auth".into(),
        SetupAction::InstallOpencode => INSTALL_OPENCODE.into(),
        SetupAction::SignInOpencode => "exec opencode auth login".into(),
        SetupAction::InstallVibe => INSTALL_VIBE.into(),
        SetupAction::SignInVibe => vibe_login_script(false),
        SetupAction::GitHub => return Err("Open a project and connect repository-only access in the GitHub step. Personal GitHub login is not stored on remote machines.".into()),
        SetupAction::Clone => {
            let root = root.ok_or("Open a local project before cloning it remotely")?;
            if crate::machine_repository::github_origin(root) {
                return crate::machine_repository::clone_script(root, &machine.remote_checkout(root), os);
            }
            let repo = crate::machines::origin_repo(root).ok_or(
                "This project has no origin remote. Choose an existing remote checkout instead.",
            )?;
            safe_origin(&repo)?;
            let destination = crate::machines::remote_path_word(&machine.remote_checkout(root));
            format!("destination={destination}\nif test -e \"$destination\"; then echo 'The destination already exists. Choose it as an existing checkout, or use a different folder.'; exit 1; fi\nmkdir -p -- \"$(dirname -- \"$destination\")\"\ngit clone -- {} \"$destination\"", crate::delegate::shell_quote(&repo))
        }
    };
    Ok(format!(
        "export PATH=\"$HOME/.local/bin:$HOME/.opencode/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"\nset -e\n{body}"
    ))
}

fn windows_script(
    action: &SetupAction,
    machine: &crate::machines::Machine,
    root: Option<&str>,
) -> Result<String, String> {
    use crate::remote_platform::{ps_path, ps_quote, WINDOWS_PATH};
    let body=match action {
        SetupAction::Connect => "Write-Output 'SSH connected'".into(),
        SetupAction::Authorize => return Err("Use an existing authorized SSH key for Windows machines".into()),
        SetupAction::Prepare => include_str!("../../scripts/remote-host/prepare-machine.ps1").into(),
        SetupAction::SignIn => "& claude auth login; exit $LASTEXITCODE".into(),
        SetupAction::ProtectKeys => return Err("Key sync is available on Linux and macOS machines".into()),
        SetupAction::InstallCodex | SetupAction::SignInCodex | SetupAction::InstallOpencode | SetupAction::SignInOpencode | SetupAction::InstallVibe | SetupAction::SignInVibe =>
            return Err("Codex, OpenCode and Vibe run on Linux and macOS machines for now".into()),
        SetupAction::GitHub => return Err("Open a project and connect repository-only access in the GitHub step. Personal GitHub login is not stored on remote machines.".into()),
        SetupAction::Clone => {
            let root=root.ok_or("Open a local project before cloning it remotely")?;
            if crate::machine_repository::github_origin(root) { return crate::machine_repository::clone_script(root,&machine.remote_checkout(root),crate::remote_platform::HostOs::Windows).map(|body| format!("$ErrorActionPreference='Stop'; {} {body}",crate::remote_platform::WINDOWS_PATH)); }
            let repo=crate::machines::origin_repo(root).ok_or("This project has no origin remote. Choose an existing remote checkout instead.")?;
            safe_origin(&repo)?;
            format!("$destination={}; if (Test-Path -LiteralPath $destination) {{ throw 'The destination already exists. Choose an existing checkout or a different folder.' }}; New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null; & git clone -- {} $destination; exit $LASTEXITCODE",ps_path(&machine.remote_checkout(root)),ps_quote(&repo))
        }
    };
    Ok(format!(
        "$ErrorActionPreference='Stop'; {WINDOWS_PATH} {body}"
    ))
}

fn safe_origin(repo: &str) -> Result<(), String> {
    // Only network remotes. In particular, do not copy embedded HTTP credentials
    // or permit Git's ext transport to execute a local command on the server.
    let valid = if repo.starts_with("https://") || repo.starts_with("ssh://") {
        reqwest::Url::parse(repo).ok().is_some_and(|url| {
            url.host_str().is_some()
                && url.password().is_none()
                && (url.scheme() == "ssh" || url.username().is_empty())
                && url.query().is_none()
                && url.fragment().is_none()
        })
    } else {
        repo.split_once(':').is_some_and(|(host, path)| {
            host.contains('@')
                && !host.starts_with('-')
                && host
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "@._-".contains(c))
                && !path.is_empty()
        })
    };
    if !valid || repo.contains(['\n', '\r', '\0']) {
        return Err("Use an HTTPS or SSH origin without embedded passwords or tokens.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn machine_setup_spawn(
    app: tauri::AppHandle,
    id: String,
    terminal_id: String,
    action: SetupAction,
    workspace_root: Option<String>,
    rows: u16,
    cols: u16,
    target: Option<crate::remote_platform::HostTarget>,
) -> Result<(), String> {
    crate::blocking::run(move || {
        use tauri::Manager;
        let state = app.state::<crate::pty::PtyState>();
        let machine = crate::machines::get(&id).ok_or("Machine is no longer configured")?;
        crate::machines::validate_machine(&machine)?;
        let remote = if matches!(action, SetupAction::Connect) {
            // Trust/authentication must happen before any batch-mode probe.
            "echo SSH connected".to_string()
        } else if matches!(action, SetupAction::Authorize) {
            let os = target.map(|target| target.os).unwrap_or_default();
            if os == crate::remote_platform::HostOs::Windows {
                return Err("Use an existing authorized SSH key for Windows machines".into());
            }
            let home = crate::cli::home_dir_path().ok_or("Could not find your SSH directory")?;
            let key = ssh_key::local_public_key(&home.join(".ssh"))?;
            os.command(&ssh_key::authorization_script(&key)?)
        } else {
            let os = crate::machine_install::detect_target(&machine.ssh_host)?.os;
            os.command(&script(&action, &machine, workspace_root.as_deref(), os)?)
        };
        let mut command = CommandBuilder::new("ssh");
        command.args([
            "-tt",
            "-o",
            "StrictHostKeyChecking=ask",
            "-o",
            "AddKeysToAgent=yes",
            "-o",
            "ConnectTimeout=10",
            "--",
            &machine.ssh_host,
            &remote,
        ]);
        command.env("TERM", "xterm-256color");
        crate::pty::spawn_machine_setup(app.clone(), &state, terminal_id, command, rows, cols)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn personal_github_login_is_never_started_on_a_shared_remote_account() {
        let machine = crate::machines::Machine { id: "mini".into(), label: None, ssh_host: "dev@machine".into(), checkouts: Default::default(), inference: None, sync_keys: false, github_bot: false };
        for os in [crate::remote_platform::HostOs::Macos, crate::remote_platform::HostOs::Linux, crate::remote_platform::HostOs::Windows] {
            assert!(script(&SetupAction::GitHub, &machine, None, os).unwrap_err().contains("repository-only"));
        }
    }
    #[cfg(unix)]
    #[test]
    fn closing_setup_terminates_its_process_without_closing_other_sessions() {
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        track(
            "test-setup-cancel",
            portable_pty::ChildKiller::clone_killer(&child),
        );
        cancel("unrelated-session").unwrap();
        assert!(child.try_wait().unwrap().is_none());
        cancel("test-setup-cancel").unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while child.try_wait().unwrap().is_none() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let exited = child.try_wait().unwrap().is_some();
        if !exited {
            let _ = child.kill();
        }
        let _ = child.wait();
        assert!(
            exited,
            "setup SSH process must terminate when its terminal closes"
        );
        cancel("test-setup-cancel").unwrap(); // idempotent cleanup
    }

    #[test]
    fn setup_commands_use_the_native_windows_shell_and_remote_login() {
        let machine = crate::machines::Machine {
            id: "mini".into(),
            label: None,
            ssh_host: "dev@machine".into(),
            checkouts: Default::default(), inference: None, sync_keys: false, github_bot: false,
        };
        let login = script(
            &SetupAction::SignIn,
            &machine,
            None,
            crate::remote_platform::HostOs::Windows,
        )
        .unwrap();
        assert!(login.contains("& claude auth login; exit $LASTEXITCODE"));
        assert!(!login.contains("export PATH"));
        let install = script(
            &SetupAction::Prepare,
            &machine,
            None,
            crate::remote_platform::HostOs::Windows,
        )
        .unwrap();
        assert!(install.contains("https://claude.ai/install.ps1"));
        assert!(install.contains("Git.Git"));
        let mac = script(
            &SetupAction::Prepare,
            &machine,
            None,
            crate::remote_platform::HostOs::Macos,
        )
        .unwrap();
        assert!(mac.contains("Darwin)"));
        assert!(!mac.contains("requires x86_64 Linux"));
    }

    #[test]
    fn cloning_rejects_credentials_and_executable_transports() {
        for url in [
            "https://user:secret@github.com/a/b",
            "ext::sh evil",
            "/tmp/repo",
            "file:///tmp/repo",
            "https://github.com/a?token=x",
            "ssh://user:secret@github.com/a/b",
            "git@host -oProxyCommand=evil:repo",
            "git@github.com:repo\nexit",
        ] {
            assert!(safe_origin(url).is_err(), "{url}");
        }
        for url in [
            "https://github.com/a/b.git",
            "git@github.com:a/b.git",
            "ssh://git@github.com/a/b.git",
            "ssh://git@example.com:2222/a/b.git",
        ] {
            assert!(safe_origin(url).is_ok(), "{url}");
        }
    }
}
