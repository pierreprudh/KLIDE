"""Run with Vibe's installed Python: python test_vibe_login.py."""

import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

spec = importlib.util.spec_from_file_location("vibe_login", Path(__file__).with_name("vibe-login.py"))
login = importlib.util.module_from_spec(spec)
spec.loader.exec_module(login)


def response(status, retry_after="0"):
    return SimpleNamespace(status_code=status, headers={"retry-after": retry_after}, aclose=AsyncMock())


class SignInRetryTests(unittest.IsolatedAsyncioTestCase):
    async def test_poll_survives_a_rate_limit_without_losing_its_attempt(self):
        limited, ready = response(429), response(200)
        with patch.object(login.VibeAsyncHTTPClient, "request", AsyncMock(side_effect=[limited, ready])) as request:
            with patch.object(login.asyncio, "sleep", AsyncMock()) as sleep:
                async with login.SignInClient() as client:
                    self.assertIs(await client.get("https://console.mistral.ai/api/vibe/sign-in/poll/fixture"), ready)
                self.assertEqual(request.await_count, 2)
                sleep.assert_awaited_once_with(3)
                limited.aclose.assert_awaited_once()

    async def test_creation_and_exchange_are_never_replayed(self):
        limited = response(429)
        with patch.object(login.VibeAsyncHTTPClient, "request", AsyncMock(return_value=limited)) as request:
            with patch.object(login.asyncio, "sleep", AsyncMock()) as sleep:
                async with login.SignInClient() as client:
                    self.assertIs(await client.post("https://console.mistral.ai/api/vibe/sign-in"), limited)
                self.assertEqual(request.await_count, 1)
                sleep.assert_not_awaited()

    async def test_poll_retries_are_bounded_and_honor_a_valid_retry_after(self):
        limited = response(429, "12")
        with patch.object(login.VibeAsyncHTTPClient, "request", AsyncMock(return_value=limited)) as request:
            with patch.object(login.asyncio, "sleep", AsyncMock()) as sleep:
                async with login.SignInClient() as client:
                    self.assertIs(await client.get("https://console.mistral.ai/api/vibe/sign-in/poll/fixture"), limited)
                self.assertEqual(request.await_count, 6)
                self.assertEqual([call.args[0] for call in sleep.await_args_list], [12, 12, 12, 24, 30])


if __name__ == "__main__":
    unittest.main()
