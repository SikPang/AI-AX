import asyncio
import json
import httpx

from app.domain.enums import Provider
from app.domain.models import ClaimedJob, ProviderOptions, JobCompletion
from app.application.ports import QueueError
from datetime import timezone

class QueueClient:
    def __init__(self, client: httpx.AsyncClient, site_url: str, sites_token: str, worker_token: str, enabled_providers: set[Provider]):
        self._client = client
        self._site_url = site_url.rstrip("/")
        self._enabled_providers = set(enabled_providers)

        self._headers = {
            "OAI-Sites-Authorization": f"Bearer {sites_token}",
            "X-CrossCheck-Worker-Token": worker_token,
            "Content-Type": "application/json",
            "Accept": "application/json",
        }

        if Provider.GPT in enabled_providers:
            self._headers["X-CrossCheck-GPT-Enabled"] = "1"

        if Provider.CLAUDE in enabled_providers:
            self._headers["X-CrossCheck-Claude-Enabled"] = "1"

    async def _post(self, path: str, payload: dict[str, object], timeout_seconds: float = 5.0) -> httpx.Response:
        request = httpx.Request(
            "POST",
            self._site_url + path,
            headers=self._headers,
            json=payload,
        )

        async with asyncio.timeout(timeout_seconds):
            return await self._client.send(
                request,
                auth=None,
                follow_redirects=False,
            )

    async def claim(self) -> ClaimedJob | None:
        try:
            response = await self._post("/worker/claim", {})
        except (TimeoutError, httpx.RequestError):
            raise QueueError("connection_failed", retryable=True) from None

        if response.status_code == 204:
            return None

        if response.status_code != 200:
            raise QueueError(
                f"http_{response.status_code}",
                retryable=response.status_code >= 500,
            )

        try:
            payload = response.json()

            if not isinstance(payload, dict) or payload.get("kind") != "crosscheck":
                raise ValueError("Invalid job")

            data = payload["input"]

            job = ClaimedJob(
                job_id=payload["job_id"],
                question=data["question"],
                context=data["context"],
                options=ProviderOptions(
                    provider=data["provider"],
                    model=data["model"],
                    reasoning_effort=data["reasoning_effort"],
                    web_search=data["web_search"],
                ),
                seconds_remaining=payload["seconds_remaining"],
            )

            if job.options.provider not in self._enabled_providers:
                raise ValueError("Unsupported provider")

            return job

        except (ValueError, KeyError, TypeError):
            raise QueueError("invalid_job") from None

    # 실행 결과를 Sites에 제출하고 서버가 저장을 완료했는지 확인
    async def complete(self, completion: JobCompletion, timeout_seconds: float) -> None:
        payload = {
            "job_id": str(completion.job_id),
            "execution_id": str(completion.execution_id),
            "kind": "crosscheck",
            "result": serialize_sites_result(completion),
            "worker_started_at": completion.worker_started_at.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "worker_finished_at": completion.worker_finished_at.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "worker_elapsed_ms": completion.worker_elapsed_ms,
        }

        try:
            response = await self._post(
                "/worker/complete",
                payload,
                timeout_seconds,
            )
        except (TimeoutError, httpx.RequestError):
            raise QueueError("connection_failed", retryable=True) from None

        if response.status_code != 200:
            raise QueueError(
                f"http_{response.status_code}",
                retryable=response.status_code >= 500,
            )

        try:
            data = response.json()

            if data.get("status") not in ("completed", "already_completed"):
                raise ValueError("Unexpected response")

        except (ValueError, AttributeError):
            raise QueueError("unexpected_response") from None

# 내부의 ProviderResult를 기존 Sites 서버가 받아들일 수 있는 JSON 형식으로 변환
# 내부 모델과 외부 서버의 데이터 형식을 변환하는 역할도 어댑터의 책임
def serialize_sites_result(completion: JobCompletion) -> dict[str, object]:
    result = completion.result
    evidence = result.evidence
    options = completion.options

    if result.outcome != "b_complete":
        return {"status": result.outcome}

    payload = {
        "status": "b_complete",
        "answer": result.answer,
        "sources": [
            {
                "url": source.url,
                "title": (source.title or source.url)[:240],
                "evidence": [source.source_type or "provider_source"],
            }
            for source in evidence.sources
            if source.url
        ][:24],
        "metadata": {
            "provider": options.provider,
            "requested_model": result.requested_model,
            "model": result.reported_model,
            "requested_effort": result.requested_effort,
            "reported_effort": result.reported_effort,
            "web_search": options.web_search,
            "web_calls": len(evidence.tool_events),
            "web_evidence": evidence.model_dump(mode="json"),
            "output_tokens": result.token_usage.output_tokens if result.token_usage else None,
            "provider_elapsed_seconds": result.duration_seconds,
            "input_fields": ["question", "context"],
            "new_request": True,
        },
    }

    if len(json.dumps(payload, ensure_ascii=False).encode("utf-8")) > 120 * 1024:
        return {"status": "response_too_large"}

    return payload