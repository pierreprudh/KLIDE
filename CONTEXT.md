# Klide

The domain language of Klide — a minimalist AI-first IDE. One context for the whole repo: the editor shell, the agent harness, and Mission Control all share these terms. Architecture reviews and design discussions use this vocabulary; when code disagrees with it, the code is what drifts.

## Core product principle: harness and model independence

Klide should let the user choose the agent runtime and the intelligence that
powers it independently: **any supported harness with any compatible model**.
The native Harness or a Delegate supplies the coding workflow and tools; the
model's Provider supplies intelligence through an API, a local server, a
self-hosted endpoint, or a subscription. Changing the intelligence source must
not silently change the selected agent runtime.

The agent picker selects the runtime. The model picker selects the intelligence
source and model for that runtime. Availability depends on the runtime's actual
capabilities, installed software, reachable endpoints, and authentication.
Adapters must expose supported combinations and explain restrictions; they must
not imply that every external CLI accepts every model.

Current implementation: the native Harness supports its registered model
Providers. Claude Code, Codex, OpenCode and Hermes have independent intelligence
source/model choices for supported combinations, persisted per Conversation.
Claude Code and Codex use Klide's loopback adapters for other API wires;
OpenCode uses provider configuration and Hermes its own backends. Unsupported
pairs stay visible with a reason; Amp chooses its own models. Remote Claude
Code over SSH/tmux does not carry routed intelligence. This is not universal
compatibility or live verification of every combination.

## Klide UI guidelines

The interface uses the native system font stack (San Francisco on macOS).
The wordmark uses locally bundled Inter through a separate brand font token.
Monaspace remains the code font. Preserve the existing light and
dark themes; the Deep Sea palette exploration was rejected. Logo integration
is deferred. The reference draft is `BRAND_GUIDELINES.md`.

Settings use rounded, grouped panels, following the Machines page and the
rounded settings reference approved by the user. This is the default Klide
visual language for new UI and future revisions of existing UI.

- Apply the light-grey and white palette across the whole app: chrome, rails
  and sidebars use #F5F6F7 (`--bg`); content, editors, terminals and panels use
  #FFFFFF (`--bg-elevated`, `--editor-bg`, `--terminal-bg`, `--bg-panel`). Use
  cool neutral borders. No beige, cream, parchment or warm off-white UI
  backgrounds, including theme variants, popovers, welcome screens and viewers.
  Keep accents for interaction and semantic information. Preserve the dark
  themes and colours belonging to user content, artwork or service logos.
- Group related settings in one panel with a 20px corner radius, a theme-aware
  panel background, a soft border and a subtle shadow. Separate rows with fine
  dividers. Keep section headings outside the panel.
- Let page titles stand alone by default. Add a subtitle only when it gives
  useful context beyond the title; avoid automatic title-and-subtitle templates.
  Keep explanations beside the specific controls they clarify.
- Give rows generous spacing (about 24px vertically and horizontally). Put the
  setting name and a muted description on the left, and its control on the
  right. Stack controls below the description when space is limited.
- Use rounded controls (12px corners), readable labels, and restrained status
  colours. Keep toggles pill-shaped. Reuse the shared Settings Panel/Row
  primitives and design tokens instead of styling each page independently.
- Use subtle chevron icons where they clarify a dropdown, submenu, or
  expandable group. They are functional affordances, not decoration: do not
  append them to every row or use the browser's filled triangle markers.
  Text controls such as Details, Hide details, Show or Hide are also suitable.
  Use full arrow icons for directional navigation or external destinations,
  rather than as substitutes for dropdown chevrons.
- Preserve keyboard access, visible focus, accessible control names and
  expanded state. Apply the same layout in light and dark themes.
- Show service logos where they help identify a connection (for example,
  Tailscale in the VPN section), with clear sections for distinct concerns.

The shared implementation is `src/components/settings/controls.tsx` and
`src/components/settings/settings.css`; Machines uses the same panel and
control radii. These guidelines take precedence over older comments describing
flat, borderless Settings sections or a blanket ban on chevrons.

## Language

### Workspace

**Workspace**:
The single folder open in Klide. Native file Tools resolve paths against it and enforce their rooted-path checks. Shell commands, terminal sessions, approved external-path operations and Remote checkouts have separate boundaries; this is not a claim that every process is unable to access files outside it.
_Avoid_: project, folder, root dir

**Workspace-rooted**:
The invariant that a path resolves inside the workspace, checked before any read or mutation. Enforced by the Workspace module (`src-tauri/src/workspace.rs`): commands and tools receive a `Workspace` value and resolve paths through it — there is no other sanctioned way to touch the filesystem from a path string.
_Avoid_: sandboxed, path-validated

**Open file**:
A file with a tab in the editor (`src/openFiles.ts`): its absolute path plus the Workspace it was opened from, where it is read, watched and saved even when another Workspace is open now. Every way to open one names a path and lets the module read it, so a file has one tab however it was reached. Text the person typed is never replaced by the disk; a file that moved on under edits is flagged, and saving it asks first. Every save is a **Guarded write**.
_Avoid_: buffer, document (that is a **Document**)

**Guarded write**:
A write that says what its writer last saw (the exact text, or that no file was there) and lands only while that is still true. Otherwise nothing is written and the writer gets a conflict. The Workspace module owns the one implementation: accepted edits, workbooks and saves from the window all go through it.
_Avoid_: optimistic lock, safe save, compare-and-swap

### Agent execution

**Run**:
One agent working toward an outcome in the workspace, from start to done / error / aborted. Tracked on Mission Control whatever its source — Klide's own harness or a delegate.
_Avoid_: job, session, execution

**Harness**:
The Rust loop that drives a Klide-native run: provider streaming, tool dispatch, transcript writes, cancellation. There is exactly one; UI surfaces observe it, they don't reimplement it.
_Avoid_: agent loop, runner, executor

**Run host**:
The one door a Run passes through to be admitted, placed, controlled and
listed, whichever process runs its loop — the app, `klide ptyd` for a
background subscription conversation, or `klide scheduled` for a Schedule. It decides the host once (`placement`),
claims the conversation under one lock, spawns the Harness loop, writes the one
terminal event for a loop that left without settling, answers a card, and holds
the one definition of "active". Manual Conversations use the app's failure
budget whatever host runs them. Schedules dispatch from the persistent local
service and stop repeats after a failed occurrence until explicit retry. The
hosts (`TauriSupervisor`, `daemon::RunHost`) are adapters around it.
_Avoid_: second supervisor, per-host admission, remote fallback, background runner

**Schedule**:
A saved clock trigger with its own instructions, Workspace, agent/model, and
Run history, managed from Mission Control's Scheduled tab. Each occurrence starts a
fresh standalone Run through the existing Run host. One-time or fixed-interval;
repeats skip missed intervals and wait for the previous occurrence to settle.
A persistent per-user local service owns the clock on this Mac, even when
Klide is closed, while the Machine is awake and the user logged in. Overdue
work starts once after waking or logging in. A Schedule does not
preserve temporary full-auto command authority. An uncertain dispatch after
a crash requires explicit retry, so recovery never automatically repeats
possibly completed work. Cancelling a Schedule revokes future occurrences;
Stop controls a Run already launched. Schedule history keeps the Run id, due
time, start/finish times, execution target, status and error for each occurrence.
This Mac is the available target; Remote machine selection awaits VPS support.
Schedules are
independent of manual Conversations. See `docs/SCHEDULED_RUNS.md`.
_Avoid_: scheduled worker, second executor, cron daemon

**Machine**:
The computer a Run host runs on: this Mac, or a Remote machine. The app is
only ever on this Mac; what moves is where the Run's loop, shell and files
are. A Conversation's Run happens on one Machine at a time.
_Avoid_: box, host (that is the Run host, a process), environment

**Remote machine**:
A computer Klide reaches over SSH — a rented server (VPS), Mac or spare
PC — with its own Machine logins and Remote checkout, which can stay on when
this Mac sleeps. New Claude Code, Codex, OpenCode and Vibe Conversations use a native SSH transport to
`klide ptyd`, selected through Where it runs and configured in Settings → Machines.
The remote Run host persists events for replay and resumed streaming, owns
execution and supplies remote changes. Existing tmux Conversations retain their
terminal attachment. Remote Missions remain unsupported. See
`docs/REMOTE_MACHINES.md`, setup in `scripts/remote-host/`.
`agent/daemon_client.rs` is the local daemon client; `agent/remote_machine.rs`
owns native SSH Conversation moves and replay; `agent/placement.rs` alone
answers where a Conversation runs (the UI only caches it).
Remote GitHub project access uses a repository-specific SSH deploy key. The
personal GitHub account used to register it stays on this Mac. Commit author
name/email and Git access configuration are written to the remote checkout's
local Git config, never the remote user's global config. A shared OS account
can use that repository key; separate OS accounts are needed to isolate people.
_Avoid_: cloud, VPS (one kind of Remote machine), server, remote host

**Remote checkout**:
The copy of a repository on a Remote machine, cloned once from its Git
remote. Native remote Conversations run in isolated remote worktrees; legacy
SSH/tmux sessions use the checkout directly. Its paths are remote paths,
never resolved on this Mac, and it sees only what was pushed — never this
Mac's unsaved or uncommitted work.
_Avoid_: mirror, sync, remote workspace

**Machine login**:
A credential that lives on the Machine that uses it — a CLI's subscription
login, `gh`, an API key. A Run uses the logins of the Machine it runs on;
Subscription logins are never copied between Machines. A user can explicitly
select an OpenRouter API key for a Remote machine and authorize its transfer
over SSH to a private file in that machine’s worker account. API-backed Runs
use that destination key without a Claude subscription login; key values never
enter the frontend.
_Avoid_: forwarded credentials, shared secrets, key sync

**Harness contract**:
The written interface of the Harness: modes, tool capabilities, permission
rules, diff review, dynamic tools, transcript evidence, and anti-slop
expectations. `docs/HARNESS_CONTRACT.md` is the source of truth for this contract.
_Avoid_: implementation notes, rough docs

**Mode**:
The capability tier of a run — `chat` (no file, shell or memory tools), `plan` (read-only tools), `goal` (full tools). Decided when the run starts. The picker offers two: **Plan**, and `goal` under its working name **Work**, the default. `chat` is not picked; it is what Work collapses to when the model cannot call tools. A `chat` run still carries the coordination tools and, with a Workspace and a tool-capable model, `plan_mission` — it can propose a Mission, never start one.
_Avoid_: agent type, permission level, "Goal mode" (Goal is the `/goal` command now)

**Turn origin**:
Where a turn starts: the composer, Focus's first message, a follow-up, a
command, a card, or a message sent again. Only the composer's own turn may
take its draft, staged files and pinned Mode (`turnAssembly.ts`).
_Avoid_: send options, message source

**Goal**:
An objective a run works toward until it is done, named with the `/goal` lede
in the composer (`/goal fix the flaky tab test`). The message goes out as
typed; the turn rides in Work whatever the picker says, and the system prompt
tells the model what the lede asks — say what done means, verify, keep going,
report. Not a Mode and not a Mission: one conversation turn with a finish line.
_Avoid_: goal mode, task (a Mission Task is a different lifecycle)

**Goal gate**:
The Harness' check on a Goal's "done": when the model stops calling tools after
changing the workspace, the configured post-edit check command runs once more.
A failure goes back to the model as the next user turn for another round
(three by default); exhausted failures end the Run in error with the check
output. Delegate CLI goals always run the configured check. A pass, no native
work, or no configured command ends the Run, with a Transcript marker saying which. Where Claude Code has a Stop hook.
_Avoid_: validation contract (that is the Mission's), reviewer (a model pass, not shipped)

**Goal policy**:
What a Work (`goal`) run does with its two review gates — `review` (every edit pauses,
commands ask), `auto` (edits apply, still checkpointed; commands ask), `full`
(edits and commands, no prompts). Chosen per conversation — the live foot bar's
note cycles it; before a conversation exists, Focus's start-stage "+" menu lists
it — stamped onto each run request, never persisted (a reload reverts to
prompting).
_Avoid_: autonomy level, trust mode, rung (the ladder is gone)

**Tool**:
A workspace-rooted capability the model can call during a run (read_file, grep, write_file…). Defined by a schema and an execution, which belong together.
_Avoid_: function, action

**Tool capability**:
The trust effect of a Tool — read workspace, write workspace, run command,
pause for user, or future network access. Modes permit capabilities; individual
Tool names do not bypass that policy.
_Avoid_: tool category, permission flag

**Permission engine**:
The Harness decision path that classifies a Tool capability against the Mode,
emits a permission request when needed, remembers per-run approvals/rejections,
and only then executes command-, network- and message-capability Tools.
_Avoid_: confirmation modal, approval UI

**Validation contract**:
The evidence snapshot derived from the Transcript that says whether a Run's
changes were diff-reviewed and command-validated. It is a guardrail against AI
slop, not a proof that the implementation is correct.
_Avoid_: test result, quality score, correctness

**Goal loop**:
A bounded supervisor contract above one or more Runs: explicit goal,
definition of done, gates, revision/stall/budget limits, and a final stop
reason. It does not execute Tools. The Harness still owns provider turns and
Tool dispatch; the Goal loop decides whether the evidence is enough to keep
going, revise, stop, or record completion.
_Avoid_: autonomous mode, background agent, second harness

**Gate**:
A falsifiable review point in a Goal loop, such as plan coverage, delivery
coverage, Diff scope, command validation, semantic review, budget, or human
approval. A failed Gate creates bounded revision work; it does not create an
unbounded retry loop.
_Avoid_: vibe check, soft review, confidence score

**Agent event**:
A typed event a run emits (token, tool call, status change). The only way any surface learns what a run is doing.
_Avoid_: message, update

**Subagent**:
A focused task a Run hands off through `spawn_subagent` and gets a report back
from. Without a worker it is read-only and runs on the parent's own model,
inside the parent's Run (explorer, reviewer). Not a Mission Task.
_Avoid_: helper, sub-task, thread

**Worker**:
A subagent handed to another agent — a Delegate CLI or a hosted API provider —
as a gated Run of its own, in its own worktree on a `klide/worker-…` branch, so
it may edit. The operator approves every dispatch on a card. Its report carries
the Git state the Harness observed, never only the worker's word.
_Avoid_: background agent (that is a *background dispatch*), bot, instance

**Side question**:
A user-invoked `/btw` Conversation beside the main Conversation. It has its
own Run, transcript, model selection and Stop, plus a bounded snapshot of the
parent's public conversation text refreshed at dispatch. It shares the parent's
Workspace for reads; Rust pins the child to read-only native Harness tools,
including after history resume. It cannot edit, run commands, dispatch Workers,
or message the main agent; it may list the other agents and look at them
(`agent_list`, `agent_peek`). Closing the panel hides it without stopping either
Run. A Side question is independent of a Subagent report or advisor consultation.
_Avoid_: second writer, advisor, Worker

**Background dispatch**:
A worker the parent does not wait for: `spawn_subagent` with `background:
true` returns the child's Run id at once, the child keeps working as a Run of
its own, and its report is delivered at a later turn boundary of the parent —
or by a follow-up turn the Harness starts for it — the way an observer
completion is. Meanwhile the parent inspects and cancels it through the
coordination verbs (`agent_list`, `agent_cancel`, `agent_read_result`). A
Mission Task is still the detached form that survives the app closing.
_Avoid_: async worker, fire-and-forget, daemon

**Workspace feed**:
Ambient news between conversations running in one Workspace: facts Klide
observed (a conversation's edits, the operator's editor saves, Runs that
started or reported) delivered to each Run at its turn boundary as a short
digest, once, newest and colliding first. Lives beside the journal in
`.klide/coordination/feed.jsonl`; news, never authority, and never
instructions.
_Avoid_: activity log, broadcast mail, shared memory

**Run coordination**:
The Rust-owned control plane through which Runs identify, address, steer, wait
for, cancel, and return structured work to one another. Its append-only journal
under `.klide/coordination/` is shared across private worktrees and folds into a
snapshot; the Harness, Delegate adapters, UI, embedded MCP, and future local
socket are consumers of this one domain, never competing coordinators.
_Avoid_: terminal orchestration, agent chat, external A2A provider, panel routing

**Coordination bridge**:
The app-process loopback door through which a Delegate CLI's embedded MCP
server reaches Run coordination. It binds the calling Run's identity and
Workspace from the PTY session Klide spawned — never from a request field —
accepts a call on a session's line only with that session's own secret, and
forwards each operation to the journal's single writer gate, so a Delegate
and a Harness Run share one authority and one change event.
_Avoid_: MCP proxy, agent API, second journal writer, remote coordination endpoint

**Coordination operation**:
One of the seven things a Run does through the journal — list, send, wait,
cancel, read result, feed, peek — as a single core function that takes an actor a door already
authenticated and returns one structured result rendered as one text. A door
(the Harness's native Tools, the Delegate bridge) binds the actor and wraps
the reply; it never decides what the operation does. One schema source lists
the seven for both doors.
_Avoid_: bridge op, tool handler, per-door implementation, MCP tool (as the definition)

**Coordination envelope**:
A durable semantic payload addressed from an operator or authenticated Run to
one stable Run id. It has an explicit kind, correlation/reply identity,
idempotency key, evidence references, and queued → delivered → acknowledged
lifecycle. Delivery happens at an execution adapter's safe boundary; terminal
bytes are never the authoritative envelope. A reply reverses the route it
answers: only the original recipient may answer the original sender with that
envelope's reply identity, so an id is an address, never an entry pass. A
Run's reply is kind answer, and one per envelope; anything more is a new,
reviewed message.
_Avoid_: Agent event, prompt injection, terminal text, chat message

**Delivery**:
Everything a Run's model reads that the operator did not type — peer
envelopes and background observer completions — rendered once, in front of the
operator's own words, with each item inside a fence closed by a per-delivery
random nonce. A body cannot close its fence, so nothing inside one can pose as
Klide's framing or speak for the operator. The same renderer serves the turn
boundary, `agent_wait`, a send receipt's replies, and the Delegate bridge.
_Avoid_: inbox text, injected message, system note

**Send receipt**:
What a Run learns about a message it just sent: the envelope's delivery state
read back from the journal, and — reported separately — whether this call
waited for a reply and got one. Both are observations of durable state, so a
retry that appended nothing and a wait that timed out are described rather than
disguised; a receipt never changes the message it reports on.
_Avoid_: send result, ack, delivery promise, retry status

**Coordination result**:
The single structured outcome a Run publishes for its coordinator: status,
summary, artifacts, and evidence references. A result reports work; reviewed
knowledge extracted from it may later become Project Memory, but the result
itself is not memory.
_Avoid_: last assistant message, terminal tail, memory entry

**Coordination snapshot**:
The replay-derived view of registered Runs, normalized states, cancellation
requests, envelope delivery, and results at one journal cursor. Consumers take
a snapshot and then read events from `nextSeq`; React state and focused panels
never become the source of truth.
_Avoid_: agent registry, live panel list, cached bus state

**Document**:
A file a Run produced or referenced that a person opens rather than reads as a
diff — a workbook, a PDF, a deck. Listed on the completion card as something to
open; a reference recovered from an older transcript is shown as a reference,
never as an edit the Run made.
_Avoid_: output file, attachment, deliverable

**Workbook**:
An `.xlsx` or `.sheet.json` Klide recalculates and opens itself. Written by the
`write_spreadsheet` Tool (created or patched, recalculated and exported before
review) and read by `inspect_spreadsheet`; its bytes travel as the binary
payload of an ordinary DiffProposal, so approval, rejection memory, checkpoint
and rollback are the same ones every edit gets.
_Avoid_: Excel file, sheet (the file), xlsx blob

**Sheet surface**:
Klide's built-in workbook editor — worksheet tabs, formula bar, keyboard
navigation, paste, undo, and Add to chat. Local recalculation of common
formulas, not Excel parity; the limits are written down in
`src/spreadsheets/README.md`.
_Avoid_: spreadsheet viewer, grid, Excel mode

**Retained value**:
A tool result too large to carry in the provider messages, written once to the
Run's value store and shown to the model as a stub with a head/tail preview;
`peek_value` reads slices on demand. The Transcript still records the full
result, so replay rebuilds the same stub.
_Avoid_: truncated output, cached result

**Transcript**:
The append-only JSONL record of a run's agent events on disk. A run can be replayed from it.
_Avoid_: log, history, chat history

**Rewind**:
A person's Retry, Edit or Delete, as the Transcript records it: one
`ConversationRewound` event naming the first message removed. The
Conversation's past then ends before that message's turn, for replay, search
and every surface; the Transcript itself keeps what was removed. There is one
reading of what is left, `agent/past.rs` (`standing`), mirrored for the panel by
`src/agent/past.ts`. A rewind is always explicit, never inferred from what a
screen shows, and undoes nothing outside the Conversation: files, the TODO list
and the cost stay as they are.
_Avoid_: cut (a compaction's), truncate, undo, restore

**Conversation**:
The reader-facing shape of a Transcript. There is one owner of the wire format,
`src/agent/foldEvents.ts`: `createFold` folds an Agent event stream into
`FoldedRow[]`, at two paces over the same code — replay drains a whole
transcript (`foldAgentEvents`), and the live run feeds it one event at a time
through the AI panel's turn driver. Two mappers project the rows into the two
shapes surfaces actually render — `Msg[]` for the AI panel, `RunMessage[]` for
Mission Control. Everything downstream is a projection of that fold, never a
second parse of the events.

Two further folds sit *on top* of it, and are views rather than parsers:
`src/transcripts.ts` projects `RunMessage[]` into `ConversationItem[]`. The
board's detail pane preserves each message, including commentary and tool-only
turns, so inspection retains the full sequence; compact summaries are optional.
`src/components/ai/replayConversation.ts` adds the
system lines a resumed panel needs to explain itself.

> This entry used to say `transcripts.ts` was the shared parser, "so Mission
> Control, Memory, and export share one parser". They never did: it has one
> importer, Mission Control. The sentence described an intention as if it were
> a fact, and pointed the domain's headline noun at the wrong module.

_Avoid_: chat log, message list, thread

**Stored conversation**:
The persisted record of one AI-panel Conversation — `Conversation` in
`src/components/ai/types.ts`: an id, a title, its `Msg[]`, and the Provider,
model, Workspace, Git metadata and lineage it was worked in. This is what the
conversation index holds and what resume and fork pass around. The desktop index
and message snapshots live in `conversations/conversations.sqlite3` under app
data, with no conversation count cap. Legacy per-thread JSON files and the
localStorage index migrate automatically; Run JSONL Transcripts remain the
durable event record. It is a
*different shape* from the Conversation fold above, and the two share a name in
code; when it matters, say which.
_Avoid_: chat, session, history entry

**Conversation session**:
The live AI-panel state that binds one Conversation to its Provider, model,
Workspace, lineage, Git metadata, and current Run activity. It owns navigation
between fresh, restored, resumed, and branched Conversations; it is not itself
a Run, because one Conversation session may be idle between Runs.
_Avoid_: chat state, thread state, panel globals

**Run controller**:
The AI panel's one owner of the turn queue, the live Run attachment and the
gate table for a Conversation session (`src/components/ai/runController.ts`).
A sent turn queues and drains one at a time behind whatever Run is already in
the thread; a Run is followed through its channel or, after a remount, the
reattach broadcast; and everything a Run parks on — a diff, a permission, a
question — sits in one table, so leaving the conversation for any reason
(new chat, another thread, a deletion, an unmount, a Stop) takes one recipe
and clears all of them. It is a plain module with no React in it: AiPanel
renders the view it publishes and hands back the answers to its cards. It
does not build a turn's request or decide what follows a turn — the panel
supplies those as functions the controller calls at the moment it acts.
_Avoid_: queue refs, panel globals, run loop (that is the Harness)

**Project Memory**:
Shown to the user as **Foundations**.
Reviewed, Workspace-scoped knowledge that survives Runs, in three kinds:
decisions (how the project does things), facts (what is true, including
what went wrong) and handoffs (where work stopped). One entry is a versioned
Markdown file under `.klide/memory/`; Markdown is authoritative and any search
index is derived. A draft is not Project Memory until the user accepts it.
_Avoid_: external memory provider, vector database, chat memory

**Memory source**:
A structured reference from Project Memory back to the evidence that produced
it — a Run, Transcript region, commit, or Workspace-relative file/line. Recall
preserves these references so a model and reviewer can inspect the why behind
the knowledge.
_Avoid_: citation string, confidence score

**Memory recall**:
A native Harness read of reviewed Project Memory. `memory_search` returns
ranked summaries and match reasons; `memory_read` resolves one authoritative
entry. Both carry the `ReadProjectMemory` capability, and their Tool events make
the recalled knowledge part of the Transcript evidence.
_Avoid_: RAG call, prompt stuffing, MCP lookup

**Panel fleet**:
The host-owned collection of live Conversation sessions. It routes targeted
resumes, startup handoffs, race tabs, and follow-up messages by panel id. Panel
geometry is not fleet state; the layout module owns placement and persistence.
_Avoid_: global panel state, panel list

**Provider**:
A model backend Klide can talk to — Ollama, LM Studio, Anthropic, OpenAI. One
row of the Rust registry (`src-tauri/src/providers.rs`) *is* the whole
Provider: its wire, key source, label, group (local / hosted / subscription),
default model, presets, brand key and run-loop quirks (`ProviderCaps`) are
declared there and nowhere else. Behaviour behind the seam is shared; what
differs is on the row. TypeScript reads the row through the Provider catalog,
it never restates a fact about one.
_Avoid_: vendor, backend, LLM

**Intelligence source**:
The model service and account a Harness uses, chosen independently of the
Harness itself. A compatible selection can be an API key, local/self-hosted
endpoint, or subscription inference service. A subscription CLI is not by
itself an inference endpoint. Nous Portal exposes one through Hermes's official
subscription proxy; Klide's Messages and Responses adapters let Claude Code
and Codex consume compatible inference, while OpenCode uses its native provider
configuration. Capability checks decide which pairs run, and unsupported pairs
remain visible with their missing adapter explained. Selecting a source never
silently switches the Harness. Conversation routing records source, model, and
an optional per-run effort override; the process host resolves credentials.
Effort choices follow the source's model capabilities. Provider default omits
the override; routed bridges translate an explicit choice into the provider's
wire format. Unknown effort controls stay hidden.

**Provider catalog**:
The Rust registry as the renderer reads it — every row published as plain
data (`ai_list_providers`), mirrored into
`src/agent/providerCatalog.generated.ts` by a Rust test that fails when the
mirror is stale, and read through one TS door
(`src/agent/providerCatalog.ts`). The picker's rows, the API-keys list, the
local-server rows and the default-model fallbacks are all derived from it.
`auto` and `custom:*` / `cli:*` ids are not rows; the door answers for them
explicitly rather than with a builtin's value.
_Avoid_: provider list, provider table, PROVIDER_CATALOG (that is the
picker's derived view, not the catalog)

**Auto**:
The Provider the picker sends when the user leaves the model choice to Klide.
Not a backend: the Harness router (`src-tauri/src/agent/routing.rs`) replaces
it with a concrete Provider + model at run start, and `RunStarted` carries the
resolved pair, so every surface shows what actually ran. The rule is: rule out
what cannot do the job (no key, server down, no tools when the Mode needs
them, a window the prompt won't fit); prefer starred models nearest the
task's Rung, cheapest first, then each keyed Provider's ladder model for that
Rung and what is installed locally; lock the pick for the conversation — a
continuation reuses its origin, never routes again. `RouteResolved` records
the reason and what was ruled out. Distinct from the Goal policy's `auto`
(edits apply without review): that is a review setting, this is a Provider.
_Avoid_: smart mode, auto-select, model router (the router is the mechanism;
Auto is the choice the user makes)

**Rung**:
How much model a task shape asks for: `light`, `standard` or `strong`. Read
off the request in `rung_for` (`src-tauri/src/agent/routing.rs`) — Chat is
light, Plan and Goal are standard, a big first turn bumps one up — never off
a model call. A hosted Provider row names one model per Rung (its
`AutoLadder`; local and subscription rows have `NO_LADDER`), an installed
local model sits at light, and the nearest Rung with a passing candidate
answers when the wanted one has none. The declared rule is the prior any
learned signal would have to beat.
_Avoid_: tier (that is the Mission planner's cost tier), level (reasoning
effort), difficulty score (it is three steps, not a number)

**Model capabilities**:
The one answer to what a model can do — context window, tools, vision,
reasoning levels, price class, maker — for one Provider + model pair
(`src-tauri/src/model_capabilities.rs`). Resolved in one order: explicit
override → provider metadata (a CLI's manifest, a `/models` listing, a
registry row) → local probe (Ollama's `/api/show`) → name table; memoised per
pair. The gauge, the router, the compaction threshold and the composer
controls all read the same answer, so they cannot disagree. A window nobody
published is unknown (`null`), not a default. The price class is decided by
the Provider (subscription flag, `KeySource`), never by the model's name.
_Avoid_: per-command heuristics, frontend fallbacks, model metadata (the
listing is a source; this is the answer)

### Mission Control

**Mission Control**:
The board aggregating every run in the workspace — Klide convos and delegate tasks side by side — with observe / take over / stop controls.
_Avoid_: dashboard, agent panel

**Run inspection**:
The resolved detail subject for one Mission Control selection. It prefers a
durable Transcript over its live Klide convo twin, supplies live messages only
until that Transcript lands, and resolves fork lineage around the same Run.
_Avoid_: selected row state, detail-pane data

**Task**:
A queued todo on Mission Control. Starts as a plain item; "send an agent" dispatches a delegate to work on it. A task is the intent, the run is the work.
_Avoid_: ticket, issue, todo

**Delegate**:
An external CLI agent (Claude Code, Codex, OpenCode, Oh My Pi) dispatched into the workspace through a PTY session. Klide observes its output; it does not drive its loop. All per-CLI knowledge lives in the Delegate module (`src-tauri/src/delegate/`), one adapter per CLI: spawn syntax, resume flags, session-id detection, transcript parsing — and the CLI's *facts*: its label and binary, its login commands and auth check, whether its login can be switched (`supports_accounts`), and its **home** — the config and data directories honouring the CLI's own override (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, XDG for OpenCode) and the paths under them (sessions, the config file Klide writes hooks into, auth files, model cache). Every other module asks the adapter for a path; none spells `~/.codex` itself (a source scan in `delegate/home.rs` enforces it). Resolution reads through an `Env` so a test can move a home without touching the process.
_Avoid_: external agent, subprocess, CLI tool

**Delegate catalog**:
The Delegate facts a surface shows without spawning one — id, label, binary, `supportsAccounts` — as `delegate::catalog()` in Rust, mirrored verbatim in `src/delegates.ts` (the frontend's one source: the `DelegateId` union, `delegateLabel`, every label map and the account-switcher flag derive from it) and served live by `delegate_catalog`. The Rust test `frontend_catalog_matches_all` pins the mirror to the adapters; a vitest source scan pins the rest of `src/` to the mirror.
_Avoid_: delegate list, provider table

**Klide convo**:
A snapshot of an AI-panel conversation published to Mission Control, so it stays on the board after its panel closes.
_Avoid_: chat, conversation, thread

**Account snapshot**:
A saved copy of the credentials a Delegate CLI already wrote, captured so Klide can switch which account that CLI runs under (personal vs. work). Snapshot/restore only — Klide never mints or refreshes tokens. Stored under `~/.klide/accounts/<provider>/`.
_Avoid_: login, credential, token

**Account provider**:
The per-CLI seam for Account snapshots (`src-tauri/src/accounts.rs`) — one `AccountProvider` backend per CLI whose Delegate says `supports_accounts` (Codex / Claude Code / OpenCode) behind a trait. A backend names its Delegate and reads the CLI's id, label, login command and login files from that adapter — it keeps no id list, label or path of its own; what stays here is how to read the identity, and how to capture and restore it. The generic save / list / activate flow knows nothing CLI-specific.
_Avoid_: account manager, credential handler

### Prompt assembly

**Library**:
The one destination for what Kit brings into every Run: Foundations (Project
Memory: what it knows) and Skills (how it works). One sidebar row, one window,
a tab for each. The row speaks only when Foundations has drafts waiting for
review.
_Avoid_: knowledge base, context (that is the Lens), settings

**Skill**:
A user-authored prompt extension injected into a run's system prompt when active.
_Avoid_: plugin, extension, preset

**Lens**:
The auto-selected slice of project context (open file, related files, workspace landmarks) appended to a prompt. Scored per message; capped small.
_Avoid_: context tray, project context, RAG

**Diff review**:
The accept/reject gate a run's file edits pass through before landing in the workspace.
_Avoid_: approval, confirmation
