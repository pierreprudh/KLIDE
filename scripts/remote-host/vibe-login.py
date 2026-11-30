"""Vibe's browser sign-in for a machine without a local browser.

Run with the Python from the official uv Vibe install. The installed Vibe
client owns PKCE, polling, exchange, and credential storage. Only the browser
URL and a completion message cross SSH; credentials stay on this machine.
"""

import asyncio
import sys

from vibe.core.config import build_default_orchestrator, load_dotenv_values
from vibe.core.config.harness_files import init_harness_files_manager
from vibe.core.paths import GLOBAL_ENV_FILE
from vibe.setup.auth.api_key_persistence import persist_api_key
from vibe.setup.auth.browser_sign_in import BrowserSignInService
from vibe.setup.auth.http_browser_sign_in_gateway import HttpBrowserSignInGateway
from vibe.utils.api_keys import resolve_api_key
from vibe.utils.http import VibeAsyncHTTPClient, build_ssl_context


class SignInClient(VibeAsyncHTTPClient):
    async def request(self, method, url, **kwargs):
        # A transient rate limit must not discard the in-memory PKCE verifier
        # after the person has already completed the browser step. Retry only
        # polling GETs; never replay credential creation or exchange POSTs.
        for attempt in range(6):
            response = await super().request(method, url, **kwargs)
            if response.status_code >= 400:
                print(f"Mistral sign-in server returned HTTP {response.status_code}.", file=sys.stderr, flush=True)
            if method.upper() != "GET" or response.status_code != 429 or attempt == 5:
                return response
            try:
                retry_after = float(response.headers.get("retry-after", "0"))
            except ValueError:
                retry_after = 0
            delay = min(30, max(3 * 2**attempt, retry_after))
            await response.aclose()
            print("Mistral is busy; waiting before checking sign-in again…", flush=True)
            await asyncio.sleep(delay)


async def main():
    init_harness_files_manager()
    orchestrator = await build_default_orchestrator()
    provider = next(p for p in orchestrator.config.providers if p.name == "mistral")
    load_dotenv_values(env_path=GLOBAL_ENV_FILE.path)
    if "--status" in sys.argv:
        print("vibeLogin=" + str(bool(resolve_api_key(provider.api_key_env_var))).lower())
        return

    def open_browser(url):
        print("Open this page in your browser to sign Vibe in on this machine:", flush=True)
        print(url, flush=True)
        print("Waiting for browser sign-in…", flush=True)
        return True

    async with SignInClient(verify=build_ssl_context()) as client:
        async with HttpBrowserSignInGateway(
            provider.browser_auth_base_url, provider.browser_auth_api_base_url, client=client
        ) as gateway:
            service = BrowserSignInService(gateway, open_browser=open_browser, poll_interval=6)
            credential = await service.authenticate()
            outcome = persist_api_key(provider, credential, orchestrator=orchestrator)
            if outcome != "completed":
                raise RuntimeError("Vibe could not save the sign-in credential on this machine")
    print("Vibe signed in on this machine.", flush=True)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except Exception:
        # HTTP and keyring exception text may contain credential material.
        print("Vibe sign-in failed. Retry sign-in or reinstall Vibe.", file=sys.stderr)
        sys.exit(1)
