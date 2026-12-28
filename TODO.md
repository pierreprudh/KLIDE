# TODO

Working thesis: Klide is a quiet agentic coding control surface. Keep the VS
Code muscle memory, but make agent power available at the point of action:
mode, provider, context, skills, rules, diffs, and history. Avoid always-visible
dashboards, seeded demos, and telemetry panels unless the user explicitly opens
them.

## Self-hosted models on machines, 2026-12-28

- [x] Slice 1: a machine uses the self-hosted endpoints chosen for it, for Kit and routed CLI agents.
- [ ] Dogfood with a real model server and a real machine on the same network.
- [ ] Slice 2: a local server on the machine itself (Ollama, llama.cpp) found by the check, with no endpoint to type.
- [ ] The composer lists an endpoint's models from this Mac; ask the machine when this Mac can't reach it.

## OpenCode Go in key sync, 2026-12-24

- [x] OpenCode Go is a hosted provider, so key sync sends its key to a machine
  behind the secret wall. OpenCode's own `auth.json` is never written there: any
  command an agent runs could read it.
- [ ] Dogfood: sync to klide-vps, then OpenCode there on an OpenCode Go model.
- [ ] A conversation on OpenCode's own `opencode-go/…` model still needs a sign-in
  there; it could switch to the synced key by itself.

## Code intelligence — language servers in the editor, 2026-12-22

How it works: `docs/ARCHITECTURE.md` › Code intelligence.

- [x] TypeScript (5 to 7), JavaScript and Rust: errors, hover, completion, definition, references, outline, formatting.
- [ ] Dogfood in the installed app: a Finder launch, a worktree, a restricted folder.
- [ ] Kit reads the errors its edits cause, without running a full check.
- [ ] Rename and quick fixes, once an edit can reach files with no open tab.
- [ ] Definitions outside the project (Rust's standard library) open read-only; today they are not found.
- [ ] Python and Go servers.

## Dec 9 architecture leftovers — merged 2026-12-14

The four "Worth" candidates from the Dec 9 review, finished from agent worktrees.

- [ ] Provider menu: Focus (`buildProviderOptions`), Watch CI and the schedule picker still build their own rows; move them onto `useProviderMenu` + `providerMenuOptions` / `providerScheduleOptions`.
- [x] Provider menu: Foundations › Tidy up moved off the native select onto `useProviderMenu` + `providerMenuOptions` (2026-12-21) — same Local / Subscription / API rows, rows that can't run read quieted, ↗ to Settings › API keys for a keyless hosted provider. A `tidy` surface quiets signed-out CLIs (its menu offers no login).

## Delegate attachments — photos and documents for every CLI, 2026-12-13

PR #841: headless Delegate runs take photos and documents (`delegate/images.rs`).

- [ ] Dogfood in the app: drop a photo and a PDF on a Claude Code, Codex and Vibe conversation in Focus.
- [ ] Codex `-i`: untested (local ChatGPT login rejected every model); confirm a photo reaches it.
- [ ] omp, Hermes, Antigravity: untested; they get the photo paths in the prompt — confirm their file reader opens images.
- [ ] Live terminal sessions (AI panel PTY): a dropped file types its path into the terminal, the way Claude Code and Codex take a pasted image.
- [ ] Remote machine Focus on a non-native host becomes a PTY session; check the composer refuses attachments there instead of sending them nowhere.

## Workspace feed — live conversations keep up with each other, 2026-12-12

Every live conversation keeps up with the others: a shared workspace feed, so
nobody works blind and you never play messenger. Plan: `docs/WORKSPACE_FEED.md`.

- [x] Slice 1 (2026-12-12) — facts (run lifecycle from the journal, Kit file
  writes, editor saves) in `.klide/coordination/feed.jsonl`; Klide pushes
  only collisions into Kit's next turn, `agent_feed` (both doors) reads the
  rest on demand; the file trims itself to a day. A pushed ⚠ also shows in
  the conversation as a quiet "Heads-up" line.
- [x] Slice 2 (2026-12-12) — Delegate edits as facts (each CLI's own
  write calls, read from `ObservedToolCall`); `agent_list` rows carry
  `recentFiles`. Edits a Delegate makes through its shell are not seen.
- [ ] Slice 3 — `agent_post` announcements, quoted, never instructions.
- [ ] Slice 4 — Delegate next-turn digest.
- [ ] Slice 5 — collision toast; commits and merged PRs as facts.

## Dependency audit follow-up, 2026-11-18

- [ ] Remove the RUSTSEC-2026-0724 exception in `.cargo/audit.toml` once `keyring`
  and the Tauri notification and opener plugins use zbus 6.9.0 or later (Linux only).
- [x] Removed the dev-only picomatch advisory exception (2026-11-24): GitHub
  withdrew GHSA-fc5q-39xc-vjpf on 2026-11-18. The audit now blocks every
  high/critical advisory with no exceptions. See `docs/DEPENDENCY_AUDIT.md`.

## Continue on phone — pick up 2026-12-13

Branch `feat/companion-design` (stacked on Codex's unpushed `codex/companion`;
don't push until that lands). Live on klide-personal-vps.

- [ ] Install the new helper on the VPS the normal way
  (`scripts/remote-host/install-host.sh`, refused while a turn runs), then run
  `companion start` from it so `klide-phone.service` stops using the separate
  copy in `~/.klide/phone-helper/`.
- [ ] Reboot test: reboot the VPS as root; the phone service and page come back
  by themselves and the iPhone stays paired.
- [ ] Reinstall the helper from Settings › Machines to restore key sync.
- [ ] Decide phone approvals (they stay Mac-only for now).

## Scheduled runs on a machine — the night shift without the Mac, 2026-12-10

Plan: `docs/SCHEDULED_RUNS.md` › Remote machine target. A schedule on a machine
is owned by it (clock, storage, Runs); the Mac edits and reads.

- [x] Slice 1 (#817) — the machine's Run host keeps the clock; systemd user unit +
  `loginctl enable-linger` from Prepare this server (root command for older
  machines); readiness reports the scheduler.
- [x] Slice 2 — schedule requests over SSH (`ptyd schedules`); Scheduled lists each
  machine's schedules; the Machine field becomes a real choice.
- [ ] Slice 3 — occurrences use the machine's checkout, fresh upstream and
  credentials; "Runs commands without asking" allowed on machines only.
- [ ] Slice 4 — history and Open Run over remote replay; one morning toast.
- [ ] Acceptance on a prepared Lima VM: runs with Klide quit and the Mac
  asleep, survives a machine reboot, never falls back to the Mac.

## Machine swap — follow-ups from the first night shift, 2026-12-03

Live round trip passed 2026-12-02/03 on klide-vps with Vibe: move with
history, live tool rows (#678), a 4½-minute turn that tested and committed,
bring back to this Mac (#679, #681). Plan: `docs/MACHINE_SWAP.md`.

- [x] **Fresh server in a few clicks** (#809, #811, 2026-12-10): Direct SSH
  as root → **Prepare this server** makes a sudo-less `klide` account, key-only
  SSH, a firewall, the AppArmor key wall, the git author and security updates,
  then **Keep it private** joins Tailscale and closes public SSH once the
  tailnet connection is verified. Passed end to end on a fresh Ubuntu 24.04
  ARM VM.
- [x] Conversations started on a machine begin from the fetched upstream, not
  the checkout's stale HEAD (#813).
- [ ] **Agent CLIs sandboxed on a Linux Run host** (`delegate/contain.rs`,
  docs/REMOTE_MACHINES.md › Agent CLIs run sandboxed).
  - [x] Claude Code, verified live on klide-vps 2026-12-12.
  - [ ] Codex, OpenCode, Vibe, Omp, Copilot, Hermes: name each one's state
    folders (`contained_state`) and check a real turn on the machine.
  - [x] Through a real host: `tests/remote-machine-smoke.py` with this build on
    klide-vps passed, the CLI under `/usr/bin/bwrap` in `ps` (2026-12-12).
  - [ ] klide-vps's own host after the helper updates; then Ubuntu 24.04
    machines need **Prepare this server** again (the `klide-bwrap` profile).
  - [ ] Interactive Claude Code terminals on a machine (SSH + tmux,
    `pty_spawn::remote_spawn_spec`) start outside the host: wrap them too.
  - [ ] Kit's own `run_command` on Linux could use `Sandbox::bwrap_args` too.
- [ ] **GitHub access for the VPS that can open PRs but never merge.** Pierre
  wants an overnight run to push branches and open PRs by itself. Decided
  2026-12-03: as **klide-bot** (the App), the way hosted agents do it, not a
  machine account. Plan and limits: `docs/REMOTE_MACHINES.md` › GitHub as
  klide-bot.
  - [x] The `main` ruleset (PR + 1 approval after the last push, no
    force-push or deletion, admin bypass only); a passing review is
    klide-bot's approval, which GitHub never gives a PR klide-bot opened.
  - [x] Slice 1 — the host mints per Run, no global config
    (`machine_github.rs`): `klide github-token` (token / git credential
    helper), the key behind the secret wall, 1-hour tokens narrowed to the
    Run's checkout repository, `GH_TOKEN` + helper + klide-bot identity in each
    Run command's and Delegate CLI turn's own env, a host-refreshed token cache
    and a `gh` shim for runs longer than a token. Replaces
    `scripts/machine-github/` (removed).
  - [x] Slice 2 — Settings → Machines: the App key from a native dialog into
    the Keychain, editable App id, per-machine "Opens PRs as klide-bot" over
    the key-sync path, one quiet line on the machine row from a real mint.
  - [ ] Live proof on klide-vps: turn it on, a Run pushes a branch and opens a
    PR, `gh pr merge` is refused. Clean the #707 script's global git helper and
    `~/.local/bin/gh` wrapper there first.
  - [ ] Slice 3 — one-click App creation via GitHub's manifest flow.
  - [ ] Slice 4 — check, and offer, `main` protection on a repository before
    the switch is turned on.
  - [ ] Later: a token broker instead of a key on each machine; a `gh` that
    survives a process holding `GH_TOKEN` past the hour.
- [ ] **Night shift on GitHub** (docs/SOFTWARE_FACTORY.md › Night shift).
  Built 2026-12-03: the `night-shift` skill (one branch + PR per finding, a
  stub recap issue at the end), `recap.yml` filling and refreshing recaps from
  GitHub per the recap contract, `@klide-bot merge passed | merge #n… | fix #n`
  for the owner, and the in-app Night shift tab (#711). The `klide-recap` label
  exists and the machine token has `issues: write` (#710). Left: the
  `KLIDE_MERGE_TOKEN` secret, then one real night — stub filled, a merge, a fix
  that re-reviews.
- [ ] Machine setup checks git's author identity on the host. klide-vps had
  none, so Vibe set a repo-local "Mistral Vibe" to commit. Prepared servers
  get this Mac's author (#809); klide-vps set by hand 2026-12-10; still
  unchecked for machines added as a regular account.
- [x] Publish each host platform as soon as its own checks pass
  (`host-target.yml`, 2026-12-26). Until then `publish` waited for all: the Linux helper was
  ready 18 min after the #678 merge but published only after macOS Intel ran
  50 min and was cancelled.
- [ ] A branch dev build fetches the host its PR's CI built for the same
  source id (via the pinned `gh` account, checksum-verified) instead of
  "Choose downloaded host binary…".
- [ ] Overnight runs need a permission mode that can run commands: a headless
  Vibe turn on its default agent denies every `bash` call. Say so where the
  move happens, or suggest Auto / Smart approve for a moved conversation.

## Remote machines — native hosts and deployment, 2026-11-19

- [x] Host helper identity by Rust source, not commit (2026-11-24; done
  2026-11-25: `host-<source>`, id over `scripts/remote-host/source-paths`). An app
  installs `host-<its commit>` and checks the helper's `ptyd version` names
  that commit (`machine_install.rs`), so every push to main rebuilds four
  platforms — 40 builds since 2026-11-20 for 11 merges that touched Rust,
  queueing behind the free plan's five macOS runners. Key the release and the
  version check on the `src-tauri` tree id (plus `Cargo.lock`) instead; a
  docs or frontend merge then reuses the last build. PR builds were already
  narrowed to host files and one macOS runner (`linux-host.yml`).

Implemented in [PR #557](https://github.com/pierreprudh/KLIDE/pull/557):
macOS (Apple silicon and Intel) and native Windows x86_64 over OpenSSH.
Windows uses native processes and PowerShell; WSL is not required. Native CI
must pass before merge; physical-machine acceptance remains separate.

- [x] Implement matching macOS helpers, prerequisite setup and a detached host.
- [x] Implement native Windows OpenSSH setup, private authenticated sockets,
  kernel process leases, process-tree cancellation and Windows path quoting.
- [x] Select matching OS/architecture artifacts in discovery, readiness and the
  guided installer; cache a chosen helper while the destination is offline.
- [x] Add native Linux / both Mac architectures / Windows CI. Gate helper
  publication on runtime replay and installer checks; Windows also tests real
  OpenSSH detachment, private socket auth and owned process-tree cleanup.
- [x] Automatically publish matching, checksum-verified helper assets after
  each main merge with **Native host binaries** (`.github/workflows/linux-host.yml`);
  require each published target to pass its own native checks. A failed target
  does not block verified helpers for the other platforms.
- [x] Merge guided setup in [PR #571](https://github.com/pierreprudh/KLIDE/pull/571):
  shared popup / Settings controls, form-based SSH authentication and background
  access, fixed-size popup, left logo checklist with live facts and a moving
  progress marker, revisitable steps, confirmed deletion and dimmed unavailable
  machines. Matching Macs can reuse the verified app executable as their helper.
- [ ] Complete app-only setup acceptance on the real Mac mini, then native
  Windows OpenSSH: fingerprint / password / key prompts → install → Claude and
  optional GitHub sign-in → choose or clone a project. Exercise retries, saved
  setup, connection edits and removal in both the popup and Settings; verify
  the checklist and footer remain visible in light / dark and small windows.
- [ ] Verify setup recovery on real hosts: interrupted installation or sign-in,
  lost SSH, missing helper assets and outdated helpers. Retry must preserve
  saved settings and existing access, and must not restart an active operation
  when live readiness facts change.
- [ ] Document one reliable local test / update path: start `tauri dev` from
  the intended checkout, verify its served revision, and fully quit old app
  instances before testing a rebuilt installed app. An older dev server must
  not be mistaken for the merged build.
- [ ] Finish desktop distribution: signed/notarized Mac app and signed
  Windows installer. Helper binaries are separate from desktop installers.
- [ ] Clean physical-machine acceptance: install → sign in → launch a real
  task → turn off the client → reconnect and replay/live stream → Stop;
  verify active-upgrade refusal and host sleep/reboot behavior. Real Linux
  `klide-box` acceptance remains open too.
- [ ] Add native Windows ARM64 and Linux ARM64 helper builds after acceptance.
- [x] Accept repository-only access on the shared Mac mini: disconnect the
  earlier personal login, reuse the read-only repo key, clone into a named
  project folder, verify repo-local identity and unchanged global config,
  and complete a real remote conversation in its isolated worktree.
- [ ] Accept the folder browser's explicit New folder action on physical
  machines and repeat repository-only setup on Linux and Windows. Native
  tests cover isolation/key generation; browser fixtures cover setup.

## Conductor follow-up — product and business line, 2026-11-05

Customer confirmed: solo developers and small teams bringing their own agent
subscriptions. See [BUSINESS.md](BUSINESS.md) for the proposed offer, migration
acquisition plan, ordered delivery slices and pilot decision thresholds.

- [x] First code slice: Before merge in expanded Git Review PRs, reusing
  `git_pr_view` for current-head checks, review decision and conflicts. Distinguish
  unavailable/empty evidence and show individual check states; GitHub still
  enforces its branch policy. Snapshot refreshes when the PR is reopened.
  Verified: 1,900 frontend tests, production build/bundle split, 12 focused Rust
  GitHub tests, and the browser fixture layout with expanded individual checks.
- [ ] Installed-app acceptance against a real PR: failed/pending checks,
  requested changes, conflicts, no checks, and reopening after CI changes.
  This is the first slice, not a complete merge-readiness contract: unresolved
  review threads, required-check policy, local validation and todos remain open.
- [ ] Run the repository-first Conductor switching pilot, inspect a redacted
  export before specifying chat import, and test the proposed paid package.

## Design agent — visual feedback infrastructure, 2026-11-07

Reviewed 2026-11-08: browser half verified (typecheck, 21 unit + 21 Playwright
tests, `cargo check --features design-parity`). Findings and four decisions for
Pierre in [the plan's Review section](docs/DESIGN_AGENT_PLAN.md#review--2026-11-08).
Committed 2026-11-09 with the design-agent pilot code; the review findings below are still open.

- [x] Browser half of the first slice: production AiPanel fixtures for long
  conversation and empty composer, screenshot capture in two themes/two sizes,
  accessible snapshots, source/evidence hashes, local comparison report and
  overflow/fold/scroll/draft checks. See `preview/design-feedback/README.md`.
  The slice itself closes only with the desktop parity check below.
- [x] Decide the review's four questions (2026-11-09, recommended answers):
  council parked, Node, brief separate from the plan (captures no longer hash
  it), audit local.
- [x] Cross-run pixel identity (2026-11-09): fixed Chromium raster flags make
  two captures of one revision byte-identical (20/20 stills; the full matrix,
  96 stills over all seven scenarios, re-verified 2026-11-09); comparisons also
  report a declared perceptual count beside the raw one.
- [x] Record scoped native parity: 40 screenshot/AX pairs, all six scenarios in
  both themes/sizes; detailed interactions at light 900×700. `design:parity`
  prepares an isolated Mac test bundle. See the fixture README for launch steps.
- [ ] Complete remaining native checks: Send dispatch, horizontal code scroll,
  settled two-done child template, interaction replay in other configurations.
- [x] Simplify native configuration (2026-11-09): the parity file is a merge
  patch over `tauri.conf.json` (TAURI_CONFIG, the CLI's `--config` channel);
  `app_context()` is stock again, version/deep-link/bundle survive — pinned by
  `parity_config_merges_over_the_app_config`. Browser success does not
  authorize model trials.
- [x] Concurrent edits (2026-11-09): instead of a disposable worktree, the
  stability check, patch and copied inputs cover only the rendered set (Vite
  module graph + tooling). Verified: an unrelated mid-run edit completes, an
  edit to a rendered file fails naming it.
- [x] Small fixes (2026-11-09): `data-transcript-scroller`; one
  `preview/design-feedback/catalog.json` for scenarios/themes/sizes/time (the
  native menu had already dropped `result-and-diff`); contrast test moved to
  `src/styles/`; one console write.
- [x] Add tools/review, waiting/error, child activity and composer-menu
  scenarios using production controls and synthetic Run recovery/events.
  Capture command approval, expanded/rejected edits, keyboard answers,
  retry/cancel, child steps/status changes and menu selection/focus return.
- [x] Development reviewer entry: evidence/native-scope validation, image hash
  receipts (native preflight verified from a disposable workspace), tool-free Chat
  dispatch through the normal Run host and strict output
  validation. Six Rust evidence/wire tests; the local live proof is recorded below.
- [x] Live local vision canary: unpredictable color marker, strict answer, exact
  native HTTP image hashes. Preserve failed OCR/formatting and writer answers.
- [x] Build bounded local writer controller: isolated clone, exact file scope,
  fresh candidate images, capture/typecheck/flow gates, native checkpoints, atomic
  state, preserved patches, cancellation, stall and provider-attempt limits.
- [ ] Complete a live UI iteration with native candidate verification, next-Run
  candidate handoff and human quality judgment (remaining PR 4/5 acceptance)
  in `docs/DESIGN_AGENT_PLAN.md`; the council and blinded comparison (PR 6–8)
  wait on the decision above.

## Current priority — clean up local workflows before VPS

Direction confirmed 2026-10-26: VPS execution is the next major capability.
First finish and verify the existing local experience. This is a bounded
stabilization pass, not a requirement to finish every item in this backlog.
Existing recovery, approval, review and model-selection features stay the
baseline; unchecked items below are verification or specific remaining gaps.

- [x] Verify the current baseline (2026-10-26): all 1,753 frontend tests and
  the production build/bundle-split check passed. The full Rust test command
  passed outside the sandbox; the sandbox run denied local sockets/processes.
  This verifies automated checks, not the real-app acceptance pass below.
- [x] Complete a real-app acceptance pass: start an isolated Run, answer an
  approval, stop and resume, restart and recover the Conversation, inspect the
  Diff and validation evidence, then merge or reject and explicitly clean up.
  Exercise a native hosted model, a local model and a supported Delegate;
  record which combinations passed and any limitations.
  **Passed 2026-11-01** (Pierre tested it in the app; it worked). Sandbox `~/Documents/Private/klide-acceptance`,
  entry ⌘⇧P → Agent: New Run in Worktree, Work mode, Review policy, prompt
  "Add a `--max N` option to slug.sh … add two cases to test.sh, then run
  `sh test.sh`". DeepSeek Flash (OpenRouter) passed: isolated in its worktree,
  Stop then a follow-up resumed the same Run, 3 diffs + 2 commands waited for
  approval, Merge landed and `sh test.sh` passed on main. Claude Code restart
  and recovery: see the desktop quit/relaunch item below. Fixed on the way: the
  worktree run opened a panel the one-slot surfaces never draw, so the visible
  panel wrote to main (#386, plus the Worktrees window in the Git preview's
  glass); the auto-commit subject was the latest prompt and Merge left the
  branch behind (#387).
- [x] Foreground Worker acceptance in the app (2026-10-26, sandbox repo
  `~/Documents/Private/klide-acceptance`, DeepSeek Flash parent, Claude Code
  worker): setup stage ran and was shown, the worker committed on its branch,
  **Merge** landed it and removed the worktree; a broken setup said "Setup
  failed" with its output, started no worker, and **Discard** cleaned up.
  Fixed on the way: a Focus task sent OpenRouter's model to Anthropic (#295,
  #296, #297), the parent redid a worker's fix in the main checkout (#300),
  untracked `.klide/coordination/` blocked every Merge (#300), the setup
  failure drew as a boxed report with no way to drop its worktree (#301).
- [x] Background Worker acceptance in the app (2026-10-27, same sandbox):
  with the parent hidden, the worker's approval reached you as a toast under
  Claude Code's mark with Deny / Allow / Open, Allow from the toast resumed it,
  and its finish toasted; the parent's rail row showed it running. A worker
  asking to read outside its worktree led its card with "Outside its working
  folder (…)". Shipped on the way: `worker:status` / `run:attention` app-wide
  (#303–#305); toast answers on their own centred row (#306, #308, #309,
  #312); `›` for commands, not `$` (#307); a waiting conversation's name
  shimmers and a finished, unseen one gets an accent point that the loader
  condenses into (#315–#321); "I'm sending a worker: …" before the dispatch
  row (#322, #324); no worker approval toast while its conversation is on
  screen (#324).
- [x] A project names its own check (2026-10-28): `checkCommand` in
  `.klide/worktree.json`, shown on the dispatch card, Settings as fallback.
- [x] Shell-command approval transparency (code reconciled 2026-10-28):
  `preflight_command` surfaces recognizable outside-workspace paths in the
  permission reason and `externalPaths`; the card and notification name them.
  This is a best-effort argument scan, not containment of arbitrary shell code.
- [x] Background subscription approval forwarding (code reconciled 2026-10-28):
  `agent/daemon_client.rs` passes forwarded events through `attention::emit`, shared
  with app-hosted Runs. Asking/clearing and external-path payloads have tests
  in `agent/attention.rs`; the real-app restart/hidden-conversation acceptance
  above remains open.
- [x] Claude Code desktop quit/relaunch acceptance (2026-11-01, installed
  2026-10-30 build): recovered an answer completed with the desktop closed,
  restored and answered a pending approval after relaunch, and reattached to
  active work before Stop. Current-checkout process tests also cover approval
  arrival without a desktop, a repeated answer, and Stop while approval waits.
  Other subscription CLIs still need desktop acceptance. See
  [background verification](docs/BACKGROUND_CONVERSATIONS.md#desktop-acceptance--2026-11-01).
- [x] Implement macOS Stop cleanup for headless Delegate descendants
  (2026-11-01): one child owner for plain/streaming CLIs, OpenCode's per-turn
  server/client and Hermes ACP. Collect and stop descendants before killing
  the CLI; check process identity and clean process groups. Regressions reproduce
  a child in a separate session with a grandchild and leave an unrelated process
  alive. This fixes the orphan reproduced in the installed Claude Code build;
  it is not containment of already-reparented or externally hosted processes.
- [x] Retest Delegate Stop with Claude Code in the updated build (2026-11-02,
  Pierre-reported): started the 300-second Python command marked
  `KLIDE_STOP_TEST_42`, quit/reopened Klide, reopened the same conversation and
  clicked Stop. Pierre confirmed the flow worked; repeated
  `pgrep -fl '[K]LIDE_STOP_TEST_42'` checks returned no matching processes.
  This closes the Claude Code Stop/relaunch follow-up, not other CLI coverage.
- [x] Codex desktop quit/relaunch and reconnect/Stop acceptance (2026-11-04,
  Pierre-reported): repeated with `KLIDE_CODEX_STOP_03` and an explicit
  wait-for-completion instruction. Pierre confirmed "reconnect worked well
  test is ok" after the quit/reopen → same conversation → Stop instructions.
  No separate process-check output or exact build hash was supplied.
  Codex attempt 2026-11-03 did not pass (Run `mw1aftphmxu8ql`):
  `gpt-6-luna` was rejected for the ChatGPT account; two failed turns appeared
  as generic exit-code errors. Retry was incorrectly treated as an inbox wake,
  producing "Nothing is waiting" after switching models. Fixed 2026-11-04
  with explicit retry intent and preserved structured CLI errors; regression
  tests pass. A later `gpt-5.6-terra` turn started the sleep command but returned
  without waiting, so it did not establish reattach/Stop acceptance. Retest
  with a supported model and an explicit instruction to wait for completion.
  Codex's current headless adapter does not forward its native approvals;
  do not count the Claude Code approval relay as Codex coverage.
- [x] OpenCode desktop quit/relaunch and reconnect/Stop acceptance (2026-11-04,
  Pierre-reported): repeated the `KLIDE_OPENCODE_STOP_01` wait-for-completion
  test and confirmed "works perfectly" after the quit/reopen → same
  conversation → Stop and process-check instructions. No separate process-check
  output, exact model or build hash was supplied. Approval-pause recovery was
  not separately reported for this pass.
- [x] Cancel an individual Klide-dispatched worker from its activity row,
  including setup, slot waiting and execution. Setup shares the command
  process lifecycle: cancellation stops its process group before settling,
  starts no model, and retains the worktree for inspection/discard. The parent
  can continue after cancelling one worker. Automated coverage includes setup
  cancellation, parent Stop during setup and cancellation at Run admission.
- [x] Verify worker Cancel in the real app (2026-11-01, installed 2026-10-30
  build, sandbox `klide-acceptance`, DeepSeek Flash parent): the row's ✕
  cancelled a Claude Code worker during setup (no model started, worktree kept
  with Discard), an OpenRouter worker queued behind 4 running API workers ("it
  never started"), and a running OpenRouter worker; each time the parent kept
  answering. Composer Stop during setup also cancelled the child and kept its
  worktree. Not exercised: Cancel during a worker's approval pause (the
  dispatch ran its commands full-auto). The tray of a Delegate's own internal
  sub-agents is separate from a Klide-dispatched worker.
- [ ] Worker follow-ups found in the Cancel pass (2026-11-01): the parent
  ignored "in the background", a named model and "5 calls in one turn"
  (DeepSeek Flash sent one foreground `spawn_subagent` with no model, so the
  model question reappeared); the delegated line under the answer reads
  "failed" for a cancelled worker while its row says Cancelled. The wording
  is fixed (2026-11-02): a cancelled worker's result and background report
  say "was cancelled"; the parent ignoring instructions remains open.
  2026-11-25: the `spawn_subagent` description now leads with the three
  rules (background, the named agent/model, one call per worker). In isolation
  (`scripts/prompt-ab/spawn_subagent_ab.py`, DeepSeek v4.1 Flash, 3 runs
  each) the old text already passed background and named model; old 10/12, new
  11/12, within noise. The 11-01 failure did not reproduce without the real
  conversation, so its cause is likely context (Kit prompt, long history),
  not the description. Reproduce it in the app before changing more.
- [x] Worker capacity at admission (2026-10-27): API workers wait in a fair
  queue for one of 4 app-wide slots (15 since 2026-11-02), in front of the child Run
  (`agent/worker_slots.rs`), "Queued behind N running API workers" on the
  row, cancellable while queued. Verified in the app with a 2-CLI limit, then
  Pierre dropped the CLI limit (a CLI runs on its own subscription); bring it
  back as a second `Slots` if needed.
- [x] Consolidate local launch readiness from the existing checks: ready /
  unsupported / needs login / offline / unknown, with a reason and observation
  time (`launch_readiness.rs`, 2026-10-29). The worker card lists only workers
  that are not a definite no; a worker and a Mission attempt are rechecked
  with their model right before they start, and a definite no is refused with
  its reason (Mission: a recorded dispatch failure). A routed Delegate is
  judged on its source, not its own login. Unknown never blocks. Not yet on a
  picker or Settings row; extend the same answer for VPS later.
- [x] Reconcile README/TODO claims with acceptance evidence (2026-10-28),
  leaving unverified or unsupported behavior explicit. Results and remaining
  live checks: [acceptance evidence audit](#acceptance-evidence-audit--2026-10-28).
  This closes the documentation audit only; the stabilization pass stays open.

Exit: the checks above pass for the recorded supported paths, with no unresolved
blocker involving lost work, missed approvals, duplicate execution or misleading
completion. Then start the narrow VPS execution slice below. Phone control,
machine transfer, scheduling, new agent integrations and broad redesigns remain
later work; notarization and other desktop platforms keep their own release scope.

## Acceptance evidence audit — 2026-10-28

Documentation audit against repository code, tracked contracts, and the dated
acceptance notes below. No model calls, native app exercises, test suites or
release builds were run for this audit. A checked implementation item is not
proof of live acceptance for every runtime. Local notes and transcripts are
machine-local evidence, not fixtures shipped with the repository.

| Claim / flow | Available evidence | Remaining limit or check |
|---|---|---|
| Automated baseline | 2026-10-26 result recorded above; current [CI configuration](.github/workflows/ci.yml) defines frontend/build and Rust checks | Historical pass, not a fresh run. Linux tests enabled; Windows compile-only. Desktop acceptance still open |
| Foreground workers | 2026-10-26 record above: DeepSeek Flash parent, Claude Code worker, setup, commit, Merge cleanup, failed setup and Discard | Does not verify every runtime pair or cancellation stage |
| Background worker attention | 2026-10-27 record above: hidden parent, approval toast, Allow, finish notification and rail status; [attention handling](src-tauri/src/agent/attention.rs) | Hiding a conversation is not quitting the desktop. Individual Cancel and restart recovery still need acceptance |
| Worker cancellation / capacity | [Dispatch and setup regressions](src-tauri/src/agent/mod.rs), [worker validation](src-tauri/src/agent/tool_handlers.rs), [dispatch cancellation](src-tauri/src/agent/dispatch_cancel.rs), [API slot queue](src-tauri/src/agent/worker_slots.rs) | Live Cancel verified 2026-11-01 for setup, queued and running workers; approval-pause Cancel not exercised; orchestration capacity display still uses fresh planning state per task |
| `/btw` | Local note `docs/btw-live-acceptance-2026-10-26.md`: real Anthropic model, unchanged canary, concurrent main command, history and panel remount | No app/OS restart or live side-Stop exercise; Delegates that cannot enforce read-only are refused |
| Desktop quit/relaunch | [Background contract and verification scope](docs/BACKGROUND_CONVERSATIONS.md), [host placement](src-tauri/src/agent/run_host.rs) | Updated 2026-11-02: Claude Code completed-answer recovery, pending approval recovery and live reattachment passed on the older installed build; Pierre confirmed the updated-build quit/reopen → Stop retest passed, with repeated process checks finding no test command. Other CLIs remain unverified. Automated process tests use a fake CLI. Eligible standalone subscription Runs only on Unix; no VPS execution |
| OpenCode V2 | [Verification notes](docs/OPENCODE_DELEGATE.md#verification), captured CLI fixtures and reproducible mock-model transport smoke | Transport coverage is not a funded real-model desktop acceptance pass; V2 account switching stays CLI-owned |
| Local inference | [Live smoke record](scripts/local-inference/results/SMOKE.md) for Llama app/managed llama.cpp setup, tool calls and restart selection | Specific servers/model only; not the full local Run recovery/review matrix |
| Spreadsheets / races | Implemented tools and automated coverage; live acceptance items under v0.5.1 remain unchecked | Create/revise/reject/rollback on local and hosted models; race approval/restart/compare/merge/cleanup still owed |
| Compaction / caching / Auto | Dated compaction and Ollama continuation records under Context management; [routing contract](docs/MODEL_ROUTING.md) | Headless compaction, delayed Anthropic cache display and Auto desktop flow remain unchecked; no universal runtime acceptance claim |
| Goal completion / review | [Goal gate](src-tauri/src/agent/goal.rs), [permission engine](src-tauri/src/agent/permission.rs) | Bounded check retries; missing check or unchanged native Run can finish without a pass. Review policy and prior approvals govern prompts; shell path warnings are not containment |
| Project Memory | [Automatic draft creation](src/components/AiPanel.tsx), [review inbox](src-tauri/src/memory/proposals.rs), repository [.gitignore](.gitignore) | Automatic drafts require review; `.klide/memory/` is ignored here. Other repositories choose their sharing policy |

README now states these verification limits and follows the current local-first
stabilization → narrow VPS priority. No live acceptance item was closed by this
audit. Worker Cancel was verified live on 2026-11-01 (see above).

## Safety review follow-ups — 2026-11-10

Found by the safety review and competitor comparison; the self-contained fixes
merged in #513. Each item below needs a design call first. Review when there is
time, workspace trust first (every competitor has closed it).

- [x] Workspace activation consent (2026-11-13): exact-path opt-in before
  frontend Workspace activation and external-link handoffs; declining does
  not open a project or queue a CLI resume. New clones/imports ask too. This
  does not supply a backend restricted state or revoke existing schedules.
- [x] Workspace trust (2026-11-14): a folder nobody trusted opens restricted
  with a corner notification and one-click Trust (`workspace_trust.rs`,
  `~/.klide/trusted-folders.json`, recents trusted once on upgrade). Every git
  Klide starts goes through `git/cmd.rs`: always fsmonitor/`ext::`/editor/
  prompt off; restricted → hooks off, and Git paused unless the repo's own
  config is plain data (allowlist). Links to an untrusted folder still confirm.
- [ ] Trust follow-ups: ~~an "untrust" / trusted-folders list in Settings~~
  (done 2026-11-25: Settings › AI › Execution › Trusted folders, Remove per
  folder; untested in the installed app); project hooks, workspace skills and project connectors could also wait on
  trust (not chosen for the first slice); installed-app check of the notification.
- [x] Bound known secret reads (2026-11-13): native file/preflight checks now
  name GitHub CLI and agent login stores; the macOS command profile denies
  known home credential stores and common root .env files even with network
  enabled. Custom locations and indirect access still need the broader work.
- [ ] Full auto and secrets, remaining: command preflight is still a token
  scan; indirect reads, custom credential locations, inherited file descriptors
  and local services are not covered by the named macOS read denies. Full-auto
  web_fetch can send data without a card. Do not call the denylist a general
  exfiltration boundary; approved commands and other platforms remain outside it.
- [x] Connector tool consent (2026-11-13): server readOnlyHint no longer
  bypasses per-tool Run/Workspace approval, including under full auto.
  Discovery imports disabled (enable explicitly); existing rows show resolved
  variable names. MCP HTTP redirects are refused with configured headers.
  Server annotations still govern Plan eligibility, not permission to call.
- [x] Hooks (2026-11-24): the approval digest covers `hooks.json` plus each
  project script a hook runs (first word, or first operand after an
  interpreter); data a hook only reads stays out.
- [x] Skills (2026-11-24): a workspace skill's opt-in is keyed on its
  `SKILL.md` path + a hash of its text (`FileSystemSkill::opt_in_key`); home
  skills keep their folder id. Workspace skills switched on before this start
  off once.
- [x] ptyd (2026-11-24): the socket folder must belong to the current uid
  at 0700, every wire read is capped (`read_line_capped`, #554), and a peer
  on another account is refused from its kernel credentials before a byte is
  read (`getpeereid` / `SO_PEERCRED`).
- [x] Design canvas proxy (2026-11-13): rejects any Host other than its
  bound `127.0.0.1:<port>` before serving the token script or contacting the
  upstream; includes a hostile-origin regression.
- [x] Credential snapshots (2026-11-24): snapshots and live swaps are
  written private and atomically, `~/.claude.json.klide-bak` too, and
  scrollback logs + metas are created 0600 (an older log is tightened on its
  next open).
- [x] Listeners: a stalled local connection still holds the single accept
  thread of the model-source bridge and the hook server. Fixed 2026-11-25:
  all three tiny_http listeners share `loopback_server.rs` (no body read on
  the accept thread; counted threads; parked past the cap).
- [ ] Command rules: per-subcommand matching and deny rules, as Claude Code,
  VS Code and Zed do; a sandbox backend off macOS.
- [ ] Not verified by the review: background shells escaping the group kill via
  `setsid`, LaunchServices / Apple Events under `(allow default)`, `web_fetch`
  SSRF, the fixed gateway port 10100, the `hermes proxy` bearer.
- [ ] Release: an auto-updater, so a security fix reaches an installed copy
  (notarization is tracked under v0.5.1).
- [x] Refreshed `docs/competitors-2026-11-09.md` (local, 2026-11-24): the
  sandbox and hooks rows now describe what shipped in 0.7.0.

## Harness follow-ups

- [x] Strengthen native compaction continuity (2026-10-31): opening goal and
  latest request verbatim, latest recorded TODO state even after an empty
  summary, explicit tool outcomes, and summary guidance for constraints,
  blockers, verification and the next action. Repeated compaction and durable
  replay are covered without inference; real-model adherence remains unmeasured.
  Contract and limits: [Task continuity](docs/COMPACTION_CONTINUITY.md).
- [ ] Clean coding-quality benchmark baseline (deferred by Pierre 2026-10-31,
  alongside the VPS backlog): use the independent multi-file quality graders,
  fixed harness/model versions and repeated trials. Compare correctness,
  elapsed time and cost with cold/warm cache conditions separated; retain
  failures and sample counts. Grader tests passing is not a measured model
  quality gain. Run when the environment and representative tasks are ready.
- [x] Code Mode on/off benchmark (2026-11-16): three arms (plain reads, the
  `read_many` form, `run_script`) on DeepSeek flash and qwen3.5:9b — see
  `scripts/harness-bench/CONTEXT_RUNGS_RESULTS.md`. Code Mode stays off by
  default and away from local models; `read_many` is the middle rung.
- [x] `read_many` misuse guard (2026-11-16): `files: {from, key}`, a note when
  a glob matches files a listed index leaves out, a note when a count/sum has
  no `keep`; `pick`/`keep` JSON strings accepted. lfm3:1.7b rerun: too small
  for multi-file tasks in any arm.
- [ ] `read_many` to a default: rerun qwen3.5:9b with the guard, then offer it
  beside the plain read Tools.
- [x] Preamble stop: DeepSeek ends a Run after "I'll start by reading…" with
  no tool call (7 of 90 benchmark trials, every arm). Diagnose in the run loop.
  Diagnosed 2026-11-25: not a preamble stop. In 5 of the 6 recorded trials the
  model had called tools, then sent an empty reply; the loop took it as the
  answer and the benchmark printed the last non-empty text instead. Now an
  empty reply is asked again once (`TurnDecision::Empty`), a second one ends on
  a notice, and the benchmark records the true last reply and the Run status.
- [x] Measured `rquickjs` (2026-11-24): release `klide` binary 45.82 MB at
  560f0d1~1 → 47.02 MB at 560f0d1 (Code Mode), +1.20 MB (+2.6%), aarch64,
  same release profile. Re-measure the `.app` against the 27 MB budget at
  the next bundle.

## Orb follow-ups — remote work and continuity

- [x] `/btw` read-only side questions: reuse the conversation panel, transcript
  and Run controller; keep a saved child conversation with a bounded public
  parent-context snapshot on each send. Closing hides it; Stop targets only
  the child. Rust retains the read-only policy on resume and refuses delegate
  runtimes that cannot enforce it. Real-model in-app acceptance passed
  2026-10-26 with Anthropic Claude Opus 4.8: canary unchanged, writes/commands
  unavailable, side answered during a 90-second main command, and history plus
  read-only mode survived closing/reopening and a full panel remount.
  Evidence: `docs/btw-live-acceptance-2026-10-26.md` (local notes).
- [ ] VPS execution, first vertical slice: one SSH-connected Linux host, one
  supported CLI and an existing checkout. Launch, stream, stop and reattach
  after desktop disconnection; retrieve remote files/diffs and validation
  evidence without treating remote paths as local. Keep destination credentials
  on that host and reuse Run host admission/control semantics. Extract the
  headless host as needed; `agent/daemon_client.rs` owns the local daemon proxy (renamed 2026-11-17).
  Design note, words and open questions: [Remote machines](docs/REMOTE_MACHINES.md);
  machine setup: `scripts/remote-host/`. The first host is a local Ubuntu
  26.04 VM reached over Tailscale (2026-11-09), not a rented server; the
  bootstrap ran. Still owed on the box: `gh auth login` + `gh auth setup-git`,
  Claude Code login. Plan step 0 (2026-11-09): the CI-built binary
  (`linux-host.yml`) runs `klide ptyd` on the box — auth, ping, a shell
  session's spawn/snapshot/stop, survives SSH disconnect. Build on CI, decided.
  Claude Code background conversations (Chat, Work, Stop mid-stream) ran
  through it the same day — step 0 done. Native integration implemented
  2026-11-17: SSH transport, durable machine binding, remote transcript replay,
  live streaming/reconnection, controls and isolated conversation worktrees.
  Settings installs a source-matched CI host and refuses active upgrades;
  Remote changes reads the remote diff. Controlled-process and browser
  acceptance passed. Real Linux/Mac-disconnection acceptance is still pending
  because `klide-box` timed out. Remote Merge/Discard and individual artifact
  opening remain follow-ups; the complete VPS item stays open.
- [ ] Extend the unified launch readiness item above with minimal remote
  checks in the VPS slice, reusing `launch_readiness::Readiness` as the
  shape a remote host reports.
- [ ] Local ↔ VPS transfer, after VPS execution: settle the source, show the
  inventory/exclusions, checkpoint, verify the destination, then activate with
  a durable receipt and one execution ownership generation. Preserve the
  Conversation and historical Runs/evidence; subsequent execution gets a new
  Run and normally a fresh native session with portable history. Reconcile lost
  acknowledgements before retry; use destination credentials. Cover dirty files,
  duplicate activation, interrupted copy and stale source events. Preserve
  ADR-0002's explicit retry for interrupted Mission attempts.
- [x] Local scheduled Runs (2026-11-04; navigation updated subsequently):
  Mission Control → Scheduled owns named
  one-shot/repeating schedules and per-occurrence history. Each occurrence gets
  a fresh Run through the existing Run host, with durable claims, cancellation,
  restart recovery and explicit retry for uncertain dispatch. Create/edit,
  Run now, pause/resume, Stop Run and Open Run; composer clock removed.
  A persistent macOS login service owns the clock and Runs while Klide is
  closed and the Machine awake. Native approval/reconnect, CLI dispatch,
  restart/no replay and real launchd restart acceptance pass with isolated
  fixtures. Execution targets preserve the future VPS seam; remote selection
  remains disabled. See `docs/SCHEDULED_RUNS.md`.
- [ ] Revisit DeepSeek superagent research after local stabilization and the
  first VPS execution slice pass acceptance (added 2026-11-01). Explore observe
  mode for proposed GitHub work, explicit scope/authority, durable trigger
  deduplication, quiet attention handling and capacity for human follow-ups.
  Start with one event/rule and operator-approved dispatch through the existing
  Mission/Run path; measure usefulness, duplicates and review effort before
  considering automatic execution. [Detailed review](docs/deepseek-superagent-review-2026-11-01.md)
  (local research note, following this repo's docs policy). Sources:
  [original post](https://x.com/deepseekharness/status/2116857257245987236),
  [prototype](https://github.com/deepseek-ai/dsh-superagent-prototype),
  [philosophy](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/000-philosophy.md),
  [authorization](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/002-authorization.md),
  [execution](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/003-execution.md).
- [ ] Cross-machine project-context replication, after real multi-machine use:
  explicit scope, revisions, conflicts, exclusions and offline reconciliation.
  A transfer
  checkpoint does not require continuously synchronized workspace files.

- [ ] Phone companion — a premium app to talk to Kit while the Mac does the
  work, on your own models, listing only the ones usable now (direction
  confirmed 2026-10-26, scheduled for later). Plan: `docs/COMPANION.md`;
  screens: `preview/companion.html`.
  - [ ] Resident runs: the daemon hosts subagents and `consult_advisor`, starts
    observer wake turns itself, drops a replaced key from its token cache, and
    keeps its own connector pool. Then `background_eligible` widens to any
    standalone conversation (Missions stay app-side). Parity first, widening
    last, or API runs silently lose subagents and GitHub watches.
  - [ ] Usable models: the model half of Unified launch readiness above, one
    Rust answer with a reason per refused row; stars move from localStorage to
    a file both clients read.
  - [ ] Companion door in `klide ptyd`: HTTP + SSE over the daemon's existing
    operations, Tailscale interface only, QR pairing, device secrets kept as
    sha256, full auto refused from the phone.
  - [ ] iOS app with Tauri 2 from the same React components (needs the Apple
    developer account the signed macOS bundle also needs).
  - [ ] Native QR scanner in the iPhone app using Apple VisionKit. Add a
    **Pair a Mac** screen with camera guidance and QR highlighting. Scan the
    existing one-time QR, show the Mac's name for confirmation, then pair
    over Tailscale. Verify the flow on a physical iPhone with Xcode.
  - Open: push for "Waiting on you" needs an APNs sender (minimal relay).

Research and implementation audit: `docs/competitors-orb.md` (local notes).

## v0.5 — Agent Operations (feature-complete 2026-07-21)

- [x] Add direct race-flow regression coverage: persistence, malformed state,
  bounded history, isolated dispatch, partial failure, and orphan cleanup.
- [x] Remove a race worktree when its Harness run fails to start without forcing
  deletion of a dirty checkout.
- [x] Add CI gates for frontend tests/build and Rust tests.
- [x] Build and boot-verify the release-profile Apple Silicon `.app` bundle,
  including the embedded frontend and `ptyd` entry point.
- [x] Reconcile the README, changelog, and agent context with the actual v0.5
  product state.
- [x] Merge the architecture-deepening work through PR #17 and keep the full
  frontend/build/Rust validation gates green.

## v0.5.1 — Release hardening and publishing

- [x] Give Claude Code its reasoning-effort dial: low, medium, high, xhigh,
  and max, carried into terminal launch/resume and Focus headless turns.
  Unsupported or absent values leave the CLI default unchanged.
- [ ] Dogfood the spreadsheet path in the app: create, inspect, revise, reject
  a proposal, and roll a workbook back from a checkpoint — on a small local
  model as well as a hosted one. The Tools shipped in 0.6.3 with Rust and
  frontend coverage but no live in-app pass.
- [ ] Dogfood the full Tauri race path: dispatch, permission pause, restart,
  evidence comparison, winner merge, and explicit worktree cleanup.
- [x] Decide the distribution channel: GitHub Releases only, ad-hoc signed
  (2026-09-20). Notarization is deferred, not cancelled — the channel does not
  change what Gatekeeper does, since the quarantine flag comes from the
  download itself, so an ad-hoc bundle is still blocked on a machine that is
  not the build machine. The answer while the audience is small is to document
  the way past it (System Settings › Privacy & Security › Open Anyway, or
  `xattr -dr com.apple.quarantine`), which the README and the release notes now
  do.
- [ ] Notarize the macOS bundle when Klide is handed to someone who should not
  have to read install instructions. Needs an Apple Developer Program
  membership and a Developer ID Application certificate, then `notarytool
  submit` + `stapler staple` in the bundle step. Until then every release that
  ships a bundle repeats the Open Anyway note.
- [ ] Validate Windows and Linux. CI now builds both (2026-10-26, job
  `rust-other-os`): **Linux** compiles and passes the full suite; **Windows**
  compiles, and its test run is off until these 35 Unix-assuming tests are
  fixed or gated (`cargo test` on `windows-latest`, run 40367830430):
  conversation_store ×9 (all), agent ×9 (command_env venv, worker_setup ×2,
  tools secret-paths + preflight ×2, types emit-site scan, worker_dispatch ×2),
  delegate ×4 (claude_code ×2, copilot, list_runs), worktree_setup ×2,
  storage ×2, deep_link ×2, search, run_documents, pty_host, providers mirror
  (likely CRLF on checkout), memory proposals, klide_skill, coordination memo.
  Fixed on the way: `linkDirs` symlinks per platform, the PTY title watcher is
  Unix-only, and a stdio MCP server that dies at once now quotes its stderr
  instead of "Broken pipe" (a race on every OS, caught on Linux). Still owed:
  a real app build on each OS and a smoke test of key save/read and Quick
  Look's "no preview here" answer.
- [x] Make worktree-per-run isolation the default parallel-agent flow. Fresh
  Klide conversations and Mission Control task dispatches now create a branch
  before starting the Harness or delegate CLI; the worktree pin survives layout
  switches, failed delegate spawns clean up untouched checkouts, and only
  non-Git folders fall back to local execution.
- [x] Complete provider-aware waiting/exit markers for historical delegate runs.
  Claude Code and omp reduce user/tool/final-assistant turns, Codex consumes
  task-start/task-complete markers, and OpenCode bounds an unfinished user turn
  by recency. For Klide-hosted sessions, live blocked hooks and durable PTY exit
  outcomes override transcript guesses; Codex's notifier now carries its thread
  id so that join survives restart.

## Worker upgrades — comparison reviewed 2026-09-21

- [x] Return failed child Runs as failed Tool results, require a durable `done`
  state before accepting their report, and attach observed Git checkout state.
  A clean checkout is not validation; auto-commit failure must not be hidden
  behind an unconditional "committed" claim.
- [x] Carry an explicit source commit between dependent workers: `source_ref`
  resolves before approval, pins the new worktree, and returns `sourceCommit`.
  Testers can receive the implementer's committed changes without merging them
  into the parent. Uncommitted files are excluded and existing branches rejected.
- [x] Background dispatch: `spawn_subagent(background: true)` returns the
  child's Run id at once; the report is delivered at the parent's next turn
  boundary or by a follow-up turn (the observer watcher, asking the worker
  registry). Inspect / cancel / read-result go through the coordination verbs
  the child is already registered for; no second door. Shipped 2026-10-13,
  foreground/background Claude Code acceptance recorded 2026-10-26/27 above.
  Individual Cancel and desktop restart recovery remain open.
- [x] Align the orchestration capacity display with live admission usage
  (2026-10-29): `OrchestratorConsole` routes the whole plan against one
  capacity state carrying Rust's live API worker pool (`agent_worker_capacity`,
  polled every 3 s) and shows "API workers running n/4" (+ "· k waiting").
  The TS defaults now match Rust: 4 API workers (15 since 2026-11-02), Delegate CLIs unlimited.
  Mission attempts still take no API worker slot. Previously it constructed a fresh `createCapacityState()`
  for each task, rather than reserving against shared live occupancy. Rust
  already limits API workers to 4 with cancellable queuing (`agent/worker_slots.rs`).
  Delegate CLI workers deliberately have no limit. Other capacity kinds in
  `capacityPlanner.ts` remain a planning model, not enforced admission limits.
  Off-screen permission notifications are implemented (`attention.rs` and
  `runAttention.ts`); keep their live verification in the acceptance pass.
- [x] Make worker setup an approved, visible stage (2026-10-26). The dispatch
  card names the recipe's `setupScript`, the script runs to completion in the
  worker's worktree before the child Run exists (`ToolProgress` → "Running
  setup…" on the dispatch row), and a failure is the Tool's failed result: no
  worker, no tokens, worktree kept. Re-read at run time, a changed recipe
  voids the approval. Worker setup now responds to individual Cancel and
  parent Stop through the shared command process lifecycle; its configured
  `scriptTimeoutSecs` remains the timeout fallback (default 600 s).
- [x] Join worker results to validation evidence and a review/apply action
  (2026-10-26). The parent's check command runs in the worker's worktree when
  it reports (`WorkerOutcome::describe` in `agent/tool_handlers.rs`; result on the report
  and, for foreground workers, on the Tool metadata as `validation`). The dispatch row offers Merge / Discard while a
  worktree on the branch exists (`WorkerBranchActions`, Mission Control's
  semantics); nothing removes a worker's worktree on its own. A
  background worker's check takes the individual dispatch cancellation token;
  parent Stop intentionally does not cancel it, and the command timeout still
  bounds it. Live Cancel during validation remains unverified. Merge has no
  diff preview on the row: Git Review shows it.

Research and benchmark plan: `docs/workers-comparison-2026-09-21.md` (local notes).

## v0.6 — Dependable orchestration

- [ ] Make a Mission the primary outcome object: intent, task graph, acceptance
  criteria, worker Runs, and final evidence.
- [x] Mission attempts in worktrees of their own (2026-10-29,
  `missions/isolation.rs`): the Mission branch `klide/mission-<id>` starts at
  HEAD, each attempt forks from its tip, acceptance commits and fast-forwards
  it (refused with a failed `mission-integration` check when it cannot), the
  checkout is never written to and the Mission card offers Merge. Open: the
  recipe's setup script in attempt worktrees (needs plan approval to show it),
  a live run of an isolated Mission in the app (Harness + Delegate attempt).
- [ ] Add visible budget and capacity controls for dispatch, queues, retries,
  escalation, and stop conditions.
- [ ] Route bounded work by capability between the native Harness, local
  models, and Delegate CLIs without hard-coding provider brands into policy.
- [ ] Apply validation contracts automatically: static checks, tests, Diff
  scope, semantic review, budget, memory, and human approval.
- [ ] Add durable background execution and local-to-cloud handoff before
  unparking natural-language scheduling or proactive suggestions.
- [x] Agent coordination between Harness Runs (PR #84, 2026-09-05) and
  Delegate CLIs via the embedded MCP server `klide mcp coordination` +
  app-side bridge (PR #93, 2026-09-10). Every Run with a Workspace is on the
  plane whatever its Mode. Proven end to end by an opt-in test that drives a
  real `claude -p` turn into the journal (`a_real_claude_code_turn`,
  2026-09-11). Surviving an app restart is
  done (2026-09-11): the MCP server resolves the bridge from
  `coordination-endpoint.json` per call instead of holding a port, and the
  bridge rebuilds an unbound session from its scrollback record. Open
  follow-ups: wake an idle Delegate on accepted mail (Claude Code Stop hook
  blocking with the inbox as reason); dogfood Codex `-c` overrides after
  `resume` and OpenCode's `OPENCODE_CONFIG` merge; hold #3
  `From<AgentRunStatus>` in coordination.rs. Message quality hardened in
  PR #101 (2026-09-13): receipts read from the journal, replies bound to the
  original route, and the operator path answerable on both sides.

### v0.6 Slice 1 — durable Mission tracer bullet (started 2026-07-22)

- [x] Make Rust the durable Mission authority under `.klide/missions/`: one
  `mission.md`, task Markdown files, and an append-only `events.jsonl`.
- [x] Replace `MissionTask.runId` with multiple Run attempts plus one accepted
  attempt; retries and races no longer overload Task identity.
- [x] Compile authored Markdown + Rust events into the TypeScript
  `MissionState` projection and reconstruct the latest Mission on reopen.
- [x] Approve a plan, prepare a fresh attempt in Rust, dispatch through the
  existing Harness, and attach the Run to its Task.
- [x] Have the Rust Harness record its persisted validation summary back to the
  Mission after settling; downstream tasks unlock only after acceptance, not
  process exit.
- [x] Keep the first surface an editable task list/tier board. Graph layout and
  cycle validation remain slice 2.
- [x] Freeze each task's worker kind, provider, model, and diff-review policy
  into its Markdown spec when the plan is approved.
- [x] Move one-at-a-time dispatch/chaining into a Rust Mission supervisor so
  the next accepted-ready task starts while every frontend surface is closed;
  rejected attempts park for explicit retry and independent branches proceed.
- [x] Reattach the tier-board surface to Rust-started Runs from transcript plus
  the global event stream so permission/diff pauses remain operable on reopen.
- [x] Reconcile Missions once when a workspace becomes active after a full
  desktop-process restart. Terminal Harness summaries recover validation and
  continue the graph; missing/non-terminal summaries become
  `attempt_interrupted` and park for explicit retry instead of replaying edits.
- [x] Slice 2: add the task graph view, cycle validation, and Markdown-backed
  dependency manipulation without introducing a second graph state model.
  Graph derives from the same task `dependencies` (`missionGraph.ts` layout +
  cycle mirror; `MissionGraph.tsx` SVG view with a Board/Graph switch). Edge
  edits write the dependent task's Markdown back through `mission_save_task`,
  which now rejects cycles in Rust (`first_dependency_cycle`) as the durable
  authority. Edits are pre-approval only.
- [x] Dispatch approved Delegate tasks through bounded one-shot CLI commands
  behind the existing Delegate adapter seam. PTY/ptyd metadata persists the
  Mission link and process outcome; exit moves the attempt to explicit
  operator review rather than acceptance. Accept/reject records durable
  validation, and restart recovery never replays an ambiguous Delegate.

## OpenCode v2 delegate (shipped 0.6.9, 2026-10-12)

OpenCode 2.0 is a rewrite whose server API is an intentional breaking change:
a documented HTTP API under `/api`, bearer auth, and a separate binary
(`@opencode/cli`). Klide supports it beside v1 in one adapter — the installed
version picks the contract, nothing is migrated in place.

- [x] Support v2 in the existing `OpenCode` adapter, switched on the installed
  version (`configure_version` / `installed_v2`): v1 keeps the `--attach` +
  `/event` + `opencode export` path, v2 launches a private `--standalone`
  server, reads `/api/event`, sends `/api/session/{id}/command`, and handles
  permissions over `/api/session/{id}/permission`. Focus, interactive PTY
  sessions, Missions, resume, native slash commands and status callbacks all
  work; reasoning streams separately from the answer.
- [x] Recover an interrupted turn from durable history
  (`/api/session/{id}/message`) instead of trusting the event stream alone.
- [x] Discover v2 models through a private server so a down shared service
  can't hide local, free or configured models. Credentials stay in OpenCode
  (V2 keeps them in SQLite; the v1 `auth.json` account switcher is disabled
  for v2).
- [x] Connector discovery reads `~/.config/opencode/cli.json` as well as
  `opencode.json`, and accepts MCP entries under `mcp.servers` or `mcp`.
- [x] Isolated smoke test covering discovery, reasoning + answer streaming,
  resume, commands and status callbacks without paid inference.
- [x] Run listing and transcript reads for v2 stay on `opencode.db`, deliberately
  (2026-10-26). `GET /api/session` exists and is stable, but answering through
  it means starting a server, because the background service may be down and
  Klide must never wake it carrying a session's env. Mission Control history
  would then cost a process spawn per scan. The read is read-only SQLite on
  `session_v2` / `session_message`. Schema rechecked against 2.0.27. The tests
  build their own schema, so a later release that renames these tables would
  empty the list silently (`discover` returns nothing on a failed query):
  recheck on each OpenCode minor bump.
- [x] `GET /api/experimental/session/{id}/log?after=<seq>&follow=true`: not
  adopted (2026-10-26). It replays a session *on one server*; Klide runs a
  private `--standalone` server per turn, so there is no long-lived server to
  re-follow. An interrupted turn is already recovered from
  `/api/session/{id}/message`, and PTY sessions keep Klide's ring buffer + `seq`
  + `delegate_pty_snapshot` in `ptyd`. It is also still experimental. Revisit
  only if Klide ever attaches to the shared service.
- [x] MCP wiring speaks the installed version's shape (2026-10-26): v2 gets
  `mcp.servers.klide` + `disabled: false`, v1 keeps `mcp.klide` + `enabled`.
  Probed on 2.0.27 with a stub stdio server under `--standalone`: both shapes
  connect (v2 migrates the old one on load), so this removes a dependency on
  the migration, not a live bug. Never probe with `OPENCODE_CONFIG` set
  through a non-standalone command: it boots the shared background service
  with that env.

Docs: <https://opencode.ai/v2/docs/migrate-v1>, <https://opencode.ai/v2/docs/build/client>.

## klide-bot — PR review + fix on any model (plan: docs/KLIDE_BOT.md, drafted 2026-10-23)

- [x] Reviewer: read-only OpenCode on `REVIEW_MODEL` sets the `review` status
  and one sticky comment (PR #267). Inert until configured.
- [ ] Pierre: decide D1–D5 in `docs/KLIDE_BOT.md`.
- [ ] S0 — Pierre: secret `OPENROUTER_API_KEY`, variable `REVIEW_MODEL`, spend
  limit, `review-override` label. Done when three real PRs carry a review.
- [ ] S0 — after a week of reviews that hold up: branch protection requires
  `review` on `main`.
- [x] S0.5 — `@klide-bot` in a PR/issue comment gets a read-only OpenCode
  answer (`klide-bot.yml`); inert until `OPENROUTER_API_KEY` + a model are set.
- [x] S1 — Pierre: create the `klide-bot` GitHub App (Contents, Pull requests,
  Issues, Statuses: write) and add variable `KLIDE_BOT_APP_ID` / secret
  `KLIDE_BOT_PRIVATE_KEY`. (App 5890720, 2026-11-23; it answered on #583 and
  #603 as `klide-bot[bot]`.)
- [ ] S1 — `review.yml` mints the App token too (only `klide-bot.yml` does
  today), so the review and later `/fix` pushes act as `klide-bot[bot]` and
  trigger CI.
- [ ] S2 — `/fix`, `/fix <instruction>`, `/fix model=…`: OpenCode on
  `FIX_MODEL` fixes only the blocking findings, runs `tsc` + `vitest`, pushes
  one commit to the PR branch. Done when a planted break goes red → `/fix` →
  green.
- [ ] S3 (optional) — `AGENTS.md` review guidelines pointing to `REVIEW.md`;
  Pierre turns on Codex automatic reviews.
- [ ] S4 (later) — automatic rework on a failed review, 2 tries, then
  `needs-pierre`. Waits until S2 has earned trust.
- [ ] S5 — CI diagnosis in the cloud: a `workflow_run: completed` workflow
  diagnoses a failed check on a PR and comments as `klide-bot[bot]`, so the
  diagnosis exists with the Mac off. Klide's CI watch then shows the bot's
  comment instead of starting its own Run. (2026-11-24; key/model:
  `DEEPSEEK_API_KEY` + `KLIDE_BOT_MODEL`, PR #610.)
- [ ] S6 — `klide run` (scope: `docs/KLIDE_RUN.md`): replace OpenCode with Klide's own Harness. Pierre wants
  the bot fully proprietary (2026-11-24). A headless subcommand of the same
  binary (`klide run --read-only --model <provider/model> "…"`) that runs the
  Rust agent loop with no window: workspace = cwd, keys from env vars (no
  Keychain on a runner), Plan mode by default, the same tool registry and
  permission engine, the answer on stdout, the Transcript optional. Then a
  Linux build in CI (release artifact or `cargo install` cached), and
  `review.yml` / `klide-bot.yml` call `klide run` instead of `opencode run`.
  Done when klide-bot answers a PR comment with no OpenCode installed.

## Stabilize v0.2

- [x] Reconcile README with real delegate PTYs, Mission Control handoff, Project Memory, and Context Lens status.
- [x] Keep compile gates clean: `npm run build` and `cargo check`.
- [x] Run a live provider smoke matrix before tagging v0.2 (verified 2026-06-08):
  - [x] Ollama streaming + tools
  - [x] MLX chat via `mlx_lm.server` (no tool calling / Goal mode yet)
  - [x] Anthropic direct API streaming + tool calls
  - [x] One OpenAI-compatible API provider
  - [x] Claude Code / Codex / OpenCode delegate mode, including workspace diff refresh
- [x] Settings depth without persistent chrome — stats panel, keychain-backed keys, harness settings editor.
- [x] Skill management stabilization:
  - [x] Load skills from workspace `.agents/skills`, workspace `.klide/skills`, user `.agents/skills`, and user `.claude/skills`.
  - [x] Wire/test install + uninstall commands from the UI (SkillsModal → Install tab → `install_skill` / `uninstall_skill` Rust commands, full provenance-grouped loader).
  - [x] Auto-generate skills from finished sessions (`detectAndGenerateSkill` in `src/components/ai/summarize.ts`, writes to `.klide/skills/<slug>/SKILL.md`).

## Premium Polish (completed 2026-06-08)

- [x] Skills modal — vertical nav rail, FLIP-animated accent indicator, full-width header, paper-card instructions, full Tools & MCP inventory, group-by-provenance loader.
- [x] Shared FLIP indicator hook (`src/hooks/useFlipIndicator.ts`) — used by Skills nav rail, ActivityBar top zone, TabBar.
- [x] Activity bar — top zone (6 tools) + bottom zone (Settings + Profile) with a hairline divider. Top zone uses a FLIP-animated indicator; bottom zone uses a 3px dock dot.
- [x] Tab bar — FLIP-animated 2px bottom accent bar that follows the active tab's width.
- [x] Status bar — dot separators between status items, `klide-status-chip-btn` for action chips, glass blend on the surface.
- [x] Profile modal — local IDE profile (avatar + identity + workspace line, no account stuff).
- [x] Project Memory v2 — `find_install_skills` Rust command groups by author/repo metadata into "Vercel / Matt Pocock / Anthropic / Personal / Workspace" sections in the modal loader.

## Architecture deepening (started 2026-06-10)

- [x] Workspace module (`src-tauri/src/workspace.rs`) — one home for the Workspace-rooted invariant. Agent tool executions take `&Workspace` (not a root string); explorer commands resolve through `resolve_abs_entry`; `read_text_file` / `list_dir` now enforce containment too. Replaced `assert_in_workspace` + `resolve_existing_path` / `resolve_new_path`.
- [x] Phase 2 — close the plugin-fs bypass: migrated `@tauri-apps/plugin-fs` call sites (App.tsx save, AiPanel, SearchPanel, CommandPalette, summarize.ts, workspaceFiles.ts) to workspace-checked Rust commands, then dropped the unscoped `fs:allow-*` permissions from `capabilities/default.json`.

## Refactoring (completed 2026-06-04)

- [x] Split AiPanel.tsx (3809 → 902 lines) — extracted 9 sub-modules into `src/components/ai/`
- [x] One agent loop — retired TS tool-dispatch loop; Rust harness handles all modes (Chat/Plan/Goal)
- [x] Write-tool diff review wired — harness pauses for approval via `tokio::sync::oneshot`; `agent_resolve_diff` unblocks
- [x] Provider seam — `StreamingProvider` trait + shared `stream_provider()` loop; 3 adapters (Ollama, OpenAI, Anthropic)
- [x] Tool registry — Rust `ToolEntry` struct bundles schema + execution; frontend fetches schemas over IPC
- [x] Command palette — Cmd+P (fuzzy file search), Cmd+Shift+P (command mode, 9 commands)
- [x] Find-in-files — Cmd+Shift+F, Rust `search_in_files` command, results panel with file-open-on-click

## Next Product Moves

- [x] Editable harness settings: mode prompts, tool toggles, and tool descriptions (tool descriptions TBD).
- [x] Checkpoint rollback: preview files changed since a turn and revert selected files.
- [x] Mission Control v2: resume/open session handoff to the right CLI instead of read-only inspection.
- [x] Project Memory v3: cross-link entries to touched files (click `filesTouched` to jump to the file). Auto-summarizer watch is parked — current model is the user-triggered "Save as skill" sparkle, which the agent uses to capture reusable patterns explicitly.
- [x] Project Memory engine foundation: versioned kinds/review/provenance schema,
  deterministic local retrieval, and native `memory_search` / `memory_read`
  Harness Tools with their own `ReadProjectMemory` Transcript capability.
  Architecture, JSON Schemas, website SVGs, and the embedded-MCP PR sequence
  live in `docs/MEMORY_ENGINE.md` and `docs/KLIDE_MEMORY_SCHEMA.md`.
- [x] Memory auto-summarizer foundation (superseded by the v0.4 review inbox below): eligible completed native Runs propose a memory draft, controlled by `autoMemoryOnRunDone` (default ON). Automatic proposals do not become Project Memory until the user reviews and accepts them (`AiPanel.tsx`, `memoryDrafts.ts`). Explicit manual save actions remain available.
- [x] `userAnswerQuestion` pause tool + `/interview` slash command: new tool in the Rust registry that pauses the harness via oneshot, surfaces an inline Q&A card in the AI panel, returns the user's typed answer to the model. Built-in skill "Codebase Interview" shipped in `DEFAULT_SKILLS` (src/skills.ts) — visible in the Skills modal, toggleable like the Code Review built-in, and the system prompt picks it up automatically. Plan mode, read-only, writes `docs/codebase-decisions.md` at the end. The skill explicitly forbids re-asking the same question (the model must track asked questions in its scratchpad). The `/interview` slash command inlines a self-contained prompt so it works even when the skill is disabled.

- [x] Several API keys per provider, one main (2026-10-19): Settings › API keys
  saves more keys beside the one in use and switches which is main
  (`provider_keys.rs`); only the main key is ever sent.
- [ ] Budget management window: a spend budget per provider and per saved key —
  top-ups, spend against them, what happens at the limit (warn / stop / switch
  to another saved key). Today a budget is one localStorage figure per
  provider (`klide.budget.*`, Settings › Balance) and keys carry no spend.

## v0.3 Done — Agent-Control Foundation

Decision on 2026-06-15: call v0.3 shipped and move the product forward. The
foundation is now real enough: self-hosted providers, subscription delegate
PTYs, Mission Control handoff, Project Memory, skills, usage/provider settings,
checkpoint rollback, workspace-rooted filesystem access, and the interview
tooling are all in place.

The next milestone should not broaden into "more AI editor features." Klide's
lane is the local-first control plane for coding agents: watch, resume,
delegate, compare, review, and remember work across Claude Code, Codex,
OpenCode, local providers, and future cloud agents.

## v0.4 — Review Queue + Evidence Layer

Goal: make Mission Control answer the three operator questions in under 3
seconds: what is running, what needs me, and what changed?

- [x] Review queue: failed, waiting, idle, and completed delegated runs have explicit reasons (`runBoardReason`) and a clear next action. The attention queue (`AttentionQueue`) now gives every reason kind an inline hover action: failed/awaiting-input/idle → resume (ResumeKlide for Klide, ResumeCli for delegate CLIs); awaiting-review → Review (opens the detail pane); errored/queued tasks → QuickSend. Dropped the dead `onQuickSend` gate that left errored tasks actionless.
- [x] Evidence summaries: each run row shows last meaningful event, branch/worktree, files touched, diff/review entry point, tokens/cost, and memory status. (Done: last meaningful event — `last_event` parsed from the newest assistant turn in all 4 delegate adapters, shown as a quiet line under the row title; branch, files, tokens/cost, sub-agent count; diff/review entry point in the detail pane; memory status — `· memory` row chip + "Memory: Saved/Not saved" detail stat, matched by note `runId`. Klide's own runs now carry `last_event` too (enriched from the transcript in `write_summary`; `cost_usd` was already on `AgentRunSummary`) — live in-memory convos now also derive `last_event` (newest assistant turn, first line capped at 120 — `convoLastEvent` in `runLedger.ts`, mirroring the Rust `last_assistant_summary`), closed 2026-06-25. Worktree closed 2026-06-18: `delegate::runs::worktree_label(cwd)` detects a linked git worktree cheaply — `.git` is a *file* (a `gitdir: …/worktrees/<name>` pointer) for linked worktrees vs a directory for the main checkout, so one `stat` + tiny read, no `git` subprocess — populated centrally in `list_agent_runs`' existing `iter_mut()` pass over all 4 adapters. Surfaced as a "Worktree" EvidenceMeta in the detail pane and `· in <name>` in the compact row under `showEvidence`. Klide's own `AgentRunSummary` now carries `worktree` too — added the field + derive it from `cwd` via `delegate::worktree_label` in `agent_list_runs` (not persisted, so historical runs pick it up), closed 2026-06-25.)
- [x] Delegate observability: fix Claude routine design in Mission Control and restore missing sub-agent visibility for Claude conversations. (Claude parser now counts `Agent`/`Task` sub-agent calls and excludes inline `isSidechain` turns from message_count, surfaced as a row chip + detail-pane stat; removed the Claude-only `extract_routine_heading` title-hijack so routine badging is now one source-agnostic path in TS `runRoutineInfo`.)
- [x] Reviewable memory: completed runs draft memory notes that can be accepted, edited, or skipped before becoming durable project memory. (Auto-on-done now *generates* a note and parks it as a per-workspace draft in `src/memoryDrafts.ts` — localStorage-backed pub/sub — instead of writing. The Memory modal shows a "Pending review" section; selecting a draft opens an editable review (title/goal/notes/decisions) with Accept & save / Skip. `summarize.ts` split into `generateMemoryNote` (no write) + `summarizeAndHandoff` (generate+write). Explicit actions — manual Summarize, MC "Save memory" — still write directly. Setting relabeled "Auto-draft memory on run done".)
- [x] Settings performance: reduce settings open lag; defer usage/provider stat work so the settings surface opens immediately. (Root cause: all 9 sections rendered their subtree on mount — `display:none` — so ApiKeyRow ×4, LocalServerRow ×2 (+4s poll), and CustomEndpointsBlock fired per-provider status `invoke`s on open. Fix: sections now mount on first visit and stay mounted (`visitedSections` set + `Section mounted` prop), so opening to General pays only ~1 top-level call instead of ~7 serial ones. Stats parse was already deferred behind "Load stats".)
- [~] Product restraint: keep natural-language scheduling and proactive suggestions parked until the review/evidence loop feels excellent. **Multi-account unparked 2026-06-19** (review/evidence loop is now solid — worktree closed). See "Account switching" below.

## Account switching (delegate CLIs) — started 2026-06-19

Goal: switch which account a delegate CLI runs under (e.g. personal vs. work
ChatGPT for Codex). Model is **snapshot/restore only** — Klide copies
credentials the CLI already wrote (you log in normally); it never mints or
refreshes tokens, so worst case is "log in again", never "account broke".

Verified storage shapes:
- **Codex** — one plaintext file `~/.codex/auth.json` (`auth_mode` chatgpt|apikey, `OPENAI_API_KEY`, `tokens`). Stable identity: `tokens.account_id` (UUID) + email/plan decodable from the `id_token` JWT claims; apikey → sha256 fingerprint. Switching = swap the one file. No keychain.
- **Claude Code** — *two coupled pieces*: macOS Keychain item `Claude Code-credentials`/`<user>` (tokens) **and** the `oauthAccount` block + top-level `userID` in `~/.claude.json`. Switching = swap both atomically. Klide must keep its snapshots in keychain (Klide-namespaced), never plaintext.

Architecture: one generalized `src-tauri/src/accounts.rs` — provider-keyed
`AccountIdentity` (match key = stable `account_id`/fingerprint) + shared index
(`~/.klide/accounts/<provider>/accounts.json`, non-secret metadata only) +
per-provider capture. Generic commands `accounts_list(provider)` /
`account_save_current(provider, name)`. UI: Settings → Subscription → "Accounts"
renders a reusable `AccountsBlock` per provider (Codex / Claude Code / OpenCode).
Inline name field (Tauri's webview returns null from `window.prompt()`).

Slices:
- [x] **Capture + list + active-detect, all providers** (done 2026-06-19): list snapshots with active-detection (live identity vs saved), drift guard rejects unrecognised shapes, mode-600 snapshots. **Codex** → copy `~/.codex/auth.json`. **OpenCode** → copy `~/.local/share/opencode/{auth.json,account.json}`, identity = active account id. **Claude Code** → tokens copied from Claude's keychain item (`Claude Code-credentials`) into Klide's own keychain item (`Klide Claude Accounts`, never plaintext) + `oauthAccount`/`userID` snapshot file for later restore; listing is keychain-free (identity from `~/.claude.json`), only Save reads the keychain (one-time macOS prompt). omp has no auth → skipped. 6 unit tests.
- [x] **Activate (switch)** (done 2026-06-19): `accounts::activate` + `account_activate` command. Live-run guard — `DelegatePtyState::has_live_session(provider)` (PTY sessions now carry their provider) refuses a swap while a Klide delegate run is live (external terminals are invisible — documented limit). Codex/OpenCode → read all snapshots, then atomic temp+rename over each live file. Claude → restore tokens from Klide's keychain item into `Claude Code-credentials` + splice `oauthAccount`/`userID` back into `~/.claude.json` (one-deep `.klide-bak` backup, atomic config write). Format-drift abort if snapshot file count ≠ live layout.
- [x] **Premium inline UI** (done 2026-06-19): collapsed the separate Accounts block into the connection rows — Settings → Subscription → "Connections & Accounts" is now one row per provider with an `AccountControl` dropdown (active-account pill + ▾). Menu switches between saved accounts (✓ active, "switching…" feedback), inline "Save current login as…" name field, errors shown in-menu (incl. the live-run guard message). Fixes the earlier "too many rows / fiddly save / not premium" feedback.

Also fixed (same `prompt()` root cause): GitReview "Open PR" now uses an inline title/body composer overlay instead of `window.prompt()`.

Caveats baked in: old chatgpt-mode snapshots may hold stale refresh tokens → "may require re-login" (acceptable). Klide manages *other apps'* credentials, so it strictly snapshots/restores what you created.

## Context management — prompt caching + Rust compaction (PRs #214, #215, #218)

Shipped 2026-10-20: prefix-stable prompts, Anthropic/OpenAI/OpenRouter cache
hints, cache-aware cost, one-batch trimming with retained values, summary
compaction owned by the Rust loop (`agent/compaction.rs`, `kept` markers),
fit guard, adaptive thinking on current Claude models (dogfooded ✓).

- [x] Dogfood compaction in the app (2026-10-21, Ollama lfm2.5 at 32k): a batch
  that overflows alone is squeezed to the value store; mid-run compaction keeps
  going without re-reading (tool ledger); the follow-up keeps the thread
  (verbatim requests); Compact from the gauge panel; the fit guard refuses only
  what can't fit. Fixed along the way: PRs #219–#240.
  - [ ] a headless Run (worker or Mission attempt) compacts with no panel open
- [ ] Dogfood the cache: reply after 10+ min on Anthropic and check "N% cached".
- [x] Background-shells review leftovers (2026-10-26): the observer list polls
  only while an observer runs or a follow-up waits (`agent/observerPoll.ts`),
  and a wake turn that fails toasts an error with Open, not "updated".
- [x] Observer guidance is explicitly conditional: "Background observers
  (when run_command is available)" (`system-prompt.ts`). The block remains
  stable across Mode changes, preserving the frozen prompt prefix; it does
  not grant tools to Chat or Plan. Code reconciled 2026-10-28.
- [x] Stop a degenerate reply: a small model looping on one line streamed for minutes until the window filled (lfm2.5 after a bad prompt). The shared stream loop now closes a reply whose tail is one unit repeated (≥ 2000 bytes, ≥ 10 copies), keeps it up to the first repeat and says so (2026-10-25). Live check on a looping local model owed.
- [x] Record the exact fenced delivery in the transcript, with its position
  before the operator's message (2026-10-24). Peer mail, observer completions
  and background worker reports replay without changing the cached prefix;
  older observer transcripts still replay their original completion text.
- [x] Ollama continuations preserve structured tool calls and results
  (2026-10-24). The native adapter translates argument objects and `tool_name`;
  trimming and squeeze-to-fit can reach prior results. Live lfm2.5 check:
  the second request reused 221 of 242 prompt tokens. Cache-read counts are
  reported when the Ollama server supplies them.
- [x] Upgrade ironcalc to 0.9 (zip ≥ 9) and drop the three ignores in
  `.cargo/audit.toml` (2026-10-25 — ironcalc 0.9.1, zip 9.1; the file is gone).
- [x] Refresh base list prices in `pricing.rs`. The GPT-5 family is current
  (2026-10-22); Mistral and xAI per model from their own endpoints on
  OpenRouter, DeepSeek from its pricing page (peak rates), 2026-10-25.
- [x] DeepSeek row moved to the documented names (2026-10-29): default and
  light/standard `deepseek-flash`, strong `deepseek-v4-pro`. Checked against
  DeepSeek's pricing page, not a key (none on this Mac); whether the old names
  still answer is moot for new picks.
- [x] xAI row moved to `grok-4.7` (default + standard rung, 2026-10-29); xAI's
  model list names no bare `grok-4`. Docs-checked, no key on this Mac.
- [ ] Dogfood Auto in the app (the Rust side was probed live 2026-10-21,
  `auto_on_this_bench`): picker row, the meta line names the routed model, a
  follow-up stays on it, stars reorder the pick, reopen restores the thread,
  and "which model are you?" gets the routed model's name.

## Small Follow-Ups

- [x] Refresh the AI panel connection after saving or clearing a provider key.
- [x] Let Claude Code / Codex run as delegate agents in Goal mode; Klide surfaces resulting workspace diffs.
- [x] Show delegate PTY launch/live/error state in the terminal header.
- [x] Make Mission Control useful as a read-only transcript/log inspector.
- [x] Shelve `gemini-cli` — dead stubs removed.
- [ ] Design mode (#474/#475) in the real app: open it on a project's dev
  server, change a token and pin a comment, Send, and confirm Kit's edits
  arrive as diff cards and hot reload repaints the canvas.
- [ ] CLI versions (#115): click Update in the real app once per CLI (it really
  installs) and confirm the version on the Settings row changes.
- [ ] PDF drop (#266): drop a PDF in the real app (raw-body invoke + name
  header), open its card; collect kept PDFs whose attachment was removed
  before sending (no GC yet).
- [x] Background chats: the Delegate coordination bridge in `klide ptyd`
  passed `cancel: None`, so `agent_cancel` from a CLI in a background chat only
  recorded the request. It now trips the token of a Run the background host
  executes, as the app does (2026-11-09).
- [x] Focus composer drift (Sep 30 review, C5): skills reach the first Focus
  turn — since 0e3826c Rust injects the requested skill's instructions from
  every Run request, and Focus sends through the same AiPanel (2026-11-09).

## Focus delegate turns (shipped 2026-08-26, one gap parked)

Focus runs a delegate CLI headless and renders it as ordinary Klide messages.
Three fixes landed (`6c28a74`, `2e49d0a`, `adbcbf4`):

- Session reuse — the session id the CLI reports is remembered per run id and
  passed back as `claude --resume` / `opencode run -s`, so a turn sends only the
  newest message instead of re-folding the transcript. Verified against the real
  CLI: two turns, one session file, memory carried across.
- The fold no longer repeats text a delegate's own tool card already split off.
- The project command allowlist is carried into `--allowedTools Bash(<pattern>)`,
  so a headless turn may run what the user already approved. Verified: `gh pr
  list` was refused before, runs after.

- [x] A delegate command now writes the command allowlist (2026-10-02, Claude
  Code): its permission prompt is relayed to the same card the Harness shows,
  and "for this project" writes the store the next turn reads. Still parked for
  Codex: a `declined` command is visible as a failed row but raises no card,
  because Codex has no prompt hook in `exec` — that one needs the post-hoc
  "allow and continue" card.
- [x] Codex and omp have a `parse_stream_line` (2026-10-02): `codex exec
  --json` and `omp --mode json`, each resuming its own session, so Focus shows
  their tool rows like Claude Code's and OpenCode's. Fixtures are from the real
  CLIs; a live in-app pass with a funded Codex account is still owed.
- [x] Approvals are asked per call for Claude Code (2026-10-02): the headless
  turn names `mcp__klide__permission` as its `--permission-prompt-tool`, the
  bridge binds the prompt to the Run, and the operator answers on the Harness
  card (`agent/permission_relay.rs`). Codex and OpenCode stay upfront
  (`--auto` / `workspace-write`); a live in-app pass is owed.
- [x] A mode change made mid-conversation (Chat → Goal) reaches a resumed
  session (2026-10-02): the runner fingerprints the system block per session
  and, when it changed, says it again ahead of the message. Not through
  `--append-system-prompt`: Claude Code snapshots its system prompt on a
  session's first request and ignores the flag on `--resume`.

## Live connections to delegate CLIs (ACP) — parked 2026-12-22

Today each message to Claude Code, Codex or Vibe starts a headless process that
resumes the session, then exits. It works, so it stays. Reopen when that method
breaks, or when blocky replies, denied approvals or queued messages get in the way.

- [ ] Vibe first: `vibe-acp` over a generic version of `delegate/hermes_acp.rs`, This Mac only, setting off by default, current method kept as fallback. Check live text, approvals, Stop, old sessions, moves.
- [ ] Then Codex, directly through `codex app-server` (as T3 Code, Paseo and Orca do); no npm adapter.
- [ ] Claude Code last: it already streams and relays approvals; the gain is steering and no restart per message.

## Parking Lot

- The earlier "Context Lens" idea (heuristic auto-injection of folder
  descriptions, parent scopes, changed-file context) was killed along with
  the project-graph UI — the heuristics weren't earning their place.
  If a real project-graph signal ever lands, it should feed Memory /
  summarization, not the chat composer.
- `.klide/memory/` sharing policy — plain workspace files, ignored in this
  repository and not auto-committed. Other repositories choose whether to
  ignore or explicitly share reviewed memory; drafts remain private.
