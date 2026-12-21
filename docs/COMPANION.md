# Companion — talk to Kit from your phone

Where this is going: a Klide app on the phone that opens your conversations,
starts new ones on the model you choose, and answers what a Run is waiting on,
while the Mac keeps doing the work. A premium app, not a chat bot in a
messenger, and not a hosted service: your machine runs the agents and your
phone reaches it directly.

Prototype of the three screens: `preview/companion.html` (threads, a
conversation waiting on an approval, the model sheet). `?theme=dark` for dark.

## What it is, and what it deliberately is not

- **One Mac, your devices.** The phone talks to `klide ptyd` on your Mac over
  your own private network (Tailscale). No Klide server, no relay holding
  your transcripts, no open port on the internet.
- **Your model choices, only usable ones.** The phone's picker shows what can
  answer *right now* (key present, local server up, the CLI signed in, tools
  when the Mode needs them). Each refused row says why. The Mac decides
  this, with the same gate `auto` uses, so the two can't disagree.
- **The same gates.** Every edit and command a Run proposes still waits for
  an answer. The phone can answer it. Full auto stays a Mac-only choice.
- **Not a fleet.** The companion needs no remote machines and no containers:
  it reaches the Mac you already run Klide on. VPS execution is its own track
  (TODO.md, Orb follow-ups); when it lands, the companion lists those Runs
  like any other.

## What exists today

`klide ptyd` already hosts standalone *subscription* conversations (Claude
Code, Codex, OpenCode, Omp) with the window closed: the daemon owns the loop,
approvals wait for an answer, and reopening replays the transcript
(`docs/BACKGROUND_CONVERSATIONS.md`). The control wire already carries Stop,
permission, diff, question and command-policy answers (`pty_wire::ChatControl`).
The app is one observer of that host. The phone becomes a second one.

## First iPhone build

Start with one iPhone paired to one Mac over Tailscale and an existing
daemon-hosted Claude Code conversation. Pair, open the transcript, reconnect
from the last received event, and answer a pending question or deny an action.
Phone approvals require verified sandboxed execution. The existing background
host is enough for this first build.

The acceptance run starts on the Mac. Quit Klide, disconnect and reopen the
phone app, resolve the same pending card once, then reopen Klide and confirm
both surfaces show the answer. Starting new turns, broader provider support,
share-sheet intake and notifications follow this milestone.

## Try pairing from the companion branch

The Mac-side preview opens this Mac's agent conversations in Safari: Claude
Code, Codex, OpenCode, Vibe and every other CLI the background host runs. It
also lists the sidebar's 50 newest conversations, Kit's included, to read and
follow live. The app runs those itself, so their cards say "Answer on your
Mac" and the composer is off until slice 1 lands. A turn counts as running
while a process holds its admission lease; one that died reads "Interrupted".
A conversation moved to a Remote machine runs out of that lease's sight, so its
open turn reads as working until its end reaches this Mac.
Put the Mac and iPhone on Tailscale under the same account. The tailnet needs
MagicDNS, HTTPS certificates, and Tailscale Serve enabled. Open
**Settings › Phone** and click **Show code**, or run this from the companion
build's terminal:

```sh
klide companion serve
```

Scan the QR with the iPhone camera and tap **Pair this device** in
Safari. The code works once and expires in five minutes. On a Mac,
Settings › Phone first checks Tailscale (installed, on, MagicDNS, HTTPS
certificates) and names the one step missing; under the code it says whether
your iPhone is online in the tailnet. Turning
phone access on registers a launchd agent (`com.klide.phone.<id>`, running
`klide companion serve --service`), so the phone keeps reaching the Mac after
Klide quits, if the server ends, and after a restart; Turn off removes it. A
Linux Remote machine uses the `klide-phone.service` systemd unit the same way;
a Linux desktop still runs a detached session. The menu lists every conversation an agent CLI ran in Klide's background
host, newest first; Safari remembers the one it had open. The composer sends
the next message as a new turn on the settings of the turn the Mac last started
there (the host keeps them in `companion-turns/`, the 32 newest). The compose
button starts a new conversation in a project the phone already lists: it takes
the project, model and mode of that project's newest conversation, and none of
its history or CLI session (`/api/new`, `CompanionNew`). The host
leaves a note in `companion-started/`, and the Mac app files the conversation in
its sidebar from the Transcript at launch, on focus and every 20 s
(`phoneConversations.ts`). A conversation started on a Remote machine's phone
session is not filed on the Mac yet. Between turns, a conversation ends with
"N files changed +x −y" when its project holds uncommitted work; it opens
Changes, the project's diff against HEAD with new files, read-only
(`/api/changes`: at most 60 files and 400 lines each, symlinks never
followed). Safari catches
up from its last received event when it reconnects and follows the conversation
across turns: each turn shows its steps as one
"Worked for …" line, and a card stays in place as the record of its answer. While a
turn runs, the send button stops it (`/api/stop`). The session keeps each
transcript it read until its file changes, and sends a long one in pages of up
to 4,000 events with streamed text joined. For turns in Plan or
Work that raise a card, Safari shows the question or the action and its sandbox
status. You can answer a question or deny an action from Safari. Approve on
the Mac when the sandbox cannot be verified or the action requests execution
outside it. Claude Code's current permission callback supplies no trusted
sandbox status, so its approvals require the Mac. The first reply to a card
wins across both devices.

Tailscale Serve handles HTTPS on port 8443 for the foreground session, and
Klide listens on loopback. Ctrl-C ends the Serve session. Run
`klide companion devices` or `klide companion revoke <device-id>` on the Mac
to manage pairing. A paired device belongs to the Mac, not to one turn: it
lasts 30 days unless revoked. Safari keeps its credential in local storage for
that origin and the Mac stores only its digest. The native iPhone client is a separate milestone.

## Continue on phone, with the Mac asleep

A conversation that runs on a Remote machine can be piloted from the phone
with the Mac closed: "On <machine> ⌄" › **Continue on phone** in its status
row (Claude Code conversations). The phone session runs on the machine itself:
the Mac runs `~/.klide/bin/klide companion start --data-dir ~/.klide/run-host`
over SSH, which starts `companion serve --for-app` in its own session (it
outlives the SSH connection) and prints the pairing link. The Mac draws the
code; the machine has no QR encoder.

- The phone pairs with each machine once. Its address is the machine's
  MagicDNS name on port 8443, and its own `companion/` holds those devices.
- The same checks hold there: the machine and the phone must be on the same
  Tailscale owner (an untagged machine), Funnel is refused.
- `tailscale serve` on Linux needs root or an operator: once, on the machine,
  `sudo tailscale set --operator=$USER`.
- The phone writes the next turn with the conversation's last settings. A turn
  the Mac sends to the machine keeps them there; right after a move there is
  none yet, so Continue on phone sends the Mac's own last settings along
  (`RemoteKeepForPhone`).
- Approvals still wait for the Mac. Bring the conversation back as usual; the
  turns written from the phone come with it.
- On Linux with a lingering systemd user manager the session is a user
  service, `klide-phone.service`: it restarts when Tailscale or the session
  drops and starts again at boot. Continue on phone writes a fresh one-time
  code to `companion/offer.json` for the running service instead of restarting
  it. Without systemd it falls back to a detached session.
- A paired phone renews its 30 days (once a day) while it is used: only a
  month without use, or Remove, ends the pairing.
- Stop it for good, boot included, with
  `klide companion stop --data-dir ~/.klide/run-host`.

## Slices

Each slice is usable on its own and is verified before the next starts.

### 1 · Resident runs — any conversation can outlive the window

`run_host::background_eligible` admits subscription providers only, because
API and local runs use things only the app process can host today:

| What | Why it's app-only | Change |
|---|---|---|
| `spawn_subagent`, `consult_advisor` | the daemon's `RunSupervisor` keeps the default `spawn_subagent`, which refuses; the app's uses `AppHandle` | a host-generic `run_subagent_to_completion` over `run_host`, so the daemon runs the child beside its parent |
| `run_command(notifyOnExit)` wake turns | `agent/observers.rs` starts the follow-up through `AppHandle`; the daemon refuses (`observer_support`) | the host that owns the Run starts its follow-up |
| Keys | `providers::TOKEN_CACHE` is per process, so a key changed in Settings stays stale in the daemon | a key save tells the daemon to drop that entry (the marker file is not rewritten when a key is only replaced, so its mtime can't be the signal) |
| Connectors | `connector_pool` is per process | the daemon keeps its own pool; count the extra MCP children before calling it done |

Then the rule widens: a standalone conversation goes to the daemon whatever
its provider. Mission attempts stay app-side for now (the Mission supervisor
is app-owned). The daemon never starts a model server; a local run whose
server is down fails at the gate with the usual message.

Until those parity rows land, a wider rule would silently lose subagents
and GitHub watches, so the rule widens last, not first.

**Done when:** an Anthropic Work conversation and an Ollama one, each with a
subagent and a `gh run watch` observer, finish with the window closed, and
quit → relaunch replays both.

### 2 · Usable models — one Rust answer

`models_usable_now()` beside `agent/routing.rs`, reusing its gate, returning
every candidate with `usable` and a reason (`No key`, `Server stopped`,
`Not signed in`, `No tool support`). Stars move from localStorage to a file
under app data so both clients read the same list. The desktop picker can
adopt the same "N not usable now" fold.

This is the model half of TODO.md's *Unified launch readiness* item (ready /
unsupported / needs login / offline / unknown, with reasons). Build it once,
there, and let the phone read it; it is not a second check.

### 3 · The companion door

An authenticated HTTP + server-sent-events API served by `klide ptyd`, not by
the app, because it has to answer with the window closed. It exposes the
daemon's existing operations, not new ones: list conversations, read a
transcript from a `seq`, start a turn, stop, answer a card, list usable models.
Coordination keeps its two doors; the companion is an observer of Runs, not a
third writer to the journal.

- **Reach:** listens on the Tailscale interface only (never `0.0.0.0`).
- **Pairing:** a QR code on the Mac carries a one-time code; the phone gets a
  device secret kept in its Keychain; the daemon keeps only its sha256. Paired
  devices are listed in Settings and revocable.
- **Policy:** Plan and Work modes only; a full-auto request from the phone is
  refused; prompts and secrets are never logged.
- **Conversation list:** the index lives in SQLite under app data
  (`conversation_store.rs`). The daemon reads it (WAL allows a second reader).
  The app stays its only writer.

### 4 · The phone app

Product and interface spec: [MOBILE_APP.md](MOBILE_APP.md) — screens, the mobile
type scale, states, and the slice order the app is built in.

Tauri 2 builds iOS from the same React code, so the companion reuses
`renderMessageBody`, the marks and the tokens, and Pierre stays on one stack.
TestFlight needs the Apple developer account, the same one the signed macOS
bundle (owed since v0.5.1) needs.

### Open questions

- **Push.** "Waiting on you" is worth a notification, but APNs needs a sender
  holding Apple's key. A minimal relay that sees only "conversation X needs
  you" is the likely answer. Until then the phone polls while open.
- **Scheduled wake-ups** stay parked behind the v0.6 foundations (CLAUDE.md).
- **Android** after iOS proves the shape.
