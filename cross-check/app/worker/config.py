import os
import re
from collections.abc import Mapping
from dataclasses import dataclass

from pydantic import SecretStr

from app.auth.profile import valid_token
from app.domain.enums import Provider
from app.infrastructure.queue import SitesOriginError, normalize_sites_origin

_CREDIT_CONFIRMATIONS = {
    Provider.GPT: "CROSSCHECK_GPT_PLAN_CREDITS_DISABLED",
    Provider.CLAUDE: "CROSSCHECK_CLAUDE_USAGE_CREDITS_DISABLED",
}


class WorkerConfigError(ValueError):
    pass


@dataclass(frozen=True)
class WorkerConfig:
    site_url: str
    trusted_sites_host: str
    sites_token: SecretStr
    worker_token: SecretStr
    enabled_providers: frozenset[Provider]


def load_config(env: Mapping[str, str] | None = None) -> WorkerConfig:
    if env is None:
        env = os.environ

    host = env.get("CROSSCHECK_TRUSTED_SITES_HOST", "")
    try:
        origin = normalize_sites_origin(env.get("CROSSCHECK_SITES_URL", ""), host)
    except SitesOriginError as error:
        raise WorkerConfigError(str(error)) from None

    sites_token = env.get("CROSSCHECK_SITES_TOKEN")
    if not valid_token(sites_token) or len(sites_token) > 4096:
        raise WorkerConfigError("CROSSCHECK_SITES_TOKEN is missing or invalid.")
    worker_token = env.get("CROSSCHECK_WORKER_TOKEN", "")
    if not re.fullmatch(r"[0-9a-f]{64}", worker_token):
        raise WorkerConfigError("CROSSCHECK_WORKER_TOKEN is missing or invalid.")

    names = env.get("CROSSCHECK_PROVIDERS", "").split(",")
    try:
        providers = frozenset(Provider(name.strip()) for name in names)
    except ValueError:
        raise WorkerConfigError(
            "CROSSCHECK_PROVIDERS must contain gpt, claude, or both."
        ) from None
    if len(providers) != len(names):
        raise WorkerConfigError("CROSSCHECK_PROVIDERS must list each provider once.")
    for provider, name in _CREDIT_CONFIRMATIONS.items():
        if provider in providers and env.get(name) != "1":
            raise WorkerConfigError(f"Set {name}=1 after disabling paid credits.")

    return WorkerConfig(
        site_url=origin,
        trusted_sites_host=host,
        sites_token=SecretStr(sites_token),
        worker_token=SecretStr(worker_token),
        enabled_providers=providers,
    )
