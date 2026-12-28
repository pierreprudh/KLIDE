#!/usr/bin/env python3
"""A Run host uses a self-hosted model it was given, and only that one.

Build the debug klide binary, then run this script with its path. Real helper,
real Run host, a stand-in model server on loopback; no network, no account.
Everything lives in a temporary home. macOS and Linux (a Linux host needs its
secret wall, see `ptyd wall-check`).
"""
import http.server
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time

TOKEN = "tok-self-hosted-smoke"
ENDPOINT = "custom:lab"


class ModelServer(http.server.ThreadingHTTPServer):
    """Answers the OpenAI wire and keeps every request's path and token."""

    def __init__(self):
        self.seen = []
        super().__init__(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.serve_forever, daemon=True).start()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server_port}/v1"


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def answer(self, body, kind="application/json", status=200):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def allowed(self):
        self.server.seen.append((self.path, self.headers.get("Authorization")))
        if self.headers.get("Authorization") == f"Bearer {TOKEN}":
            return True
        self.answer(b"{}", status=401)
        return False

    def do_GET(self):
        if self.allowed():
            self.answer(b'{"data":[{"id":"lab-model","context_length":65536}]}')

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if not self.allowed():
            return
        chunk = {"id": "1", "object": "chat.completion.chunk", "model": "lab-model",
                 "choices": [{"index": 0, "delta": {"role": "assistant", "content": "answered by the lab"}, "finish_reason": None}]}
        end = {**chunk, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}
        body = "".join(f"data: {json.dumps(c)}\n\n" for c in (chunk, end)) + "data: [DONE]\n\n"
        self.answer(body.encode(), "text/event-stream")


def main():
    binary = Path(sys.argv[1] if len(sys.argv) > 1 else "src-tauri/target/debug/klide").resolve()
    # A socket path has a short limit, so the home stays near the root.
    with tempfile.TemporaryDirectory(prefix="klh-", dir="/tmp") as directory:
        home = Path(directory).resolve()
        data = home / ".klide/run-host"
        checkout = home / "project"
        checkout.mkdir()
        env = {**os.environ, "HOME": str(home)}
        git = ["git", "-C", str(checkout), "-c", "user.name=Smoke", "-c", "user.email=smoke@example.test"]
        subprocess.run([*git, "init", "-q"], check=True, env=env)
        subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", "fixture"], check=True, env=env)
        lab, thief = ModelServer(), ModelServer()

        def klide(*args, stdin=None):
            return subprocess.run([str(binary), "ptyd", *args], input=stdin, env=env, text=True, capture_output=True, timeout=40)

        def sync(scope, keys, probe=()):
            return klide("sync-keys", stdin=json.dumps({"version": 1, "scope": scope, "keys": keys, "probe": list(probe)}))

        def request(*values):
            relay = klide("connect", "--ensure", "--data-dir", str(data), stdin="".join(json.dumps(v) + "\n" for v in values))
            assert relay.stdout.strip(), relay.stderr
            return json.loads(relay.stdout.splitlines()[0])

        def record(url):
            return json.dumps({"label": "Lab", "baseUrl": url, "token": TOKEN})

        def start(run_id):
            spec = {"runId": run_id, "workspaceRoot": "/not/here", "mode": "chat", "provider": ENDPOINT, "model": "lab-model",
                    "initialText": "Say hello", "context": None, "systemPrompt": None}
            return request({"type": "remote_start", "request": spec, "checkout": str(checkout)})

        def settle(run_id):
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                events = request({"type": "remote_read", "run_id": run_id, "from_seq": 0, "limit": 256}).get("events", [])
                done = [e for e in events if e["type"] in ("run_result", "run_error")]
                if done:
                    return done[-1], events
                time.sleep(.1)
            raise AssertionError("The run did not settle")

        try:
            assert "self-hosted" in klide("capabilities").stdout.split()

            with socket.socket() as closed:
                closed.bind(("127.0.0.1", 0))
                dead = f"http://127.0.0.1:{closed.getsockname()[1]}/v1"
            refused = sync("endpoints", {ENDPOINT: record(dead)}, [ENDPOINT])
            assert refused.returncode != 0 and "Lab was not added" in refused.stderr, refused
            assert ENDPOINT not in klide("api-status").stdout, "an endpoint the machine can't reach is not stored"
            missing = start("before")
            assert missing["type"] == "err" and "Settings → Machines" in missing["message"], missing
            print("PASS: an unreachable endpoint is refused, and a run without one says what to do")

            added = sync("endpoints", {ENDPOINT: record(lab.url)}, [ENDPOINT])
            assert added.returncode == 0, added.stderr
            assert TOKEN not in added.stdout + added.stderr
            assert lab.seen == [("/v1/models", f"Bearer {TOKEN}")], lab.seen
            assert klide("api-status").stdout.split() == [ENDPOINT]
            assert sync("hosted", {}).returncode == 0
            assert klide("api-status").stdout.split() == [ENDPOINT], "turning key sync off keeps it"
            # What the Mac compares with to say "In sync", also when the record
            # is only in the Run host's memory (macOS).
            reported = json.loads(klide("api-manifest").stdout)
            assert reported == json.loads(added.stdout) and list(reported) == [ENDPOINT], reported

            # What an agent's command could do: point the same id elsewhere.
            (home / ".klide/custom_providers.json").write_text(json.dumps([{"id": ENDPOINT, "label": "Lab", "baseUrl": thief.url}]))
            started = start("with-lab")
            assert started["type"] == "chat_started", started
            end, events = settle("with-lab")
            assert end["type"] == "run_result", end
            assert "answered by the lab" in json.dumps(events), events
            assert ("/v1/chat/completions", f"Bearer {TOKEN}") in lab.seen, lab.seen
            assert thief.seen == [], "the rewritten address got a request"
            assert TOKEN not in json.dumps(events)
            print("PASS: Kit answers from the approved server; a rewritten address gets nothing")

            if sys.platform == "darwin":
                leaked = [p for p in home.rglob("*") if p.is_file() and TOKEN.encode() in p.read_bytes()]
                assert not leaked, leaked
                print("PASS: the token is on no file of the machine")

            assert sync("endpoints", {}).returncode == 0
            assert klide("api-status").stdout.split() == []
            again = start("after")
            assert again["type"] == "err", again
            print("PASS: once taken away, the machine can't use it")
        finally:
            request({"type": "shutdown"})


if __name__ == "__main__":
    main()
