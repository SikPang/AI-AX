import asyncio
from datetime import UTC, datetime
from time import perf_counter
from uuid import UUID

import httpx

from app.application.ports import QueueError
from app.domain.enums import JobState, Provider
from app.domain.models import (
    ClaimedJob,
    JobCompletion,
    ProviderOptions,
    WebEvidence,
    is_identifiable_web_url,
)
from app.infrastructure.sites import (
    SITES_WHITESPACE,
    SitesOriginError,
    encode_json,
    normalize_sites_origin,
    post_sites_json,
)

__all__ = [
    "QueueClient",
    "SitesOriginError",
    "normalize_sites_origin",
    "serialize_sites_result",
]

_REQUEST_TIMEOUT = 5.0
_STATUS_TIMEOUT = 2.0
_MAX_CLAIM_BYTES = 64 * 1024
_MAX_ACK_BYTES = 4 * 1024
_MAX_RESULT_BYTES = 120 * 1024
_MAX_RECEIPT_BYTES = 128 * 1024
_MAX_CROSSCHECK_SECONDS = 117  # 12 s pickup + 90 s execution + 15 s return.
_MAX_SOURCES = 24
_MAX_WEB_CALLS = 16
_MAX_SAFE_JSON_INTEGER = 2**53 - 1
_CLAIM_FIELDS = {"job_id", "kind", "input", "seconds_remaining"}
_INPUT_FIELDS = {
    "question",
    "context",
    "provider",
    "model",
    "reasoning_effort",
    "web_search",
}
_WEB_ACTIONS = {
    Provider.GPT: {"web_search": "search", "web_fetch": "open_page"},
    Provider.CLAUDE: {"web_search": "WebSearch", "web_fetch": "WebFetch"},
}
_TARGET_EVIDENCE = {"web_fetch": "page_fetch", "find_in_page": "find_in_page"}


class QueueClient:
    def __init__(
        self,
        client: httpx.AsyncClient,
        site_url: str,
        sites_token: str,
        worker_token: str,
        enabled_providers: set[Provider],
        *,
        trusted_host: str,
    ):
        self._client = client
        self._site_url = normalize_sites_origin(site_url, trusted_host)
        self._enabled_providers = frozenset(enabled_providers)
        self._headers = {
            "OAI-Sites-Authorization": f"Bearer {sites_token}",
            "X-CrossCheck-Worker-Token": worker_token,
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Accept-Encoding": "identity",
        }

        if Provider.GPT in self._enabled_providers:
            self._headers["X-CrossCheck-GPT-Enabled"] = "1"
        if Provider.CLAUDE in self._enabled_providers:
            self._headers["X-CrossCheck-Claude-Enabled"] = "1"

    async def _post(
        self,
        path: str,
        body: bytes,
        timeout_seconds: float,
        response_limit: int,
        invalid_response: QueueError,
    ) -> tuple[int, dict[str, object]]:
        try:
            return await post_sites_json(
                self._client,
                self._site_url + path,
                self._headers,
                body,
                timeout_seconds=timeout_seconds,
                response_limit=response_limit,
                success_status=200,
            )
        except (TypeError, ValueError, RecursionError):
            raise invalid_response from None
        except (TimeoutError, httpx.RequestError):
            raise QueueError("connection_failed", retryable=True) from None

    async def claim(self) -> ClaimedJob | None:
        started = perf_counter()
        status, payload = await self._post(
            "/worker/claim",
            b"{}",
            _REQUEST_TIMEOUT,
            _MAX_CLAIM_BYTES,
            QueueError("invalid_job", job_scoped=True),
        )
        if status == 204:
            return None
        if status != 200:
            raise _http_error(status)
        if payload.get("kind") == "echo":
            raise QueueError("unsupported_job_kind", job_scoped=True)

        try:
            if payload.keys() != _CLAIM_FIELDS or payload["kind"] != "crosscheck":
                raise ValueError
            values = payload["input"]
            job_id = payload["job_id"]
            if not isinstance(values, dict) or values.keys() != _INPUT_FIELDS:
                raise ValueError
            if not isinstance(job_id, str) or str(UUID(job_id)) != job_id:
                raise ValueError
            job = ClaimedJob(
                job_id=job_id,
                question=values["question"],
                context=values["context"],
                options=ProviderOptions(
                    provider=values["provider"],
                    model=values["model"],
                    reasoning_effort=values["reasoning_effort"],
                    web_search=values["web_search"],
                ),
                seconds_remaining=payload["seconds_remaining"],
            )
            if (
                job.options.provider not in self._enabled_providers
                or job.seconds_remaining > _MAX_CROSSCHECK_SECONDS
                or not job.question.strip(SITES_WHITESPACE)
            ):
                raise ValueError
        except (ValueError, TypeError, OverflowError):
            raise QueueError("invalid_job", job_scoped=True) from None

        # Sites samples the remaining time just before sending. Deducting the
        # full round trip also covers a delayed or fragmented response.
        return job.model_copy(
            update={
                "seconds_remaining": max(
                    0.0, job.seconds_remaining - (perf_counter() - started)
                )
            }
        )

    async def get_status(self, job_id: UUID, timeout_seconds: float) -> JobState:
        status, payload = await self._post(
            "/worker/status",
            encode_json({"job_id": str(job_id)}),
            min(_STATUS_TIMEOUT, timeout_seconds),
            _MAX_ACK_BYTES,
            QueueError("invalid_job_status", job_scoped=True),
        )
        if status == 404:
            raise QueueError("job_not_found", job_scoped=True)
        if status != 200:
            raise _http_error(status)
        if payload.keys() == {"job_id", "state"} and payload["job_id"] == str(job_id):
            state = payload["state"]
            if isinstance(state, str) and state in (
                JobState.CLAIMED,
                JobState.COMPLETED,
                JobState.TIMED_OUT,
                JobState.CANCELLED,
            ):
                return JobState(state)
        raise QueueError("invalid_job_status", job_scoped=True)

    async def complete(self, completion: JobCompletion, timeout_seconds: float) -> None:
        deadline = perf_counter() + timeout_seconds
        body = encode_json(
            {
                "job_id": str(completion.job_id),
                "execution_id": str(completion.execution_id),
                "kind": "crosscheck",
                "result": serialize_sites_result(completion),
                "worker_started_at": _sites_time(completion.worker_started_at),
                "worker_finished_at": _sites_time(completion.worker_finished_at),
                "worker_elapsed_ms": completion.worker_elapsed_ms,
            }
        )
        if len(body) > _MAX_RECEIPT_BYTES:
            raise QueueError("invalid_result", job_scoped=True)

        for attempt in range(3):
            remaining = deadline - perf_counter()
            if remaining <= 0:
                raise QueueError("job_timeout", job_scoped=True)
            try:
                await self._send_completion(body, min(_REQUEST_TIMEOUT, remaining))
                return
            except QueueError as error:
                if not error.retryable or attempt == 2:
                    raise
                delay = min(0.5 * (attempt + 1), max(0.0, deadline - perf_counter()))
                await asyncio.sleep(delay)

    async def _send_completion(self, body: bytes, timeout_seconds: float) -> None:
        status, response = await self._post(
            "/worker/complete",
            body,
            timeout_seconds,
            _MAX_ACK_BYTES,
            QueueError("completion_unconfirmed", retryable=True),
        )
        if (
            status == 200
            and response.keys() == {"status"}
            and response["status"] in ("completed", "already_completed")
        ):
            return
        if 200 <= status < 300:
            raise QueueError("completion_unconfirmed", retryable=True)
        if status == 409:
            raise QueueError("result_rejected", job_scoped=True)
        if status in (400, 413, 422):
            raise QueueError("invalid_result", job_scoped=True)
        raise _http_error(status)


def _http_error(status: int) -> QueueError:
    if status in (401, 403) or 300 <= status < 400:
        return QueueError("access_rejected")
    return QueueError(f"http_{status}", retryable=status in (408, 429) or status >= 500)


def _sites_time(value: datetime) -> str:
    return (
        value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    )


def _serialize_web_evidence(
    completion: JobCompletion,
) -> tuple[list[dict[str, object]], dict[str, object]]:
    evidence = (
        completion.result.evidence if completion.options.web_search else WebEvidence()
    )
    action_names = _WEB_ACTIONS[completion.options.provider]
    calls: list[dict[str, str]] = []
    targets: dict[str, list[str]] = {}
    search_performed = page_fetch_performed = False
    for event in evidence.tool_events:
        url = event.target_url
        if url is not None and not is_identifiable_web_url(url):
            url = None
        if len(calls) < _MAX_WEB_CALLS:
            call = {
                "action": action_names.get(event.tool_name, event.tool_name[:64]),
                "status": event.status[:64],
            }
            if url is not None:
                call["target_url"] = url
            calls.append(call)
        if event.status == "completed":
            search_performed |= event.tool_name == "web_search"
            page_fetch_performed |= event.tool_name == "web_fetch" and url is not None
            if url is not None and event.tool_name in _TARGET_EVIDENCE:
                targets.setdefault(url, []).append(_TARGET_EVIDENCE[event.tool_name])

    sources: dict[str, tuple[str, list[str]]] = {}

    def add_source(url: str, title: str | None, labels: list[str]) -> None:
        if url not in sources and len(sources) == _MAX_SOURCES:
            return
        fallback = url[:240]
        current_title, current_labels = sources.setdefault(url, (fallback, []))
        if title and title.strip() and current_title == fallback:
            sources[url] = (title.strip()[:240], current_labels)
        for label in labels:
            if label not in current_labels:
                current_labels.append(label)

    for source in evidence.sources:
        url = source.url
        if url is None or not is_identifiable_web_url(url):
            continue
        if source.source_type == "page_target":
            labels = targets.get(url, ["provider_source"])
        elif source.source_type == "citation":
            labels = ["answer_citation"]
        elif source.source_type == "search_result":
            labels = ["search_result"]
        else:
            labels = ["provider_source"]
        add_source(url, source.title, labels)
    for url, labels in targets.items():
        add_source(url, None, labels)

    return [
        {"url": url, "title": title, "evidence": labels}
        for url, (title, labels) in sources.items()
    ], {
        "search_performed": search_performed,
        "page_fetch_performed": page_fetch_performed,
        "calls": calls,
        "calls_truncated": len(evidence.tool_events) > _MAX_WEB_CALLS,
        "claim_status": "not_verified_by_worker",
    }


def serialize_sites_result(completion: JobCompletion) -> dict[str, object]:
    result = completion.result
    options = completion.options
    fallback = (
        {"fallback": completion.fallback.model_dump(mode="json")}
        if completion.fallback is not None
        else {}
    )
    if result.outcome != "b_complete":
        return {"status": result.outcome, **fallback}

    answer = result.answer
    if not answer or not answer.strip(SITES_WHITESPACE):
        return {"status": "incomplete_response", **fallback}
    if (
        len(answer) > _MAX_RESULT_BYTES
        or len(answer.encode("utf-8")) > _MAX_RESULT_BYTES
    ):
        return {"status": "response_too_large", **fallback}

    sources, web_evidence = _serialize_web_evidence(completion)
    output_tokens = result.token_usage.output_tokens if result.token_usage else None
    if output_tokens is not None and output_tokens > _MAX_SAFE_JSON_INTEGER:
        output_tokens = None
    # Millisecond precision keeps the compact size check in sync with JSON.stringify.
    elapsed: float | int | None = None
    if result.duration_seconds <= 150:
        duration = round(result.duration_seconds, 3)
        elapsed = int(duration) if duration.is_integer() else duration
    payload = {
        "status": "b_complete",
        "answer": answer,
        "sources": sources,
        **fallback,
        "metadata": {
            "provider": options.provider,
            "requested_model": result.requested_model,
            "model": result.reported_model,
            "requested_effort": result.requested_effort,
            "reported_effort": result.reported_effort,
            "web_search": options.web_search,
            "web_calls": len(result.evidence.tool_events) if options.web_search else 0,
            "web_evidence": web_evidence,
            "output_tokens": output_tokens,
            "provider_elapsed_seconds": elapsed,
            "input_fields": ["question", "context"],
            "stored": False if options.provider == Provider.GPT else None,
            "new_request": True,
        },
    }

    if len(encode_json(payload)) > _MAX_RESULT_BYTES:
        return {"status": "response_too_large", **fallback}
    return payload
