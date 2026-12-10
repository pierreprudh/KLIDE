#!/usr/bin/env python3
"""Paired, live-model Hermes / KIDE harness benchmark. Standard library only.

Default is a no-inference preview. --run executes both harnesses on fresh copies.
Results preserve failures and unknown metrics; graders live outside workspaces.
"""
import argparse
import json
import math
import os
import platform
from pathlib import Path
import random
import shlex
import signal
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from quality_tasks import ACCEPTANCE_CHECKS, TASKS as QUALITY_TASKS, GRADERS as QUALITY_GRADERS
from verification_report import write_report

REPO = Path(__file__).resolve().parents[2]
TASKS = [
    {"id": "order-summary", "files": {"orders.json": json.dumps([
        {"customer": "Ada", "status": "paid", "cents": 1250},
        {"customer": "Lin", "status": "cancelled", "cents": 9000},
        {"customer": "Ada", "status": "refunded", "cents": 250},
        {"customer": "Lin", "status": "paid", "cents": 500},
        {"customer": "Ada", "status": "paid", "cents": 100},
        {"customer": "Zoe", "status": "paid", "cents": 0}])},
     "prompt": "Read orders.json and create summary.json as a JSON array sorted by customer. Each object must have exactly customer, net_cents, paid_count. Add paid cents, subtract refunded cents, ignore cancelled orders. Count only paid orders including zero values. Include customers with paid or refunded orders. Write the file and verify it.",
     "expected": [{"customer": "Ada", "net_cents": 1100, "paid_count": 2}, {"customer": "Lin", "net_cents": 500, "paid_count": 1}, {"customer": "Zoe", "net_cents": 0, "paid_count": 1}]},
    {"id": "slug-regression", "files": {"slug.py": 'def slugify(text):\n    return text.lower().replace(" ", "-")\n', "README.md": "Python standard library only. Public entry point: slug.slugify(text).\n"},
     "prompt": "Fix slug.py: slugify must lowercase, strip leading/trailing whitespace, replace each run of characters outside ASCII a-z and 0-9 with one hyphen, and strip leading/trailing hyphens. Empty or punctuation-only input returns an empty string. Preserve the public entry point. Verify the fix.",
     "cases": [[" Hello, WORLD! ", "hello-world"], ["a___b---c", "a-b-c"], ["...", ""], ["", ""], ["Version 2.0", "version-2-0"], ["café", "caf"], ["Already-ok", "already-ok"]]},
    {"id": "multi-file-export", "files": {"report.py": 'def total(rows):\n    return sum(row["amount"] for row in rows)\n', "main.py": 'import json\nfrom report import total\n\ndef render(rows):\n    return json.dumps({"total": total(rows)})\n'},
     "prompt": "Update report.total(rows) to sum only rows whose status is paid; missing status means pending, missing amount means zero. Do not mutate rows. Update main.render(rows) to return JSON with total and paid_count; paid_count counts all paid rows including missing or zero amounts. Preserve both public entry points and verify empty and mixed inputs.",
     "cases": [[[], {"total": 0, "paid_count": 0}], [[{"status": "paid", "amount": 4}, {"status": "pending", "amount": 99}, {"status": "paid"}, {"amount": 10}, {"status": "paid", "amount": -1}], {"total": 3, "paid_count": 3}]]},
]


TASKS.extend(QUALITY_TASKS)


def grade(task, workspace):
    """Run trusted assertions outside agent files, in a bounded child process."""
    if task["id"] not in {"order-summary", "slug-regression", "multi-file-export", *QUALITY_GRADERS}:
        return {"passed": False, "error": "Unknown benchmark task"}
    if task["id"] == "order-summary":
        try:
            actual = json.loads((workspace / "summary.json").read_text())
            return {"passed": actual == task["expected"], "actual": actual}
        except (OSError, ValueError) as error:
            return {"passed": False, "error": str(error)}
    code = '''import copy, importlib.util, json, sys
from pathlib import Path
root = Path(sys.argv[1]); sys.path.insert(0, str(root))
def load(name):
    spec = importlib.util.spec_from_file_location(name, root / (name + '.py'))
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module); return module
case = json.loads(sys.stdin.read())
if case['id'] == 'slug-regression':
    module = load('slug')
    for value, expected in case['cases']: assert module.slugify(value) == expected, repr(value)
elif case['id'] == 'multi-file-export':
    report, main = load('report'), load('main')
    for rows, expected in case['cases']:
        before = copy.deepcopy(rows)
        assert report.total(rows) == expected['total']
        assert json.loads(main.render(rows)) == expected
        assert rows == before, 'Input mutated'
'''
    if task['id'] in QUALITY_GRADERS:
        code += QUALITY_GRADERS[task['id']]
    try:
        result = subprocess.run([sys.executable, "-I", "-c", code, str(workspace)], input=json.dumps(task), text=True, capture_output=True, timeout=10, cwd=tempfile.gettempdir())
        return {"passed": result.returncode == 0, "error": result.stderr[-4000:] or None}
    except subprocess.TimeoutExpired:
        return {"passed": False, "error": "Grader timed out"}


def execute(command, base, env, prompt=None, timeout=180):
    started = time.monotonic()
    try:
        with (base / "stdout.txt").open("w") as out, (base / "stderr.txt").open("w") as err:
            process = subprocess.Popen(command, stdin=subprocess.PIPE if prompt is not None else subprocess.DEVNULL,
                                       text=True, stdout=out, stderr=err, cwd=base / "workspace", env=env,
                                       start_new_session=True)
            try:
                process.communicate(input=prompt, timeout=timeout)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
                raise
            result = process
        return {"elapsedSeconds": time.monotonic() - started, "error": None if result.returncode == 0 else f"Process exited {result.returncode}"}
    except (OSError, subprocess.TimeoutExpired) as error:
        return {"elapsedSeconds": time.monotonic() - started, "error": str(error)}


def read_native_result(base, measured):
    """Retain a broken result as a failed trial, without hiding process errors."""
    try:
        result = json.loads((base / "native-result.json").read_text())
    except FileNotFoundError:
        return {**measured, "error": measured.get("error") or "Native benchmark produced no result"}
    except (OSError, ValueError):
        return {**measured, "error": measured.get("error") or "Native benchmark produced an unreadable result"}
    elapsed = result.get("elapsedSeconds") if isinstance(result, dict) else None
    if (not isinstance(result, dict) or "error" not in result or
            result["error"] is not None and not isinstance(result["error"], str) or
            not isinstance(elapsed, (int, float)) or isinstance(elapsed, bool) or
            not math.isfinite(elapsed) or elapsed < 0):
        return {**measured, "error": measured.get("error") or "Native benchmark produced an invalid result"}
    return {**measured, **result, "error": measured.get("error") or result["error"]}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--provider", default="openrouter", help="KIDE provider ID")
    parser.add_argument("--hermes-provider", help="Hermes backend ID, defaults to --provider (openai becomes openai-api)")
    parser.add_argument("--model", required=True, help="Identical model ID for both harnesses")
    parser.add_argument("--hermes", default="hermes")
    parser.add_argument("--suite", choices=["all", "smoke", "quality"], default="all")
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--timeout", type=int, default=180)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--run", action="store_true", help="Execute model calls (may incur provider charges)")
    parser.add_argument("--harness", choices=["both", "native", "hermes"], default="both", help="Use native for Klide-only verification; Hermes is not required")
    parser.add_argument("--check-and-repair", action="store_true", help="Enable Klide's Goal check with a separate acceptance check on quality tasks")
    parser.add_argument("--task", action="append", choices=[task["id"] for task in TASKS], help="Run only these tasks within the selected suite (repeatable)")
    parser.add_argument("--engine-version", help="Operator-reported engine/version; unknown when omitted")
    parser.add_argument("--model-revision", help="Operator-reported weights revision or digest")
    parser.add_argument("--recipe-url", help="Optional link to the exact deployment configuration")
    parser.add_argument("--system-prompt", help="Native only: a file whose text replaces the neutral system prompt ({{WORKSPACE}} is filled in), to compare prompt profiles")
    args = parser.parse_args(argv)
    if args.repeats < 1 or args.timeout < 1:
        parser.error("repeats and timeout must be positive")
    if args.check_and_repair and (args.harness != "native" or args.suite != "quality"):
        parser.error("--check-and-repair requires --harness native --suite quality")
    tasks = [task for task in TASKS if args.suite == "all" or
             (task["id"] in QUALITY_GRADERS) == (args.suite == "quality")]
    if args.task:
        tasks = [task for task in tasks if task["id"] in args.task]
    if not tasks:
        parser.error("No tasks match the selected suite and task filters")
    harnesses = ["native", "hermes"] if args.harness == "both" else [args.harness]
    backend = args.hermes_provider or {"openai": "openai-api"}.get(args.provider, args.provider)
    manifest = {"benchmark": "kide-hermes-synthetic-v2", "provider": args.provider, "hermesProvider": backend, "model": args.model, "repeats": args.repeats, "timeoutSeconds": args.timeout, "seed": args.seed, "suite": args.suite, "tasks": [t["id"] for t in tasks], "limits": ["Synthetic tasks, not a coding quality leaderboard", "Each harness keeps its native tools and prompt", "Hermes CLI metrics unavailable to this runner remain null", "Full-auto native execution; fresh Hermes home per trial; no human answers", "Hermes uses CLI oneshot here; ACP transport is tested separately"]}
    if args.system_prompt:
        manifest["systemPrompt"] = {"file": Path(args.system_prompt).name, "sha256": __import__("hashlib").sha256(Path(args.system_prompt).read_bytes()).hexdigest()}
    revision = subprocess.run(["git", "rev-parse", "HEAD"], cwd=REPO, capture_output=True, text=True)
    manifest.update({"benchmark": "klide-native-verification-v1" if args.harness == "native" else manifest["benchmark"],
                     "harnesses": harnesses, "sourceRevision": revision.stdout.strip() if revision.returncode == 0 else None,
                     "startedAt": datetime.now(timezone.utc).isoformat(), "machine": {"system": platform.system(), "architecture": platform.machine()},
                     "engineVersion": args.engine_version, "modelRevision": args.model_revision, "recipeUrl": args.recipe_url,
                     "cacheCondition": "uncontrolled; fresh workspaces do not flush server caches"})
    dirty = subprocess.run(["git", "status", "--porcelain"], cwd=REPO, capture_output=True, text=True)
    manifest["sourceDirty"] = bool(dirty.stdout.strip()) if dirty.returncode == 0 else None
    if args.harness == "native":
        manifest.pop("hermesProvider")
        manifest["checkAndRepair"] = args.check_and_repair
        manifest["limits"] = ["Synthetic Klide coding tasks, not a general quality leaderboard",
                              "Real native Harness with edits and commands pre-approved in disposable workspaces",
                              "Server cache state is uncontrolled; missing measurements remain null",
                              "Engine version and model revision are operator-reported, not independently verified"]
    if not args.run:
        print(json.dumps({"preview": True, **manifest}, indent=2)); return 0
    output = (args.output or Path(tempfile.mkdtemp(prefix="kide-hermes-bench-"))).resolve()
    output.mkdir(parents=True, exist_ok=True)
    if any((output / name).exists() for name in ("manifest.json", "results.json", "report.json", "REPORT.md")):
        parser.error("Output contains an earlier run; choose a fresh directory to preserve its evidence")
    try:
        with (output / "manifest.json").open("x") as file:
            file.write(json.dumps(manifest, indent=2))
    except FileExistsError:
        parser.error("Another run claimed this output directory; choose a fresh directory")
    write_report(output, manifest, [])
    # Compile before timing trials. This test drives KIDE's real Rust loop.
    if "native" in harnesses:
        try:
            build = subprocess.run(
                ["cargo", "test", "--manifest-path", str(REPO / "src-tauri/Cargo.toml"),
                 "--lib", "paired_harness_benchmark", "--no-run", "--message-format=json"],
                cwd=REPO, stdout=subprocess.PIPE, text=True,
            )
            artifacts = [json.loads(line) for line in build.stdout.splitlines()]
            if build.returncode:
                for message in artifacts:
                    if message.get("reason") == "compiler-message":
                        print(message["message"].get("rendered") or "", file=sys.stderr, end="")
                build.check_returncode()
            native_binary = next(
                (artifact["executable"] for artifact in artifacts
                 if artifact.get("reason") == "compiler-artifact" and artifact.get("executable")
                 and artifact["profile"]["test"]
                 and {"lib", "rlib", "dylib", "staticlib", "cdylib"}.intersection(artifact["target"]["kind"])),
                None,
            )
            if not native_binary:
                raise ValueError("Cargo did not report the native benchmark test executable")
        except (OSError, subprocess.CalledProcessError, ValueError) as error:
            write_report(output, manifest, [], setup_error=str(error))
            return 1
    rng, results = random.Random(args.seed), []
    for repeat in range(args.repeats):
        for task in tasks:
            order = list(harnesses); rng.shuffle(order)
            for harness in order:
                base = output / f"{task['id']}-{repeat}-{harness}"
                workspace = base / "workspace"; workspace.mkdir(parents=True, exist_ok=False)
                for name, contents in task["files"].items(): (workspace / name).write_text(contents)
                case = {"provider": args.provider, "model": args.model, "prompt": task["prompt"], "timeoutSeconds": args.timeout}
                if args.system_prompt:
                    case["systemPrompt"] = Path(args.system_prompt).read_text()
                if args.check_and_repair:
                    check = base / "acceptance.py"
                    check.write_text("import sys\nsys.path.insert(0, '.')\n" + ACCEPTANCE_CHECKS[task["id"]])
                    case["acceptanceCommand"] = shlex.join([sys.executable, "-I", str(check)])
                (base / "case.json").write_text(json.dumps(case, indent=2))
                env = os.environ.copy()
                # Keep Hermes memories, sessions, skills and config out of
                # repeated trials and out of the user's ordinary Hermes home.
                if harness == "native":
                    env["KLIDE_BENCH_CASE"] = str(base)
                    measured = execute([native_binary, "--ignored", "--exact", "agent::live_eval::paired_harness_benchmark", "--nocapture"], base, env, timeout=args.timeout + 60)
                    measured = read_native_result(base, measured)
                else:
                    home = base / "hermes-home"; home.mkdir()
                    env["HERMES_HOME"] = str(home)
                    for name in ("HERMES_PROFILE", "HERMES_CONFIG_PATH", "HERMES_ENV_PATH", "HERMES_CONFIG", "HERMES_ENV"):
                        env.pop(name, None)
                    (home / "config.yaml").write_text(json.dumps({"model": {"provider": backend, "default": args.model}, "terminal": {"backend": "local"}, "memory": {"memory_enabled": False, "user_profile_enabled": False}}))
                    # A new HERMES_HOME may bootstrap dependencies. Perform
                    # that setup outside timing, just as native compilation is.
                    try:
                        ready = subprocess.run([args.hermes, "acp", "--check"], env=env, cwd=workspace,
                                               capture_output=True, text=True, timeout=180)
                        if ready.returncode:
                            (base / "setup-stderr.txt").write_text(ready.stderr)
                            measured = {"elapsedSeconds": None, "error": "Hermes setup failed; see setup-stderr.txt"}
                        else:
                            measured = execute([args.hermes, "chat", "--quiet", "--oneshot", "--provider", backend, "--model", args.model, "--query-file", "-"], base, env, task["prompt"], args.timeout)
                    except (OSError, subprocess.TimeoutExpired) as error:
                        measured = {"elapsedSeconds": None, "error": f"Hermes setup failed: {error}"}
                record = {"task": task["id"], "repeat": repeat, "harness": harness, "inputTokens": None, "outputTokens": None, "costUsd": None, "toolCalls": None, "humanInterventions": 0, **measured, "grading": grade(task, workspace)}
                record["passed"] = not record["error"] and record["grading"]["passed"]
                results.append(record)
                (output / "results.json").write_text(json.dumps(results, indent=2))
                write_report(output, manifest, results)
                print(f"{harness}: {task['id']} repeat {repeat + 1}: {'PASS' if record['passed'] else 'FAIL'}", flush=True)
    print(f"Results: {output / 'results.json'}")
    return 0 if all(record["passed"] for record in results) else 1


if __name__ == "__main__":
    sys.exit(main())
