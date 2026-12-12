import base64

import httpx

from infrastructure.ai.providers._provider_errors import invalid_response, response_json, response_retry_after
from infrastructure.ai.providers.base import ProviderError

# MiniMax 用 base_resp.status_code 承载自有错误分类（叠加在 HTTP 状态码之上）；映射为 HTTP 状态，使错误分类与同条件 OpenAI 错误一致。
_BASE_RESP_TO_HTTP: dict[int, int] = {
    1002: 429,  # rate limit
    1004: 401,  # auth
    1008: 402,  # billing
    1013: 400,  # bad params
    1026: 400,  # content moderation — 敏感输入，下游按消息关键字分类
    1027: 400,  # content filter — 下游按消息关键字分类
    1039: 429,  # concurrency / quota
    2013: 400,  # invalid param
    2056: 402,  # token plan exhausted
}

# MiniMax 把套餐/额度拒单归到通用 invalid-param 码下，单凭内部码无法与真正格式错误区分。
_ENTITLEMENT_SIGNALS = ("tokenplan", "credit")


def check_minimax_status(base: object, *, retry_after_seconds: float | None = None) -> None:
    code = base.get("status_code") if isinstance(base, dict) else None
    if isinstance(code, str) and code.isdecimal() and len(code) <= 10:
        code = int(code)
    if not isinstance(base, dict) or type(code) is not int:
        raise ValueError("MiniMax returned an invalid base_resp")
    if not code:
        return
    inner_msg = str(base.get("status_msg") or "")
    if code in (1013, 2013) and any(s in inner_msg.lower() for s in _ENTITLEMENT_SIGNALS):
        http = 402
    else:
        # 未知码不回退到常为 200 的 resp.status_code；统一以 502 上抛，按服务端错误处理。
        http = _BASE_RESP_TO_HTTP.get(code, 502)
    raise ProviderError(
        f"minimax error {code}: {inner_msg}",
        status_code=http,
        body={"error": {"code": str(code), "message": inner_msg}, "base_resp": base},
        retry_after_seconds=retry_after_seconds,
    )


def raise_for_minimax_response(resp: httpx.Response, *, body: dict | None = None) -> dict:
    if body is None:
        body = response_json(resp)
    if "base_resp" in body:
        try:
            check_minimax_status(body["base_resp"], retry_after_seconds=response_retry_after(resp))
        except ValueError as exc:
            raise invalid_response(resp, str(exc)) from exc
    if resp.status_code >= 400:
        error = body.get("error")
        status = resp.status_code
        if (
            status == 429
            and isinstance(error, dict)
            and (str(error.get("code")) == "2056" or str(error.get("message", "")).rstrip().endswith("(2056)"))
        ):
            status = 402
        raise ProviderError(
            f"minimax HTTP {resp.status_code}: {body}",
            status_code=status,
            body=body,
            retry_after_seconds=response_retry_after(resp),
        )
    return body


def extract_minimax_audio(body: dict) -> bytes:
    data = body.get("data") or {}
    if not isinstance(data, dict):
        raise ProviderError("MiniMax TTS returned invalid data", status_code=502)
    audio = (
        bytes.fromhex(data["audio"])
        if data.get("audio")
        else base64.b64decode(data.get("audio_base64") or "", validate=True)
    )
    if not audio:
        raise ProviderError("MiniMax TTS returned no audio", status_code=502)
    return audio
