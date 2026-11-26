import hashlib
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock,patch
import apt_profile


class AptProfileTests(unittest.IsolatedAsyncioTestCase):
    async def test_bootstrap_is_pinned_and_only_fills_a_missing_public_ca_store(self):
        with tempfile.TemporaryDirectory() as directory:
            bundle=Path(directory)/'ca.crt';bundle.write_bytes(b'public test roots')
            digest=hashlib.sha256(bundle.read_bytes()).hexdigest()
            agent=SimpleNamespace(exec_as_root=AsyncMock())
            env=SimpleNamespace(upload_file=AsyncMock())
            with patch('apt_profile.CA_BUNDLE_SHA256',digest):
                self.assertEqual(await apt_profile.bootstrap_ca(agent,env,bundle),digest)
            command=agent.exec_as_root.call_args.kwargs['command']
            self.assertIn(digest,command)
            self.assertIn('if [ ! -s /etc/ssl/certs/ca-certificates.crt ]',command)
            self.assertIn('chmod 644',command)
            with self.assertRaisesRegex(ValueError,'SHA-256 mismatch'):
                await apt_profile.bootstrap_ca(agent,env,bundle)

    def test_index_failures_are_fatal_and_snapshot_is_identical_for_update_and_install(self):
        self.assertIn('APT::Update::Error-Mode=any',apt_profile.APT_UPDATE)
        for command in [apt_profile.APT_UPDATE,apt_profile.APT_INSTALL]:
            self.assertIn('--snapshot '+apt_profile.APT_SNAPSHOT,command)
            self.assertNotIn('allow-unauthenticated',command)
            self.assertNotIn('Verify-Peer=false',command)
