import httpx

from infrastructure.ai.providers._provider_errors import response_json, response_retry_after
from infrastructure.ai.providers.base import ProviderError


def raise_for_qwen_response(resp: httpx.Response) -> dict:
    """千问在 HTTP 成功时也可能用顶层 code 报错。"""
    body = response_json(resp)
    code = body.get("code") or ""
    message = body.get("message") or body.get("detail") or ""
    status_code = resp.status_code
    if code and status_code < 400:
        try:
            status_code = int(body.get("status_code") or 502)
        except (TypeError, ValueError):
            status_code = 502
    if code or status_code >= 400:
        raise ProviderError(
            f"qwen error {code or status_code}: {message or body}",
            status_code=status_code,
            body=body,
            retry_after_seconds=response_retry_after(resp),
        )
    return body
