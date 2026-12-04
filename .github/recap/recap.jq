# The recap contract, in one place (docs/SOFTWARE_FACTORY.md › Night shift).
# Pure functions over JSON — no GitHub calls — so they run on fixtures:
# `bash .github/recap/test.sh`. recap.sh feeds them what it read from GitHub.

# One table cell: no pipes, no line breaks.
def cell: gsub("\\|"; "\\|") | gsub("[\\r\\n]+"; " ") | gsub("^\\s+|\\s+$"; "");

def clip($n): if length > $n then .[0:$n - 1] + "…" else . end;

# A job name is a short label, whatever the stub said.
def job_name: tostring | gsub("[\\r\\n\\t]+"; " ") | gsub("^\\s+|\\s+$"; "") | clip(80)
  | if . == "" then "night shift" else . end;

# Dedupe, first occurrence wins.
def uniq_keep: reduce .[] as $x ([]; if any(.[]; . == $x) then . else . + [$x] end);

# The machine block of a filled recap, or null.
def recap_block:
  [ (split("\n")[] | capture("^<!-- klide-recap (?<j>\\{.*\\}) -->\\s*$") | .j | (try fromjson catch empty)) ]
  | last // null;

# What a recap is about: its job and PR numbers — from the machine block once
# filled, else from the stub the overnight run opened ("Job: …" and "PRs: #1 #2"
# lines; any #n in the body when there is no PRs line).
def recap_targets($title; $createdAt):
  (.body // "") as $body
  | ($body | recap_block) as $b
  | if $b != null then
      {job: ($b.job | job_name), createdAt: ($b.createdAt // $createdAt), prs: [$b.prs[].number] | uniq_keep}
    else
      ($body | split("\n")) as $l
      | {
          job: ([$l[] | capture("^\\s*\\**Job\\**:\\**\\s*(?<j>.*\\S)\\s*$"; "i").j] | first
                // ($title | sub("^Recap:\\s*"; "") | sub("\\s+—.*$"; ""))) | job_name,
          createdAt: $createdAt,
          prs: (([$l[] | select(test("^\\s*\\**PRs?\\**:"; "i"))] | if length > 0 then . else $l end)
                | map([scan("#([0-9]+)")[] | tonumber]) | add // [] | uniq_keep | .[0:50])
        }
    end;

# The one line "how to fix" from a review comment (review.yml's sticky
# comment, format in .github/review/REVIEW.md): the first finding under the
# Blocking heading, else the first finding at all.
def fix_line:
  (split("\n") | map(select(startswith("<!--") | not))) as $l
  | ($l | map(test("^\\s*(#+\\s*|\\*\\*)?Blocking\\b"; "i")) | index(true)) as $b
  | (if $b == null then $l
     else $l[$b + 1:] | (map(test("^\\s*(#+\\s|\\*\\*Non-blocking)"; "i")) | index(true)) as $e
          | if $e == null then . else .[0:$e] end
     end) as $scope
  | [$scope[] | select(test("^\\s*([-*+]|[0-9]+[.)])\\s+\\S")) | sub("^\\s*([-*+]|[0-9]+[.)])\\s+"; "")] as $items
  | ($items | if length > 0 then . else [$scope[] | select(test("\\S+:[0-9]+\\s+—"))] end) as $found
  | if ($found | length) == 0 then "See the review comment on the PR."
    else ($found[0] | cell | clip(220))
         + (if ($found | length) > 1 then " (+\($found | length - 1) more)" else "" end)
    end;

# A PR's review status (the `review` commit status on its head) → verdict.
def verdict_of($status):
  if $status == "success" then "pass"
  elif $status == "failure" or $status == "error" then "fail"
  else "pending" end;

# One contract row from what recap.sh read: gh pr view's JSON plus
# .reviewState and .reviewComment.
def pr_row:
  verdict_of(.reviewState // "") as $v
  | {
      number, title, url,
      verdict: $v,
      fix: (if $v != "fail" then ""
            elif .reviewState == "error" then "The review didn't finish — comment `/review` on the PR to retry."
            else ((.reviewComment // "") | fix_line) end),
      state: (.state | ascii_downcase)
    };

# {job, createdAt, prs: [row]} → {title, body}. Owner gets the cc line.
def render($owner):
  . as $r
  | [$r.prs[] | {number, title, url, verdict, fix, state}] as $prs
  | ($prs | length) as $n
  | ([$prs[] | select(.verdict == "pass")] | length) as $p
  | ([$prs[] | select(.verdict == "fail")] | length) as $f
  | {
      title: "Recap: \($r.job) — \($n) PRs · \($p) passed · \($f) need fixes",
      body: (
        [ "**\($r.job | cell)** — \($n) PRs from the night shift. Each was reviewed against `.github/review/REVIEW.md`.",
          "",
          (if $n == 0 then "_No pull requests were opened._"
           else
             ( "| PR | Title | Review | How to fix |",
               "|---|---|---|---|",
               ($prs[] |
                 "| #\(.number) | [\(.title | cell | clip(90))](\(.url)) | "
                 + (if .verdict == "pass" then "✅ passed" elif .verdict == "fail" then "❌ findings" else "⏳ reviewing" end)
                 + (if .state == "merged" then " · merged" elif .state == "closed" then " · closed" else "" end)
                 + " | \(.fix | cell) |") )
           end),
          "",
          "Reply `@klide-bot merge passed`, `@klide-bot merge #n #n`, or `@klide-bot fix #n` — or merge by hand.",
          "",
          ({version: 1, job: $r.job, createdAt: $r.createdAt, prs: $prs}
            | tojson | gsub("<"; "\\u003c") | gsub(">"; "\\u003e")
            | "<!-- klide-recap \(.) -->"),
          (if ($owner // "") != "" then "\ncc @\($owner)" else empty end)
        ] | join("\n"))
    };

# Every PR is merged or closed: the recap closes itself.
def all_settled: all(.prs[]; .state != "open");  # no PRs = nothing left to wait for
