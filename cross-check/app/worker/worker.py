from datetime import datetime, timezone
from time import perf_counter
from uuid import uuid4

from app.application.ports import QueuePort, QueueError
from app.application.orchestrator import Orchestrator
from app.domain.enums import ProviderErrorCode
from app.domain.models import ClaimedJob, VerifiedJobInput, JobCompletion, ProviderResult

class Worker:
    def __init__(self, queue: QueuePort, orchestrator: Orchestrator):
        self._queue = queue
        self._orchestrator = orchestrator

# 수령한 Job을 실행하고 그 결과를 서버에 제출
async def process_job(self, claimed: ClaimedJob) -> None:
    started = perf_counter()
    started_at = datetime.now(timezone.utc)
    execution_id = uuid4()

    deadline = started + claimed.seconds_remaining - 1.0
    budget = min(90.0, deadline - perf_counter() - 9.0)

    if budget <= 0:
        result = ProviderResult(
            outcome=ProviderErrorCode.TIMEOUT,
            error_code=ProviderErrorCode.TIMEOUT,
            requested_model=claimed.options.model,
            requested_effort=claimed.options.reasoning_effort,
            duration_seconds=perf_counter() - started,
        )
    else:
        job = VerifiedJobInput(
            job_id=claimed.job_id,
            question=claimed.question,
            context=claimed.context,
            options=claimed.options,
            timeout_seconds=budget,
        )

        result = await self._orchestrator.execute(job)

    completion = JobCompletion(
        job_id=claimed.job_id,
        execution_id=execution_id,
        options=claimed.options,
        result=result,
        worker_started_at=started_at,
        worker_finished_at=datetime.now(timezone.utc),
        worker_elapsed_ms=round((perf_counter() - started) * 1000),
    )

    remaining = deadline - perf_counter()

    if remaining <= 0:
        raise QueueError("job_timeout")

    await self._queue.complete(completion, min(5.0, remaining))