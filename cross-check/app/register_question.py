"""Register an exact UTF-8 question with the formal CrossCheck Gateway."""

import argparse
import asyncio
import getpass
import json
import os
import re
import sys
import warnings
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from uuid import UUID

import httpx

from app.auth.profile import valid_token
from app.domain.enums import Provider, ReasoningEffort
from app.domain.models import (
    DEFAULT_REASONING_EFFORT,
    MAX_QUESTION_BYTES,
    PROVIDER_MODELS,
    ProviderOptions,
    VerifiedJobInput,
)
from app.infrastructure.sites import (
    SITES_WHITESPACE,
    SitesOriginError,
    encode_json,
    normalize_sites_origin,
    post_sites_json,
)

_EXPIRY_FORMAT = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z"
)
_MAX_RECEIPT_BYTES = 64


class RegistrationError(Exception):
    pass


@dataclass(frozen=True)
class RegistrationReceipt:
    registration_id: str
    job_id: str
    expires_at: str
    verification_receipt: str


def read_question(path: Path | None) -> str:
    try:
        if path is None:
            if sys.stdin.isatty():
                print("질문 원문을 입력하고 Ctrl+D로 제출해 주세요.", file=sys.stderr)
            data = sys.stdin.buffer.read(MAX_QUESTION_BYTES + 1)
        else:
            with path.open("rb") as source:
                data = source.read(MAX_QUESTION_BYTES + 1)
        question = VerifiedJobInput.validate_question(data.decode("utf-8"))
        if not question.strip(SITES_WHITESPACE):
            raise ValueError
        return question
    except (OSError, ValueError):
        raise RegistrationError(
            "비어 있거나 유효한 UTF-8 8,192바이트를 초과하는 질문은 등록할 수 없어요."
        ) from None


def read_token(name: str, prompt: str) -> str:
    value = os.environ.get(name)
    if value is not None:
        return value
    if sys.stdin.isatty():
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                return getpass.getpass(prompt)
        except (EOFError, OSError, getpass.GetPassWarning):
            pass
    raise RegistrationError(
        f"{name} 값을 숨김 입력이나 로컬 환경 변수로 제공해 주세요."
    )


async def register_question(
    client: httpx.AsyncClient,
    *,
    site_url: str,
    trusted_host: str,
    sites_token: str,
    registration_token: str,
    question: str,
    options: ProviderOptions,
) -> RegistrationReceipt:
    origin = normalize_sites_origin(site_url, trusted_host)
    if not valid_token(sites_token) or len(sites_token) > 4096:
        raise RegistrationError("Sites 서비스 토큰 형식이 올바르지 않아요.")
    if not re.fullmatch(r"[0-9a-f]{64}", registration_token):
        raise RegistrationError("등록 토큰에는 소문자 16진수 64자가 필요해요.")

    try:
        status, payload = await post_sites_json(
            client,
            origin + "/owner/test-questions",
            {
                "OAI-Sites-Authorization": f"Bearer {sites_token}",
                "X-CrossCheck-Registration-Token": registration_token,
                "X-CrossCheck-Registration-Version": "2",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Accept-Encoding": "identity",
            },
            encode_json({"question": question, **options.model_dump(mode="json")}),
            timeout_seconds=5,
            response_limit=4096,
            success_status=201,
        )
        if status == 429:
            raise RegistrationError("실행 대기열이 가득 차 질문을 등록하지 못했어요.")
        if status == 409:
            raise RegistrationError(
                "질문 등록 프로토콜의 CLI와 Gateway 버전을 맞춰 주세요."
            )
        if status != 201:
            raise RegistrationError(f"질문 등록 요청이 거부됐어요 (HTTP {status}).")
        if (
            payload.keys()
            != {
                "status",
                "test_question_id",
                "job_id",
                "expires_at",
                "registration_receipt",
            }
            or payload["status"] != "registered"
        ):
            raise ValueError
        registration_id = payload["test_question_id"]
        job_id = payload["job_id"]
        expires_at = payload["expires_at"]
        receipt = payload["registration_receipt"]
        if (
            not all(
                isinstance(value, str) and str(UUID(value)) == value
                for value in (registration_id, job_id)
            )
            or not isinstance(receipt, str)
            or not 0 < len(receipt.encode("utf-8")) <= _MAX_RECEIPT_BYTES
            or not receipt.isascii()
            or not receipt.isprintable()
        ):
            raise ValueError
        if not isinstance(expires_at, str) or not _EXPIRY_FORMAT.fullmatch(expires_at):
            raise ValueError
        datetime.fromisoformat(expires_at)
    except (TimeoutError, httpx.RequestError):
        raise RegistrationError(
            "등록 응답을 확인하지 못했어요. B 작업이 이미 접수됐을 수 있어요. 자동 재전송은 하지 않았어요."
        ) from None
    except (TypeError, ValueError, RecursionError):
        raise RegistrationError(
            "등록 서버가 올바른 응답을 반환하지 않았어요. B 작업 접수 여부를 확인할 수 없어요."
        ) from None
    return RegistrationReceipt(registration_id, job_id, expires_at, receipt)


def chat_message(
    question: str, receipt: RegistrationReceipt, options: ProviderOptions
) -> str:
    payload = json.dumps(
        {
            "test_question_id": receipt.registration_id,
            "registration_receipt": receipt.verification_receipt,
            "question": question,
            "context": "",
            **options.model_dump(mode="json"),
        },
        ensure_ascii=False,
        indent=2,
    )
    longest_run = max(map(len, re.findall(r"`+", payload)), default=0)
    fence = "`" * max(3, longest_run + 1)
    return (
        "질문 등록과 함께 CrossCheck의 B 작업이 대기열에 들어갔어. "
        "도구를 호출하거나 B의 결과를 보기 전에 아래 JSON의 question에 독립적으로 답해 줘. "
        "test_question_id와 registration_receipt를 포함해 아래 JSON의 모든 값을 그대로 유지하고 "
        "initial_answer에 네 최초 답변을 넣어 "
        "CrossCheck의 crosscheck 도구로 기존 B 작업의 결과를 받아 줘.\n"
        "도구가 반환한 B의 답변과 근거를 확인하고 최종 답변을 보여 줘. "
        "응답 대기가 끝났다면 같은 test_question_id로 get_crosscheck_result를 호출해 줘. "
        "결과가 없으면 교차 검증 상태를 알려 줘.\n\n"
        f"{fence}json\n{payload}\n{fence}"
    )


async def run(args: argparse.Namespace) -> None:
    site_url = os.environ.get("CROSSCHECK_SITES_URL", "")
    trusted_host = os.environ.get("CROSSCHECK_TRUSTED_SITES_HOST", "")
    normalize_sites_origin(site_url, trusted_host)
    question = read_question(args.question_file)
    options = ProviderOptions(
        provider=args.provider,
        model=PROVIDER_MODELS[args.provider],
        reasoning_effort=args.reasoning_effort,
        web_search=args.web_search,
    )
    sites_token = read_token("CROSSCHECK_SITES_TOKEN", "Sites 서비스 토큰 (숨김)> ")
    registration_token = read_token(
        "CROSSCHECK_REGISTRATION_TOKEN", "질문 등록 토큰 (숨김)> "
    )
    async with httpx.AsyncClient(trust_env=False, follow_redirects=False) as client:
        receipt = await register_question(
            client,
            site_url=site_url,
            trusted_host=trusted_host,
            sites_token=sites_token,
            registration_token=registration_token,
            question=question,
            options=options,
        )
    print(f"접수된 B Job {receipt.job_id}", file=sys.stderr)
    print(chat_message(question, receipt, options))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m app.register_question",
        description="질문 원문을 등록해 B 작업을 접수하고 ChatGPT에 붙여 넣을 메시지를 만들어요.",
        epilog="CROSSCHECK_TRUSTED_SITES_HOST 및 CROSSCHECK_SITES_URL을 설정해 주세요. "
        "토큰은 CROSSCHECK_SITES_TOKEN과 CROSSCHECK_REGISTRATION_TOKEN으로 주입하거나 숨김 입력으로 제공해요.",
        allow_abbrev=False,
    )
    parser.add_argument(
        "--question-file",
        type=Path,
        help="UTF-8 질문 파일. 생략하면 표준 입력을 EOF까지 읽어요.",
    )
    parser.add_argument(
        "--provider",
        type=Provider,
        choices=list(Provider),
        default=Provider.CLAUDE,
        help="B Provider. 기본값은 claude예요.",
    )
    parser.add_argument(
        "--reasoning-effort",
        type=ReasoningEffort,
        choices=list(ReasoningEffort),
        default=DEFAULT_REASONING_EFFORT,
        help="B 추론 강도. 기본값은 high예요.",
    )
    parser.add_argument(
        "--web-search", action="store_true", help="이 질문의 웹 검색을 허용해요."
    )
    args, unknown = parser.parse_known_args(argv)
    if unknown:
        parser.error("지원하지 않는 인자예요. --help를 확인해 주세요.")

    try:
        asyncio.run(run(args))
    except (RegistrationError, SitesOriginError) as error:
        print(error, file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
