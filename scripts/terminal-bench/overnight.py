#!/usr/bin/env python3
"""Bounded, sequential local-only KIT / Terminus-2 benchmark campaign."""

import argparse
import datetime as dt
import fcntl
import hashlib
import json
import os
import random
import signal
import shutil
import subprocess
import sys
import time
import tomllib
import urllib.request
from pathlib import Path

from run_one import trial_results


MODEL = "ontraak/qwen3.8-27b-mlx:128k"
DIGEST = "437bdd01f3fb3d4138580b50b6db6dc1b4449bb3c3983ef864dc8d2fcdbeac69"
BINARY_SHA = "19aeb0014571cd975a57ce22629d6abdf56f4f3c2bf42b29fcb5d71fd141325c"
TASKS = ["git-multibranch", "db-wal-recovery", "git-leak-recovery", "regex-log",
         "constraints-scheduling", "extract-elf", "write-compressor",
         "polyglot-rust-c", "overfull-hbox", "chess-best-move"]
STOP = False


def utcnow():
    return dt.datetime.now(dt.timezone.utc).isoformat()


def save(path, data):
    temporary = path.with_suffix(path.suffix + ".tmp")
    with temporary.open("w") as stream:
        json.dump(data, stream, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(path)


def oracle_passed(rows):
    return (len(rows) == 1 and rows[0].get("reward_valid") is True
            and (rows[0].get("rewards") or {}).get("reward") == 1)


def aggregates(cells):
    output = {}
    for harness in ("kit", "terminus-2"):
        rows = [c for c in cells if c["harness"] == harness]
        trials = [c["trials"][0] for c in rows if len(c.get("trials", [])) == 1]
        scored = [r for r in trials if r.get("reward_valid") is True and r.get("rewards")]
        output[harness] = {
            "planned_tasks": len(TASKS), "recorded_cells": len(rows), "scored_tasks": len(scored),
            "verifier_passes": sum(r["rewards"].get("reward") == 1 for r in scored),
            "clean_finishes": sum(bool(r.get("finished_at")) and not r.get("exception_type") for r in trials),
            "agent_timeouts": sum(r.get("exception_type") == "AgentTimeoutError" for r in trials),
            "unscored_or_missing": len(TASKS) - len(scored),
            "model_api_charge_usd": 0,
        }
    return output


def command(root, task, harness, out):
    args = [str(root / ".venv/bin/harbor"), "run", "--path", str(root / "tasks" / task),
            "--env", "docker", "--n-tasks", "1", "--n-attempts", "1",
            "--n-concurrent", "1", "--max-retries", "0", "--jobs-dir", str(out / "jobs")]
    if harness == "oracle":
        return args + ["--agent", "oracle"]
    if harness == "kit":
        return args + ["--agent", "kit_agent:KitAgent", "--model", "ollama/" + MODEL,
                       "--ak", "binary_path=" + str(root / "bin/klide-linux-x86_64"),
                       "--ak", "binary_sha256=" + BINARY_SHA, "--ak", "max_turns=50"]
    if harness != "terminus-2":
        raise ValueError("Unknown harness")
    info = {"max_input_tokens": 32768, "max_output_tokens": 8192,
            "input_cost_per_token": 0, "output_cost_per_token": 0,
            "cache_read_input_token_cost": 0, "cache_creation_input_token_cost": 0}
    return args + ["--agent", "terminus-2", "--model", "ollama_chat/" + MODEL,
                   "--ak", "api_base=http://127.0.0.1:11434", "--ak", "max_turns=50",
                   "--ak", "llm_kwargs=" + json.dumps({"num_ctx": 32768}),
                   "--ak", "model_info=" + json.dumps(info),
                   "--ak", "record_terminal_session=false"]


def model_metadata():
    with urllib.request.urlopen("http://127.0.0.1:11434/api/tags", timeout=10) as response:
        models = json.load(response)["models"]
    entry = next((m for m in models if m.get("name") == MODEL), None)
    if not entry or entry.get("digest") != DIGEST:
        raise RuntimeError("Selected local model missing or digest changed; no fallback permitted")
    return entry


def terminate(child):
    for sig, wait in ((signal.SIGINT, 60), (signal.SIGTERM, 20), (signal.SIGKILL, 10)):
        if child.poll() is not None:
            return
        try:
            os.killpg(child.pid, sig)
            child.wait(timeout=wait)
            return
        except ProcessLookupError:
            return
        except subprocess.TimeoutExpired:
            pass


def cleanup_owned(out):
    """Only this cell's uniquely labelled Compose projects; never global pruning."""
    for job in (out / "jobs").glob("*"):
        if not job.is_dir():
            continue
        for trial in job.iterdir():
            if not trial.is_dir() or "__" not in trial.name:
                continue
            project = trial.name.lower()
            result = subprocess.run(["docker", "ps", "-aq", "--filter",
                                     "label=com.docker.compose.project=" + project],
                                    capture_output=True, text=True, timeout=30)
            ids = result.stdout.split()
            if ids:
                subprocess.run(["docker", "rm", "-f", *ids], check=True, timeout=60)


def run_cell(root, campaign, task, harness, deadline, notify, setup_limit=None):
    if harness != "oracle":
        model_metadata()
    out = campaign / (task + "--" + harness)
    out.mkdir(exist_ok=False)
    args = command(root, task, harness, out)
    config = tomllib.loads((root / "tasks" / task / "task.toml").read_text())
    task_hashes = {str(p.relative_to(root / "tasks" / task)): hashlib.sha256(p.read_bytes()).hexdigest()
                   for p in sorted((root / "tasks" / task).rglob("*")) if p.is_file()}
    save(out / "manifest.json", {"command": args, "task_files_sha256": task_hashes,
                                 "model_api_charge_usd": 0, "harness": harness, "task": task})
    # Setup/watchdog bounds do not increase the benchmark's agent or verifier limits.
    if setup_limit is None:
        if harness == "kit":
            from kit_agent import KitAgent
            setup_limit = KitAgent.DEFAULT_SETUP_TIMEOUT_SEC
        else:
            setup_limit = 360
    cell_limit = (config["agent"]["timeout_sec"] + config["verifier"]["timeout_sec"]
                  + config["environment"].get("build_timeout_sec", 600) + setup_limit + 180)
    stop_at = min(deadline, time.time() + cell_limit)
    env = {k: v for k, v in os.environ.items()
           if not any(word in k.upper() for word in ("API_KEY", "ACCESS_TOKEN", "AUTH_TOKEN"))}
    env.update({"DOCKER_DEFAULT_PLATFORM": "linux/amd64", "PYTHONPATH": str(root),
                "LITELLM_LOCAL_MODEL_COST_MAP": "True", "PYTHONUNBUFFERED": "1"})
    started = time.monotonic()
    notify({"task": task, "harness": harness, "output": str(out), "started_at": utcnow()})
    interrupted = False
    with (out / "harbor.log").open("w") as log:
        child = subprocess.Popen(args, cwd=root, env=env, stdout=log, stderr=subprocess.STDOUT,
                                 start_new_session=True)
        try:
            while child.poll() is None:
                if STOP or time.time() >= stop_at:
                    interrupted = True
                    terminate(child)
                    break
                try:
                    child.wait(timeout=min(15, max(0.1, stop_at - time.time())))
                except subprocess.TimeoutExpired:
                    pass
        finally:
            if child.poll() is None:
                terminate(child)
    cleanup_owned(out)
    try:
        trials = trial_results(out)
    except (ValueError, OSError) as error:
        trials = []
        save(out / "parse-error.json", {"type": type(error).__name__, "message": str(error)})
    cell = {"task": task, "harness": harness, "process_exit_code": child.returncode,
            "watchdog_interrupted": interrupted, "elapsed_seconds": time.monotonic() - started,
            "finished_at": utcnow(), "trials": trials, "output": str(out), "model_api_charge_usd": 0}
    save(out / "cell.json", cell)
    return cell


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--deadline", required=True, help="Absolute ISO-8601 time with timezone")
    args = parser.parse_args()
    root, campaign = args.root.resolve(), args.output.resolve()
    deadline = min(dt.datetime.fromisoformat(args.deadline).timestamp(), time.time() + 12 * 3600)
    if deadline <= time.time():
        parser.error("Deadline is in the past")
    campaign.mkdir(parents=True, exist_ok=True)
    if (campaign / "report.json").exists():
        parser.error("Campaign already started; refusing duplicate trials")
    lock = (root / ".overnight.lock").open("w")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    report = {"status": "starting", "started_at": utcnow(), "updated_at": utcnow(),
              "deadline_utc": dt.datetime.fromtimestamp(deadline, dt.timezone.utc).isoformat(),
              "dataset": "terminal-bench@2.0", "tasks": TASKS, "local_model": MODEL,
              "model_digest": DIGEST, "harnesses": ["kit", "terminus-2"], "attempts_per_cell": 1,
              "concurrency": 1, "retries": 0, "model_api_charge_usd": 0,
              "electricity_cost": "not measured", "cells": [], "skipped": [], "current": None,
              "notes": ["Feasibility-selected 10-task suite, not a full leaderboard score.",
                        "Original KIT Git pilot reused; no second attempt at that cell.",
                        "Native harness prompts/tools retained; nominal 32k local context. KIT may grow its working window; inspect reported windows.",
                        "Terminus-2 uses its native default context summarization and JSON parser.",
                        "All limits stay as declared by each task; valid verifier grade and agent exceptions reported independently."]}

    def persist(current=None):
        report["updated_at"] = utcnow()
        report["current"] = current
        report["aggregates"] = aggregates(report["cells"])
        save(campaign / "report.json", report)
        print(json.dumps({"status": report["status"], "current": current,
                          "recorded_cells": len(report["cells"])}), flush=True)

    def stop(signum, frame):
        global STOP
        STOP = True

    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, stop)
    persist()
    try:
        report["model_metadata"] = model_metadata()
        if hashlib.sha256((root / "bin/klide-linux-x86_64").read_bytes()).hexdigest() != BINARY_SHA:
            raise RuntimeError("KIT binary checksum mismatch")
        if "0.27.0" not in subprocess.check_output([str(root / ".venv/bin/harbor"), "--version"], text=True):
            raise RuntimeError("Harbor version mismatch")
        report["status"] = "running"
        pilot_out = root / "results/kit-local-01"
        original = trial_results(pilot_out)
        if len(original) != 1:
            raise RuntimeError("Original KIT pilot evidence missing")
        report["cells"].append({"task": "git-multibranch", "harness": "kit", "reused_pilot": True,
                                "trials": original, "output": str(pilot_out), "model_api_charge_usd": 0})
        rng = random.Random(20261125)
        for task in TASKS:
            if STOP or time.time() >= deadline:
                report["status"] = "stopped" if STOP else "deadline_reached"
                break
            if shutil.disk_usage(root).free < 25 * 1024**3:
                report["status"] = "stopped_low_disk"
                break
            model_metadata()  # Prevent silently switching to changed model weights.
            if task == "git-multibranch":
                oracle = trial_results(root / "results/oracle-01")
            else:
                ref = run_cell(root, campaign, task, "oracle", deadline, persist)
                report["cells"].append(ref)
                persist()
                oracle = ref["trials"]
            if not oracle_passed(oracle):
                report["skipped"].append({"task": task, "reason": "Official reference verifier did not pass; no model score claimed"})
                persist()
                continue
            order = ["terminus-2"] if task == "git-multibranch" else ["kit", "terminus-2"]
            if len(order) > 1:
                rng.shuffle(order)
            for harness in order:
                if STOP or time.time() >= deadline:
                    break
                if shutil.disk_usage(root).free < 25 * 1024**3:
                    raise RuntimeError("Low disk; stopping without pruning any images or production data")
                report["cells"].append(run_cell(root, campaign, task, harness, deadline, persist))
                persist()
        else:
            report["status"] = "completed"
        if STOP:
            report["status"] = "stopped"
        elif time.time() >= deadline:
            report["status"] = "deadline_reached"
    except Exception as error:
        report["status"] = "failed"
        report["error"] = {"type": type(error).__name__, "message": str(error)}
        raise
    finally:
        report["finished_at"] = utcnow()
        persist()
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()


if __name__ == "__main__":
    main()
