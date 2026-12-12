from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser

import httpx

from infrastructure.ai.providers.base import ProviderError, STTResult
from infrastructure.ai.providers.http import ProviderResultUnknownError, is_replayable
from infrastructure.redact import redact_sensitive_text
from infrastructure.text import strict_json_loads, valid_db_text


def response_retry_after(resp: httpx.Response) -> float | None:
    """保留服务端冷却要求，兼容秒数与 HTTP 日期；非法值交由调用方退避。"""
    value = resp.headers.get("Retry-After")
    if not value:
        return None
    try:
        seconds = float(value)
    except ValueError:
        try:
            retry_at = parsedate_to_datetime(value)
        except (TypeError, ValueError, OverflowError):
            return None
        if retry_at.tzinfo is None:
            retry_at = retry_at.replace(tzinfo=UTC)
        return max(0.0, (retry_at - datetime.now(UTC)).total_seconds())
    # 冷却时间最终会写入数据库，异常秒数不能溢出时间戳计算。
    maximum = (datetime.max.replace(tzinfo=UTC) - datetime.now(UTC)).total_seconds()
    return seconds if 0 <= seconds < maximum - 1 else None


class _ErrorPageText(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []
        self.hidden_tag: str | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in {"script", "style"}:
            self.hidden_tag = tag

    def handle_endtag(self, tag: str) -> None:
        if tag == self.hidden_tag:
            self.hidden_tag = None

    def handle_data(self, data: str) -> None:
        if self.hidden_tag is None:
            self.parts.append(data)


def _non_json_error(resp: httpx.Response) -> dict:
    content_type = resp.headers.get("content-type", "").partition(";")[0].strip().lower()
    metadata = {"content_type": content_type or "unknown", "body_bytes": len(resp.content)}
    sample = resp.content[: 64 * 1024]
    text = sample.decode("utf-8", errors="replace")
    if content_type == "text/html" or text.lstrip().lower().startswith(("<!doctype html", "<html")):
        parser = _ErrorPageText()
        parser.feed(text)
        text = " ".join(parser.parts)
    elif not content_type.startswith("text/") and (
        content_type
        or any(character == "\ufffd" or (ord(character) < 32 and not character.isspace()) for character in text)
    ):
        return metadata
    diagnostic = redact_sensitive_text(" ".join(text.split())) or ""
    return {**metadata, "raw": diagnostic[:500]} if diagnostic else metadata


def invalid_response(resp: httpx.Response, message: str) -> ProviderError | ProviderResultUnknownError:
    if resp.is_success and not is_replayable(resp.request):
        return ProviderResultUnknownError(resp.request.method, str(resp.request.url))
    return ProviderError(message, status_code=resp.status_code if resp.is_error else 502)


def response_json(resp: httpx.Response) -> dict:
    """成功必须有明确对象；非幂等请求的损坏回执不能触发重提。"""
    if not resp.is_success and not resp.is_error:
        raise ProviderError("Unexpected provider HTTP status", status_code=resp.status_code)
    try:
        body = strict_json_loads(resp.content)
        if not isinstance(body, dict):
            raise ValueError("Expected a JSON object")
        return body
    except ValueError as exc:
        if resp.is_error:
            return _non_json_error(resp)
        raise invalid_response(resp, "Invalid provider response") from exc


def parse_stream_event(raw: str | bytes, *, channel: str) -> dict:
    try:
        value = strict_json_loads(raw)
    except (TypeError, ValueError) as exc:
        raise ProviderError(f"{channel} returned invalid JSON", status_code=502) from exc
    if not isinstance(value, dict):
        raise ProviderError(f"{channel} returned an invalid event", status_code=502)
    return value


def transcription_result(text: object, *, family: str) -> STTResult:
    if not isinstance(text, str) or not valid_db_text(text):
        raise ProviderError(f"{family} transcription response has invalid text", status_code=502)
    return STTResult(text=text.strip())


def _format_err(family: str, err: object) -> str:
    if isinstance(err, str):
        return f"{family} error: {err}"
    if isinstance(err, dict):
        code = err.get("code", "?")
        msg = err.get("message", err.get("detail", ""))
        return f"{family} error {code}: {msg}" if msg else f"{family} error {code}"
    return f"{family} error: {err!r}"


def raise_for_provider_response(resp: httpx.Response, *, family: str) -> dict:
    body = response_json(resp)
    if err := body.get("error"):
        msg = _format_err(family, err)
    elif resp.status_code >= 400:
        msg = f"{family} HTTP {resp.status_code}: {body}"
    else:
        return body
    raise ProviderError(msg, status_code=resp.status_code, body=body, retry_after_seconds=response_retry_after(resp))
