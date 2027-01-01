import asyncio
import logging
from datetime import UTC, datetime
from time import perf_counter
from uuid import UUID, uuid4

from app.application.orchestrator import Orchestrator
from app.application.ports import QueueError, QueuePort
from app.domain.enums import JobState, ProviderErrorCode
from app.domain.models import (
    MAX_B_EXECUTION_SECONDS,
    RESULT_DELIVERY_SECONDS,
    ClaimedJob,
    JobCompletion,
    ProviderFallback,
    ProviderOptions,
    ProviderResult,
    VerifiedJobInput,
)

logger = logging.getLogger(__name__)
_PROVIDER_BUDGET = MAX_B_EXECUTION_SECONDS
_RESULT_RESERVE = RESULT_DELIVERY_SECONDS
_DEADLINE_MARGIN = 1.0
_STATUS_POLL_SECONDS = 2.0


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

        # Confirm the claim before starting a new Provider request. A delayed
        # preflight uses the same claim budget as inference and delivery.
        if remaining > _RESULT_RESERVE:
            start_by = deadline - _RESULT_RESERVE
            try:
                await self._check_claim(claimed.job_id, start_by)
            except QueueError as error:
                if not error.retryable:
                    raise
                await asyncio.sleep(max(0, min(0.5, start_by - perf_counter())))
                await self._check_claim(claimed.job_id, start_by)
        options = claimed.options
        alternate = self._orchestrator.fallback_options(options)
        fallback = None
        inference_deadline = min(
            perf_counter() + _PROVIDER_BUDGET, deadline - _RESULT_RESERVE
        )
        budget = inference_deadline - perf_counter()
        if alternate is not None:
            budget /= 2
        if budget <= 0:
            result = ProviderResult(
                outcome=ProviderErrorCode.TIMEOUT,
                error_code=ProviderErrorCode.TIMEOUT,
                requested_model=claimed.options.model,
                requested_effort=claimed.options.reasoning_effort,
                duration_seconds=perf_counter() - started,
            )
        else:
            result = await self._attempt(claimed, options, budget, deadline)

        if (
            alternate is not None
            and result.error_code is not None
            and perf_counter() < inference_deadline
        ):
            # Confirm ownership again before sending the same original question.
            try:
                await self._check_claim(claimed.job_id, deadline)
            except QueueError as error:
                if not error.retryable:
                    raise
                logger.warning("Could not confirm claim for fallback: %s", error.code)
                budget = 0
            else:
                budget = inference_deadline - perf_counter()
            if budget > 0:
                fallback = ProviderFallback(
                    from_provider=options.provider, reason=result.error_code
                )
                options = alternate
                result = await self._attempt(claimed, options, budget, deadline)

        requires_stop = alternate is None and result.error_code in (
            ProviderErrorCode.AUTHENTICATION_FAILED,
            ProviderErrorCode.BILLING_BLOCKED,
        )
        completion = JobCompletion(
            job_id=claimed.job_id,
            execution_id=uuid4(),
            options=options,
            fallback=fallback,
            result=result,
            worker_started_at=started_at,
            worker_finished_at=datetime.now(UTC),
            worker_elapsed_ms=round((perf_counter() - started) * 1000),
        )
        try:
            await self._submit_completion(completion, deadline)
        except QueueError as error:
            if not requires_stop or not (error.job_scoped or error.retryable):
                raise
            logger.warning("Result submission failed: %s", error.code)

        if requires_stop:
            raise QueueError("provider_access_blocked")

    async def _attempt(
        self,
        claimed: ClaimedJob,
        options: ProviderOptions,
        budget: float,
        deadline: float,
    ) -> ProviderResult:
        return await self._execute_with_status(
            VerifiedJobInput(
                job_id=claimed.job_id,
                question=claimed.question,
                context=claimed.context,
                options=options,
                timeout_seconds=budget,
            ),
            deadline,
        )

    async def _check_claim(self, job_id: UUID, deadline: float) -> None:
        remaining = deadline - perf_counter()
        if remaining <= 0:
            raise QueueError("job_timeout", job_scoped=True)
        state = await self._queue.get_status(job_id, remaining)
        if state != JobState.CLAIMED:
            raise QueueError(f"job_{state.value}", job_scoped=True)

    async def _watch_claim(
        self, job_id: UUID, deadline: float, execution: asyncio.Task[ProviderResult]
    ) -> QueueError | None:
        while True:
            done, _ = await asyncio.wait(
                {execution},
                timeout=max(0, min(_STATUS_POLL_SECONDS, deadline - perf_counter())),
            )
            if done:
                return None
            try:
                await self._check_claim(job_id, deadline)
            except QueueError as error:
                if not error.retryable:
                    return error
                logger.warning("Job status check failed: %s", error.code)

    async def _execute_with_status(
        self, job: VerifiedJobInput, deadline: float
    ) -> ProviderResult:
        async with asyncio.TaskGroup() as group:
            execution = group.create_task(self._orchestrator.execute(job))
            monitor = group.create_task(
                self._watch_claim(job.job_id, deadline, execution)
            )
            done, _ = await asyncio.wait(
                {execution, monitor}, return_when=asyncio.FIRST_COMPLETED
            )
            stopped = monitor.result() if monitor in done else None
            if stopped is not None:
                # Wait for Orchestrator and Provider cleanup before taking another Job.
                execution.cancel()
            else:
                monitor.cancel()
        if stopped is not None:
            raise stopped
        return execution.result()

    async def _submit_completion(
        self, completion: JobCompletion, deadline: float
    ) -> None:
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
