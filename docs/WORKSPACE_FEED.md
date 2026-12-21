# Workspace feed — live conversations keep up with each other

> Every live conversation keeps up with the others: a shared workspace feed, so
> nobody works blind and you never play messenger.

Status: slices 1–2 built 2026-12-12. Slice 2 records a Delegate's own writes
(Claude Code `Write`/`Edit`/`MultiEdit`/`NotebookEdit`, Codex `apply_patch`,
OpenCode/omp `write`/`edit`/`patch`, Vibe/Gemini `write_file`/`replace`…)
from its observed tool calls (`feed::edited_paths`); a write made through its
shell is not seen. Slice 1 (`src-tauri/src/coordination/feed.rs`).
Facts are Kit's edits, editor saves, and the journal's started / reported
Runs. **Push little, pull the rest** (decided 2026-12-12, after the first live
test): Klide pushes into a turn only a collision — someone else touched a
file this conversation changed (≤ 800 bytes, news ≤ 2 h old, once per
cursor), and the operator sees the same push as one quiet "Heads-up" line
in the conversation (a `SteeringInjected` marker prefixed `Heads-up: `, never
replayed to the model). Everything else is read on demand with `agent_feed` (both doors,
default last 2 h, at most 24 h, ≤ 4 KB), which moves no cursor. A long
session's context stays clean: most turns get no block at all, and the
compactor folds old blocks away with the rest of the turn. On disk
`feed.jsonl` trims itself past 1 MB to a day of news (≤ 512 KB), and cursors
quiet for a day are deleted. Decisions: on by default, Chat mode included.

## The problem

You work on one project with several conversations at once: Kit refactoring the
auth API, Claude Code fixing the login page, you editing in the editor. Today
each of them only learns what the others did by stumbling on it, or by you
relaying it. Agent mail (`agent_send`, [AGENT_COORDINATION.md](AGENT_COORDINATION.md))
exists, but it is *directed* and *deliberate*: an agent has to decide to write,
and you review each message. Nobody uses mail for "keep each other posted".

Project Memory is the answer for *after* a conversation (the handoff report).
The feed is the answer for *during*: ambient news between conversations that
are running at the same time.

## The shape

One workspace, one feed. A feed entry is either:

| Kind | Who writes it | Example | Trust |
|---|---|---|---|
| **Fact** | Klide, observing | "Codex · *fix login* edited `auth.rs`, `session.ts`" | Klide wrote it: no review |
| **Announcement** | An agent, on purpose (`agent_post`) | "Renaming `refreshToken()` → `renewSession()`; don't call the old name" | Another agent's words: quoted, never instructions |

Facts cost the agents nothing, which is why they come first: an agent that
forgets to announce still shows up in the feed.

### Facts Klide records

| Fact | Source today |
|---|---|
| Conversation started (label, goal line) | journal `RunRegistered` + first user message |
| State changed (working / waiting / done / failed) | journal `RunStateChanged` |
| Finished, with its summary | journal `ResultPublished` |
| Files a Kit run changed | applied write tools / `DiffProposal` (Harness) |
| Files a Delegate changed | tool rows parsed in `delegate/chat_stream.rs` (`file_path` / `filePath`); fallback: dirty-set bracket per turn (`agent/artifacts.rs`) |
| You saved a file in the editor | `write_text_file` (`lib.rs`) |
| A commit landed | worker auto-commit; later a HEAD watcher |
| A PR from a run merged | `git/outcomes.rs` (later slice) |

Consecutive edits by one conversation collapse into one entry per turn
("edited 4 files: `auth.rs`, …"), so the feed stays a feed and not a log.

### Storage

`<main-checkout>/.klide/coordination/feed.jsonl`, beside the journal, not in it.
Only facts the journal does not already hold go there (edits, saves, later
announcements); "started" and "reported" are read from the journal's
`registeredAtMs` and `publishedAtMs` when the digest is built. A Run's cursor
is `feed-cursors/<run id>.json` (the time it was last handed a digest).

- The journal is the authority and replays strictly; a high-volume, best-effort
  news stream does not belong in it (a new event variant would also make older
  binaries refuse the journal).
- The feed is news: append-only, lenient on read (a torn line is skipped),
  rotated past a size cap. Losing it loses news, never state.
- Worktrees resolve to the main checkout, like the journal, so a worker in its
  own worktree posts to the same feed.

## How a conversation receives it

**Kit (native Harness)** — at each turn boundary, the same point where accepted
mail is delivered (`ops::take_inbox`, `agent/mod.rs`), Klide adds one block in
front of your message:

```text
Elsewhere in this project since your last turn (from Klide, not from you):
- ⚠ auth.rs was also edited by Claude Code · fix login (2 min ago)
- Claude Code · fix login: "Renaming refreshToken() → renewSession()" (announcement)
- You saved src/session.ts in the editor
- Codex · add tests finished: 12 tests added, all passing
```

- **In the conversation, never the system prompt**, so prompt caching holds.
  The block is recorded in the transcript (like the `SteeringInjected` marker),
  so a resumed request replays the exact same bytes.
- **Per-run cursor**: each run remembers the last feed entry it was shown; it
  never sees an entry twice and never sees its own.
- **Only collisions are pushed** (~800 bytes): a file this run wrote that
  another conversation or the operator also touched. The block names
  `agent_feed` for the rest. No collision → no block at all.
- Rendered through `agent/delivery.rs`, fenced like mail, so a quoted
  announcement can't fake an operator line.

**Delegates (Claude Code, Codex, OpenCode)** — Klide can't touch their turn
boundary, so:

- the same digest is prepended to the prompt of their **next turn**;
- mid-turn they can pull it with the MCP tool `agent_feed`.

Waking an idle Delegate when news arrives is a separate slice (see
[AGENT_COORDINATION.md](AGENT_COORDINATION.md), Stop-hook wake).

## Tools (one definition in `coordination/ops.rs`, both doors)

| Tool | Change | Returns |
|---|---|---|
| `agent_list` | built (slice 2) | adds `recentFiles` (≤ 5, last 2 h, newest first); the existing `label` is already the opening request |
| `agent_feed` | built (slice 1) | the last `minutes` (default 120, max 1440) of activity elsewhere, collisions first; reading moves no cursor |
| `agent_peek` | built | the recent part of one conversation ([AGENT_COORDINATION.md](AGENT_COORDINATION.md)); recorded here so its operator is told |
| `agent_post` | new | one announcement, ≤ 280 chars, optional `files: []` for relevance |

Kit gets them natively, Delegates over `klide mcp coordination`, same objects,
same sentences (the two-doors rule).

## Trust and safety

- Facts are written by Klide from what it observed; no review.
- Announcements are another agent's words. They are shown quoted and labelled,
  never as instructions, and carry no action: an announcement can't ask a
  conversation to run, send or cancel anything. Directed requests stay mail,
  with your review card.
- One announcement per turn per run; you can mute a run's announcements.
- Same workspace only. A `claude` launched outside Klide is not on the feed:
  identity still comes from the session Klide spawned, never from the request.

## Collisions

When a fact says run B edited a file that run A read or wrote in this
conversation, A's next digest puts it on top with ⚠, and B's does the same for
A. Later: a toast to you when two live conversations write the same file.
A warning, not a lock — advisory leases (MCP Agent Mail) are out of scope.

## Slices

1. **Facts + Kit digest.** `feed.jsonl`, run lifecycle + Kit file writes +
   editor saves, turn-boundary block with cursor and budget. Proves the feed is
   worth reading before any agent can write to it.
2. **Delegate facts + MCP.** Delegate file edits from `chat_stream`, richer
   `agent_list`, `agent_feed` on both doors.
3. **Announcements.** `agent_post`, quoting, rate limit, mute.
4. **Delegate next-turn digest.**
5. **Collision toast** for you, and commits / merged PRs as facts.

## Acceptance

- Two Kit conversations in one workspace: A edits `auth.rs`; B's next turn shows
  "A edited `auth.rs`"; B's turn after that does not repeat it.
- A resumed conversation sends byte-identical earlier requests (cache test).
- B touched `auth.rs` earlier → the entry carries ⚠ and comes first.
- A worker in its own worktree shows up in its parent's digest.
- Slice 2: a Claude Code conversation calls `agent_feed` and sees Kit's edit.

## Open questions

- Is the digest default-on for every conversation, or opt-in per conversation
  until it proves itself? (Recommendation: default-on, it stays silent when
  nothing happened.)
- Does Chat mode get the digest? It already carries coordination tools only.
- Should finished conversations' facts age out of the digest after a while
  (e.g. 2 h) even if unseen?
