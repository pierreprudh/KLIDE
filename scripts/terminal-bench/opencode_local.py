"""Install a pinned official binary; keep Harbor's real OpenCode V2 runner/ATIF."""
import hashlib
import json
import shlex
from pathlib import Path
from harbor.agents.installed.opencode_v2 import OpenCodeV2, OpenCodeV2Options
from pydantic import Field
from apt_profile import APT_SNAPSHOT, APT_UPDATE, APT_INSTALL, bootstrap_ca


class LocalOpenCodeOptions(OpenCodeV2Options):
    binary_path: str
    binary_sha256: str = Field(pattern="^[0-9a-f]{64}$")


class LocalOpenCode(OpenCodeV2):
    options_model = LocalOpenCodeOptions
    DEFAULT_SETUP_TIMEOUT_SEC = 1200.0

    @staticmethod
    def name():
        return "opencode-local"

    def __init__(self, *args, binary_path, binary_sha256, **kwargs):
        super().__init__(*args, binary_path=str(binary_path), binary_sha256=binary_sha256, **kwargs)
        self.local_binary = Path(binary_path).resolve()
        self.binary_sha256 = binary_sha256
        if hashlib.sha256(self.local_binary.read_bytes()).hexdigest() != binary_sha256:
            raise ValueError("OpenCode binary SHA-256 mismatch")

    async def install(self, environment):
        ca_path = self.local_binary.parent.parent / "ubuntu-bootstrap-ca.crt"
        ca_sha = await bootstrap_ca(self, environment, ca_path if ca_path.is_file() else None)
        await self.ensure_system_dependencies(environment, ("coreutils",))
        # Harbor dependency names are semantic identifiers, not arbitrary apt packages.
        await self.exec_as_root(environment, command=APT_UPDATE + APT_INSTALL + "ca-certificates")
        await environment.upload_file(self.local_binary, "/usr/local/bin/opencode2")
        await self.exec_as_root(environment, command=(
            f"echo {shlex.quote(self.binary_sha256 + '  /usr/local/bin/opencode2')} | sha256sum -c - && "
            "chmod 755 /usr/local/bin/opencode2 && /usr/local/bin/opencode2 --version"
        ))
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        (self.logs_dir / "opencode-manifest.json").write_text(json.dumps({
            "binary_sha256": self.binary_sha256, "version": self._version, "apt_snapshot": APT_SNAPSHOT, "bootstrap_ca_sha256": ca_sha,
            "runner": "Harbor 0.27.0 OpenCodeV2 (unmodified run method)",
        }, indent=2) + "\n")
