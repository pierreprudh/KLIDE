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

Ask “Move this conversation to klide-vps” using a machine name saved in
Klide. In Klide, the agent uses `agent_request_move`. For external Codex and
Claude Code on macOS, install the bundled Klide skill under **Settings →
General → From other apps**. Refresh an older copy by toggling it off and
on after updating Klide. The skill runs the installed app’s `request-move`
command with the current shell’s session identity. It needs exactly one of
`CODEX_THREAD_ID` and `CLAUDE_CODE_SESSION_ID`. No global MCP setup is needed.

Wait for the requesting turn to end. Review the conversation, project and
destination in Klide within five minutes. Choose **Move** to proceed. Leave
the source session idle. Klide opens the transferred external conversation
automatically, even for a local Git project with no GitHub origin or saved
checkout mapping. If Klide reports a completed move but cannot open the
conversation, choose **Retry opening**. This checks the destination again
and reopens the transferred history without repeating the move. Browsing
remote conversations still requires a matching GitHub repository or an
explicit mapping.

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

Klide selects the provider from the latest turn. Before the first Klide turn,
only a single unambiguous binding identifies a session. The destination needs
its own working CLI and sign-in. A missing session leaves the transcript
available for a fresh turn. An error copying a selected session can stop
the move. A running process is never transferred.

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
