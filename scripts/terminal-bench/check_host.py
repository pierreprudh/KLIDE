#!/usr/bin/env python3
"""Read-only Mac benchmark-host readiness inventory; never starts inference."""

import json
import os
import platform
import shutil
import subprocess
import urllib.request
from pathlib import Path


os.environ["PATH"] = ":".join(["/opt/homebrew/bin", "/usr/local/bin",
                                    str(Path.home() / ".local/bin"),
                                    str(Path.home() / ".orbstack/bin"),
                                    os.environ.get("PATH", "")])


def command(argv, timeout=15):
    try:
        proc = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
        return {"exit_code": proc.returncode, "stdout": proc.stdout.strip()[:6500],
                "stderr": proc.stderr.strip()[:1000]}
    except (OSError, subprocess.TimeoutExpired) as error:
        return {"error": str(error)}


def models(port, path):
    try:
        # Host-local model metadata only: no prompt, inference or paid request.
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=3) as response:
            data = json.load(response)
        entries = data.get("models", data.get("data", []))
        return [{key: value for key, value in item.items()
                 if key in ("id", "name", "model", "size", "details", "context_length", "max_model_len")}
                for item in entries[:35]]
    except Exception as error:
        return {"unavailable": type(error).__name__}


report = {
    "hostname": platform.node(), "architecture": platform.machine(),
    "os": platform.platform(),
    "hardware": command(["sysctl", "hw.memsize", "hw.logicalcpu", "machdep.cpu.brand_string"]),
    "memory": command(["vm_stat"]),
    "swap": command(["sysctl", "vm.swapusage"]),
    "disk": command(["df", "-h", "/System/Volumes/Data"]),
    "load": command(["uptime"]),
    "tools": {name: shutil.which(name) for name in
              ("docker", "orb", "ollama", "uv", "python3", "harbor", "mlx_lm.server", "llama-server")},
    "apps": [name for name in ("Docker", "OrbStack", "Ollama", "LM Studio", "Llama")
             if (Path("/Applications") / (name + ".app")).exists()],
    "model_endpoints": {str(port): models(port, path) for port, path in
                        ((11434, "/api/tags"), (8080, "/v1/models"), (8081, "/v1/models"),
                         (1234, "/v1/models"), (9931, "/v1/models"))},
}
try:
    # Never include process arguments, which can contain credentials.
    proc = subprocess.run(["ps", "-axo", "pid=,pcpu=,rss=,comm="], capture_output=True, text=True)
    rows = [row.split(None, 3) for row in proc.stdout.splitlines() if row.strip()]
    report["largest_processes"] = sorted(rows, key=lambda row: int(row[2]), reverse=True)[:10]
except OSError as error:
    report["process_error"] = str(error)
docker = shutil.which("docker")
if not docker:
    bundled = Path("/Applications/Docker.app/Contents/Resources/bin/docker")
    docker = str(bundled) if bundled.exists() else None
if docker:
    report["docker_binary"] = docker
    try:
        # Only retain benchmark-relevant fields, not registry/user details.
        proc = subprocess.run([docker, "info", "--format",
            '{{json .}}'], capture_output=True, text=True, timeout=20)
        data = json.loads(proc.stdout)
        report["docker_info"] = {key: data.get(key) for key in
            ("ServerVersion", "OSType", "Architecture", "NCPU", "MemTotal", "ContainersRunning", "Images")}
    except Exception as error:
        report["docker_info"] = {"unavailable": type(error).__name__}
    report["docker_context"] = command([docker, "context", "show"])
    report["running_containers"] = command([docker, "ps", "--format", "{{.Names}}\t{{.Image}}\t{{.Status}}"])
for cache in (Path.home() / ".cache/huggingface/hub", Path.home() / ".lmstudio/models",
              Path.home() / ".ollama/models/manifests"):
    if cache.is_dir():
        report.setdefault("model_caches", {})[str(cache)] = sorted(p.name for p in cache.iterdir())[:50]
print(json.dumps(report, indent=2))
