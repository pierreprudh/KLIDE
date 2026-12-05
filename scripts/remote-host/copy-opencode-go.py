"""Merge a key received on SSH stdin into the OpenCode 1 credential store."""

import fcntl
import json
import os
from pathlib import Path
import sys
import tempfile


def save_key(key):
    directory = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "opencode"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    auth_file = directory / "auth.json"
    with (directory / ".klide-copy-go.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            credentials = json.loads(auth_file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            credentials = {}
        credentials["opencode-go"] = {"type": "api", "key": key}

        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False) as output:
            temporary_path = Path(output.name)
            try:
                json.dump(credentials, output)
                output.close()
                temporary_path.replace(auth_file)
            finally:
                if temporary_path.exists():
                    temporary_path.unlink()


try:
    key = sys.stdin.buffer.read(65537).decode("utf-8")
    if not key.strip() or len(key) > 65536:
        raise ValueError("Invalid key")
    save_key(key)
except (OSError, ValueError, TypeError):
    print("FAILED")
else:
    print("COPIED")
