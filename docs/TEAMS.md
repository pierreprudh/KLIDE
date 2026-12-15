# Klide Teams

Implementation and pilot plan · 2026-12-13

> **Status: draft — nothing here is in `main` yet.** The view, its Rust
> commands and its design specs were written on the
> `archive/2026-12-14-wip` branch and have not landed. Paths appear as code
> rather than links because the files do not exist here; the checkboxes below
> record progress on that branch, not in this repository.

## Using Team

Open a trusted GitHub project, click its name in the sidebar and choose **Team**.
The command palette also offers **View: Team (issues and agents)**. The
Team view (`src/components/Team.tsx`) uses the account selected in Klide.
Its Rust commands (`src-tauri/src/git/team.rs`) require GitHub CLI access
to github.com. Refresh reads the latest 30 open issues and 30 open PRs,
up to five recent comments and reviews per thread, and 50 assignable people.

- **New issue** creates a GitHub issue. **Assign** adds a person without
  removing previous assignees. Comments and review requests go to GitHub
  after you confirm the destination and account.
- **Review changes** loads the diff. Reviewers can approve or request changes
  against that commit. If the head moves, refresh and review it again.
- **Delegate** on an issue starts from the local HEAD. **Take over or ask**
  on a same-repository PR fetches its head from origin and checks the SHA.
  Inspect the editable prompt, then choose **Start local Run**. Klide creates
  an independent worktree and opens the selected CLI in Runs. Each CLI uses
  its own login and permission policy. Review its output before publishing.
- **People & agents → New agent** saves instructions for a local CLI or a
  GitHub handle on this device. Choose **Schedule…** on a saved CLI profile
  to open a new schedule with a copy of the instructions. Set the target,
  timing, mode and limits in [Scheduled](SCHEDULED_RUNS.md). A schedule
  runs independently of the shortcut. Pausing the shortcut does not stop
  scheduled or active work.
- Choose a GitHub agent to preview a mention and explicitly post it as a
  comment. For Klide Bot the app checks that the remote workflow is active.
  **Bot settings** opens its model and credential configuration. A posted
  mention confirms delivery to GitHub only. The bot must be installed and
  configured separately. External bot execution and cancellation depend
  on the service. Refresh to see replies.

## Development preview

Run `npm run dev` and open [the Team preview](http://localhost:1420/preview/teams.html).
It mounts the same component with simulated IPC (`preview/teams.tsx`).
Review PR #847, delegate issue #151 or add an agent. The preview sends
nothing to GitHub or providers. Try `?theme=sage-garden-dark`, `?error`,
`?stale` or `?disabled`. Run `npm run design:test -- team.spec.ts` for the
browser tests (`tests/design-feedback/team.spec.ts`).

## Proposed pilot

The next step is a shared issue-to-draft-PR workflow on GitHub Actions.
This section describes the target experience. Today's local CLI dispatch
and GitHub mentions do not automatically publish a PR.

## The first handoff

Alice owns issue #142, “Sessions expire after 24 hours.” She chooses
**Delegate → Klide Bot**, adds “Cover concurrent refreshes” and reviews the
request before sending it. Klide shows the repository, account, execution
target, permitted actions and limits. Alice can close her laptop.

The bot opens a draft PR. Pierre sees **Needs my review** in Mission Control,
opens the diff in Git Review and finds that the concurrency case is missing.
He requests changes. Alice can send that feedback to the bot for one more
attempt or choose **Take over** and finish with her preferred agent. A person
reviews the resulting commit and decides whether to merge.

At every step, a teammate with only GitHub can follow the issue and PR.

## What goes where

| Surface | Proposed behavior |
| --- | --- |
| Project menu → Team | Show **Assigned to me**, **Needs my review** and **Delegated** for the current repository. Each row shows the human owner, agent if any, latest confirmed state and next action. |
| Task detail | Put the request, attempts, replies, evidence and links to the issue and PR in one timeline. Offer Ask, Delegate, Stop or Take over when available. |
| Team → People and agents | List assignable people and configured agents. Show what each agent can do, where it runs and whether setup is complete. |
| Git Review | Request a reviewer, comment, request changes or approve the exact commit inspected. Refresh on a new push. |
| Scheduled | Keep clocks, recurring jobs and their history here. Link to the same agent settings and Runs from Team. |

Keep the existing Space as a local choice of projects and accounts. For the
pilot, GitHub repository access determines visibility. Use the pinned account
for every operation and clear the view on account or repository changes.

## Delivery order

### 1. Bring Klide Bot into Team

Start with a repository that already uses the [answer and fix workflow](../.github/workflows/klide-bot.yml)
and [review workflow](../.github/workflows/review.yml). Reuse
[bot settings](../src-tauri/src/bot_settings.rs) and
[activity](../src-tauri/src/bot_mentions.rs). Today the activity reader
recognizes PRs only, even though the answer workflow also accepts issues.

- [x] Open the Team view (`src/components/Team.tsx`) from the project menu.
  Read issues, assignees, PRs and review requests through the existing
  [GitHub commands](../src-tauri/src/git/github.rs) and [typed IPC](../src/ipc/git.ts).
  Distinguish an issue from a PR in the activity model and group by repository
  and thread number.
- [ ] Show Klide Bot as the first agent. Check the remote workflow, model and
  credential readiness. Offer setup guidance when unavailable. A file in a
  local checkout alone cannot establish that the bot is live.
- [x] Allow a human assignment and a previewed mention or **Request review**.
  Show the exact public or private repository audience before posting.
  Keep the existing owner-only fix and merge commands separate.

**Exit test.** Two accounts see the same owner. A question on an issue and
a review on a PR each produce one correctly attributed timeline entry per
event, including after a refresh. Read-only users see only permitted actions.

### 2. Delegate one issue to one autonomous agent

Add a dedicated, opt-in GitHub Actions workflow for **Implement issue**.
This is new work. The current answer job is read-only and the fix job starts
from an existing PR with review findings. Keep their behavior intact.

- [ ] Give the UI and an explicit `@klide-bot implement` issue comment the
  same request path. Exclude that command from the answer job. Accept only
  an exact command from an authorized human. Recheck repository access and
  policy in the workflow. Assignment, quoted text and bot replies never start
  work by themselves.
- [ ] Bind the request to the repository, issue, originating comment ID and
  base commit. Serialize work per issue. Persist the accepted request and
  attempt link before starting paid work. Reconcile redelivery, workflow
  reruns and uncertain responses against that record. Require an explicit
  retry for a failed attempt.
- [ ] Use [klide run](KLIDE_RUN.md) in a fresh checkout with a deadline,
  turn ceiling and a cost cap where metered. Start with edits only. Publish
  an allowed diff to a dedicated branch and draft PR through a separate
  trusted step. Exclude workflow changes and private Klide state. The agent
  gets no publishing or merge credential.
- [ ] Report unverified edits honestly. Work without commands can leave a
  diff and exit unverified. Distinguish that outcome from a timeout, crash or
  refusal. Show tests only from actual checks for the PR head, with a link.
  Escalate failures to the owner without automatically trying again.

**Exit test.** Alice closes Klide after delegation. Pierre can find the draft
PR and its evidence from another machine. Replaying the same request starts
no second paid Run. An unauthorized mention causes no Run.

### 3. Close the review and handoff loop

- [ ] Request a human reviewer. Bind decisions to the reviewed SHA and
  invalidate stale evidence when the branch moves. Keep repository rules in
  force. A bot verdict never grants human approval in this flow.
- [ ] Preview the objective, branch, exact commit, summary, checks, unresolved
  feedback and next step before sharing. Omit credentials, local paths,
  transcripts, private Foundations and Project Memory by default.
- [ ] **Send feedback** creates a fresh, human-authorized attempt on the
  expected head. **Take over** follows the [factory handoff](SOFTWARE_FACTORY.md#phase-2--klide-as-the-control-panel).
  Confirm the old writer has stopped, open the exact commit in an isolated
  worktree and prefill an unsent conversation. If the branch moved, show the
  difference and ask the person to choose the revision.

**Exit test.** A teammate can finish a blocked task with a different provider
without receiving the original session or credentials. A concurrent push
prevents stale approval and never gets overwritten.

### 4. Make agents reusable

Once the pilot works, add **New agent**. Pick a template such as Reviewer,
Issue implementer or Night shift, then choose a name, responsibilities,
repository, execution target, model, triggers and limits. Show a dry run of
the effective permissions before activation. Start on demand.

| Trigger | Policy |
| --- | --- |
| Mention or Delegate | One explicit request within the agent's approved scope |
| PR or failed CI check | Opt in per repository and event. Begin with a read-only diagnosis. |
| Recurring work | Reuse [Scheduled Runs](SCHEDULED_RUNS.md) and its failure handling on the selected machine. |
| Agent asks another agent | Initially stage a proposal for a person. Later require bounded depth, shared limits and duplicate prevention. |

Keep a stable agent ID across model changes. Record the profile revision,
actual engine, execution target and initiating person on each attempt.
Store personal profiles locally. Publish a shared profile only through
reviewed repository configuration. Each execution host independently grants
access to credentials and tools. Changing a profile cannot expand an active
Run's permissions.

## Ownership and recovery

| Record | Authority |
| --- | --- |
| Task, human owner, review and discussion | GitHub issue, assignees, linked PR and review events |
| Agent | Versioned profile with identity, capabilities, trigger policy and execution target |
| Attempt | One request linked to a Klide Run, Actions run or external job ID, with its source URL and pinned revision |
| Progress and cancellation | The executing host or external service. Klide shows the last observed state and refresh time. |

Use Rust for authorization, dispatch, reconciliation and persistence. React
renders snapshots and sends typed commands. Reuse [Run coordination](AGENT_COORDINATION.md)
for Klide-owned Runs. Keep external identities separate from local Run IDs.
Treat imported issue text, replies and tool results as untrusted context.

Show **Submitted** until the executor acknowledges work. On disconnect show
the last known state with **Refresh**. A stop request stays **Stopping** until
confirmed. Pausing an agent blocks future dispatch. Removing it revokes its
binding and preserves historical attribution. Never switch to a different
machine or account automatically.

Enforce limits at the executor. Show unsupported controls explicitly. A
native per-Run spending cap can overshoot by one turn. Daily team budgets
and a universal stop remain follow-ups in [Run Limits](RUN_LIMITS.md).

## External agents

Test two kinds of integration before designing a public SDK.

1. **Mention a repository bot.** Send a question or review request and
   reconcile its verified reply with the original thread.
2. **Delegate to a job service.** Submit a task, retain its job ID, refresh
   progress and collect a PR or other evidence. Offer follow-up and Stop only
   if the service supports them.

Evaluate Grok Bot and Dots as candidates. Verify their actual interfaces,
authentication, data sharing, cost reporting and cancellation behavior before
promising support. Reuse MCP Connectors when the required tools exist. A
connector alone does not establish durable job tracking.

Each adapter declares supported actions, required grants and where data
goes. Test setup, revoked access, duplicate delivery, interrupted polling,
updates that request new grants and removal with an active job. Publish an
adapter contract only after both integrations demonstrate the same workflow.

## Pilot decision

Run the handoff with two people and one bot in a test repository, then repeat
with one person acting as owner and reviewer where repository policy permits.
Record setup time, manual trips to GitHub, duplicate attempts, missing
evidence and whether the reviewer could take over without asking for context.
Fix any duplicate dispatch, unintended publication or stale approval before
expanding access. Defer a hosted team service, shared live sessions and a
marketplace until the pilot identifies a concrete need.
