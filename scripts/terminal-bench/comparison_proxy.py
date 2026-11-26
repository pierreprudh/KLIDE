#!/usr/bin/env python3
"""Loopback-only local API audit proxy; never stores prompts or model text."""
import argparse
import http.client
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ALIAS = "kit-eval-qwen3.8-27b:32k"
LOCK = threading.Lock()


def validate(path, body):
    if path not in ("/api/chat", "/v1/chat/completions"):
        return None
    if body.get("model") != ALIAS:
        raise ValueError("Only the frozen local evaluation model is allowed")
    native = path == "/api/chat"
    options = (body.get("options") or {}) if native else body
    output = options.get("num_predict") if native else body.get("max_tokens", body.get("max_completion_tokens"))
    thinking = body.get("think") if native else body.get("reasoning_effort")
    if not isinstance(output, int) or not 1 <= output <= 8192 or thinking != (False if native else "none"):
        raise ValueError("Output/thinking settings differ from the frozen profile")
    if native and options.get("num_ctx") != 32768:
        raise ValueError("Context window differs from the frozen profile")
    if options.get("temperature", 0.7) != 0.7 or options.get("seed", 42) != 42:
        raise ValueError("Sampling settings differ from the frozen profile")
    return {"path": path, "model": body["model"], "output_limit": output,
            "thinking": thinking, "context": options.get("num_ctx", "alias-default-32768"),
            "temperature": options.get("temperature", "alias-default-0.7"),
            "seed": options.get("seed", "alias-default-42"),
            "message_count": len(body.get("messages", [])), "tool_count": len(body.get("tools", []))}


def serve(log, port=11435):
    def write(row):
        with LOCK, Path(log).open("a") as stream:
            stream.write(json.dumps(row) + "\n")
            stream.flush()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            self.forward()

        def do_POST(self):
            self.forward()

        def forward(self):
            data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            start = time.monotonic()
            record = None
            connection = None
            try:
                if self.path not in ("/api/chat", "/v1/chat/completions", "/api/tags", "/api/show", "/v1/models", "/api/version"):
                    raise ValueError("Endpoint outside the local comparison profile")
                body = json.loads(data) if data else {}
                record = validate(self.path, body)
                if record:
                    record.update({"started_at_epoch": time.time(), "type": "request"})
                    write(record)
                connection = http.client.HTTPConnection("127.0.0.1", 11434, timeout=1200)
                connection.request(self.command, self.path, data or None, {"Content-Type": "application/json"})
                response = connection.getresponse()
                self.send_response(response.status)
                self.send_header("Content-Type", response.getheader("Content-Type", "application/json"))
                self.send_header("Connection", "close")
                self.end_headers()
                first = None
                while chunk := response.read1(65536):
                    if first is None:
                        first = time.monotonic() - start
                    self.wfile.write(chunk)
                    self.wfile.flush()
                if record:
                    write({"type": "response", "started_at_epoch": record["started_at_epoch"],
                           "status": response.status, "elapsed_seconds": time.monotonic() - start,
                           "first_byte_seconds": first})
            except ValueError as error:
                write({"type": "rejected", "path": self.path, "reason": str(error)})
                self.send_error(400, str(error))
            except (OSError, http.client.HTTPException) as error:
                write({"type": "transport_error", "path": self.path, "error_type": type(error).__name__})
            finally:
                if connection:
                    connection.close()
                self.close_connection = True
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--log", type=Path, required=True)
    args = parser.parse_args()
    serve(args.log)
