#!/usr/bin/env python3
"""Linux CLI smoke: deterministic fake provider inside its isolated build container."""
import collections
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

seen = collections.defaultdict(list)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.reply({'models':[]})

    def reply(self, body):
        data = (json.dumps(body)+'\n').encode()
        self.send_response(200)
        self.send_header('Content-Type','application/x-ndjson')
        self.send_header('Content-Length',str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except OSError:
            pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get('Content-Length',0))))
        if self.path != '/api/chat':
            self.reply({'capabilities':['completion','tools','thinking'],
                        'model_info':{'qwen.context_length':32768},'parameters':'num_ctx 32768'})
            return
        model=body['model']
        seen[model].append(body)
        turn=len(seen[model])
        if model=='hang-probe':
            time.sleep(5)
        message={'role':'assistant','content':'Done.'}
        reason='stop'
        if model=='limit-probe' and turn==1:
            message={'role':'assistant','content':'','thinking':'synthetic diagnostic reasoning'}
            reason='length'
        if model=='check-probe' and turn==1:
            message={'role':'assistant','content':'','tool_calls':[{'function':{
                'name':'run_command','arguments':{'command':'sleep 30'}}}]}
        self.reply({'model':model,'message':message,'done':True,'done_reason':reason,
                    'prompt_eval_count':20,'eval_count':32 if reason=='length' else 2,
                    'prompt_eval_duration':1000000,'eval_duration':1000000})


def main():
    binary=Path(sys.argv[1]).resolve()
    server=ThreadingHTTPServer(('127.0.0.1',11434),Handler)
    server.daemon_threads=True
    thread=threading.Thread(target=server.serve_forever,daemon=True)
    thread.start()
    results=[]
    try:
        with tempfile.TemporaryDirectory(prefix='kit-binary-smoke-') as temporary:
            root=Path(temporary)
            def run(model, flags):
                workspace=root/model
                workspace.mkdir()
                start=time.monotonic()
                output=subprocess.run([str(binary),'run','--model','ollama/'+model,
                    '--format','json','--context-window','32768',*flags,'Synthetic smoke task.'],
                    cwd=workspace,text=True,capture_output=True,timeout=12)
                events=[]
                for line in output.stdout.splitlines():
                    try:events.append(json.loads(line))
                    except ValueError:pass
                return output,events,time.monotonic()-start
            output,events,elapsed=run('limit-probe',['--max-output-tokens','32','--reasoning','on','--timeout-secs','10'])
            limits=[request['options']['num_predict'] for request in seen['limit-probe']]
            assert output.returncode==0,(output.returncode,output.stderr)
            assert limits==[32,32],limits
            for request in seen['limit-probe']:
                updates=[message for message in request['messages'] if str(message.get('content','')).startswith('Run deadline:')]
                assert updates and all(message['role']=='user' for message in updates)
            results.append({'test':'strict_output_cap_and_cache_safe_metadata','passed':True,'limits':limits,'seconds':elapsed})
            output,events,elapsed=run('hang-probe',['--timeout-secs','1'])
            assert output.returncode==1,(output.returncode,output.stderr)
            assert any(event.get('type')=='run_error' and event.get('error',{}).get('code')=='run_deadline' for event in events),events
            assert elapsed<4,elapsed
            results.append({'test':'deadline_interrupts_pending_provider','passed':True,'seconds':elapsed})
            output,events,elapsed=run('check-probe',['--work','--allow-commands','--timeout-secs','8','--finalization-reserve-secs','2','--command-timeout-secs','1'])
            assert output.returncode==0,(output.returncode,output.stderr)
            assert any(event.get('type')=='tool_call_finished' and not event.get('result',{}).get('ok') and 'timed out after 1s' in event['result'].get('content','') for event in events),events
            assert elapsed<6,elapsed
            results.append({'test':'bounded_check_then_final_answer','passed':True,'seconds':elapsed})
    finally:
        server.shutdown();server.server_close()
    print(json.dumps({'binary':str(binary),'tests':results},indent=2))


if __name__=='__main__':main()
