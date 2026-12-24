# `klide run` — Klide as a CLI agent

Status: step 1 shipped 2026-11-24 — slices 1–3 (`src-tauri/src/agent/cli_run.rs`,
end-to-end tests in `src-tauri/tests/cli_run.rs`) and 4–5 (`.github/actions/klide`,
klide-bot + review on `klide run`, OpenCode removed).
TODO.md › klide-bot › S6.

## Why

klide-bot answered in GitHub Actions through OpenCode. Pierre wants the bot
fully proprietary: Klide's own Harness, tools, permission engine and prompt,
with no third-party agent in the path. The same command makes Klide usable
from any terminal, script, Remote machine or other agent.

Two steps. **Step 1**: headless, one shot. **Step 2**: an interactive terminal
chat, below.

## What already existed

| Need | Already there |
|---|---|
| An agent loop without a window | `agent::daemon::RunHost` — `RunHost::new(data_dir, sink)` runs the Harness with no Tauri app; the CI watch, Schedules and the design pilot use it |
| A subcommand front door | `main.rs` dispatches `klide mcp …`, `klide ptyd …`, `klide scheduled` before the GUI starts |
| Keys without the Keychain | `providers::provider_key_in` reads `${VAR}` references and each Provider's env var |
| Unattended safety | CI watch firings run in Plan mode with every Tool that waits for an approval removed (`tools::unattended_read_only_disabled_tool_names`) |
| A Linux binary | `linux-host.yml` builds `klide` on ubuntu-24.04 on every push to `main` that changes its source and publishes it to the `host-<source>` prerelease with a `.sha256` |

So step 1 was a front door plus a terminal event sink, not a new agent.

## The command

```
klide run [options] "<task>"
klide run [options] - < task.md        # task from stdin
```

| Option | Default | Meaning |
|---|---|---|
| `--model <provider>/<model>` | `auto` | Any registry Provider; splits on the first `/` (`openrouter/deepseek/deepseek-v4.1-flash`, `deepseek/deepseek-chat`, `custom:x/model`) |
| `--work` | off | Work mode: edits apply without review. With `--allow-commands`, a completion contract is required before writes/commands and checked before success; without it there is no contract (its checks could not run), edits stand, and the run exits `1` as unverified. Without `--work`: Plan mode, read-only |
| `--allow-commands` | off | With `--work`: shell commands run without a person (the full-auto rung). Never implied |
| `--approve-container-commands` | off | With `--work --allow-commands`, explicitly approve command gates, including credential paths, inside a disposable Linux Docker container. Refused on ordinary hosts. Never mount host credentials or control sockets into that container |
| `--check-command <command>` | off | With `--work --allow-commands`: check every completion claim, even without edits; nonzero exit status sends the failure back to the model (three completion checks maximum) |
| `--check-timeout-secs <n>` | 180 | Check and tool-command timeout, 1–1800 seconds; requires `--check-command` |
| `--cwd <dir>` | current dir | The Workspace |
| `--format text\|json` | `text` | `text`: the answer on stdout, one dim line per Tool on stderr. `json`: one `AgentEvent` per line on stdout |
| `--max-turns <n>` | 50 | Tool-turn cap |
| `--follow-replies` | off | With `--timeout-secs`, wait on a sent question until the final answer reserve starts |
| `--timeout-secs <n>` | none | Opt-in wall-clock deadline across model calls and tools (1–604800); a Run still working when it passes settles as `run_deadline` and exits `1` |
| `--finalization-reserve-secs <n>` | 60 with a deadline | Seconds before the deadline when tools are withheld and the final answer is asked for; capped at half the total; requires `--timeout-secs` |
| `--max-output-tokens <n>` | provider default | Reply-token cap per turn, reasoning included; a reasoning resample never raises it |
| `--context-window <n>` | model default | Context window to assume for compaction; local models are asked for it (`num_ctx`) |
| `--runs-dir <dir>` | a temp dir, deleted at exit | Keep the Transcript (e.g. to upload as a CI artifact) |

Exit codes: `0` finished, `1` the Run failed, `2` usage error, `3` no key
for the chosen Provider (names the variable), `130` interrupted (Ctrl-C
stops the Run cleanly).

### Late replies

For a one-shot Kit task, add `--follow-replies --timeout-secs 600` to allow time for a person to accept a question. This replaces the per-question wait for `agent_send` with `kind: question` and `waitForReply: true`. Kit waits for the matching answer within the remaining execution budget, leaving the final answer reserve intact. Declining the question ends the wait. The CLI never resends the question or restarts an exited process.

In the desktop app, an uncapped, standalone Kit conversation that finished after a question timed out watches for an answer for up to one hour while Klide stays open. If the conversation is idle and the same provider and model are still in use, Kit reports the answer in one additional model turn with tools disabled. A normal turn that already consumed the reply prevents a duplicate follow-up.

### Deadline

The deadline is `runTimeoutSecs` on the run request (the CLI's
`--timeout-secs`); nothing changes without it. The clock is native and
monotonic, started when the run loop starts, never read from the wire.

- **Every turn** gets a `Run deadline: N seconds remaining` line, appended as
  a `user` message and recorded as `ContextInjected`. It is never a rewrite of
  the system prompt, so each request still opens with the previous request's
  bytes (and native Ollama, which folds system turns into its leading prompt,
  keeps its KV cache). The CLI also states the total once in its frozen
  system prompt.
- **Commands** (foreground `run_command`, dynamic tools, post-edit and goal
  checks) are capped at the time left before the answer reserve.
- **The answer reserve** (`--finalization-reserve-secs`, default 60, at most
  half the budget): a one-time nudge, a `SteeringInjected` marker, and turns
  sent without tools. A call proposed after the reserve starts — including a
  later call in the same batch — is answered "Not executed" instead of run.
  Compaction, project hooks and parallel reads are skipped inside it. Sending
  a turn without tools changes the request's tool block, so that one request
  misses the provider's cache for the tools/system prefix (the same trade the
  existing last-turn-without-tools step makes); the message history is not
  rewritten.
- **The hard deadline** drops the pending model call, cancels the Run's work,
  kills its background shells and settles the Run as an error, code
  `run_deadline` — never a successful completion. A slow model call can still
  eat the reserve; the hard deadline is the final bound.

## Behaviour

- **Nobody to ask.** Every permission, diff or question the Run raises is
  answered immediately. Unavailable advisor requests return the native fallback marker; other requests are refused unless command approval was explicitly granted for a disposable container. Plan mode drops the Tools that
  pause, as the CI watch does. `--work` keeps edits (applied, no review) and
  drops connectors, `spawn_subagent`, and `run_command` unless
  `--allow-commands`.
- **Completion.** Native Work with `--allow-commands` requires `set_completion_contract`: required workspace artifacts and acceptance criteria quoted from the request. Register it before changing files, running commands, dispatching a child or making a connector write. File locations, minimum sizes, literal contents and unchanged-file hashes are checked by Rust. Command criteria run through the ordinary shell permissions and project hooks; neither a model's “passed” claim nor a successful file-write call is verification. Failure sends the frozen contract and evidence back for repair, with at most three completion attempts within the existing turn cap. Exhaustion exits `1`; only verified completion exits `0`. A result with a part only a person can judge, or for which no contract was accepted after every review, also exits `1`, as `completion_needs_review`: its changes are in place and the message says what to look at. Successful JSON `run_result` includes `completion.verified`, the contract and check evidence. The contract survives retries of the same task in the Transcript; it cannot be weakened or recapture an unchanged-file baseline after edits.
- **Check bounds.** Each model-authored acceptance command is limited to the smaller of the Run command timeout and 60 seconds; a verification round has a 120-second command budget. Commands must assert/exit nonzero on failure: printing `INVALID` with exit zero is not a failed assertion. `--check-command` supplies an operator-authored contract automatically, retains its configured timeout and is not executed twice at the same finish boundary. The ordinary post-edit check is unchanged. Contracts are agent-authored from the request: passing their registered checks does not certify requirements they failed to express. Read-only Plan answers and Delegate runtimes keep their existing completion behavior.
- **Images.** `read_image` reads workspace PNG/JPEG/GIF/WebP files (6 MB each, 12 MB per tool turn) into the model’s image input. Workspace and sensitive-file guards apply. Choose a vision-capable model; the tool does not add vision to text-only models. Images are recorded for transcript replay.
- **Hosting.** `RunHost::start_cli` — hosted like a Schedule, but the
  request's own command policy is kept (`--allow-commands` is the person's
  say-so on the command line).
- **Containment.** On macOS, unreviewed commands run in the Seatbelt
  sandbox as in the app. Linux has no sandbox yet; on a CI runner the VM is
  the boundary. `--help` says so.
- **Context.** A compact Rust system prompt (Kit, headless, its authority,
  nobody to ask) plus the Workspace's `AGENTS.md` / `CLAUDE.md` /
  `CONTEXT.md`, capped. The app's prompt is built in TypeScript
  (`system-prompt.ts`); moving it to Rust so both read one source is a
  follow-up.
- **Keys.** Exactly as the app resolves them: a `${VAR}` reference in
  `~/.klide/provider_refs.json` read from the Workspace's `.env` or the
  process environment, else the Keychain (macOS, only where Klide stored a
  key), else the Provider's own env var. In CI: set the variable.
- **No app state touched.** No conversation index, Schedule or Mission. Data
  dir is a temp dir unless `KLIDE_DATA_DIR` is set.

## Step 2 — Kit in your terminal

`klide` (or `klide run` with no task), at a terminal, opens Kit as a
conversation (`src-tauri/src/agent/kit_tui/`). Finder, the Dock, `open` and
`tauri dev` (its `TAURI_*` variables) still get the window; `klide app` asks
for the window from a terminal. `klide install-cli` puts `klide` on the PATH
(a two-line script in `~/.local/bin` that execs the app's binary). Design: the "Kit in the terminal" canvas
(Klide Dark; sage only for the prompt, spinner and selection).

- Same Harness as the app and one-shot `klide run` (`daemon::RunHost`). Every
  turn reuses one Run id, so the Harness replays the conversation from its own
  Transcript; the TUI keeps no history of its own.
- Fullscreen: Kit takes the terminal's alternate screen (a clean page; the
  shell comes back untouched on exit) and scrolls the conversation itself —
  mouse wheel, `PgUp`/`PgDn`, `ctrl-End` to the bottom. The mouse is Kit's, so
  select text with the terminal's modifier (⌥-drag in iTerm2 and Terminal,
  ⇧-drag in Ghostty and kitty) or `/copy`.
- `/model` opens a picker: Auto, every hosted Provider with a key, the local
  servers and your own endpoints, then that Provider's models (type to
  filter).
  Each Provider wears its mark in terminals that draw images (kitty and
  Ghostty through kitty graphics, iTerm2 and WezTerm through inline images;
  not inside tmux). `KLIDE_IMAGES=0` turns them off.
- **Work** (default): edits show as a diff and wait for *apply*, commands wait
  for *run*. **Plan**: reads and answers. `⇧⇥` or `/mode` switches.
- Keys: `⏎` send (queued while Kit works), `⇧⏎` / `⌥⏎` / `\⏎` / `ctrl-j`
  newline, `esc` stop, `↑↓` history, `ctrl-c` clear → stop → quit.
- Commands: `/mode`, `/model provider/model|auto`, `/resume`, `/copy`,
  `/clear`, `/exit`.
- Conversations are kept in `~/.klide/kit-sessions` (`--runs-dir` to move
  them). `/resume` lists this project's, by their first message; `klide -c`
  continues the latest.
- `@` opens a file picker (git's tracked and unignored files). A mentioned
  file is attached to the message (text, ≤100 KB, ≤8 files, inside the
  Workspace); the message itself shows as typed.
- Piped, `--format json` or a task given: unchanged step-1 behaviour.

### Terminal integration (OSC)

Kit writes standard escape sequences so terminals, multiplexers and wrappers
can follow it. A terminal that doesn't know one ignores it; `KLIDE_OSC=0`
turns them all off.

| Sequence | What | Read by |
|---|---|---|
| `OSC 0 ; Kit · <folder>` | window / tab title | every terminal |
| `OSC 9 ; 4 ; 3` / `OSC 9 ; 4 ; 0` | working / done progress | Windows Terminal, Ghostty, WezTerm, ConEmu (not sent to iTerm2) |
| `OSC 9 ; Kit: <text>` or `OSC 777 ; notify ; Kit ; <text>` | notification: done, stopped, waiting for an approval | iTerm2, WezTerm, Ghostty, Windows Terminal / foot, urxvt |
| `OSC 8 ;; file://host/path` | tool and edit paths are links | most modern terminals |
| `OSC 52 ; c ; <base64>` | `/copy` puts Kit's last answer on the clipboard | most modern terminals, tmux with `set-clipboard on` |

A wrapper that wants Kit's state can watch the progress sequence
(`9;4;3` working, `9;4;0` done). For structured events, use
`klide run --format json "<task>"` instead.

## Implementation slices

1. ✅ **Front door.** `main.rs`: `klide run` → `klide_lib::cli_run_main()`.
2. ✅ **Terminal sink.** Text and JSON; Ctrl-C → Stop.
3. ✅ **Unattended policy.** Request shaping + card refusals. Tests: unit
   (args, request, prompt) and end to end (`tests/cli_run.rs`: answer → 0;
   `--work` without `--allow-commands` never runs a command; missing key →
   3; usage → 2). Checked live on OpenRouter.
4. ✅ **Linux in CI.** A composite action `.github/actions/klide/` that
   downloads `klide-linux-x86_64` from the newest `host-<source>` release,
   checks its `.sha256`, keeps the first that answers `klide run --help`,
   installs the WebKitGTK runtime libraries it links against
   (`libwebkit2gtk-4.1-0 libgtk-3-0`; no display needed), and puts it on
   `PATH`. Workflows use it from `main`
   (`pierreprudh/KLIDE/.github/actions/klide@main`), never from a PR's tree.
5. ✅ **Switch the bots.** `klide-bot.yml` and `review.yml` call `klide run
   --model "$MODEL" --format json -` instead of `opencode run`; the answer
   is the run's last assistant message. Both `opencode.json` configs are
   gone. Done when klide-bot answers a PR comment with no OpenCode installed.

## Open questions

- **Binary weight in CI.** The Linux build links WebKitGTK even though `run`
  never opens a window. Fine for now (one apt step); a headless build without
  Tauri's GUI would be a plain binary and is worth it if the CLI becomes a
  product.
- **Model strings.** `KLIDE_BOT_MODEL` already uses the slash form, so no
  migration.
- **Delegates.** Should `klide run --agent claude-code` drive a Delegate
  headless too? Not for the bot (that would bring a third-party agent back).
  Later, if ever.
