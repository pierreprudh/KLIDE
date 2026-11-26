# Tauri / Electron renderer comparison

Stage 1 measures the renderer, before committing to an Electron migration. Two
small release-mode desktop hosts load **the same production-built assets** from
one loopback HTTP server. The Tauri host uses WKWebView on macOS; Electron is
pinned to 45.5.0. Both have default GPU acceleration and no DevTools. No real
workspace, credentials, model calls or production native commands are involved.

The conversation scenarios use the existing design-feedback fixture and the
production AiPanel. The surface scenarios use the installed Monaco and xterm
libraries and Klide's Monaco worker configuration, rather than the complete
EditorArea/TerminalPanel integrations. Each surface is destroyed by iframe
navigation before the next is loaded. This is not a full application comparison.

## Prepare

From the repository root, with the normal app dependencies installed:

```sh
npm ci --prefix scripts/renderer-bench/runtime
ELECTRON_CACHE=/private/tmp/klide-electron-cache node scripts/renderer-bench/runtime/node_modules/electron/install.js
npx vite build --config scripts/renderer-bench/vite.config.mjs
CARGO_TARGET_DIR="$PWD/.klide-design-cache/renderer-target" cargo build --release --locked --offline --manifest-path scripts/renderer-bench/native/Cargo.toml
npx tsc -p scripts/renderer-bench/tsconfig.json --noEmit
node --test scripts/renderer-bench/report.test.mjs
```

Electron's executable download is explicit (the pinned package does not install
it through a postinstall hook). The first Cargo build needs its dependencies
available; remove `--offline` to fetch them if necessary. Output and runtime
dependencies are ignored. The benchmark has its own Cargo and npm lockfiles.

## Run

Keep the Mac on AC power and the same display/refresh settings. Close unnecessary
heavy workloads. **Let the benchmark windows keep foreground focus**; using other
applications during a trial invalidates it. No global settings are changed.

```sh
# Validate both native hosts first.
node scripts/renderer-bench/run.mjs --output scripts/renderer-bench/results/smoke --repetitions 1 --warmups 0

# Five warmup rounds, then 30 measured rounds, with one launch per host per round.
node scripts/renderer-bench/run.mjs --output scripts/renderer-bench/results/comparison --repetitions 30 --warmups 5
```

Run directories must be new. The default run opens 70 windows in sequence and
typically takes tens of minutes. Each process gets a fresh temporary profile,
but OS filesystem caches remain warm. Host order alternates by round. There are
no hidden retries: the run stops on the first failure, preserves evidence, and
marks the report incomplete. Ctrl-C stops and writes the partial report.

`--tauri /absolute/path` and `--electron /absolute/path` override executable paths.
The current host setup targets macOS. Other platforms need their Electron path
and platform-specific validation before making comparisons.

On macOS, both hosts launch through `open -n -W` so Launch Services gives them
normal foreground application behavior. A separate frameless Tauri `.app`
wrapper is created inside the result directory; Electron is also frameless.
Both content viewports are asserted to be exactly 1440 × 900. The shell startup
metric includes Launch Services and the loopback readiness handshake.

## Workloads and measurements

| Workload | Evidence |
|---|---|
| Existing conversation fixture | Load-to-ready, ten tool-fold open/close cycles, two seconds of scrolling, 20 synthetic composer edits |
| Production live event subscription | 120 text deltas at 25 Hz, final message and completion, scheduling lag and continuous animation-frame intervals |
| Monaco | 10,000 TypeScript lines, 30 programmatic edits, two seconds of scrolling |
| xterm | 10,000 ANSI-coloured output lines in 100 batches, parser completion and rendering opportunities |

The controller checks viewport, focus, visibility, mocked native boundaries,
rendered fold state and final content. The stream tail is checked before the full
final message is sent, and final content is checked for every chunk; this does
not establish that every intermediate delta was displayed.
Monaco and xterm must retain their expected final content. No network inference
or live repository work is mixed into the timing.

`renderOpportunity` is action → two requestAnimationFrame callbacks. It includes
refresh scheduling and is **not** a measurement of native keystroke-to-display
latency. Frame gaps measure animation callbacks, not GPU presentation. Synthetic
input, scrolling and editor edits do not cover native input or IME behavior.
The fixture conversation is intentionally modest; its existing "long" name does
not mean a multi-thousand-message stress test. Terminal completion includes a
rendering wait per batch, so it is not raw maximum parser throughput.

An idle 500 ms animation-callback sample records each engine's baseline cadence.
The same Mac can give Chromium 120 Hz callbacks and WebKit 60 Hz callbacks.
`frameBudgets` and `p95FrameBudgets` divide timings by that trial's idle interval;
use these alongside milliseconds to distinguish callback cadence from extra
work/stalls. Scrolling follows the same time-based path in both engines.
Readiness timings also include fixture font loading and animation-frame gates;
their differences cannot all be attributed to JavaScript/CPU work.

## Read the output

- `report.md`: timings and limitations.
- `summary.json`: machine-readable statistics, completeness and failures.
- `trials.json`: all raw samples, including warmups and failures.
- `manifest.json`: revision and dirty state, built-asset hashes, executable hashes,
  runtime version, machine and power metadata. Each trial records its user agent.
- `tauri-*.log` / `electron-*.log`: host diagnostics (Electron logs actual runtime versions).

Each trial contributes its median, so trials with more frame callbacks do not
get extra statistical weight. Tail rows first calculate p95 within each trial.
The report then gives medians and p95 across those per-trial values. Percentage
changes pair the same round; negative favors Electron. Thirty trials offer an
initial comparison, not precise confidence about extreme tail latency.

Rebuild only between complete runs. Built assets are hashed before and after.
Preserve an incomplete run when fixing a benchmark bug, then use a new directory.
Reports can be regenerated without executing either host:

```sh
node scripts/renderer-bench/report.mjs scripts/renderer-bench/results/comparison
```

## Decision and next stage

Look for material gains in frequent actions or removal of observable stalls.
Two-frame timings near the display's refresh floor can conceal CPU differences;
do not interpret tiny percentage differences there as a reason to migrate.
Repeat on another representative Mac before committing.

Stage 2 would connect Electron to the Rust core and measure actual workspace
opening, packaged startup, complete process memory (including WebKit services),
energy, dialogs, keyboard/IME, native IPC, signing and distribution size. None of
those claims can be inferred from this isolated renderer test.
