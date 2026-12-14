#!/usr/bin/env bash
# Recap contract tests on fixtures: recap.jq's pure functions, then recap.sh
# end to end against a fake `gh` that serves fixture JSON and records writes.
# Run: bash .github/recap/test.sh  (CI runs it too).
# Checks are eval'd strings and jq programs: single quotes are deliberate.
# shellcheck disable=SC2016,SC2034
set -euo pipefail

LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/recap-test.XXXXXX")"
trap '[ -n "${KEEP:-}" ] || rm -rf "$T"' EXIT
fail=0
ok() { printf 'ok   %s\n' "$1"; }
no() { printf 'FAIL %s\n' "$1"; fail=1; }
check() { if eval "$2"; then ok "$1"; else no "$1"; fi; }
rq() { jq -L "$LIB" "$@"; }

# --- fix_line -------------------------------------------------------------
cat >"$T/review-fail.md" <<'EOF'
<!-- klide-review --> verdict=fail sha=abc1234
**Review** · `openrouter/x/y` · abc1234

### Blocking
- `src/a.ts:12` — raw `invoke` in a component — move it to `src/ipc/git.ts`
- `src-tauri/src/x.rs:40` — sync command does IO | wraps nothing — make it async

### Non-blocking
- `src/b.tsx:3` — private icon copy — import from icons.tsx

VERDICT: FAIL
EOF
got=$(rq -r -R -s 'include "recap"; fix_line' "$T/review-fail.md")
check "fix_line takes the first blocking finding and counts the rest" \
  '[ "$got" = "\`src/a.ts:12\` — raw \`invoke\` in a component — move it to \`src/ipc/git.ts\` (+1 more)" ]'

printf '%s\n' '**Review**' '' 'src/x.rs:9 — unwrap on a user path — return the error' '' 'VERDICT: FAIL' >"$T/review-plain.md"
got=$(rq -r -R -s 'include "recap"; fix_line' "$T/review-plain.md")
check "fix_line falls back to a file:line finding without a heading" \
  '[ "$got" = "src/x.rs:9 — unwrap on a user path — return the error" ]'

got=$(printf 'nothing useful\n' | rq -r -R -s 'include "recap"; fix_line')
check "fix_line has a fallback" '[ "$got" = "See the review comment on the PR." ]'

got=$(rq -r -R -s 'include "recap"; "x\n- a | b\n" | fix_line' </dev/null)
check "fix_line escapes table pipes" '[ "$got" = "a \\| b" ]'

# --- render + recap_targets round trip --------------------------------------
cat >"$T/recap.json" <<'EOF'
{"job":"Night 12-03","createdAt":"2026-12-03T06:00:00Z","prs":[
 {"number":711,"title":"Fix the --> bug | now","url":"https://github.com/o/r/pull/711","verdict":"pass","fix":"","state":"open","head":"x"},
 {"number":712,"title":"Second","url":"https://github.com/o/r/pull/712","verdict":"fail","fix":"a.ts:1 — b — c","state":"open"},
 {"number":713,"title":"Third","url":"https://github.com/o/r/pull/713","verdict":"pending","fix":"","state":"merged"}]}
EOF
rq -c 'include "recap"; render' "$T/recap.json" >"$T/rendered.json"
title=$(jq -r .title "$T/rendered.json")
check "title follows the contract" '[ "$title" = "Recap: Night 12-03 — 3 PRs · 1 passed · 1 need fixes" ]'
jq -r .body "$T/rendered.json" >"$T/body.md"
check "machine block sits on its own line" 'grep -qE "^<!-- klide-recap \{.*\} -->$" "$T/body.md"'
check "a title cannot close the HTML comment" '[ "$(grep "^<!-- klide-recap" "$T/body.md" | grep -o -- "-->" | wc -l | tr -d " ")" = 1 ]'
check "table rows carry verdict, state and fix" \
  'grep -qF "| #711 | [Fix the --> bug \| now](https://github.com/o/r/pull/711) | ✅ passed |  |" "$T/body.md" &&
   grep -qF "| #712 | [Second](https://github.com/o/r/pull/712) | ❌ findings | a.ts:1 — b — c |" "$T/body.md" &&
   grep -qF "| #713 | [Third](https://github.com/o/r/pull/713) | ⏳ reviewing · merged |  |" "$T/body.md"'
check "reply hint line is present" 'grep -qF "Reply \`@klide-bot merge passed\`" "$T/body.md"'
check "the body mentions nobody (the email is the notification)" '! grep -q "@pierre\|^cc @" "$T/body.md"'
block=$(rq -c 'include "recap"; recap_block' -R -s "$T/body.md")
want=$(jq -c '{version: 1, job, createdAt, prs: [.prs[] | {number, title, url, verdict, fix, state}]}' "$T/recap.json")
check "machine block parses back to exactly the contract fields" '[ "$block" = "$want" ]'
tg=$(jq -c '{body: .body}' "$T/rendered.json" | rq -c 'include "recap"; recap_targets("t"; "never")')
check "targets of a filled recap come from its block" \
  '[ "$tg" = "{\"job\":\"Night 12-03\",\"createdAt\":\"2026-12-03T06:00:00Z\",\"prs\":[711,712,713]}" ]'

# --- the stub an overnight run opens ---------------------------------------
# An older stub still ends with a cc line; it is ignored like any text.
tg=$(jq -n -c '{body: "Job: Refactor sweep\nPRs: #5 #7, #5\n\nSee #99 for context\ncc @pierre"}' \
  | rq -c 'include "recap"; recap_targets("Recap: x"; "2026-12-03T05:00:00Z")')
check "stub: job + PRs line, deduped, other #n ignored" \
  '[ "$tg" = "{\"job\":\"Refactor sweep\",\"createdAt\":\"2026-12-03T05:00:00Z\",\"prs\":[5,7]}" ]'
tg=$(jq -n -c '{body: "opened #3 and #4"}' | rq -c 'include "recap"; recap_targets("Recap: Late run — 2 PRs"; "c")')
check "stub without lines: job from title, PRs from anywhere" \
  '[ "$tg" = "{\"job\":\"Late run\",\"createdAt\":\"c\",\"prs\":[3,4]}" ]'
tg=$(jq -n -c '{body: "**Job:** Docs pass\n**PRs:** none"}' | rq -c 'include "recap"; recap_targets("t"; "c")')
check "stub with bold labels and no PRs" '[ "$tg" = "{\"job\":\"Docs pass\",\"createdAt\":\"c\",\"prs\":[]}" ]'

# --- the email (email.jq) ----------------------------------------------------
em() { rq -c --rawfile template "$LIB/email.html" 'include "email"; email_message($template)' "$@"; }
cat >"$T/email.json" <<'EOF'
{"repo":"o/r","number":950,"url":"https://github.com/o/r/issues/950","recap":{"job":"Night <b>&</b> \"q\"","createdAt":"2026-12-04T05:12:00Z","prs":[
 {"number":722,"title":"Fix <script>alert('x')</script> & co {{rows}}","url":"https://github.com/o/r/pull/722","verdict":"pass","fix":"","state":"open"},
 {"number":727,"title":"Surface unreadable Missions","url":"https://github.com/o/r/pull/727","verdict":"fail","fix":"`src/a.ts:12` — drops <the> worktree — return it","state":"open"},
 {"number":728,"title":"Already in","url":"javascript:alert(1)","verdict":"pass","fix":"","state":"merged"},
 {"number":729,"title":"Gave up","url":"https://github.com/o/r/pull/729","verdict":"fail","fix":"never shown","state":"closed"}]}}
EOF
em "$T/email.json" >"$T/email.out"
jq -r .html "$T/email.out" >"$T/email.html"
jq -r .text "$T/email.out" >"$T/email.txt"
check "email: subject is the headline, ready = passed and open" \
  '[ "$(jq -r .subject "$T/email.out")" = "Night shift: 4 pull requests, 1 open with passing reviews" ]'
check "email: every slot is filled" '! grep -q "{{" "$T/email.html"'
check "email: titles, job and fix are HTML-escaped" \
  '! grep -q "<script>\|<b>\|<the>" "$T/email.html" &&
   grep -qF "Fix &lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt; &amp; co &#123;&#123;rows&#125;&#125;" "$T/email.html" &&
   grep -qF "Friday 4 December · Night &lt;b&gt;&amp;&lt;/b&gt; &quot;q&quot;" "$T/email.html"'
check "email: a needs-fix row carries its fix, code spans as code" \
  'grep -qF ">Needs a fix</div>" "$T/email.html" &&
   grep -qF "<code style=\"font-size:12px\">src/a.ts:12</code> — drops &lt;the&gt; worktree — return it" "$T/email.html"'
check "email: merged and closed rows get one quiet word, no fix" \
  'grep -qF "color:#5f5f5d;margin-top:4px\">Merged</div>" "$T/email.html" &&
   grep -qF ">Closed</div>" "$T/email.html" && ! grep -q "never shown" "$T/email.html"'
check "email: verdict colours" 'grep -qF "color:#58794A;margin-top:4px\">Passed review" "$T/email.html" && grep -qF "color:#A8514A;margin-top:4px\">Needs a fix" "$T/email.html"'
check "email: PR titles link to the PR, never to a non-https URL" \
  'grep -qF "href=\"https://github.com/o/r/pull/727\"" "$T/email.html" && ! grep -q "javascript:" "$T/email.html"'
check "email: buttons open Klide and the recap" \
  'grep -qF "href=\"klide://night-shift?recap=950&amp;repo=o/r\"" "$T/email.html" && grep -qF "href=\"https://github.com/o/r/issues/950\"" "$T/email.html"'
check "email: reply hint names merge passed and the first fix" \
  'grep -qF "@klide-bot merge passed</span> · <span class=\"strong\" style=\"color:#1c1c1c\">@klide-bot fix #727</span>" "$T/email.html"'
check "email: plain text says the same" \
  'grep -qF "4 pull requests, 1 open with passing reviews" "$T/email.txt" && grep -qF "  Needs a fix — \`src/a.ts:12\` — drops <the> worktree — return it" "$T/email.txt" &&
   grep -qF "Open in Klide: klide://night-shift?recap=950&repo=o/r" "$T/email.txt" && grep -qF "  Merged" "$T/email.txt"'
jq '.recap.prs = [.recap.prs[0]]' "$T/email.json" | em >"$T/email1.out"
check "email: singular forms" '[ "$(jq -r .subject "$T/email1.out")" = "Night shift: 1 pull request, 1 open with passing reviews" ]'
jq '.recap.prs = []' "$T/email.json" | em >"$T/email0.out"
check "email: no PRs" '[ "$(jq -r .subject "$T/email0.out")" = "Night shift: No pull requests" ] && ! jq -r .html "$T/email0.out" | grep -q "Or reply"'
# KEEP_EMAIL=path writes the rendered email for a look in a browser.
if [ -n "${KEEP_EMAIL:-}" ]; then jq -r .html "$T/email.out" >"$KEEP_EMAIL"; fi

due() { rq -c 'include "email"; email_due("klide-recap-emailed")' <<<"$1"; }
got=$(due '{"labels":["klide-recap"],"prs":[{"verdict":"pass","state":"open"},{"verdict":"fail","state":"open"}]}')
check "send: every verdict final → due" '[ "$got" = true ]'
got=$(due '{"labels":[],"prs":[{"verdict":"pass","state":"open"},{"verdict":"pending","state":"open"}]}')
check "send: one still reviewing → not yet" '[ "$got" = false ]'
got=$(due '{"labels":[],"prs":[{"verdict":"pending","state":"merged"}]}')
check "send: a merged PR that was never reviewed is final" '[ "$got" = true ]'
got=$(due '{"labels":["klide-recap","klide-recap-emailed"],"prs":[{"verdict":"pass","state":"open"}]}')
check "send: already emailed → never again" '[ "$got" = false ]'

# --- recap.sh end to end against a fake gh ----------------------------------
F="$T/fx"; mkdir -p "$F" "$T/bin"
pr() { # number state sha title
  jq -n --argjson n "$1" --arg s "$2" --arg sha "$3" --arg t "$4" '{number: $n, title: $t,
    url: "https://github.com/o/r/pull/\($n)", state: $s, isDraft: false, headRefOid: $sha,
    headRefName: "klide/night/x\($n)", isCrossRepository: false, author: {login: "app/klide-bot"}}' >"$F/pr-$1.json"
}
status() { jq -n --arg s "$2" --arg d "${3:-Passed (m)}" '{statuses: (if $s == "" then [] else [{context: "ci", state: "success"}, {context: "review", state: $s, description: $d}] end)}' >"$F/status-$1.json"; }
pr 711 OPEN s711 "Pass me"; status s711 success
pr 712 OPEN s712 "Fail me"; status s712 failure
pr 713 OPEN s713 "Still reviewing"; status s713 ""
pr 714 MERGED s714 "Done"; status s714 error
jq -n --rawfile b "$T/review-fail.md" '[{user: {login: "someone"}, body: "<!-- klide-review --> fake"}, {user: {login: "klide-bot[bot]"}, body: $b}]' >"$F/comments-712.json"
echo '[]' >"$F/comments-714.json"
jq -n '{number: 900, title: "Recap: Overnight", state: "open", created_at: "2026-12-03T04:00:00Z", user: {login: "klide-bot[bot]"},
  labels: [{name: "klide-recap"}], body: "Job: Overnight\nPRs: #711 #712 #713 #714 #404\n"}' >"$F/issue-900.json"
jq -n '{number: 901, title: "Mine", state: "open", created_at: "c", user: {login: "pierre"}, labels: [{name: "klide-recap"}], body: "PRs: #711"}' >"$F/issue-901.json"
jq -s '.' "$F/issue-900.json" "$F/issue-901.json" >"$F/issues-open.json"

cat >"$T/bin/gh" <<'EOF'
#!/usr/bin/env bash
# Fake gh: fixtures in $F, writes logged to $F/writes.log.
set -euo pipefail
q="" method=GET input="" path="" args=("$@")
if [ "$1" = pr ] && [ "$2" = view ]; then
  [ "${FLAKY_PR:-}" = "$3" ] && { echo "HTTP 502: Bad Gateway" >&2; exit 1; }
  [ -f "$F/pr-$3.json" ] || { echo "GraphQL: Could not resolve to a PullRequest with the number of $3." >&2; exit 1; }
  cat "$F/pr-$3.json"; exit 0
fi
shift # api
while [ $# -gt 0 ]; do
  case "$1" in
    -X) method="$2"; shift 2 ;;
    --jq) q="$2"; shift 2 ;;
    --input) input="$2"; shift 2 ;;
    --paginate) shift ;;
    *) path="$1"; shift ;;
  esac
done
out() { if [ -n "$q" ]; then jq -r "$q"; else cat; fi; }
case "$method $path" in
  "GET repos/o/r/commits/"*"/status") sha=${path#repos/o/r/commits/}; out <"$F/status-${sha%/status}.json" ;;
  "GET repos/o/r/issues/"*"/comments") n=${path#repos/o/r/issues/}; n=${n%/comments}; if [ -f "$F/comments-$n.json" ]; then out <"$F/comments-$n.json"; else echo '[]' | out; fi ;;
  "GET repos/o/r/issues?"*) out <"$F/issues-open.json" ;;
  "GET repos/o/r/issues/"*) out <"$F/issue-${path#repos/o/r/issues/}.json" ;;
  "PATCH repos/o/r/issues/"*) n=${path#repos/o/r/issues/}; body=$(cat)
    printf 'PATCH %s %s\n' "$n" "$body" >>"$F/writes.log"
    jq --argjson p "$body" '. + $p' "$F/issue-$n.json" >"$F/tmp" && mv "$F/tmp" "$F/issue-$n.json" ;;
  "POST repos/o/r/issues") body=$(cat); printf 'POST %s\n' "$body" >>"$F/writes.log"
    jq -c '{number: 950, html_url: "https://github.com/o/r/issues/950", state: "open", labels: [.labels[] | {name: .}]}' <<<"$body" | out ;;
  "POST repos/o/r/labels") cat >/dev/null; printf 'LABEL\n' >>"$F/writes.log"; [ ! -f "$F/label-exists" ] || { echo "HTTP 422" >&2; exit 1; }; touch "$F/label-exists" ;;
  "POST repos/o/r/issues/"*"/labels") n=${path#repos/o/r/issues/}; n=${n%/labels}; body=$(cat)
    printf 'ADDLABEL %s %s\n' "$n" "$body" >>"$F/writes.log"
    jq --argjson p "$body" '.labels += [$p.labels[] | {name: .}]' "$F/issue-$n.json" >"$F/tmp" && mv "$F/tmp" "$F/issue-$n.json" ;;
  "POST repos/o/r/issues/"*"/comments") n=${path#repos/o/r/issues/}; n=${n%/comments}; printf 'COMMENT %s %s\n' "$n" "$(cat)" >>"$F/writes.log" ;;
  *) echo "fake gh: unhandled $method $path (${args[*]})" >&2; exit 1 ;;
esac
EOF
chmod +x "$T/bin/gh"
cat >"$T/bin/curl" <<'EOF'
#!/usr/bin/env bash
# Fake curl for Resend: keeps the request, answers $FAKE_RESEND (default 200).
set -euo pipefail
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -H) case "$2" in @*) cp "${2#@}" "$F/resend-auth" ;; esac; shift 2 ;;
    --data-binary) cp "${2#@}" "$F/resend-payload.json"; shift 2 ;;
    *) shift ;;
  esac
done
printf 'RESEND\n' >>"$F/writes.log"
code="${FAKE_RESEND:-200}"
if [ "$code" = 200 ]; then echo '{"id":"e1"}' >"$out"; else echo '{"name":"validation_error","message":"bad to: me@example.com"}' >"$out"; fi
printf '%s' "$code"
EOF
chmod +x "$T/bin/curl"
export F PATH="$T/bin:$PATH" REPO=o/r BOT_LOGIN='klide-bot[bot]' OWNER=pierre

row=$(bash "$LIB/recap.sh" row 712)
gate=$(jq -c '{verdict, state, head, crossRepo, reviewState}' <<<"$row")
fixok=$(jq -r '.fix | startswith("`src/a.ts:12`")' <<<"$row")
check "row: failed review carries its fix and the gate fields" \
  '[ "$gate" = "{\"verdict\":\"fail\",\"state\":\"open\",\"head\":\"s712\",\"crossRepo\":false,\"reviewState\":\"failure\"}" ] && [ "$fixok" = true ]'

row=$(bash "$LIB/recap.sh" row 711)
check "row: a model pass carries its description, no override" '[ "$(jq -r .reviewDesc <<<"$row")" = "Passed (m)" ] && [ "$(jq -r .overridden <<<"$row")" = false ]'
cp "$F/pr-711.json" "$F/pr-711.bak"; jq '. + {labels: [{name: "review-override"}]}' "$F/pr-711.bak" >"$F/pr-711.json"
row=$(bash "$LIB/recap.sh" row 711)
check "row: a review-override label reaches the merge gate" '[ "$(jq -r .overridden <<<"$row")" = true ]'
mv "$F/pr-711.bak" "$F/pr-711.json"

bash "$LIB/recap.sh" refresh 900 2>"$T/err"
check "stub is filled with one edit" '[ "$(grep -c "^PATCH 900" "$F/writes.log")" = 1 ]'
check "a PR that doesn't exist is left out with a warning" 'grep -q "PR #404 doesn.t exist" "$T/err"'
title=$(jq -r .title "$F/issue-900.json")
check "filled title" '[ "$title" = "Recap: Overnight — 4 PRs · 1 passed · 2 need fixes" ]'
blk=$(jq -r .body "$F/issue-900.json" | rq -c -R -s 'include "recap"; recap_block | [.prs[] | [.number, .verdict, .state]]')
check "filled block: verdicts and states" \
  '[ "$blk" = "[[711,\"pass\",\"open\"],[712,\"fail\",\"open\"],[713,\"pending\",\"open\"],[714,\"fail\",\"merged\"]]" ]'
check "createdAt kept from the issue" 'jq -r .body "$F/issue-900.json" | grep -qF "\"createdAt\":\"2026-12-03T04:00:00Z\""'
check "an errored review asks for /review" 'jq -r .body "$F/issue-900.json" | grep -qF "comment \`/review\` on the PR to retry"'

: >"$F/writes.log"
bash "$LIB/recap.sh" refresh 900 2>/dev/null
check "a refresh with nothing new writes nothing" '[ ! -s "$F/writes.log" ]'

status s713 success
before=$(jq -c . "$F/issue-900.json")
FLAKY_PR=712 bash "$LIB/recap.sh" refresh 900 2>"$T/err"
check "a transient read failure leaves the recap untouched" \
  '[ ! -s "$F/writes.log" ] && [ "$(jq -c . "$F/issue-900.json")" = "$before" ] && grep -q "left unchanged" "$T/err"'
bash "$LIB/recap.sh" refresh-open 713 2>"$T/err"
check "refresh-open edits the recap that holds the PR" '[ "$(grep -c "^PATCH 900" "$F/writes.log")" = 1 ]'
check "refresh-open never touches a recap someone else opened" '! grep -q "^PATCH 901" "$F/writes.log"'
check "send: outside the Recap workflow a due email waits" '! grep -q "^RESEND\|^ADDLABEL\|^COMMENT" "$F/writes.log" && grep -q "email is due" "$T/err"'
: >"$F/writes.log"
bash "$LIB/recap.sh" refresh-open 999 2>/dev/null
check "refresh-open skips recaps without the PR" '[ ! -s "$F/writes.log" ]'

# The email: secrets in env only, never in what the run prints.
export RECAP_EMAIL=me@example.com RESEND_API_KEY=re_secret_key
rc=0; RECAP_SEND=1 FAKE_RESEND=500 bash "$LIB/recap.sh" refresh-open 2>"$T/err" || rc=$?
check "send: a failed send fails the run and leaves no label" \
  '[ "$rc" != 0 ] && grep -q "^RESEND" "$F/writes.log" && ! grep -q "^ADDLABEL" "$F/writes.log" && grep -q "::error::recap #900: the email didn.t send (Resend answered 500 validation_error)" "$T/err"'
check "send: the log never shows the key or the address" '! grep -q "re_secret_key\|me@example.com" "$T/err"'
: >"$F/writes.log"
RECAP_SEND=1 RECAP_FROM="Klide <bot@example.org>" bash "$LIB/recap.sh" refresh 900 2>"$T/err"
check "send: every verdict final → one email to the secret's address" \
  'jq -e ".to == [\"me@example.com\"] and .from == \"Klide <bot@example.org>\" and .subject == \"Night shift: 4 pull requests, 2 open with passing reviews\" and (.html | contains(\"klide://night-shift?recap=900&amp;repo=o/r\")) and (.text | length > 0)" "$F/resend-payload.json" >/dev/null &&
   [ "$(cat "$F/resend-auth")" = "Authorization: Bearer re_secret_key" ]'
check "send: then labelled, the label created first" \
  '[ "$(grep -c "^RESEND" "$F/writes.log")" = 1 ] && grep -q "^ADDLABEL 900 {\"labels\":\[\"klide-recap-emailed\"\]}" "$F/writes.log" &&
   [ "$(grep -n "^LABEL" "$F/writes.log" | cut -d: -f1)" -lt "$(grep -n "^ADDLABEL" "$F/writes.log" | cut -d: -f1)" ]'
check "send: the log never shows the key or the address" '! grep -q "re_secret_key\|me@example.com" "$T/err"'
: >"$F/writes.log"
RECAP_SEND=1 bash "$LIB/recap.sh" refresh 900 2>/dev/null
check "send: label present → never again" '[ ! -s "$F/writes.log" ]'

# Without Resend's secrets: no email and no comment (Klide only), but the label.
jq -n '{number: 902, title: "Recap: Small", state: "open", created_at: "2026-12-04T04:00:00Z", user: {login: "klide-bot[bot]"},
  labels: [{name: "klide-recap"}], body: "Job: Small\nPRs: #711\n"}' >"$F/issue-902.json"
: >"$F/writes.log"
RECAP_SEND=1 RESEND_API_KEY='' bash "$LIB/recap.sh" refresh 902 2>/dev/null
check "no secrets: nothing sent, no comment, still labelled" \
  '! grep -q "^COMMENT" "$F/writes.log" && grep -q "^ADDLABEL 902" "$F/writes.log" && ! grep -q "^RESEND" "$F/writes.log"'
: >"$F/writes.log"
RECAP_SEND=1 RESEND_API_KEY='' bash "$LIB/recap.sh" refresh 902 2>/dev/null
check "no secrets: nothing on a later refresh" '! grep -q "^COMMENT\|^ADDLABEL" "$F/writes.log"'

for n in 711 712 713; do jq '.state = "MERGED"' "$F/pr-$n.json" >"$F/tmp" && mv "$F/tmp" "$F/pr-$n.json"; done
jq '.state = "CLOSED"' "$F/pr-712.json" >"$F/tmp" && mv "$F/tmp" "$F/pr-712.json"
bash "$LIB/recap.sh" refresh 900 2>/dev/null
check "closes itself once every PR is merged or closed" \
  'grep -q "^PATCH 900 {\"state\":\"closed\",\"state_reason\":\"completed\"}" "$F/writes.log"'

# A recap that settles before its email: closing waits for the email.
jq -n '{number: 903, title: "Recap: Quick", state: "open", created_at: "2026-12-04T04:00:00Z", user: {login: "klide-bot[bot]"},
  labels: [{name: "klide-recap"}], body: "Job: Quick\nPRs: #713\n"}' >"$F/issue-903.json"
: >"$F/writes.log"
bash "$LIB/recap.sh" refresh 903 2>/dev/null
check "settled but not emailed: stays open outside the Recap workflow" '! grep -q "^PATCH 903 {\"state\"" "$F/writes.log" && ! grep -q "^RESEND" "$F/writes.log"'
: >"$F/writes.log"
RECAP_SEND=1 bash "$LIB/recap.sh" refresh 903 2>/dev/null
check "self-closing sends the email first" \
  '[ "$(grep -n "^RESEND" "$F/writes.log" | cut -d: -f1)" -lt "$(grep -n "^PATCH 903 {\"state\":\"closed\"" "$F/writes.log" | cut -d: -f1)" ]'
unset RECAP_EMAIL RESEND_API_KEY

bash "$LIB/recap.sh" refresh 901 2>"$T/err"
check "refuses to rewrite an issue that isn't the bot's" 'grep -q "not a recap" "$T/err"'

num=$(bash "$LIB/recap.sh" create "Manual batch" 711 2>/dev/null)
check "create posts a labelled recap that mentions nobody and prints its number" \
  '[ "$num" = 950 ] && grep "^POST" "$F/writes.log" | sed "s/^POST //" | jq -e ".labels == [\"klide-recap\"] and (.title | startswith(\"Recap: Manual batch — 1 PRs\")) and (.body | contains(\"@pierre\") | not)" >/dev/null'
: >"$F/writes.log"
num=$(NO_EMAIL=1 bash "$LIB/recap.sh" create "Quiet batch" 711 2>/dev/null)
check "create with NO_EMAIL is born emailed" \
  'grep "^POST" "$F/writes.log" | sed "s/^POST //" | jq -e ".labels == [\"klide-recap\", \"klide-recap-emailed\"]" >/dev/null'

# --- the daily digest -------------------------------------------------------
daily=$(jq -n -c -L "$LIB" --rawfile template "$LIB/email.html" 'include "email";
  {number: null, repo: "o/r", url: "https://github.com/o/r/pulls",
   recap: {job: "Today", createdAt: "2026-12-07T18:00:00Z", daily: true,
           prs: [{number: 1, title: "A", url: "https://github.com/o/r/pull/1", verdict: "pass", fix: "", state: "open"},
                 {number: 2, title: "B", url: "https://github.com/o/r/pull/2", verdict: "fail", fix: "`a.ts:3` — bad", state: "open"}]}}
  | email_message($template)')
check "daily: its own subject, no recap link or reply commands, one-a-day footer" \
  'jq -e ".subject == \"Today: 2 pull requests, 1 open with passing reviews\" and (.html | contains(\"klide://night-shift?repo=o/r\\\"\") and contains(\"View night shifts\") and contains(\"Pull requests on GitHub\") and contains(\"One email per day\") and (contains(\"Or reply on the recap\") | not) and (contains(\"{{\") | not))" <<<"$daily" >/dev/null'

if [ "$fail" != 0 ]; then echo "recap tests failed"; exit 1; fi
echo "all recap tests passed"
