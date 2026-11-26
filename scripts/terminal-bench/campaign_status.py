#!/usr/bin/env python3
"""Read a campaign's progress without exposing model text or tool output."""
import argparse
import collections
import datetime as dt
import json
from pathlib import Path

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('campaign',type=Path)
args=parser.parse_args()
root=args.campaign.expanduser().resolve()
report=json.loads((root/'report.json').read_text())
current=report.get('current')
records=[]
if (root/'model-requests.jsonl').exists():
    for line in (root/'model-requests.jsonl').read_text().splitlines():
        try:records.append(json.loads(line))
        except ValueError:pass
if current and current.get('started_at'):
    start=dt.datetime.fromisoformat(current['started_at']).timestamp()
    counts=collections.Counter(row.get('type') for row in records if row.get('started_at_epoch',0)>=start)
    current={**current,'cell_elapsed_seconds':round(dt.datetime.now(dt.timezone.utc).timestamp()-start),
             'model_requests':counts['request'],'model_responses':counts['response']}
rows=[]
for cell in report.get('cells',[]):
    for trial in cell.get('trials',[]):
        rows.append({'task':cell['task'],'harness':cell['harness'],
                     'reward':(trial.get('rewards') or {}).get('reward'),
                     'valid':trial.get('reward_valid'),'exception':trial.get('exception_type'),
                     'internal_deadline':cell.get('internal_deadline'),
                     'agent_seconds':trial.get('agent_seconds'),'setup_seconds':trial.get('setup_seconds'),
                     'integrity':cell.get('integrity',{}).get('status')})
print(json.dumps({'campaign':root.name,'status':report['status'],
                  'recorded_cells':len(report.get('cells',[])),'planned_cells':2*len(report['tasks']),
                  'current':current,'aggregates':report.get('aggregates'),
                  'audit_rejections':sum(row.get('type')=='rejected' for row in records),
                  'recent_results':rows[-4:],'error':report.get('error')},indent=2))
