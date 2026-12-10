# Remote host setup

How to set up a machine Klide can run agents on. This prepares the machine
only. In Klide, Settings › Machines installs the matching native Run host
over SSH; the machine picker starts a streaming task that can survive the
Mac disconnecting. See `docs/REMOTE_MACHINES.md` for setup, verification and
remaining live acceptance.

The server runs the agent, keeps its own logins, and stays on. Your Mac only
connects to it over SSH, through Tailscale (a private network between your
devices), so the server never exposes SSH to the internet.

For an existing SSH machine, use **Settings › Machines › Add machine**:
enter its address, continue through connection and installation, sign in to
Claude on the machine, and choose or clone the remote project. You can save
the setup while the machine is off. Same-architecture Macs can use the app's
own matching executable; other targets download a checksum-verified helper.
Neither path needs GitHub CLI on the client Mac. Preparation supports Ubuntu
24.04+ / Debian 13+ x86_64 or ARM64, macOS on Apple silicon or Intel, and native Windows
x86_64 over OpenSSH. Windows uses PowerShell and Git for Windows, without WSL.
Unattended connections use SSH keys. See the native target details in
[Remote machines](../../docs/REMOTE_MACHINES.md).

A server you just bought needs nothing done by hand: connect as `root` with the
provider's password, and Klide's **Prepare this server** step
(`prepare-server.sh`) makes the `klide` account, key-only SSH, the firewall
and the key protection before it continues as `klide`.

The scripts below are an optional Linux provisioning path for creating a new server.

Provisioning files:

| File | What it does | Where it runs |
|---|---|---|
| `cloud-init.yaml` | Creates your user with your key at first boot | Pasted into the provider when you create the server |
| `bootstrap.sh` | Updates, locks down, installs git, `gh`, Node, Claude Code, Tailscale | Once on the server, over SSH |
| `bootstrap.sh --tailscale-only` | Closes public SSH once Tailscale works | Once, at the end |

The same steps rebuild the server from scratch at any time.

## 1. On the Mac, once

1. Make a key used only for this server:

   ```bash
   ssh-keygen -t ed25519 -C "mac → klide-box" -f ~/.ssh/klide_box
   ```

2. Install Tailscale on the Mac (<https://tailscale.com/download>) and sign in.
3. Fill your key into the first-boot file:

   ```bash
   cd ~/Documents/Private/KIDE
   sed "s|__SSH_PUBLIC_KEY__|$(cat ~/.ssh/klide_box.pub)|" \
     scripts/remote-host/cloud-init.yaml > ~/Desktop/klide-box-user-data.yaml
   ```

## 2. Create the server

Any provider that takes "cloud config" or "user data" works. Hetzner Cloud is
cheap and has EU data centers; DigitalOcean, OVH and Scaleway work the same way.

| Setting | Choose |
|---|---|
| Image | Ubuntu 24.04 |
| Size | 2 vCPU and 4 GB RAM or more (8 GB if it will build Rust projects) |
| Location | The one nearest you |
| SSH key | Add `~/.ssh/klide_box.pub` if the provider asks |
| Cloud config / user data | Paste the contents of `~/Desktop/klide-box-user-data.yaml` |
| Name | `klide-box` |

Note the server's public IP address.

## 3. Connect and bootstrap

Add this to `~/.ssh/config` on the Mac (create the file if needed):

```
Host klide-box
  HostName <the server's public IP>
  User pierre
  IdentityFile ~/.ssh/klide_box
  IdentitiesOnly yes
  ServerAliveInterval 30
```

Then:

```bash
cd ~/Documents/Private/KIDE
scp scripts/remote-host/bootstrap.sh klide-box:~
ssh -t klide-box 'bash ~/bootstrap.sh'
```

It ends by listing the logins left to do: Tailscale, `gh`, git identity,
Claude Code. Do them in an `ssh klide-box` session, then `sudo reboot`.

## 4. Close public SSH

1. In `~/.ssh/config`, change `HostName <public IP>` to `HostName klide-box`
   (its Tailscale name).
2. Check that `ssh klide-box` still gets in, now through Tailscale.
3. Close the public door:

   ```bash
   ssh -t klide-box 'bash ~/bootstrap.sh --tailscale-only'
   ```

   It refuses unless you are connected through Tailscale, so it can't lock you
   out. If you ever lose Tailscale, the provider's web console still reaches
   the server.

## 5. Check it works

```bash
ssh klide-box 'cd ~/code && gh repo clone pierreprudh/<some-repo> && ls'
ssh -t klide-box 'cd ~/code/<some-repo> && claude'
```

Then the survival test, which is the thing Klide will automate:

```bash
ssh -t klide-box 'tmux new -s test'      # inside: start claude, give it a task
# close the terminal window mid-task, wait a minute, then:
ssh -t klide-box 'tmux attach -t test'   # the work kept going
```

## A PC at home instead

Install Ubuntu Server 24.04 from a USB stick (server name `klide-box`, user
`pierre`, tick **Install OpenSSH server**), then from the Mac:

```bash
ssh-copy-id -i ~/.ssh/klide_box.pub pierre@<its IP>
scp scripts/remote-host/bootstrap.sh pierre@<its IP>:~
ssh -t pierre@<its IP> 'bash ~/bootstrap.sh --home'
```

`--home` adds `klide-box.local` naming on your network. Steps 4 and 5 are the same.
