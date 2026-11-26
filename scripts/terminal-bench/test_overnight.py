import unittest
from pathlib import Path

from overnight import TASKS, MODEL, command, aggregates, oracle_passed


class OvernightTests(unittest.TestCase):
    def test_every_harness_is_single_attempt_without_retries(self):
        for harness in ("oracle", "kit", "terminus-2"):
            args = command(Path("/pilot"), TASKS[0], harness, Path("/output"))
            for flag in ("--n-attempts", "--n-concurrent", "--n-tasks"):
                self.assertEqual(args[args.index(flag) + 1], "1")
            self.assertEqual(args[args.index("--max-retries") + 1], "0")
            self.assertNotIn("--ae", args)

    def test_models_are_local_only(self):
        for harness, provider in (("kit", "ollama"), ("terminus-2", "ollama_chat")):
            args = command(Path("/pilot"), TASKS[0], harness, Path("/output"))
            self.assertEqual(args[args.index("--model") + 1], provider + "/" + MODEL)
        args = command(Path("/pilot"), TASKS[0], "terminus-2", Path("/output"))
        self.assertIn("api_base=http://127.0.0.1:11434", args)

    def test_bad_harness_is_rejected(self):
        with self.assertRaises(ValueError):
            command(Path("/pilot"), TASKS[0], "hosted", Path("/output"))

    def test_oracle_needs_a_valid_pass_not_process_success(self):
        self.assertFalse(oracle_passed([]))
        self.assertFalse(oracle_passed([{"reward_valid": True, "rewards": {"reward": 0}}]))
        self.assertFalse(oracle_passed([{"reward_valid": False, "rewards": {"reward": 1}}]))
        self.assertTrue(oracle_passed([{"reward_valid": True, "rewards": {"reward": 1},
                                        "exception_type": "NonZeroAgentExitCodeError"}]))

    def test_timeout_pass_stays_separate_from_clean_finish_and_missing_trials(self):
        cells = [{"harness": "kit", "trials": [{"reward_valid": True,
                 "rewards": {"reward": 1}, "exception_type": "AgentTimeoutError"}]}]
        summary = aggregates(cells)
        self.assertEqual(summary["kit"]["verifier_passes"], 1)
        self.assertEqual(summary["kit"]["clean_finishes"], 0)
        self.assertEqual(summary["kit"]["agent_timeouts"], 1)
        self.assertEqual(summary["kit"]["unscored_or_missing"], len(TASKS) - 1)
        self.assertEqual(summary["terminus-2"]["scored_tasks"], 0)

    def test_task_selection_is_frozen_and_unique(self):
        self.assertEqual(len(TASKS), 10)
        self.assertEqual(len(set(TASKS)), 10)
        self.assertEqual(TASKS[0], "git-multibranch")


if __name__ == "__main__":
    unittest.main()
