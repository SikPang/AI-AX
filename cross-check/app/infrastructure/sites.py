"""Shared HTTP transport for the configured CrossCheck Sites origin."""

import asyncio
import json
import re
from contextlib import aclosing

import httpx

_SITES_HOST = re.compile(
    r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+chatgpt\.site",
    re.ASCII | re.IGNORECASE,
)
# ECMAScript trim characters, including the BOM used by the Sites validator.
SITES_WHITESPACE = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006"
    "\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


class SitesOriginError(ValueError):
    pass


def normalize_sites_origin(site_url: str, trusted_host: str) -> str:
    if len(trusted_host) > 253 or not _SITES_HOST.fullmatch(trusted_host):
        raise SitesOriginError(
            "CROSSCHECK_TRUSTED_SITES_HOST must be the approved chatgpt.site hostname."
        )
    origin = f"https://{trusted_host.lower()}"
    if not site_url.isascii() or site_url.lower().removesuffix("/") not in (
        origin,
        f"{origin}:443",
    ):
        raise SitesOriginError(
            "CROSSCHECK_SITES_URL must be the approved HTTPS origin."
        )
    return origin


async def post_sites_json(
    client: httpx.AsyncClient,
    url: str,
    headers: dict[str, str],
    body: bytes,
    *,
    timeout_seconds: float,
    response_limit: int,
    success_status: int,
) -> tuple[int, dict[str, object]]:
    request = httpx.Request("POST", url, headers=headers, content=body)
    async with asyncio.timeout(timeout_seconds):
        response = await client.send(
            request, auth=None, follow_redirects=False, stream=True
        )
        async with aclosing(response):
            if response.status_code != success_status:
                return response.status_code, {}
            return response.status_code, await _read_json(response, response_limit)


def _unique_json_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON key")
        result[key] = value
    return result


def _invalid_json_constant(value: str) -> None:
    raise ValueError("Invalid JSON constant")


async def _read_json(response: httpx.Response, limit: int) -> dict[str, object]:
    content_type = response.headers.get("content-type", "").split(";", 1)[0]
    encoding = response.headers.get("content-encoding", "identity")
    if (
        content_type.strip().lower() != "application/json"
        or encoding.lower() != "identity"
    ):
        raise ValueError("Unexpected JSON response headers")

    body = bytearray()
    async for chunk in response.aiter_bytes():
        if len(body) + len(chunk) > limit:
            raise ValueError("JSON response exceeds limit")
        body.extend(chunk)
    payload = json.loads(
        body.decode("utf-8"),
        object_pairs_hook=_unique_json_object,
        parse_constant=_invalid_json_constant,
    )
    if not isinstance(payload, dict):
        raise TypeError("Expected a JSON object")
    return payload


def encode_json(payload: dict[str, object]) -> bytes:
    return json.dumps(
        payload, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode("utf-8")
