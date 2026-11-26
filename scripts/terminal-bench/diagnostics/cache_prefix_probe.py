"""Synthetic native-Ollama cache probe; no benchmark/task text or model reasoning is saved."""
import urllib.request,json,time,uuid
from pathlib import Path
model='kit-eval-qwen3.8-27b:32k'
rows=[]
for role in ['system','user']:
 nonce=uuid.uuid4().hex
 base='Synthetic diagnostic '+nonce+'. Reply only OK. Reference:\n'+'\n'.join(f'Line {i}: alpha beta gamma delta epsilon.' for i in range(120))
 messages=[{'role':'system','content':base},{'role':'user','content':'Reply only OK.'}]
 for turn in range(4):
  if turn:
   messages += [{'role':role,'content':f'Runtime budget metadata: {900-turn*10} seconds remaining.'},
                {'role':'user','content':'Synthetic checkpoint '+str(turn)+'. '+'sample data '+str(turn)+'; '*300+' Reply only OK.'}]
  body={'model':model,'messages':messages,'stream':False,'think':False,
        'options':{'num_ctx':32768,'num_predict':16,'temperature':0,'seed':42}}
  start=time.monotonic()
  request=urllib.request.Request('http://127.0.0.1:11434/api/chat',data=json.dumps(body).encode(),headers={'Content-Type':'application/json'})
  response=json.load(urllib.request.urlopen(request,timeout=180))
  row={'deadline_role':role,'turn':turn,'seconds':time.monotonic()-start,
       **{k:response.get(k) for k in ['prompt_eval_count','prompt_eval_cached_count','prompt_eval_duration','eval_count','eval_duration']}}
  rows.append(row);print(json.dumps(row),flush=True)
  messages.append(response['message'])
path=Path.home()/'kit-terminal-bench-pilot/results/cache-prefix-probe-2026-11-26.json'
path.write_text(json.dumps({'synthetic':True,'model':model,'rows':rows},indent=2)+'\n')
