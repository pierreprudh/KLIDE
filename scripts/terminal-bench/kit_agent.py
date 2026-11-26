"""Run the real KIT CLI inside Harbor's task container (Harbor 0.27.0)."""

import hashlib
import json
import os
import shlex
from pathlib import Path

from harbor.agents.installed.base import BaseInstalledAgent
from apt_profile import APT_SNAPSHOT, APT_UPDATE, APT_INSTALL, bootstrap_ca


KEYS = {
    "ollama": None,
    "openrouter": "OPENROUTER_API_KEY",
    "anthropic": "ANTHROPIC_API_KEY",
    "openai": "OPENAI_API_KEY",
    "deepseek": "DEEPSEEK_API_KEY",
}


def summarize_events(path):
    """Keep unknown/partial accounting unknown, rather than reporting zero cost."""
    events = []
    malformed = 0
    if path.is_file():
        for line in path.read_text().splitlines():
            if not line.strip():
                continue
            try:
                row = json.loads(line)
                event = row.get("event", row)
                if not isinstance(event, dict):
                    raise ValueError("not an event")
                events.append(event)
            except (ValueError, AttributeError):
                malformed += 1
    # Synthesized assistant messages have no timing and no provider usage.
    turns = [e for e in events if e.get("type") == "assistant_message"
             and (e.get("timing") is not None or e.get("usage") is not None)]

    def total(field):
        values = [(e.get("usage") or {}).get(field) for e in turns]
        if malformed or not values or any(v is None for v in values):
            return None
        return sum(values)

    compactions = [e for e in events if e.get("type") == "context_compacted"]
    recorded_cost = total("costUsd")
    if compactions:
        costs = [e.get("costUsd") for e in compactions]
        recorded_cost = (recorded_cost + sum(costs)
                         if recorded_cost is not None and all(c is not None for c in costs)
                         else None)
    # Compaction events carry their cost, but not their input/output usage.
    return {
        "input_tokens": None if compactions else total("promptTokens"),
        "output_tokens": None if compactions else total("completionTokens"),
        "cache_read_tokens": None if compactions else total("cacheReadTokens"),
        "recorded_cost_usd": recorded_cost,
        "cost_basis": "KIT usage.costUsd: provider charge or KIT pricing fallback; not an invoice",
        "accounting_scope": "Completed provider turns and compactions; interrupted calls may be billed separately",
        "provider_turns": len(turns),
        "context_windows": sorted({e["usage"]["contextWindow"] for e in turns
                                   if (e.get("usage") or {}).get("contextWindow") is not None}),
        "compactions": len(compactions),
        "malformed_event_lines": malformed,
        "tool_calls": sum(e.get("type") == "tool_call_started" for e in events),
        "run_errors": [e.get("error") for e in events if e.get("type") == "run_error"],
    }


class KitAgent(BaseInstalledAgent):
    """Install a supplied, checksum-pinned Linux binary; never recreate its loop."""

    # GTK/WebKit installation under amd64 emulation can exceed Harbor's six-minute
    # default. This is setup only: task agent/verifier timeouts remain untouched.
    DEFAULT_SETUP_TIMEOUT_SEC = 1200.0

    @staticmethod
    def name():
        return "kit"

    def __init__(self, *args, binary_path, binary_sha256, max_turns=50,
                 timeout_secs=None, finalization_reserve_secs=None, command_timeout_secs=None,
                 max_output_tokens=None, context_window=None, reasoning=None, local_api_port=11434, dependency_cache_path=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.binary_path = Path(binary_path).expanduser().resolve()
        self.binary_sha256 = str(binary_sha256).lower()
        actual = hashlib.sha256(self.binary_path.read_bytes()).hexdigest()
        if actual != self.binary_sha256:
            raise ValueError("KIT binary SHA-256 mismatch")
        # Setup cache only: task images, task files and native loop are untouched.
        # An adjacent cache may be prepared after the first cold installation.
        self.dependency_cache = (Path(dependency_cache_path).expanduser().resolve()
                                 if dependency_cache_path else self.binary_path.parent.parent / "kit-deps-cache.tar")
        self.dependency_cache_sha = (hashlib.sha256(self.dependency_cache.read_bytes()).hexdigest()
                                     if self.dependency_cache.is_file() else None)
        if dependency_cache_path and self.dependency_cache_sha is None:
            raise ValueError("Dependency cache missing")
        ca_path = self.binary_path.parent.parent / "ubuntu-bootstrap-ca.crt"
        self.ca_bundle = ca_path if ca_path.is_file() else None
        self.ca_bundle_sha = None
        self.max_turns = int(max_turns)
        if not 1 <= self.max_turns <= 500:
            raise ValueError("max_turns must be between 1 and 500")
        self.local_api_port = int(local_api_port)
        if not 1024 <= self.local_api_port <= 65535:
            raise ValueError("Invalid local_api_port")
        self.execution_options = {}
        for name, value, maximum in (
            ("timeout-secs", timeout_secs, 604800),
            ("finalization-reserve-secs", finalization_reserve_secs, 604800),
            ("command-timeout-secs", command_timeout_secs, 1800),
            ("max-output-tokens", max_output_tokens, 1048576),
            ("context-window", context_window, 1048576),
        ):
            if value is not None:
                number = int(value)
                if str(number) != str(value) or not 1 <= number <= maximum:
                    raise ValueError(f"{name} must be an integer between 1 and {maximum}")
                self.execution_options[name] = str(number)
        if finalization_reserve_secs is not None and timeout_secs is None:
            raise ValueError("finalization_reserve_secs requires timeout_secs")
        if reasoning is not None:
            if reasoning not in ("auto", "on", "off"):
                raise ValueError("reasoning must be auto, on or off")
            self.execution_options["reasoning"] = reasoning
        provider, sep, model = (self.model_name or "").partition("/")
        if not sep or not model or provider not in KEYS:
            raise ValueError("Pass a fixed KIT provider/model; supported providers: " + ", ".join(KEYS))
        self.key_name = KEYS[provider]
        self.local_model = provider == "ollama"

    async def install(self, environment):
        self.ca_bundle_sha = await bootstrap_ca(self, environment, self.ca_bundle)
        cache_seed = ""
        cache_cleanup = ""
        if self.dependency_cache_sha:
            await environment.upload_file(self.dependency_cache, "/installed-agent/kit-deps-cache.tar")
            # Ubuntu Docker images clear /var/cache/apt/archives after update.
            # Seed after that hook, immediately before apt resolves installation.
            cache_seed = (
                f"echo '{self.dependency_cache_sha}  /installed-agent/kit-deps-cache.tar' | sha256sum -c - && "
                "mkdir -p /installed-agent/kit-deps-cache /var/cache/apt/archives && "
                "tar -xf /installed-agent/kit-deps-cache.tar -C /installed-agent/kit-deps-cache && "
                "cd /installed-agent/kit-deps-cache && sha256sum -c checksums.sha256 && "
                "cp -- *.deb /var/cache/apt/archives/ && cd / && "
            )
            cache_cleanup = " && rm -rf /installed-agent/kit-deps-cache /installed-agent/kit-deps-cache.tar"
        # Current KIT binaries link the GUI libraries even in headless mode.
        # Pilot supports Debian/Ubuntu images; unsupported images fail visibly.
        await self.exec_as_root(environment, command=(
            "command -v apt-get >/dev/null || "
            "{ echo 'KIT pilot requires a Debian/Ubuntu task image' >&2; exit 1; }; "
            "dpkg --compare-versions \"$(getconf GNU_LIBC_VERSION | cut -d' ' -f2)\" ge 2.39 || "
            "{ echo 'Published KIT binary requires glibc >= 2.39 (Ubuntu 24.04+)' >&2; exit 1; }; "
            + APT_UPDATE + cache_seed + APT_INSTALL +
            "libwebkit2gtk-4.1-0 libgtk-3-0 ca-certificates python3"
            + (" socat" if self.local_model else "") + cache_cleanup
        ))
        await environment.upload_file(self.binary_path, "/installed-agent/klide")
        await self.exec_as_root(environment, command=(
            f"echo '{self.binary_sha256}  /installed-agent/klide' | sha256sum -c - && "
            "chmod 755 /installed-agent/klide && /installed-agent/klide run --help"
        ))
        if self.local_model:
            await self.exec_as_root(environment, command=(
                "python3 -c 'import json, urllib.request, time' && socat -V >/dev/null 2>&1"
            ))

    async def configure(self, environment):
        if self.mcp_servers or self.skills_dir:
            raise ValueError("KIT pilot does not yet support task MCP servers or supplied skills")
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        (self.logs_dir / "kit-manifest.json").write_text(json.dumps({
            "binary_sha256": self.binary_sha256,
            "model": self.model_name,
            "max_turns": self.max_turns,
            "adapter": "kit-harbor-v2",
            "execution_options": self.execution_options,
            "dependency_cache_sha256": self.dependency_cache_sha,
            "dependency_cache_scope": "APT downloads only; apt still resolves and installs signed repository packages",
            "adapter_source_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
            "apt_snapshot": APT_SNAPSHOT,
            "bootstrap_ca_sha256": self.ca_bundle_sha,
            "setup_timeout_sec": self.DEFAULT_SETUP_TIMEOUT_SEC,
            "local_bootstrap_dependencies": ["python3", "socat"] if self.local_model else [],
        }, indent=2) + "\n")

    async def run(self, instruction, environment, context):
        key = os.environ.get(self.key_name) if self.key_name else None
        if self.key_name and not key:
            raise ValueError(f"Set {self.key_name} in Harbor's process environment")
        logs = shlex.quote(str(self.environment_logs_dir))
        # Task text travels through a private file, never shell interpolation.
        await self._upload_config_text(environment, content=instruction,
                                       remote_path="/installed-agent/task.md", filename="task.md")
        # Keep the task image's working directory (fix-git uses /app/personal-site).
        execution_flags = " ".join(f"--{name} {shlex.quote(value)}" for name, value in self.execution_options.items())
        command = (
            f"mkdir -p {logs}/kit-runs && "
            f"/installed-agent/klide run --work --allow-commands --format json "
            f"--model {shlex.quote(self.model_name)} --max-turns {self.max_turns} "
            f"{execution_flags} --runs-dir {logs}/kit-runs - < /installed-agent/task.md "
            f"> {logs}/kit-events.jsonl 2> {logs}/kit-stderr.log"
        )
        if self.local_model:
            # KIT's native Ollama adapter uses loopback. Relay only inside the
            # disposable task container; do not change the host Ollama binding.
            command = (
                f"mkdir -p {logs}; "
                f"socat TCP-LISTEN:11434,bind=127.0.0.1,reuseaddr,fork "
                f"TCP:host.docker.internal:{self.local_api_port} > {logs}/ollama-relay.log 2>&1 & "
                "relay_pid=$!; trap 'kill $relay_pid 2>/dev/null || true' EXIT; "
                # Check connectivity and relay readiness without inference.
                "python3 -c " + shlex.quote(
                    "import urllib.request,time\n"
                    "for attempt in range(20):\n"
                    " try:\n"
                    "  urllib.request.urlopen('http://127.0.0.1:11434/api/tags',timeout=5).read()\n"
                    "  break\n"
                    " except OSError:\n"
                    "  if attempt == 19: raise\n"
                    "  time.sleep(0.1)\n"
                ) + " && " + command
            )
        await self.exec_as_agent(environment, command=command,
                                 env={self.key_name: key} if self.key_name else {})

    def populate_context_post_run(self, context):
        report = summarize_events(self.logs_dir / "kit-events.jsonl")
        if self.local_model:
            report["model_api_charge_usd"] = 0
            report["cost_basis"] = "Local Ollama/MLX inference: no hosted model API charge; electricity not measured"
            report["model"] = self.model_name
        context.n_input_tokens = report["input_tokens"]
        context.n_output_tokens = report["output_tokens"]
        context.n_cache_tokens = report["cache_read_tokens"]
        context.cost_usd = report["recorded_cost_usd"]
        context.metadata = {**(context.metadata or {}), "kit": report}
        (self.logs_dir / "kit-usage.json").write_text(json.dumps(report, indent=2) + "\n")
