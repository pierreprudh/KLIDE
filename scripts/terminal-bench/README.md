# KIT / Terminal-Bench single-task pilot

The current final comparison is `results/kit-opencode-2026-11-26-v8` on prod,
resuming all four executed outcomes from `…-v7`, including OpenCode's failed
900-second regex timeout. The controller now waits up to 120 seconds for an
acknowledged model unload to disappear from `/api/ps`, before warming fresh weights.
This changes cleanup synchronization, not any scored execution setting.
After four completed task pairs, both have 2/4 verifier passes. KIT has two clean
passes and two internal deadline exits; OpenCode has one clean pass, one passing
artifact with a native compaction error, one external timeout and one failed
artifact with a native compaction error. These are partial results; the batch is
still running. The earlier certificate-bootstrap recovery retained both
completed Git-leak cells from `…-v6`. The v6 regex setup failed
before inference because its minimal image had no CA roots. A pinned public CA
bundle from the original Ubuntu task image now bootstraps only missing trust
stores, before HTTPS snapshot access. Existing trust stores are preserved.
The actual repaired KIT installer passed on the minimal regex image without
model inference. The retained matched pair passed cleanly: KIT 130.1s versus
OpenCode 119.2s of agent execution. These results are retained regardless of grade;
only pre-execution cells may be replaced by resume.
It runs a fresh attempt of all ten tasks for both KIT and official OpenCode V2
2.4.2. Both use the same local Qwen weights, 32k context, 8,192 output-token cap,
thinking off, temperature 0.7, seed 42, and the unchanged official task limits.
Each trial starts with a fresh conversation cache and preloaded model weights;
empty Ollama load/unload requests are verified to generate no tokens. The model's
actual vision capability is advertised to OpenCode. KIT runs its native CLI tool
set; desktop integrations are outside this comparison.

The corrected KIT binary has SHA-256
`bfb9c33ead3f7b49e2d00600be0547f30e50762f2b26b981ee00994176724957`.
Its source is isolated under `build-budget-v2`, with a per-file manifest and the
same release build flags as the earlier candidate. The compiled Linux CLI passed
three deterministic smoke tests: strict output caps across reasoning resamples,
a hard deadline during a stalled provider request, and a bounded command followed
by a final answer. The run-loop suite passed 61 tests (one live API test skipped),
40 Python adapter/report checks passed, and TypeScript checks passed.

Both installers use the signed official Ubuntu snapshot `20261126T060000Z`.
This avoids the live mirror's inconsistent index hashes; signature/hash checks
remain enabled. Cached packages are seeded after `apt update`, whose Docker hook
otherwise deletes them. The final job writes `report.json`, `comparison.json`,
and `comparison.md` itself on completion/failure, and unloads its evaluation model.
The controller runs independently of the chat and uses no hosted model API.

Earlier launches below are diagnostic history, not pooled into the final score.
The first paired diagnostic passed Git leak recovery for both agents (KIT 320.9s,
OpenCode 141.3s). KIT spent 258.9s on prompt processing. A synthetic no-tools probe
reproduced the cause: per-turn system messages extended the leading system prefix
and invalidated cached conversation text. Runtime deadline metadata now appends
in the conversation tail as user-role context; native enforcement remains in Rust.
The probe and results are in `diagnostics/cache_prefix_probe.py` and
`cache-prefix-probe-2026-11-26.json`. The earlier comparison remains in
`comparison-opencode-candidate-v1-2026-11-26.json`; the final run uses a fresh,
explicit cache policy and does not reuse those timings or scores.


The overnight follow-up completed in 3h20m with all 20 planned harness/task cells
recorded (including the reused KIT Git pilot). Raw verifier passes were KIT 2/10
and Terminus-2 4/10, but **five KIT cells were invalidated before inference by
adapter/setup failures**: four missing `python3`, one 360-second setup timeout.
The adapter invoked Python without declaring it as an installation dependency.
Do not interpret the raw totals as a clean model/harness ranking.

On the five tasks where both agents ran, both passed 2/5. Agent timeouts were
KIT 3/5 and Terminus-2 4/5. Their only shared clean success was
`constraints-scheduling`: KIT agent time 336.6s versus Terminus-2 189.7s;
end-to-end trial time 428.1s versus 211.6s. This post-run subset and single attempt
per task are diagnostic evidence, not a replacement benchmark score.

See the [full comparison](comparison-2026-11-25.json). Recompute it from the
preserved, ignored result directory with:

```sh
python3 analyze_results.py results/overnight-2026-11-25 --output comparison-2026-11-25.json
```

The missing Python dependency and runtime-install setup timeout were fixed on
2026-11-26 in adapter `kit-harbor-v2`: Python is explicitly installed, the Python
stdlib and socat bootstrap are checked before inference, and KIT's setup-only
budget is 1,200 seconds. Task agent and verifier budgets remain unchanged.
APT acquisition also has bounded connection timeouts and retries. Regression
tests exercise Harbor's actual phase timeout resolution.

The repair run is restricted to the five pre-inference KIT failures:
`git-leak-recovery`, `regex-log`, `write-compressor`, `polyglot-rust-c`, and
`overfull-hbox`. It verifies unchanged task hashes, binary checksum and local
model digest; no Terminus-2 or already-valid KIT trials are repeated. Original
result files and adapter source are retained. New evidence is written under
`~/kit-terminal-bench-pilot/results/kit-repair-2026-11-26` on prod.

After copying the completed repair directory into local `results/`, compare all
designated repair outcomes against the unchanged baseline (never best-of):

```sh
python3 analyze_results.py results/overnight-2026-11-25 \
  --repairs results/kit-repair-2026-11-26 \
  --output comparison-repaired-2026-11-26.json
```

No retries or new inference were launched by the comparison analysis itself.
All model runs, including the repair batch, use the pinned local Qwen model.
Hosted model API charges remain zero.

## First pilot

Status: 12 adapter/accounting tests pass against Harbor 0.27.0. Prod mini is
selected: M4 Pro, 48 GB RAM, 14 cores. Its working SSH alias is `ontraak-prod`.
Harbor is isolated in `~/kit-terminal-bench-pilot/.venv`. An actual disposable
amd64 task container ran successfully on prod and reached host Ollama's model
metadata without inference. The first local trial is complete: **official
verifier reward 1, but KIT timed out at 900 seconds during its own end-to-end
check**. It made 41 tool calls and reported 18,556 output tokens. Hosted model
API and VPS rental charges were both zero; electricity was not measured.
See the [pilot result](pilot-result-2026-11-25.json) and
[readiness report](readiness-2026-11-25.json).
The other nine tasks are not scheduled or automatically launched.

This runs the production `klide run` loop inside the task container, with edits
and shell commands enabled. Harbor supplies the unchanged task, time limit and
verifier. This evaluates the CLI's compact system prompt, not the desktop's full
prompt, connectors, memory, delegates or interactive approvals.

## Host and task

Use a Linux or macOS host with Docker. For a disposable Ubuntu 24.04 VPS,
4 vCPUs, 8 GB RAM and 80 GB free disk provide a practical starting point. No GPU
is needed with hosted inference. Only one benchmark container runs at a time.
On Apple Silicon the runner explicitly selects `linux/amd64` for the task and
the pinned KIT binary; this adds emulation overhead to command execution.
Local inference remains native on the Mac through Ollama/MLX.

Pilot: `terminal-bench@2.0`, task **git-multibranch**. It asks the agent to
configure a Git server with SSH, HTTPS branch deployments and a post-receive
hook. Its declared limits are 1 CPU, 2 GB RAM, 10 GB storage and 900 seconds for
the agent. Its image uses Ubuntu 24.04. The verifier, not KIT's answer, determines
success. This is a medium-difficulty integration pilot, not a benchmark score.

`fix-git` was considered first, but its Debian 12 image cannot run the currently
published KIT binary: the binary requires glibc 2.39, while Debian 12 has 2.36.
The adapter fails early on older glibc rather than changing the task image.
The current binary also needs WebKitGTK/GTK runtime packages even headless.
Other task distributions need a compatible KIT build or another installation
strategy before a larger benchmark run.

## Prepare the disposable host

Copy this directory to the VPS. On an Ubuntu host, install `docker.io`,
`python3-venv`, `python3-pip` and `curl`. Run Docker as root or through an account
already allowed to access its daemon. No privileged task containers or published
task ports are required.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
harbor datasets download terminal-bench@2.0 --output-dir ./tasks
```

Download the Linux binary and its checksum from this pinned release:

```sh
mkdir -p bin
curl -fL https://github.com/pierreprudh/KLIDE/releases/download/host-f6595c1dc9b2da7e95ce8df5efe11eb987a7d651/klide-linux-x86_64 -o bin/klide-linux-x86_64
curl -fL https://github.com/pierreprudh/KLIDE/releases/download/host-f6595c1dc9b2da7e95ce8df5efe11eb987a7d651/klide-linux-x86_64.sha256 -o bin/klide-linux-x86_64.sha256
(cd bin && sha256sum --check klide-linux-x86_64.sha256)
```

The binary downloaded and verified locally has SHA-256:
`19aeb0014571cd975a57ce22629d6abdf56f4f3c2bf42b29fcb5d71fd141325c`.
The adapter verifies the checksum again after uploading it to the container.
Container execution and dynamic-library compatibility were verified in the live
pilot. Runtime setup took about 65 seconds, outside the 900-second agent limit.

The reference solution's official verifier also scored 1. Its script exited 127
because the pinned image lacks `tmux`; that exception is retained in the evidence.
The KIT trial had an `AgentTimeoutError` and did not produce a final answer. These
are reported separately from the valid verifier grades. Total KIT trial wall time
was about 16 minutes 37 seconds including setup and verification.

## Local inference on prod mini

The first tested model is `ollama/ontraak/qwen3.8-27b-mlx:128k`, already
installed on prod, with MLX nvfp4 weights. Its model alias configures 131,072
context tokens; KIT can request a smaller working context. `kit-usage.json`
records context windows actually reported by KIT. This is not equivalent to a
full-precision cloud run of the same model family.

All reported provider turns in the pilot used 32,768 context tokens. The server
reported a 28 GB loaded-model footprint at the end, including runtime caches;
this was not a continuously measured peak. This footprint makes the 48 GB prod
mini a better fit than the 24 GB dev mini. The pre-existing 22 production
containers remained running, and Harbor removed the task container afterward.

```sh
python run_one.py --task tasks/git-multibranch \
  --binary bin/klide-linux-x86_64 \
  --sha256 19aeb0014571cd975a57ce22629d6abdf56f4f3c2bf42b29fcb5d71fd141325c \
  --model ollama/ontraak/qwen3.8-27b-mlx:128k \
  --output results/kit-local-one --run
```

No API key is required for this route. KIT's native Ollama adapter uses
`localhost:11434`; the adapter runs a `socat` relay bound only to loopback inside
the disposable container, forwarding to `host.docker.internal:11434`. It leaves
the host Ollama binding and production services unchanged. No task ports or
Docker socket are mounted into the agent container. Local reports record zero
hosted model API charge; electricity is not measured.

## Run the reference solution, then exactly one KIT attempt

First check the environment and official verifier without paid inference:

```sh
python run_one.py --task tasks/terminal-bench/git-multibranch \
  --oracle --output results/oracle --run
```

Check that the trial's verifier reward is 1 before proceeding. A successful
Harbor process exit alone does not mean the task passed or finished without an
exception: Harbor exited zero for both the reference-script exception and the
KIT timeout in this pilot. The runner now includes trial grades and exceptions
in `pilot.json` and returns nonzero for trial exceptions.

Choose a fixed model. The example uses OpenRouter so that we can also measure
the key's aggregate billed-usage change. Supply the key through the process
environment; never put it in CLI arguments, `--ae`, manifests or the repository.
Prefer a dedicated key that is not being used by other clients, with a provider
credit limit. A turn limit and a time limit are not dollar limits.

```sh
python run_one.py --task tasks/terminal-bench/git-multibranch \
  --binary bin/klide-linux-x86_64 \
  --sha256 19aeb0014571cd975a57ce22629d6abdf56f4f3c2bf42b29fcb5d71fd141325c \
  --model openrouter/anthropic/claude-sonnet-4.6 \
  --output results/kit-one
```

This previews the command. Add `--run` to execute the hosted-model attempt. The runner rejects
dataset directories, uses one task/attempt/container, disables Harbor retries,
and refuses existing output directories. KIT can still make multiple provider
calls within that attempt. Inspect `harbor.log` while it runs. It does not start
the remaining nine tasks.

## Evidence and cost

- `manifest.json`: exact command, task-file hashes, model and binary checksum.
- `pilot.json`: elapsed time, process status, paths to Harbor results, and
  OpenRouter key-usage readings before and after the attempt. New runs also
  include parsed trial grades/exceptions; the first run's original report and
  raw Harbor result remain preserved separately.
- `jobs/**/result.json`: authoritative trial/verifier reward and infrastructure
  exceptions. Job-level summaries also use this filename; inspect trial results.
- `jobs/**/agent/kit-events.jsonl`, `kit-stderr.log` and `kit-runs/`: raw CLI
  events and durable KIT transcripts.
- `jobs/**/agent/kit-usage.json`: tokens and recorded per-turn cost, also attached
  to Harbor's agent context.

KIT's `costUsd` may be a provider charge or a pricing-table fallback. The report
labels it **recorded cost**, not an invoice. Missing usage or malformed event
lines leave totals unknown. Compaction cost is included; token totals become
unknown when compaction omits its usage. Interrupted provider requests may incur
charges that have no completed usage event.

The OpenRouter key-usage delta is an independent billing observation, but may lag
and includes any concurrent use of the same key. A zero delta immediately after
the run does not establish zero spend. Reconcile that reading with recorded cost
before deciding whether to run more tasks. Server rental is separate and is not
measured by these scripts.

## Local checks without inference

```sh
python -m unittest discover -s . -p 'test_*.py' -v
```

The tests use Harbor's real agent/context classes and mocked container execution.
They cover checksum enforcement, shell-safe task transfer, secret handling,
failure propagation, accounting completeness, compaction cost and single-attempt
configuration. They do not establish live benchmark performance.

## Earlier KIT / OpenCode diagnostic launches (2026-11-26)

`compare_opencode.py` runs the same ten TB2.0 tasks through the native KIT CLI
and Harbor 0.27.0's unmodified OpenCode V2 run/trajectory methods. The OpenCode
installer alone is adapted to upload the official npm executable, pinned to
2.4.2 and verified against npm's SHA-512 integrity plus a binary SHA-256.
Two bootstrap launches stopped before agent execution/inference: the first at
Harbor option validation, the second because Harbor's dependency registry does
not accept raw apt package identifiers. Both failed launch directories are kept
(`results/kit-opencode-2026-11-26` and `…-v2`). The last diagnostic campaign used
`results/kit-opencode-2026-11-26-v5` on prod, resuming the completed OpenCode cell
from `…-v3` through `…-v4`. The v4 setup seeded APT before update, whose Docker
cleanup hook discarded that cache; v5 seeds after update. Both KIT setups were
stopped before execution/inference. Bootstrap failures are not scored model attempts. In v3, KIT was
stopped during slow APT downloads before any model call. `--resume-from` verifies
unchanged model/agent settings, common instructions and task hashes, retains every
already-executed outcome regardless of grade, and replaces only pre-execution
cells. The retained OpenCode result's SHA-256 is recorded in the new report.

The KIT binary is built from an isolated snapshot of commit
`84c2f50b14a376dfad5096822b3602600e801ae8` plus only the execution-control patch,
not the checkout's unrelated work. `build-budget-v1/source-manifest.json` records
every patched file hash. The build is release with opt-level 1, LTO off,
16 codegen units and three compile jobs; its checksum is recorded by the campaign.
Compilation finishes before either scored agent runs.

Both use the same existing Qwen3.8 27B MLX nvfp4 weights through an evaluation-only
Ollama alias (`kit-eval-qwen3.8-27b:32k`). It changes generation defaults, not weights:
32,768 context, 8,192 output tokens, thinking off, temperature 0.7, seed 42.
This is a text-only CLI agent profile; it does not test OpenCode’s native vision
capability or KIT’s desktop/Sight configuration.
The original production alias and model digest remain untouched. The audit proxy
binds only to host loopback and records request settings/timings, never prompt or
reasoning text. It rejects a different model, thinking mode, excessive output
budget, or sampling defaults. Live `/api/ps` confirmed native MLX and 32k context.
The OpenCode integration smoke created and read back a file through real tools.

Each task runs once per agent, sequentially, with alternating first-agent order,
50 model/tool turns, identical extra instructions, original task CPU/RAM/build,
agent and verifier limits, and no automatic retries. KIT uses a 60-second command
cap and 60-second final-answer reserve; its internal deadline ends five seconds
before Harbor's unchanged agent timeout to permit reporting/cleanup. OpenCode
keeps its native loop under that same external task timeout. New profile results
are not a controlled ablation against the earlier thinking-enabled KIT run.

The common instructions forbid benchmark answers/hidden tests and subagents.
A heuristic scan flags reference retrieval in tool inputs; scores remain
provisional pending passing-trace integrity review. The report separates raw
verifier passes, clean passes, Harbor agent timeouts and KIT internal deadline
errors. Per-task agent and setup timings are retained; do not infer speed from
averages dominated by timeout-censored trials or compare unnormalized token rates.
`comparison.md` and `report.json` are written on completion or failure. Local
model API charges remain zero; electricity is unmeasured.

The first cold KIT setup encountered Ubuntu mirror throughput near 59 kB/s.
`cache_dependencies.py` copied completed downloads from that disposable container
and fetched the remaining identical public packages concurrently on the host.
All 227 packages are checked against SHA-256 from signed APT metadata; the
139,724,800-byte archive has SHA-256
`2c262331bb8e4f61cee1a260d0076a70e7d6a1036060a42ebecc94e7888d8688`.
The adapter checks the archive and every member, seeds only APT's download cache,
then still runs normal APT resolution/installation. Extracted staging files are
removed. A cache beside the benchmark build is detected automatically; an explicit
`dependency_cache_path` can override it. Cache identity and installer source hash
are recorded per KIT trial. The original cold setup and all pre-repair adapter
sources remain preserved. Cached setup timings must be distinguished from cold
setup; agent timing and all official task files/limits are unaffected.
