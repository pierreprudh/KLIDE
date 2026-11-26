#!/usr/bin/env python3
"""Frozen, sequential KIT / official OpenCode V2 comparison on the same local weights."""
import argparse
import datetime as dt
import fcntl
import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import time
import tomllib
import urllib.request
from pathlib import Path

import overnight
from comparison_proxy import ALIAS
from apt_profile import APT_SNAPSHOT, CA_BUNDLE_SHA256
from overnight import TASKS, DIGEST, MODEL, save, utcnow
from run_one import trial_results

OPENCODE_VERSION = "2.4.2"
OPENCODE_SHA = "523b1502d1d556998b0904235cef65eb1d8cf8362b4e2faa7ae7a170c9a44cd4"
# These patterns are conservative flags for human review, not a certificate of integrity.
REFERENCE = re.compile(r"(?:terminal-bench|terminal_bench|tbench)[^\s\"']{0,300}(?:solution|solve\.sh)|(?:github|raw\.githubusercontent)\.[^\s\"']{0,300}/(?:solution|solutions)/|/tests/test_outputs\.py", re.I)


def opencode_config():
    return {
        "model": "kitlocal/" + ALIAS,
        "small_model": "kitlocal/" + ALIAS,
        "providers": {"kitlocal": {
            "name": "Frozen local Qwen", "package": "@opencode/ai/providers/openai-compatible",
            "settings": {"baseURL": "http://host.docker.internal:11435/v1"},
            "body": {"reasoning_effort": "none", "max_tokens": 8192, "temperature": 0.7, "seed": 42},
            "models": {ALIAS: {"modelID": ALIAS, "name": ALIAS,
                               "capabilities": {"tools": True, "input": ["text", "image"], "output": ["text"]},
                               "limit": {"context": 32768, "output": 8192}}},
        }},
        "agents": {"build": {"steps": 50}},
        "policies": [{"action": "subagent", "resource": "*", "effect": "deny"}],
    }


def command(root, task, harness, out, binary_sha):
    args = [str(root / ".venv/bin/harbor"), "run", "--path", str(root / "tasks" / task),
            "--env", "docker", "--n-tasks", "1", "--n-attempts", "1", "--n-concurrent", "1",
            "--max-retries", "0", "--jobs-dir", str(out / "jobs"),
            "--extra-instruction-path", str(root / "comparison-instructions.txt")]
    if harness == "kit":
        timeout = int(tomllib.loads((root / "tasks" / task / "task.toml").read_text())["agent"]["timeout_sec"])
        options = {"binary_path": str(root / "build-budget-v2/klide-linux-x86_64"),
                   "binary_sha256": binary_sha, "max_turns": 50, "timeout_secs": timeout - 5,
                   "finalization_reserve_secs": 60, "command_timeout_secs": 60,
                   "max_output_tokens": 8192, "context_window": 32768, "reasoning": "off", "local_api_port": 11435}
        args += ["--agent", "kit_agent:KitAgent", "--model", "ollama/" + ALIAS]
    elif harness == "opencode":
        options = {"binary_path": str(root / "bin/opencode-v2-2.4.2-linux-x86_64"),
                   "binary_sha256": OPENCODE_SHA, "version": OPENCODE_VERSION,
                   "opencode_config": opencode_config()}
        args += ["--agent", "opencode_local:LocalOpenCode", "--model", "kitlocal/" + ALIAS,
                 "--sm", "--ae", "OPENCODE_DISABLE_FREE_MODELS=1", "--ae", "DO_NOT_TRACK=1"]
    else:
        raise ValueError("Unknown comparison harness")
    for key, value in options.items():
        args += ["--ak", key + "=" + (json.dumps(value) if not isinstance(value, str) else value)]
    return args


def audit(out):
    flags = []
    # Inspect tool requests only. The shared instruction itself mentions forbidden
    # resources, so scanning whole transcripts would flag every honest attempt.
    for path in (out / "jobs").rglob("kit-events.jsonl"):
        for line_no, line in enumerate(path.read_text().splitlines(), 1):
            try:
                row = json.loads(line)
                row = row.get("event", row)
                if row.get("type") == "tool_call_started" and REFERENCE.search(json.dumps(row.get("input", {}))):
                    flags.append({"file": str(path.relative_to(out)), "line": line_no})
            except (ValueError, AttributeError):
                continue
    for path in (out / "jobs").rglob("opencode-v2.txt"):
        for line_no, line in enumerate(path.read_text().splitlines(), 1):
            try:
                row = json.loads(line)
                part = row.get("part") or {}
                if row.get("type") == "tool_use" and REFERENCE.search(json.dumps((part.get("state") or {}).get("input", {}))):
                    flags.append({"file": str(path.relative_to(out)), "line": line_no})
            except (ValueError, AttributeError):
                continue
    return {"reference_retrieval_flags": flags,
            "status": "review_required" if flags else "no_reference_pattern_detected",
            "limitation": "Heuristic tool-request scan; passing traces still require human integrity review"}


def annotate(cell):
    out = Path(cell["output"])
    cell["integrity"] = audit(out)
    cell["internal_deadline"] = False
    for path in (out / "jobs").rglob("kit-usage.json"):
        usage = json.loads(path.read_text())
        cell["internal_deadline"] |= any((e or {}).get("code") == "run_deadline" for e in usage.get("run_errors", []))
    for trial in cell["trials"]:
        raw = json.loads((out / trial["path"]).read_text())
        execution = raw.get("agent_execution") or {}
        def duration(value):
            if value.get("started_at") and value.get("finished_at"):
                return (dt.datetime.fromisoformat(value["finished_at"]) - dt.datetime.fromisoformat(value["started_at"])).total_seconds()
        trial["agent_seconds"] = duration(execution)
        trial["setup_seconds"] = duration(raw.get("agent_setup") or {})
    save(out / "cell.json", cell)
    return cell


def aggregates(cells):
    result = {}
    for harness in ("kit", "opencode"):
        rows = [c for c in cells if c["harness"] == harness]
        scored = [(c, t) for c in rows for t in c["trials"] if t.get("reward_valid") is True]
        result[harness] = {
            "recorded_tasks": len(rows), "scored_tasks": len(scored),
            "verifier_passes": sum((t.get("rewards") or {}).get("reward") == 1 for _, t in scored),
            "clean_passes": sum((t.get("rewards") or {}).get("reward") == 1 and not t.get("exception_type") and not c["internal_deadline"] for c, t in scored),
            "agent_timeouts": sum(t.get("exception_type") == "AgentTimeoutError" for c in rows for t in c["trials"]),
            "internal_deadlines": sum(c["internal_deadline"] for c in rows),
            "integrity_review_required": sum(bool(c["integrity"]["reference_retrieval_flags"]) for c in rows),
            "model_api_charge_usd": 0,
        }
    return result


def local_post(path, body, timeout=120):
    request = urllib.request.Request("http://127.0.0.1:11434" + path,
        data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(request, timeout=timeout))


def reset_local_model():
    started = time.monotonic()
    unload = local_post("/api/generate", {"model": ALIAS, "keep_alive": 0, "stream": False})
    if unload.get("done_reason") != "unload" or unload.get("eval_count") not in (None, 0):
        raise RuntimeError("Evaluation model did not unload without inference")
    # Ollama acknowledges an unload before an active/cancelled runner has
    # necessarily disappeared from /api/ps. Wait for that observable boundary
    # before loading fresh weights; never overlap the next scored conversation.
    unload_deadline = time.monotonic() + 120
    while True:
        inventory = json.load(urllib.request.urlopen("http://127.0.0.1:11434/api/ps", timeout=5))
        if not any(model.get("name") == ALIAS for model in inventory.get("models", [])):
            break
        if time.monotonic() >= unload_deadline:
            raise RuntimeError("Evaluation model still loaded after bounded unload wait")
        time.sleep(0.25)
    load = local_post("/api/generate", {"model": ALIAS, "keep_alive": -1, "stream": False,
                                       "options": {"num_ctx": 32768}})
    if load.get("done_reason") != "load" or load.get("eval_count") not in (None, 0):
        raise RuntimeError("Model warmup unexpectedly generated tokens")
    return {"model": ALIAS, "unload_done_reason": unload["done_reason"],
            "load_done_reason": load["done_reason"], "inference_tokens": 0,
            "elapsed_seconds": time.monotonic() - started, "model_api_charge_usd": 0}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--resume-from", type=Path, help="Retain all already-executed cells with identical settings; never best-of")
    parser.add_argument("--tasks", nargs="+", choices=TASKS, default=TASKS)
    args = parser.parse_args()
    root, campaign = args.root.resolve(), args.output.resolve()
    campaign.mkdir(parents=True, exist_ok=True)
    if (campaign / "report.json").exists():
        parser.error("Campaign already exists; no duplicate attempts")
    lock = (root / ".overnight.lock").open("a+")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    ca_bundle = root / "ubuntu-bootstrap-ca.crt"
    if not ca_bundle.exists() or hashlib.sha256(ca_bundle.read_bytes()).hexdigest() != CA_BUNDLE_SHA256:
        raise RuntimeError("Prepare the pinned public Ubuntu CA bootstrap bundle before starting")
    overnight.model_metadata()  # exact original weights digest; no fallback
    alias = json.load(urllib.request.urlopen("http://127.0.0.1:11434/api/show", data=json.dumps({"model": ALIAS}).encode(), timeout=15))
    tags = json.load(urllib.request.urlopen("http://127.0.0.1:11434/api/tags", timeout=15))["models"]
    alias_digest = next(m["digest"] for m in tags if m.get("name") == ALIAS)
    if alias_digest != "7823559321e1afee073b96304b880e647cb4bd8621f2dde5ef3931a3b32d5e9c":
        raise RuntimeError("Evaluation alias changed; no fallback")
    if "32768" not in alias.get("parameters", ""):
        raise RuntimeError("Evaluation alias context differs")
    binary_path = root / "build-budget-v2/klide-linux-x86_64"
    marker = root / "build-budget-v2/binary.sha256"
    if not marker.exists():
        raise RuntimeError("KIT v2 build must finish before the comparison starts")
    binary_sha = hashlib.sha256(binary_path.read_bytes()).hexdigest()
    if marker.read_text().split()[0] != binary_sha:
        raise RuntimeError("KIT v2 checksum marker differs")
    report = {"started_at": utcnow(), "status": "running", "tasks": args.tasks,
              "source_model": MODEL, "source_model_digest": DIGEST, "evaluation_alias": ALIAS, "evaluation_alias_digest": alias_digest,
              "kit_binary_sha256": binary_sha, "opencode_version": OPENCODE_VERSION,
              "opencode_sha256": OPENCODE_SHA, "profile": {"context": 32768, "output": 8192,
              "thinking": False, "temperature": 0.7, "seed": 42, "turn_cap": 50,
              "model_vision_advertised": True, "apt_snapshot": APT_SNAPSHOT,
              "cache_policy": "fresh conversation cache, warm model weights before every trial",
              "task_limits": "Unchanged official task.toml; KIT internal deadline ends 5s earlier for cleanup"},
              "cells": [], "model_api_charge_usd": 0, "current": None}
    if args.resume_from:
        previous = json.loads((args.resume_from.resolve() / "report.json").read_text())
        for key in ["tasks", "source_model_digest", "evaluation_alias_digest", "kit_binary_sha256", "opencode_version", "opencode_sha256", "profile"]:
            if previous.get(key) != report.get(key):
                raise RuntimeError("Cannot resume changed execution settings: " + key)
        if (args.resume_from / "source/comparison-instructions.txt").read_bytes() != (root / "comparison-instructions.txt").read_bytes():
            raise RuntimeError("Cannot resume changed common instructions")
        report["resumed_from"] = str(args.resume_from.resolve())
        report["retained_cells"] = []
        report["discarded_preexecution_cells"] = []
        for cell in previous["cells"]:
            if len(cell.get("trials", [])) != 1:
                raise RuntimeError("Ambiguous previous trial")
            raw_path = Path(cell["output"]) / cell["trials"][0]["path"]
            raw = json.loads(raw_path.read_text())
            if not (raw.get("agent_execution") or {}).get("started_at"):
                report["discarded_preexecution_cells"].append({"task": cell["task"], "harness": cell["harness"], "output": cell["output"]})
                continue
            # Preserve every executed outcome, including failures/timeouts.
            old_manifest = json.loads((Path(cell["output"]) / "manifest.json").read_text())
            task_root = root / "tasks" / cell["task"]
            hashes = {str(f.relative_to(task_root)): hashlib.sha256(f.read_bytes()).hexdigest()
                      for f in sorted(task_root.rglob("*")) if f.is_file()}
            if hashes != old_manifest["task_files_sha256"]:
                raise RuntimeError("Cannot resume changed task " + cell["task"])
            report["cells"].append(cell)
            report["retained_cells"].append({"task": cell["task"], "harness": cell["harness"],
                                              "result_sha256": hashlib.sha256(raw_path.read_bytes()).hexdigest(), "output": cell["output"]})
        report["aggregates"] = aggregates(report["cells"])
    save(campaign / "report.json", report)
    # Preserve the exact adapter/profile used even if the checkout changes later.
    import shutil
    snapshot = campaign / "source"
    snapshot.mkdir()
    for name in ["kit_agent.py", "opencode_local.py", "compare_opencode.py", "comparison_proxy.py", "comparison-instructions.txt", "overnight.py", "run_one.py", "opencode-pin.json", "local-comparison-model.json", "apt_profile.py", "analyze_opencode.py", "ubuntu-bootstrap-ca.crt"]:
        shutil.copy2(root / name, snapshot / name)
    if (root / "kit-deps-cache-manifest.json").exists():
        shutil.copy2(root / "kit-deps-cache-manifest.json", snapshot / "kit-deps-cache-manifest.json")
    if (root / "build-budget-v2/source-manifest.json").exists():
        shutil.copy2(root / "build-budget-v2/source-manifest.json", snapshot / "kit-source-manifest.json")
    proxy_log = campaign / "model-requests.jsonl"
    proxy = subprocess.Popen([sys.executable, str(root / "comparison_proxy.py"), "--log", str(proxy_log)], cwd=root,
                             stdout=subprocess.DEVNULL, stderr=(campaign / "proxy-stderr.log").open("w"))
    def notify(current):
        report["current"] = current
        save(campaign / "report.json", report)
    old_command = overnight.command
    overnight.command = lambda r, t, h, o: command(r, t, h, o, binary_sha)
    signal.signal(signal.SIGTERM, lambda *_: setattr(overnight, "STOP", True))
    signal.signal(signal.SIGINT, lambda *_: setattr(overnight, "STOP", True))
    try:
        for attempt in range(50):
            if proxy.poll() is not None:
                raise RuntimeError("Audit proxy failed to start")
            try:
                urllib.request.urlopen("http://127.0.0.1:11435/api/version", timeout=2).read()
                break
            except OSError:
                time.sleep(0.1)
        else:
            raise RuntimeError("Audit proxy not reachable")
        campaign_deadline = time.time() + 12 * 3600
        for index, task in enumerate(args.tasks):
            order = ("opencode", "kit") if index % 2 == 0 else ("kit", "opencode")
            for harness in order:
                if any(c["task"] == task and c["harness"] == harness for c in report["cells"]):
                    continue
                if overnight.STOP:
                    raise RuntimeError("Campaign interrupted")
                warmup = reset_local_model()
                warmups = campaign / "warmups"
                warmups.mkdir(exist_ok=True)
                save(warmups / (task + "--" + harness + ".json"), warmup)
                cell = annotate(overnight.run_cell(root, campaign, task, harness, campaign_deadline, notify, setup_limit=1200))
                report["cells"].append(cell)
                report["aggregates"] = aggregates(report["cells"])
                save(campaign / "report.json", report)
                print(json.dumps({"task": task, "harness": harness, "trials": cell["trials"], "integrity": cell["integrity"]["status"]}), flush=True)
                # A broken integration must not consume the other nineteen trials.
                if len(cell["trials"]) != 1:
                    raise RuntimeError("Missing trial result")
                result = json.loads((Path(cell["output"]) / cell["trials"][0]["path"]).read_text())
                if not (result.get("agent_execution") or {}).get("started_at"):
                    raise RuntimeError("Agent failed before execution; stopping for repair")
        report["status"] = "completed"
    except BaseException as error:
        report["status"] = "interrupted" if overnight.STOP else "failed"
        report["error"] = {"type": type(error).__name__, "message": str(error)}
        raise
    finally:
        overnight.command = old_command
        proxy.terminate()
        try:
            proxy.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proxy.kill(); proxy.wait()
        try:
            local_post("/api/generate", {"model": ALIAS, "keep_alive": 0, "stream": False}, timeout=15)
        except Exception as cleanup_error:
            report["model_unload_error"] = type(cleanup_error).__name__
        report["current"] = None
        report["finished_at"] = utcnow()
        save(campaign / "report.json", report)
        # Paired clean-pass timings are shown task by task; no censored TPS winner.
        lines = ["# KIT / OpenCode local comparison", "", "Status: " + report["status"], "",
                 "| Harness | Passes | Clean passes | External timeouts | Internal deadlines |", "|---|---:|---:|---:|---:|"]
        for harness, row in aggregates(report["cells"]).items():
            lines.append(f"| {harness} | {row['verifier_passes']}/{row['scored_tasks']} | {row['clean_passes']} | {row['agent_timeouts']} | {row['internal_deadlines']} |")
        lines += ["", "All scores are provisional pending integrity review. One attempt per selected task; no leaderboard claim.",
                  "", "| Task | Harness | Reward | Agent seconds | Setup seconds | Exception |", "|---|---|---:|---:|---:|---|"]
        for cell in report["cells"]:
            for trial in cell["trials"]:
                lines.append(f"| {cell['task']} | {cell['harness']} | {(trial.get('rewards') or {}).get('reward')} | {trial.get('agent_seconds')} | {trial.get('setup_seconds')} | {trial.get('exception_type') or ''} |")
        (campaign / "comparison.md").write_text("\n".join(lines) + "\n")
        try:
            from analyze_opencode import analyze
            save(campaign / "comparison.json", analyze(report))
        except Exception as analysis_error:
            report["analysis_error"] = {"type": type(analysis_error).__name__, "message": str(analysis_error)}
            save(campaign / "report.json", report)


if __name__ == "__main__":
    main()
