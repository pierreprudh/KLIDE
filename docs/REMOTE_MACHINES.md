# Remote machines

Design note, started 2026-11-03, updated 2026-11-18. Native remote
conversations now launch through the SSH Run host, stream into Klide, replay
missed activity and reconnect after a network interruption. The implementation
has controlled-process and browser acceptance; live Linux acceptance on
`klide-box` remains pending because SSH timed out. Terms in **bold** are defined
in `CONTEXT.md`.

## Use it

1. Enable SSH on the destination and connect it to your network or VPN.
   On a Mac mini, enable **System Settings › General › Sharing › Remote
   Login**. On Windows, enable the native **OpenSSH Server** capability and
   service ([Microsoft setup](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_install_firstuse)).
   Use an SSH alias for custom keys and ports.
2. In Focus, open **Where it runs › + Add a machine**. Choose Tailscale,
   another VPN or Direct SSH, then choose a device or enter `user@hostname`.
   Klide shows a fingerprint confirmation and password or key-passphrase field when needed.
   Background connections need an unlocked key or SSH agent.
   Use the destination account's username, which can differ from this Mac's.
   Enter it in **Remote username**, beside **SSH host**. IP addresses cannot
   continue with an empty username; configured SSH aliases can use their own
   account. Pasting `user@hostname` fills both fields.
   If connection fails, edit **SSH host** in the same setup view and retry.
   A Mac's Remote Login must allow that account; a reachable Tailscale device
   does not establish SSH access. The popup keeps a fixed frame, with longer
   device lists split into pages instead of a scrolling setup window.
   For a Mac or Linux machine that has not authorized this Mac, choose
   **Enable background access** and enter the remote account's password in
   the password field. Klide authorizes an existing default public SSH
   key, or creates an Ed25519 identity when none exists, without replacing
   existing keys or remote access. It then reconnects; unlock an encrypted
   key if asked. Private keys stay on this Mac; SSH handles the password
   without Klide storing it.
   **A new server from any provider:** connect as `root` with the password
   the provider sent and choose **Enable background access**. On Ubuntu or
   Debian, the next step is **Prepare this server**
   (`scripts/remote-host/prepare-server.sh`): Klide uses root this once to
   create a `klide` account without sudo, authorize this Mac's key on both
   accounts, turn off password sign-in (`sshd_config.d/00-klide.conf`, which
   wins over cloud-init's file), enable `ufw` for the SSH port, install Git,
   GitHub CLI and WebKitGTK, turn on unattended security updates, add the secret wall's AppArmor profile, let `klide`'s services run with
   nobody signed in (`loginctl enable-linger`, for scheduled runs) and set
   the git author from this Mac. It then switches the machine to
   `klide@<address>` and continues. Safe to run again.
   When this Mac runs Tailscale, **Keep it private** (on by default) also
   joins the server to that network: `tailscale up --ssh=false` prints a
   login.tailscale.com link the dialog opens as **Approve in Tailscale**, and
   the script reports `KLIDE_TAILNET_IP`. Klide switches to `klide@<tailnet
   IP>` and connects; only if that works does it run
   `close-public-ssh.sh` as root over the tailnet (Rust refuses a non-tailnet
   address, the script refuses a session that didn't arrive on a Tailscale
   IP), which allows SSH (only SSH) on `tailscale0` and deletes the public SSH rule. If the
   tailnet connection fails, the machine returns to its public key-only
   address and public SSH stays open. Plain sshd over the tailnet, not
   Tailscale SSH, so there is no periodic re-approval.
3. Continue through **Install**, **Sign in** and **Project**. Klide detects
   the destination OS and processor, then copies the matching helper with SFTP.
   A Mac destination with the same processor can use this app's own executable
   after checking its exact version, protocol and source identity. Other
   targets download a checksum-verified helper from `host-<source>` releases,
   named after the trees the helper is built from
   (`scripts/remote-host/source-paths`), so a frontend or docs change reuses
   the last published helper.
   No GitHub CLI is needed on the Mac for helper installation. Advanced setup accepts a matching
   downloaded binary, picked in a native file dialog that Rust opens (the
   webview never supplies the path); Klide sends it only when it is a native
   executable for that machine's OS carrying this revision's host source. The helper checks the exact package/protocol/source
   signature and refuses to replace a host with active work. Once installed,
   a helper is reused across desktop rebuilds with the same package version
   and wire protocol; a different source commit alone does not require an update.
4. Sign in to Claude Code on the destination and choose or clone its Git
   checkout. Claude login remains on that machine. Local unsaved files are not
   automatically copied. Settings › Machines manages saved machines.
   **Browse folders** opens the destination's folders over SSH, with Home,
   Up and New folder. For cloning, choose a parent such as Documents;
   **Clone project here** creates a subfolder named after the repository and
   previews its full destination. Selecting that named project folder directly
   reuses it rather than nesting another copy. Existing nonempty destinations
   are refused by Git; their contents are kept. **Use this folder** still selects
   an existing checkout directly.
   Repository-only access keeps Git restricted: the guard accepts only Klide's
   exact managed SSH command and an empty credential-helper reset. These settings
   do not grant folder trust; arbitrary commands, filters and hooks remain blocked
   until the person trusts the folder explicitly.
   For private GitHub repos, **Repository access** registers a deploy key using
   this Mac's GitHub account (repository admin access required). Personal
   GitHub credentials are not copied or signed in on the remote machine.
   Read-only access is the default; pushing requires an explicit choice.
   Disconnect any earlier personal `gh` login using the named account action
   in that step. Git author identity and the SSH command are saved with
   `git config --local` in the chosen checkout. Other people sharing that OS
   account can use the repo key, but it grants no access to other repositories
   or personal GitHub API operations. Public repositories can clone anonymously.
5. Select the machine above the Focus composer and launch a Claude Code
   task. Quit Klide or turn off the Mac, leaving the remote machine on.
   Reopen the conversation to replay missed output and resume live
   streaming. Approvals, questions and Stop route back to its owning host.
6. **Remote changes** reads the task worktree's diff, including its commits.
   Local rollback and artifact actions do not operate on remote paths.
   Remote Merge/Discard and opening individual artifacts remain follow-ups.

You can save setup while the machine is off. Choose its system under
**Machine system**, then **Prepare setup files on this Mac** to cache the
correct helper. Once it is reachable, installation detects the actual system
again rather than trusting that offline selection.

### Continue from a second computer

Connect the second computer to the same SSH account in **Settings → Machines**.
Open the same project and select its remote checkout. Klide can also match
the project by its GitHub origin when there is no explicit mapping.

In Focus, choose **Where it runs → Open remote conversation…**, select
the machine, and search by title. Opening a conversation reads its history
and follows live output. It leaves the checkout and agent session on the
remote host. Only sending a message starts a new turn.

If the host predates conversation discovery, choose **Update and retry**
when it is idle. Klide checks the conversation list again after installation.
If the published helper still lacks this feature, open machine settings and
choose a compatible newer build. An empty list means the host supports
discovery but has no matching conversations for this project.

### Native host targets

| Destination | Helper | Preparation |
|---|---|---|
| Linux x86_64 | `klide-linux-x86_64` | Ubuntu 24.04+ / Debian 13+ packages, including WebKitGTK 4.1 |
| Linux ARM64 | `klide-linux-aarch64` | Same Linux setup |
| macOS Apple silicon | `klide-macos-aarch64` | Git from Apple Command Line Tools; optional GitHub CLI via existing Homebrew |
| macOS Intel | `klide-macos-x86_64` | Same macOS setup |
| Native Windows x86_64 | `klide-windows-x86_64.exe` | OpenSSH Server; PowerShell setup; Git and GitHub CLI via winget when available |

Windows uses native Claude Code and Git, without WSL. Windows ARM64 helpers
are not published yet. Claude installation follows the official
[platform installers](https://code.claude.com/docs/en/setup). If winget or Apple
Command Line Tools are unavailable in an SSH session, setup explains what to
install on the destination before retrying.

Unix hosts use private domain sockets. Windows uses native filesystem sockets
and a token under directories restricted to the current Windows identity. No
TCP port is exposed for local host IPC. The
host requests OpenSSH job breakaway and disconnects all inherited stdio. An
older server that refuses breakaway fails setup explicitly. Each Windows
Claude process starts suspended, enters its own kill-on-close job, then
resumes; Stop owns that process tree without killing unrelated applications.

The **Native host binaries** workflow builds and smoke-tests every target.
Windows helpers use the `remote-host` Cargo feature for console stdio and a
static CRT in release builds. Only helpers that passed their own target's
checks are published; a failed target cannot suppress the successful ones.
Each merge to main builds and publishes matching
release helpers automatically; manual dispatch can publish a development
revision too. Desktop app signing/notarization is a separate
release task; these are SSH helpers, not desktop installers.

Keep the destination awake. SSH disconnects do not stop a task; remote sleep
pauses progress, and a reboot or host crash interrupts execution. Transcripts
remain available for replay, but interrupted tasks do not restart themselves.
The Run host is not installed as a Windows boot service. Real Claude login,
client power-off and host sleep/reboot acceptance on physical machines remain
on the deployment checklist.

## The idea

A Run's loop, shell and files can live on another computer. The Klide app
stays on this Mac and becomes a window onto that Run: it streams the events,
answers approvals, and reviews the diff. Close the Mac, and the Run keeps
going; open it again, and Klide replays what was missed.

Klide already does this between two processes on one Mac: `klide ptyd` keeps
background subscription conversations alive after the app quits
(`docs/BACKGROUND_CONVERSATIONS.md`). A **Remote machine** is the same
`klide ptyd`, on another computer reached over SSH.

## Everyday words → Klide's words

| You might say | Klide says | What it is |
|---|---|---|
| VPS, cloud, server, the box | **Remote machine** | A computer Klide reaches over SSH |
| This machine, local | this Mac | Where the app always runs |
| Where it runs | **Machine** | This Mac or a Remote machine |
| The helper, the daemon | **Run host** (`klide ptyd`) | The process that keeps a Run alive |
| The diary, the log | Transcript | Every event of a Run, written to disk in order |
| Catch up | Replay | Reading the Transcript from where the window left off |
| The copy of the code | **Remote checkout** | The repo, cloned once on the Remote machine |
| Scratch copy | worktree | One per Run, inside the Remote checkout |
| Logins, keys | **Machine login** | Credentials that stay on the Machine using them |

## How others do it (reviewed 2026-11-09)

Three families. Sources: `docs/competitors-*.md` for Orca, Superset, Orb,
Conductor and Cursor; the editors from their public documentation.

**1. A fresh container in the provider's cloud, per task.** Codex cloud,
Claude Code on the web, Cursor cloud agents, the Copilot coding agent, Devin,
Conductor cloud workspaces. Each task clones from GitHub into a new sandbox,
runs a setup script you wrote in their settings, and returns a branch or PR.
Secrets are stored with them. You watch in their web app. Unsaved work on your
laptop is never seen. The race now is environment speed (Cursor keeps the last
successful build warm).

**2. Agent tools that run their own host on your machine.**
- *Orca*: SSH remote worktrees and a headless "Remote Orca Server".
- *Superset*: remote workspaces are the paid tier ($20/user/month), with a
  multi-region relay so a phone or desktop reaches the machine without a VPN.
  The machine stays the source of truth; their cloud gets a copy.
- *Orb*: a node program on each server, an nspawn container per workspace.
  Moving a session between machines keeps its identity, starts a new
  execution generation so two machines never both own it, and never moves a
  login — the destination uses its own.

**3. Editors over SSH.** VS Code Remote-SSH, Zed, JetBrains Gateway. The
editor copies a headless server matching its own exact version onto the
machine over SSH, then talks to it through the connection (VS Code: a
forwarded port; Zed: the SSH session's stdin/stdout). Files, terminals, git
and language servers all run remotely; only the window is local. A dropped
connection leaves the server running, and the editor reconnects to it.

**Where Klide sits.** Family 3's shape — your machine, a version-matched host
pushed over SSH, the window local — plus what the editors lack: a Run that
keeps working while nothing is connected, and replay when you come back.
Every product in families 2 and 3 keeps the record on the machine doing the
work and leaves logins there.

## What already exists

- `klide ptyd` hosts Runs that outlive the app (Unix, subscription CLIs).
  `pty_daemon.rs` and `agent/daemon.rs` are Tauri-free, but they live in the
  same crate as the app, so a Linux build currently pulls in Tauri's Linux
  dependencies (WebKitGTK).
- `agent/run_host.rs` decides once where a Run lives (`placement`: app or ptyd)
  and holds the one admission and failure-budget judgement.
- `agent/daemon_client.rs` connects to ptyd over a local unix socket, forwards events,
  and replays a durable gap after a reconnect.
- `pty_client.rs` checks the daemon's package version, protocol revision and
  build id on every connect, and replaces an older idle daemon.
- `launch_readiness.rs` answers "can this start here now" (ready / unsupported
  / needs login / offline / unknown). A Remote machine reports in that shape.
- Worktree-per-Run isolation and Merge/Discard already exist locally.

## Decided

- **Ubuntu Server**, prepared with `scripts/remote-host/bootstrap.sh`; the same
  script serves a rented server (`cloud-init.yaml`) or a home PC (`--home`).
- **SSH only through Tailscale.** No public SSH.
- **Machine logins stay on the machine.** Klide never copies a private key or a CLI
  login to it.
- **Remote checkout cloned once, a worktree per Run.**
- **One Remote machine** for the first slice.
- **Claude Code** is the one CLI of the first slice (best-verified Delegate for
  background recovery).

## The first machine (2026-11-09)

"Cloud first" (2026-11-03) gave way to what was at hand: a VirtualBox VM on
Pierre's Windows gaming PC. The script did not need to change shape.

| | |
|---|---|
| SSH alias | `klide-box` → `klide@100.92.189.16`, key `~/.ssh/klide_box` |
| System | Ubuntu 26.04 LTS, x86_64, VirtualBox NAT (reachable only over Tailscale) |
| Size | 3 vCPU, 3.2 GB RAM, 40 GB disk |
| Tailscale | Pierre's personal tailnet; the Mac switches to it (work tailnet is separate) |
| Bootstrapped | gh, Node, Claude Code installed; logins to confirm |

Ubuntu 26.04 ships `sudo-rs`; the bootstrap no longer uses `sudo -E`.
The VM only runs while Windows does: Windows sleep must be off and the VM must
autostart. 3.2 GB is enough for Claude Code, tight for Rust builds.

## Answers proposed for the open questions

1. **Transport → a stdio relay over SSH (Zed's way).** `ssh klide-box klide
   ptyd connect` bridges the session's stdin/stdout to the remote ptyd's unix
   socket. No forwarded socket files to clean up, and a dropped connection is
   just a process that exited. The client's transport becomes a trait:
   unix socket locally, SSH child process remotely; requests, events and
   replay stay the same wire (`pty_wire.rs`).
2. **Installing ptyd → pushed by the app, version-matched (VS Code's way).**
   The existing version/protocol/build check runs over the relay; on a
   mismatch the app copies the matching Linux binary to
   `~/.klide/bin/klide-<version>` and restarts the daemon, refusing while a Run
   is live (the same rule as locally). The daemon runs as a systemd user
   service so it survives reboots (linger is already on).
3. **Transcript → on the machine, the source of truth.** The app replays from
   it, exactly as it replays from the local daemon today. No mirror in the
   first slice.
4. **Review** — remote diffs are read through a host request scoped to the
   conversation worktree. Individual files and Merge/Discard remain follow-ups.
5. **Readiness** — reachable, ptyd version, Claude Code installed and logged
   in, Remote checkout present and clean.
6. **Choosing the Machine in the UI → decided 2026-11-09** (prototype:
   `preview/machine-picker.html`). Before the first message, the Machine's
   name stands alone over the chatbox's top-left — no tab, no container, the
   Machine only (`This Mac ▾` / `klide-box ▾`). Its menu, "Where it runs",
   groups This Mac (Worktree · Checkout) and Remote machines; a machine that
   isn't ready is dimmed, says why, and opens Settings › Machines. Once the
   conversation has started the choice is fixed and shows as a quiet label at
   the bottom right of the status row under the chatbox. Add project asks for
   the Machine first, then a folder on it (or clone onto it); SSH hosts come
   from `~/.ssh/config`. Settings › Machines lists each Machine's readiness
   (Q5) as facts, each problem with the command that fixes it.
7. **Naming** — completed 2026-11-17: `agent/remote.rs` became
   `agent/daemon_client.rs`; it connects to the local background daemon.

## Built first: the picker on tmux (2026-11-09)

Before any of the plan below, the picker shipped on a backend with no Klide
code on the machine: Claude Code in tmux over SSH.

- `~/.klide/machines.json` lists the Remote machines (`id`, `sshHost`,
  optional `checkouts` from a local workspace to its Remote checkout; default
  `~/code/<folder name>`). `src-tauri/src/machines.rs` owns the store, the
  readiness check (one SSH round trip: reached, tmux, Claude Code + login, gh,
  checkout · branch · clean) and the spawn command.
- **Where it runs** (`components/WhereItRuns.tsx`, a hook feeding InlineMenu) sits over the Focus start
  composer's left edge only when a machine is configured. Picking a Remote
  machine switches the agent to Claude Code. The menu is Focus's own InlineMenu
  (the agent picker's dropdown): This Mac, then each machine, the chosen row
  highlighted. One that isn't ready is dimmed; picking it raises a toast with
  the reason and a Copy fix action instead of choosing it. It behaves like the Claude / Codex
  apps' environment switch: readiness is fetched in the background when the
  start stage appears (`machineStatus.ts`), the menu opens instantly, nothing
  waits on a check before a pick, and each project remembers the Machine it
  last started on.
- The first message places the conversation on the machine
  (`conversationMachines.ts`, fixed from then on). Such a conversation is the
  CLI's terminal in Focus too. Its PTY runs
  `ssh -t <host> 'tmux new-session -A -s klide-<convoId> -c <checkout> claude …'`,
  so quitting Klide or sleeping the Mac leaves Claude Code running, and
  reopening the conversation attaches to the same session. A quiet machine
  label sits at the right of the status row.
- What does not cross: status hooks, coordination MCP, routed intelligence
  sources and Missions are refused or skipped on a Remote machine; review is
  `git fetch <machine-remote>` then Git Review.

This section records the original tmux implementation. Since 2026-11-17,
new remote conversations use the native Run host. An existing tmux session is
not silently migrated or driven by a second writer: finish it there and start
a new native conversation.

## Plan for the first slice

Each step is one PR and ends with something checkable on `klide-box`.

0. **Spike: ptyd on Linux, by hand.** Build `klide` on the box, start
   `klide ptyd`, confirm it binds, and run one background Claude Code
   conversation through it with a throwaway client. Decides how the Linux
   binary gets built (on the box, CI, or a Tauri-free `klide-host` binary —
   see below). No app changes.

   **Result, 2026-11-09 — the ptyd half passed.** `.github/workflows/linux-host.yml`
   (manual) built `klide` on ubuntu-latest in ~9 min (63 MB, release); the
   box got it with `gh run download` and needed only the runtime libraries
   (`libwebkit2gtk-4.1-0`, `libgtk-3-0t64`; `ldd` resolves everything). `klide
   ptyd --data-dir …` started from an SSH session, bound
   `/tmp/klide-1000/ptyd-*.sock`, answered a Python client's Auth + Ping
   (`0.6.11`, protocol 2 — the Mac's), spawned a shell session, served its
   scrollback through Snapshot, listed it in LiveRows, stopped it, and kept
   running after the SSH session closed. Then, with Claude Code logged in,
   three background conversations through `chat_start` on a scratch repo: a
   Chat turn (answered, and correctly refused to read files), a Work turn
   (observed Read tool call, answer `# spike`, 6 s, `run_result`), and a long
   Chat turn stopped mid-stream with `chat_control` Stop (settled in 1 s with
   `aborted`, no `claude` process left). Transcripts are the same JSONL the
   Mac writes. Step 0 is done.
   **Decision: build on CI.** A 3 GB box should not compile the app, and the
   Tauri-free `klide-host` binary is not needed to start — the cost of the
   whole-app build is the two runtime packages and 63 MB.
1. **Rename** `agent/remote.rs` to `agent/daemon_client.rs` (Q7).
   Completed 2026-11-17; behavior unchanged.
2. **Machine + readiness — implemented.** Settings manages the SSH alias
   and checkout mapping. Facts report the matching native Run host, Claude
   installation/login and checkout; tmux is no longer needed for new tasks.
3. **Transport — implemented.** `pty_transport.rs` shares authenticated local
   socket and SSH-child connections. `ptyd connect --ensure` starts the
   matching detached daemon when needed; credentials stay on the host.
   Protocol 3 adds bounded remote replay, remote identity, isolated starts,
   diff reads and idle-upgrade reservation. SSH has no TTY or login prompts.
4. **Install and upgrade — implemented.** Explicit Settings action downloads
   the public helper for this app's source commit (or takes a selected binary),
   validates the staged binary remotely, refuses active work and replaces
   the idle host. New starts cannot race the upgrade reservation. A detached
   host is started on demand; no always-on systemd service is required for
   the Mac-disconnection guarantee. The machine must remain running.
   An update needs no trip to Settings: a machine whose helper is behind
   this app is not dimmed in "Where it runs", and picking it (or opening a
   project that remembers it) installs this revision's helper, then selects
   it once it answers ready (`src/machineHelperUpdate.ts`). A failed
   automatic update is said once and retried only on the next pick; a first
   install still happens in Settings › Machines. "Behind" counts too: a
   helper whose version and protocol match but whose host source differs
   from the app's (`hostBehind`, `pty_wire::remote_host_identity_behind`)
   still runs, so it is updated on the same pick and used as it is if no
   helper is published for this build.
5. **Launch, stream, stop, reattach — implemented.** Backend placement is
   persisted before dispatch and cannot fall back to local execution. The
   host owns its transcript and reuses one worktree per conversation. The Mac
   caches only received events in memory. Subscribe-before-replay and
   sequence checks close gaps and remove overlap. A lost SSH child reconnects
   and replays; a confirmed lost host owner is reported as interrupted.
6. **Review remote results — partial.** Remote changes compares the worktree
   against its recorded starting commit, including task commits. Paths are
   never treated as Mac paths. Merge/Discard, individual artifact opening and
   remote checkpoint management remain outside this implementation.
7. **Choose the Machine in the UI — implemented.** The existing picker and
   conversation placement now dispatch native Runs, in Focus and restored
   conversation surfaces. Legacy tmux sessions keep their old terminal path.

Out of the first slice: other CLIs, Harness Runs on API models, Missions,
transfer between machines, phone, several machines.

### Moving a conversation from this Mac (2026-11-30)

A conversation that began on this Mac can move to a machine between turns —
"This Mac ⌄" in its status row, where a Remote conversation shows its machine.
A turn still running moves as soon as it ends. `agent_move_conversation`
(`agent/remote_machine.rs`) sends two things:

- **Files.** One snapshot commit of the working tree — tracked edits and new
  files, ignored files (`.env`) left out — built in a private index, so the
  person's staging area and files are untouched. It is pushed over the same SSH
  alias to the machine's checkout as `refs/klide/moves/<id>` (`--no-verify`).
  The host adds the conversation's worktree at the snapshot, then resets it to
  the Mac's HEAD: uncommitted work arrives uncommitted, and Remote changes
  reads it against that base.
- **History.** The whole Transcript, in wire-sized pages (`RemoteImport`),
  staged under `runs/.importing/` and published only by the last page, with the
  Mac project root rewritten to the worktree path. Kit replays the
  transcript. For Claude Code, Codex and Vibe, Klide can also carry the
  native session when available. OpenCode requires version 2 with native session export and import on both machines. Returning to a machine with an older copy can create a new OpenCode ID.

The binding changes only after the last page lands. The source checkout
and its transcript stay in place. Choose **Bring back to this Mac** to
return the files, history and supported session. See
[Machine swap](MACHINE_SWAP.md) for the formats and return behavior.
Moving to a Windows host is still unsupported.

### Verification and remaining acceptance

`python3 tests/remote-machine-smoke.py` uses a real detached host and a
controlled Claude CLI, with no model calls. It verifies launch, isolated
worktree placement, every client disconnecting mid-turn, replay, ordered live
stream resumption, completion recovery, follow-up transcript reuse, Stop and
active-upgrade refusal. Rust tests cover replay bounds, immutable placement,
corrupt-placement refusal, transport framing, quoting, timeouts and detach.
Browser checks cover Settings installation/errors and native remote
conversation replay plus Remote changes without a terminal surface.

Live Linux SSH acceptance is still owed: `klide-box` timed out twice on
2026-11-17. Once reachable, install the matching CI binary, launch a real
Claude task in Klide, quit/reopen, then sleep/wake the Mac and confirm resumed
streaming and Stop. These checks must not be called passed based on the
controlled-process fixture.

Readiness, transport checks and new remote tasks share the same package-version
and wire-protocol compatibility rule. Source identity remains diagnostic and is
validated exactly when selecting and installing a replacement artifact. Changes
that require a new remote runtime must bump the package version; incompatible
wire changes must bump the protocol. Existing local strict build checks still
use binary size/mtime so a dev rebuild cannot leave the local daemon on stale code.

Manual transport check after installation:

```bash
/path/to/klide ptyd ping --ssh klide-box \
  --binary '~/.klide/bin/klide' --data-dir '~/.klide/run-host'
```

### The Linux binary

`klide ptyd` is the app binary, and the app crate depends on Tauri, so a Linux
build needs WebKitGTK even though the daemon never opens a window. Options,
decided by the spike:

- **Build the whole app on Linux** (on the box, or a GitHub Actions Ubuntu
  runner per release). Least code, heaviest install.
- **A Tauri-free `klide-host` binary** (Tauri behind a cargo feature). The
  right end state; `agent/mod.rs` still has ~56 Tauri references to move
  behind a seam first.

## Machine setup

See `scripts/remote-host/README.md`: make a key, create the server with
`cloud-init.yaml` (or install Ubuntu on a PC), run `bootstrap.sh`, log in, then
close public SSH with `bootstrap.sh --tailscale-only`.

## Managing machines in Settings

Settings › Machines manages the SSH machines in `~/.klide/machines.json`.
Focus always shows its “Where it runs” picker, even with no saved machines.
“Add a machine” opens a dedicated dialog. First choose Tailscale, another
VPN, or direct SSH; then select a listed device or use “+ Add a machine” for
manual entry. Connection and installation show animated progress. Machine management stays in
Settings. An unavailable machine offers “Set up machine”.
Tailscale discovery reads `tailscale status --json` from the local client
(with `TAILSCALE_BE_CLI=1` for the macOS app). Other VPNs use saved machines
and literal Host aliases from `~/.ssh/config`; Klide does not scan those
networks or configure the VPN. Device online status is not SSH readiness.
Unsupported remote operating systems remain visible with an explanation.
Enter an SSH alias or `user@hostname`; the display name is optional and Klide
creates the stable ID. Setup can be saved while the machine is switched off.
Cloud servers and self-hosted Linux computers use the same SSH connection.

Continue setup guides connection → installation → remote Claude sign-in →
project → readiness. Setup runs in the background. Host fingerprints,
passwords, key passphrases and common confirmations use form controls; Claude
and GitHub sign-in offer a browser button and code field. **Show details**
opens read-only logs. An unrecognized interactive prompt offers an explicit
**Open interactive prompt** action; it never opens a terminal automatically. Klide uses `~/.ssh/config` and an unlocked
key/agent for unattended connections; it does not store SSH passwords or copy
Mac logins. Changed host keys are never accepted automatically.

The popup and Settings use the same setup controls. Completed steps remain
clickable on a ready machine, so connection details, installation, sign-in and
the project can be revisited. Later steps remain unavailable until their
prerequisites are verified. Switching steps saves the current connection or
project edit, and **Save for later** saves before closing. Settings uses the
same separate SSH host and remote username fields, follows popup saves, and
preserves unfinished edits when another machine changes. Rename, advanced
details and removing saved machines remain in Settings.

A logo checklist shows SSH, the Klide helper, Claude Code, GitHub and the
project. Remote checks refresh during connected setup actions, distinguishing
installed tools from validated sign-ins. GitHub is optional and does not block
Claude tasks. A running installer or sign-in keeps its current panel while
checklist facts update, so a successful intermediate check cannot cancel it.
An animated marker follows the current step along the checklist rail and
respects reduced-motion preferences.

The Ubuntu 24.04+ / Debian 13+ x86_64 preparation action installs Git, curl, GitHub CLI,
WebKitGTK runtime libraries and the official Claude native installer. It then
downloads the matching Klide helper from public GitHub release assets, validates
its SHA-256 and installs it over SSH. The Mac needs no GitHub CLI or login.
The Linux workflow publishes source-specific `host-<source>` prerelease assets
only after the remote replay and installer smoke tests pass, and skips the
build when that source already has all four helpers published. Development builds
without published assets can choose an extracted matching binary under Details
(for example the helper from that revision's CI run); the file is picked in a
native dialog and checked for this revision's host source before it is copied.
“Prepare setup files on this Mac” downloads to the Mac cache without contacting
the remote machine. It does not report the machine as ready.

For the open Workspace, choose an existing remote checkout path or save a
new destination and clone the local project's origin. Other Workspace mappings
are preserved. Private repositories use remote credentials, with an optional
GitHub sign-in step. Existing destinations are never overwritten; local
files and credential-bearing origin URLs are not copied. Claude Code, Codex,
OpenCode and Vibe run on a remote machine (`machines::REMOTE_AGENTS`).
Readiness is rechecked after actions.

Saved changes refresh the “Where it runs” picker. Removing a Machine only
removes its local configuration: remote files and running sessions stay there.
Re-adding its original ID reconnects existing Conversations. Saves are atomic;
an unreadable configuration is reported and cannot be silently overwritten.

## Review follow-up (2026-11-17)

Code review fixed upgrade-lock inheritance into the detached host, explicit
flushing of relay output, the completion-versus-reconnect snapshot race,
cancellation racing remote admission, and local/remote ownership races.
Incremental replay now transfers only the missing tail and merges events that
arrived while a replay request was in flight. Remote operations requiring the
Mac (Klide Missions) fail promptly instead of waiting for an absent supervisor.
An unstarted worktree left by a failed setup can be recovered after its
repository identity is verified.

`tests/remote-install-smoke.py` exercises the actual installation script,
fresh relay connection, and rejection of a mismatched upgrade without
interrupting the installed host. Linux smoke tests have bounded deadlines and
progress diagnostics. The first Linux release binaries compiled, but their
unflushed relay smoke tests stalled and hit the workflow deadline; those runs
are not acceptance evidence. The corrected Linux workflow run 44116806131 passed both controlled-process smoke tests. Actual Claude and sleep/wake acceptance on the user’s machine remains outstanding.


## Agents and API keys on a remote machine

A remote conversation picks its agent and model in the composer, exactly as on
this Mac. The machine supplies credentials, never a model:

- **Claude Code** runs on the machine's own Claude login and its own models by
  default. It can also be routed to any authorized API source through the
  destination's model bridge.
- **Kit** (Klide's own agent) runs on any hosted API whose key the machine
  holds, or a self-hosted model it was given (below). The Harness loop already runs inside the remote Run host; only the
  admission (`remote_machine::validate_request`) and the key lookup changed.
- **Codex and OpenCode** run there too (`machines::REMOTE_AGENTS`). Settings →
  Machines → Credentials lists each agent with Install / Sign in. Codex
  installs from its own release binary into `~/.local/bin` (no Node, no sudo)
  and signs in with `codex login --device-auth`; OpenCode uses its installer
  into `~/.opencode/bin` and `opencode auth login`. Either can instead be
  routed to a synced key. Like everything the host starts, they run inside the
  secret wall.

### Key sync

Settings → Machines → Credentials → "Keep a copy of this Mac's API keys" turns
on key sync for the machine (`machine_key_sync`, the `syncKeys` flag on the
Machine — a Settings save can't change it). The Mac sends its whole set of
remote-capable keys as one bundle over SSH stdin to `klide ptyd sync-keys`,
which validates everything first, then writes `~/.klide/remote-api/<provider>/
api-key` (dir 700, file 600) and deletes any provider the bundle no longer
has. It answers with a manifest of provider → fingerprint (8 bytes of
SHA-256), never a value; `ptyd api-manifest` prints the same. Every machine
check compares that manifest with this Mac's keys and reports `pending` when
they differ; a check never writes. "Sync now" (the same `machine_key_sync`)
sends the new set. Keys leave the Mac only after a native confirmation drawn
in Rust that names the destination and each key's fingerprint, and only to a
helper whose sha256 matches the one `machine_install_host` recorded on the
Machine (`helperSha256`): the remote command fingerprints
`~/.klide/bin/klide` and `exec`s that same file in one SSH session, and
refuses on a mismatch. A host installed before pinning must be reinstalled
once before keys are sent. This catches a swapped binary, not an account that
also rewrites its shell startup — the secret wall is what guards the keys. Turning sync off, or removing a
machine with sync on, pushes an empty bundle — the keys are erased there; such
a removal that can't reach the machine is refused rather than leaving a copy
behind. Keys added earlier one at a time (before key sync) are not erased by
a removal; turn sync on and off once to clear them. A key set on this Mac
that can't be read at sync time fails the sync instead of being dropped (a
drop would delete it on the machine). Key sync reaches Linux (behind the wall
below) and macOS (keys in memory, below); a Windows host, or a macOS helper
older than the `key-memory` capability (`wall: unsupported`), is refused.
On the host, `providers::provider_key_in` reads that file per request before
anything else, so a running task needs neither the Mac nor a Mac-side proxy.
Only plain-keyed hosted APIs qualify (`machine_inference::remote_api_provider`):
no local servers, no token commands (Vertex), no account-scoped URLs (Azure,
Bedrock, Cloudflare) yet. OpenCode Go qualifies: when no key was pasted, the
Mac sends the one OpenCode saved (`providers::cli_held_key`). An agent there
uses it by picking OpenCode Go as its model source, through the loopback bridge,
so OpenCode needs no sign-in and its own `auth.json` is never written.

### Self-hosted models

Settings → Machines → Credentials → "Self-hosted models" lets a machine use the
endpoints saved under Settings → API (`machine_endpoints.rs`), for Kit and for a
CLI agent routed to one. The model runs wherever its server is; the machine
only has to reach it, usually over Tailscale.

- **Chosen one by one.** Key sync never sends an endpoint: a model server often
  belongs to a network the machine is not meant to know. The two sets are
  pushed and erased separately (`machine_inference::Scope`).
- **Address and token are one record**, stored where a synced key is: behind the
  secret wall on Linux, in the Run host's memory on macOS. In a plain file an
  agent's command could change the address and have the host send the token to
  another server. The Run host prefers this record to its own
  `~/.klide/custom_providers.json`.
- **Tried first.** The machine asks the endpoint for its model list before
  anything is stored. `tests/remote-self-hosted-smoke.py` runs the whole path
  with the real helper and a stand-in model server.
- **An address that means "this Mac"** (`127.0.0.1`, `localhost`, an SSH tunnel)
  is refused. A model running on the machine itself works through its network
  name.
- A change to the address or token on this Mac shows "Update pending" until it
  is sent, behind the same confirmation. Needs a helper with the `self-hosted`
  capability.

### The secret wall

Keys are only sent once commands on the machine can't read them
(`secret_wall.rs`). The Run host walls *itself* at start, while still one
thread: it opens a private, close-on-exec handle on `~/.klide/remote-api`, then
enters its own user + mount namespace where an empty read-only tmpfs covers
that folder and `~/.klide/bin` (the helper) is re-bound read-only. Everything
it ever starts — agent commands, git and its hooks, Delegate CLIs, worktree
setup scripts and whatever they install — inherits that view with no code at
the spawn site. The host reads keys through its handle, so a later sync is
seen; the rest of `~/.klide` (worktrees, coordination files) stays the agents'
to use. It is non-dumpable, so `/proc/<host>/root` and `/proc/<host>/fd` don't
lead around it. Key pushes (the switch, a check, a removal) are serialized,
and a check re-reads the switch before pushing.

Fail closed: a host that can't raise the wall refuses to start while keys are
present. Without keys it starts and records `wall: down` in its data dir; a
sync then stops it while idle (the next run starts it walled) and refuses
while it is busy.

Ubuntu restricts unprivileged user namespaces through AppArmor, so "Protect
keys" (`scripts/remote-host/protect-keys.sh`, one sudo step in the setup
terminal) installs a profile allowing `userns` for `~/.klide/bin/klide` only.
`ptyd wall-check` proves the wall with a real walled `sh`; setup and sync both
use it.

What stays outside: another process of the same account that the host did
not start — an interactive SSH login running alongside, or a line an agent
leaves in `~/.profile` for the next one — and anyone with root on the machine (the hosting provider included). Use the dedicated `klide`
account for the machine, and prefer provider keys with a spending limit.

### Agent CLIs run sandboxed (2026-12-12)

The wall hides keys; it doesn't stop an agent writing across the home
directory. So a Linux Run host also starts the Delegate CLIs it runs turns
with (a conversation, the companion, the night shift) inside
bubblewrap (`delegate/contain.rs`), drawing the same policy as the command
sandbox (`agent/sandbox.rs`, `Sandbox::bwrap_args`). The CLI runs its own
tools, so everything it starts inherits the sandbox.

- **Writable:** the conversation's checkout and its git directory (hooks and
  config read-only, and the directory itself can't be moved aside), temp
  folders, tool caches, and the CLI's own state (`Delegate::contained_state`).
  The rest of the disk is read-only, so `~/.profile`, `~/.ssh` and other
  checkouts can't be changed.
- **Unreadable:** other CLIs' logins, SSH and cloud credentials, the host's
  `ptyd.token` (it opens an unsandboxed shell), the companion's paired
  devices, and other repositories' klide-bot tokens.
- **Left open:** the network (the CLI must reach its model), the CLI's own
  login, the klide-bot token in its environment, the coordination socket its
  MCP server uses, and reading the rest of the disk.

Only CLIs checked live get it. Claude Code first, verified on klide-vps
(Ubuntu 26.04, bubblewrap 0.11): a real turn with the Klide MCP server
worked; writes to `~/.profile`, another checkout and `~/.local/share/claude`
were refused; `~/.ssh` read as empty; `ptyd.token` and Codex's login could
not be read; the network stayed up. The others run as before until their
state folders are named and checked. Ubuntu's own `bwrap-userns-restrict`
AppArmor profile lets bubblewrap create its namespaces, inside the walled
host too.

**Its own settings folder.** A contained Claude Code never writes the
person's `~/.claude`: a turn that could would be able to plant a hook, an
MCP server or a plugin that their own, unsandboxed Claude Code runs later.
Each turn runs with `CLAUDE_CONFIG_DIR` set to a fresh, empty folder under
`~/.klide/sandbox/claude`, so nothing one turn saves there reaches another,
and two turns running at once never share one. Its `settings.json`,
`CLAUDE.md`, `skills`, `agents` and `commands` are symlinks into `~/.claude`
(read-only there), and `.claude.json` is a copy of `~/.claude.json`.
A folder no running process uses (read from `/proc/*/environ`) is removed
once it is an hour old. Transcripts stay shared
(`~/.claude/projects` is writable) so Klide finds and resumes the run's
sessions. A bridged source that sets its own `CLAUDE_CONFIG_DIR` gets that
folder instead.

**Its own login.** A subscription login replaces its refresh token on each
refresh, so a copy in the sandbox and the person's own would log each other
out. The sandbox logs in with a long-lived token instead: run
`claude setup-token` on the machine and save the token to
`~/.klide/sandbox/claude-code.token` (`chmod 600`; the sandbox itself can't
read the file, only the variable it is handed). `CLAUDE_CODE_OAUTH_TOKEN` or
`ANTHROPIC_API_KEY` in the host's environment does the same. Without any of
them a contained turn refuses to start and says so.

Not covered yet: an interactive Claude Code terminal on a machine, which
starts over SSH in tmux rather than through the host. A CLI's state
folders are created before the first contained turn, since the rest of the
home is read-only.

Fail closed: a contained CLI refuses to start when its host lacks
`/usr/bin/bwrap`, or when bubblewrap can't create its namespaces (checked
before the turn, with a message naming the fix). **Prepare this server**
installs bubblewrap and, where Ubuntu ships no `bwrap-userns-restrict`
profile (24.04), an AppArmor profile `klide-bwrap` that allows it user
namespaces: unconfined otherwise, the shape Ubuntu's 24.04 notes give for
programs that sandbox themselves. A machine prepared before this needs
**Prepare this server** again, or that profile installed by hand. The CI
smoke test runs the host uncontained where bubblewrap can't start (GitHub's
24.04 runners); with the profile it is exercised, as on klide-vps. The Settings switch for the command sandbox,
or `KLIDE_COMMAND_SANDBOX=0`, turns both off.

### macOS: keys in memory (2026-12-08)

macOS has no unprivileged mount namespace, so a Mac machine never gets a key
file at all (`secret_wall::vault`). The helper advertises `key-memory` in
`ptyd capabilities` (no protocol bump); `machine_key_sync` sends to a Mac only
when it does. On the Mac machine, `ptyd sync-keys` validates the bundle,
starts the Run host on `~/.klide/run-host` if needed, and hands it the set
over the private socket (`SetKeys`); it never calls `apply_sync`, so nothing
is written under `~/.klide/remote-api`. Before sending it checks the socket's
peer with the kernel — `LOCAL_PEERPID` → `proc_pidpath` must be this same
binary — so a process that killed the host and took its socket gets nothing.
The host answers with the manifest; `api-manifest` / `api-status` ask it
(`KeyManifest`, fingerprints only) and report nothing when no host runs. Both
requests are refused by any daemon that isn't the vault (a Linux host, the
Mac app's own background host). `wall-check` prints `ready` on macOS.

The vault host, and only the one on `~/.klide/run-host`, refuses debuggers
(`ptrace(PT_DENY_ATTACH)`) and core dumps (`RLIMIT_CORE` 0) at start; if
either fails it holds no keys. CI signs the macOS helper ad hoc with the
hardened runtime (`codesign -o runtime`, verified with `codesign -dv`), which
refuses library injection and task-port access from another process of the
same user. Verified on the Mac mini over non-interactive SSH: `lldb -p`
against the host is refused even without the hardened runtime, and developer
mode is off.

**Restart recovery.** Memory is empty after a reboot or a helper update. Each
confirmed sync records the set's fingerprints on the Machine
(`syncedFingerprints`, security state like `syncKeys`). A machine check (the
picker and Settings run one when you go to the machine) sends the keys back by
itself only when sync is on, the target is macOS with `key-memory`, the host
reports an empty manifest, and this Mac's keys fingerprint exactly to the
recorded set (`machine_inference::should_resync`), through the same lock and
pinned helper as the switch. Consent is kept: what goes back is byte-for-byte
the set the person already confirmed for that machine; a key added or changed
since leaves key sync `pending` until they confirm again.

What stays outside on macOS: root; the host's own memory read by the same
user is blocked by `PT_DENY_ATTACH` and the hardened runtime; a process that
kills and replaces the host is caught by the peer check. As on Linux, use a
dedicated account and keys with a spending limit.

The probe reports `apiKeys`, `apiManifest` and `wall`; a host without the
`remote-api` capability is shown as outdated once keys are authorized. The
older machine-wide `inference` setting (one OpenRouter model forced on every
run) is still parsed, never applied, and dropped on the next save; a
conversation bound under it keeps its original model.

### GitHub as klide-bot (2026-12-03)

A machine can push branches and open pull requests by itself, as the
**klide-bot** GitHub App, and can't merge them. The "can't" is GitHub's: `main`
requires a pull request and one approval after the last push (admin bypass
only), and GitHub never lets an App approve a pull request it opened, so a
machine-opened PR waits for Pierre. Nothing in Klide has to hold that line.
Same shape as the hosted agents (Copilot, Codex, Devin): an App, short tokens,
branches.

**Settings → Machines → GitHub** holds this Mac's copy of the App: **Choose App
key…** opens a native dialog from Rust (the webview never names the path or
sees the key), checks the file is an RSA private key (PKCS#1 as GitHub
downloads it, or PKCS#8), and stores it like other secrets (`secrets.rs`:
Keychain in release, the dev file in debug). The App id defaults to klide-bot's
(5890720, also the repository variable `KLIDE_BOT_APP_ID`) and is editable,
kept in `~/.klide/github-app.json`. Removing the key is refused while a machine
still has the switch on.

Each machine then has **Opens PRs as klide-bot** (Linux only, because
the App key is a file that must sit behind the secret wall; macOS's in-memory
keys cover API keys only). On sends the key and App id over
SSH to `klide ptyd github-app`, which stores them in
`~/.klide/remote-api/github-app/` (`private-key.pem` 0600, `app.json`) — inside
the covered folder, so no agent command can read the key — and answers by
minting a token for the open project's repository. Off removes the key and
every cached token. Key sync leaves that folder alone; removing a machine
takes the key back too. The machine check runs `ptyd github-status --repo
owner/name` (a host without the `github-app` capability shows "update the Run
host"), pushes again when the machine holds a different key than this Mac
(compared by fingerprint, never by value), and the row carries one quiet line:
"Opens PRs as klide-bot", "GitHub: klide-bot isn't installed on owner/repo",
"GitHub: key missing on the machine", …

**What a Run gets** (`machine_github.rs`). When the walled Run host holds the
key and a Run's checkout has an `origin` on github.com, every command the Run
starts (`agent/process.rs`) and every Delegate CLI turn (`delegate/chat.rs`)
gets, in its own environment only:

| Variable | Value |
|---|---|
| `GH_TOKEN` | the cached installation token, when one with at least 5 minutes left is there (the host refreshes below 45) |
| `KLIDE_GITHUB_REPO` | `owner/name`, from the checkout |
| `GIT_CONFIG_COUNT` / `_KEY_n` / `_VALUE_n` | after any entries the child already carries: `credential.https://github.com.helper` reset, then `!klide github-token get`; `useHttpPath=true`; `url.https://github.com/.insteadOf` for `git@github.com:` and `ssh://git@github.com/` |
| `GIT_AUTHOR_*`, `GIT_COMMITTER_*` | `klide-bot[bot]` `<360338153+klide-bot[bot]@users.noreply.github.com>` |
| `GIT_TERMINAL_PROMPT` | `0` — a failed helper fails, never hangs on a prompt |
| `PATH` | led by `~/.klide/github/bin`, a `gh` shim, when `gh` is installed |

No global git config, no `gh auth login`, no `~/.profile` line. Each token is
narrowed to the checkout's one repository with `contents: write`,
`pull_requests: write`, `issues: write` (an overnight Run opens its recap as an
issue), `metadata: read`, whatever else the App holds — so more repositories
later need only the App installed on them. The App must itself hold Issues:
write (klide-bot does), or GitHub refuses the token.

**Starting a command never waits on GitHub.** Adding this environment runs for
every command a Run starts, so it only reads the token cache. Minting (two
GitHub calls) happens on a background thread — when a repository is first
seen, when its token drops below 45 minutes, and on the five-minute refresh —
one at a time per repository. A command that starts before the first token
lands still gets the helper and the shim, which pick the token up once it is
cached; turning the switch on already mints for the workspace's repository. A
failed mint is remembered and retried after a minute, doubling to half an hour
(half an hour at once when the App isn't installed on the repository); while it
backs off with no usable token, commands start with no GitHub environment at
all. A token cache that is readable by others or isn't a token is reported in
the host's log and rewritten at 0600 by the next mint.

**An hour is short.** Tokens live an hour. The credential helper runs inside
the wall and can't mint (it can't see the key): it reads the per-repository
token cache (`~/.klide/github/tokens/<owner>/<name>.json`, 0600), which the host
refreshes every five minutes for each repository a Run used in the last 12
hours. A push therefore always gets a current token. `gh` reads `GH_TOKEN` once
per call, so the shim asks the helper for the current token before each call;
a process that kept `GH_TOKEN` from its start (a long-lived script calling the
API itself) still holds a token that expires within the hour.

**`klide github-token`** is the same code as a command: with no argument it
prints a token for `--repo owner/name`, `$KLIDE_GITHUB_REPO` or the folder's
`origin`; with `get` it speaks git's credential protocol and answers only
`host=github.com` over https (`username=x-access-token`); `store` / `erase` do
nothing. Outside the wall (a login shell on the machine) it mints with the key,
refusing one that isn't mode 600 or 400; inside it settles for any cached token
still valid. It replaces the bash reference in `scripts/machine-github/` from
#707, which is removed. A machine set up with that script keeps its global
`credential.https://github.com.helper` and `~/.local/bin/gh` wrapper: remove
them (`git config --global --unset-all credential.https://github.com.helper`,
`rm ~/.local/bin/gh ~/.local/bin/klide-github-token ~/.klide/github-app.*`)
before turning the switch on, or a login shell keeps using the old script.

What it can't stop: the token allows `pull_requests: write`, which also lets it
approve someone else's pull request (one whose last push isn't klide-bot's),
and `contents: write` lets it merge a PR that already meets the ruleset. The
ruleset protects `main` from klide-bot's own work, not from klide-bot
approving Pierre's. Tokens in the cache are readable by every agent on the
machine; on a shared machine, a Run can use a token another Run's repository
caused to be minted, until it expires.

Not built yet: one-click App creation through GitHub's manifest flow (slice
3), and checking — and offering — `main` protection on a repository before the
switch is turned on (slice 4).

### OpenRouter without Claude subscription login — live acceptance 2026-11-27

Helper host source `6c5d6deed83e9a5c871badf0019bef8a670f8c19` passed the native
Linux helper checks and was installed on the personal VPS over Tailscale.
Run `api-key-no-claude-6c5d6de` used OpenRouter model
`deepseek/deepseek-v4.1-flash-1017` and completed three successive tool calls,
with two timestamped after the approval client disconnected. Reconnect
recovered the durable `done` result.

The dedicated Claude test profile reported `loggedIn: false` before and after
the run. API environment keys were unset; inference used the explicitly
authorized destination key file with mode 600. Existing normal-profile logins
were preserved. The actual setup probe also found the API capability and key
ready while using that empty Claude test profile. Physical Mac closure was
not repeated in this acceptance. Evidence is recorded locally in
`artifacts/remote-setup-20261127/openrouter-no-signin-report.json`.

### Vibe setup and live acceptance — 2026-11-30

In the app, open **Settings → Machines → the machine → Credentials**. The
Vibe row offers **Install**, then **Sign in**. Installation uses Mistral's
official installer in the machine's user account. Sign-in displays an
**Open sign-in page** button on this Mac; the machine owns the PKCE attempt,
polls for completion and stores its own credential through Vibe's credential
client. A new check updates the row to **signed in**. A machine with Vibe as
its only agent can finish setup without installing Claude Code.

Start a **new task**, select the machine under **Where it runs**, choose
**Vibe** and a model, then send the task. The conversation runs in a remote
worktree and exposes its changes through **View changes**. Vibe's permission
menu controls its own approval policy; the bounded coding acceptance used
**Auto approve** in a disposable fixture. Its current adapter streams prose
and the result, without live tool cards. Remote Missions remain unsupported.

The setup helper (`scripts/remote-host/vibe-login.py`) runs with the official
uv install's Python. The native Vibe 3.1.5 wizard repeatedly failed to poll
on this VPS. The helper uses Vibe's installed browser-authentication client,
with six bounded attempts for rate-limited polling GETs. Creation and exchange
POSTs are never replayed. It never prints the credential. On this headless
machine, Vibe's supported `.env` fallback was stored with mode 600. An older
Run host without `remote-vibe` is shown as needing an update.

Verified on `klide-vps`, with Vibe 3.1.5:

- Tailscale established a direct path; subsequent SSH authentication and
  independent requests succeeded. SSH and Tailscale start at boot, and the
  worker's user services have linger enabled. Public SSH remains firewalled.
- A real model returned `VIBE_READY` after the machine saved its credential.
- A detached coding run fixed a fixture, passed both Python unit tests, slept,
  then issued a separate completion tool call after SSH disconnected.
- Native Run `vibe-native-20261130-a` repeated the coding test through the
  actual remote host. Reconnect recovered `done` and the function/marker diff;
  the fixture tests were unchanged.
- The locally signed app bundle passed the boot/embedded-frontend smoke
  check. Its real Credentials screen showed **Vibe · signed in · 3.1.5**.
  A new conversation selected `klide-vps`, Vibe, and `zai-glm-5-3`, and
  returned exactly `VIBE_UI_READY`.

Physical Mac sleep and VPS reboot were not exercised. The remote product
checkout was fast-forwarded from a clean main branch to `b3e1f5d2`; the local
working checkout's uncommitted changes were preserved. Machine-specific
evidence is kept locally in `artifacts/remote-setup-20261130/`.
