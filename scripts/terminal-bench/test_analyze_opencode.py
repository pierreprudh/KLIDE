import unittest
from analyze_opencode import analyze


def cell(harness, reward=1, seconds=10, exception=None, deadline=False, flagged=False):
    return {'task':'task','harness':harness,'output':'/fixture','elapsed_seconds':50,
            'internal_deadline':deadline,'integrity':{'reference_retrieval_flags':[{}] if flagged else []},
            'trials':[{'reward_valid':True,'rewards':{'reward':reward},'exception_type':exception,
                       'agent_seconds':seconds,'setup_seconds':5}]}


def report(cells):
    return {'tasks':['task'],'cells':cells,'status':'completed','profile':{},'source_model_digest':'hash',
            'opencode_version':'2.4.2','kit_binary_sha256':'binary'}


class AnalysisTests(unittest.TestCase):
    def test_pairing_requires_both_clean_passes(self):
        result=analyze(report([cell('kit',seconds=20),cell('opencode',seconds=10)]))
        self.assertEqual(result['shared_clean_pass_timings'][0]['kit_over_opencode_time'],2)
        for exception,deadline in [('AgentTimeoutError',False),('NonZeroAgentExitCodeError',True)]:
            result=analyze(report([cell('kit',exception=exception,deadline=deadline),cell('opencode')]))
            self.assertEqual(result['counts']['kit']['verifier_pass'],1)
            self.assertEqual(result['counts']['kit']['clean_pass'],0)
            self.assertEqual(result['counts']['kit']['time_limit_exit'],1)
            self.assertEqual(result['shared_clean_pass_timings'],[])

    def test_failed_or_flagged_fast_completion_is_not_a_speed_win(self):
        for kit in [cell('kit',reward=0,seconds=1),cell('kit',flagged=True,seconds=1)]:
            self.assertEqual(analyze(report([kit,cell('opencode')]))['shared_clean_pass_timings'],[])

    def test_duplicate_cells_are_never_best_of(self):
        with self.assertRaisesRegex(ValueError,'Duplicate'):
            analyze(report([cell('kit',reward=0),cell('kit',reward=1)]))

    def test_missing_trial_is_not_a_scored_failure(self):
        broken=cell('kit');broken['trials']=[]
        with self.assertRaisesRegex(ValueError,'exactly one'):
            analyze(report([broken]))
        result=analyze(report([]))
        self.assertEqual(result['counts']['kit']['recorded_tasks'],0)
        self.assertEqual(result['counts']['kit']['planned_tasks'],1)
