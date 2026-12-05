"""Real CLI -> relay -> fake HTTPS upstream. No external model calls or keys."""
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

import paired_gateway as gateway


def fixture(root, port, mode):
    class Response:
        def __init__(self, status):
            self.status = status
            body = (b'{"error":{"message":"rate limited"}}' if status != 200 else
                ('data: ' + json.dumps({'id':'fake-response','provider':'Z.AI','model':gateway.MODEL,
                    'choices':[{'delta':{'content':'Recovered successfully'},'finish_reason':'stop'}],
                    'usage':{'prompt_tokens':10,'completion_tokens':5,'cost':0.000001}})
                 + '\n\ndata: [DONE]\n\n').encode())
            self.data = io.BytesIO(body)

        def getheader(self, name, default=None):
            return '0.01' if name.lower() == 'retry-after' else default

        def read(self, *args):
            return self.data.read(*args)

        def readline(self):
            return self.data.readline()

    class Connection:
        calls = 0

        def __init__(self, *_args, **_kwargs):
            pass

        def request(self, method, url, body, headers):
            Connection.calls += 1
            with (root / 'fake-upstream-calls.jsonl').open('a') as log:
                log.write(json.dumps({'number':Connection.calls,'body':json.loads(body)}) + '\n')

        def getresponse(self):
            status = 400 if mode == 'invalid' else 429 if mode == 'persistent' or Connection.calls <= 2 else 200
            return Response(status)

        def close(self):
            pass

    gateway.http.client.HTTPSConnection = Connection
    gateway.serve(root, 'fake-key-not-a-credential', port)


class GatewayTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='kit-rate-limit-')
        self.root = Path(self.tmp.name)
        self.child = None

    def tearDown(self):
        if self.child:
            self.child.terminate()
            self.child.wait(timeout=5)
        self.tmp.cleanup()

    def start(self, mode):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0))
            self.port = sock.getsockname()[1]
        env = {k:v for k,v in os.environ.items() if not any(s in k.upper() for s in ['API_KEY','ACCESS_TOKEN','AUTH_TOKEN'])}
        self.child = subprocess.Popen([sys.executable,__file__,'--fixture',str(self.root),str(self.port),mode],env=env,
            stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        until = time.monotonic()+5
        while not (self.root/'gateway-ready.json').exists():
            if self.child.poll() is not None or time.monotonic()>until:
                self.fail('Fake upstream fixture did not start')
            time.sleep(.02)

    def cli(self):
        binary = os.environ.get('KIT_TEST_BINARY')
        if not binary:
            self.skipTest('Set KIT_TEST_BINARY to the compiled CLI for full wire tests')
        home = self.root/'home'
        (home/'.klide').mkdir(parents=True)
        (home/'.klide/custom_providers.json').write_text(json.dumps([{'id':'custom:rate-fixture','label':'Fixture',
            'baseUrl':f'http://127.0.0.1:{self.port}/v1','defaultModel':gateway.MODEL}]))
        env = {k:v for k,v in os.environ.items() if not any(s in k.upper() for s in ['API_KEY','ACCESS_TOKEN','AUTH_TOKEN'])}
        env.update(HOME=str(home),KLIDE_DATA_DIR=str(self.root/'data'))
        return subprocess.run([binary,'run','--model','custom:rate-fixture/'+gateway.MODEL,'--format','json','Reply briefly'],
            cwd=self.root,env=env,capture_output=True,text=True,timeout=15)

    def test_relay_preserves_throttling_status_and_retry_after(self):
        self.start('persistent')
        body=json.dumps({'model':gateway.MODEL,'messages':[]}).encode()
        request=urllib.request.Request(f'http://127.0.0.1:{self.port}/v1/chat/completions',body,{'Content-Type':'application/json'})
        with self.assertRaises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(request,timeout=5)
        self.assertEqual(error.exception.code,429)
        self.assertEqual(error.exception.headers['Retry-After'],'0.01')

    def test_real_cli_recovers_after_two_429_responses(self):
        self.start('recover')
        result=self.cli()
        self.assertEqual(result.returncode,0,result.stderr+result.stdout)
        calls=[json.loads(s) for s in (self.root/'fake-upstream-calls.jsonl').read_text().splitlines()]
        self.assertEqual(len(calls),3)
        self.assertTrue(all(c['body']['max_tokens']==8192 and c['body']['reasoning']['effort']=='high' for c in calls))
        self.assertIn('Recovered successfully',result.stdout)

    def test_persistent_429_retries_are_bounded_and_never_report_success(self):
        self.start('persistent')
        result=self.cli()
        self.assertEqual(result.returncode,1,result.stderr+result.stdout)
        self.assertEqual(len((self.root/'fake-upstream-calls.jsonl').read_text().splitlines()),4)
        self.assertIn('provider_unavailable',result.stdout)
        self.assertNotIn('"status":"done"',result.stdout)


if __name__ == '__main__':
    if len(sys.argv)>1 and sys.argv[1]=='--fixture':
        fixture(Path(sys.argv[2]),int(sys.argv[3]),sys.argv[4])
    else:
        unittest.main()
