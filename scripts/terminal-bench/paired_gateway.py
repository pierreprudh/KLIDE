#!/usr/bin/env python3
"""Fixed-model OpenRouter relay. API key stays in RAM; logs contain metadata only."""
import argparse
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import sys
import threading
import time

MODEL='z-ai/glm-5.3-flash'
INPUT_RATE=0.15/1_000_000
OUTPUT_RATE=0.50/1_000_000
CAP=2.0


def prepare(body):
    if body.get('model')!=MODEL:raise ValueError('Model outside the fixed pilot')
    if not isinstance(body.get('messages'),list):raise ValueError('Missing messages')
    limit=body.get('max_tokens',8192)
    if type(limit) is not int or not 1<=limit<=1_000_000:raise ValueError('Output outside pilot limit')
    limit=min(limit,8192)
    out={k:body[k] for k in ['model','messages','tools','tool_choice','stop'] if k in body}
    out.update({'stream':True,'stream_options':{'include_usage':True},'max_tokens':limit,
                'temperature':0.7,'top_p':0.95,'top_k':20,
                'reasoning':{'effort':'high','exclude':False},
                'provider':{'order':['z-ai/fp8'],'allow_fallbacks':False,'require_parameters':True,
                            'max_price':{'prompt':0.15,'completion':0.50}}})
    # A deliberately conservative token bound: every serialized UTF-8 byte
    # counted as a token, plus framing allowance; no cache discount assumed.
    input_bound=len(json.dumps({'messages':out['messages'],'tools':out.get('tools')},ensure_ascii=False).encode())+4096
    # Vision may expand beyond the bytes in a URL/compressed image. Reserve
    # the model's entire input window for any image, then settle actual usage.
    has_image=any(isinstance(m.get('content'),list) and any(p.get('type')=='image_url' for p in m['content'] if isinstance(p,dict)) for m in out['messages'])
    if has_image:input_bound=max(input_bound,1_048_576)
    reserve=input_bound*INPUT_RATE+limit*OUTPUT_RATE
    return out,reserve


class Budget:
    def __init__(self,root,cap=CAP):
        self.root=Path(root);self.root.mkdir(parents=True,exist_ok=True)
        self.cap=cap;self.charged=0.;self.reserved=0.;self.lock=threading.Lock();self.requests=0
        if (self.root/'budget.json').exists():raise RuntimeError('Refusing reset of existing budget')
        self.save()
    def save(self):
        p=self.root/'budget.json';tmp=p.with_suffix('.tmp')
        tmp.write_text(json.dumps({'cap_usd':self.cap,'charged_or_reserved_unknown_usd':self.charged,
                                  'inflight_reserved_usd':self.reserved,'requests':self.requests},indent=2)+'\n')
        tmp.replace(p)
    def reserve(self,amount):
        with self.lock:
            if self.charged+self.reserved+amount>self.cap:raise ValueError('Pilot cost cap reached')
            self.reserved+=amount;self.requests+=1;self.save();return self.requests
    def settle(self,amount,usage):
        value=usage.get('cost') if isinstance(usage,dict) else None
        known=type(value) in (int,float) and math.isfinite(value) and value>=0
        with self.lock:
            self.reserved=max(0.,self.reserved-amount)
            self.charged+=value if known else amount
            self.save()
        return value if known else None


def serve(root,key,port=11436,prior_charge=0.):
    root=Path(root);budget=Budget(root,cap=CAP-prior_charge);log_lock=threading.Lock()
    def log(row):
        with log_lock,(root/'requests.jsonl').open('a') as f:f.write(json.dumps(row)+'\n');f.flush()
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*args):pass
        def do_GET(self):
            if self.path not in ['/v1/models','/opencode/v1/models','/health']:self.send_error(404);return
            data=json.dumps({'object':'list','data':[{'id':MODEL,'object':'model','context_length':32768}]}).encode()
            self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
        def do_POST(self):
            if self.path not in ['/v1/chat/completions','/opencode/v1/chat/completions']:self.send_error(404);return
            reservation=None;upstream=None;usage=None;request_id=None;provider=None;model=None;status=None;failure=None;retry_after=None
            started=time.monotonic();finish_reasons=set();text_chars=0;reasoning_chars=0;tool_deltas=0
            harness='opencode' if self.path.startswith('/opencode/') else 'kit'
            active=json.loads((root/'active-cell.json').read_text()) if (root/'active-cell.json').exists() else {}
            try:
                length=int(self.headers.get('Content-Length','0'))
                if not 0<length<=2_000_000:raise ValueError('Invalid request size')
                body,reservation=prepare(json.loads(self.rfile.read(length)))
                number=budget.reserve(reservation)
                log({'type':'request','number':number,'harness':harness,'task':active.get('task'),'model':MODEL,'output_limit':body['max_tokens'],
                     'temperature':0.7,'top_p':0.95,'top_k':20,'reasoning_effort':'high','seed':'unsupported by pinned endpoint',
                     'provider':'z-ai/fp8','reservation_usd':reservation,'message_count':len(body['messages']),
                     'tool_count':len(body.get('tools',[])),'started_at_epoch':time.time()})
                upstream=http.client.HTTPSConnection('openrouter.ai',timeout=180)
                upstream.request('POST','/api/v1/chat/completions',json.dumps(body).encode(),
                                 {'Authorization':'Bearer '+key,'Content-Type':'application/json','X-Title':'KIT OpenCode paired GLM evaluation'})
                response=upstream.getresponse();status=response.status
                if status!=200:
                    # A pre-stream rejection is not a broken stream. Preserve
                    # status/backoff so the native adapter's bounded 429/503
                    # retry policy can act; never blindly retry every 502.
                    raw=response.read(65536)
                    try:
                        error=json.loads(raw)
                        if isinstance(error,dict) and isinstance(error.get('usage'),dict):usage=error['usage']
                    except (ValueError,UnicodeError):pass
                    payload=json.dumps({'error':{'message':'Pinned model upstream rejected request','code':status}}).encode()
                    self.send_response(status)
                    hint=response.getheader('Retry-After')
                    if hint and len(hint)<=128 and '\r' not in hint and '\n' not in hint:
                        retry_after=hint
                        self.send_header('Retry-After',hint)
                    self.send_header('Content-Type','application/json')
                    self.send_header('Content-Length',str(len(payload)))
                    self.send_header('Connection','close');self.end_headers()
                    try:self.wfile.write(payload);self.wfile.flush()
                    except OSError:pass
                    return
                self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Connection','close');self.end_headers()
                client_open=True
                while line:=response.readline():
                    if line.startswith(b'data: '):
                        try:
                            row=json.loads(line[6:]);usage=row.get('usage') or usage
                            request_id=row.get('id') or request_id;provider=row.get('provider') or provider;model=row.get('model') or model
                            for choice in row.get('choices',[]):
                                if choice.get('finish_reason'):finish_reasons.add(choice['finish_reason'])
                                delta=choice.get('delta') or {}
                                text_chars+=len(delta.get('content') or '')
                                reasoning_chars+=len(delta.get('reasoning') or delta.get('reasoning_content') or '')
                                tool_deltas+=len(delta.get('tool_calls') or [])
                        except (ValueError,AttributeError):pass
                    if client_open:
                        try:self.wfile.write(line);self.wfile.flush()
                        except OSError:client_open=False
                # Keep reading after a client cancellation to obtain final usage;
                # otherwise the full conservative reservation stays charged.
            except (ValueError,TypeError,json.JSONDecodeError) as error:
                failure=type(error).__name__
                log({'type':'rejected','harness':harness,'task':active.get('task'),'reason':str(error)})
                try:self.send_error(402 if 'cost cap' in str(error) else 400,str(error))
                except OSError:pass
            except (OSError,http.client.HTTPException) as error:
                failure=type(error).__name__
                try:self.send_error(502,'Cloud transport failed')
                except OSError:pass
            finally:
                if upstream:upstream.close()
                if reservation is not None and 'number' in locals():
                    cost=budget.settle(reservation,usage)
                    metadata={k:usage.get(k) for k in ['prompt_tokens','completion_tokens','total_tokens','cost','prompt_tokens_details','completion_tokens_details'] if isinstance(usage,dict) and k in usage}
                    log({'type':'response','number':number,'harness':harness,'task':active.get('task'),'finish_reasons':sorted(finish_reasons),'visible_text_chars':text_chars,'reasoning_text_chars':reasoning_chars,'tool_delta_count':tool_deltas,'id':request_id,'provider':provider,'model':model,
                         'status':status,'retry_after':retry_after,'error_type':failure,'usage':metadata,'recorded_cost_usd':cost,
                         'elapsed_seconds':time.monotonic()-started})
                self.close_connection=True
    server=ThreadingHTTPServer(('127.0.0.1',port),Handler);server.daemon_threads=True
    (root/'gateway.pid').write_text(str(os.getpid())+'\n')
    (root/'gateway-ready.json').write_text(json.dumps({'pid':os.getpid(),'port':port,'model':MODEL,'cap_usd':CAP})+'\n')
    server.serve_forever()


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--root',type=Path,required=True);parser.add_argument('--daemon',action='store_true');parser.add_argument('--port',type=int,default=11436);parser.add_argument('--prior-charge-usd',type=float,default=0.);args=parser.parse_args()
    if not 0<=args.prior_charge_usd<CAP:raise RuntimeError('Invalid prior charge')
    key=sys.stdin.readline().strip()
    if not key:raise RuntimeError('API key must arrive on private stdin')
    if args.daemon:
        pid=os.fork()
        if pid:print(json.dumps({'gateway_pid':pid}));return
        os.setsid()
        with open(os.devnull,'r+b',buffering=0) as null:
            for fd in [0,1,2]:os.dup2(null.fileno(),fd)
    serve(args.root,key,args.port,args.prior_charge_usd)

if __name__=='__main__':main()
