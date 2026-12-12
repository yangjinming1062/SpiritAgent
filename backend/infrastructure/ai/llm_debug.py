import uuid
from dataclasses import asdict
from typing import Any

from infrastructure.ai.usage import read_llm_usage
from infrastructure.config import SETTINGS
from infrastructure.logger import get_logger

_debug_logger = get_logger("llm.debug")


def truncate_for_log(text: Any, *, original_len: int | None = None) -> tuple[str | None, int]:
    if text is None:
        return None, 0
    if not isinstance(text, str):
        return f"<{type(text).__name__}>", 0
    length = len(text) if original_len is None else original_len
    cap = SETTINGS.llm_debug_max_chars
    if cap > 0:
        text = text[:cap]
    if length > len(text):
        text += f"...[truncated, +{length - len(text)} chars]"
    return text, length


def _summarize_content_part(part: Any) -> Any:
    if isinstance(part, str):
        return truncate_for_log(part)[0]
    if not isinstance(part, dict):
        return f"<{type(part).__name__}>"
    ptype = part.get("type")
    if ptype in {"text", "input_text", "output_text"}:
        return {"type": ptype, "text": truncate_for_log(part.get("text", ""))[0]}
    if ptype in {"image_url", "input_image"}:
        # 省略 URL：图像内容可能带 base64 与供应商签名的过期 URL
        url = part.get("image_url", "")
        return {"type": ptype, "image_url": "<elided>" if url else None}
    if ptype in {"video_url", "input_video"}:
        url = part.get("video_url", "")
        return {"type": ptype, "video_url": "<elided>" if url else None}
    return {"type": ptype or "unknown", "keys": sorted(part.keys())}


def _summarize_response_item(item: Any) -> dict[str, Any]:
    if hasattr(item, "model_dump"):
        item = item.model_dump(exclude_none=True)
    if not isinstance(item, dict):
        return {"type": getattr(item, "type", f"<{type(item).__name__}>")}
    out: dict[str, Any] = {"type": item.get("type") or item.get("role", "unknown")}
    if item.get("role"):
        out["role"] = item["role"]
    if item.get("name"):
        out["name"] = item["name"]
    if isinstance(item.get("content"), list):
        out["content_preview"] = [_summarize_content_part(part) for part in item["content"]]
    elif isinstance(item.get("content"), str):
        out["content_preview"] = truncate_for_log(item["content"])[0]
    if item.get("call_id"):
        out["call_id"] = item["call_id"]
    if item.get("arguments") is not None:
        out["arguments_preview"] = truncate_for_log(item["arguments"])[0]
    if item.get("output") is not None:
        out["output_preview"] = truncate_for_log(item["output"])[0]
    return out


def summarize_llm_request(kwargs: dict[str, Any]) -> dict[str, Any] | None:
    if not SETTINGS.llm_debug_logging:
        return None
    out: dict[str, Any] = {"model": kwargs.get("model"), "stream": bool(kwargs.get("stream"))}
    if (instructions := kwargs.get("instructions")) is not None:
        out["instructions_preview"] = truncate_for_log(instructions)[0]
    if (items := kwargs.get("input")) is not None:
        if isinstance(items, str):
            out["input"] = truncate_for_log(items)[0]
            out["num_input_items"] = 1
        else:
            out["input"] = [_summarize_response_item(item) for item in items]
            out["num_input_items"] = len(items)
    if tools := kwargs.get("tools"):
        out["tools"] = [
            {"type": tool.get("type"), "name": tool.get("name")} for tool in tools if isinstance(tool, dict)
        ]
        out["num_tools"] = len(tools)
    for key in ("temperature", "top_p", "max_output_tokens", "reasoning", "text", "tool_choice"):
        if kwargs.get(key) is not None:
            out[key] = kwargs[key]
    return out


def summarize_llm_response(response: Any) -> dict[str, Any] | None:
    if not SETTINGS.llm_debug_logging:
        return None
    if response is None:
        return {"present": False}
    out: dict[str, Any] = {
        "present": True,
        "id": getattr(response, "id", None),
        "status": getattr(response, "status", None),
    }
    output = getattr(response, "output", None)
    if not isinstance(output, list):
        output = []
    out["output"] = [_summarize_response_item(item) for item in output]
    out["num_output_items"] = len(output)
    if details := getattr(response, "incomplete_details", None):
        out["incomplete_reason"] = getattr(details, "reason", None)
    if usage := getattr(response, "usage", None):
        out["usage"] = asdict(read_llm_usage(usage))
    return out


def summarize_error(exc: BaseException) -> dict[str, Any]:
    """压缩错误到足够 grep 的粒度，但避免泄露供应商完整错误体（可能含 request ID / 内部 URL）。"""
    out: dict[str, Any] = {"type": type(exc).__name__, "message": str(exc)[:500]}
    if classified := getattr(exc, "classified", None):
        out["reason"] = classified.reason.value
        out["status_code"] = classified.status_code
        out["should_fallback"] = classified.should_fallback
    if "status_code" not in out and (status := getattr(exc, "status_code", None)) is not None:
        out["status_code"] = status
    return out


def log_event(
    *,
    call_id: str,
    service: str,
    provider: str,
    model: str,
    call_site: str,
    phase: str,
    latency_ms: int | None = None,
    status: str | None = None,
    request: dict[str, Any] | None = None,
    response: dict[str, Any] | None = None,
    error: dict[str, Any] | None = None,
    **extras: Any,
) -> None:
    # 独立于根日志级别：仅调 DEBUG 而未开此开关时不把用户 prompt 发到 stdout。
    if not SETTINGS.llm_debug_logging:
        return
    fields = {
        "call_id": call_id,
        "service": service,
        "provider": provider,
        "model": model,
        "call_site": call_site,
        "phase": phase,
        "latency_ms": latency_ms,
        "status": status,
        "request": request,
        "response": response,
        "error": error,
    }
    _debug_logger.debug("llm call", extra={k: v for k, v in fields.items() if v is not None} | extras)


def new_call_id() -> str:
    return uuid.uuid4().hex
