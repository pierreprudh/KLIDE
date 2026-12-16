#!/usr/bin/env bash
# Night-shift recaps (docs/SOFTWARE_FACTORY.md › Night shift). Reads every
# PR's state, `review` status and review (the "Review findings" check) from GitHub and writes
# the recap issue per the contract in recap.jq. Run from the default branch's
# tree only (recap.yml, klide-bot.yml).
#
#   recap.sh create <job> <pr>...     open a recap, print its number
#   recap.sh refresh <issue>          fill a stub or rewrite a recap in place
#   recap.sh refresh-open [<pr>...]   every open recap (containing one of <pr>)
#   recap.sh targets <issue>          {job, createdAt, prs} of a recap, or exit 1
#   recap.sh row <pr>                 one PR's live row (contract fields + more)
#   recap.sh findings <pr>            the PR's review (check summary), raw
#   recap.sh daily                    the day's one email: every PR of the last 24 h
#
# Env: GH_TOKEN (writes), READ_TOKEN (reads; default GH_TOKEN), REPO
# (owner/name), BOT_LOGIN (who recaps are by, e.g. klide-bot[bot]).
#
# The email (email.jq): one per recap, once every PR is final. Only a run
# with RECAP_SEND=1 sends it (recap.yml); any other caller refreshing a recap
# leaves the email — and the closing that waits for it — to that workflow.
# RESEND_API_KEY + RECAP_EMAIL send it through Resend, from RECAP_FROM; with
# either missing nothing is sent — the recap lives in Klide's Night shift tab. NO_EMAIL=1 on create
# opens a recap that never emails. Neither the key nor the address is printed.
#
# Everything from GitHub
# stays data: it moves through jq and files, never through the shell.
# jq programs are single-quoted on purpose.
# shellcheck disable=SC2016
set -euo pipefail

LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LABEL=klide-recap
# On a recap once its one email went out (or the fallback comment did).
EMAIL_LABEL=klide-recap-emailed
: "${REPO:?REPO is required}" "${BOT_LOGIN:?BOT_LOGIN is required}"
OWNER="${OWNER:-}"
RESEND_URL="${RESEND_URL:-https://api.resend.com/emails}"

rq() { jq -L "$LIB" "$@"; }
# Reads may use the workflow token (it can read commit statuses; an App token
# may not). Writes always go out as GH_TOKEN, the bot.
ghr() { GH_TOKEN="${READ_TOKEN:-${GH_TOKEN:-}}" gh "$@"; }

# A PR's review, as a JSON string (empty if none): the "Review findings"
# check on its head (review.yml), else the sticky comment older reviews left.
review_comment() {
  local sha body
  sha=$(ghr pr view "$1" --repo "$REPO" --json headRefOid --jq .headRefOid 2>/dev/null || true)
  if [ -n "$sha" ]; then
    body=$(ghr api "repos/$REPO/commits/$sha/check-runs?check_name=Review%20findings" \
      --jq '.check_runs[0].output.summary // empty | @json' 2>/dev/null || true)
    if [ -n "$body" ]; then echo "$body"; return 0; fi
  fi
  ghr api "repos/$REPO/issues/$1/comments" --paginate \
    --jq '.[] | select((.body | startswith("<!-- klide-review -->")) and (.user.login == env.BOT_LOGIN or .user.login == "github-actions[bot]")) | .body | @json' \
    | tail -1
}

# One PR, live: contract row plus what the merge/fix commands gate on.
row() {
  local n="$1" pr sha state status comment
  [[ "$n" =~ ^[0-9]+$ ]] || { echo "not a PR number: $n" >&2; return 1; }
  pr=$(ghr pr view "$n" --repo "$REPO" \
    --json number,title,url,state,isDraft,headRefOid,headRefName,isCrossRepository,author,labels) || return 1
  sha=$(jq -r .headRefOid <<<"$pr")
  # The combined status holds the newest status per context.
  status=$(ghr api "repos/$REPO/commits/$sha/status" \
    --jq '[.statuses[] | select(.context == "review")] | first // {} | {state: (.state // ""), description: (.description // "")}')
  state=$(jq -r .state <<<"$status")
  comment=""
  if [ "$state" = failure ]; then comment=$(review_comment "$n"); fi
  rq -c --arg state "$state" --argjson status "$status" --argjson comment "${comment:-null}" 'include "recap";
    . + {reviewState: $state, reviewComment: $comment}
    | pr_row + {head: .headRefOid, headRef: .headRefName, crossRepo: .isCrossRepository,
                draft: .isDraft, author: .author.login, reviewState: $state,
                reviewDesc: $status.description,
                overridden: any(.labels[]?; .name == "review-override")}' <<<"$pr"
}

# The rows of the PRs that exist. A PR GitHub says doesn't exist is left out
# (a typo in a stub); any other failed read is counted in $GONE's sibling
# file so callers can refuse to write from a partial read.
GONE=$(mktemp); FAILED=$(mktemp); trap 'rm -f "$GONE" "$FAILED"' EXIT
rows() {
  local n err
  : >"$GONE"; : >"$FAILED"
  for n in "$@"; do
    if ! row "$n" 2>"$GONE.err"; then
      err=$(cat "$GONE.err")
      if grep -q "Could not resolve to a PullRequest" <<<"$err"; then
        echo "::warning::recap: PR #$n doesn't exist; left out" >&2; echo "$n" >>"$GONE"
      else
        echo "::warning::recap: PR #$n could not be read: ${err:0:200}" >&2; echo "$n" >>"$FAILED"
      fi
    fi
  done | jq -s -c .
  rm -f "$GONE.err"
}
unread() { wc -l <"$FAILED" | tr -d ' '; }

# {job, createdAt, prs} of an issue that is a recap by the bot, else exit 1.
issue_json() { ghr api "repos/$REPO/issues/$1"; }
targets_of() {
  jq -e -L "$LIB" -c --arg bot "$BOT_LOGIN" --arg label "$LABEL" 'include "recap";
    select(.pull_request == null and .user.login == $bot and any(.labels[]; .name == $label))
    | recap_targets(.title; .created_at)'
}

render() {
  rq -c 'include "recap"; render'
}

ensure_email_label() {
  # 422 = it exists already; a real failure shows when the label is added.
  jq -n -c --arg name "$EMAIL_LABEL" '{name: $name, color: "8A8F98", description: "The night-shift recap email went out"}' \
    | gh api -X POST "repos/$REPO/labels" --input - >/dev/null 2>&1 || true
}

mark_emailed() {
  ensure_email_label
  jq -n -c --arg l "$EMAIL_LABEL" '{labels: [$l]}' \
    | gh api -X POST "repos/$REPO/issues/$1/labels" --input - >/dev/null
}

# Send the one email for a recap (issue JSON + {job, createdAt, prs}), then
# label it. Without Resend's secrets nothing is sent (the recap shows in
# Klide only) and it is labelled all the same. Returns 1, unlabelled, when a
# send was attempted and failed.
send_email() {
  local issue="$1" recap="$2" n
  n=$(jq -r .number <<<"$issue")
  # BATCH_EMAIL=0: a recap sends no email of its own — the daily digest
  # carries its PRs. It is marked all the same, so it can close.
  if [ "${BATCH_EMAIL:-1}" = 0 ]; then
    echo "recap #$n: no batch email; today's digest has it" >&2
    mark_emailed "$n"; return 0
  fi
  deliver "$issue" "$recap" || return 1
  mark_emailed "$n"
}

# Post one email through Resend (issue-ish JSON {number, html_url} + recap).
# Returns 1 when a send was attempted and failed; 0 when sent or not set up.
deliver() {
  local issue="$1" recap="$2" n msg dir code
  n=$(jq -r '.number // "daily"' <<<"$issue")
  dir=$(mktemp -d)
  if [ -n "${RESEND_API_KEY:-}" ] && [ -n "${RECAP_EMAIL:-}" ]; then
    msg=$(jq -c -L "$LIB" --rawfile template "$LIB/email.html" --argjson recap "$recap" --arg repo "$REPO" \
      'include "email"; {number, repo: $repo, url: .html_url, recap: $recap} | email_message($template)' <<<"$issue") || { rm -rf "$dir"; return 1; }
    # The address and the key reach curl through files, never argv or logs.
    ( umask 077
      RECAP_FROM="${RECAP_FROM:-klide-bot <onboarding@resend.dev>}" \
        jq -c '{from: env.RECAP_FROM, to: [env.RECAP_EMAIL], subject, html, text}' <<<"$msg" >"$dir/payload.json"
      printf 'Authorization: Bearer %s\n' "$RESEND_API_KEY" >"$dir/auth" )
    code=$(curl -sS --max-time 30 -o "$dir/resp" -w '%{http_code}' -X POST "$RESEND_URL" \
      -H @"$dir/auth" -H 'Content-Type: application/json' --data-binary @"$dir/payload.json" 2>/dev/null) || code=000
    if [[ ! "$code" =~ ^2[0-9][0-9]$ ]]; then
      # Only the error's name: Resend's message may quote the address.
      echo "::error::recap #$n: the email didn't send (Resend answered $code $(jq -r '.name // empty' "$dir/resp" 2>/dev/null | head -c 80)); the next refresh tries again" >&2
      rm -rf "$dir"; return 1
    fi
    echo "recap #$n emailed" >&2
  else
    echo "recap #$n: no Resend secrets; no email, the recap is in Klide" >&2
  fi
  rm -rf "$dir"
}

# The day's one email: every PR updated in the last 24 hours (drafts left
# out), with its verdict and first blocking finding. Nothing to say, no email.
daily() {
  local since nums prs recap issue
  since=$(date -u -d '24 hours ago' +%Y-%m-%dT%H:%M:%SZ)
  nums=$(ghr pr list --repo "$REPO" --state all --search "updated:>=$since sort:updated-desc" --limit 100 \
    --json number,isDraft --jq '.[] | select(.isDraft | not) | .number')
  [ -n "$nums" ] || { echo "daily: no pull requests in the last 24 hours; no email" >&2; return 0; }
  # shellcheck disable=SC2086 # numbers only
  prs=$(rows $nums)
  # Never a partial day: a PR that could not be read would vanish from it.
  if [ "$(unread)" != 0 ]; then
    echo "::error::daily: some PRs could not be read; no email rather than a partial one" >&2
    return 3
  fi
  recap=$(jq -n -c --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --argjson prs "$prs" \
    '{job: "Today", createdAt: $now, daily: true, prs: $prs}')
  issue=$(jq -n -c --arg url "https://github.com/$REPO/pulls" '{number: null, html_url: $url}')
  deliver "$issue" "$recap" || return 3
}

# The email if it is due now. Sets EMAILED=true when the recap has had its
# email (before or just now). Returns 3 when a due email failed.
EMAILED=false
email_if_due() {
  local issue="$1" recap="$2" n
  n=$(jq -r .number <<<"$issue")
  EMAILED=$(jq -r --arg l "$EMAIL_LABEL" 'any(.labels[]?; .name == $l)' <<<"$issue")
  [ "$EMAILED" = true ] && return 0
  jq -n -e -L "$LIB" --argjson issue "$issue" --argjson recap "$recap" --arg l "$EMAIL_LABEL" \
    'include "email"; {labels: [$issue.labels[]?.name], prs: $recap.prs} | email_due($l)' >/dev/null || return 0
  if [ "${RECAP_SEND:-}" != 1 ]; then
    echo "recap #$n: its email is due; the Recap workflow sends it" >&2
    return 0
  fi
  send_email "$issue" "$recap" || return 3
  EMAILED=true
}

refresh() {
  local issue="$1" json t prs recap new rc=0
  [[ "$issue" =~ ^[0-9]+$ ]] || { echo "not an issue number: $issue" >&2; return 1; }
  json=$(issue_json "$issue")
  t=$(targets_of <<<"$json") || { echo "::notice::#$issue is not a recap by $BOT_LOGIN" >&2; return 0; }
  # shellcheck disable=SC2046 # numbers only (recap.jq emits tonumber)
  prs=$(rows $(jq -r '.prs[]' <<<"$t"))
  # The machine block is the recap's only record of its PR list: never
  # rewrite it from a partial read, or a transient API failure would drop a
  # PR for good. Leave the recap as it is; the next refresh tries again.
  if [ "$(unread)" != 0 ]; then
    echo "::warning::recap #$issue: some PRs could not be read; left unchanged" >&2
    return 0
  fi
  recap=$(jq -c --argjson prs "$prs" '{job, createdAt, prs: $prs}' <<<"$t")
  new=$(render <<<"$recap")
  # An edit sends no email; skip it entirely when nothing moved.
  if [ "$(jq -c '{title, body}' <<<"$json")" != "$(jq -c '{title, body}' <<<"$new")" ]; then
    gh api -X PATCH "repos/$REPO/issues/$issue" --input - <<<"$new" >/dev/null
    echo "recap #$issue refreshed" >&2
  fi
  # The email goes before the recap closes: a recap that settled at once
  # still sends it, and a failed send keeps the recap open to retry.
  email_if_due "$json" "$recap" || rc=$?
  if [ "$(jq -r .state <<<"$json")" = open ] && jq -n -e -L "$LIB" --argjson prs "$prs" 'include "recap"; {prs: $prs} | all_settled' >/dev/null; then
    if [ "$EMAILED" = true ]; then
      jq -n -c '{state: "closed", state_reason: "completed"}' | gh api -X PATCH "repos/$REPO/issues/$issue" --input - >/dev/null
      echo "recap #$issue closed: every PR is merged or closed" >&2
    else
      echo "recap #$issue settled; left open until its email goes" >&2
    fi
  fi
  return "$rc"
}

create() {
  local job="$1"; shift
  local prs now recap new issue labels
  prs=$(rows "$@")
  if [ "$(unread)" != 0 ]; then
    echo "::error::recap: some PRs could not be read; not opening a recap that would leave them out" >&2
    return 1
  fi
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  recap=$(jq -n -c --arg job "$job" --arg now "$now" --argjson prs "$prs" -L "$LIB" \
    'include "recap"; {job: ($job | job_name), createdAt: $now, prs: $prs}')
  new=$(render <<<"$recap")
  labels=$(jq -n -c --arg a "$LABEL" '[$a]')
  if [ "${NO_EMAIL:-}" = 1 ]; then
    ensure_email_label
    labels=$(jq -n -c --arg a "$LABEL" --arg b "$EMAIL_LABEL" '[$a, $b]')
  fi
  issue=$(jq -c --argjson labels "$labels" '. + {labels: $labels}' <<<"$new" \
    | gh api -X POST "repos/$REPO/issues" --input -)
  jq -r .number <<<"$issue"
  # Every PR may be final already; later refreshes only follow events.
  email_if_due "$issue" "$recap"
}

refresh_open() {
  local issues i
  # Open recaps by the bot; each checked again by refresh().
  issues=$(ghr api "repos/$REPO/issues?state=open&labels=$LABEL&per_page=100" --paginate \
    --jq '.[] | select(.pull_request == null and .user.login == env.BOT_LOGIN) | @json')
  [ -n "$issues" ] || { echo "no open recaps" >&2; return 0; }
  local want email_failed=0 rc
  want=$(printf '%s\n' "$@" | jq -R -s -c 'split("\n") | map(select(test("^[0-9]+$")) | tonumber)')
  while IFS= read -r i; do
    [ -n "$i" ] || continue
    local num t
    num=$(jq -r .number <<<"$i")
    t=$(targets_of <<<"$i") || continue
    if jq -e --argjson want "$want" '($want | length) == 0 or any(.prs[]; . as $n | $want | index($n))' <<<"$t" >/dev/null; then
      rc=0; refresh "$num" || rc=$?
      if [ "$rc" = 3 ]; then email_failed=1
      elif [ "$rc" != 0 ]; then echo "::warning::recap #$num: refresh failed" >&2; fi
    fi
  done <<<"$issues"
  # A failed email fails the run, visibly; the label is still off, so the
  # next refresh sends it.
  return "$((email_failed ? 3 : 0))"
}

cmd="${1:-}"; shift || true
case "$cmd" in
  row) row "$1" ;;
  findings) c=$(review_comment "$1"); if [ -n "$c" ]; then jq -r . <<<"$c"; fi ;;
  targets) issue_json "$1" | targets_of ;;
  create) [ $# -ge 1 ] || { echo "usage: recap.sh create <job> <pr>..." >&2; exit 2; }; create "$@" ;;
  refresh) refresh "$1" ;;
  refresh-open) refresh_open "$@" ;;
  daily) daily ;;
  *) echo "usage: recap.sh create|refresh|refresh-open|daily|targets|row …" >&2; exit 2 ;;
esac
