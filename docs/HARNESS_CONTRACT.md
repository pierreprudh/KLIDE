# Klide Harness Contract

This document is the interface of the Klide-native Harness. The implementation
lives mostly in `src-tauri/src/agent/`, but callers and future contributors
should be able to understand the trust model from this file.

## Purpose

The Harness owns a Run from user intent to terminal state. It talks to a
Provider, exposes Tools to the model, emits Agent events, records a Transcript,
and pauses for the user whenever a Tool would cross a trust line.

UI surfaces observe the Harness. They do not reimplement the run loop.

Opt-in [request diagnostics](HARNESS_DIAGNOSTICS.md) record selected preparation
spans and logical prompt stability alongside existing timing and usage fields.
They never enter the Provider messages or change permission decisions.

## Modes

Modes are capability tiers. The wire and the Transcript use the ids below;
the picker shows two of them, Plan and **Work** (the `goal` tier), and opens on
Work. `chat` is never picked — it is the tier a Work run falls to when the
model cannot call tools, and the tier a Run without a Workspace gets.

| Mode | Shown as | Tool surface | Trust rule |
|---|---|---|---|
| `chat` | — (collapse only) | No tools | The model can only answer from provided context. |
| `plan` | Plan | Built-in read-only tools | The model can inspect the Workspace, Conversation history, and reviewed Project Memory, but cannot write files, run commands, use dynamic tools, or pause for approval. |
| `goal` | Work | All built-in tools plus dynamic tools | Writes require Diff review; commands and dynamic tools require permission. |

A `/goal <objective>` message is not a Mode: it is one turn that rides in
`goal` whatever the picker says, with the system prompt asking the model to
work until the objective is met. The Harness sees an ordinary `goal` Run with
one extra rule at the end, the **goal gate** (`agent/goal.rs`): when the model
stops calling tools, and the Run changed the workspace (an applied edit or a
command), the Harness runs the configured post-edit check command once more.
A failing check does not end the Run — its output goes back to the model as
the next user turn and the model goes another round, three by default
(`goal.maxRounds`, ceiling 10). Exhausted failing checks end in `error`,
with the check output in the result and a `RunError`; they never produce a
successful completion. Delegate CLI goals always run the configured check,
because their observed activity cannot prove that the workspace is unchanged.
A passing check, a native Run that changed nothing,
or no configured check ends the Run as usual; a `SteeringInjected` marker in
the Transcript says which (`Goal reached`, `Goal not reached`, `not
verified`). The gate runs the command outside the permission engine, as the
post-edit check already does: the operator configured it, the model did not
propose it. A `/goal` turn also runs under a tool-turn cap of at least 200.

Mode filtering happens twice:

1. The Harness advertises only the schemas available in the selected Mode.
2. The Harness re-checks the Tool capability at dispatch time before execution.

The second check is load-bearing. A Provider may hallucinate, replay, or return a
Tool call that was not advertised. The Harness still denies disallowed Tools.

Both checks read one value, the Run's Gate subject (`permission::GateSubject`):
its Mode, the Tools turned off for it, its lineage (conversation, Mission
attempt, or spawned child), and whether its request chose full auto. A Tool is
turned off by `disabledTools` on the run request: a Settings toggle arrives as
`<mode>.<tool>` and applies to that Mode only, a bare name applies to every
Mode. A turned-off Tool is neither advertised nor dispatched — a call to it
returns a not-ok result.

### Local app preview

`preview_open` carries the `open_preview` capability in a top-level Work
conversation. It requests a pane in the originating conversation through
successful Tool result metadata. The controller checks the matching Tool
start and capability, and ignores completed requests during replay.
The optional URL must use loopback HTTP and match the project server.
Without a URL, the pane uses project discovery. The tool never starts a
process and takes no command: when no server runs, the pane offers **Run** and
only the user's click there starts the project's script, behind a native
confirmation the first time. The result says which project server Klide found,
and carries no page contents or confirmation of rendering.

The per-session MCP bridge shares the native schema and URL validation.
The authenticated session supplies the workspace and conversation identity.
Headless delegates use the Work run's permission check and transcript stream.
Interactive CLI panels receive a desktop event scoped to the matching local
conversation and workspace. Mission attempts cannot request a preview.

`preview_inspect` (`inspect_preview`) and `preview_act` (`act_preview`) follow
the same scope: top-level Work conversations on this machine. Turning off
`preview_inspect` turns off `preview_act`, and so does a read-only CLI session.

- **The window answers, the Run waits.** The Tool emits a progress event with a
  random nonce. The pane of that conversation answers it once. A replayed event
  does nothing, and a Run has one request open at a time.
- **Every look needs a sharing grant, every action its own yes.** Full auto does
  not skip either. An action is claimed once, by nonce, right before it is
  dispatched, so a late yes or a second click does nothing.
- **Waiting.** While a question is on screen the window says so every few
  seconds and the Run keeps waiting, up to an hour. If no question ever shows the
  request ends after 40 seconds, and within five minutes if the window goes away
  with one open. Klide tells Claude Code and Codex to allow the hour;
  another CLI may give up sooner.
- **Results.** A picture goes to Kit as an image message after the tool replies,
  and to a CLI as an MCP image block. Kit's transcript keeps the picture once; a
  CLI's keeps none. Both keep the small before/after pair of an explicit
  comparison. Kit's model gets no picture
  when Klide does not know that it can read one.
- **Page content is untrusted.** The result says so to the model. Targets are
  random references from the last look, and never selectors.
- **Comparison.** One baseline per sharing grant. `attempt` counts the explicit
  comparisons since the last clean one, and the third that still finds something
  tells the agent to stop. What one click or fill changed has attempt 0 and is
  never counted.
- **Codex.** A headless turn cannot show an MCP prompt, so Klide approves
  `preview_act` for that one process and asks in the pane instead. The user's
  Codex configuration is not changed.

## Work (`goal`) Mode vs Mission Supervision

`goal` mode — Work, in the picker — is a capability tier: the model may use the full Tool surface, while
writes, commands, and pause points stay gated by the Harness.

A supervisor contract sits above one or more Runs. It does not execute tools
itself. It defines:

- the goal and definition of done
- context sources the worker may rely on
- gates that must pass before completion, such as plan review, delivery review,
  diff scope, command validation, budget, semantic review, and human approval
- iteration, revision, stall, time, and spend limits
- a recorded result with the final stop reason

Klide's supervisor contract is a Mission, not a second loop. Rust owns the
durable Mission under `.klide/missions/` (`src-tauri/src/missions.rs`) and
TypeScript compiles those documents and events into a `MissionState` projection
(`src/agent/durableMissions.ts`, `src/agent/missionHarness.ts`). The Harness
keeps owning provider turns, Tool dispatch, Diff review, permission, Transcript
writes, and cancellation. Gates, budgets, and evidence come from
`src/agent/validationContracts.ts`, `src/agent/budgetLedger.ts`, and the
Transcript.

In practical terms:

1. The design step authors a Mission spec with its task graph.
2. A Run does the actual work through the existing Harness.
3. Validation evidence becomes gate attempts.
4. Failed gates route to a bounded revision, not an unbounded retry.
5. Completion means all required gates are clean, not merely that the Provider
   emitted a final assistant message.

## Tool Capabilities

Every Tool has one capability:

| Capability | Current Tool kind | Rule |
|---|---|---|
| `ReadWorkspace` | `ReadOnly` | May run in `plan` and `goal`. Must resolve paths through the Workspace module when touching files. |
| `ReadConversationHistory` | `ConversationHistory` | May run in `plan` and `goal`. Reads app-owned prior Harness Transcripts for the current Workspace, not Workspace files. |
| `ReadProjectMemory` | `ProjectMemory` | May run in `plan` and `goal`. Reads reviewed entries under `.klide/memory/`; normal recall excludes stale and superseded entries. |
| `ProposeProjectMemory` | `MemoryProposal` | Plan/Goal only. Verifies file evidence and queues a bounded lesson for human review; cannot publish knowledge or alter recalled memory. |
| `WriteWorkspace` | `Write` | Goal-only. Produces a Diff proposal and waits for Diff review before writing. |
| `RunCommand` | `Command` | Goal-only. Produces a permission request and runs only after approval. |
| `PauseForUser` | `Pause` | Goal-only. Pauses the Run and resumes on an outside answer — typed user input (`userAnswerQuestion`), a nested subagent Run (`spawn_subagent`), or an advisor model (`consult_advisor`). A `spawn_subagent` call that names a `worker` (a Delegate id) is a **dispatch**: it first produces a permission request of its own, and on approval the child runs as that Delegate in an isolated worktree. |
| `Network` | `Network` | Goal-only. Produces a permission request and reads from the network only after approval. |
| `UpdatePlanState` | `PlanState` | May run in `plan` and `goal`. Mutates Klide's own planning metadata (the TODO store), never Workspace files, so it needs no Diff review. |
| `ReadConnector` | `ConnectorRead` | May run in `plan` and `goal`, conversation Runs only. Remote calls still require per-tool approval; read-only annotations are advisory. `connector_tools` (Klide's cached catalog) and a `connector_call` whose target the server annotates `readOnlyHint: true`. |
| `UseConnector` | `Connector` | Goal-only, conversation Runs only. A `connector_call` whose target may write — an unannotated tool counts as writing. Gated as a network target `mcp:<connector>/<tool>`. |

Dynamic tools loaded from `.agents/tools.json` are shell-backed command tools.
They are always `RunCommand` capability, Goal-only, approval-gated, timeout
bounded, and Workspace-rooted. They are not available in Plan mode.

## Workspace-Rooted Invariant

The Workspace is the single folder open in Klide. Any Tool that reads or writes
paths must resolve those paths through `src-tauri/src/workspace.rs`.

Commands also run inside the Workspace. Dynamic tools may set `cwd` to
`workspace`, `.`, or a Workspace-relative directory. Absolute and relative cwd
values are accepted only if they resolve inside the Workspace and point to a
directory.

## Permission

Command-capability Tools are not executed by the Tool registry. The Harness:

1. Builds the command and cwd.
2. Runs a preflight that surfaces command arguments resolving outside the
   Workspace — absolute paths, `~`/`$HOME`/`$PWD` expansions, and relative
   `..` escapes resolved against the command cwd. (Transparency, not a sandbox.)
3. Emits `PermissionRequested`.
4. Waits for `agent_resolve_permission`.
5. Runs the command only when the decision is `allow`.
6. Emits `PermissionResolved` and the Tool result.

Approval scopes:

| Scope | Meaning |
|---|---|
| `once` | Run this exact command/cwd once. |
| `run` | Skip re-prompting for this exact command/cwd during the current Run. |
| `project` | Persist this exact command under `.klide/command-allowlist.json` for future Runs in the same Workspace. |

Rejected commands are remembered for the current Run. If the model proposes the
same command/cwd again, the Harness auto-declines and tells the model to take a
different approach.

An approval is for a command's shape as well as its text. `run_command` with
`background: true` is keyed `<command> [background]`, and with `notifyOnExit`
`<command> [watch]`, so approving a command for the Run does not approve the
same command left running in the background. The project allowlist and its
wildcard rules approve foreground commands only: a background command always
gets a card, the card offers no project scope, and nothing suffixed is ever
written to `.klide/command-allowlist.json`.

The full-auto Goal policy (`autoApproveCommands: true` on the run request)
silences the command gate and the web-read gate (`web_fetch`, `web_search`)
for that Run: they execute as if allowlisted, including over a remembered
rejection — escalating the policy is the override. Web reads are covered
because a command under full auto can already `curl` the same URL; asking
before the read-only door was friction, not protection. It is chosen per
conversation, never persisted, and does not extend to connector writes, peer
messages, worker dispatches, headless Mission attempts, or spawned subagent
runs. A call the policy runs still records `PermissionRequested` and a
`PermissionResolved` carrying `via: "full_auto"`, so the transcript tells the
policy from an allowlist hit.

A command that names a credential-shaped file — the paths the file Tools
refuse (`sensitive_paths::is_sensitive_path`: `.env*`, `~/.ssh`, a `.pem`…) — or
reads the macOS Keychain through `security` always gets a card, under full
auto and over a matching project rule. The card says what it reads and offers
no project scope; an exact approval for this run still counts. The scan is
best effort (`tools::preflight_command`), a prompt rather than a sandbox.

The policy is per conversation, and a conversation's live Run is part of it.
Flipping the rung while the Run works reaches that Run through
`agent_set_command_policy`: its later commands and web reads follow the new
policy, and such a card it has up is answered — the recorded decision carries
`via: "full_auto"`, so the transcript names the policy rather than a click the
user never made. Every other card standing at that moment (a dispatch, a
connector write, a peer's message) stays for the user. Stepping back down makes
the Run ask again from its next command. The next Run needs none of this: its
request carries the rung. A Mission attempt or a child Run has no conversation
rung to follow: `agent_set_command_policy` refuses it, and it keeps what its
request said at start.

### Native Delegate permissions

Focus conversations expose the Delegate's native permission choices beside its
own brand mark. `nativePermissionMode` is an explicit, per-conversation launch
override, applied on the next turn to cold starts, resumed sessions, and retry
invocations. The renderer and Rust runner share
`src/agent/nativePermissionModes.json`; Rust rejects modes belonging to another
agent. An absent value preserves the adapter's existing launch settings.

Native automatic review and unrestricted access are separate choices. Selecting
a native mode clears the renderer's KLIDE Full auto command grant, so a native
ask/review mode cannot silently inherit that grant through the permission relay.
The agent's own rules and managed policy continue to apply. Unsupported CLI or
account features fail through the normal run error surface rather than falling
back to broader permissions. Headless agents without a permission relay may
deny requests that would require an interactive answer.

These overrides never modify global CLI configuration. Saved schedules and
shell notifications clear them; spawned workers do not inherit them. Terminal
Delegate sessions retain their native permission controls inside the CLI.
OpenCode currently exposes its adapter's auto-approval posture (configured deny
rules still apply); Amp exposes its native default without a launch override.

A Delegate's own prompt can reach the same card. A headless Claude Code turn
(a Focus conversation on that provider) runs with `--permission-prompt-tool`
naming the `permission` tool on Klide's embedded MCP server; every action the
CLI's own rules did not already allow becomes a call to that tool, which the
bridge binds to the conversation's Run and raises as a `PermissionRequested`
on it — the same card, the same `agent_resolve_permission`, the same scopes.
`project` writes `.klide/command-allowlist.json`, which the next headless turn
also carries as `--allowedTools`. The answer is relayed; the CLI then runs the
call itself under its own sandbox, and the call stays an `ObservedToolCall`.
The relay reads the Run's state the Harness gate would: the full-auto policy
answers a command without a card (recorded `via: "full_auto"`), a command
approved for the run or rejected this run is answered without asking again, and
a project rule matches even when the flag could not carry it. Only a shell
command (`Bash`) has the project scope; any other prompt is a plain question.

A Hermes Focus turn over ACP reaches the same card through the same bridge:
its `session/request_permission` becomes a `Permission` call, and Klide answers
only with an option Hermes offered, always once — broader scopes stay in
Klide's engine. *Which* calls ask is Hermes's policy, not Klide's: every edit
(each turn returns the session to Hermes's `default` mode) and any command its
own detection flags as dangerous. Any other `terminal` or `execute_code` call
runs with no card, under Hermes's rules, and stays an `ObservedToolCall`.
Hermes has no mode that asks for every command, and ACP offers the host no way
to run them itself, so Klide cannot narrow this short of removing Hermes's
terminal tools.

A worker dispatch has its own gate and its own rule. Without a `worker`,
`spawn_subagent` may name only read-only roles and the child runs on the
parent's provider under the parent's tool rules; an editing role with no worker
puts "which agent should take this?" to the operator through the question
pause, offering the Delegates installed here and the API providers with a key,
and a skipped answer is the operator's no. With a `worker`, any role is
allowed. A worker is either a Delegate CLI, running as itself with its own
tools and edit policy, or a hosted API provider, running Klide's own Harness on
a model of that house with edits applied without review. Either way its writes
never pass this Run's Diff review — so the Harness isolates it in a worktree on
a `klide/worker-…` branch and asks the operator before starting it.
The dispatch approval offers only "this once" and "reject": it is never
remembered per run or per project, and the full-auto policy does not silence
it. Every dispatch the model decided first puts one question to the operator
through the ordinary question pause: which agent, and which of its models.
What the call named is a pre-selection the operator confirms or changes;
skipping keeps it, or is the operator's no when the call named no agent. The
exception is a dispatch the operator's own message already names — the agent
by name, and the model by id or a CLI left on its default — which asks nothing
and goes straight to the dispatch approval. The answer is the worker and its
model; a CLI with no model picked keeps its own default. A project that is not a Git repository is named as such on the card, and
the worker then edits the folder directly. The child's report names the
worktree and branch; the operator reviews and merges that branch, and nothing
in the parent's checkout changes.

Worker settlement is separate from acceptance. A child report is successful only
when its durable Run summary says `done` and it produced an assistant answer.
Failed, cancelled, and incomplete children return `ok: false` to the parent,
even if they wrote an answer before stopping. Result metadata includes `runId`
and `outcome` (`succeeded` or `failed`); success describes execution, not an
accepted validation contract.

For an isolated worker, `checkout` records Git's observed `headCommit`, `branch`,
and `hasUncommittedChanges` after settlement. Failed inspection is exposed as
`checkoutError`, never converted to a clean checkout. Auto-commit remains
best-effort: uncommitted changes require inspection, and a clean checkout does
not prove tests passed. This evidence is returned with the normal Tool result;
the worker's prose cannot certify that its branch is ready to merge.

For dependent work, `spawn_subagent.source_ref` selects a Git branch or commit
from the same repository. The Harness resolves it to a full commit id **before**
dispatch approval, shows that id on the card, and creates a fresh worker branch
at exactly that commit. With no source specified, Git workers pin the parent's
HEAD in the same way. Invalid references fail without falling back to HEAD;
non-Git dispatches and in-model subagents reject `source_ref`. Existing worker
branches/checkouts are not adopted for a pinned dispatch.

The Tool result includes `sourceCommit` and the child prompt names the same
revision. A tester or reviewer following an implementer should receive the
preceding result's `checkout.headCommit` as `source_ref`. Only committed files
transfer; dirty source edits are not copied or committed on the parent's behalf.
The worker's resulting branch includes the source history, so review its full
diff against the intended integration target before merging.

A dispatch is foreground by default: the parent's turn parks until the child
settles and the report is the Tool result. With `background: true` the same
card is asked (its summary says "in the background"), the same worktree is
made, and the Tool result is a receipt — the child's Run id, its branch, and
what the parent may do meanwhile — returned at once. `background` requires a
worker; an in-model subagent has no card and stays foreground. The child is an
ordinary Run registered in the coordination journal under its parent, so the
parent reaches it through the verbs it already has: `agent_list` shows its
state, `agent_cancel` stops it (a direct child), and `agent_read_result` reads
what it published once settled. Its report — the same text the foreground path
would have returned, Git evidence included — is *delivered*, not returned: it
rides the turn-boundary delivery beside peer mail and observer completions,
fenced under `[worker <child run id> reported]`, at the first boundary of the
parent's next turn, or of a follow-up turn the Harness starts for it when
the conversation is idle (the same watcher that wakes an observer). Worker
follow-ups preserve the parent's mode, turn budget, and edit/command policy,
including full auto. Live command-policy changes observed while the parent
is active carry forward too. Reports remain fenced as untrusted data; a new
worker dispatch still uses its own approval gate. Shell observer notifications
remain bounded Plan turns without full-auto command authority. The transcript
records the delivery as a `SubagentResolved` with `background: true` and `ok`,
which opens a response of its own. Cancelling the parent's turn does not stop a
background child: the operator approved it on its own card, and `agent_cancel`
or Mission Control is the way to take that back. Deleting the conversation
forgets its pending reports; the children stay visible in Mission Control.

The project allowlist remains backward-compatible with `commands: string[]` and
also accepts `rules: [{ "pattern": "cargo test *" }]`. Wildcard rules do not
silently approve commands that introduce new outside-Workspace absolute paths;
the Harness asks again so the path is visible to the user.

Network-capability Tools use the same pause/resume permission channel, but store
separate network targets. `web_search` uses the `web_search` target; `web_fetch`
uses `host:<domain>`, such as `host:docs.rs`. Project-scoped network approvals
persist under `.klide/network-allowlist.json` and never imply command approval.

Enabled skills enter the prompt as one-line command/description entries.
Their bodies travel separately in the Run request and stay in a run-scoped
catalog. `read_skill(command)` loads a matching enabled skill when needed;
an explicit `/skill` request loads only that skill into the turn's instructions.
The Delegate MCP bridge exposes the same loader, bound to the authenticated
Run. Loading instructions grants no permissions. The catalog is released at
settle; child Runs inherit their parent's catalog when they have none of their own.

Connector Tools (`agent/connector_tools.rs`) reach the MCP servers the user
enabled in Settings → Connectors through two fixed Tools, so a connector with
forty tools costs the prompt one short listing, not forty schemas:
`connector_tools` returns a connector's tool list or the argument schemas of
the tools named, and `connector_call` runs one. The kind is resolved per call
from the *target* tool's annotation, before the Mode check and before
`ToolCallStarted` records the capability. A write goes through the permission
engine as its own `Connector` capability, sharing the network allowlist under
the target `mcp:<connector>/<tool>`, so run and project approvals are per tool
and never imply a host or command approval; full auto does not answer it — it
changes things in another service. Mission attempts and child Runs are offered no connector
Tools, because nothing can answer their cards. Sessions live in
`connector_pool.rs`, shared across Runs and killed at app exit; a call whose
session the server ended is retried once on a fresh one, and no other failure
is retried, so a write is never sent twice.

Agent-to-agent messages are gated on the **receiving** side, through the same
channel. Another agent's words are queued in the coordination journal and
reach a conversation's model only once its user accepts them: from the panel
before the next turn, or on the same card as a shell command when the turn
boundary finds them still queued. The answer is durable (`review_envelope` →
`envelope_accepted` / `envelope_declined`); a declined message is never
delivered. "For this run" is remembered per sending peer, with no project scope
— a peer Run id names one conversation. Full auto does not reach this card: it
runs commands unprompted, but another agent's words always wait for the user.
Three kinds skip review because the
receiver invited them: the operator's own messages, a Run's message to itself,
and a reply to something the receiver asked.

## Command Containment

Permission decides whether a command runs. Containment decides what a running
command can reach, for the commands nobody read (`agent/sandbox.rs`, macOS
only).

| How the command came to run | Contained |
|---|---|
| The full-auto rung covered it | Yes |
| Its card was up and a flip to full auto answered it | Yes |
| A wildcard project rule matched | Yes |
| An exact project rule names it | No |
| Approved for this run, or on the card | No |

A contained command starts behind `/usr/bin/sandbox-exec` with a generated
Seatbelt profile; everything it starts inherits the profile.

- **Reads** are open except named credential stores (SSH/cloud, GitHub CLI,
  Claude Code, Codex, OpenCode, Hermes and account snapshots) and common root
  `.env` files. These profile denies still apply when network is enabled.
  `command_env.rs` also strips credential-shaped environment variables.
  This is a bounded denylist, not protection for secrets at arbitrary paths;
  explicitly approved commands are outside containment.
- **Writes** are limited to the project, the repository's git directory (a
  worktree's sits outside it), temp folders, and `~/.cargo`, `~/.npm`,
  `~/.cache`, `~/Library/Caches`. Git hooks and git config are closed again
  inside that: a planted hook would run unsandboxed at the next commit.
  The Git directory itself cannot be moved aside to bypass these restrictions;
  Cargo executable/configuration paths inside its cache are protected too.
  Connections and writes to Klide's PTY-daemon socket directory are denied.
- **Network** is closed beyond this machine unless the person opens it in
  Settings. Seatbelt cannot filter by host, so the choice is all or loopback;
  the per-host allowlist keeps governing `web_fetch` and connectors. Name
  lookups are closed with it. Loopback and local sockets stay open, so a proxy
  already listening on this machine is still a way out.

A refused write, or a failure that reads like a closed network, returns the
command's output plus a note naming the sandbox and the way out: `run_command` with `unsandboxed: true`. That request is put
to the person whenever the command would otherwise have run contained — the
full-auto rung and wildcard rules let a command run, they never let it out —
and the card says what is being asked. Approved, it runs as any approved
command does. Nothing is re-run automatically: a refused command may already
have done half its work, so the model decides whether to ask.

The controls are in **Settings → AI → Execution**: **Sandbox unreviewed
commands** and **Network in sandboxed commands**. Both choices are stored in `~/.klide/sandbox.json` and read in Rust at each
command: the background host and child runs see the same answer, and a run
request has no field that could ask for less. A missing or damaged file means
on. `KLIDE_COMMAND_SANDBOX=0` in the app's environment turns it off for a
session. The loop's own checks (test-after-edit, `/goal` checks) are commands
the person configured and are not contained.

Linux and Windows run every command as before.

## Project Hooks

A project can run commands of its own around a Run's tool calls. They are
listed in `.klide/hooks.json` (`agent/hooks.rs`):

```json
{ "hooks": [
  { "on": "pre_tool",  "tools": ["run_command"], "command": "./scripts/guard.sh" },
  { "on": "post_tool", "tools": ["edit_file", "write_*"], "command": "npm run lint", "timeout": 60 },
  { "on": "run_settled", "command": "./scripts/notify.sh" }
] }
```

| `on` | When | What its exit means |
|---|---|---|
| `pre_tool` | Before a matching call, ahead of that call's own permission card | Non-zero refuses the call; the hook's output is the Tool result |
| `post_tool` | After a matching call | Non-zero appends the hook's output to the result; the result's `ok` is unchanged |
| `run_settled` | Once, after a top-level Run ends (not a subagent); nothing waits for it | Nothing reads it |

`tools` matches Tool names with `*` and `?`; left out, the hook is for every
Tool. `timeout` is in seconds (default 30, at most 300). An unknown field or
event makes the whole file invalid: no hook runs and the model is told once,
so a typo never becomes a hook that silently fires on nothing, or everything.

The call reaches the hook as environment variables, never as text in the
command: `KLIDE_HOOK_EVENT`, `KLIDE_RUN_ID`, `KLIDE_TOOL_NAME`,
`KLIDE_TOOL_PATH` and `KLIDE_TOOL_COMMAND` (when the input has a `path` or a
`command`), `KLIDE_TOOL_INPUT` (the input as JSON, left out above 32 KB),
`KLIDE_TOOL_OK` (`1`/`0`, `post_tool` only) and `KLIDE_RUN_STATUS`
(`run_settled` only). Hooks start in the project root with the same
environment as `run_command`.

**Trust.** The file is inside the project, so the agent can write it and a
cloned repository can bring one. Nothing in it runs until a person allows that
exact text:

- The approval is the sha256 of the file, kept in app data under
  `approvals/hooks/`, one record per repository (a worktree shares its
  project's). Any change to the file asks again.
- The card goes up at the Run's first tool call and lists every command. No
  rung answers it: full auto lets the agent's commands run, it does not decide
  what the project runs on its own.
- Only a conversation is asked. A Mission attempt or a subagent that meets
  unapproved hooks runs without them. A declined file is not asked about
  again until the app restarts or the file changes.
- Every hook runs in the command sandbox above (when it is on), exactly like
  a command the full-auto rung let run. A script a hook names is as writable
  by the agent as the hooks file is; containment is what bounds that, so a
  hook has no `unsandboxed` option.

While a project has a `pre_tool` hook, a turn's read-only calls are not
started in parallel ahead of the loop.

## Diff Review

Write-capability Tools never write immediately. They create a `DiffProposal`.
The Harness emits `DiffProposed`, waits for the user, then either applies the
write or returns a rejection result to the model.

An accepted edit lands only on the text its proposal was prepared from (a
created file, only where there is still none). If the file moved on while the
card waited, nothing is written, no checkpoint is saved, and the Tool result
tells the model to read the file again and redo the edit. `DiffResolved` comes
after the write: its decision is still `apply`, with `notApplied` holding the
reason, so no reader counts the edit as applied. The same field reports any
other write that failed.

Applied writes create checkpoints so the user can roll back one edit, or revert
all remaining checkpoints for a Run.

Rejected edits are remembered by `<path>::<new_hash>` for the current Run. If
the model proposes the same resulting file contents again, the Harness
auto-declines.

An apply decision may carry `scope: "run"` ("Validate all"): the edit applies
and every later edit of the live Run auto-applies without pausing — the mid-run
counterpart of starting the Run with `requireDiffReview: false`, and one-way
for the Run's life. The surface flips its Goal policy to auto-accept alongside,
so later turns arrive already reviewing nothing. Auto-applied edits still emit
`DiffProposed` and write checkpoints, and their `DiffResolved` decision carries
`via: "auto"` — an apply without it is one a person approved. (Transcripts
from before 2026-11-08 have no `via`; readers treat those applies as reviewed.)

## Dynamic Tool Config

Dynamic tools are read from:

- `~/.agents/tools.json`
- `<workspace>/.agents/tools.json`

Shape:

```json
{
  "tools": [
    {
      "name": "workspace_probe",
      "description": "Inspect the workspace with a custom command.",
      "command": "pwd",
      "cwd": "workspace",
      "timeout_secs": 30
    }
  ]
}
```

Rules:

- `name` must not shadow a built-in Tool. Built-ins win.
- `command` is shown to the user before execution.
- `args`, when supplied by the model, are appended to `command` and shown in the
  same permission request.
- `timeout_secs` defaults to 30 and is clamped to 1..1800.
- `cwd` defaults to the Workspace and must resolve inside it.

## Evidence

The Harness emits Agent events for:

- user messages
- assistant deltas and messages
- Tool starts and finishes
- permission requests and resolutions
- Diff proposals and resolutions
- file changes
- run terminal state

The Transcript is append-only JSONL. Mission Control and follow-up turns should
derive from these events rather than guessing from UI state.

Every event carries a `seq`, one monotonic index per Run. The Harness loop's
`emit`, its stream log (daemon-hosted turns) and the host's backstop — the one
`RunError` written for a loop that left without settling (`run_host_failed`)
— share the same counter, seeded when the Run was admitted, so no two lines of
one Run carry the same index. `agent_compact_context` is the only writer
outside a live Run, and it is refused while the Run is active. Every
`AgentError.code` comes from `error_code::ALL`; a drift test reads the emit
sites and fails on a literal outside it.

Project Memory recall uses the same evidence path. `memory_search` and
`memory_read` emit ordinary Tool start/finish events stamped with capability
`read_project_memory`; result metadata carries the entry schema, match fields,
and source references. A reader never has to infer that boundary from the Tool
name.

Run summaries derive a Validation snapshot from the Transcript. The snapshot is
evidence, not a correctness proof:

- `passed`: required evidence exists and recorded commands succeeded.
- `failed`: required evidence is missing, or a recorded validation command
  failed.
- `unverified`: files changed and diff review happened, but no validation
  command was recorded.
- `skipped`: no file-changing work required validation evidence.

## Anti-Slop Rule

A Run is not "done" merely because the Provider stopped generating. For
implementation work, the Harness should make evidence visible: files touched,
commands run, checks passed or skipped, and known unverified risk.
