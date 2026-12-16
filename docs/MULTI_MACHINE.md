# One workspace across your machines

Product and implementation draft · 14 December 2026

> **Status: draft — a product sketch, not a description of the app today.**
> The parts that are already built are named in the tables below; the rest is
> the target experience. The handoff work it describes sits on
> `archive/2026-12-14-wip` and has not landed in `main`.

**A solo developer can start work on any connected computer, choose where
each agent runs, close the laptop and pick up the result from another
authorized device.** The developer owns the machines, the project and the
decision to move work. Klide keeps the conversation together.

## The experience to build

> Finish the export feature overnight. Use Codex on Build for the API,
> Claude Code on Studio for the UI, then have Kit check the result.
> Leave the changes for me to review.

Build and Studio are two servers the developer has already connected. Kit
proposes the work in the existing Mission card in Focus.

```text
Export feature                                      Runs on Build

API             Codex          Build          Personal subscription
Interface       Claude Code    Studio         Work subscription
Review          Kit            Build          API · after both tasks

Both servers have the project. You can close this Mac once Build accepts.

                                        Edit plan    Approve and run
```

The account names are examples. Show only verified choices. If Studio
needs a login, put **Sign in on Studio** on that row. If the interface
task stays on the laptop, say **This Mac must stay awake for Interface**.
Never silently change where work runs, which agent does it or who pays.

The developer approves once. Build records the plan and confirms it can
reach Studio without the laptop. Both agents work in separate worktrees.
Codex sends the API contract to Claude Code. Kit checks the combined
changes in a temporary worktree. A permission request pauses the affected
task according to its policy. In the morning, opening the same conversation
on another computer shows the result, outstanding decisions and checks
against the exact revision reviewed. The developer can inspect the diff,
continue remotely or bring the changes back.

## Keep Klide clean

| Where | What belongs there |
|---|---|
| Focus | The conversation, live output, a quiet machine name and the next decision. Show the plan only for work that needs several agents. |
| Where it runs | This computer and connected machines. Keep the chosen agent and model. Explain unavailable choices where they appear. |
| Settings → Machines | Connect a machine once. Show which agents, accounts and model sources are usable there. Put setup and diagnostics here. |
| Mission Control | Existing Runs, blockers, changes and checks. Open the same conversation from a Run. |

**A local-only user should see no extra setup, page or permanent control.**
Use the existing design tokens and components. Keep machine details, raw
agent messages and protocol names out of the default conversation. Surface
an error beside the action that failed, with one useful way forward.
Check keyboard use, narrow windows and both themes before shipping.

Count success in the interface. After setup, a single remote task should
require only a destination choice and Send. A ready multi-agent plan should
require one approval. From the morning result, the reviewed diff should be
one action away. Recovery must never require copying a prompt or starting
a second Run.

## Where we are today

| Capability | Current boundary |
|---|---|
| [Remote execution](REMOTE_MACHINES.md) | Standalone conversations can run over SSH with Codex, Claude Code, OpenCode, Vibe or Kit on a supported hosted API. Available logins and model choices vary by host. |
| [Moving a conversation](MACHINE_SWAP.md) | Moves happen between turns. Klide can carry native Codex, Claude Code, Vibe and OpenCode 2 sessions. OpenCode can assign a new ID when an earlier copy exists. The external request flow currently starts in Codex on Mac. |
| [Agent communication](AGENT_COORDINATION.md) | Local Kit can send a reviewed question to a supported remote Delegate. Each checkout keeps its own journal. See [the workflow](#ask-a-delegate-on-another-machine). |
| [Missions](MISSION_ORCHESTRATION.md) | The supervisor already tracks tasks, dependencies, approvals and evidence. Remote admission currently excludes Mission tasks and child Runs. |

A standalone remote task has already finished overnight with the laptop
off. The next test is whether agents on different machines can exchange a
result and start dependent work while the laptop remains off.

## Ask a delegate on another machine

A local Kit conversation can ask a question in a remote Codex, Claude Code
or OpenCode conversation. Both machines need a Klide build that supports
remote questions. Vibe can move sessions but does not expose the reply tool.
Use a checkout selected in Settings → Machines or a matching GitHub origin.
A matching folder name alone does not establish a project.

1. In Focus, start a remote delegate in the project or open its existing
   conversation from the machine. Let it finish its current turn.
2. Open a local Kit conversation in the same project. Ask Kit to use
   `agent_list` to find the remote delegate, then `agent_send` with
   `kind: "question"` to ask which test covers a specific change.
3. In the remote conversation, review the exact question and choose
   **Accept** or **Decline**. Accepting sends that question and wakes an
   idle conversation. A busy agent can read it on its next turn or with
   `agent_wait`.
4. The delegate answers through `agent_send` with the question's remote
   envelope ID as `replyTo`. A regular chat response stays in that chat.
   Kit can receive the answer through `agent_wait` or at its next turn.

For Codex, the tested setup is **Work** with **Approve for me**. This uses
Codex’s automatic reviewer inside the workspace sandbox. In Chat, Codex may
answer only in the conversation. A headless turn that requires interactive
tool approval can also fail to send. Accepting a question never changes the
agent’s permissions. If the reply was blocked, ask the delegate to retry
`agent_send` for the same envelope once its tools are available.

Klide sends only the approved question and an opaque address. The receiving
host checks the checkout and conversation before each operation and assigns
a peer identity. The reply returns as agent output. It grants no permissions.
If approval loses its connection, retry the same question. Repeated sends
reuse one journal entry. The client records receipt only after storing the
answer locally. A disconnected client resumes checking outstanding replies
when the project inbox reopens. Each polling window makes up to 60 attempts
with a maximum delay of 30 seconds between attempts.

This flow depends on the desktop client to relay answers. Unattended
server-to-server Mission dispatch remains separate.

### Offline verification

Run `cargo test --manifest-path src-tauri/Cargo.toml --lib kit_and_delegate_recover_a_single_answer_across_two_stores`.
The test uses the real coordination tools, separate journals and a fresh
authenticated socket server per request. It exercises a lost acceptance
response, duplicate reads, a changed message, an unrelated checkout and a
mismatched repository. It requires no model subscription or live SSH host.

## System design

These are proposed decisions for the first implementation.

1. **Separate viewing from moving.** Any authorized client can reconnect to
   a conversation. Viewing it never changes its execution host. A move
   waits for a turn boundary, verifies the destination and transfers the
   worktree snapshot and supported history. Only one host may write at a
   time. If ownership is uncertain, block new turns until reconciled.
2. **Choose the agent, model, account and machine independently.** Resolve
   the combination on the destination before approval and recheck at
   dispatch. Distinguish an installed CLI from a usable login. A request
   that depends on a laptop-hosted model cannot run through laptop sleep.
   Never copy login files, switch subscriptions or fall back to paid API
   usage automatically. Tell the user when a move sends session data,
   tool output or files. Hosted models still receive inference requests.
3. **Give each Mission one coordinator.** For unattended work, choose an
   always-on machine that can reach every participating host directly.
   Its supervisor records the approved plan, attempts and decisions. Kit
   can plan and review. Progress must survive Kit exiting and every client
   disconnecting. Use explicit pairing and project access for each host.
   A laptop's SSH connections alone do not authorize server-to-server access.
4. **Route messages through the coordinator.** Bind each participating
   workspace checkout to a verified project identity. Extend the existing
   journal and authenticated agent tools. Persist addressed messages,
   acknowledge delivery and deduplicate retries by message ID. Resume
   from the last acknowledged event. Keep agent output distinct from
   human instructions. A peer message cannot grant permission.
5. **Keep changes reviewable.** Pin the starting commit and snapshot.
   Give each write-capable attempt its own worktree. Return commit IDs,
   changes and check results. If branches diverge or edits conflict, keep
   both versions and ask for review. Invalidate checks when the reviewed
   revision changes. Never merge as a side effect of reconnecting.

## Delivery order

| Priority | Deliverable | Proof required |
|---|---|---|
| P0.1 | One reliable machine choice in Focus | With two machines, one ready and one missing a login, the same request shows the correct account and reason on each. A failed check starts nothing. Local use stays unchanged. |
| P0.2 | Continuity across clients | Start a remote Run from computer A. Reconnect from authorized computer B, replay missed output once and continue the same conversation. Refuse an unpaired client and simultaneous conflicting writes. |
| P0.3 | Agent communication across hosts | Kit on Build and a supported Delegate on Studio exchange a question and answer. Interrupt delivery, reconnect and verify one visible answer. A different project receives nothing. |
| P0.4 | One unattended Mission across two servers | Run the export example above. Close both clients before either worker finishes. Verify review starts on Build after both results arrive. Restart the coordinator and confirm no duplicate attempts. |
| P1 | More compatible agents, automatic placement and phone access | Suggest a destination with a reason, keep manual control and require consent for account or cost changes. Pair a phone to inspect progress and answer an approval. |

**Defer Team board expansion, chat channels, a plugin marketplace and a
separate fleet dashboard.** Revisit a Team board when another person needs
to take over a blocked Run with the same evidence and permissions. Keep
existing integrations working.

## First implementation task

Start with **P0.1**. Capture the current local and remote picker behavior.
Trace [machine checks](../src-tauri/src/machines.rs) through
[readiness](../src/machineReadiness.ts) and the
[move menu](../src/components/ai/MoveToMachine.tsx). Reuse those checks
for one Codex conversation on a Mac with two Linux targets.

- Show the selected machine, compatible account or model source and
  any blocker. If identity cannot be verified, say so.
- Recheck immediately before start or move. If the target went offline or
  its account changed, preserve the draft and ask the user to retry there.
- Test missing login, wrong account, unavailable model, lost connection
  and successful recovery. Assert that no fallback Run starts locally.
- Compare the local-only screen before and after. Keep the same path to
  Send and the same number of persistent controls.

This first change needs no new navigation, remote Mission dispatch or
automatic routing. Keep the current standalone Run restrictions until
the supervisor can enforce ownership and permissions across hosts.
