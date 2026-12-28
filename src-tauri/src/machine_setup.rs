//! Fixed, interactive setup actions. SSH owns trust and authentication; no
//! credentials cross the IPC boundary or get copied from this Mac.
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SetupAction {
    Connect,
    Authorize,
    Prepare,
    /// As root on a fresh Linux server: a `klide` account, key-only SSH, a
    /// firewall, the secret wall's AppArmor profile and the git author.
    PrepareServer,
    /// `PrepareServer`, then joins the person's Tailscale network.
    PrepareServerPrivate,
    /// As root over the tailnet: shut the SSH port to the internet.
    ClosePublicSsh,
    SignIn,
    GitHub,
    Clone,
    /// Allow the secret wall where AppArmor restricts user namespaces.
    ProtectKeys,
    InstallClaude,
    InstallHermes,
    InstallOmp,
    InstallCopilot,
    InstallAntigravity,
    InstallCodex,
    SignInCodex,
    InstallOpencode,
    SignInOpencode,
    InstallVibe,
    SignInVibe,
}

// Fixed provider-specific commands only. Finish downloading before execution.
fn cli_installer(url: &str, run: &str, binary: &str) -> String {
    format!(r#"installer=$(mktemp)
trap 'rm -f "$installer"' EXIT HUP INT TERM
curl -fsSL --proto '=https' '{url}' -o "$installer"
{run}
{binary} --version"#)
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
const INSTALL_CODEX: &str = r#"set -eu
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) t=x86_64-unknown-linux-musl ;;
  Linux-aarch64) t=aarch64-unknown-linux-musl ;;
  Darwin-arm64) t=aarch64-apple-darwin ;;
  Darwin-x86_64) t=x86_64-apple-darwin ;;
  *) echo 'No Codex build for this machine.'; exit 1 ;;
esac
bin="$HOME/.local/bin"
mkdir -p "$bin"
d=$(mktemp -d "$bin/.codex-install.XXXXXXXX")
trap 'rm -rf "$d"' EXIT HUP INT TERM
release=https://github.com/openai/codex/releases
fetch() {
  curl --fail --silent --show-error --location "$release/$1/$2-$t.tar.gz" -o "$d/$2.tar.gz"
  tar -xOzf "$d/$2.tar.gz" "$2-$t" > "$d/$2"
  chmod 0755 "$d/$2"
}
fetch latest/download codex
# Pin the companion to the downloaded CLI even if latest changes mid-install.
version=$("$d/codex" --version)
version=${version#codex-cli }
case "$version" in ''|*[!0-9.]*) echo 'Unexpected Codex version.' >&2; exit 1 ;; esac
fetch "download/rust-v$version" codex-code-mode-host
"$d/codex-code-mode-host" --help >/dev/null
mv -f "$d/codex-code-mode-host" "$bin/codex-code-mode-host"
mv -f "$d/codex" "$bin/codex"
"$bin/codex" --version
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
        SetupAction::PrepareServer => prepare_server_script(os, &local_identity()?, false)?,
        SetupAction::PrepareServerPrivate => prepare_server_script(os, &local_identity()?, true)?,
        SetupAction::ClosePublicSsh => include_str!("../../scripts/remote-host/close-public-ssh.sh").into(),
        SetupAction::SignIn => "exec claude auth login".into(),
        SetupAction::ProtectKeys => include_str!("../../scripts/remote-host/protect-keys.sh").into(),
        SetupAction::InstallClaude => cli_installer("https://claude.ai/install.sh", r#"bash "$installer""#, "claude"),
        SetupAction::InstallOmp => cli_installer("https://raw.githubusercontent.com/can1357/oh-my-pi/main/scripts/install.sh", r#"sh "$installer" --binary"#, "omp"),
        SetupAction::InstallCopilot => cli_installer("https://gh.io/copilot-install", r#"PREFIX="$HOME/.local" bash "$installer""#, "copilot"),
        SetupAction::InstallAntigravity => cli_installer("https://antigravity.google/cli/install.sh", r#"bash "$installer""#, "agy"),
        SetupAction::InstallHermes => {
            let install = cli_installer("https://hermes-agent.nousresearch.com/install.sh",
                r#"bash "$installer" --non-interactive --skip-browser"#, "hermes");
            // Listing sessions is read-only. Let Hermes create its own schema on first use.
            format!(r#"{install}
db="${{HERMES_HOME:-$HOME/.hermes}}/state.db"
if ! test -e "$db"; then hermes sessions optimize; fi
test -s "$db""#)
        }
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
        SetupAction::PrepareServer | SetupAction::PrepareServerPrivate | SetupAction::ClosePublicSsh => return Err("Server preparation supports Ubuntu and Debian".into()),
        SetupAction::SignIn => "& claude auth login; exit $LASTEXITCODE".into(),
        SetupAction::ProtectKeys => return Err("Key sync is available on Linux and macOS machines".into()),
        SetupAction::InstallClaude => r#"$installer = Invoke-WebRequest -UseBasicParsing https://claude.ai/install.ps1
& ([scriptblock]::Create($installer.Content))
& claude --version
exit $LASTEXITCODE"#.into(),
        SetupAction::InstallOmp | SetupAction::InstallHermes | SetupAction::InstallAntigravity | SetupAction::InstallCopilot |
        SetupAction::InstallCodex | SetupAction::SignInCodex | SetupAction::InstallOpencode | SetupAction::SignInOpencode | SetupAction::InstallVibe | SetupAction::SignInVibe =>
            return Err("Install this CLI on a Linux or macOS machine".into()),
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

/// What a prepared server takes from this Mac: its public key and git author.
struct LocalIdentity {
    key: String,
    git_name: Option<String>,
    git_email: Option<String>,
}

fn local_identity() -> Result<LocalIdentity, String> {
    let home = crate::cli::home_dir_path().ok_or("Could not find your SSH directory")?;
    let key = ssh_key::local_public_key(&home.join(".ssh"))?;
    let global = |name: &str| {
        crate::git::cmd::git_in(&home)
            .ok()?
            .args(["config", "--global", "--get", name])
            .output()
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
            .filter(|value| !value.is_empty())
    };
    Ok(LocalIdentity { key, git_name: global("user.name"), git_email: global("user.email") })
}

fn prepare_server_script(os: crate::remote_platform::HostOs, identity: &LocalIdentity, private: bool) -> Result<String, String> {
    if os != crate::remote_platform::HostOs::Linux {
        return Err("Server preparation supports Ubuntu and Debian".into());
    }
    let quote = crate::delegate::shell_quote;
    let mut vars = format!("KLIDE_KEY={}\n", quote(&identity.key));
    if private {
        vars.push_str("KLIDE_TAILSCALE=1\n");
    }
    // A line break in a git value would end the assignment early.
    fn clean(value: &Option<String>) -> Option<&str> {
        value.as_deref().filter(|v| !v.contains(['\n', '\r', '\0']))
    }
    if let (Some(name), Some(email)) = (clean(&identity.git_name), clean(&identity.git_email)) {
        vars.push_str(&format!("KLIDE_GIT_NAME={}\nKLIDE_GIT_EMAIL={}\n", quote(name), quote(email)));
    }
    Ok(format!("{vars}{}", include_str!("../../scripts/remote-host/prepare-server.sh")))
}

/// Closing public SSH signs in as root (by key; passwords are off by then),
/// and only to a Tailscale address — never the public one it is about to shut.
fn root_over_tailnet(ssh_host: &str) -> Result<String, String> {
    let address = ssh_host.rsplit_once('@').map_or(ssh_host, |(_, address)| address);
    if !crate::machine_discovery::tailscale::is_tailnet_ip(address) {
        return Err("Reconnect over Tailscale before closing public SSH".into());
    }
    Ok(format!("root@{address}"))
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
    expected_host: Option<String>,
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
        if expected_host.as_deref().is_some_and(|host| host != machine.ssh_host) {
            return Err("The destination changed. Request the move again.".into());
        }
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
            let os = crate::machine_connection::target(&machine.ssh_host)?.os;
            os.command(&script(&action, &machine, workspace_root.as_deref(), os)?)
        };
        let mut command = CommandBuilder::new("ssh");
        let ssh_host = if matches!(action, SetupAction::ClosePublicSsh) { root_over_tailnet(&machine.ssh_host)? } else { machine.ssh_host.clone() };
        command.args(crate::machine_connection::ssh_args(crate::machine_connection::Mode::Setup, &ssh_host, &remote));
        command.env("TERM", "xterm-256color");
        crate::pty::spawn_machine_setup(app.clone(), &state, terminal_id, command, rows, cols)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn move_installers_are_scoped_to_the_requested_cli() {
        use crate::remote_platform::HostOs;
        let machine = crate::machines::Machine { id: "mini".into(), label: None, ssh_host: "dev@machine".into(), checkouts: Default::default(), inference: None, sync_keys: false, github_bot: false, helper_sha256: None, synced_fingerprints: None, endpoints: Default::default() };
        for (name, binary) in [
            ("installClaude", "claude"), ("installOmp", "omp"), ("installCopilot", "copilot"),
            ("installHermes", "hermes"), ("installAntigravity", "agy"), ("installCodex", "codex"),
            ("installOpencode", "opencode"), ("installVibe", "vibe"),
        ] {
            let action: SetupAction = serde_json::from_value(serde_json::json!(name)).unwrap();
            let body = script(&action, &machine, None, HostOs::Linux).unwrap();
            assert!(body.contains(binary) && !body.contains("sudo") && !body.contains("auth login"));
            assert!(std::process::Command::new("sh").args(["-n", "-c", &body]).status().unwrap().success());
            assert_eq!(script(&action, &machine, None, HostOs::Windows).is_ok(), binary == "claude");
            if binary == "hermes" {
                assert!(body.contains("--non-interactive --skip-browser"));
                assert!(body.contains(r#"if ! test -e "$db"; then hermes sessions optimize; fi"#));
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn codex_installs_a_matching_tool_host_and_preserves_existing_cli_on_download_failure() {
        let home = std::env::temp_dir().join(crate::agent::transcripts::run_id());
        let bin = home.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let cli = bin.join("codex");
        std::fs::write(&cli, "previous").unwrap();
        let companion = bin.join("codex-code-mode-host");
        std::fs::write(&companion, "previous host").unwrap();
        let run = |fail: bool| {
            let fixture = r#"uname() { case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac; }
curl() {
  case "$5" in
    */latest/download/codex-x86_64-unknown-linux-musl.tar.gz) name=codex ;;
    */download/rust-v0.172.0/codex-code-mode-host-x86_64-unknown-linux-musl.tar.gz)
      [ "$FAIL" = no ] || return 22
      name=codex-code-mode-host ;;
    *) exit 99 ;;
  esac
  printf '%s\n' '#!/bin/sh' 'echo codex-cli 0.172.0' > "$HOME/$name-$t"
  tar -czf "$7" -C "$HOME" "$name-$t"
}
"#;
            std::process::Command::new("sh")
                .args(["-c", &format!("{fixture}{INSTALL_CODEX}")])
                .env("HOME", &home)
                .env("FAIL", if fail { "yes" } else { "no" })
                .output().unwrap()
        };
        assert_eq!(run(true).status.code(), Some(22));
        assert_eq!(std::fs::read_to_string(&cli).unwrap(), "previous");
        assert_eq!(std::fs::read_to_string(&companion).unwrap(), "previous host");
        let ok = run(false);
        assert!(ok.status.success(), "{}", String::from_utf8_lossy(&ok.stderr));
        assert_ne!(std::fs::read_to_string(companion).unwrap(), "previous host");
        assert_ne!(std::fs::read_to_string(cli).unwrap(), "previous");
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn personal_github_login_is_never_started_on_a_shared_remote_account() {
        let machine = crate::machines::Machine { id: "mini".into(), label: None, ssh_host: "dev@machine".into(), checkouts: Default::default(), inference: None, sync_keys: false, github_bot: false, helper_sha256: None, synced_fingerprints: None, endpoints: Default::default() };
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
            checkouts: Default::default(), inference: None, sync_keys: false, github_bot: false, helper_sha256: None, synced_fingerprints: None, endpoints: Default::default(),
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
    fn preparing_a_server_carries_only_the_public_key_and_a_one_line_git_author() {
        let identity = LocalIdentity {
            key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA".into(),
            git_name: Some("Ada O'Neil".into()),
            git_email: Some("ada@example.com".into()),
        };
        let linux = prepare_server_script(crate::remote_platform::HostOs::Linux, &identity, false).unwrap();
        assert!(!linux.contains("\nKLIDE_TAILSCALE=1\n"));
        assert!(prepare_server_script(crate::remote_platform::HostOs::Linux, &identity, true).unwrap().contains("\nKLIDE_TAILSCALE=1\n"));
        assert!(linux.starts_with("KLIDE_KEY='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA'\n"));
        assert!(linux.contains("KLIDE_GIT_NAME='Ada O'\\''Neil'\n"));
        assert!(linux.contains("PermitRootLogin prohibit-password"));
        let split = LocalIdentity { git_name: Some("Ada\nrm -rf /".into()), ..identity };
        assert!(!prepare_server_script(crate::remote_platform::HostOs::Linux, &split, false).unwrap().contains("KLIDE_GIT_NAME="));
        for os in [crate::remote_platform::HostOs::Macos, crate::remote_platform::HostOs::Windows] {
            assert!(prepare_server_script(os, &split, true).is_err());
        }
    }

    #[test]
    fn public_ssh_is_closed_only_from_a_tailscale_address() {
        assert_eq!(root_over_tailnet("klide@100.110.60.12").unwrap(), "root@100.110.60.12");
        assert_eq!(root_over_tailnet("klide@fd7a:115c:a1e0::1").unwrap(), "root@fd7a:115c:a1e0::1");
        for host in ["klide@203.0.113.24", "klide@100.200.0.1", "klide-vps", "klide@10.0.0.2"] {
            assert!(root_over_tailnet(host).is_err(), "{host}");
        }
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
