#!/usr/bin/env python3
"""Repair run: only the five KIT cells that failed before inference."""

import argparse
import datetime as dt
import fcntl
import hashlib
import json
import os
import shutil
import signal
import subprocess
import time
from pathlib import Path

import overnight
from kit_agent import KitAgent


TASKS = ["git-leak-recovery", "regex-log", "write-compressor", "polyglot-rust-c", "overfull-hbox"]


def tree_hashes(root):
    return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(root.rglob("*")) if p.is_file()}


def verify_original(root, source):
    report = json.loads((source / "report.json").read_text())
    if report["status"] != "completed" or report["model_digest"] != overnight.DIGEST:
        raise ValueError("Original campaign not complete or model digest differs")
    baseline = {}
    for task in TASKS:
        original = next(c for c in report["cells"] if c["task"] == task and c["harness"] == "kit")
        old = source / Path(original["output"]).name
        if len(original["trials"]) != 1:
            raise ValueError("Original KIT trial missing: " + task)
        trial = original["trials"][0]
        usage = trial.get("agent_usage") or {}
        turns = ((usage.get("metadata") or {}).get("kit") or {}).get("provider_turns", 0)
        if turns or trial["exception_type"] not in ("AgentSetupTimeoutError", "NonZeroAgentExitCodeError"):
            raise ValueError("Refusing to rerun a KIT cell that reached inference: " + task)
        old_hashes = json.loads((old / "manifest.json").read_text())["task_files_sha256"]
        if tree_hashes(root / "tasks" / task) != old_hashes:
            raise ValueError("Task content changed: " + task)
        term = next(c for c in report["cells"] if c["task"] == task and c["harness"] == "terminus-2")
        term_path = source / Path(term["output"]).name / term["trials"][0]["path"]
        original_path = old / trial["path"]
        baseline[task] = {
            "terminus_result": str(term_path), "terminus_sha256": hashlib.sha256(term_path.read_bytes()).hexdigest(),
            "original_kit_result": str(original_path),
            "original_kit_sha256": hashlib.sha256(original_path.read_bytes()).hexdigest(),
            "original_task_hashes": old_hashes,
        }
    return baseline


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    root, source, output = args.root.resolve(), args.source.resolve(), args.output.resolve()
    if (output / "report.json").exists():
        parser.error("Repair run already started; refusing duplicate attempts")
    lock = (root / ".overnight.lock").open("w")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    output.mkdir(parents=True, exist_ok=True)
    started = time.time()
    deadline = started + 8 * 3600
    report = {"status": "starting", "started_at": overnight.utcnow(), "finished_at": None,
              "tasks": TASKS, "harnesses": ["kit"], "baseline_source": str(source),
              "model": overnight.MODEL, "model_digest": overnight.DIGEST,
              "kit_binary_sha256": overnight.BINARY_SHA, "adapter": "kit-harbor-v2",
              "setup_timeout_seconds": KitAgent.DEFAULT_SETUP_TIMEOUT_SEC,
              "task_agent_and_verifier_limits": "unchanged from original task files",
              "attempts_per_repaired_cell": 1, "retries": 0, "concurrency": 1,
              "model_api_charge_usd": 0, "current": None, "cells": [],
              "notes": ["Only pre-inference KIT failures rerun; no Terminus-2 or valid KIT trials repeated.",
                        "Use every repair outcome when comparing, not the best of original and repair.",
                        "Install/setup overhead is separate from unchanged agent execution budgets."]}

    def persist(current=None):
        report["current"] = current
        report["updated_at"] = overnight.utcnow()
        overnight.save(output / "report.json", report)
        print(json.dumps({"status": report["status"], "current": current,
                          "completed_cells": len(report["cells"])}), flush=True)

    def stop(signum, frame):
        overnight.STOP = True

    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, stop)
    persist()
    try:
        report["baseline_integrity"] = verify_original(root, source)
        report["model_metadata"] = overnight.model_metadata()
        if hashlib.sha256((root / "bin/klide-linux-x86_64").read_bytes()).hexdigest() != overnight.BINARY_SHA:
            raise ValueError("KIT binary changed")
        if "0.27.0" not in subprocess.check_output([str(root / ".venv/bin/harbor"), "--version"], text=True):
            raise ValueError("Harbor version changed")
        report["status"] = "running"
        for task in TASKS:
            if overnight.STOP or time.time() >= deadline:
                report["status"] = "stopped" if overnight.STOP else "deadline_reached"
                break
            if shutil.disk_usage(root).free < 25 * 1024**3:
                raise RuntimeError("Low disk; no production data or images pruned")
            verify_original(root, source)
            cell = overnight.run_cell(root, output, task, "kit", deadline, persist)
            report["cells"].append(cell)
            persist()
            # Fail fast on bootstrap regressions; do not spend a fresh attempt on
            # every remaining task when the shared installation is still broken.
            trial = cell["trials"][0] if len(cell.get("trials", [])) == 1 else None
            if not trial or trial.get("exception_type") in ("AgentSetupTimeoutError", "AgentSetupError"):
                raise RuntimeError("KIT setup still failed on " + task + "; evidence retained")
            metadata = ((trial.get("agent_usage") or {}).get("metadata") or {}).get("kit") or {}
            if metadata.get("provider_turns", 0) == 0 and trial.get("exception_type") != "AgentTimeoutError":
                raise RuntimeError("KIT never reached a model turn on " + task + "; evidence retained")
        else:
            report["status"] = "completed"
        for data in report["baseline_integrity"].values():
            for field in ("terminus", "original_kit"):
                if hashlib.sha256(Path(data[field + "_result"]).read_bytes()).hexdigest() != data[field + "_sha256"]:
                    raise ValueError("Original result mutated: " + field)
    except Exception as error:
        report["status"] = "failed"
        report["error"] = {"type": type(error).__name__, "message": str(error)}
        raise
    finally:
        report["finished_at"] = overnight.utcnow()
        persist()
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()


if __name__ == "__main__":
    main()
