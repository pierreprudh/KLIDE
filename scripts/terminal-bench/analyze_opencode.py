#!/usr/bin/env python3
"""Compare raw verifier outcomes separately from clean success and time-limit exits."""
import argparse
import json
import statistics
from pathlib import Path


def analyze(report):
    by_key = {}
    for cell in report['cells']:
        key = (cell['task'], cell['harness'])
        if key in by_key:
            raise ValueError('Duplicate task/harness cell; refusing best-of aggregation')
        if len(cell.get('trials', [])) != 1:
            raise ValueError('Expected exactly one trial per cell')
        by_key[key] = cell
    rows = []
    for (task, harness), cell in by_key.items():
        trial = cell['trials'][0]
        valid = trial.get('reward_valid') is True
        passed = valid and (trial.get('rewards') or {}).get('reward') == 1
        exception = trial.get('exception_type')
        internal = bool(cell.get('internal_deadline'))
        flags = cell.get('integrity', {}).get('reference_retrieval_flags', [])
        rows.append({'task':task, 'harness':harness, 'reward':(trial.get('rewards') or {}).get('reward'),
                     'reward_valid':valid, 'verifier_pass':passed,
                     'clean_pass':passed and not exception and not internal,
                     'external_timeout':exception == 'AgentTimeoutError', 'internal_deadline':internal,
                     'time_limit_exit':exception == 'AgentTimeoutError' or internal,
                     'exception_type':exception, 'integrity_flagged':bool(flags),
                     'agent_seconds':trial.get('agent_seconds'), 'setup_seconds':trial.get('setup_seconds'),
                     'cell_wall_seconds':cell.get('elapsed_seconds'), 'output':cell['output']})
    counts = {}
    for harness in ['kit','opencode']:
        subset = [r for r in rows if r['harness']==harness]
        counts[harness] = {'planned_tasks':len(report['tasks']), 'recorded_tasks':len(subset),
            **{key:sum(bool(row[key]) for row in subset) for key in [
                'reward_valid','verifier_pass','clean_pass','external_timeout','internal_deadline','time_limit_exit','integrity_flagged']},
            'mean_setup_seconds':statistics.mean([r['setup_seconds'] for r in subset if r['setup_seconds'] is not None]) if any(r['setup_seconds'] is not None for r in subset) else None}
    pairs = []
    for task in report['tasks']:
        kit = next((r for r in rows if r['task']==task and r['harness']=='kit'),None)
        oc = next((r for r in rows if r['task']==task and r['harness']=='opencode'),None)
        if (kit and oc and all(r['clean_pass'] and not r['integrity_flagged'] and r['agent_seconds'] is not None and r['agent_seconds']>0 for r in [kit,oc])):
            pairs.append({'task':task,'kit_agent_seconds':kit['agent_seconds'],'opencode_agent_seconds':oc['agent_seconds'],
                          'kit_over_opencode_time':kit['agent_seconds']/oc['agent_seconds']})
    return {'status':report['status'], 'source_model_digest':report['source_model_digest'],
            'profile':report['profile'], 'opencode_version':report['opencode_version'],
            'kit_binary_sha256':report['kit_binary_sha256'], 'counts':counts,
            'rows':rows, 'shared_clean_pass_timings':pairs,
            'model_api_charge_usd':0,
            'limitations':['One attempt per selected TB2.0 task; not a leaderboard estimate.',
                          'Native KIT CLI and OpenCode V2; desktop integrations are not compared.',
                          'Reference-pattern scan is heuristic; passing traces need integrity review.',
                          'No overall speed or token-throughput ranking from timeout-censored trials.',
                          'KIT setup uses a verified APT download cache; distinguish setup from agent execution.',
                          'Thinking-off profile differs from the earlier KIT/Terminus-2 campaign.']}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report',type=Path)
    parser.add_argument('--output',type=Path,required=True)
    args=parser.parse_args()
    result=analyze(json.loads(args.report.read_text()))
    args.output.write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps({'status':result['status'],'counts':result['counts'],'shared_clean_pass_timings':result['shared_clean_pass_timings']},indent=2))


if __name__=='__main__':main()
