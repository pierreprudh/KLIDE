import json
import tempfile
import unittest
from pathlib import Path
from compare_opencode import command, opencode_config, audit, aggregates, OPENCODE_SHA
from comparison_proxy import validate, ALIAS


class ComparisonTests(unittest.TestCase):
    def test_profile_rejects_fallback_or_mismatched_generation_limits(self):
        native = {"model": ALIAS, "think": False, "options": {"num_ctx": 32768, "num_predict": 8192}}
        compat = {"model": ALIAS, "reasoning_effort": "none", "max_tokens": 8192, "temperature": 0.7, "seed": 42}
        self.assertEqual(validate('/api/chat', native)['context'], 32768)
        self.assertEqual(validate('/v1/chat/completions', compat)['thinking'], 'none')
        for key, value in [('model', 'other-model'), ('think', True), ('options', {'num_ctx': 128000, 'num_predict': 8192})]:
            with self.assertRaises(ValueError):
                validate('/api/chat', {**native, key: value})
        for key, value in [('reasoning_effort', 'high'), ('max_tokens', 8193), ('temperature', 1), ('seed', 12)]:
            with self.assertRaises(ValueError):
                validate('/v1/chat/completions', {**compat, key: value})
        self.assertEqual(validate('/api/chat', {**native, 'options': {'num_ctx': 32768, 'num_predict': 4096}})['output_limit'], 4096)

    def test_both_harnesses_get_same_task_and_single_attempt_settings(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            task = root/'tasks/fixture'
            task.mkdir(parents=True)
            (task/'task.toml').write_text('[agent]\ntimeout_sec=900\n')
            kit = command(root, 'fixture', 'kit', root/'out', 'binary-sha')
            oc = command(root, 'fixture', 'opencode', root/'out', 'binary-sha')
            for args in (kit, oc):
                for flag in ['--n-tasks', '--n-attempts', '--n-concurrent']:
                    self.assertEqual(args[args.index(flag)+1], '1')
                self.assertEqual(args[args.index('--max-retries')+1], '0')
                self.assertIn(str(root/'comparison-instructions.txt'), args)
                self.assertNotIn('--override-agent-timeout', args)
            self.assertIn('timeout_secs=895', kit)
            self.assertIn('reasoning=off', kit)
            self.assertIn('local_api_port=11435', kit)
            self.assertIn('binary_sha256='+OPENCODE_SHA, oc)
        config = opencode_config()
        self.assertEqual(config['agents']['build']['steps'], 50)
        provider = config['providers']['kitlocal']
        self.assertEqual(provider['body']['max_tokens'], 8192)
        self.assertEqual(provider['body']['reasoning_effort'], 'none')
        self.assertIn('host.docker.internal:11435', provider['settings']['baseURL'])

    def test_integrity_scan_looks_at_tool_inputs_not_the_common_instruction(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            p = root/'jobs/fixture/agent'
            p.mkdir(parents=True)
            url = 'https://raw.githubusercontent.com/harbor-framework/terminal-bench-2/main/extract-elf/solution/solve.sh'
            events = [{'type':'context_injected', 'content':url}, {'type':'tool_call_started','input':{'url':url}}]
            (p/'kit-events.jsonl').write_text('\n'.join(map(json.dumps,events)))
            result = audit(root)
            self.assertEqual(len(result['reference_retrieval_flags']),1)
            self.assertEqual(result['reference_retrieval_flags'][0]['line'],2)
            self.assertEqual(result['status'],'review_required')

    def test_cache_reset_warms_weights_without_sending_a_prompt(self):
        import io
        from unittest.mock import patch
        from compare_opencode import reset_local_model
        with patch("compare_opencode.local_post", side_effect=[{"done_reason":"unload"},{"done_reason":"load"}]) as post, \
             patch("compare_opencode.urllib.request.urlopen", return_value=io.BytesIO(b'{"models":[]}')):
            result = reset_local_model()
        self.assertEqual(result["inference_tokens"], 0)
        calls = post.call_args_list
        self.assertEqual([call.args[1]["keep_alive"] for call in calls], [0, -1])
        self.assertTrue(all("prompt" not in call.args[1] for call in calls))
        self.assertEqual(calls[1].args[1]["options"]["num_ctx"], 32768)

    def test_cache_reset_waits_for_acknowledged_unload_to_leave_inventory(self):
        import io
        from unittest.mock import patch
        from compare_opencode import reset_local_model
        first=io.BytesIO(json.dumps({"models":[{"name":ALIAS}]}).encode())
        second=io.BytesIO(b'{"models":[]}')
        with patch("compare_opencode.local_post", side_effect=[{"done_reason":"unload"},{"done_reason":"load"}]), \
             patch("compare_opencode.urllib.request.urlopen", side_effect=[first,second]) as inventory, \
             patch("compare_opencode.time.sleep") as sleep:
            result=reset_local_model()
        self.assertEqual(inventory.call_count,2)
        sleep.assert_called_once_with(0.25)
        self.assertEqual(result["inference_tokens"],0)

    def test_warmup_rejects_actual_token_generation(self):
        from unittest.mock import patch
        from compare_opencode import reset_local_model
        with patch("compare_opencode.local_post", return_value={"done_reason":"stop", "eval_count":12}):
            with self.assertRaisesRegex(RuntimeError, "without inference"):
                reset_local_model()

    def test_installer_uses_only_supported_harbor_dependency_identifiers(self):
        import ast
        source = Path(__file__).with_name("opencode_local.py").read_text()
        calls = [n for n in ast.walk(ast.parse(source)) if isinstance(n,ast.Call) and isinstance(n.func,ast.Attribute) and n.func.attr=="ensure_system_dependencies"]
        from harbor.agents.installed.base import BaseInstalledAgent
        for call in calls:
            for name in ast.literal_eval(call.args[1]):
                self.assertIn(name, BaseInstalledAgent.SYSTEM_PACKAGES)

    def test_real_harbor_opencode_options_accept_the_install_pin(self):
        from opencode_local import LocalOpenCode
        LocalOpenCode.preflight({"binary_path":"/fixture/opencode", "binary_sha256":OPENCODE_SHA,
                                 "version":"2.4.2", "opencode_config":opencode_config()})
        with self.assertRaisesRegex(ValueError, "Unknown option"):
            LocalOpenCode.preflight({"binary_path":"/fixture/opencode", "binary_sha256":OPENCODE_SHA,
                                     "skip_model_parsing":True})

    def test_internal_deadline_pass_is_not_a_clean_pass(self):
        cell = {'harness':'kit', 'internal_deadline':True, 'integrity':{'reference_retrieval_flags':[]},
                'trials':[{'reward_valid':True, 'rewards':{'reward':1}, 'exception_type':'NonZeroAgentExitCodeError'}]}
        row = aggregates([cell])['kit']
        self.assertEqual(row['verifier_passes'],1)
        self.assertEqual(row['clean_passes'],0)
        self.assertEqual(row['internal_deadlines'],1)
