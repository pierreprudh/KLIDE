<p align="center">
  <img src=".github/assets/klide-banner.jpg" width="100%" alt="Klide" />
</p>

<p align="center">
  <br />
  <img src=".github/assets/klide-app-icon.png" width="128" alt="Klide app icon" />
</p>

<h3 align="center">One workspace for your coding agents.</h3>

<p align="center">
  Run Claude Code, Codex, OpenCode, Vibe, Hermes and Kit, the Klide agent, side by side on your Mac.<br />
  See which one needs you, review the changes, and merge.
</p>

<p align="center">
  <a href="https://github.com/pierreprudh/KLIDE/releases"><strong>Download for Apple Silicon</strong></a>
</p>

<p align="center">
  <a href="#get-started">Get started</a>
  &nbsp;&nbsp;&nbsp;&nbsp;&nbsp; <a href="#kit-in-your-terminal">Kit in your terminal</a>
  &nbsp;&nbsp;&nbsp;&nbsp;&nbsp; <a href="CHANGELOG.md">What’s new</a>
  <br /><br />
</p>

<img src=".github/assets/workspace.png" width="100%" alt="Klide Workspace with open projects and conversation tabs, a project sidebar and recent Git commits" />

**Workspace** keeps your open repos and conversations in tabs. Group sessions by project to see what’s running across checkouts, or by agent to find the thread you started in a CLI.

## Two ways to run an agent

**Use Kit, the Klide agent.** Choose Kit in the app or start it with [`klide run`](#kit-in-your-terminal) in your repo. Both use Klide’s own tools and permission system. You can work interactively, pass a single task or pipe in a prompt from a script.

**Use your favorite CLI.** Sign in with your existing account. For supported subscriptions, the CLI handles authentication so you can work without adding a separate API key to Klide.

| Agent | Executable | Agent | Executable |
| --- | --- | --- | --- |
| Claude Code | `claude` | Codex | `codex` |
| Hermes | `hermes` | Antigravity | `agy` |
| OpenCode 2 | `opencode` | Vibe | `vibe` |
| GitHub Copilot | `copilot` | Cursor | `cursor-agent` |
| Amp | `amp` | Factory | `droid` |
| Oh My Pi | `omp` | Custom CLI | Your command |

**Keep the agent, change the model.** For example, run OpenCode against a local Ollama model, then switch to a hosted API. Claude Code, Codex, OpenCode and Hermes each support different model sources. The picker explains unavailable combinations.

<p align="center">
  <img src=".github/assets/model-picker.png" width="466" alt="OpenCode model picker showing local providers including Ollama, MLX, llama.cpp, LM Studio and Llama app" />
</p>

## Get started

Download the Apple Silicon build from [GitHub Releases](https://github.com/pierreprudh/KLIDE/releases). Open the disk image or unzip the app, then drag **Klide.app** to **Applications**.

> **First launch on macOS** — The build is ad-hoc signed and isn’t Apple-notarized. If macOS blocks it, verify that you downloaded it from this repository before choosing **System Settings → Privacy & Security → Open Anyway**.

<img src=".github/assets/welcome.webp" width="100%" alt="Klide’s Welcome window with a photograph of star trails beside Choose your space, a Personal space and Add space" />

1. Create a **Personal** or **Work** space. Open a local folder or clone a repository.
2. Pick an agent in **Focus**. Sign in to a supported coding CLI, or choose **Kit** with a hosted API or [local model](#local-inference).
3. Switch to **Plan** in the composer and try this on a project you know.

   > Trace the retry path for a timed-out request. If the server commits the write before the connection drops, can a retry duplicate it? Point me to the code and the closest regression test.

4. Switch to **Work** and ask for a failing test that reproduces the race. Review approval requests, then open **Git Review** with `⌘⇧G` to inspect the diff.

**Focus** gives one conversation the editor area. Pick the agent, model, branch and machine from the composer. Use `/btw` for a read-only side question while the main task runs.

<img src=".github/assets/focus.png" width="100%" alt="Focus with conversations grouped by agent, a Git history panel and Claude Code selected on this Mac" />

## Work on the same repo in parallel

- **Compare two patches.** Give one worker the client retry logic and another the server’s idempotency check. Run each in a separate Git worktree, inspect the diffs and tests, then merge or discard each patch.
- **Catch overlapping edits.** In a shared checkout, the [workspace feed](docs/WORKSPACE_FEED.md) tells an agent when another conversation touches a file it changed. Writes made through a CLI’s shell can go undetected.
- **Review in context.** Arrange agent panels beside your editor and terminals in **Workbench**. For a web app, use [Design mode](docs/DESIGN_MODE.md) with `⌘⇧D` to preview changes and pin comments to rendered elements.
- **Follow runs through merge.** Mission Control shows which runs need input, what finished and which pull requests merged. Set an optional [spending cap](docs/RUN_LIMITS.md) per run.

## Move a session to a Linux box

Reproducing a Linux-only CI failure? Add an [SSH host](docs/REMOTE_MACHINES.md#use-it) in **Settings → Machines**. Open **This Mac** in the conversation, select the host and continue debugging there. Choose **Bring back to this Mac** to review the patch locally.

Moves happen between turns. Klide transfers the transcript, tracked edits and new files, leaving ignored files behind. Kit replays the transcript. Claude Code, Codex, Vibe and OpenCode 2 can resume their own sessions when available. OpenCode needs session export and import on both machines. Moves to Windows hosts aren’t supported.

**[iPhone preview](docs/COMPANION.md).** For Claude Code, use **Continue on phone** on a remote host or pair your Mac in **Settings → Phone**. Review changes and reply from Safari over Tailscale. The host must stay online. The preview supports one pairing per machine.

## Run a code review overnight

In **Mission Control → Night shift**, schedule a read-only scan for architecture, security, performance, code quality or UX. A Linux host can run its [own schedule](docs/SCHEDULED_RUNS.md) while your Mac sleeps.

<img src=".github/assets/night-shift.png" width="100%" alt="Night shift architecture scan on a build server with three runs and a finding about duplicate schedule readers" />

This example flags two views that subscribe to the same events. **Discuss in new chat** takes the finding into a conversation where you can ask for a patch and a regression test.

## Give the next agent the project context

**Library → Foundations** keeps decisions across conversations. Review a proposed convention against the files that prompted it, edit the note and choose **Keep** or **Dismiss**.

<img src=".github/assets/foundations.png" width="100%" alt="Foundations review inbox with a proposed convention about fast-forwarding branches, its goal and decisions, and Keep and Dismiss buttons" />

Use **Make it a rule** to promote a convention into `AGENTS.md`. **Tidy up** suggests notes to merge, update or retire. You decide which changes to apply.

## Kit in your terminal

Run `klide run` from your repo to open Kit on the current branch. Leave model selection on `auto` or type `/model` to choose one.

<img src=".github/assets/kit-terminal.png" width="100%" alt="Kit in the terminal showing the current Git branch, automatic model selection and Work mode with every edit awaiting review" />

With Klide in Applications, install the command once and follow any printed `PATH` instructions.

```bash
/Applications/Klide.app/Contents/MacOS/klide install-cli
```

From your project directory, try any of these with a model provider configured for Kit.

```bash
klide run                 # Start an interactive session (also: klide)
klide -c                  # Resume this project’s last conversation

# Ask a one-off question
klide run "Compare the implementation with the tests. Which edge cases are missing?"

# Read a task from stdin and stream one JSON event per line
klide run --format json - < review.md
```

In an interactive session, press `Shift+Tab` to switch modes, `Ctrl+P` to change permissions and `Ctrl+O` to inspect tool output.

One-off tasks are **read-only by default**. Adding `--work` applies edits without review. Adding `--allow-commands` alongside it also lets Kit run shell commands without prompting. See the [CLI guide](docs/KLIDE_RUN.md) for model selection, credentials and CI examples.

<details>
<summary>Terminal status and restoring Vibe sessions</summary>

### Integrated terminal protocols

Klide's integrated terminal receives [OSC 7501 program status](https://www.superlogical.com/rex/docs/build/program-status). Compatible interactive CLIs report when they are working, waiting for approval or input, done, or failed. Klide shows that status on the originating terminal tab and in Mission Control, including for background tabs.

On macOS and Linux, Klide also receives [OSC 7577 program resume](https://www.superlogical.com/rex/docs/build/program-resume) from Vibe 3.2.1 or later. Run Vibe in the integrated terminal, then use **Restore Vibe session** to reopen its exact session in the saved working directory after restarting Klide. Choose **Restore automatically when terminal opens** to opt in. Klide recreates the saved tabs when the terminal opens, starts the most recent session immediately, and starts the others when you select their tabs. Closing a tab deliberately discards its saved restore record.

Klide authenticates resume reports with a per-terminal token and launches the locally installed Vibe with the validated session ID.

</details>

## Local inference

Open **Settings → Local AI** to set up llama.cpp or connect Ollama, MLX-LM, Llama app or LM Studio. For a model trained on Kit’s tools and edit format, try [Klide 8B](https://ollama.com/pierreprudh/klide-8b) with Ollama.

```bash
ollama pull pierreprudh/klide-8b
```

Select the downloaded model in the Ollama picker. See the [local model catalog](docs/LOCAL_MODEL_CATALOG.md), [setup checks](scripts/local-inference/results/SMOKE.md) and [self-hosted inference guide](docs/SELF_HOSTED_INFERENCE.md).

<details>
<summary>Local server ports, model sizes and memory requirements</summary>

### Providers

| Provider | Setup | Endpoint | Managed by |
| --- | --- | --- | --- |
| Ollama | Install Ollama; select a downloaded model in Klide | `localhost:11434` | Klide can start and stop the server |
| MLX-LM | Install `mlx-lm`; start from Settings → Local AI | `localhost:8080` | Klide can start and stop the server |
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

</details>

[Provider benchmark](scripts/local-inference/results/REPORT.md)&emsp;[Context-saving benchmark](scripts/harness-bench/CONTEXT_RUNGS_RESULTS.md)

## Trust and architecture

- **Spaces** remember projects and preferences. They share API keys and don’t isolate processes or credentials. A local workspace can still send context to a hosted model or a connected tool.
- **Workspace trust** gates project activation. Review a folder before enabling its integrations. Discovered MCP connectors start disabled. Enabling one can run a command or contact a server.
- **Permissions** depend on the agent. Kit checks tool permissions before execution. On macOS, the default sandbox restricts unreviewed shell commands. Explicitly approved commands can run outside it. Terminal sessions and external CLIs use their own policies.

The React and TypeScript interface talks to a Rust backend through Tauri. Rust manages tools, permissions, Git and terminal sessions. SQLite indexes conversations, and append-only JSONL transcripts let Klide replay a run.

[Permission and sandbox details](docs/HARNESS_CONTRACT.md#command-containment)&emsp;[Conversation storage](docs/CONVERSATION_STORE.md)&emsp;[Agent coordination](docs/AGENT_COORDINATION.md)&emsp;[Project memory](docs/MEMORY_ENGINE.md)

## Build from source

On macOS, install [Node.js](https://nodejs.org) 20.19+ on the 20.x line or 22.12+, [stable Rust](https://rustup.rs) and the Xcode Command Line Tools.

```bash
git clone https://github.com/pierreprudh/KLIDE.git
cd KLIDE
npm ci
npm run tauri dev
```

<details>
<summary>Keep macOS permissions across local rebuilds</summary>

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

</details>

## Contributing

Issues and pull requests are welcome. The frontend lives in `src/` and the Rust backend in `src-tauri/`. Keep changes focused and include validation for changed behavior.

Run the relevant checks before submitting a change:

```bash
npm test
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
```

[Architecture](docs/ARCHITECTURE.md)&emsp;[Release checklist](docs/RELEASE_CHECKLIST.md)&emsp;[Changelog](CHANGELOG.md)

## Acknowledgments

Klide is built with [Tauri](https://v2.tauri.app), [Monaco](https://microsoft.github.io/monaco-editor/), and [xterm.js](https://xtermjs.org). Its product influences include Ara, Cursor, Cline, Linear, and the open coding-agent ecosystem.

## License

Klide is available under the [MIT License](./LICENSE).
