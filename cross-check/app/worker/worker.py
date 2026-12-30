import asyncio
import logging
from datetime import UTC, datetime
from time import perf_counter
from uuid import uuid4

from app.application.orchestrator import Orchestrator
from app.application.ports import QueueError, QueuePort
from app.domain.enums import ProviderErrorCode
from app.domain.models import (
    ClaimedJob,
    JobCompletion,
    ProviderResult,
    VerifiedJobInput,
)

logger = logging.getLogger(__name__)
_PROVIDER_BUDGET = 90.0
_RESULT_RESERVE = 15.0
_DEADLINE_MARGIN = 1.0


class Worker:
    def __init__(self, queue: QueuePort, orchestrator: Orchestrator):
        self._queue = queue
        self._orchestrator = orchestrator

    async def process_job(self, claimed: ClaimedJob) -> None:
        started = perf_counter()
        started_at = datetime.now(UTC)
        deadline = started + claimed.seconds_remaining - _DEADLINE_MARGIN
        remaining = deadline - perf_counter()
        if remaining <= 0:
            raise QueueError("job_timeout", job_scoped=True)

        budget = min(_PROVIDER_BUDGET, remaining - _RESULT_RESERVE)
        if budget <= 0:
            result = ProviderResult(
                outcome=ProviderErrorCode.TIMEOUT,
                error_code=ProviderErrorCode.TIMEOUT,
                requested_model=claimed.options.model,
                requested_effort=claimed.options.reasoning_effort,
                duration_seconds=perf_counter() - started,
            )
        else:
            result = await self._orchestrator.execute(
                VerifiedJobInput(
                    job_id=claimed.job_id,
                    question=claimed.question,
                    context=claimed.context,
                    options=claimed.options,
                    timeout_seconds=budget,
                )
            )

        requires_stop = result.error_code in (
            ProviderErrorCode.AUTHENTICATION_FAILED,
            ProviderErrorCode.BILLING_BLOCKED,
        )
        try:
            await self._submit_completion(
                claimed, result, started, started_at, deadline
            )
        except QueueError as error:
            if not requires_stop or not (error.job_scoped or error.retryable):
                raise
            logger.warning("Result submission failed: %s", error.code)

        if requires_stop:
            raise QueueError("provider_access_blocked")

    async def _submit_completion(
        self,
        claimed: ClaimedJob,
        result: ProviderResult,
        started: float,
        started_at: datetime,
        deadline: float,
    ) -> None:
        finished = perf_counter()
        if finished >= deadline:
            raise QueueError("job_timeout", job_scoped=True)
        completion = JobCompletion(
            job_id=claimed.job_id,
            execution_id=uuid4(),
            options=claimed.options,
            result=result,
            worker_started_at=started_at,
            worker_finished_at=datetime.now(UTC),
            worker_elapsed_ms=round((finished - started) * 1000),
        )
        remaining = deadline - perf_counter()
        if remaining <= 0:
            raise QueueError("job_timeout", job_scoped=True)
        await self._queue.complete(completion, remaining)

    async def run(self, poll_seconds: float = 2.0) -> None:
        backoff = poll_seconds

        while True:
            try:
                claimed = await self._queue.claim()
            except QueueError as error:
                if not (error.retryable or error.job_scoped):
                    raise

                logger.warning("Claim failed: %s", error.code)
                await asyncio.sleep(backoff if error.retryable else poll_seconds)
                backoff = min(backoff * 2, 15.0) if error.retryable else poll_seconds
                continue

            backoff = poll_seconds
            if claimed is None:
                await asyncio.sleep(poll_seconds)
                continue

            try:
                await self.process_job(claimed)
            except QueueError as error:
                if not (error.retryable or error.job_scoped):
                    raise

                logger.warning("Job stopped: %s", error.code)
                if error.retryable:
                    await asyncio.sleep(poll_seconds)
