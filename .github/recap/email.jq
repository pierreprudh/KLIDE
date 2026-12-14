# The one email a night-shift recap sends (docs/SOFTWARE_FACTORY.md › Night
# shift), rendered from the recap's machine block. Pure functions over JSON —
# no GitHub, no network — so `bash .github/recap/test.sh` runs them on fixtures.
# recap.sh decides when to send (email_due) and posts the result to Resend.
#
# Input of email_message($template):
#   {number, repo, url, recap: {job, createdAt, daily?, prs: [{number, title, url, verdict, fix, state}]}}
# where number/url are the recap issue's and $template is email.html. The
# daily digest (recap.sh daily) has no issue: number null, url the PR list.

# Every value from GitHub goes through this before it reaches the HTML.
def html_escape:
  tostring
  | gsub("&"; "&amp;") | gsub("<"; "&lt;") | gsub(">"; "&gt;")
  | gsub("\""; "&quot;") | gsub("'"; "&#39;")
  # The template's {{slots}} are filled one after another: a value must
  # never spell one.
  | gsub("\\{"; "&#123;") | gsub("\\}"; "&#125;");

# A link target: only an https URL is kept, else nothing to follow.
def safe_href: tostring | if test("^https://[^\\s\"'<>]+$") then html_escape else "#" end;

def plural($n; $one; $many): "\($n) \(if $n == 1 then $one else $many end)";

# Nothing more will happen to it: reviewed, or no longer open.
def final: .verdict != "pending" or .state != "open";

# Send once, when every PR is final (a recap that closes itself is all final
# too) and the recap hasn't been emailed. Input: {labels: [name], prs: [row]}.
def email_due($label):
  (any(.labels[]?; . == $label) | not) and all(.prs[]; final);

def passed_open: [.prs[] | select(.verdict == "pass" and .state == "open")];

def headline:
  (.prs | length) as $n
  | if $n == 0 then "No pull requests"
    else "\(plural($n; "pull request"; "pull requests")), \(passed_open | length) open with passing reviews" end;

# "Friday 4 December", from the recap's createdAt (UTC).
def day_label:
  (.createdAt // "" | try (sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) catch null) as $t
  | if $t == null then "Overnight"
    else ($t | strftime("%A")) + " " + ($t | strftime("%d") | tonumber | tostring) + " " + ($t | strftime("%B")) end;

def lede:
  if .daily then "What klide-bot reviewed in the last 24 hours."
  elif (.prs | length) == 0 then "klide-bot worked overnight and opened no pull requests."
  elif any(.prs[]; .state == "merged") then "klide-bot worked overnight. What's still open is your call."
  else "klide-bot worked overnight. Nothing was merged; that's your call." end;

# What a row says under its title: one word for a settled PR, the verdict for
# an open one.
def row_status:
  if .state == "merged" then {class: "subtle", color: "#5f5f5d", text: "Merged"}
  elif .state == "closed" then {class: "subtle", color: "#5f5f5d", text: "Closed"}
  elif .verdict == "pass" then {class: "pass", color: "#58794A", text: "Passed review"}
  elif .verdict == "fail" then {class: "fail", color: "#A8514A", text: "Needs a fix"}
  else {class: "subtle", color: "#5f5f5d", text: "Still in review"} end;

# A fix line from the review: escaped, then its `code` spans set as code.
def fix_html:
  html_escape | gsub("`(?<c>[^`]+)`"; "<code style=\"font-size:12px\">\(.c)</code>");

def row_html:
  row_status as $s
  | "      <tr class=\"row\"><td style=\"padding:14px 0\">\n"
  + "        <div><span class=\"subtle\" style=\"color:#5f5f5d\">#\(.number | html_escape)</span>&nbsp; <a class=\"strong\" href=\"\(.url | safe_href)\" style=\"color:#1c1c1c;text-decoration:none;font-weight:500\">\(.title | html_escape)</a></div>\n"
  + "        <div class=\"\($s.class)\" style=\"font-size:12px;color:\($s.color);margin-top:4px\">\($s.text)</div>\n"
  + (if .state == "open" and .verdict == "fail" and (.fix // "") != "" then
       "        <div class=\"subtle\" style=\"font-size:13px;line-height:1.55;color:#5f5f5d;margin-top:6px\">\(.fix | fix_html)</div>\n"
     else "" end)
  + "      </td></tr>";

def rows_html:
  if (.prs | length) == 0 then ""
  else
    "    <tr><td class=\"pad ui\" style=\"padding:20px 32px 4px\">\n"
    + "    <table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" style=\"font-size:14px\">\n"
    + ([.prs[] | row_html] | join("\n")) + "\n"
    + "    </table>\n"
    + "    </td></tr>"
  end;

# The commands worth replying with tonight, or nothing.
def reply_commands:
  if .daily then [] else ([if (passed_open | length) > 0 then "@klide-bot merge passed" else empty end]
   + [.prs[] | select(.verdict == "fail" and .state == "open") | "@klide-bot fix #\(.number)"][0:1]) end;

def reply_hint_html:
  reply_commands as $c
  | if ($c | length) == 0 then ""
    else "      <div class=\"subtle\" style=\"font-size:12px;line-height:1.6;color:#5f5f5d;margin-top:16px\">Or reply on the recap: "
      + ([$c[] | "<span class=\"strong\" style=\"color:#1c1c1c\">\(html_escape)</span>"] | join(" · "))
      + "</div>" end;

def fill($slots): reduce ($slots | to_entries[]) as $e (.; split("{{\($e.key)}}") | join($e.value));

def klide_url: if .number == null then "klide://night-shift?repo=\(.repo)" else "klide://night-shift?recap=\(.number | tostring)&repo=\(.repo)" end;

def subject: if .recap.daily then "Today: \(.recap | headline)" else "Night shift: \(.recap | headline)" end;

def klide_label: if .recap.daily then "View night shifts" else "Open in Klide" end;
def github_label: if .recap.daily then "Pull requests on GitHub" else "Recap on GitHub" end;

def footer: if .recap.daily then "One email per day, with every review in it." else "One email per night. Updates to this recap don't send another." end;

def text_body:
  . as $m | $m.recap as $r
  | [ "\($r | day_label) · \($r.job)",
      "",
      ($r | headline),
      ($r | lede),
      "",
      ($r.prs[] | row_status as $s
        | "#\(.number)  \(.title)", "  \($s.text)\(if .state == "open" and .verdict == "fail" and (.fix // "") != "" then " — \(.fix)" else "" end)", "  \(.url)", ""),
      "\($m | klide_label): \($m | klide_url)",
      "\($m | github_label): \($m.url)",
      (($r | reply_commands) as $c | if ($c | length) > 0 then "Or reply on the recap: \($c | join(" · "))" else empty end),
      "",
      ($m | footer)
    ] | join("\n");

# {subject, html, text} for one recap.
def email_message($template):
  . as $m | $m.recap as $r
  | {
      subject: subject,
      html: ($template | fill({
        preheader: ($r | headline | html_escape),
        subline: ("\($r | day_label) · \($r.job)" | html_escape),
        headline: ($r | headline | html_escape),
        lede: ($r | lede | html_escape),
        rows: ($r | rows_html),
        klide_label: ($m | klide_label),
        klide_url: ($m | klide_url | html_escape),
        github_url: ($m.url | safe_href),
        github_label: ($m | github_label | html_escape),
        footer: ($m | footer | html_escape),
        reply_hint: ($r | reply_hint_html)
      })),
      text: text_body
    };
