from typing import Protocol

from app.domain.models import ProviderResult, VerifiedJobInput, ClaimedJob, JobCompletion

class ProviderPort(Protocol):
    async def execute(self, job: VerifiedJobInput) -> ProviderResult:
        """Run one independent request from the verified job.

        The caller enforces the execution budget. On cancellation, stop and
        clean up local I/O and subprocesses, then re-raise CancelledError.
        Normalize web tool names to web_search, web_fetch, or find_in_page.
        """
        ...

class QueuePort(Protocol):
    async def claim(self) -> ClaimedJob | None:
        ...

    async def complete(self, completion: JobCompletion, timeout_seconds: float) -> None:
        ...

class QueueError(Exception):
    def __init__(self, code: str, retryable: bool = False):
        super().__init__(code)
        self.code = code
        self.retryable = retryable