<!-- Klide README: project pitch and status. -->
<p align="center">
  <img src=".github/assets/klide-banner.jpg" alt="Klide — a workspace for coding agents" width="100%" />
</p>

<h1 align="center">Your agents. Your models. One workspace.</h1>

<p align="center">
  <img src=".github/assets/klide-app-icon.png" alt="Klide app icon" width="96" />
</p>

<p align="center">
  A local-first coding workspace for macOS.<br />
  Run coding agents side by side, follow their work, and review every change.
</p>

<p align="center">
  <a href="https://github.com/pierreprudh/KLIDE/releases"><img src="https://img.shields.io/github/v/release/pierreprudh/KLIDE?style=flat&label=release&color=475569" alt="Latest release" /></a>
  <img src="https://img.shields.io/badge/macOS-Apple%20Silicon-475569?style=flat" alt="macOS — Apple Silicon" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-475569?style=flat" alt="MIT license" /></a>
</p>

<p align="center">
  <a href="#get-started"><strong>Get started</strong></a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#build-from-source">Build from source</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#features">Features</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#trust-and-architecture">Architecture</a>
</p>

<br />

## One workspace for every coding agent

Bring Claude Code, Codex, OpenCode, Hermes and other supported agents into one workspace alongside local models and hosted APIs. Keep your editor, terminals, conversations and change review together.

- **See the work.** Follow active runs, tool calls and terminal output. Mission Control brings waiting, blocked and reviewable work into view.
- **Choose what powers it.** Select an agent and a compatible model source independently: a local server, hosted API, self-hosted endpoint or supported subscription.
- **Review the result.** Inspect diffs and available validation, cost and transcript evidence before continuing.

Model compatibility and evidence coverage depend on the runtime. Unsupported combinations remain visible with a reason.

## Three ways to work

Klide opens on the surface that matches the task, and all three share the same runs, transcripts, conversations, and review state. The shared sidebar shows the current Workspace, New task, search, Git, Mission Control and Library. Its conversation list switches between **Sections** (Needs you, Pinned, then the rest) and **Agent**. Needs you includes waiting conversations from other Workspaces; the Workspace menu switches folders.

### Welcome — choose your space

On first launch, create a Personal or Work space, connect an agent, then open a folder or clone a repository. You can skip agent setup or open a folder immediately. GitHub sign-in uses GitHub CLI (`gh`). Choose a signed-in account to browse its repositories. The Git author you enter applies to commits and pull requests created through Git Review.

<img src=".github/assets/welcome.png" alt="Klide welcome screen: a framed pixel-art pagoda among autumn trees on the left; on the right the Klide logo, Choose your space, a Personal space with its GitHub picture, an Add space circle, and Settings with arrow keys at the foot" width="900" />

Choose a space to reopen its last project. **Edit a space** changes its project, GitHub account and default agent and model. A saved CLI login is activated on this Mac when you open the space. Klide refuses to replace an unsaved login or switch a live CLI session. Choosing **Current Mac login** follows the CLI’s active account. API keys remain shared across Klide. Spaces organize your projects and preferences and do not isolate processes or credentials.

### Focus — one task, one conversation

A single centered conversation on any agent: a local model, a hosted API, or a subscription CLI running headless, with no API key anywhere in Klide. Everything a run did before its answer folds to one line, a plan or a question opens as a card beside the conversation, an answer can draw a diagram in place, `⌘N` opens a second conversation beside the first, and the shared terminal docks under the canvas so a run keeps streaming while you shell.

<img src=".github/assets/focus.png" alt="Klide focus mode: the rail with conversations grouped by agent on the left, a centered start stage asking what to build with four recent conversations to continue, the Git island with recent commits in the corner, and the composer on OpenRouter with This Mac chosen as where it runs" width="900" />

Press **⌘F** to open the search bar and find text in the current conversation, including folded tool activity. Recorded reasoning is excluded unless you enable **Include reasoning** with the search bar’s reasoning switch. **Jump to latest** returns to live output.

### Workbench — the editor, with every agent on one canvas

The editor-first layout: explorer, tabs, Monaco, terminal, and AI panels. Anchor the panels, pick a fixed preset, build a grid, or float them freely over the editor — run a hosted model and the delegate CLIs side by side, each in its own live terminal, compare their answers, and keep the file you are reviewing open behind them.

<img src=".github/assets/free-mode.png" alt="Klide workbench in free mode: an OpenRouter conversation beside four delegate panels running Claude Code, two OpenCode sessions and Hermes as live terminals" width="900" />

### Integrated terminal protocols

Klide's integrated terminal receives [OSC 7501 program status](https://www.superlogical.com/rex/docs/build/program-status). Compatible interactive CLIs report when they are working, waiting for approval or input, done, or failed. Klide shows that status on the originating terminal tab and in Mission Control, including for background tabs.

On macOS and Linux, Klide also receives [OSC 7577 program resume](https://www.superlogical.com/rex/docs/build/program-resume) from Vibe 3.2.1 or later. Run Vibe in the integrated terminal, then use **Restore Vibe session** to reopen its exact session in the saved working directory after restarting Klide. Choose **Restore automatically when terminal opens** to opt in. Klide recreates the saved tabs when the terminal opens, starts the most recent session immediately, and starts the others when you select their tabs. Closing a tab deliberately discards its saved restore record.

Klide authenticates resume reports with a per-terminal token and launches the locally installed Vibe with the validated session ID.

## Why Klide

Coding agents work well in terminals, but their sessions, diffs, and evidence spread across separate tools. Klide keeps the real terminal experience and adds a shared operations layer around it.

| | |
|---|---|
| **Run real agents** | Use Claude Code, Codex, OpenCode, Oh My Pi, Hermes, Amp, Cursor, Factory, or a custom CLI inside persistent pseudoterminal (PTY) sessions, or as headless Focus turns |
| **Keep work visible** | See working, waiting, blocked, and completed runs across the workspace |
| **Review before trust** | Approve commands, inspect proposed edits, comment on diffs, and check validation evidence |
| **Any agent, any intelligence** | Keep Claude Code, Codex, OpenCode, or Hermes as the agent and choose what powers it: an API key, Ollama or MLX, a self-hosted endpoint, or a subscription such as Nous Portal |
| **Resume with context** | Reopen transcripts and keep useful lessons in Foundations, the project's reviewed memory |

## How work moves through Klide

**Foundations** is the project's memory. Agents propose lessons, decisions and
handoffs; you keep or skip each one in **Library → Foundations**. Kept notes
come back on their own in later conversations when they are relevant,
whichever agent you use.

```mermaid
flowchart LR
    Start[Start or resume] --> Run[Run and follow progress]
    Run --> Review[Review tools and changes]
    Review --> Check[Validate results]
    Check --> Next[Resume or hand off]
    Next --> Run
```

Klide has two modes in the composer, and one command above them:

| Mode | Agent access |
|---|---|
| `Plan` | Reads the workspace and proposes an approach |
| `Work` | Edits and runs commands — the default. The foot bar sets the policy: review every edit, auto-accept edits, or full auto |
| `/goal <objective>` | One Work turn with a finish line: a failed configured check returns to the model for bounded retries, then ends in error if still failing. Native runs with no changes, or runs with no configured check, can finish without a passing check; a missing check is recorded explicitly |

A model that cannot call tools collapses to a tool-less chat. `Tab` toggles the mode.

## Work beyond one conversation

- **Library** brings Foundations and Skills into one window. Review proposed lessons before keeping them.
- **Mission Control → Scheduled** manages one-off and repeating local Runs, with history, Run now, pause/resume and Open Run. On macOS, a login service can keep them running after Klide closes while the Mac is awake and the user logged in. Approvals wait for you to reopen the app; uncertain dispatches require explicit retry. Remote scheduling remains unavailable. See [Scheduled Runs](docs/SCHEDULED_RUNS.md).
- **Settings → Machines** configures SSH machines and their existing checkouts. **Where it runs** above the Focus start composer chooses this Mac or a configured machine. The current Remote path runs Claude Code's terminal in tmux over SSH and reconnects to that session; it does not yet provide Klide-native Remote Runs, routed models, Missions or integrated Remote diff retrieval. See [Remote machines](docs/REMOTE_MACHINES.md#built-first-the-picker-on-tmux-2026-11-09).
- **Design mode** (`⌘⇧D`, with a conversation open) puts a local web app's dev server on a canvas. Select elements to preview changes, pin comments, then send the review back to that conversation as a Work turn. Preview changes do not edit source files. See [Design mode](docs/DESIGN_MODE.md).
- **Workers** run the project's `.klide/worktree.json` setup recipe before starting. Its `checkCommand` supplies the worker's validation command, falling back to Settings' test-after-edit command. The dispatch row shows setup/validation evidence and offers Merge or Discard; API workers queue beyond 15 active workers, while Delegate CLI workers have no such cap.

## Features

| Area | Included |
|---|---|
| **Agent operations** | Mission Control, shared run lifecycle, attention queue, transcripts, session resume, cross-agent handoff, sub-agent visibility |
| **Any agent, any intelligence** | One nested selector — API, Local, Self-hosted, Subscription — for Claude Code, Codex, OpenCode, and Hermes. Keys stay in the process host and the CLI only ever sees a temporary loopback credential. Claude Code and Codex reach other wires through Klide's Messages and Responses adapters, OpenCode through its native provider config, Hermes through its own backends; reasoning effort follows the routed model. Pairs without an adapter yet (Oh My Pi, Amp, Cursor, Factory; one subscription CLI powering another) stay visible and say so |
| **Agent coordination** | One Rust-owned journal: runs address each other by a stable id, delegate CLIs join through an embedded MCP server, each Delegate session proves itself with its own secret, and another agent's words arrive in one fenced delivery, reviewed before they reach a conversation |
| **Connectors** | The MCP servers you already configured in Claude Code, Codex, or OpenCode, local or remote; the assistant calls them in Plan and Work (remote tools gated per tool; server read-only claims are advisory), and GitHub connects in one click as the pinned account |
| **Side questions** | `/btw <question>` opens a saved, read-only conversation beside the main agent with a bounded snapshot of its public context. Uses native models with enforced read-only tools; its Stop affects only the side conversation, and closing the panel hides it |
| **Background work** | Background shells a Run can read, stop, or be woken by; GitHub CI observer cards that follow a pinned run and open its PR in Git Review. On macOS, eligible standalone subscription conversations use the local daemon and can continue after the app quits; API runs, Mission attempts and nested workers remain app-hosted. Claude Code quit/relaunch and approval recovery were verified on 2026-11-01; Pierre confirmed the updated-build quit/reopen → Stop test passed on 2026-11-02, with no marked command process remaining. Other CLIs remain unverified; see [background conversation scope](docs/BACKGROUND_CONVERSATIONS.md) |
| **Workers** | `spawn_subagent` hands a task to a Delegate CLI as an approved, isolated Run of its own, watched live from the parent conversation or dispatched in the background with its report delivered when it settles |
| **Documents** | Native workbook tools that create and revise a recalculated `.xlsx` through the normal review path, plus a built-in sheet surface for `.xlsx` and `.sheet.json` |
| **Review and evidence** | Diff comments sent to agents, command approval, per-mode tool toggles enforced at dispatch, checkpoints, validation status, files touched, tokens, cost, and stop reasons |
| **Parallel work** | Git worktrees, worktree setup recipes, agent races on the same task, evidence comparison, and merge controls |
| **Editor and shell** | Monaco editor with eight themes, file explorer, tabs, search, command palette, Git review, commit graph, and persistent PTY terminals |
| **Workspace surfaces** | Welcome, Focus, and the Workbench with anchored, free-floating, fixed-preset, and freeform-grid layouts |
| **Models** | Ollama, MLX, llama.cpp, Llama app, LM Studio, Anthropic, OpenAI, Mistral, xAI, DeepSeek, OpenRouter, OpenAI-compatible endpoints, about forty more behind the opencodex gateway, and `auto`, which picks a rung from the task shape and each keyed provider's ladder, resolved once in Rust at run start with the reasoning recorded on the run |
| **Delegate CLIs** | Claude Code, Codex, and OpenCode (1 and 2) in persistent PTYs or as streaming Focus turns, with imported history, structured tool events, per-session MCP wiring, and account switching; Oh My Pi with imported history, streaming Focus turns but no MCP wiring yet; Hermes with ACP streaming Focus turns, observed tool activity, permission prompts, session continuity, and session-specific MCP (explicit reasoning effort retains the CLI path); Amp, Cursor, Factory, and custom CLIs in terminal sessions, Mission dispatch, and plain-text Focus turns; each CLI's own `/` commands in the composer, reasoning effort, `/config` drawn as a settings card, version and updater per CLI, and per-login usage in the account menu |
| **Sight** | A model without image support borrows another model's eyes: a dropped photo is described by a vision model, local-first, with the description and its attribution kept in the conversation |
| **Project context** | `AGENTS.md`, `CLAUDE.md`, file mentions, image and document attachments, skills, dynamic tools, search over previous conversations, native recall over reviewed Project Memory with provenance, lessons proposed for review after meaningful work, and `html` / `svg` visuals drawn in the answer |
| **From other apps** | `klide://` links open a pre-filled conversation, a file at a line, a project, or resume a CLI session; Ask Kit in the macOS Services menu sends selected text to a new conversation; a `/klide` skill lets Claude Code, Codex, OpenCode, or Oh My Pi hand its own session to Klide, and Kit can open one of theirs |
| **Project hooks** | Approved `.klide/hooks.json` commands before/after matching tool calls and when a top-level Run settles; changed configuration asks again, including under full auto. See [Project Hooks](docs/HARNESS_CONTRACT.md#project-hooks) |
| **Local security** | Workspace-rooted file tools, operating-system keychain storage, command approvals and allowlists; optional macOS containment for unreviewed native shell commands, enabled by default, with external network access off by default. Delegate CLI and terminal policies remain separate |

OpenCode 2 is supported alongside V1, with native streaming, session resume,
slash commands, status callbacks and Mission Control history. Klide uses a
private V2 server to preserve each Run's MCP identity and recovers a dropped
stream from the durable transcript. V2 credentials stay managed by OpenCode;
Klide's file-snapshot account switcher remains V1-only. See the
[OpenCode delegate notes](docs/OPENCODE_DELEGATE.md) for details and the local
smoke test.

## Get started

Klide currently targets macOS. Apple Silicon is the primary development platform.

### Download the ad-hoc signed Apple Silicon build

Download the newest `.app.zip` attached to a release on [GitHub Releases](https://github.com/pierreprudh/KLIDE/releases), unzip it, and move `Klide.app` to Applications. Not every patch release ships a bundle — take the most recent release that has one.

This build is ad-hoc signed and is not Apple-notarized, and Klide is distributed through GitHub Releases only — there is no App Store listing and no notarization ticket. A file your browser downloads carries a quarantine flag, so on first launch macOS blocks it: *"Klide.app cannot be opened because Apple cannot check it for malicious software."*

Two ways past it. Open **System Settings › Privacy & Security**, scroll to Security, and click **Open Anyway** next to the blocked app — on macOS 15 and later this is the supported route, since Control-click › Open no longer bypasses the check. Or clear the flag yourself before launching:

```bash
xattr -dr com.apple.quarantine /Applications/Klide.app
```

Only do this for builds published from this repository. Notarization — which removes the prompt entirely — is deliberately deferred while distribution stays GitHub-only; see `TODO.md`.

### Prerequisites

- [Node.js](https://nodejs.org) 20 or later
- [Rust](https://rustup.rs) stable
- Optional: [Ollama](https://ollama.com) or [`mlx-lm`](https://github.com/ml-explore/mlx-lm) for local inference

### Build from source

Clone the repository and start the Tauri development build:

```bash
git clone https://github.com/pierreprudh/KLIDE.git
cd KLIDE
npm install
npm run tauri dev
```

The first Rust build takes about three to five minutes. Later builds reuse the compiled dependencies.

Once Klide opens:

1. Choose your space on Welcome — it reopens your last project, or asks for a folder the first time
2. In Focus, or in the Workbench's AI panel, pick an agent in the composer: a local model, a hosted API, or an installed CLI
3. Press `Tab` in the composer to switch between `Work` and `Plan`
4. Open Mission Control from the rail to follow active and completed work

`⌘P` jumps to a file, `⌘⇧P` opens the command palette, and `⌘/` shows the full shortcut cheatsheet.

One task, end to end:

1. Open a folder and select `Ollama` in the composer's agent selector
2. Leave the composer's `+` menu on `Work` — the default — or press `Tab` to reach `Plan`
3. Describe the change and press `↵`
4. The note under the composer reads `reviewing edits`: `Validate` applies the edit, `Cancel` drops it, `Request changes` sends your note back to the agent, and `⤢` opens the changes in the editor
5. Press `⌘⇧G` to see the applied edit in `Git Review`, or open `Mission Control` to follow the run

## Use the Klide model

[`pierreprudh/klide-8b`](https://ollama.com/pierreprudh/klide-8b) is a Low-Rank Adaptation (LoRA) fine-tune of LFM2.5-8B-A1B. It is trained for Klide's tool and edit contract.

```bash
ollama pull pierreprudh/klide-8b
```

The model appears in Klide's Ollama picker after the download finishes.

## Local inference

### Providers

| Provider | Setup | Endpoint | Managed by |
| --- | --- | --- | --- |
| Ollama | Install Ollama; select a downloaded model in Klide | `localhost:11434` | Klide can start and stop the server |
| MLX-LM 0.31.3¹ | Install `mlx-lm`; start from Settings → Local AI | `localhost:8080` | Klide can start and stop the server |
| llama.cpp | Choose a model in Settings → Local AI; install and start in one action | `localhost:8081` | Klide |
| [Llama app](https://llama.app) | **Llama → Llama app → Get Llama** in Settings → Local AI; choose a model in Llama, then select it in Klide | `localhost:9931/v1` | Llama app; Klide discovers its models |
| LM Studio | Start its local server; select LM Studio in Klide | `localhost:1234/v1` | LM Studio |

Llama app discovers the shared GGUF cache. Set its model context to at least **16k**
for Klide’s tool prompts; its automatic 4k choice for the tested 3B model was too small.
Klide-managed llama.cpp starts with 16k context.
See the [live setup and tool smoke test](scripts/local-inference/results/SMOKE.md)
for verified behavior and the tested small model’s limitations.

Settings → Local AI groups both llama.cpp setups under **Llama**, with a **Klide / Llama app**
switch. It remembers the selection and shows only that Llama setup in the AI and Focus provider selectors.
Switching the setup does not start or stop a server or change existing conversations.

Hermes (`hermes`), Amp (`amp`), Cursor (`cursor-agent`), and Factory (`droid`)
also appear in Settings → Subscription and the agent pickers; an installed CLI
sorts first and a missing one is dimmed. Install and configure each CLI with its
own setup flow. All four support interactive terminal sessions and one-shot
Mission dispatch. Hermes Focus turns use ACP for streamed answers, observed tools,
permission prompts, session continuity, and session-specific MCP. Explicit
reasoning-effort selections retain the plain-text CLI path; imported CLI history
and account switching remain unsupported. Amp, Cursor, and Factory retain
plain-text Focus turns; Amp manages model selection itself. Hermes, like Claude Code, Codex, and
OpenCode, can run on any intelligence source Klide knows — see the feature table
— and Settings → Subscription → Hermes API setup holds its configured default.
DeepSeek is a native API provider using `DEEPSEEK_API_KEY`. Official setup links
and logo sources are listed in [Provider resources](docs/PROVIDER_RESOURCES.md).

### Connection flow

```mermaid
flowchart LR
    UI[Klide chat and Focus] --> Adapter[Klide provider adapters]
    Adapter --> Ollama[Ollama API]
    Adapter --> OpenAI[OpenAI-compatible API]
    OpenAI --> MLX[MLX]
    OpenAI --> CPP[llama.cpp]
    OpenAI --> Llama[Llama app]
    OpenAI --> Studio[LM Studio]
```

Choose the provider in Klide, then choose a model available through that server.

### llama.cpp models

| Model | Quantization | Download | Estimated memory at 16k context |
| --- | --- | ---: | ---: |
| [Klide 8B](https://ollama.com/pierreprudh/klide-8b) | Q8_0 | 9.01 GB | 12.5 GB |
| [Qwen3 8B](https://huggingface.co/Qwen/Qwen3-8B-GGUF) | Q4_K_M | 5 GB | 8 GB |
| [Llama 3.2 3B](https://huggingface.co/bartowski/Llama-3.2-3B-Instruct-GGUF) | Q4_K_M | 2.02 GB | 4 GB |
| [Ministral 3 3B](https://huggingface.co/mistralai/Ministral-3-3B-Instruct-2512-GGUF) | Q4_K_M | 2.15 GB | 4.5 GB |

Klide detects the chip, RAM and CPU cores to recommend a model, favouring smaller
models on CPU. Memory figures estimate fit, not speed; other apps reduce available memory.

| Setup detail | Behavior |
| --- | --- |
| Installation | Download only llama.cpp, or install and start the selected model in one action; no Homebrew or administrator password needed |
| Runtime | Official release with verified checksum in `~/.klide/runtimes/llamacpp`; an existing `llama-server` on PATH is reused |
| Models | Cached after download; Klide's Q8 GGUF comes from its Ollama registry layer with a pinned SHA-256 check |
| Selection | Saved in `~/.klide/llamacpp.json`, shared by chat and Focus; stop before changing models |
| Server ownership | Stop terminates Klide-launched servers; external servers must be stopped externally |
| Platforms | Automatic runtime installation supports macOS; other platforms need an installed `llama-server` |

### Provider benchmark

**No clear performance advantage from switching engines was demonstrated.**

| Measurement setup | Value |
| --- | --- |
| Date and machine | 2026-10-06; Apple M5, 16 GB RAM, Metal |
| Model | Identical Klide 8.5B Q8_0 GGUF |
| Settings | Context 8,192; output cap 256; temperature 0; seed 42; thinking disabled |
| Method | Median of three post-warmup trials through Klide's streaming adapters; one engine loaded at a time; loading excluded |

| Task | Ollama 0.35.1 | llama.cpp 8950 | MLX-LM 0.31.3¹ | Result |
| --- | ---: | ---: | --- | --- |
| Requested `read_file` call | 282 ms | 299 ms | 2,477 ms | Ollama/llama.cpp: 3/3 structured calls; MLX: correct call as text, 0/3 structured calls |
| Short explanation | 338 ms | 323 ms | 5,387 ms | Ollama/llama.cpp: unwanted tool call; MLX: reasoning only at token cap |
| Long project summary | 289 ms | 271 ms | 5,947 ms | Ollama/llama.cpp: unwanted tool call; MLX: reasoning only at token cap |

¹ MLX used **LFM2.5-8B-A1B MLX 8-bit + the local Klide checkpoint 1400 LoRA**,
not the merged Q8_0 GGUF. It emitted reasoning despite the thinking-disable request.
These are observed request timings, **not a controlled three-engine speed ranking**.
All MLX trials completed without HTTP errors; plain-text tasks produced no final
answer within 256 tokens. The tool task emitted the correct pythonic call as text,
not a structured `toolCalls` entry. This test does not establish full-harness tool failure.
MLX had no enforced 8k context cap; the largest prompt used 2,859 tokens.
The benchmark requested streamed usage for accounting; normal Klide MLX settings leave it off.

| Interpretation | Limit |
| --- | --- |
| Tool latency | llama.cpp was about 6% slower in this small sample; insufficient to rank engines generally |
| Failed text tasks | Timings do not represent useful text generation; model/prompt behavior needs investigation |
| Tool parsing without supplied tools | llama.cpp exposed tool syntax as text; Ollama parsed it as a tool call |
| Scope | Adapter benchmark; no full coding-agent workflow or workspace tool execution |
| Comparability | Repeated prompts benefit from caching; tool templates yield different token counts; results depend on hardware and settings |
| MLX comparison | Measured with cached LFM2.5-8B-A1B MLX 8-bit weights plus local Klide checkpoint 1400; published GGUF equivalence unverified |
| Other unmeasured providers | LM Studio and Llama app |

| Evidence | Link |
| --- | --- |
| Full report | [Method and limitations](scripts/local-inference/results/REPORT.md) |
| Raw trials | [Ollama](scripts/local-inference/results/ollama.json) · [llama.cpp](scripts/local-inference/results/llamacpp.json) · [MLX](scripts/local-inference/results/mlx.json) |
| Reproduction | [Commands and prerequisites](scripts/local-inference/README.md) |

### Context-saving benchmark

Does keeping bulk reads out of context help, and on which models? Three arms
on the native Harness, read-only tasks graded on the exact answer: plain read
Tools (**off**), plus the `read_many` form (**batch**: which files, what to
pick, what to keep, how to total — Klide parses and adds), or plus Code Mode
(**script**: a QuickJS program). Scaling tasks sum or audit 25–100 files; one
file outside the listed index is a decoy.

| Model (2026-11-16) | off | batch | script |
| --- | ---: | ---: | ---: |
| DeepSeek V4.1 Flash, 5 repeats, $0.46 | 10/15 | 14/15, cost −40%, time −51% | 15/15, cost −46%, time −36% |
| qwen3.5:9b (Ollama), 3 repeats | 3/9 | 3/9, input −79%, time −71% | 2/9, time +23% |
| lfm3:1.7b (Ollama), 2 repeats | 0/5 | 0/6 | not run |

Scaling-task passes; savings are medians against off. A strong model gains
from both; a 9B model writes broken scripts but handles the form; a 1.7B
model fails multi-file work either way. So Code Mode stays off by default and
is never offered to local models, and `read_many` is the middle rung — an
extra Tool beside the plain reads, never instead of them. It is still a
prototype (`KLIDE_READ_MANY=1`).

| Evidence | Link |
| --- | --- |
| Results and limits | [CONTEXT_RUNGS_RESULTS.md](scripts/harness-bench/CONTEXT_RUNGS_RESULTS.md) |
| Raw trials | [context-rungs-2026-11-16-data.json](scripts/harness-bench/context-rungs-2026-11-16-data.json) |
| Driver | [code_mode.py](scripts/harness-bench/code_mode.py) |

## Trust and architecture

Opening a Workspace now asks for activation consent before its Git inspection
and project integrations mount. The choice is remembered for that exact path
in this app's local storage. External links use the same gate before switching
projects or resuming a CLI session. This is an activation gate, not a read-only
restricted browsing mode or a backend security boundary for every execution
entry point. Existing schedules and explicitly started integrations retain their
own policies.

Discovered connectors import disabled. Enabling one can start its configured
command or contact its server. Each remote tool then asks on first use unless
already approved for this Run or Workspace, including tools advertised as
read-only. MCP HTTP requests do not follow redirects with configured headers.


Klide separates the interface from the durable execution layer:

| Layer | Responsibility |
|---|---|
| **React and TypeScript** | Editor, panels, review surfaces, layouts, and run projections |
| **Tauri and Rust** | Agent harness, provider streaming, tools, permissions, PTYs, Git, keychain, and filesystem access |
| **JSON Lines (JSONL) transcripts** | Append-only run events used by Mission Control, validation, memory, and replay |
| **SQLite conversation index** | The conversation list and its message snapshots, under app data, with no count cap; migrated automatically from earlier builds |

The Rust harness checks capabilities when it advertises tools and again before execution. Review policy, previous approvals and command allowlists govern when a native Run asks before editing or running commands. Full auto also covers web reads; connector writes, worker dispatches and peer messages retain their own gates.

On macOS, **Settings → AI → Execution → Sandbox unreviewed commands** is on by default. Native commands admitted by full auto or wildcard project rules are contained: writes are limited to the Workspace, repository Git directory, temporary folders and designated tool caches, with additional protected paths. Network beyond loopback is off unless enabled separately. A command approved explicitly, for the Run, or by an exact project rule runs without that containment. A contained command can request `unsandboxed: true`, which requires approval when containment would otherwise apply. Linux and Windows do not implement this backend; Delegate CLIs and terminal sessions use their own execution policies.

Containment blocks named credential stores and common root `.env` files, but leaves other file reads and loopback reachable; it is not a general secret-isolation boundary. Credential-path command checks are best-effort scans, and outside-Workspace path warnings remain advisory for shell commands. Project hooks require approval of their configuration and run contained when containment is enabled on macOS. See the [Harness contract](docs/HARNESS_CONTRACT.md#command-containment) for exact scope and [open safety follow-ups](TODO.md#safety-review-follow-ups--2026-11-10).

Read the [Harness contract](./docs/HARNESS_CONTRACT.md) for the trust model and [Harness schema](./docs/KLIDE_HARNESS_SCHEMA.md) for the tool interface.
The [Memory Engine](./docs/MEMORY_ENGINE.md) and [Project Memory schema](./docs/KLIDE_MEMORY_SCHEMA.md) describe Klide's local learning layer and its authenticated MCP search/read boundary for supported Delegates.
The [Conversation store](./docs/CONVERSATION_STORE.md) records how the conversation index moved from localStorage to SQLite, how earlier history migrates, and what happens when a row cannot be read.
The [Agent Coordination architecture](./docs/AGENT_COORDINATION.md) and [coordination schemas](./docs/KLIDE_COORDINATION_SCHEMA.md) define stable Run addressing, durable envelopes, replay, and the shared adapter boundary for native agents and Delegates.

## Project status

Klide is under active development. The recorded 2026-10-26 baseline passed 1,753 frontend tests, the production build/bundle-split check, and the Rust suite outside the sandbox. Earlier v0.5 records cover PTY integration and release-bundle boot verification; these are dated results, not a fresh check of every change. Automated checks do not replace the live acceptance work below. Ad-hoc signed Apple Silicon bundles and source builds are available now. Distribution is GitHub Releases only and the bundle is ad-hoc signed; notarization is deferred by choice, so first launch needs the Open Anyway step above.

The latest recorded release is **0.9.0** (2026-12-20). See [the changelog](CHANGELOG.md) for what each cut contains.

Recent cuts, each under the name it shipped with:

- **0.9.0 — Kit in the terminal, agents that move, memory that tidies itself** (2026-12-20) — Kit as a TUI from `klide run`; Claude Code, Vibe, Codex and OpenCode carry their own session across machine moves, and an agent can request a move; the workspace feed; Foundations as simpler project memory with Tidy up and Make it a rule; run spending caps and outcomes; servers prepared from a root password, kept private on Tailscale, with their own scheduled-run clock and a Claude Code sandbox; Night shift scans; the phone companion as a preview.
- **0.8.1 — Steadier machines, Claude Code that waits well** (2026-12-10) — Claude Code background tasks wait in the tray with Send now, Full auto for Claude Code, readable notifications, closable and draggable Workspace tabs, a per-connector audience, Kit sub-agents in the tray, a lean prompt for frontier models, and one module each for where a conversation runs and whether a machine is ready.
- **0.8.0 — Workspace, Night shift, Machines that move** (2026-12-08) — every open project across the top in the Workspace style, in Focus and the workbench; klide-bot's night shift (PRs from a Remote machine, a morning recap, merge and fix on command, never a merge on its own); conversations that move to a machine and back with their files and history, a visible fallback to This Mac, keys synced in memory only; Missions that run every ready task at once; Antigravity as the eleventh Delegate; completion checks only where an edit needs them; security and performance fixes.
- **0.7.2 — klide run, Connectors everywhere, native permissions** (2026-11-25) — `klide run`, Klide's own agent as a one-shot CLI (and @klide-bot answering in GitHub on it); your Klide connectors in Claude Code, Codex, OpenCode, Copilot and Hermes without a token leaving the app; each agent's native permission modes in Focus; Watch CI cards that follow a failure to its end; per-repository Remote setup; a stable app identity for local builds; security and performance fixes.
- **0.7.1 — Vibe, Connectors, Watch CI** (2026-11-21) — Mistral's Vibe CLI as the tenth Delegate (sign-in, accounts, usage, background chats); a Connectors grid of popular MCP servers with OAuth sign-in and a composer + menu; Watch CI turns a failing check on your PR into a read-only diagnosis and a one-click Fix it worktree; guided machine setup with live progress.
- **0.7.0 — Remote Machines, Safety, Workers** (2026-11-18) — native Remote conversations over SSH with Tailscale discovery and host install on Linux, macOS and Windows; the macOS command sandbox, approved project hooks and restricted untrusted folders; worker setup, validation, Merge / Discard and a 15-worker queue; Delegate sub-agent trays; the calmer sidebar, Library and Scheduled; Design mode; sixteen more hosted APIs; Git Review on cards
- **0.6.11 — Any Intelligence, Caching, Copilot** (2026-10-26) — Claude Code, Codex, and OpenCode on Klide's API keys, local and self-hosted endpoints, and Nous Portal without changing the agent; prompt caching end to end and Rust-owned compaction for every Run; GitHub Copilot as a CLI agent; background workers; Auto routing rungs; conversations in SQLite; dropped PDFs read; `/btw` side questions
- **0.6.10** (2026-10-13) — Amp, Cursor, Factory, and Hermes as CLI providers with official marks; Hermes on any API, local, or self-hosted source; harness/model independence recorded as a product principle
- **0.6.9 — OpenCode 2** (2026-10-12) — native answer and reasoning streaming, durable recovery, session resume, native commands, complete model discovery, provider commands first in the `/` menu
- **0.6.8** (2026-10-07) — Sight, so a model without image support borrows another model's eyes; app and background runs share admission and crash recovery; the Memory inbox; Mistral metadata; agent commands in the login shell's environment; the Welcome film
- **0.6.7** (2026-10-06) — managed llama.cpp at 16k context, Llama app as a local provider, the local inference benchmark below
- **0.6.6** (2026-10-05) — a failed `/goal` check ends the run in error; Project Memory proposes evidence-backed lessons for review
- **Since v0.6.5** — GitHub observer cards, Claude Code effort, connectors the assistant can call with one-click GitHub, each CLI's own `/` commands, `klide://` links and Ask Kit, subscription conversations that keep running after the app quits, OpenCode turns that stream, usage per CLI in the account menu, the Cerulean theme, Tools per mode enforced at dispatch, and CLI sessions both ways: `klide://resume` and the `/klide` skill hand a Claude Code, Codex, OpenCode, or Oh My Pi session to Klide, and `list_cli_sessions` / `open_cli_session` let Kit open one

Underneath, the September architecture review landed as nine merged pull requests: **one Gate subject** every permission check reads, **a Run lease** that releases everything it holds however the loop ends, **one fenced delivery** for everything the operator did not type, **a per-session bridge secret** for Delegate CLIs, and the rest of the seams Mission Control, the Harness, and the Delegates now share.

v0.6.4 — Workers, Connectors, Visuals (2026-09-20) let a Harness Run hand a task to another CLI agent as a worker — a dispatch the operator approves, an isolated worktree, a Run of its own — connected Klide to the MCP servers already configured in the tools you use, and let an answer draw a picture in the conversation. v0.6.3 — Coordination and Documents let Runs address each other through one Rust-owned journal, with every agent's words reviewed before they reach a conversation, and let a run write a real `.xlsx` that Klide recalculates and opens. v0.6.2 — Memory, Routing, Recovery gave the agent native recall over reviewed Project Memory, resolved the `auto` model choice once in Rust at run start, and made a run near the turn cap finish instead of erroring. v0.6.1 — Subscriptions and Reach let Focus use every provider Klide supports, ran delegate CLIs there on their own subscription, and added around forty upstreams behind the opencodex gateway.

The v0.6 orchestration milestone itself — Missions as outcomes, budget and capacity in the dispatch path, capability routing, automatic validation contracts — is still open, so treat those surfaces as unfinished.

Current priorities:

- Consolidate local launch readiness and remaining provider/runtime acceptance. The 2026-11-01 worktree flow passed with DeepSeek Flash through OpenRouter; Claude Code quit/relaunch recovery and individual worker Cancel also have dated acceptance records in [TODO](TODO.md#current-priority--clean-up-local-workflows-before-vps).
- Extend the SSH/tmux path into a Klide-native Remote Run with streamed events, stop/reattach, Remote files/diffs and validation evidence. The Linux headless-host spike has a dated record; it is not the desktop transport yet.
- Address the [safety review follow-ups](TODO.md#safety-review-follow-ups--2026-11-10), including Workspace trust, secret reads and connector trust.
- Keep spreadsheet/race acceptance and the remaining compaction/cache/Auto desktop checks open. Notarization is deferred; Windows and Linux still need real app builds and smoke checks.
- Keep phone control, machine transfer, Remote scheduling and broader Mission orchestration as future work. Local persistent scheduling is already implemented.

Recorded desktop checks are scoped to their named providers and scenarios, not universal acceptance. Scheduled service fixtures cover persistence, approval/reconnect and restart without replay; they do not establish all real providers. The [acceptance evidence audit](TODO.md#acceptance-evidence-audit--2026-10-28) and later entries in TODO retain the sources and remaining checks. No live desktop verification was performed for this documentation refresh.

See the [changelog](./CHANGELOG.md) for shipped milestones.

## Development

### Keep macOS permissions across local rebuilds

On your development Mac, install a reusable local signing identity once:

```bash
npm run macos:setup-signing
npm run tauri build
```

Setup stores the private key in your login Keychain and trusts its certificate
for code signing only. macOS may ask you to authenticate. Subsequent
`npm run tauri build`, `npm run tauri bundle`, and `npm run tauri dev` automatically reuse
that identity on this Mac. Keep the certificate: replacing it changes the
app's identity and can bring back permission prompts. Expect one more Documents
and Keychain authorization when switching from an ad-hoc build.

In `tauri dev`, Cargo signs the executable before each launch, including Rust
hot reloads, using the same identity as the installed app. Frontend hot reload
works as usual. Use the npm command; invoking `npx tauri` bypasses this wrapper.
CI and explicit `APPLE_SIGNING_IDENTITY` or
`APPLE_CERTIFICATE` settings retain their own signing configuration. Use
`KLIDE_DISTRIBUTION=1` to disable the local fallback for distribution builds.
The local certificate does not provide Developer ID signing or notarization.
See [Apple's code identity explanation](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements/).

Verify development signing across two real Cargo rebuilds with
`node --test scripts/macos-dev-signing-checks.mjs` on a Mac with the certificate
installed. The check uses an isolated Rust fixture and leaves running Klide
sessions alone.

Run the relevant checks before submitting a change:

```bash
npm test
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
```

The frontend lives in `src/`. The Rust backend lives in `src-tauri/`.

For release acceptance and the deferred remote-machine session, use the
[next release checklist](docs/RELEASE_CHECKLIST.md).

## Contributing

Issues and pull requests are welcome. Keep changes focused, preserve the workspace trust boundary, and include validation for changed behavior.

## Acknowledgments

Klide is built with [Tauri](https://v2.tauri.app), [Monaco](https://microsoft.github.io/monaco-editor/), and [xterm.js](https://xtermjs.org). Its product influences include Ara, Cursor, Cline, Linear, and the open coding-agent ecosystem.

## License

Klide is available under the [MIT License](./LICENSE).
