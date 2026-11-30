"""Report only whether the installed Vibe client can resolve its API key."""
import asyncio

async def main():
    from vibe.core.config import build_default_orchestrator, load_dotenv_values
    from vibe.core.config.harness_files import init_harness_files_manager
    from vibe.core.paths import GLOBAL_ENV_FILE
    from vibe.utils.api_keys import resolve_api_key

    init_harness_files_manager()
    orchestrator = await build_default_orchestrator()
    provider = next(p for p in orchestrator.config.providers if p.name == "mistral")
    load_dotenv_values(env_path=GLOBAL_ENV_FILE.path)
    print("true" if resolve_api_key(provider.api_key_env_var) else "false")

try:
    asyncio.run(main())
except Exception:
    # Provider/keyring exception text may contain credentials.
    print("unknown")
