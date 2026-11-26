#!/usr/bin/env python3
"""One task, one attempt, no retries. Preview unless --run is supplied."""

import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path


def key_usage():
    """Read only the OpenRouter key's aggregate usage, never save its identity."""
    key = os.environ.get("OPENROUTER_API_KEY")
    if not key:
        return None
    request = urllib.request.Request("https://openrouter.ai/api/v1/key",
                                     headers={"Authorization": "Bearer " + key})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            usage = json.load(response)["data"].get("usage")
            return usage if isinstance(usage, (int, float)) else None
    except Exception:
        # Never print request headers or secrets on a telemetry failure.
        return None


def build_command(args):
    command = ["harbor", "run", "--path", str(args.task.resolve()),
               "--env", "docker", "--n-tasks", "1", "--n-attempts", "1",
               "--n-concurrent", "1", "--max-retries", "0",
               "--jobs-dir", str(args.output.resolve() / "jobs"),
               "--agent", "oracle" if args.oracle else "kit_agent:KitAgent"]
    if not args.oracle:
        command += ["--model", args.model,
                    "--ak", "binary_path=" + str(args.binary.resolve()),
                    "--ak", "binary_sha256=" + args.sha256,
                    "--ak", "max_turns=" + str(args.max_turns)]
    return command


def trial_results(output):
    """Read trial grades separately from Harbor's job/process exit status."""
    results = []
    for path in sorted((output / "jobs").rglob("result.json")):
        row = json.loads(path.read_text())
        if "task_name" not in row:
            continue
        error = row.get("exception_info") or {}
        results.append({
            "path": str(path.relative_to(output)), "task_name": row["task_name"],
            "rewards": (row.get("verifier_result") or {}).get("rewards"),
            "reward_valid": row.get("reward_valid"),
            "exception_type": error.get("exception_type"),
            "exception_message": error.get("exception_message"),
            "started_at": row.get("started_at"), "finished_at": row.get("finished_at"),
            "agent_usage": row.get("agent_result"),
        })
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--task", type=Path, required=True, help="Single local task directory")
    parser.add_argument("--binary", type=Path)
    parser.add_argument("--sha256", help="Checksum from the pinned KIT Linux release")
    parser.add_argument("--model", help="Fixed KIT provider/model, preferably openrouter/…")
    parser.add_argument("--max-turns", type=int, default=50, choices=range(1, 501), metavar="1..500")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--oracle", action="store_true", help="Reference solution only; no model inference")
    parser.add_argument("--run", action="store_true")
    args = parser.parse_args()
    if not (args.task / "task.toml").is_file() or not (args.task / "instruction.md").is_file():
        parser.error("--task must name one task, not a dataset directory")
    if args.output.exists():
        parser.error("--output already exists; use a fresh directory")
    if not args.oracle:
        if not all((args.binary, args.sha256, args.model)):
            parser.error("KIT requires --binary, --sha256 and --model")
        if hashlib.sha256(args.binary.read_bytes()).hexdigest() != args.sha256.lower():
            parser.error("binary SHA-256 mismatch")
    command = build_command(args)
    local_model = bool(args.model and args.model.startswith("ollama/"))
    print(json.dumps({"command": command, "paid_inference": not args.oracle and not local_model,
                      "run": args.run}, indent=2))
    if not args.run:
        return 0
    if platform.system() not in ("Linux", "Darwin"):
        parser.error("This pilot needs a Linux or macOS Docker host")
    if not shutil.which("harbor"):
        parser.error("Install requirements.txt in the active Python environment")
    if not args.oracle:
        from kit_agent import KEYS
        provider = args.model.partition("/")[0]
        if provider not in KEYS:
            parser.error("Unsupported KIT provider")
        key_name = KEYS[provider]
        if key_name and not os.environ.get(key_name):
            parser.error("Set the selected provider's API key in the process environment")
        header = args.binary.read_bytes()[:20]
        if header[:4] != b"\x7fELF" or header[18:20] != b"\x3e\x00":
            parser.error("--binary must be an x86_64 Linux ELF executable")
    subprocess.run(["docker", "info"], check=True, stdout=subprocess.DEVNULL)
    version = subprocess.check_output(["harbor", "--version"], text=True).strip()
    if "0.27.0" not in version:
        parser.error("This adapter is validated against Harbor 0.27.0; install requirements.txt")
    args.output.mkdir(parents=True)
    hashes = {str(p.relative_to(args.task)): hashlib.sha256(p.read_bytes()).hexdigest()
              for p in sorted(args.task.rglob("*")) if p.is_file()}
    (args.output / "manifest.json").write_text(json.dumps({
        "command": command, "task_files_sha256": hashes, "attempts": 1, "retries": 0,
        "harbor_version": "0.27.0", "scope": "single-task pilot, not a benchmark score",
    }, indent=2) + "\n")
    measure_key = not args.oracle and args.model.startswith("openrouter/")
    before = key_usage() if measure_key else None
    env = dict(os.environ)
    # The pinned task image and current KIT binary are amd64. Docker Desktop
    # on Apple Silicon needs an explicit platform rather than an ARM pull.
    env["DOCKER_DEFAULT_PLATFORM"] = "linux/amd64"
    env["PYTHONPATH"] = str(Path(__file__).resolve().parent) + os.pathsep + env.get("PYTHONPATH", "")
    start = time.monotonic()
    code = 1
    interrupted = False
    try:
        with (args.output / "harbor.log").open("w") as log:
            code = subprocess.run(command, env=env, stdout=log, stderr=subprocess.STDOUT).returncode
    except KeyboardInterrupt:
        interrupted = True
        code = 130
    finally:
        after = key_usage() if measure_key else None
        delta = after - before if before is not None and after is not None and after >= before else None
        trials = trial_results(args.output)
        infrastructure_ok = len(trials) == 1 and not trials[0]["exception_type"] and bool(trials[0]["finished_at"])
        report = {
            "exit_code": code, "interrupted": interrupted,
            "infrastructure_ok": infrastructure_ok,
            "trials": trials,
            "elapsed_seconds": time.monotonic() - start,
            "openrouter_key_usage_before_usd": before,
            "openrouter_key_usage_after_usd": after,
            "openrouter_key_usage_delta_usd": delta,
            "billing_note": "Key-wide change; may lag and includes concurrent use of the same key. "
                            "A zero delta does not prove the task was free. Compare kit-usage.json.",
            "task_results": [str(p.relative_to(args.output))
                             for p in sorted((args.output / "jobs").rglob("result.json"))],
        }
        if local_model or args.oracle:
            report["model_api_charge_usd"] = 0
            report["billing_note"] = ("Reference solution: no model inference." if args.oracle else
                                      "Local inference: no hosted model API charge; electricity not measured.")
        (args.output / "pilot.json").write_text(json.dumps(report, indent=2) + "\n")
        print(json.dumps(report, indent=2))
    # Harbor can exit zero even with trial exceptions. A valid failing task grade
    # remains a completed evaluation; infrastructure exceptions return nonzero.
    return code or (0 if infrastructure_ok else 1)


if __name__ == "__main__":
    sys.exit(main())
