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
Today a moved Claude Code conversation cold-starts on the machine with the
history folded into its prompt. The CLI's own session is the better context
(its tool results, its cache, its compaction).

- **Mac:** the conversation's session id comes from the in-memory
  `delegate::chat` session map, or the seed it was opened with (`klide://resume`).
  Read `<claude home>/projects/<encoded cwd>/<id>.jsonl`, page it like the Transcript.
- **Host:** write it under the host's Claude home for the worktree's encoded path,
  rewriting the root like `rewrite_root`; record `runs/<id>.cli-session`
  (`{provider, session}`).
- **Turn on the host:** when the request has no `delegate_session`, seed it from
  `<id>.cli-session` → `claude --resume <id>`. A missing or rejected session falls
  back to today's cold fold.
- Claude Code first; Codex / OpenCode keep the cold fold until their session
  stores are mapped.
- **Unlocks:** this terminal session → `/klide` → Klide → move.

### 2 · Bring back to this Mac
Mirror of slice 0, from the same "Where it runs" menu (**On klide-vps ⌄ →
Bring back to this Mac**; a running turn comes back when it ends).

- **Machine:** snapshots the worktree on top of its own commits into
  `refs/klide/returns/<id>` (`RemoteExportPrepare`), serves the Transcript
  (`RemoteRead`) and Claude Code's session (`RemoteSessionRead`).
- **Mac:** fetches the snapshot onto the branch `klide/returned/<id>`, pulls the
  history and session with the machine's root rewritten to the Mac's, stages
  the Transcript — nothing local changes yet.
- **Machine lets go** (`RemoteRelease`): its Transcript files move to
  `runs/.returned/<id>-<ms>/`, the worktree goes; the returns ref stays as the backup.
- **Mac publishes:** Transcript, session (next turn resumes it), binding removed last.
- **Files:** applied to the checkout only when it is clean **and** still at the
  commit the machine started from — then the machine's commits fast-forward and
  its uncommitted work arrives uncommitted, so the Git panel is the review.
  Otherwise the checkout is left alone and the toast names the branch.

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
