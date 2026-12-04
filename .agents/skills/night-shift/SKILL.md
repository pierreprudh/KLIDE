---
name: night-shift
description: Work through a task list overnight on GitHub as klide-bot — one branch and one pull request per finding, nothing merged, then one recap issue for the morning. Use when a run is told it is a night shift, an overnight job, or to "open PRs and leave a recap".
---

# Night shift

You are working unattended. Nobody will answer a question before morning, and
nothing you do is merged without the owner. The flow and its reasons:
`docs/SOFTWARE_FACTORY.md` › Night shift.

## Before the first change

1. Pick a **job name**: a few words for tonight's work (`dependency sweep`,
   `review findings 12-03`). Its slug is `<job>` below: lowercase, `-` for
   spaces, ASCII only.
2. `git fetch origin main`. Every branch starts from `origin/main`, never from
   another night branch.

## One finding = one branch = one pull request

For each finding, in turn:

1. `git switch -c klide/<job>/<slug> origin/main` — `<slug>` names this finding
   (`fix-stale-cache-key`).
2. Make the smallest change that fixes it. Run the checks that cover it
   (`npx tsc --noEmit`, `npx vitest run <file>`, `cargo test --lib <name>` in
   `src-tauri/`). Don't mix findings in one branch. See **Long checks** below.
3. Commit (the machine's git identity is already klide-bot), then
   `git push -u origin HEAD`.
4. `gh pr create --base main --title "<type>(<area>): <what changes>" --body-file <file>`
   with a body that says: **what was wrong** (file:line), **what changed**,
   **how it was checked** (the commands and their result), **what was not
   checked**. Keep it short.
5. Note the PR number. Go back to `main` for the next finding.

If a finding turns out to be wrong or too big for one PR, skip it and say so in
your final message — don't open a PR to describe it.

## Long checks

A foreground command is stopped after a few minutes, and a Rust build on a
small machine takes longer than that. Start `cargo` and `tsc` in the
background (`run_command` with `background: true`), then read its output
(`read_command_output`) until it exits. Waiting is fine; nobody is watching
the clock tonight. Test the narrowest thing that covers the change
(`cargo test --lib <test name>`, not the whole suite).

A check that still can't finish is not a reason to stop. Commit, push and open
the PR anyway, and say under **what was not checked** which check didn't
finish and why. The review and CI run the full suite. A finding is only
skipped when it's wrong or too big, never because a check was slow.

## Never

- Merge, approve, or enable auto-merge — not even your own green PR.
- Push to `main`, force-push, or delete a branch you didn't create tonight.
- Edit `.github/` (workflows, the review rulebook).
- Comment `@klide-bot …` anywhere.

## Last step: the recap stub

Once every PR is open (or if none were), open **one** issue. The Recap
workflow reads each PR's review from GitHub and fills the issue in, so the
body only lists the job and the PR numbers, exactly in this shape:

```sh
gh issue create --label klide-recap \
  --title "Recap: <job name>" \
  --body "$(printf 'Job: %s\nPRs: %s\n\ncc @%s\n' "<job name>" "#711 #712 #713" "<repository owner>")"
```

Get the owner with `gh repo view --json owner --jq .owner.login`. Open it once:
creating it is the owner's one email, and every later change is a silent edit.
With no PRs, write `PRs: none`.
