from typing import Protocol
from uuid import UUID

from app.domain.enums import JobState
from app.domain.models import (
    ClaimedJob,
    JobCompletion,
    ProviderResult,
    VerifiedJobInput,
)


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
        """Poll once. The returned time budget accounts for transport delay."""

    async def get_status(self, job_id: UUID, timeout_seconds: float) -> JobState:
        """Read the state of this Worker's claimed Job within the caller's budget."""

    async def complete(self, completion: JobCompletion, timeout_seconds: float) -> None:
        """Deliver one receipt, allowing identical retries within the total timeout."""


class QueueError(Exception):
    def __init__(self, code: str, retryable: bool = False, *, job_scoped: bool = False):
        super().__init__(code)
        self.code = code
        self.retryable = retryable
        self.job_scoped = job_scoped
