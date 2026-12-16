# Scheduled Runs

**Mission Control → Scheduled** is the home for schedules, in both Focus and
the workbench. Mission Control groups Runs, Scheduled and Night shift. **View: Scheduled** in the command palette opens it directly.
A failed schedule is indicated on the tab and Mission Control sidebar row. Create a named schedule with instructions, a Workspace, agent/provider,
model, mode, local start time, and Once, Every hour, Every 24 hours, or Every
7 days. Select a schedule to edit it, run it now, pause/resume, cancel, or remove
it. New schedule opens a modal popup with a single instructions composer,
subscription/provider and model controls in its toolbar, and aligned repeat,
date and time fields below. Klide tokens govern typography, surfaces, shape and
focus. The window shares the command palette and Skills window’s composer glass,
edge treatment, gradient scrim and Esc control. Layout references: [Kobra Dialog](https://kobra.systems/components/dialog),
[Kobra Form](https://kobra.systems/components/form), and
[Beautiful UI Prompt Bar](https://www.beautifului.dev/#prompt-bar).
Agent choices use a searchable, grouped glass menu with logos, descriptions and
a selected checkmark. Repeat, mode and Machine share its keyboard selection and
Escape behavior. Advanced holds the optional name, workspace, mode and Machine. Create/Cancel
remain visible while it scrolls. The chat composer has no scheduling clock.

Each occurrence gets a fresh standalone Run id and transcript. Scheduled keeps
a durable history with the intended time, start/finish times, execution target,
status, error, and an Open Run action. Opening a Run uses the existing transcript
and live reattachment path, including permission and edit-review cards. The
schedule is independent of manual Conversations: deleting or continuing an
occurrence's conversation does not delete or change the schedule.

## Codebase scans

In **Mission Control → Night shift**, pick one or more areas and optionally
name a folder, feature or problem. Without a focus the agent starts with
recent changes. Architecture uses the exploration stage of
`/improve-codebase-architecture`, including the project's glossary, design
decisions, deletion test and tests through the module's interface. The scan
carries these instructions so it also works on a machine without that skill.

**Choose schedule** suggests a single run at the next local 02:00.
Choose **Run on** first. This Mac needs to stay awake and logged in. A
Linux machine uses its own clock and checkout while the Mac sleeps.
If the helper predates report support, choose **Update helper**. The
machine must be reachable and its scheduler running to save a scan.

Under **Runner**, pick a signed-in CLI agent or **Kit**. A remote CLI starts
with its own default model. When the machine reports its model catalog,
you can select a specific model. Kit offers providers authorized on that
machine. Select a model from the provider list or enter its exact ID if
the Mac’s catalog differs. Check the provider, time and spending cap under
Advanced before saving. Klide rechecks the machine and account on save.
Use **Recheck** to review a changed login. No remote job falls back to this Mac.
**Schedule scan** saves a read-only Plan run. For an immediate check, select
the saved scan and choose **Run now**. **Manage schedule** opens its controls
in Scheduled. The scan stays in Night shift while its instructions start
with `Night shift scan · ` and its mode is Plan.

Select a scan to read the report and choose an earlier completed run from
the report menu. Each report comes from the original answer in that run's
transcript. Deleting the transcript removes access to the report.
**Discuss findings** reopens the local conversation. For a remote scan,
the machine returns only the report. **Discuss in new chat** prepares a
draft in the current project with those findings for you to review before
sending. Remote reports require an updated helper in Settings → Machines.

Scans ask for ranked recommendations, file references, before-and-after
diagrams or comparisons, and verification steps. Performance estimates
need measurement. Security covers maintenance, permissions and safe
configuration. Scans do not run shell commands, change code or open PRs.

**PR recaps** opens the separate [klide-bot review flow](SOFTWARE_FACTORY.md#night-shift).
Links in recap emails still select their original repository and issue.

## Persistent local service

On macOS a per-user launchd service runs `klide scheduled --data-dir <app data>`.
It owns both the clock and scheduled Runs through the existing Run host and
Harness, including API providers and subscription agents. Closing Klide only
disconnects its observer. The service starts at login and launchd restarts it if
it exits. It has no idle timeout. A kernel lease admits only one scheduler per
app-data directory. Other platforms currently report persistent scheduling as
unsupported rather than saving tasks that cannot run.

Creating a schedule, resuming it, or using Run now ensures the service is ready
before saving the action. Opening Klide with existing schedules also checks the
service. Scheduled shows its health and an Enable/Retry action. The launch agent
is `~/Library/LaunchAgents/com.klide.scheduled.<data-directory-hash>.plist`;
service logs are under `<app data>/scheduled-host/`. It points to the current
Klide executable. Keep the installed app in place. An updated app replaces a
responsive idle service; active or unreachable owners are left alone, with a
visible service error if an update cannot safely proceed.
When only the executable's build changes, the idle service restarts in place;
its unchanged launch-agent file is preserved and the job is not unregistered.
Only changes to the registration (such as the executable path or PATH) replace
the file and reload the job, avoiding repeated macOS background-item notices
for ordinary rebuilds and service retries.

The Mac must be awake and the user logged in. Sleep suspends work; shutdown or
logout stops the service. After waking or logging in, each overdue schedule
launches once. The service checks every two seconds; missed intervals coalesce
with no backlog. Repeats use elapsed intervals from the original due time, not
calendar rules: Every 24 hours may shift local clock time across daylight-saving
changes. Failures stop automatic repeats until explicit retry.

The service resolves this Mac's saved provider credentials and CLI logins at
execution time. Managed local inference uses the same readiness/startup path as
Send. Only the executable path, app-data path, PATH and service options are saved
in the launch agent; no credentials or prompts are copied into it. Environment
variables present only in a terminal session are not a persistent credential
store. Keychain access or an expired CLI login may require user action.

Permission requests wait while Klide is closed. Reopen Klide and Open Run to
answer them or stop the Run. Saved schedules strip temporary full-auto command
authority and conversation resume/history pointers, and resolve the current
approved-command policy at dispatch. Existing app-wide attention and activity
watchers follow active scheduled Runs even while Scheduled is closed. The
headless host retains its existing limits: Klide-native nested subagents and
`run_command(notifyOnExit)` observer follow-ups are refused; use ordinary
background commands with `read_command_output` when appropriate.

## Watch CI (event trigger)

Mission Control › Scheduled lists **Watch CI** under Triggers, below the
schedules, one per Workspace (`agent/ci_watch.rs`). Selecting it shows its
switch, agent and model in the detail pane and its firings under Run history. The scheduled service polls
`gh pr list --author @me` every two minutes for each watched Workspace. A check
that failed *after* the switch was turned on starts one Run per failing commit
(PR number + head SHA), at most three per poll. A commit never fires twice.

The Run is always Plan mode: standalone and read-only, with no command
authority and no Tool that could wait for an approval nobody is there to give
(connectors, network, commands, writes, subagents), whatever the captured
template said. Its prompt names the failing checks and carries an excerpt of
each failed job's log (`gh api …/actions/jobs/<id>/logs`), ending at the last
`##[error]` line and fenced as CI data, not instructions. It runs on the agent
and model picked in the detail pane; changing them keeps the watch's start time.

While Klide is open, the app posts the notification under its own name and
icon, on any screen, and the window shows a toast with **Fix it** and **Open**.
The window takes firings itself (`ci_watch_take`, on load and when the app
nudges it with `ci-watch:pending`), so a firing that landed while Klide was
closed is shown when it opens. Only a firing no open app claimed within 15 s
falls back to a small Klide notification app, with Klide's name and logo.
Development builds use this same sender because Tauri's development sender
uses Terminal's identity. The helper is prepared automatically in
`~/Library/Caches/com.pierre.klide/notifications-v1/Klide.app`; macOS may ask
to allow its notifications the first time. Clicking an old helper notification
does not repost it. State is `ci-watch.json` in app data, shared by the app and the
service under `ci-watch.lock`.

**Fix it** (toast, or the button beside a firing in Run history) checks the
PR's failing commit out in a fresh worktree on `klide/fix-pr-<n>-<sha8>`
(`ci_watch_fix_prepare`; a second click reuses it) and starts a Work
conversation on Focus there, on the watch's agent and model. Its first message
is one line — the smallest fix, a local run of the failing check, a commit, a
push to the PR's branch — with the read-only Run's diagnosis attached as a
note to verify (`CI #<n> diagnosis.md`). Every edit is reviewed as usual and the push is a command you
approve; a fork's PR is never pushed to. Fix it stands down with a note when
the failure no longer stands (the PR merged or closed, moved past the commit,
or the checks passed on a re-run), and the attached note also carries the
failed log the watch fetched, so the fix needs no connector call to find it.

Run history shows each firing with the agent's mark, the failing checks, and
Kit's verdict in one line once its Run settles.

## Controls and recovery

Run now starts a fresh occurrence without moving a repeating schedule's next
future due time. One schedule never overlaps its own active occurrence.
Pausing or cancelling prevents future occurrences; its active Run continues to
be tracked in history. Stop Run stops that occurrence. Removing an active
schedule is refused until its occurrence settles. Removing a schedule removes
its history index, while transcripts remain in ordinary Run storage.

Schedules and occurrence history live in `schedules.sqlite3` in app data,
independently of the configurable transcript location. A SQLite transaction
with FULL synchronization saves a fresh occurrence id before admission.
Successful admission saves its exact transcript boundary. Cross-process leases
serialize dispatch against edits/cancellation and transcript storage changes.
Each occurrence remembers its transcript directory. Revisions prevent delayed
UI reads from replacing newer service state.

Recovery leaves existing Run owners alone, then reads the terminal outcome once
idle. An uncertain dispatch or interrupted Run becomes a visible failure
requiring review; it is never replayed automatically. Automatic dispatch is
at-most-once, not exactly-once effects across a crash. Original
conversation-bound records migrate on read; an in-flight legacy occurrence
retains its original id for recovery, while future occurrences get fresh ids.

## klide-bot activity

Scheduled → Triggers → klide-bot keeps the GitHub answer/review settings in the
middle pane and shows **Bot activity** on the right. The list reads PR conversation
comments from the last 30 days through the pinned GitHub account, independently
of the local scheduled service and whether the GitHub answer bot is enabled.
It loads on selection, refreshes every two minutes while visible, and has a
manual Refresh action. Errors remain visible instead of appearing as an empty
history. Trusted human `@klide-bot` mentions and `/review` requests appear beside
the answer bot's replies and the review workflow's results. Bot results require
the workflow marker and a recognized bot account. Edited sticky reviews sort
by their update time so the newest verdict is visible. Issue-only comments are
excluded. The panel shows when it last checked GitHub.

All / Mentions / Reviews segments filter the same loaded activity, with a
highlighted selection and keyboard arrow navigation. Mentions includes human
mentions and bot replies; Reviews includes review requests and results. Each
PR keeps its events together, newest first, with the latest two visible and
older events expandable. Existing comments do not carry request/reply linkage,
so the grouping preserves their individual timestamps and labels.

**View on GitHub** opens the exact comment. On human mentions, **Look into it** revalidates the
comment and current PR state, gathers the description, paginated thread and
diff, and opens the current local agent in Plan mode in a worktree at the PR
head. A second click at the same head reuses that worktree and preserves local
work. Closed or merged PRs remain readable on GitHub but cannot start a new
investigation. The opening turn asks for findings before changes and never
posts a reply or pushes. This is separate from the bot's public GitHub answer.

## Remote machine target — plan (2026-12-10)

Today schedules and occurrences persist an explicit execution target, This Mac
is the only accepted one, and `ExecutionTarget::Remote` is refused
(`ExecutionTarget::available`). The night shift needs the opposite: work that
starts while the Mac sleeps. So a schedule that targets a machine is **owned by
that machine**: its clock, its storage and its Runs live there, and the Mac only
edits and reads them. This is the rule already written here: clock and Run
ownership move together; no local/remote fallback, no dispatch from both.

**Slice 1 — the machine keeps a clock** (built, `machine_clock.rs`). The machine's Run host
(`klide ptyd --data-dir ~/.klide/run-host`) starts with scheduler data
(`daemon_main_impl(.., Some(app_data))`, as `klide scheduled` does on macOS), so
one process owns both the clock and the Runs, with `schedules.sqlite3` in the
machine's `~/.klide`. It survives logout and reboot as a systemd **user** unit of
the worker account, which needs lingering: **Prepare this server** runs
`loginctl enable-linger klide` while it has root (beside the AppArmor
profile); a machine set up before that gets the one root command in Settings ›
Machines, like the old protect-keys step. Readiness reports the clock
(`scheduler: running | needsLinger | unsupported`). macOS machines keep using
their own launchd service; Windows stays unsupported.

**Slice 2 — the Mac edits a machine's schedules** (built). One SSH round
trip per operation runs `klide ptyd schedules --data-dir ~/.klide` on the
machine: an op on stdin (list, history, create, update, pause/resume/run
now/cancel/remove), one reply line on stdout. No Run host protocol bump; an
older helper answers with its usage line and the Mac says to update it. The
machine stores the schedule as its own (`Local`), refuses one its clock isn't
running for, and turns `~/` checkouts into its own paths; the Mac maps a local
workspace to the machine's checkout (`Machine::remote_checkout`) and shows the
rows as `Remote { machine_id }`. `Scheduled.tsx` reads each machine once a
minute; an unreachable machine keeps its last read, dimmed. **Run on** lists
the machines; it is fixed once saved (to move, remove and recreate). A
machine's Runs can't be opened or stopped from here until slice 4.

**Slice 3 — what a machine's occurrence runs with.** The Workspace resolves to
that machine's checkout for it (`machines.json` mapping, carried in the saved
schedule) and starts from the fetched upstream (#813). Credentials are the
machine's (CLI logins made there, synced API keys behind the secret wall,
klide-bot tokens when on). Nobody is there to approve at night, so a schedule
on a machine may keep **Runs commands without asking** (on by default, shown
on the schedule; the machine-only rule decided for the night shift). This Mac's
schedules keep stripping full-auto as today. A permission the Run still asks
for waits until morning (Open Run).

**Slice 4 — the morning.** History rows and Open Run read the machine's
transcripts through the existing remote replay. When Klide opens, it reads each
machine's occurrences finished since it last looked and raises one toast for
the night (the Night shift tab's notice), not one per Run.

**Out of scope here:** handing over open conversations at a set time
(`docs/MACHINE_SWAP.md` slice 3), triggers (Watch CI) on machines, more than
one owner per schedule.

**Acceptance:** on a fresh prepared VM (Lima, as for #809/#811), a schedule
every hour on the machine runs while Klide is quit and the Mac sleeps; a reboot
of the machine keeps it; the next morning Scheduled shows the occurrence and
Open Run replays it; an unreachable machine never makes the Mac run it instead.

Implementation: `agent/schedules.rs` owns persistence, history, claims, recovery
and the service clock. `scheduled_service.rs` owns launchd registration;
`pty_daemon.rs` hosts the authenticated socket and `daemon::RunHost` uses the
shared admission and Harness. The desktop observes schedule changes and handles
controls. `Scheduled.tsx` owns management; `scheduleStatus.ts` connects active
Runs to app-wide watchers.

Acceptance tests in `src-tauri/tests/scheduled_service.rs` run a real headless
process with isolated storage and local provider/CLI fixtures. They cover due
work without the desktop, restart without replay, waiting for permission until
reconnection, subscription dispatch, and an opt-in real launchd restart test.
