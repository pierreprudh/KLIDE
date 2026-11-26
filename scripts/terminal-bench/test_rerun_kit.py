import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from overnight import DIGEST
from rerun_kit import TASKS, verify_original


class RepairSelectionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.source = self.root / "original"
        self.source.mkdir()
        cells = []
        for task in TASKS:
            task_dir = self.root / "tasks" / task
            task_dir.mkdir(parents=True)
            (task_dir / "instruction.md").write_text("fixture instruction")
            digest = hashlib.sha256((task_dir / "instruction.md").read_bytes()).hexdigest()
            for harness in ("kit", "terminus-2"):
                out = self.source / (task + "--" + harness)
                out.mkdir()
                (out / "result.json").write_text('{}')
                (out / "manifest.json").write_text(json.dumps({
                    "task_files_sha256": {"instruction.md": digest}}))
                trial = {"path": "result.json", "exception_type": "AgentSetupTimeoutError",
                         "agent_usage": None}
                cells.append({"task": task, "harness": harness, "output": str(out), "trials": [trial]})
        self.report = {"status": "completed", "model_digest": DIGEST, "cells": cells}
        self.write()

    def tearDown(self):
        self.temp.cleanup()

    def write(self):
        (self.source / "report.json").write_text(json.dumps(self.report))

    def test_only_five_failed_cells_and_original_baseline_are_selected(self):
        result = verify_original(self.root, self.source)
        self.assertEqual(len(result), 5)
        self.assertEqual(set(result), set(TASKS))
        self.assertNotIn("git-multibranch", result)
        for row in result.values():
            self.assertTrue(Path(row["terminus_result"]).is_file())
            self.assertEqual(len(row["terminus_sha256"]), 64)

    def test_changed_task_is_rejected(self):
        (self.root / "tasks" / TASKS[0] / "instruction.md").write_text("changed")
        with self.assertRaisesRegex(ValueError, "Task content changed"):
            verify_original(self.root, self.source)

    def test_cell_that_already_ran_model_is_rejected(self):
        self.report["cells"][0]["trials"][0]["agent_usage"] = {
            "metadata": {"kit": {"provider_turns": 1}}}
        self.write()
        with self.assertRaisesRegex(ValueError, "reached inference"):
            verify_original(self.root, self.source)


if __name__ == "__main__":
    unittest.main()
