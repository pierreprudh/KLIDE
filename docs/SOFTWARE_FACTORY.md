# Software factory

Klide's design for a factory, in the language of the `software-factory` skill
(mattpocock/skills, `skills/in-progress/software-factory`): **tasks** whose
**runs** start on a **trigger**, execute on a disposable **runner**, and keep
their only memory in the ticket tracker, the git host and the orchestrator. A
run never waits for a human; it ends, and a human's later change triggers a new
one. Decided in a grilling session on 2026-10-23.

Two phases, in order: first a factory that builds Klide, then Klide as the
control panel for remote factories. Only phase 1 is built.

## Phase 1 — a factory that builds Klide

### The problem

PRs merge with one brake out of three. Automated checks run (`ci.yml`), but no
automated review reads a diff cold, and human review is "merge directly". The
skill's rule is brakes before accelerators, one trigger at a time, so the first
task adds a brake and no speed.

### Services

| Service | Product |
|---|---|
| Ticket tracker | none yet — work lives in `TODO.md` and the changelog |
| Ticket source | none yet |
| Git host | GitHub (`pierreprudh/KLIDE`) |
| Orchestrator | GitHub Actions |
| Runner | an Actions runner (`ubuntu-latest`) |
| Observability platform | none: the Actions run page and the PR comment suffice |

### Task: automated review

`.github/workflows/review.yml`, rulebook `.github/review/REVIEW.md`, agent
`klide run` (docs/KLIDE_RUN.md).

1. **Trigger** — a PR opens, reopens or leaves draft; a push follows a *failed*
   review; or someone with write access comments `/review` (optionally
   `/review model=<provider/model>`). A push after a pass keeps the pass.
   Docs-only PRs (`*.md`, `docs/`) and lockfile-only PRs (`Cargo.lock`,
   `package-lock.json` — CI's build, tests and `cargo audit` judge those)
   pass without a run.
2. **Does** — Klide's own agent (`klide run`, the Linux binary from the
   newest `host-<source>` release) runs read-only — Plan mode, no edits, commands,
   connectors or subagents — on `REVIEW_MODEL` through OpenRouter, as one
   bounded pass: the diff in the prompt, 10 tool turns, 6 minutes and $0.50
   at most (`REVIEW_MAX_TURNS`, `REVIEW_TIMEOUT_SECS`, `REVIEW_MAX_COST_USD`).
   The model runs only once CI is green on the head (a `workflow_run` on CI,
   a re-run included); until then `review` is pending. A draft PR is not
   reviewed until it is marked ready. It judges the diff against `REVIEW.md`
   — after a passing review, only the commits since it, and nothing when
   those only touch Markdown or `docs/` — and writes no PR comment: the findings
   are the **Review findings** check on the commit (summary + notes on the
   lines in "Files changed"), and the `review` commit status is what `main`
   requires: `success`, `failure` (blocking findings) or `error` (no verdict,
   or the run broke — the check then quotes the run's own error). klide-bot
   approves once per PR, on its first pass. The day's reviews arrive as one
   email at 19:00 Paris (recap.yml, `recap.sh daily`).
3. **Triggers next** — nothing. There is no rework task: the author fixes.
4. **Human re-enters** — reads the comment, fixes and pushes, or applies the
   `review-override` label when the reviewer is wrong (the label holds for the
   PR until removed). Merge waits for `ci` and `review` to be green.
5. **Duplicates** — `concurrency: review-<PR>` with `cancel-in-progress`: one
   review per PR, a newer event cancels the stale one.

The model is not the agent's choice, the same principle as the product (see
CONTEXT.md, *harness and model independence*): `REVIEW_MODEL` is a repository
variable, changed in Settings without a code edit, and a `/review model=…`
comment overrides it for one PR so models can be compared on real diffs.

### Setup (once, by hand)

The workflow is inert until `REVIEW_MODEL` is set: it posts no status, so
nothing can be required yet.

- Secret `OPENROUTER_API_KEY`; variable `REVIEW_MODEL`, e.g.
  `openrouter/<vendor>/<model>`.
- A monthly spend limit on the OpenRouter key.
- Branch protection on `main`: require the `review` status.
- Create the `review-override` label.

### Known limits

- The reviewer reads `REVIEW.md` from the PR's own head, so a PR can edit its
  rulebook. Acceptable while every PR comes from this repo's own people.
- A verdict is the model's word. A PR crafted to talk the reviewer into a pass
  can get one; human merge stays the last brake.

### Next tasks, one at a time

Each waits until the brake before it has earned trust: a **rework task**
(fixes only what the review named, capped at two tries before `needs Pierre`),
then a **ratchet task** for the open review findings, then a **retro task**
that turns repeated misses into new `REVIEW.md` lines.

## Night shift

Mission Control → Night shift opens [read-only codebase scans](SCHEDULED_RUNS.md#codebase-scans).
Choose **PR recaps** to review work from the separate klide-bot workflow below.

An overnight run on a Remote machine opens PRs; the review reads them; one
email in the morning says what is ready. Built 2026-12-03.

1. **Evening** — Pierre starts a job on a Remote machine (the VPS) and tells
   it to follow the `night-shift` skill (`.agents/skills/night-shift/SKILL.md`).
   The run works on GitHub as the klide-bot App (machine GitHub access,
   PR #710): one branch `klide/<job>/<slug>` and one PR per finding, nothing
   merged.
2. **Night** — the Review workflow reviews each PR. A pass is klide-bot's
   approval, but GitHub never lets klide-bot approve a PR it opened, so every
   night PR still needs Pierre.
3. **End of the run** — it opens one stub issue as klide-bot: label
   `klide-recap`, body `Job: <name>` and `PRs: #711 #712`. It mentions
   nobody, so GitHub sends no email of its own.
4. **Recap** — `recap.yml` fills the stub from GitHub, never from the run's
   prose: each PR's state, its `review` status, and for a failure the first
   Blocking bullet of the Review findings check as "how to fix". It refreshes
   every open recap when a Review run completes or a PR closes, and only by
   editing (silent). A recap closes itself once every PR in it is merged or
   closed. `gh workflow run recap.yml -f job=… -f prs="711 712"` opens one by
   hand (`-f notify=false` for one that never emails); `-f issue=<n>`
   refreshes one.
5. **The email** — one per recap, Klide-styled (`.github/recap/email.html`,
   rendered from the machine block by `email.jq`: headline "N pull requests,
   M open with passing reviews", each PR with "Passed review" / "Needs a fix" and the
   fix, or "Merged" / "Closed"; "Open in Klide" is
   `klide://night-shift?recap=<n>&repo=<owner>/<name>`, which opens Mission Control › Night shift
   on that recap). The Recap workflow sends it through Resend the first time
   every PR has a final verdict (or is merged or closed), and before a recap
   closes itself — never on a later refresh. The label `klide-recap-emailed`
   records that it went, added only after Resend answered 2xx; a failed send
   fails the workflow run and leaves the label off, so the next refresh tries
   again (and the recap stays open until then). Refreshes from klide-bot.yml
   never send; they leave it to the Recap workflow.
6. **Morning** — Pierre replies on the recap (or on a PR):
   - `@klide-bot merge passed` — every open PR in the recap whose review passed
     on its current head; `@klide-bot merge #711 #712` — those, if in the
     recap; `@klide-bot merge` on a PR — that PR. Squash merges. Each merge is
     pinned to the reviewed commit (`sha`), so a later push is refused. One
     reply says what merged and why the rest didn't (failed review, no verdict
     yet, fork, draft, conflicts, branch moved).
   - `@klide-bot fix #713` (or `fix` on the PR) — one `klide run --work` on the
     PR's branch with its review findings as the task: no shell commands, 40
     tool turns, 20 minutes, nothing under `.github/`. Committed as klide-bot
     and pushed (not forced) with the App token, so the Review runs again and
     the recap follows. Same-repository branches only, never `main`.
   - or merge by hand.

Commands are the owner's only (`author_association` `OWNER`); other members
get a one-line refusal, everyone else silence. The comment is matched against
a fixed grammar and never reaches a shell. A comment that starts with
`@klide-bot merge` or `@klide-bot fix` but doesn't match gets the usage line,
not an answer.

### The recap contract

The in-app recap panel reads this; `.github/recap/recap.jq` is its one
implementation and `.github/recap/test.sh` (run in CI) its fixtures.

- An issue by `klide-bot[bot]` with label `klide-recap`.
- Title: `Recap: <job name> — N PRs · P passed · F need fixes`.
- Body: a table (PR, title, ✅ passed / ❌ findings / ⏳ reviewing with
  `· merged` / `· closed`, how to fix), a reply hint line, and on its own line
  `<!-- klide-recap {"version":1,"job":"…","createdAt":"ISO","prs":[{"number":711,"title":"…","url":"…","verdict":"pass|fail|pending","fix":"…","state":"open|merged|closed"}]} -->`.
  `<` and `>` inside it are written `<` / `>`, so a title can't
  close the comment.
- Verdict: `review` status `success` → pass, `failure` or `error` → fail
  (`error` says to comment `/review`), none or `pending` → pending.

### Merging as the owner

klide-bot can't approve its own PRs and `main` wants an approval, so a merge
goes out as Pierre: secret `KLIDE_MERGE_TOKEN`, a fine-grained PAT limited to
this repository with Pull requests + Contents read/write. It exists only in
Actions secrets — never on a machine — and the merge job uses it for exactly
two calls, approve and squash-merge, after it checked the review passed on
that head. Without it the job says how to add it.

### Setup (once, by hand)

- Create the label `klide-recap` (`klide-recap-emailed` creates itself).
- For the email: secrets `RESEND_API_KEY` (a Resend API key, sending access
  is enough) and `KLIDE_RECAP_EMAIL` (where it goes — a secret because this
  repository is public). Optional variable `KLIDE_RECAP_FROM` (default
  `klide-bot <onboarding@resend.dev>`, which Resend only delivers to the
  account's own address; use a sender on a domain verified in Resend
  otherwise). Without either secret nothing is sent — no email, no comment —
  and the recap is only in Klide (Mission Control › Night shift + the morning
  toast); it is labelled the same way so it still closes when settled. Neither the key nor the address
  is ever printed.
- Add the secret `KLIDE_MERGE_TOKEN` (above).
- The machine's klide-bot token needs `issues: write` to open the stub, beside
  contents and pull requests (PR #710 asks for those two only).
- The klide-bot App needs Issues read/write and Contents read/write (fix
  pushes) on this repository.

### Known limits

- Many mail clients (Gmail on the web among them) drop links whose scheme
  isn't http(s), so "Open in Klide" can be inert there; it works in Apple
  Mail. "Recap on GitHub" always does.
- The email is the recap at the moment every verdict landed; a fix pushed
  later shows on the issue and in Klide, not in a second email.
- A recap closing itself sends GitHub's usual "closed" notification.
- `fix` runs no commands, so it can't run the tests; the Review is the check.
  It reads the PR's own `AGENTS.md`/`CLAUDE.md` — acceptable for this
  repository's own branches, which is all it touches.
- The PAT is the repository admin's, and `main`'s ruleset lets an admin
  bypass it, so the review-passed check in the merge job is the real brake —
  the approval it posts is the record, not the gate.

## Phase 2 — Klide as the control panel

Not built. Factory runs stay remote; Klide shows them and hands them back.

- **Vocabulary** — a factory run is a **Run** whose source is remote (GitHub),
  beside the Harness and Delegate sources. Mission Control groups those Runs by
  the workflow that ran them. The skill's *Task* does not enter CONTEXT.md;
  Klide's Task keeps its meaning (a queued todo, the intent).
- **Take over** — a failed or waiting factory run offers *Take over*: the PR
  branch checks out into an isolated worktree (the `runIsolation` policy) and
  an AI panel opens there with the reviewer's findings and the PR link
  pre-filled, not sent. The operator picks the agent and model.
- **Out of scope** — Klide does not become the orchestrator. Clocks and
  automatic triggers are scheduling, parked in CLAUDE.md until budget/capacity
  in dispatch, validation contracts and durable background execution land.
