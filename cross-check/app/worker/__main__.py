import argparse
import asyncio
import logging
import signal
import sys
from contextlib import AsyncExitStack

import httpx

from app.application.ports import ProviderPort, QueueError
from app.auth.errors import AuthError
from app.auth.siwc import ChatGPTAuth
from app.domain.enums import Provider
from app.providers.claude import ClaudeProvider
from app.providers.gpt import GPTProvider
from app.worker.bootstrap import run_worker
from app.worker.config import WorkerConfig, WorkerConfigError, load_config

logger = logging.getLogger(__name__)

_ENV_HELP = """Environment variables:
  CROSSCHECK_TRUSTED_SITES_HOST       Exact approved chatgpt.site hostname
  CROSSCHECK_SITES_URL                HTTPS origin for that hostname
  CROSSCHECK_SITES_TOKEN              Sites service access token
  CROSSCHECK_WORKER_TOKEN             Worker token (64 lowercase hex digits)
  CROSSCHECK_PROVIDERS                gpt, claude, or gpt,claude
  CROSSCHECK_GPT_PLAN_CREDITS_DISABLED=1     Confirm paid credits are off for GPT
  CROSSCHECK_CLAUDE_USAGE_CREDITS_DISABLED=1 Confirm extra usage is off for Claude
"""


class WorkerStartupError(Exception):
    pass


async def run(config: WorkerConfig) -> None:
    providers: dict[Provider, ProviderPort] = {}
    auth_errors: list[str] = []
    async with AsyncExitStack() as resources:
        if Provider.GPT in config.enabled_providers:
            client = await resources.enter_async_context(
                httpx.AsyncClient(trust_env=False, follow_redirects=False)
            )
            auth = ChatGPTAuth(client)
            try:
                await auth.get_access_token()
            except AuthError as error:
                auth_errors.append(f"GPT authentication failed ({error.code}).")
            providers[Provider.GPT] = GPTProvider(client, auth.get_access_token)

        if Provider.CLAUDE in config.enabled_providers:
            claude = ClaudeProvider(usage_credits_disabled=True)
            if not await claude.verify_authentication():
                auth_errors.append("Claude subscription authentication failed.")
            providers[Provider.CLAUDE] = claude

        if len(auth_errors) == len(providers):
            raise WorkerStartupError(" ".join(auth_errors))
        for error in auth_errors:
            logger.warning("%s Fallback remains available.", error)
        await run_worker(config, providers)


async def run_until_stopped(config: WorkerConfig) -> None:
    if sys.platform == "win32":
        await run(config)
        return

    loop = asyncio.get_running_loop()
    task = asyncio.current_task()
    assert task is not None
    loop.add_signal_handler(signal.SIGTERM, task.cancel)
    try:
        await run(config)
    finally:
        loop.remove_signal_handler(signal.SIGTERM)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m app.worker",
        description="Run the CrossCheck worker after checking provider authentication.",
        epilog=_ENV_HELP,
        formatter_class=argparse.RawDescriptionHelpFormatter,
        allow_abbrev=False,
    )
    _, unknown = parser.parse_known_args(argv)
    if unknown:
        parser.error("Unexpected arguments. See --help.")

    try:
        config = load_config()
        asyncio.run(run_until_stopped(config))
    except WorkerConfigError as error:
        print(f"Worker configuration error: {error}", file=sys.stderr)
        return 2
    except WorkerStartupError as error:
        print(error, file=sys.stderr)
        return 1
    except QueueError as error:
        message = {
            "access_rejected": "Worker access to the Sites queue was rejected.",
            "provider_access_blocked": "Worker stopped after a provider authentication or billing failure.",
        }.get(error.code, "Worker stopped after a queue error.")
        print(message, file=sys.stderr)
        return 1
    except (KeyboardInterrupt, asyncio.CancelledError):
        return 130
    except Exception:  # noqa: BLE001 - Keep third-party exception details out of CLI output.
        print("Worker stopped after an unexpected error.", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
