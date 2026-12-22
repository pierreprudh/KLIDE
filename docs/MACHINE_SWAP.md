# Machine swap — the Mac is home, the VPS is the night shift

Status: plan, 2026-12-01. Slice 0 shipped in #664. Related: [REMOTE_MACHINES.md](REMOTE_MACHINES.md),
[COMPANION.md](COMPANION.md), [MOBILE_APP.md](MOBILE_APP.md).

## The flow

| When | Where conversations run | What the person does |
|---|---|---|
| At the desk | This Mac — local models, instant files, Design mode, one checkout | Nothing new |
| Leaving | Live conversations move to the VPS, files and history with them | One action: **Hand over to klide-vps** |
| Away | VPS keeps working; the Mac may sleep | Talks to them from the phone (paired with the VPS) |
| Back | Conversations return with the VPS's changes | One action: **Bring back to this Mac** |

The VPS is not the default home. Running everything there would cost Klide its
local models (no GPU), its instant editor surfaces, and a single copy of the
files. The swap is the feature; the VPS only matters while the person is away.

Every conversation has exactly one **home machine** at a time. A move changes the
home; nothing runs in two places, so nothing has to merge live.

## Request a move from a conversation

On a Mac with Klide in Applications, open **Settings → General → From other
apps** and enable **Move conversations from CLI agents**. Check the status
beside each installed CLI and restart those sessions. Choose **Enable
remaining** after installing another supported CLI. The same setup is
available through `/Applications/Klide.app/Contents/MacOS/klide mobility`
with `status`, `enable` or `disable`. Turning it off removes the entries
Klide manages. It leaves custom servers and unrelated settings in place.

Ask “Move this conversation to klide-vps.” Substitute the exact machine
name saved in Klide. The agent calls `agent_request_move` once. The tool
only requests a review. The CLI may ask for permission to call it.

### General conversations

The Move card defaults to **General** when an external CLI starts without a
working directory, in your home folder or outside a Git project root.
If you started a casual chat inside a repository, switch off **Include files
from …** to move it to General. Leave it on to send the project as usual.

General carries the native session and conversation history, including any
tool results already recorded in the chat. It creates an empty workspace per
conversation. No project files, original Git history or repository remote
are copied. The Projects view groups these conversations under **General**.
Each chat reopens in its own folder under `~/.klide/General/`. Choosing
General does not grant trust to the source directory. Unknown sessions and
child sessions that cannot move independently still fail review.

### How each CLI identifies the conversation

- Codex supplies its thread ID with each MCP call. Claude Code supplies the
  session ID when it starts the MCP server.
- Vibe needs MCP and session logging enabled. Klide matches a unique receipt
  in Vibe’s post-tool journal to identify the session.
- OpenCode needs version 2 on both machines. A local plugin gets the session
  ID directly from OpenCode.
- Oh My Pi uses a local extension and requires a saved session.
- Copilot and Hermes use MCP. Klide matches the receipt to the native
  tool call and destination in the event log or message database. Hermes
  desktop CLI sessions can be recorded as `local`, `cli`, `acp` or `oneshot`.
- Antigravity uses MCP and a PostToolUse hook. It requires a CLI that
  includes the tool result in the hook and at most one local workspace.
  Native resume across machines still needs live verification.

After Move, the card updates an outdated Run host through the shared
verified installer and checks the same machine again. A machine without a
Run host still needs initial setup in Settings → Machines. For a missing CLI
the card offers a separate Install action for all eight agents on Linux and
macOS, and for Claude Code on Windows. The installer checks the executable
and initializes a new Hermes database only when absent. After installation
the card verifies the inventory and returns to review. Click Move again to
send the conversation. Cancel stops setup without sending anything.

Copilot, Hermes and Oh My Pi manage their own credentials. Verify model
access on the destination separately. Installing a CLI does not sign in or
copy credentials.

The optional Klide skill also supports the shell command `request-move` for
external Codex or Claude Code when MCP is unavailable. It requires exactly
one of `CODEX_THREAD_ID` and `CLAUDE_CODE_SESSION_ID`.

Kit has the same tool, with no setup. It is offered in a conversation of
its own in the Mac app. Side questions, subagents, Missions, schedules, the
terminal and conversations already on a machine do not get it. Your own words
are enough: “move to my VPS” finds klide-vps when it is the only saved machine
with that word. If several or none fit, Kit gets the saved names and can ask.
A conversation on a local model cannot move until it uses a hosted one.

Klide forgets the Codex or Claude Code session it was opened from, so a
command Kit runs cannot request a move of that other conversation.

Wait for the requesting turn to end. Review the conversation, project and
destination in Klide within five minutes. Choose **Move** to proceed. Leave
the source session idle. When the transfer finishes, choose **Open in Klide**
to continue here or **Close** to leave the conversation on the destination.
The verified history can open even without a GitHub origin or saved checkout
mapping. If it cannot open, choose **Retry opening** to recheck the destination
and reopen the history without repeating the move. Browsing remote
conversations still requires a matching GitHub repository or an explicit
mapping.

For Claude Code, open the paired phone’s conversation list and choose the
same title shown in the move review. Older imports without a saved title
use the first line of the first user message on an updated phone helper.

To verify a move, give the source a harmless test label, then ask for the
label and current execution location on the next turn. Klide records the
destination in the conversation when a move completes and records the return
on the Mac. Repeat after bringing the conversation back and moving it to the
same host again.

## What the field does (Dec 2026)

- **Orca** — `orca serve` on a server owns sessions; laptop and phone attach
  (QR pairing over Tailscale). No moving: where a session lives is chosen up front.
- **Claude Code** — `--teleport` pulls cloud → terminal only; "Continue in cloud"
  (Desktop) starts from the last push, uncommitted work stays behind;
  `/remote-control` needs the computer awake.
- **Superset / Paradev** — "Move to cloud" (PR #8780) uploads Claude Code's own
  session file and resumes it; workspace teleport between hosts in review;
  phone traffic goes through their paid relay.

Klide takes both halves: Orca's always-on runtime (the VPS's `klide ptyd`) for the
phone, Superset's carry-the-session for moves — plus uncommitted work, the
reverse direction, and a direct Tailscale link with no relay.

## Slices

### 0 · Mac → machine (shipped, #664)
Snapshot commit of the working tree (private index) pushed to
`refs/klide/moves/<id>`, Transcript paged over the Run host wire, root paths
rewritten, binding published last. Kit replays the full history.

### 1 · Carry the CLI's own session

Opening a remote conversation leaves its CLI session on the host. Moving it
changes which machine runs the next turn. Klide transfers files and history
between turns and can also copy a native session in either direction.

| Agent | Native session transfer |
| --- | --- |
| Claude Code | Copy the session JSONL into the destination project directory and translate workspace paths. |
| Codex | Locate the thread rollout by ID, translate workspace paths and restore the dated JSONL file. |
| Vibe | Transfer the checksummed session folder byte for byte. |
| OpenCode | OpenCode 2 exports and imports one native session. If the destination already has an older copy, Klide keeps it intact and resumes a verified copy under a new native ID. The Klide conversation stays the same. |
| Oh My Pi | Transfer the session JSONL with its title and translated project path. |
| Copilot | Transfer the selected session’s events.jsonl. Keep unrelated session directories private. |
| Hermes | Import active, uncompacted messages and tool calls into the initialized database in a transaction. Preserve an existing session by allocating a separate ID on conflict. |
| Antigravity | Snapshot only the selected conversation database and transcript, including committed WAL changes. Leave the global conversation index to the CLI. |

Klide selects the provider from the latest turn. Before the first Klide turn,
only a single unambiguous binding identifies a session. The destination needs
its own working CLI and sign-in. A missing session leaves the transcript
available for a fresh turn. An error copying a selected session can stop
the move. A running process is never transferred.

#### Adding mobility to a CLI

Register a resumable delegate in `src-tauri/src/delegate/mobility.json`.
Both the Run host and the frontend read this registry. The `client` selects
the user configuration, `identity` determines how to prove which conversation
called the tool, and `store` selects native session handling. Reuse an existing
implementation only when its format and identity checks apply. Leave a CLI
unregistered until all three work. Never accept a model-supplied session ID.

Test enable, repeat enable, removal, custom settings, stale or ambiguous
identity, busy sessions, interrupted imports, return and native resume.
The registry drives the setup and review tests. Add a readiness case to
`src/machineReadiness.cases.json` and verify the actual CLI can continue
a disposable session with its earlier messages on the destination.

### 2 · Bring back to this Mac

Choose **Bring back to this Mac** from the conversation's machine menu.
A running turn finishes first.

1. The host snapshots the worktree into `refs/klide/returns/<id>` and serves
   the transcript and any supported session.
2. The Mac fetches the snapshot onto `klide/returned/<id>`, restores history
   and the session, then switches ownership to the Mac.
3. The host archives the conversation and releases its worktree. If the host
   cannot be reached at this point, Klide remembers the pending release.

Klide applies the files automatically only if the checkout is clean and still
at the original commit. Otherwise the checkout stays untouched and the
returned branch holds the work.

### 3 · Hand over / bring back everything
One action in the rail foot: every idle conversation of the project moves
(running ones move when their turn ends — the #664 pending-move rule). The rail
shows each conversation's home with its machine mark, no chips or dots.
Pairs with #660's fallback: an unreachable VPS keeps conversations home.

### 4 · Phone door on the VPS
COMPANION.md slice 3, hosted by the VPS's `klide ptyd`: HTTP + SSE on the
Tailscale address only, QR pairing, sha256 of the device secret kept, full-auto
refused from the phone, versioned wire. The Mac pairs to the same door later, so
the phone can list conversations on whichever machine is reachable.

### 5 · Phone app
Tauri 2 iOS reusing the React message renderer. Xcode Simulator first (free),
own iPhone on a free account, Apple Developer Program only for outside testers.

## Rules

- One home per conversation; a move is refused while a turn runs on either side.
- A failed move leaves the conversation where it was (publish last, both ways).
- Nothing in the person's checkout is overwritten: work comes back only into a
  clean checkout at its starting commit, as reviewable uncommitted changes.
- Secrets never travel: `.env` stays out of snapshots, logins are made on the machine.
- Moves leave from macOS / Linux only (path rewrite assumes a Unix root).
