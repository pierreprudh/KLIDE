# Run Limits — design note (2026-12-11)

Status: slice 1 (per-run cap) built; the rest is proposal. Source of the ideas: LangChain, "Building
persistent agents" (2026-12-08). Their central point: a goal-driven agent
routes around rules that live only in the prompt, so every limit on an
unattended agent must be enforced by the harness, deterministically.

Klide already enforces several of these outside the prompt:

| Limit | Where | State |
|---|---|---|
| Wall-clock deadline | `agent/budget.rs` (`ExecutionBudget`, opt-in `run_timeout_secs`) | shipped |
| Command containment | Seatbelt sandbox, network-off (`HARNESS_CONTRACT.md` § Command Containment) | shipped |
| Repeated tool failure | `agent/failure_budget.rs` | shipped |
| Schedule circuit breaker | `agent/schedules.rs::settle` — any failed occurrence sets the schedule `Failed`; it never fires again until reviewed | shipped (threshold 1) |
| Money, per Run | `budget::cost_cap_reached`, checked at the top of each native turn | slice 1 |
| Money, per day | — | **missing** |
| **One stop for everything** | — | **missing** |

This note proposes the two missing pieces, then two follow-ups from the same
article.

## 1. Spend cap

### Problem

An unattended run (schedule, night shift, klide-bot answer, `/goal` loop,
background worker) on a paid API has no ceiling. A run that *succeeds* while
looping on an expensive model is never stopped by the failure budget or the
schedule breaker; only the optional deadline bounds it, and time is a poor
proxy for money.

### What exists to build on

Each native-loop turn already prices itself: `agent/mod.rs` builds
`AgentUsage.cost_usd` from the provider's real charge (OpenRouter) or
`model_capabilities::cost_for_turn` (list price × tokens with the cache split).
Local and subscription pairs are `None` — they cost nothing extra, so they are
never capped.

### Proposal

Two caps, both enforced in Rust, both off for interactive chat by default:

- **Per-run cap** — `run_cost_cap_usd: Option<f64>` on `StartRunRequest`
  (`runCostCapUsd` in TS), next to `run_timeout_secs`. *Built.* The loop
  already keeps the Run's running `summary.cost_usd`; before each turn — and
  before any compaction summary call, which also bills — it compares that to
  the cap. Once reached, the Run makes no further model call: like the tool-turn
  limit, it writes a closing message (spent vs cap, "send another message to
  continue") and settles with `RUN_COST_CAP` (retryable). No tools-free wrap-up
  turn: that turn would itself spend past the cap. Overshoot is at most the
  turn that crossed it.
  - **Settings → Harness → Spending cap** (None / $0.50 / $1 / $5 / $20) sets
    it on every native Run started from the panel. Default: none.
  - **Each schedule** has its own Spending cap (editor → Advanced), starting
    from the Settings value; the detail pane shows it. A capped occurrence
    fails, and the existing breaker stops the schedule.
  - `klide run --max-cost-usd <n>` sets it headlessly (night shift, bench).
- **Daily cap for unattended work** — one setting, e.g. "$5 a day for agents
  running without me". Scheduled occurrences, klide-bot and background workers
  check the day's unattended spend before admission (the `usage.rs` spend
  reading already exists) and refuse to start once it is reached. A refused
  occurrence is a visible failure, which the existing breaker turns into a
  stopped schedule.

Defaults: no cap anywhere until the user sets one (decided 2026-12-11).

### Open questions

- **Delegates** (Claude Code, Codex, OpenCode…) report cost at the end of a
  run, or never. The native cap cannot stop them mid-run. Options: cap only
  native runs in slice 1, and for delegates rely on deadline + daily admission
  check (cost is counted after the fact).
- **Unknown price** (self-hosted endpoint fronting a paid gateway): treat as
  uncapped, or refuse to run unattended without an explicit "this is free"
  flag? Proposal: uncapped, with a one-line note on the schedule.
- **Overshoot**: the check runs between turns, so a single huge turn can pass
  the cap. Acceptable; say so in the setting's help text.
- **Subagents** are separate Runs with their own totals; a parent's cap does
  not include what its workers spend. Slice 3's daily cap covers the sum.

## 2. Stop everything

### Problem

Stop exists per run and per schedule. There is no single action for "my agents
are doing something wrong, stop all of it now" — which matters most when the
Mac is unattended and work is spread across schedules, background chats in
ptyd, workers and a remote machine.

### Proposal

One command, `agents_stop_all`, reachable from the menu bar menu and the
command palette (and later the companion app):

1. Cancels every active native Run (their `CancellationToken`s).
2. Stops active delegate processes and background chats.
3. Pauses every `Pending` schedule (existing `Paused` status, so resuming is
   the normal per-schedule action, never automatic).
4. Disables the klide-bot answer trigger until re-enabled.
5. Records one entry: when, what was stopped, how many runs.

It does not touch remote machines in slice 1. A later slice sends the same stop
to each connected machine that owns schedules.

## 3. Follow-up: outcomes on runs

*Slice 1 built (2026-12-11):* `git/outcomes.rs` (`run_outcomes`) matches a Run
to the PR opened from its branch — the PR open when the Run happened, or the
first opened after it — with one cached `gh pr list` per repository. Mission
Control's run detail shows **Outcome: PR #822 · merged** (or open / closed
unmerged). Limits: a Run on `main` that never branched has no outcome; a Run
that switched branch mid-way is matched by the branch it started on. Next:
reverts, per-model rates, and handing outcomes to memory consolidation.

Attach what happened *after* a run to its transcript: PR merged / closed,
review comment resolved, branch reverted, user re-ran the same prompt. Klide
already watches PRs (CI watch, klide-bot activity), so the first outcomes are
cheap. This turns "the run finished" into "the run's work survived", which is
the signal model routing, the harness bench and the fine-tune data actually
need. Design separately.

## 4. Follow-up: memory consolidation pass

*Step 1 built (2026-12-11): **Tidy up** in Memory.* `memory/tidy.rs`:
`memory_tidy` returns suggestions (merge duplicate notes, retire stale or
contradicted ones) from a no-model check (every file a note is about is gone)
plus one tool-less call to the app's current model; `memory_tidy_apply` carries
out one the person accepted. Merges write one note and demote the sources to
`superseded`; retirements mark `stale`. Nothing is deleted, nothing changes
without a click. Next: run it on a schedule, then feed closed-PR outcomes in.

`MEMORY_ENGINE.md` PR 4 ("local consolidation") already plans this. The
article's version: a scheduled job reads recent transcripts and proposes
merges, prunes of stale or contradictory memories, and new lessons — into the
existing review inbox, never written directly. Worth doing only after the
spend cap, since it is an unattended run by definition.

## Not taken

- **Agents scheduling their own follow-up runs.** Tempting, but it multiplies
  unattended runs; revisit only once 1 and 2 have shipped and been dogfooded.
- **Multi-user threads, LLM/tool gateways, agent registry.** Klide is a
  single-user desktop app; the sandbox and permission rungs cover the
  single-user version of these.

## Slices

1. ✓ Per-run cost cap in the native loop + `RUN_COST_CAP` + Settings row +
   per-schedule cap + `--max-cost-usd`. Test `a_spend_cap_stops_before_the_next_billed_turn`:
   $0.40/turn under a $1 cap stops after the third turn.
2. Stop everything (local only).
3. Daily unattended cap at admission.
4. Outcomes, then consolidation — each with its own note.
