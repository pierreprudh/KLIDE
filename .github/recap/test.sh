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
rq -c --arg owner pierre 'include "recap"; render($owner)' "$T/recap.json" >"$T/rendered.json"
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
block=$(rq -c 'include "recap"; recap_block' -R -s "$T/body.md")
want=$(jq -c '{version: 1, job, createdAt, prs: [.prs[] | {number, title, url, verdict, fix, state}]}' "$T/recap.json")
check "machine block parses back to exactly the contract fields" '[ "$block" = "$want" ]'
tg=$(jq -c '{body: .body}' "$T/rendered.json" | rq -c 'include "recap"; recap_targets("t"; "never")')
check "targets of a filled recap come from its block" \
  '[ "$tg" = "{\"job\":\"Night 12-03\",\"createdAt\":\"2026-12-03T06:00:00Z\",\"prs\":[711,712,713]}" ]'

# --- the stub an overnight run opens ---------------------------------------
tg=$(jq -n -c '{body: "Job: Refactor sweep\nPRs: #5 #7, #5\n\nSee #99 for context\ncc @pierre"}' \
  | rq -c 'include "recap"; recap_targets("Recap: x"; "2026-12-03T05:00:00Z")')
check "stub: job + PRs line, deduped, other #n ignored" \
  '[ "$tg" = "{\"job\":\"Refactor sweep\",\"createdAt\":\"2026-12-03T05:00:00Z\",\"prs\":[5,7]}" ]'
tg=$(jq -n -c '{body: "opened #3 and #4"}' | rq -c 'include "recap"; recap_targets("Recap: Late run — 2 PRs"; "c")')
check "stub without lines: job from title, PRs from anywhere" \
  '[ "$tg" = "{\"job\":\"Late run\",\"createdAt\":\"c\",\"prs\":[3,4]}" ]'
tg=$(jq -n -c '{body: "**Job:** Docs pass\n**PRs:** none"}' | rq -c 'include "recap"; recap_targets("t"; "c")')
check "stub with bold labels and no PRs" '[ "$tg" = "{\"job\":\"Docs pass\",\"createdAt\":\"c\",\"prs\":[]}" ]'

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
  "GET repos/o/r/issues") body=$(cat); printf 'POST %s\n' "$body" >>"$F/writes.log"; echo '{"number": 950}' | out ;;
  *) echo "fake gh: unhandled $method $path (${args[*]})" >&2; exit 1 ;;
esac
EOF
chmod +x "$T/bin/gh"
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
bash "$LIB/recap.sh" refresh-open 713 2>/dev/null
check "refresh-open edits the recap that holds the PR" '[ "$(grep -c "^PATCH 900" "$F/writes.log")" = 1 ]'
check "refresh-open never touches a recap someone else opened" '! grep -q "^PATCH 901" "$F/writes.log"'
: >"$F/writes.log"
bash "$LIB/recap.sh" refresh-open 999 2>/dev/null
check "refresh-open skips recaps without the PR" '[ ! -s "$F/writes.log" ]'

for n in 711 712 713; do jq '.state = "MERGED"' "$F/pr-$n.json" >"$F/tmp" && mv "$F/tmp" "$F/pr-$n.json"; done
jq '.state = "CLOSED"' "$F/pr-712.json" >"$F/tmp" && mv "$F/tmp" "$F/pr-712.json"
bash "$LIB/recap.sh" refresh 900 2>/dev/null
check "closes itself once every PR is merged or closed" \
  'grep -q "^PATCH 900 {\"state\":\"closed\",\"state_reason\":\"completed\"}" "$F/writes.log"'

bash "$LIB/recap.sh" refresh 901 2>"$T/err"
check "refuses to rewrite an issue that isn't the bot's" 'grep -q "not a recap" "$T/err"'

num=$(bash "$LIB/recap.sh" create "Manual batch" 711 2>/dev/null)
check "create posts a labelled recap and prints its number" \
  '[ "$num" = 950 ] && grep "^POST" "$F/writes.log" | sed "s/^POST //" | jq -e ".labels == [\"klide-recap\"] and (.title | startswith(\"Recap: Manual batch — 1 PRs\")) and (.body | endswith(\"cc @pierre\"))" >/dev/null'

if [ "$fail" != 0 ]; then echo "recap tests failed"; exit 1; fi
echo "all recap tests passed"
