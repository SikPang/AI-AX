import httpx

from app.application.orchestrator import Orchestrator
from app.application.ports import ProviderPort
from app.domain.enums import Provider
from app.infrastructure.queue import QueueClient
from app.worker.config import WorkerConfig
from app.worker.worker import Worker


async def run_worker(
    config: WorkerConfig, providers: dict[Provider, ProviderPort]
) -> None:
    async with httpx.AsyncClient(trust_env=False, follow_redirects=False) as client:
        queue = QueueClient(
            client=client,
            site_url=config.site_url,
            trusted_host=config.trusted_sites_host,
            sites_token=config.sites_token.get_secret_value(),
            worker_token=config.worker_token.get_secret_value(),
            enabled_providers=set(providers),
        )

        orchestrator = Orchestrator(providers)
        worker = Worker(queue, orchestrator)

        await worker.run()
