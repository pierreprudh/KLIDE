"""Harbor adapter for Kit's native Rust benchmark entry point."""

import json
import os
from pathlib import Path
from shlex import quote

from harbor.agents.installed.base import BaseInstalledAgent
from harbor.agents.installed.hermes import Hermes
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext


class KitAgent(BaseInstalledAgent):
    executable = "/installed-agent/kit-harness-bench"

    @staticmethod
    def name() -> str:
        return "kit"

    async def install(self, environment: BaseEnvironment) -> None:
        binary = Path(os.environ["KIT_BENCH_BINARY"]).expanduser()
        with binary.open("rb") as stream:
            if stream.read(4) != b"\x7fELF":
                raise ValueError("KIT_BENCH_BINARY must be the Linux benchmark executable")
        await environment.upload_file(binary, self.executable)
        await self.exec_as_root(environment, f"chmod 755 {self.executable}")
        await self.exec_as_root(
            environment,
            f"""set -eu
            if [ ! -s /etc/ssl/certs/ca-certificates.crt ] ||
                ldd {self.executable} | grep 'not found'; then
                apt-get update -qq
                DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
                    ca-certificates libwebkit2gtk-4.1-0 libayatana-appindicator3-1 \
                    libdbus-1-3 openssl libxdo3
            fi
            {self.executable} --list | grep -Fx 'agent::live_eval::paired_harness_benchmark: test'""",
        )

    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        if not self.model_name:
            raise ValueError("Pass the exact provider model ID as Kit's Harbor model")
        base_url = os.environ.get("KIT_BENCH_BASE_URL", "").rstrip("/")
        if base_url:
            provider = "custom:harbor"
            model = self.model_name
            credentials = {"KIT_BENCH_API_KEY": os.environ["KIT_BENCH_API_KEY"]}
            providers = [{
                "id": provider,
                "label": "Harbor",
                "baseUrl": base_url,
                "defaultModel": model,
                "tokenRef": "${KIT_BENCH_API_KEY}",
            }]
        else:
            provider = "anthropic"
            model = self.model_name.removeprefix("anthropic/")
            credentials = {"ANTHROPIC_API_KEY": os.environ["ANTHROPIC_API_KEY"]}
            providers = []
        workspace = (await self.exec_as_agent(environment, "pwd -P")).stdout.strip()
        logs = quote(str(self.environment_logs_dir))
        case = json.dumps({
            "provider": provider,
            "model": model,
            "prompt": instruction,
            "workspaceRoot": workspace,
            # Harbor owns the task deadline and stops the container on timeout.
            "timeoutSeconds": 86400,
        })
        await self.exec_as_agent(
            environment,
            f"""set -eu
            umask 077
            export HOME="$(mktemp -d)"
            trap 'rm -rf -- "$HOME"' EXIT
            mkdir "$HOME/.klide"
            printf %s {quote(json.dumps(providers))} > "$HOME/.klide/custom_providers.json"
            printf %s {quote(case)} > {logs}/case.json
            export KLIDE_BENCH_CASE={logs}
            {self.executable} --ignored --exact agent::live_eval::paired_harness_benchmark \
                --nocapture > {logs}/kit.log 2>&1
            """,
            env=credentials,
        )
        # Harbor copies the agent log mount after run(). Read the metrics in
        # the container now so the AgentContext also contains native usage.
        metrics = await self.exec_as_agent(environment, f"cat {logs}/native-result.json")
        report = json.loads(metrics.stdout)
        context.n_input_tokens = report["inputTokens"]
        context.n_output_tokens = report["outputTokens"]
        context.cost_usd = report["costUsd"]
        context.metadata = {"tool_calls": report["toolCalls"]}
        if report["error"]:
            raise RuntimeError("Kit trial failed. See native-result.json and kit.log.")


class HermesAgent(Hermes):
    """Keep Harbor 0.28's Hermes runner compatible with the pinned CLI."""

    def get_version_command(self) -> str:
        return 'export PATH="$HOME/.local/bin:$PATH"; hermes --version'

    async def install(self, environment: BaseEnvironment) -> None:
        await self.ensure_system_dependencies(environment, ("curl", "git", "ripgrep", "xz"))
        version = self.version()
        if not version:
            raise ValueError("Pin the Hermes release tag in the Harbor job config")
        await self.exec_as_agent(
            environment,
            f"""set -euo pipefail
            export HERMES_HOME=/tmp/hermes
            curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh |
                bash -s -- --skip-setup --branch {quote(version)}
            mkdir -p "$HERMES_HOME"/sessions "$HERMES_HOME"/skills "$HERMES_HOME"/memories
            export PATH="$HOME/.local/bin:$PATH"
            if ! hermes --version; then
                hermes pm repair
                hermes --version
            fi
            """,
        )

    def populate_context_post_run(self, context: AgentContext) -> None:
        super().populate_context_post_run(context)
        session_path = self.logs_dir / "hermes-session.jsonl"
        if not session_path.is_file():
            return
        records = session_path.read_text(encoding="utf-8").splitlines()
        if len(records) != 1:
            return
        try:
            session = json.loads(records[0])
        except json.JSONDecodeError:
            return
        # This release reports Anthropic usage on the session record.
        if not isinstance(session, dict) or session.get("billing_provider") != "anthropic":
            return
        counters = ("input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens")
        if not session.get("api_call_count") or not all(isinstance(session.get(key), int) for key in counters):
            return
        uncached, cache_read, cache_write, output = (session[key] for key in counters)
        context.n_cache_tokens = cache_read
        context.n_input_tokens = uncached + cache_read + cache_write
        context.n_output_tokens = output
        context.cost_usd = session.get("actual_cost_usd")
