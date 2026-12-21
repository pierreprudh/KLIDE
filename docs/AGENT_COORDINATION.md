# Klide Agent Coordination

Klide owns inter-agent communication. It does not delegate identity, routing,
state, authorization, or durable delivery to an external service. MCP, a local
socket, and terminal-specific integrations are adapters into the same Rust
domain.

## Product promise

Every Run has a stable address. Coordinators can see whether it is working,
blocked, waiting, reviewing, or finished; send durable instructions and
questions; request cancellation; and receive a structured result with evidence.
The focused panel and a terminal's last line never decide identity or truth.

The design combines two useful patterns without adding a provider dependency:

- [Herdr](https://github.com/herdrdev/herdr) demonstrates process-owned agent
  identity, snapshot-plus-events clients, and atomic prompt/wait semantics.
- [Muse Code fan-out](https://github.com/meta-models/meta-model-cookbook/blob/main/04_muse_code/06_subagent_fanout/README.md)
  demonstrates explicit spawn, track, steer, stop, wait, and admit controls with
  isolated worktrees for write-capable agents.

Klide's Run and Mission vocabulary remains the domain. These projects are
design references, not runtime dependencies.

## Ownership boundary

| Layer | Owns | Does not own |
|---|---|---|
| Harness / Delegate adapter | Model turns, Tools, process lifetime, safe delivery boundary | Global inboxes or routing policy |
| Run coordination | Stable identity, normalized state, authorization, envelopes, cancellation intent, results, replay | Provider streaming or terminal emulation |
| Transcript | Detailed evidence emitted by one Run | Cross-Run delivery |
| Mission | Task graph, acceptance, attempt admission | Direct semantic transport |
| Project Memory | Reviewed reusable knowledge | Unreviewed coordination traffic |
| React | Snapshot presentation and operator input | Durable state or target selection by focus |

## Durable authority

One Workspace has one append-only journal:

```text
<main-checkout>/.klide/coordination/events.jsonl
```

Private Git worktrees resolve back to the checkout that owns the real `.git`
directory. A parent Run and write-isolated children therefore share one journal
without sharing one working tree. Reads never create `.klide/coordination/`;
the first accepted command creates it.

Each event line carries `schemaVersion`, a contiguous `seq`, a timestamp, and a
typed event. Replay is strict: malformed JSON, sequence gaps, future schema
versions, invalid lineage, illegal state transitions, unknown envelopes, or
impossible delivery transitions fail visibly. Klide never skips a damaged line
and invents a partial coordination state.

## Foundation command seam

The Rust core accepts provider-neutral supervisor commands:

| Command | Durable effect |
|---|---|
| `register_run` | Registers immutable Run identity, worker kind, lineage, and optional Mission link |
| `set_run_state` | Appends a validated normalized state transition |
| `send_envelope` | Queues an addressed semantic payload with correlation and evidence |
| `mark_envelope_delivered` | Records safe-boundary delivery to the addressed Run |
| `acknowledge_envelope` | Records that the recipient consumed the envelope |
| `request_cancel` | Records authorized cancellation intent |
| `publish_result` | Publishes one structured Run outcome and its artifacts |

This generic command seam is trusted local supervisor IPC. An MCP or socket
adapter must authenticate its caller and construct the actor in Rust. It must
never pass through an arbitrary remote `actor` field.

## Authorization

- The operator may address, transition, or request cancellation for any
  registered Run in the open Workspace.
- A Run may publish normalized state only for itself.
- A Run may exchange envelopes with any Run registered in the same Workspace
  journal: itself, its parent or children, Mission peers, and independent
  top-level conversations opened side by side. Two AI panels are peers the
  way two Claude Code sessions on one machine are. A Run in another Workspace
  is never visible.
- `agent_list` labels each visible Run `self`, `parent`, `child`,
  `mission_peer`, or `peer`, says whether it is live, and names its worker
  kind (`harness` or `delegate`). A message to an idle Harness peer waits in
  its inbox; the receiving operator's approval wakes that conversation with a
  no-text turn. A Delegate is never woken: it reads approved mail when it
  calls `agent_wait`.
- A Run may request cancellation only for itself or a direct child.
- Registration requires an existing parent, preventing cycles and ambiguous
  lineage.
- Mission Runs carry both `missionId` and `missionTaskId`, or neither.

These rules hold given an honest supervisor. The native Harness binds the
actor to the running Run's own id, so no Tool argument can impersonate another
Run. The generic `coordination_apply_command` IPC takes the actor from its
payload and is trusted local supervisor input only. The embedded MCP adapter
(`mcp_server.rs`) binds identity the same way: it relays each call over
loopback to the coordination bridge (`coordination_bridge.rs`) in the app
process, which looks the PTY session up in a map filled at spawn to learn the
Run id and Workspace the call acts as. Its request vocabulary has no actor
field and no journal path to pass through.

Neither the port nor the binding may be treated as durable. A Delegate PTY is
hosted by the ptyd daemon and outlives the app, so a restart moves the bridge
to a new ephemeral port with a new token and an empty session map while the CLI
keeps calling. Two rules close that: the child is told the path of
`coordination-endpoint.json` and its own session id rather than a URL, and
resolves the live port and token from that file on every call; and a request
naming an unbound session is rebuilt from that session's own spawn record on
disk, once, then remembered. A session whose record shows an exit is never
recovered — a dead PTY acts as nobody.

## Delivery semantics

An envelope progresses monotonically:

```text
queued → accepted → delivered → acknowledged
   ↘ declined
```

`queued → accepted` is the receiving side's review: another agent's words never
reach a conversation unreviewed. The operator answers an inline card (or has
welcomed that peer for the rest of the run); a reply to a question the receiver
itself asked, a message from the operator, and self-talk are accepted at once.

`idempotencyKey` makes send retries safe, while the journal gives each
accepted intent exactly one projection. Native delivery retries until a
successful provider request; Delegate delivery has the transport limitation
described under [Message quality](#message-quality-routing-and-receipts). The recipient Run
id is immutable, so a replacement process, panel, or Delegate session cannot
accidentally satisfy another Run's delivery.

The native Harness projects accepted (and delivered-but-unacknowledged)
envelopes only between provider turns, never during streaming or Tool
execution. A successful provider request acknowledges that projection; a
failed request retries it at the next safe boundary. A Delegate has no turn
boundary Klide owns, so delivery is pull: `agent_wait` over MCP returns
accepted mail and marks it delivered and acknowledged in the same call, since
handing the text back over the wire is the read. PTY bytes are never used for
delivery.

`delivered` means "about to be read", on both doors. The turn boundary hands
the model every accepted envelope, so it marks them all (`ops::take_inbox`).
A wait — native or over MCP — hands back only the envelopes that answered it,
so it marks only those, delivered and then acknowledged in the same call
(`ops::wait`); accepted mail the wait did not match stays `accepted` and gets
its own delivery later. The Harness door used to mark everything accepted as
delivered on every wait poll, so the journal claimed a Run had read mail its
model never saw; the rule above is the one both doors now follow.

Every door renders mail through one module, `agent/delivery.rs`: the turn
boundary, an `agent_wait` result, the replies inside a send receipt, and the
Delegate bridge's `agent_wait`. A preamble says once that none of it was
written by the operator, and each envelope sits inside a fence closed by a
random nonce minted for that delivery (re-minted if any body contains it), so
a body cannot end its fence and write a line that looks like an operator
header. At the turn boundary the delivery goes *in front of* the operator's
message, so the operator's words are always the last user turn. Background
observer completions ride the same delivery — except on a full-auto turn,
which leaves them pending for the observer's own Plan follow-up, because
command output never rides a turn that runs commands unasked. A wake turn
keeps the conversation's own Mode.

## Two doors, one core per operation

The operations a Run performs here — `agent_list`, `agent_send`, `agent_wait`,
`agent_cancel`, `agent_read_result`, `agent_feed`, `agent_peek` — are each one
function in `coordination/ops.rs`, taking an actor the door has already
authenticated (Run id + Workspace root) and returning a structured result:

| Operation | Core | Returns |
|---|---|---|
| `agent_list` | `ops::list` | `Vec<PeerRow>` — relation, state, live, worker kind, label |
| `agent_send` | `ops::send` | `CoordinationSendReceipt`, including the idempotent-retry lookup and the optional reply wait |
| `agent_wait` | `ops::wait` | `WaitOutcome::Delivered(mail)` or `TimedOut`; one clamp (1–120 s, default 30), one delivered rule, one wake |
| `agent_cancel` | `ops::cancel` | `CancelOutcome` — recorded, and whether a live Run was signalled |
| `agent_read_result` | `ops::read_result` | `Option<CoordinationResult>` |
| `agent_feed` | `feed::read` | the workspace feed as text ([WORKSPACE_FEED.md](WORKSPACE_FEED.md)) |
| `agent_peek` | `ops::peek` | the recent part of another conversation, fenced like mail |

### Looking without interrupting

`agent_peek` answers "what is it doing, and why?" from the other
conversation's transcript, so the other agent is never asked and never waits.
`coordination/peek.rs` renders the last messages, the reply being written, the
steps of the current turn and what it waits for, inside fixed limits. Tool
output is left out; a step is its one-line summary.

- **Who:** any Run `agent_list` shows, so the same Workspace only. It needs no
  approval; it reads, and the text comes back in the delivery fence.
- **Told to the operator:** the read is a `Peeked` fact in the feed. The
  conversation that was read shows "… looked at this conversation" at its next
  Kit turn boundary, or at a CLI's next observed step. Its model is not told.
- **From `/btw`:** a side question gets `agent_list` and `agent_peek`, and no
  other coordination Tool. Its context names the parent Run. A child looking
  at its own parent leaves no notice.
- **Not covered:** a CLI in a terminal tab and a Run on another machine write
  no transcript here. The tool says so and points to `agent_send`.

`ops::perform` runs one `Operation` (parsed from a tool call by
`Operation::from_tool_call`, or mapped from the bridge wire) and renders it
as one `OpReply { text, value }`, so a Harness Run and a Delegate read the
same sentence for the same outcome. A result is handed over as its JSON
record rather than prose: status, summary, artifacts and source references
are exactly what the reader acts on, and a rewording loses the artifact list.
`ops::tools()` is the one schema source: the Harness registry rewraps each
entry as a function schema, the MCP server lists them untouched, and a test
asserts the two are the same objects.

What differs per door is what only a door knows, behind two small seams:

- `CoordinationHost` — the journal's apply/snapshot, "is this Run live?",
  and "signal this Run's cancellation". The Harness implements it over its
  supervisor (live handles, cancellation tokens); the bridge over the store
  plus the app's hooks (`is_live`, `cancel`).
- `Park` — how the door blocks between two reads while a wait is open. The
  Harness parks on the async journal `watch` beside the Run's cancellation
  token; a bridge request thread parks on the journal's condvar and is never
  cancelled. Both wakes are the same `Journal::announce`, and the 2 s floor
  only bounds how late another process's append is noticed.

Each door therefore keeps two jobs: bind the actor (the Harness from
`ctx.id`, the bridge from the PTY session it authenticated) and wrap the reply
in its transport (`ToolResult`, `BridgeResponse`). Nothing in either door
decides what an operation does, and the security rules (actor never from a
request field, a reply reverses its route, one answer per envelope, receipts
read from the journal) stay where they are enforced: in the journal core,
before an event is appended. `agent_cancel` reached the Delegate door this
way for free — the bridge authenticates the session, and cancel is a journal
command with the same visibility rule as the rest.

`both_doors_perform_every_operation_with_one_effect_and_one_text`
(agent/mod.rs) runs one scenario through both doors and asserts identical
journal state and identical rendered text for every operation, including the
error sentences.

## Snapshot and event cursors

Consumers follow one race-free pattern:

1. Call `coordination_snapshot`.
2. Render its Runs, envelopes, cancellations, and results.
3. Read `coordination_events` from the snapshot's inclusive `nextSeq` cursor.
4. Fold returned events and continue from the next cursor.

React can remount, an MCP connection can reconnect, and Klide can restart
without losing the coordination model. The journal, not an in-memory bus, is
the recovery contract.

## Result versus memory

A Coordination result is the Run's structured report:

- terminal or partial status;
- concise summary;
- files, commits, diffs, Transcripts, or Memory artifacts;
- source references back to evidence.

It may feed a Mission dependency or a Project Memory draft. It is not itself
Project Memory. Reusable knowledge still crosses the explicit review boundary
owned by the Memory Engine.

## PR sequence

### PR 1 — Coordination foundation

- Rust-owned command/event model and strict append-only replay;
- normalized Run state and lineage-scoped authorization;
- durable, idempotent envelope delivery projection;
- cancellation intent and structured results;
- snapshot and cursor-based event commands;
- main-checkout store resolution for private worktrees;
- TypeScript wire mirror, JSON Schemas, tests, and website-ready visuals.

### PR 2 — Native Harness integration

- register native Runs and publish normalized state/results from Agent events;
- expose lineage-scoped `agent_list`, `agent_send`, `agent_wait`,
  `agent_cancel`, and `agent_read_result` Tools;
- inject queued envelopes only at safe turn boundaries;
- atomically send-and-wait for an exact envelope reply;
- render contact actions in the transcript and durable traffic in Mission
  Control.

### PR 3 — Write-capable children and Missions

- give every write-capable child a private branch and Git worktree;
- expose steering, cancellation, status, and result admission in Mission
  Control;
- attach accepted predecessor results to dependent Task prompts;
- validate and admit artifacts before merge.

### PR 4 — Embedded MCP and Delegate adapters (shipped 2026-09-10, PR #93)

- expose identity-bound list/send/wait/cancel/result Tools over embedded MCP —
  `klide mcp coordination`, the app binary as a stdio child of the CLI, plus
  `agent_publish_result` because a CLI has to say when it is done
  (`agent_cancel` joined the MCP list with the one-core-per-operation
  refactor, 2026-09-30);
- relay over loopback HTTP to the in-app bridge rather than a socket: the
  journal has one writer gate and one change event, both in the app process;
- map Delegate idle/blocked/waiting status hooks and PTY exit into normalized
  state (an interactive thread rests in `waiting`, a Mission attempt is
  terminal);
- wire per CLI behind `Delegate::mcp_wiring` — Claude Code `--mcp-config`
  file, Codex `-c mcp_servers.klide.*`, OpenCode `OPENCODE_CONFIG`; headless
  Focus turns carry the same wiring and pre-allow `mcp__klide`;
- PTY input is never a delivery channel; delivery is pull via `agent_wait`.

Still open from this PR: waking an idle Delegate on accepted mail (a Stop hook
that blocks with the inbox as its reason); re-binding Delegate sessions after
an app restart (the bridge port changes while ptyd sessions live on);
reconnect and duplicate-delivery tests against a real CLI.

## Testing the chain without the GUI

The first dogfood of the MCP adapter cost an afternoon of restarts because the
only way to see whether a Delegate had its tools was to ask the model. Two
tests in `mcp_server.rs` now stand in for that:

- `mod chain` runs a real MCP message through the real loopback bridge into a
  real journal on disk, and asserts the envelope it writes is stamped with the
  bound session's Run id even when the tool arguments claim another. It runs in
  the normal suite.
- `the_real_mcp_child_process_serves_the_bridge` spawns the app binary the way
  an MCP client does and speaks JSON-RPC to its stdio, which is the only way to
  prove `KLIDE_COORD_URL` survives a filtered child environment. It needs the
  binary, so it is opt-in:

```bash
cargo build && cargo test --lib -- --ignored the_real_mcp_child
```

A third test closes the loop through the real CLI. It writes the MCP config the
way the spawn does, invokes `claude -p` with the real argument builder, and asks
the model to send a peer a message — then asserts the **journal**, not the
prose: an envelope from the bound Run id, queued for review. That is what pins
the one thing the others cannot, a CLI's own permission layer accepting
`mcp__klide` on a turn with nobody there to approve it. It needs the binary, the
`claude` CLI, a subscription and the network, and it spends a few cents:

```bash
cargo build && cargo test --lib -- --ignored a_real_claude_code_turn
```

Verified green on 2026-09-11, ~50s for the turn.

## Foundation success criteria

- A fresh process reconstructs the same snapshot solely from the journal.
- Private worktrees share one inbox without sharing file mutations.
- Runs in one Workspace can message one another; nobody but the operator, the
  Run itself, or its parent can cancel it.
- Duplicate retries do not append duplicate envelopes or results.
- Only the addressed Run can deliver and acknowledge an envelope.
- Terminal state cannot reopen.
- Interior corruption or a logically impossible journal fails closed. A torn
  final line, the one artefact a crash between write and flush can leave, is
  dropped by readers and trimmed by the next writer, exactly as the run
  Transcript handles it.
- A journal that cannot be read never stops a Run: that turn is delivered
  without an inbox and the reason is logged. Every Run with a Workspace
  registers, whatever its Mode, provider, or model. Chat carries the
  coordination Tools and nothing else — no file, shell, or memory Tool — so a
  Chat thread can be addressed and can answer while still touching nothing in
  the project.

## Message quality: routing and receipts

A new Run-authored reply must reverse the original route: if A sends an
Envelope to B, only B can reply to A using that Envelope's `replyTo` id.
Knowing the id does not let C enter the exchange or bypass A's review gate.
The trusted operator may answer on B's behalf, and a wait pinned to the sent
Envelope accepts that answer. Operator-authored mail has no Run address to
reverse onto, so only the other half of the rule binds it: the Run the operator
wrote to may answer, and that answer still waits for the receiving side's
review. Enforcement happens before a new event is appended; historical journals
keep their existing replay rules.

A Run-authored reply skips the asker's review because the asker invited it, so
it is held to what was invited: its kind must be `answer` (an omitted kind
defaults to `answer` when `replyTo` is set), and a Run may answer one envelope
once. A second reply is rejected with "Already answered; send a new message (it
will be reviewed)." — the follow-up goes as a new envelope and waits for review.
Operator-authored replies are exempt from both rules.

Both the native Harness and embedded MCP use `send_receipt` in the Rust
coordination core. It reads the sent Envelope's actual delivery state from a
snapshot, including when an idempotent retry appends nothing. It separately
reports whether this call waited for and received a reply. A timeout does not
cancel, resend, or move the message back to `queued`.

The full contract is in [KLIDE_COORDINATION_SCHEMA.md](KLIDE_COORDINATION_SCHEMA.md#send-receipt).

This change does not add automatic Delegate wakeups or change permission
policy. Delegate delivery still occurs through `agent_wait`; the native
Harness still delivers at its safe turn boundary. A Delegate wait records
acknowledgement before the HTTP response reaches its caller, so connection
loss can still leave a consumed message whose response was not received.
Reliable acknowledgement across transport failures remains separate work.

## Approved Mission orchestration

Goal Harness Runs and MCP Delegates also expose `mission_orchestrate`: list
approved tasks, dispatch one using its frozen execution settings, and inspect or
wait for an exact attempt. Repeated dispatch returns the existing Run ID.
See the [workflow, evidence contract, and current isolation limits](MISSION_ORCHESTRATION.md).
