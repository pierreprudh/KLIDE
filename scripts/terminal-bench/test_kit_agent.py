import hashlib
import json
import shlex
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from types import MethodType
from unittest.mock import AsyncMock, patch

from harbor.models.agent.context import AgentContext
from harbor.models.trial.config import AgentConfig, TrialConfig, TaskConfig
from harbor.trial.trial import Trial
from kit_agent import KitAgent, summarize_events
from run_one import build_command, trial_results


class KitAdapterTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.binary = self.root / "klide"
        self.binary.write_bytes(b"fixture-binary")
        self.agent = KitAgent(logs_dir=self.root, binary_path=self.binary,
                              binary_sha256=hashlib.sha256(self.binary.read_bytes()).hexdigest(),
                              model_name="openrouter/anthropic/claude-sonnet-4.6")

    def tearDown(self):
        self.temp.cleanup()

    def events(self, rows):
        path = self.root / "kit-events.jsonl"
        path.write_text("\n".join(json.dumps(r) for r in rows))
        return path

    def turn(self, **usage):
        return {"type": "assistant_message", "timing": {"modelMs": 12}, "usage": usage}

    def test_sum_and_no_double_counting_streams(self):
        path = self.events([{"type": "assistant_delta", "text": "hello"},
                            self.turn(promptTokens=10, completionTokens=2, costUsd=0.03),
                            self.turn(promptTokens=20, completionTokens=3, costUsd=0.04),
                            {"type": "assistant_message", "content": []}])
        report = summarize_events(path)
        self.assertEqual(report["input_tokens"], 30)
        self.assertEqual(report["output_tokens"], 5)
        self.assertAlmostEqual(report["recorded_cost_usd"], 0.07)

    def test_missing_usage_keeps_total_unknown(self):
        path = self.events([self.turn(promptTokens=10, costUsd=0.03), self.turn()])
        self.assertIsNone(summarize_events(path)["recorded_cost_usd"])
        self.assertIsNone(summarize_events(path)["input_tokens"])

    def test_empty_is_unknown(self):
        self.assertIsNone(summarize_events(self.events([]))["recorded_cost_usd"])

    def test_compaction_cost_included_tokens_unknown(self):
        path = self.events([self.turn(promptTokens=10, costUsd=0.03),
                            {"type": "context_compacted", "costUsd": 0.02}])
        report = summarize_events(path)
        self.assertAlmostEqual(report["recorded_cost_usd"], 0.05)
        self.assertIsNone(report["input_tokens"])

    def test_malformed_line_keeps_accounting_unknown(self):
        path = self.events([self.turn(costUsd=0.03)])
        with path.open("a") as stream:
            stream.write('\n{"type":')
        self.assertIsNone(summarize_events(path)["recorded_cost_usd"])

    def test_checksum_rejected(self):
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            KitAgent(logs_dir=self.root, binary_path=self.binary, binary_sha256="0" * 64)

    async def test_install_declares_and_verifies_local_bootstrap_dependencies(self):
        agent = KitAgent(logs_dir=self.root, binary_path=self.binary,
                         binary_sha256=hashlib.sha256(self.binary.read_bytes()).hexdigest(),
                         model_name="ollama/local-fixture")
        agent.exec_as_root = AsyncMock()
        environment = SimpleNamespace(upload_file=AsyncMock())
        await agent.install(environment)
        commands = [call.kwargs["command"] for call in agent.exec_as_root.call_args_list]
        packages = shlex.split(commands[0].split("--no-install-recommends", 1)[1])
        self.assertIn("python3", packages)
        self.assertIn("socat", packages)
        self.assertTrue(any("python3 -c" in command and "urllib.request" in command for command in commands))

    def test_kit_setup_budget_does_not_extend_agent_or_verifier_limits(self):
        # Exercise Harbor's actual timeout resolution rather than a duplicate formula.
        config = TrialConfig(task=TaskConfig(path=self.root),
                             agent=AgentConfig(import_path="kit_agent:KitAgent"))
        trial = SimpleNamespace(config=config, task=SimpleNamespace(config=SimpleNamespace(
            agent=SimpleNamespace(timeout_sec=900), verifier=SimpleNamespace(timeout_sec=900))))
        trial._resolve_timeout_sec = MethodType(Trial._resolve_timeout_sec, trial)
        self.assertEqual(Trial._compute_agent_setup_timeout_sec(trial), 1200)
        self.assertEqual(Trial._compute_agent_timeout_sec(trial), 900)
        self.assertEqual(Trial._compute_verifier_timeout_sec(trial), 900)

    async def test_task_is_uploaded_and_secret_not_in_command(self):
        environment = SimpleNamespace(default_user=None, upload_file=AsyncMock())
        self.agent.exec_as_agent = AsyncMock()
        instruction = "Don't interpolate $(touch /tmp/unsafe); `echo unsafe`"
        with patch.dict("os.environ", {"OPENROUTER_API_KEY": "fixture-secret"}):
            await self.agent.run(instruction, environment, AgentContext())
        call = self.agent.exec_as_agent.call_args.kwargs
        self.assertNotIn(instruction, call["command"])
        self.assertNotIn("fixture-secret", call["command"])
        self.assertNotIn("--cwd", call["command"])
        self.assertIn("--work --allow-commands", call["command"])
        self.assertEqual(call["env"], {"OPENROUTER_API_KEY": "fixture-secret"})
        self.assertEqual(environment.upload_file.await_count, 1)

    async def test_failed_cli_is_not_swallowed(self):
        environment = SimpleNamespace(default_user=None, upload_file=AsyncMock())
        self.agent.exec_as_agent = AsyncMock(side_effect=RuntimeError("failed CLI"))
        with patch.dict("os.environ", {"OPENROUTER_API_KEY": "fixture-secret"}):
            with self.assertRaisesRegex(RuntimeError, "failed CLI"):
                await self.agent.run("task", environment, AgentContext())

    async def test_local_model_needs_no_key_and_relays_only_container_loopback(self):
        agent = KitAgent(logs_dir=self.root, binary_path=self.binary,
                         binary_sha256=hashlib.sha256(self.binary.read_bytes()).hexdigest(),
                         model_name="ollama/ontraak/qwen3.8-27b-mlx:128k")
        environment = SimpleNamespace(default_user=None, upload_file=AsyncMock())
        agent.exec_as_agent = AsyncMock()
        with patch.dict("os.environ", {}, clear=True):
            await agent.run("task", environment, AgentContext())
        call = agent.exec_as_agent.call_args.kwargs
        self.assertEqual(call["env"], {})
        self.assertIn("bind=127.0.0.1", call["command"])
        self.assertIn("host.docker.internal:11434", call["command"])
        self.assertIn("trap 'kill $relay_pid", call["command"])
        self.assertNotIn("0.0.0.0", call["command"])
        agent.populate_context_post_run(AgentContext())
        report = json.loads((self.root / "kit-usage.json").read_text())
        self.assertEqual(report["model_api_charge_usd"], 0)

    async def test_deadline_and_reasoning_profile_reaches_the_native_cli(self):
        agent = KitAgent(logs_dir=self.root, binary_path=self.binary,
                         binary_sha256=hashlib.sha256(self.binary.read_bytes()).hexdigest(),
                         model_name="ollama/local", timeout_secs=895, finalization_reserve_secs=60,
                         command_timeout_secs=60, max_output_tokens=8192, context_window=32768,
                         reasoning="off", local_api_port=11435)
        agent.exec_as_agent = AsyncMock()
        await agent.run("task", SimpleNamespace(default_user=None, upload_file=AsyncMock()), AgentContext())
        command = agent.exec_as_agent.call_args.kwargs["command"]
        for flag in ["--timeout-secs 895", "--command-timeout-secs 60", "--reasoning off", "--max-output-tokens 8192", "--context-window 32768", "host.docker.internal:11435"]:
            self.assertIn(flag, command)

    async def test_dependency_cache_is_checked_and_only_used_for_setup(self):
        cache = self.root / "dependencies.tar"
        cache.write_bytes(b"fixture archive")
        agent = KitAgent(logs_dir=self.root, binary_path=self.binary,
                         binary_sha256=hashlib.sha256(self.binary.read_bytes()).hexdigest(),
                         model_name="ollama/local", dependency_cache_path=cache)
        agent.exec_as_root = AsyncMock()
        environment = SimpleNamespace(upload_file=AsyncMock())
        await agent.install(environment)
        commands = [call.kwargs["command"] for call in agent.exec_as_root.call_args_list]
        self.assertIn(hashlib.sha256(cache.read_bytes()).hexdigest(), commands[0])
        self.assertIn("sha256sum -c checksums.sha256", commands[0])
        self.assertIn("/var/cache/apt/archives/", commands[0])
        # This order is required by Ubuntu's APT::Update::Post-Invoke cleanup.
        self.assertLess(commands[0].index("update -qq"), commands[0].index("cp -- *.deb"))
        self.assertLess(commands[0].index("cp -- *.deb"), commands[0].index("install -y"))
        self.assertIn("cd / &&", commands[0])
        self.assertEqual(agent.execution_options, {})

    def test_post_run_populates_harbor(self):
        self.events([self.turn(promptTokens=10, completionTokens=2, costUsd=0.03)])
        context = AgentContext()
        self.agent.populate_context_post_run(context)
        self.assertEqual(context.n_input_tokens, 10)
        self.assertEqual(context.cost_usd, 0.03)
        self.assertTrue((self.root / "kit-usage.json").is_file())

    def test_pilot_is_one_task_no_retries(self):
        args = SimpleNamespace(task=self.root, output=self.root / "out", oracle=False,
                               model="openrouter/anthropic/claude-sonnet-4.6",
                               binary=self.binary, sha256="abc", max_turns=50)
        command = build_command(args)
        for option in ("--n-tasks", "--n-attempts", "--n-concurrent"):
            self.assertEqual(command[command.index(option) + 1], "1")
        self.assertEqual(command[command.index("--max-retries") + 1], "0")
        self.assertNotIn("--dataset", command)

    def test_grade_and_trial_exception_are_both_retained(self):
        job = self.root / "jobs/job"
        trial = job / "trial"
        trial.mkdir(parents=True)
        (job / "result.json").write_text(json.dumps({"stats": {"n_errored_trials": 1}}))
        (trial / "result.json").write_text(json.dumps({
            "task_name": "fixture", "verifier_result": {"rewards": {"reward": 1}},
            "reward_valid": True, "exception_info": {
                "exception_type": "NonZeroAgentExitCodeError", "exception_message": "missing dependency"},
            "finished_at": "2026-11-25T16:00:00Z"}))
        rows = trial_results(self.root)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["rewards"]["reward"], 1)
        self.assertEqual(rows[0]["exception_type"], "NonZeroAgentExitCodeError")


if __name__ == "__main__":
    unittest.main()
