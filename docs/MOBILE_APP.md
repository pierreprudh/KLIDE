# Klide on the phone — product and interface spec

Status: **draft for review** (2026-11-29). No app exists; the three screens in
`preview/companion.html` are a browser fixture, not a build. The first pass at
the interface itself is `preview/mobile-app.html` — six frames drawn with the
app's tokens and marks, and the layout the sections below describe. It moves:
press states, the sheet spring (drag the grabber), the stagger, a card resolving
under `Apply`, and a clip leaving on send. `?frame=1…6&zoom=2` captures one
screen; `&resolved=applied` and `&sent=1` hold the two end states.

This is the product and interface half of the phone app. The transport, pairing
and daemon work is [COMPANION.md](COMPANION.md); the visual language is
[Design.md](../Design.md) and [BRAND_GUIDELINES.md](../BRAND_GUIDELINES.md).
Where this document and those disagree, this one wins only for mobile layout
and the mobile type scale.

## What it is

Klide on the phone: **talk to Kit about the projects on your Mac, watch a Run
work, and answer what it is waiting on.** The Mac keeps running the agents. The
phone is the reader and the remote control.

One sentence that decides most arguments below: *the phone is the easiest place
to start or unblock a Run, and the worst place to write code.*

| The phone does | The phone never does |
| --- | --- |
| List conversations across projects, running and waiting ones first | Edit files, run commands, or host a run |
| Read a transcript, live, from any point | Start a local model server |
| Start a turn on a usable model | Choose full auto (`full` stays a Mac-only choice) |
| Take in what you share from Mail, Notes, a GitHub issue, a browser, a screenshot | Post, push, mail or comment without a card you tapped |
| Answer a diff, permission or question card | Browse the filesystem |
| Stop a Run | Mission orchestration (later, read-only, if ever) |
| See why a model can't answer now | Hold keys, tokens or a provider login |

iPhone first. Android after iOS proves the shape. Both from the same React code
via Tauri 2 (COMPANION.md, slice 4) so `renderMessageBody`, the marks and the
tokens come across unchanged.

## The feeling

Easy is a layout decision, not a copy decision. Six rules, in order:

1. **One column, one composer.** Every screen is a single vertical stack with
   the composer at the bottom of the two screens that talk. No drawer, no tab
   bar, no split view, no card grid.
2. **Two routes, not six.** A list of threads, and a thread. Everything else is
   a sheet over one of those.
3. **One tap in, one card out.** Anything you share — a mail, a note, an issue, a
   screenshot — lands in the composer as one clip, never in a queue of its own.
   And nothing leaves the app without a card you tapped.
4. **One decision per card.** A Run parks on a diff, a permission or a question.
   Each gets one card, one primary action, and plain words. Never a modal over a
   modal.
5. **Silence while it works.** Tool calls stay folded into one line until asked
   for. The transcript shows what Kit concluded, not what it typed.
6. **Klide's surface, not ChatGPT's skin.** Same tokens, same restraint, same
   sage. We take ChatGPT's shape — thread list, docked composer, model pill,
   bottom sheet — and none of its palette, its bubble geometry or its emoji.

Anti-goals: a dashboard of Run statistics, a terminal on the phone, three-tab
navigation, a settings tree, onboarding carousels, an assistant avatar, or a
"typing…" indicator with a personality.

## Screens

Four surfaces: two routes (threads, conversation) and a sheet family (model,
diff, devices). There are no menu-bar equivalents, no split view and no tab bar —
every destination sits within thumb reach of one of those four.

### 1 · Threads (home)

```
┌────────────────────────────────────────────────┐
│  ◈ Kit                                         │
│  Pierre’s MacBook Pro · 2 running              │
│                                                │
│  Now                                           │
│  ◍  Fix the compaction marker…             now │
│     Waiting on you · 1 edit                    │
│  ◍  Benchmark qwen3.5 tool calls            4m │
│     Working · 4m                               │
│                                                │
│  Earlier                                       │
│  ◍  Release notes for 0.6.11                2h │
│     KLIDE                                      │
│                                                │
│  ┌────────────────────────────────────────────┐│
│  │ Ask Kit about any project…                 ││
│  │ ◈ KLIDE   Claude Opus                    ↑ ││
│  └────────────────────────────────────────────┘│
└────────────────────────────────────────────────┘
```

- **Header.** The Klide mark and the name you talk to, with the machine line
  under it at 13pt `--fg-subtle`, tappable through to Devices.
- **Sections.** `Now` holds every conversation that is working or waiting on you,
  newest first, no cap. `Earlier` holds the rest by last activity, paginated 30 at
  a time, no search field in v1 (the list is short; a search field on a phone is
  usually a keyboard covering the rows you wanted).
- **Row.** 62pt tall, 20pt horizontal inset, no card, no radius, hairline divider
  inset to the text. Leading 26pt identity mark (`ProviderModelMark`, or the
  Klide mark for a Kit-native Run). Title one line, ellipsis. One status line
  only: waiting → `Waiting on you · 1 edit`, working → `Working · 4m`, idle →
  the workspace name. Trailing 12pt timestamp.
- **Selected/pressed row** is a grey lift (`--bg-hover`), never the accent.
- **Composer.** The same component as in a thread — workspace chip, model pill,
  send — so the list and a thread never teach two different gestures.
- **Share-in.** A share from another app opens here with the composer prefilled
  and one clip chip above it (`Mail · Re: Checkout fails on Safari`). Nothing is
  sent, and the clip survives a cold start. This is the only intake: there is no
  inbox, tray or queue screen behind it.
- **Empty state.** No threads: one line — "No conversations yet. Ask Kit below." —
  and the composer, focused. No illustration.
- **Unreachable Mac.** The machine line becomes
  `Can't reach Pierre's MacBook Pro · last seen 2m ago`, the composer stays
  visible but disabled with that reason, and cached threads stay readable.

### 2 · Conversation

```
┌────────────────────────────────────────────────┐
│  ‹  Fix the compaction marker                ◍ │
│     KLIDE · Work                               │
├────────────────────────────────────────────────┤
│                ┌──────────────────────────────┐│
│                │ The kept-turns count is off  ││
│                │ by one after a replay.       ││
│                └──────────────────────────────┘│
│  Worked for 1m 12s ›                           │
│                                                │
│  Found it — effective_events counts            │
│  the marker itself as a kept turn.             │
│                                                │
│  ┌────────────────────────────────────────────┐│
│  │ src-tauri/src/agent/compaction.rs          ││
│  │ · +1 −1                                 ›  ││
│  │ [ Reject ]        [ Apply ]                ││
│  └────────────────────────────────────────────┘│
├────────────────────────────────────────────────┤
│  ┌────────────────────────────────────────────┐│
│  │ Reply, or tell Kit what to change…         ││
│  │ ◈ KLIDE   Claude Opus                   ↑  ││
│  └────────────────────────────────────────────┘│
└────────────────────────────────────────────────┘
```

- **Header.** 44pt bar: back chevron, the title with the workspace and Mode under
  it, and the model mark at the trailing edge. Tapping the mark opens the model
  sheet; while a Run is working that slot is the Stop square instead.
- **Page surface is white** (`--bg-elevated`), not chrome grey. A transcript is
  content, and Klide gives content white. The grey page with white user bubbles in
  the prototype is inverted: chrome belongs to the list, not to reading.
- **Assistant turn.** No bubble, no avatar, no name on every message — one
  identity, stated once in the header. 17pt on a 1.5 line height, measure capped
  near 68 characters. Markdown through the existing `renderMessageBody`, so code
  blocks, links and diff tints match the desktop.
- **User turn.** An 8% charcoal fill (`color-mix` on `--fg-strong`, same tonal
  axis as `--bg-hover` but dense enough to read as a bubble), 18pt radius,
  12×16pt inner padding, at most 82% of the measure so a long prompt still
  shows the page behind it.
- **Worked line.** `Worked for 1m 12s ›` folds tool calls, subagents and file
  reads. Expanding shows the desktop's activity rows, unmounted when collapsed
  beyond the last 50 events.
- **While working.** The last assistant block grows live; the header shows a
  square Stop control instead of the model mark; the bottom edge of the
  transcript keeps a 24pt gap so the streaming text is never under the composer.
- **Scrolled up.** "1 new message" pill above the composer, tap to follow; the
  scroll does not yank.
- **Stopped / failed.** One line at the turn's end: `Stopped.` /
  `Failed — Ollama isn't running on this Mac.` with a retry action. Keep the
  error's own words, no apology.

### 3 · Model sheet

Modal sheet, 78% height, `--bg` surface, 24pt top corners, grabber. One list,
grouped `Starred`, `This Mac`, `Subscriptions`, `API`.

- Rows: 26pt mark, name, 12pt detail (`API · 200k · Keychain`), 44pt tall.
- **Only what can answer right now is selectable.** A refused row stays visible
  at 55% opacity with the reason as its detail (`No key`, `Server stopped`,
  `Not signed in`, `Not on your plan`) and, where the Mac can fix it, one accent
  action: `Start`.
- The header states the rule once: "Only what can answer right now · checked on
  your Mac". The Mac's `models_usable_now()` decides; the phone never re-derives it.
- The fold `N not usable now` sits at the bottom, collapsed by default, in Klide's
  chevron disclosure style.
- Choosing a row closes the sheet and rewrites the composer pill. The choice is
  per conversation, and a new conversation inherits the last one.

### 4 · Devices and pairing

The only settings that exist on the phone, reached by tapping the machine line.

- **Paired.** Your Mac, its name, `Reachable` / `Last seen 2m ago`, a `Revoke`
  button for this device, and the app version of `klide ptyd`.
- **Unpaired.** One screen, one action: `Scan the code on your Mac`. Camera
  permission is asked here, not at launch. Below the scanner: "Klide → Settings →
  Devices → Show code".
- **Done when** a fresh install pairs from a cold start in under 30 seconds,
  with no typing and no account.

### Sheet family

One sheet component, three uses: the model picker, a diff in full screen
(reviewing a multi-file proposal), and Devices. `--ease-spring` 380ms from the
bottom edge, 24pt top corners, drag from the grabber and dismiss past 120pt,
`--modal-scrim` behind, focus trapped, Escape-free (there is no keyboard). The
scrim fades in 200ms and out in 120ms: the surface arrives slowly, the dark
leaves quickly.

## Flows

One shape, many sources. Every end-to-end flow is the same four steps — **a clip
arrives, the composer opens with a project and a Mode guessed, one turn runs on
the Mac, the thread reports back and something leaves on a card** — so there is
one intake to build and one outbound card to build, and the sources differ only
in what they hand over.

**A clip** is what a share hands the app: text, a link with its title, at most one
image, the source's name and the time. It is not a Run and not a conversation. It
is a draft turn, kept in app storage until Send, and it survives a relaunch. A
clip becomes an ordinary turn, which is why the phone needs no new link vocabulary:
it speaks the desktop's own (`klide://new?prompt=…&project=…`).

| Shared from | You do | The clip carries | Klide guesses | Ends with |
| --- | --- | --- | --- | --- |
| Mail | Share a message | subject, body, sender | last workspace, Work | an answer, and a reply draft in Mail |
| Notes | Share a note | title, body | nothing — `Choose project` | a plan, or the result saved to the note |
| GitHub | Share an issue or PR link | url, title | that repo's checkout, Work | a PR, and a comment on the issue |
| GitHub CI | nothing at all | — | the conversation that pushed | `CI failed`, then the fix |
| Safari | Share a page or a selection | url, title, selection | last workspace, Plan | an explanation citing `path:line` |
| Photos | Share a screenshot | one image | last workspace, Work | what is wrong, and a diff |
| Files | Share a log or a text file | name, text up to 200 KB | last workspace, Work | the diagnosis |
| Slack, Linear, Notion, iMessage | Share anything | whatever text the app offers | last workspace, Work | the same, with no integration |

### Mail — a report from someone who is not you

1. In Mail, Share → Klide. (Where Mail offers no share target, copy the message
   and paste: it becomes the same clip.) The composer opens with the clip chip
   `Mail · Re: Checkout fails on Safari`, the last workspace in the chip row, and
   the message body under the clip.
2. Send. One Work turn: Kit reads the checkout, reproduces what it can, and names
   the cause.
3. A command or an edit still asks. The card shows the exact command.
4. **Draft reply** opens the system mail composer
   (`MFMailComposeViewController`) with a short body and the subject prefilled.
   You press send. The transcript records `Replied from your phone`.

Ends when the reply is in Mail's outbox. Klide holds no SMTP credentials and never
sends mail itself — the prefilled draft is the whole integration, which is also
why this flow needs no mail permission and no address book.

### Notes — an idea that becomes a plan

1. Share a note from Apple Notes, Obsidian, or any editor.
2. A note has no repository, so nothing is guessed: the chip reads `Choose
   project` and lists recent workspaces. A coin-flip guess is worse than a tap.
3. Plan is the default. The answer is a plan and the files it would touch;
   `Work on this` is a second, deliberate turn.
4. **Save to note** uses the same system share sheet the phone already has —
   Notes where the system offers it, the note app's own extension, or Copy. No
   integration is claimed that iOS does not provide.

### GitHub — an issue becomes a PR

1. Share the issue link from the GitHub app or Safari. The link is enough; the
   Mac's GitHub connector and `gh` already hold the credentials.
2. The repo resolves to its checkout on the Mac, the same one the desktop uses,
   because it is the same index. No checkout for that repo: the clip says `No
   checkout for this repo on your Mac` and offers the closest workspace. It does
   not clone.
3. A Work run: the plan, then diff cards, then its own commands.
4. `Push` and `Open PR` are proposals like any edit, each with its own card.
5. `Comment on #651` writes through the Mac's connector — the same
   `mcp:GitHub/<tool>` permission target the desktop uses — and the card shows
   the exact text before it posts.

Ends when the comment is on the issue and the PR link is in the thread. The phone
never holds a GitHub token: a second credential store is a second thing to leak.

### GitHub CI — the Mac reports, the phone answers

The one flow the phone does not start.

1. A conversation on the Mac holds a `gh run watch` observer
   (`docs/BACKGROUND_OBSERVERS.md`). The run fails, and the observer's follow-up
   starts under that same conversation in Plan mode.
2. The thread moves to `Now` with `CI failed · 1m`. With the relay, the
   notification reads `CI failed on #651`.
3. Tapping opens the failure card: which run, which job, the last lines, and
   `Ask Kit to fix`.
4. That sends one Work turn in the same conversation, on the same model.

Ends when the fix's PR is open. Two limits, both the Mac's: an observer belongs to
the app process and does not survive quitting Klide, and the phone cannot start a
watch of its own — it can only ask Kit to.

### Safari — "explain this, in my project"

Share a page, or a selection, with Plan as the default. The answer cites the
repository as `path:line` marks; tapping one opens that file **on the Mac**
(`klide://open?path=/file:42`), because opening an editor on a phone is the one
thing this app must not pretend to do.

### Photos — a broken screen

Share a screenshot from Photos or the one just taken. The image is the clip; the
Mac reads it and answers with the component it names and a diff. Design mode and
the dev server stay on the Mac — the phone's answer is a diff card, not a live
preview.

### Files — a stack trace

Share a `.log` or a text file. Up to 200 KB travels as the clip's text; beyond
that the clip carries the head, says `Truncated at 200 KB`, and the real
diagnosis needs the file on the Mac.

### Anything else

Slack, Linear, Notion, iMessage and every other app with a share sheet arrive the
same way, with no integration and no OAuth. Whatever text the source offers is the
clip; links keep their title, so a thread reads like a sentence rather than a URL.

### Reporting back

Four ways out, each ending at a card or a system sheet, none at a silent side
effect.

| Out | Reaches | What gates it |
| --- | --- | --- |
| Share result | any app, through the system sheet: summary, links, diff counts | nothing — nothing left the two devices |
| Push, PR, comment | GitHub, through the Mac's connector | a card showing the exact text |
| Reply | the system mail composer, prefilled | you press send |
| Save to note | the system share sheet, or Copy | nothing |

The rule is one sentence: **a write is a card first.** Nothing the phone does
posts, pushes, mails or comments in one tap. The transcript records
`Commented from your phone` or `Applied from your phone`, so a desktop reader
never mistakes the phone for the person at the keyboard.

### What can go wrong

- **The Mac is asleep or unreachable.** The clip waits in the composer, Send is
  disabled with `Can't reach …`, and the clip survives a relaunch. After 7 days it
  is discarded with `This clip is old — share it again`.
- **The shared link's repo has no checkout on the Mac.** Said plainly, with the
  closest workspace offered. Klide does not clone from a phone.
- **The turn needs something only the Mac has** — full auto, starting a local
  model server, Design mode, a terminal. The card names it, and the action is
  absent rather than disabled and unexplained.
- **Klide quits on the Mac mid-flow.** The turn ends, the transcript keeps what
  happened, and the phone shows `Stopped — Klide quit on your Mac`. The thread can
  be continued; the watch cannot.
- **The relay is down.** The thread still moves while the app is open; only the
  notification is missing. No flow depends on push to finish.

## Components

| Component | Notes |
| --- | --- |
| Thread row | 62pt; mark, title, one status line, time; grey-lift press; hairline dividers inset to the text (60pt) |
| Turn | user block (8% charcoal fill, 18pt) or assistant prose (unboxed) |
| Worked row | folded activity, expands to desktop activity rows |
| Diff card | file + `+n −n`, tap to open the diff sheet, `Reject` / `Apply` |
| Permission card | tool, the exact command in mono, `Allow` / `Allow for this run` / `Reject` |
| Question card | Kit's question, its options as radios, a free-text field, `Answer` |
| Clip chip | source + title, one line, removable; sits above the composer text |
| Report card | `Push`, `Open PR`, `Comment on #651`, `Draft reply` — one row per write, each opening its own card |
| Composer | 18pt radius, border `--border`, workspace chip, model pill, send |
| Status line | waiting / working / offline, always words plus a mark |
| Sheet | grabber, 24pt top corners, drag dismiss |

Cards are `--bg-elevated` with a `--border` hairline and `--radius-xl`; on the
white page they lift by border and 1px shadow only, never by a fill. Nothing on
this screen is an accent fill. Accent is text and marks: `Waiting on you`, a
`Start` action, the send arrow when the field has content.

## Klide UI on mobile

Same tokens, one step larger. A 13pt desktop body is unreadable at arm's length,
so the mobile scale shifts up and adds a 28pt title. This is the only place the
spec extends `Design.md`; when the app is built, these land as a mobile scale in
`src/styles/tokens.css` rather than as raw values in components.

| Role | Desktop | Phone |
| --- | --- | --- |
| Meta, timestamps, detail | 12 | 12 |
| Secondary, status lines | 13 | 13 |
| Body, list titles | 13 | **17** |
| Buttons, composer | 14–16 | **16** |
| Sheet title | 18 | 18 |
| Screen title | 24 | **28**, 600 |

- **Type.** System font stack (`--font-ui`) — San Francisco on iOS, which is what
  the brand decision already asks for. Mono (`--font-mono`) only inside code and
  commands. The wordmark is `--font-brand` (`"Inter", var(--font-ui)`): the "Kit"
  display heading and the in-app title use it, at −2.4pt tracking at 76pt and
  −0.8pt at 28pt. Everything else stays in the UI face.
- **Shape.** 12pt cards and buttons, 18pt composer and user bubble, 24pt sheet
  tops, 4pt marks. Nothing is a pill except the switches, the capsule CTAs on the
  two screens outside the app, and the send button.
- **Dividers.** Fine `--border` hairlines, inset to the text (60pt in a thread
  list, 58pt in a sheet row), plus one under a list header. Lists are separated
  by lines, not by fills.
- **Spacing.** 4 / 8 / 12 / 16 / 20 / 24. 20pt screen inset. Composer sits 10pt
  above the home indicator, with the safe-area inset added, not counted.
- **Tap targets.** 44pt minimum, including the 26pt marks (they get an invisible
  44pt box).
- **Color.** Unchanged from `Design.md`, both themes, following the system
  appearance with no in-app toggle in v1. Diff colors stay the diff exception.
  User and service content keeps its own color.
- **Motion.** Four curves, four durations, no sixteenth number — the table in
  [Motion](#motion) is the whole vocabulary. Reduced Motion cross-fades; nothing
  travels.
- **Depth.** Borders do the work, as on the desktop. No elevation above the
  composer and the sheet.

## States

Every state is a word plus a shape. No state is color alone.

| State | Where | Words | Look |
| --- | --- | --- | --- |
| Queued | turn | `Queued` | `--fg-subtle`, no mark |
| Working | row, header, turn | `Working · 4m` | 6pt `--accent` dot, 2s opacity pulse |
| Waiting on you | row, card | `Waiting on you · 1 edit` | `--accent` text, no pulse |
| Answered | under a card | `Applied from your phone · running cargo test` | check mark, `--fg-subtle` |
| Stopped | turn end | `Stopped` | `--fg-subtle` |
| Failed | turn end | `Failed — Ollama isn't running on this Mac` | `--danger` mark, text stays `--fg-strong` |
| Mac unreachable | header, composer | `Can't reach Pierre's MacBook Pro · last seen 2m ago` | disabled composer, reason inside it |
| Not paired | whole app | `Scan the code on your Mac` | one button |

## Interaction details

- **Send.** The turn leaves the composer immediately and appears as a user block
  with a 40% spinner; it becomes `Queued` when the daemon acks, `Working` when
  the first event arrives. Never silently drop a sent turn: a failed send keeps
  the text in the composer and says why.
- **Answering a card.** One tap, then the card collapses to its answered line.
  Answers are final on this surface — no undo, because the Mac's permission engine
  has already remembered the decision. Double-tap protection for 600ms.
- **Stop.** Header square, confirm sheet only for `Stop this Run?` when the Run
  has already changed files; otherwise stop immediately.
- **Keyboard.** Composer rides above the keyboard, transcript scrolls to keep the
  last turn visible. Dismiss by scrolling down. Return inserts a newline; the send
  control sends.
- **Pull to refresh.** None. The transcript is live; a pull would teach waiting.
- **Back.** Swipe from the left edge, or the header chevron. Sheet dismissal by
  drag down only.
- **Haptics.** Light impact on send, on an answered card, and on a state change
  from working to waiting while the conversation is open. Nothing else.
- **Copy and select.** Long-press a code block for copy; long-press assistant text
  for select. Copy the whole answer is in that menu, not a row of icons.

## Motion

iOS feels the way it does because a touch is answered before you finish making
it, and a surface is allowed to take as long as its weight suggests. Both halves
matter: 120ms for what answers a finger, a spring for what carries mass, and
nothing at all for what the eye is trying to read.

Four rules come before the table.

- **Answer in 120ms.** Press state on `pointerdown`, not on `click`. A control
  that waits for the release to move reads as broken, however pretty the release.
- **One surface, one spring.** Every sheet uses `--ease-spring` and the same
  380ms. Two sheets that settle differently make the app feel assembled.
- **Nothing travels while reading.** Assistant text appears; it does not slide in
  per token. Turns, cards and lines may rise 8pt; a paragraph never animates
  while the eye is on it.
- **A new touch takes over.** Any gesture interrupts the animation in flight from
  its current position. Nothing queues, nothing finishes politely first.

| What | Curve | Time | How |
| --- | --- | --- | --- |
| Press down | `--ease-out` | `--motion-fast` 120ms | `scale(0.97)` on a button, `scale(0.995)` on a list row (text must not shrink), `--bg-hover` lift behind it |
| Press release | `--ease-spring` | 240ms | Back to 1 with one small overshoot — an object returning, not a transition ending |
| Sheet in | `--ease-spring` | 380ms | From `translateY(100%)`; scrim fades 200ms `--ease-out` behind it |
| Sheet drag | none | 1:1 | Follows the finger exactly, resists upward at ×0.18; past 120pt it dismisses, under it springs back in 420ms |
| Sheet out | `--ease-out` | `--motion-slow` 240ms | Faster than in: leaving is permission, not an exit |
| List arrival | `--ease-out` | `--motion-slow` 240ms, 8pt rise | 24ms apart, capped at six items so a long list lands as one gesture |
| Turn arrival | `--ease-out` | `--motion-slow` 240ms | Composer collapses into the user block; the streamed answer just appears |
| Card resolve | `--ease-spring` | 320ms | Body closes first (`grid-template-rows` 1fr → 0fr), the answered line follows at +80ms |
| Check | `--ease-spring` | 280ms | `scale` 0.6 → 1.08 → 1: a stamp, not a fade |
| Text swap | `--ease-out` | `--motion-slower` 360ms | Cross-fade only — a timer, a model name, a state word |
| Working dot | `--ease-out` | 2s, infinite | Opacity 0.35 → 1; no scale, no bounce |
| Typing dots | `--ease-out` | 1.1s, 160ms apart | The only loop permitted inside a turn |
| Scroll to bottom | `--ease-out` | `--motion-slow` 240ms | Only if the reader is already at the bottom; otherwise a new-answer chip |
| Keyboard ride | `--ease-out` | `--motion-slow` 240ms | Composer follows the inset; the last turn stays visible |
| Reduce Motion | none | 120ms fade | No travel, no spring, dots static. `data-motion-still` on the root forces the same for the app's own "reduce motion" setting |

Two things deliberately do not exist. A **spinner** inside the transcript: the
dots carry "working", and a spinner would claim progress the Mac has not
reported. A **layout animation** on new answers: the transcript grows downward
while the eye is at the bottom, which is the one place a spring looks like a
glitch.

## Notifications

Two, and only two, both projections of signals the Mac already emits.

| Notification | From | Says | Never says |
| --- | --- | --- | --- |
| `Waiting on you` | `run:attention` (`Asking`) | `Fix the compaction marker — 1 edit to review` | code, a prompt, a command's output |
| `CI failed` / `Finished` | the Run result, or an observer's follow-up | `CI failed on #651` | the failing log, a diff |

- While the app is open: an in-app banner, not a system one.
- Backgrounded, no relay yet: the phone polls while foregrounded only, and the
  machine line shows `Last seen 2m ago` when it goes stale.
- With a relay (open question): APNs via a minimal sender that holds Apple's key
  and sees only `<conversation id>, <kind>, <title>`. Approval still happens in
  the app, never in the notification.
- Per-device toggles for the two kinds, plus quiet hours, in Devices. No
  per-conversation toggles.

## Policy and trust

- **Plan and Work only.** A `full` policy request from the phone is refused with
  `Full auto stays on the Mac.` and the turn is not sent.
- **Every edit and command still asks.** The phone answers the same gates the
  desktop answers; the card shows the same words on both.
- **Every write back is a card.** Posting a comment, pushing, opening a PR and
  filing a reply all pass through a card showing the exact text, and through the
  Mac's own credential — `mcp:GitHub/<tool>`, `gh` — or through the system mail
  composer, where you are the one who sends.
- **Answers are attributed.** A card answered on the phone writes
  `Applied from your phone` into the transcript, so the desktop does not read as
  if someone at the Mac approved it.
- **Nothing on a Klide server.** No transcript, prompt, clip or secret leaves the
  two devices. Tailscale-only listener, device secret in the iOS Keychain, sha256
  on the daemon, revocable in one tap, wiped on unpair with the local cache.

## Accessibility and platform

- Dynamic Type to AX3 with layout that reflows instead of clipping; body text
  sized in points, not scaled by transform.
- VoiceOver: every mark has a name (`Claude Opus, Anthropic model`), every status
  line is announced once, cards are grouped with their action first.
- Contrast: body and meta text meet 4.5:1 on their real surface, in both themes.
  The 55% refused model row is decoration for text that is repeated as its reason
  — the reason itself stays at full opacity.
- Reduce Motion and Bold Text are honored. Landscape is supported on iPad later,
  portrait-only on iPhone v1.
- Cold start to a cached thread list under 1.5s; the transcript virtualizes past
  300 rows; scrolling stays at 60fps while a Run streams.

## Slices

Usable on its own, verified before the next starts. They follow the transport
slices in [COMPANION.md](COMPANION.md) — the UX never runs ahead of the door.

1. **Pair and read.** Scan, pair, list threads, read a live transcript. No sending.
   *Done when* a phone pairs from a cold install in under 30 seconds and a
   running Claude Code conversation streams to it with the window closed.
2. **Talk.** Send a turn, stop a Run, see queued → working → done. *Done when* a
   conversation started on the phone finishes, and reopening the app replays it.
3. **Bring things in.** The share sheet, the clip chip, the guessed workspace, and
   `Share result` out through the system sheet. *Done when* an issue link shared
   from the GitHub app opens a prefilled turn, the thread names the checkout it
   resolved, and the answer can be shared anywhere.
4. **Unblock.** The three cards: diff, permission, question, plus the write cards
   (`Push`, `Open PR`, `Comment on #651`). *Done when* a Work Run parked on an
   edit is applied from the phone with the `Applied from your phone` line, and the
   desktop shows the same result.
5. **Choose.** Model sheet on `models_usable_now()`, refusals with reasons.
   *Done when* a refused model explains itself and a stopped local server can be
   started from the phone.
6. **Reach you.** In-app banner, then the relay decision. *Done when* an
   unanswered card notifies while the app is backgrounded, and nothing about the
   code appears in the payload.

Out of v1: arbitrary files, voice notes, search, fork, memory, Missions, iPad,
Android, themes, any setting that is not Devices.

## Open decisions

| # | Question | Recommendation |
| --- | --- | --- |
| 1 | Is the header identity `Kit` or `Klide`? | `Kit` — the prototype already does it, and the app name is on the icon |
| 2 | Composer on Threads, or a `New chat` button? | Composer on Threads; it is the whole "easy" claim |
| 3 | White transcript page with grey user turns, or the prototype's inversion? | White page; chrome grey belongs to the list |
| 4 | Images in v1? A screenshot of a bug is the strongest phone-only affordance | Yes — a screenshot is a clip, so it lands with intake, not later |
| 5 | Voice input? | No custom mic in v1; the iOS keyboard dictation is enough |
| 6 | Push relay | Yes, but as its own track — it is the only part that needs a server |
| 7 | How does a new conversation choose a Workspace? | A chip over recently used workspaces; no filesystem browsing |
| 8 | Does the phone list other Machines (remote) Runs? | Read-only, after v1; the fleet is not the phone's job yet |
| 9 | Who writes back to GitHub: the Mac's connector, or a phone login? | The Mac's connector; the phone holds no GitHub token |
| 10 | Mail reply: a prefilled draft, or Klide sending it? | Prefilled draft — no SMTP credentials on the phone |
| 11 | A second notification for `CI failed` / `Finished`? | Yes; both derive from the Run result, and it is the only way a CI flow ends on the phone |
| 12 | Retention for a clip the Mac never received | 7 days, then discard with `This clip is old — share it again` |
| 13 | Does the phone clone a repo it has no checkout for? | No. It names the closest workspace instead |
