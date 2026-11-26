#!/usr/bin/env python3
"""Compare canonical trial results; separate KIT bootstrap failures from inference."""

import argparse
import datetime as dt
import hashlib
import json
import statistics
from pathlib import Path


def duration(row, phase):
    value = row.get(phase) or {}
    if not value.get("started_at") or not value.get("finished_at"):
        return None
    return (dt.datetime.fromisoformat(value["finished_at"])
            - dt.datetime.fromisoformat(value["started_at"])).total_seconds()


def analyze(root, repairs=None):
    report = json.loads((root / "report.json").read_text())
    selected_cells = report["cells"]
    original_analysis = None
    repair_report = None
    if repairs is not None:
        original_analysis = analyze(root)
        repair_report = json.loads((repairs / "report.json").read_text())
        if repair_report["status"] != "completed" or repair_report["model_digest"] != report["model_digest"]:
            raise ValueError("Repair run incomplete or model digest changed")
        expected = {task for task, pair in original_analysis["tasks"].items()
                    if pair["kit"]["classification"] != "agent_trial"}
        replacements = {c["task"]: c for c in repair_report["cells"]}
        if (set(replacements) != expected or len(repair_report["cells"]) != len(expected)
                or any(c["harness"] != "kit" for c in repair_report["cells"])):
            raise ValueError("Repair must replace exactly the original pre-inference KIT failures")
        selected_cells = []
        for cell in report["cells"]:
            if cell["harness"] == "kit" and cell["task"] in replacements:
                cell = dict(replacements[cell["task"]])
                cell["local_repair_output"] = str(repairs / Path(cell["output"]).name)
            selected_cells.append(cell)
        for task, integrity in repair_report["baseline_integrity"].items():
            pair = original_analysis["tasks"][task]
            for harness, key in (("kit", "original_kit"), ("terminus-2", "terminus")):
                actual = hashlib.sha256(Path(pair[harness]["trial_result"]).read_bytes()).hexdigest()
                if actual != integrity[key + "_sha256"]:
                    raise ValueError("Original baseline result changed: " + task + "/" + harness)
    rows = []
    oracles = []
    for cell in selected_cells:
        if cell.get("local_repair_output"):
            output = Path(cell["local_repair_output"])
        else:
            output = root.parent / "kit-local-01" if cell.get("reused_pilot") else root / Path(cell["output"]).name
        if len(cell.get("trials", [])) != 1:
            raise ValueError("Missing or duplicate trial: " + str(output))
        path = output / cell["trials"][0]["path"]
        trial = json.loads(path.read_text())
        error = trial.get("exception_info") or {}
        usage = trial.get("agent_result") or {}
        kit = (usage.get("metadata") or {}).get("kit") or {}
        reward = ((trial.get("verifier_result") or {}).get("rewards") or {}).get("reward")
        classification = "agent_trial"
        if cell["harness"] == "kit":
            if error.get("exception_type") == "AgentSetupTimeoutError":
                classification = "setup_timeout"
            elif "python3: command not found" in error.get("exception_message", "") and kit.get("provider_turns") == 0:
                classification = "bootstrap_missing_python3"
        row = {
            "task": cell["task"], "harness": cell["harness"], "reward": reward,
            "reward_valid": trial.get("reward_valid"), "exception_type": error.get("exception_type"),
            "classification": classification, "reused_pilot": bool(cell.get("reused_pilot")),
            "repair_trial": bool(cell.get("local_repair_output")),
            "agent_seconds": duration(trial, "agent_execution"),
            "setup_seconds": duration(trial, "agent_setup"),
            "verifier_seconds": duration(trial, "verifier"),
            "wall_seconds": (dt.datetime.fromisoformat(trial["finished_at"])
                             - dt.datetime.fromisoformat(trial["started_at"])).total_seconds(),
            "input_tokens": usage.get("n_input_tokens"), "output_tokens": usage.get("n_output_tokens"),
            "reported_cache_tokens": usage.get("n_cache_tokens"),
            "context_windows": kit.get("context_windows"),
            "trial_result": str(path.resolve()),
        }
        (oracles if cell["harness"] == "oracle" else rows).append(row)
    task_map = {task: {row["harness"]: row for row in rows if row["task"] == task}
                for task in report["tasks"]}
    paired = [task for task, pair in task_map.items()
              if len(pair) == 2 and all(r["classification"] == "agent_trial" for r in pair.values())]
    summary = {}
    paired_summary = {}
    for harness in report["harnesses"]:
        subset = [row for row in rows if row["harness"] == harness]
        valid = [row for row in subset if row["classification"] == "agent_trial"]
        summary[harness] = {
            "planned": len(report["tasks"]), "recorded": len(subset), "agent_trials": len(valid),
            "raw_verifier_passes": sum(row["reward"] == 1 and row["reward_valid"] is True for row in subset),
            "clean_successes": sum(row["reward"] == 1 and not row["exception_type"] for row in subset),
            "clean_finishes_including_failures": sum(not row["exception_type"] for row in subset),
            "agent_timeouts": sum(row["exception_type"] == "AgentTimeoutError" for row in subset),
            "bootstrap_missing_python3": sum(row["classification"] == "bootstrap_missing_python3" for row in subset),
            "setup_timeouts": sum(row["classification"] == "setup_timeout" for row in subset),
            "model_api_charge_usd": 0,
        }
        matched = [task_map[task][harness] for task in paired]
        paired_summary[harness] = {
            "tasks": len(matched), "verifier_passes": sum(row["reward"] == 1 for row in matched),
            "clean_successes": sum(row["reward"] == 1 and not row["exception_type"] for row in matched),
            "agent_timeouts": sum(row["exception_type"] == "AgentTimeoutError" for row in matched),
            "total_agent_seconds_including_timeouts_and_failures": sum(row["agent_seconds"] for row in matched),
            "total_wall_seconds_including_timeouts_and_failures": sum(row["wall_seconds"] for row in matched),
            "mean_setup_seconds": statistics.mean(row["setup_seconds"] for row in matched),
            "median_agent_seconds_including_timeouts_and_failures": statistics.median(row["agent_seconds"] for row in matched),
        }
    clean_common = [task for task in paired if all(row["reward"] == 1 and not row["exception_type"]
                                                  for row in task_map[task].values())]
    clean_speed = []
    for task in clean_common:
        kit, term = task_map[task]["kit"], task_map[task]["terminus-2"]
        clean_speed.append({"task": task, "kit_agent_seconds": kit["agent_seconds"],
                            "terminus_agent_seconds": term["agent_seconds"],
                            "kit_wall_seconds": kit["wall_seconds"], "terminus_wall_seconds": term["wall_seconds"],
                            "terminus_agent_speedup": kit["agent_seconds"] / term["agent_seconds"],
                            "terminus_end_to_end_speedup": kit["wall_seconds"] / term["wall_seconds"],
                            "kit_output_tokens": kit["output_tokens"], "terminus_output_tokens": term["output_tokens"]})
    result = {
        "campaign_status": report["status"], "started_at": report["started_at"], "finished_at": report["finished_at"],
        "elapsed_seconds": (dt.datetime.fromisoformat(report["finished_at"])
                            - dt.datetime.fromisoformat(report["started_at"])).total_seconds(),
        "benchmark": report["dataset"], "model": report["local_model"], "model_digest": report["model_digest"],
        "overall": summary, "paired_tasks_without_KIT_bootstrap_failures": paired,
        "paired": paired_summary, "shared_clean_success_speed": clean_speed,
        "tasks": task_map, "oracle_trials": oracles,
        "limitations": [
            "Four KIT trials never reached inference because the adapter invoked python3 without installing it.",
            "A fifth KIT trial exhausted the 360-second runtime-install setup budget before inference.",
            "These five are integration failures; raw 2/10 versus 4/10 is not a clean comparison of agent/model capability.",
            "Matched subset is a post-run diagnostic subset, not a replacement benchmark score.",
            "One attempt per selected task, one local MLX nvfp4 model, amd64 task commands emulated on Apple Silicon.",
            "A valid verifier pass can coexist with an agent timeout; clean successes are reported separately.",
            "Timeout durations are censored, and failed early exits are not speed wins.",
            "KIT and Terminus-2 have different token/cache/timing telemetry. Zero reported cache tokens in Terminus-2 does not establish no cache reuse.",
            "Interrupted requests and missing KIT chess usage make an aggregate tokens-per-second ranking unreliable.",
            "The original KIT Git pilot is reused, preceding the overnight campaign.",
        ],
    }
    if repair_report is not None:
        result["repair_run"] = {
            "status": repair_report["status"], "started_at": repair_report["started_at"],
            "finished_at": repair_report["finished_at"], "replaced_tasks": sorted(replacements),
            "setup_timeout_seconds": repair_report["setup_timeout_seconds"],
            "selection_rule": "Replace all five pre-inference failures with designated repair outcomes; never choose the better result.",
            "terminus_rerun": False,
        }
        result["original_overall"] = original_analysis["overall"]
        result["limitations"][:4] = [
            "The original campaign had five KIT bootstrap/setup failures; these are replaced by the five designated repair outcomes, irrespective of score.",
            "Original trial files and all Terminus-2 baseline results are preserved and checksum-verified.",
            "Repairs change installation and setup budget only, not the KIT binary, local weights, task instructions/tests or agent/verifier limits.",
            "Repair trials ran later than the original baseline; this remains a small, single-attempt comparison, not a definitive ranking.",
        ]
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("results", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--repairs", type=Path, help="Completed five-cell KIT repair run to overlay without selecting best scores")
    args = parser.parse_args()
    result = analyze(args.results.resolve(), args.repairs.resolve() if args.repairs else None)
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps({key: result[key] for key in ("campaign_status", "overall", "paired", "shared_clean_success_speed")}, indent=2))
