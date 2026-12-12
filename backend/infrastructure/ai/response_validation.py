"""Responses 终态校验；流式与完整响应共享供应商失败、拒绝和未完成的语义。"""

from openai.types.responses import Response, ResponseOutputItem
from pydantic import BaseModel

from infrastructure.ai.error_classifier import (
    ClassifiedError,
    FailoverReason,
    LLMRuntimeError,
    classify_api_error,
    is_content_policy_response,
)
from infrastructure.ai.providers.base import ProviderError
from infrastructure.text import valid_db_text, valid_identifier


class IncompleteLlmResponseError(RuntimeError):
    """供应商响应未完成；仅保留终止原因、状态和错误码。"""

    def __init__(self, reason: str, detail: str) -> None:
        self.reason = reason
        super().__init__(f"LLM response not completed: {detail}")


def _failure_detail(response: Response) -> str:
    parts = [f"status={getattr(response, 'status', None)}"]
    reason = getattr(getattr(response, "incomplete_details", None), "reason", None)
    code = getattr(getattr(response, "error", None), "code", None)
    if isinstance(reason, str) and reason:
        parts.append(f"reason={reason[:80]}")
    if isinstance(code, str) and code:
        parts.append(f"error_code={code[:80]}")
    return ", ".join(parts)


def _refusal() -> LLMRuntimeError:
    return LLMRuntimeError(ClassifiedError(FailoverReason.content_policy_blocked, None, "LLM response refused"))


def _validate_text_parts(parts: object, expected: str) -> None:
    if not isinstance(parts, list):
        raise IncompleteLlmResponseError("invalid_output_shape", expected)
    for part in parts:
        kind = getattr(part, "type", None)
        if kind == "refusal":
            raise _refusal()
        text = getattr(part, "text", None)
        if kind != expected or not isinstance(text, str) or not valid_db_text(text):
            raise IncompleteLlmResponseError("invalid_message_content", expected)


def validate_response_item(item: ResponseOutputItem) -> None:
    kind = getattr(item, "type", None)
    if not isinstance(kind, str) or not kind:
        raise IncompleteLlmResponseError("invalid_output_shape", "missing output type")
    if kind == "message":
        _validate_text_parts(getattr(item, "content", None), "output_text")
        if getattr(item, "role", None) != "assistant":
            raise IncompleteLlmResponseError("invalid_output_shape", "invalid assistant message")
    elif kind == "reasoning":
        for key, expected in (("content", "reasoning_text"), ("summary", "summary_text")):
            if (parts := getattr(item, key, None)) is not None:
                _validate_text_parts(parts, expected)
    if kind in ("message", "reasoning", "function_call") and getattr(item, "status", None) not in (None, "completed"):
        raise IncompleteLlmResponseError("incomplete_output_item", kind)


def validate_response(response: Response) -> None:
    """先处理明确错误与拒绝，再确认完成状态；正文和工具的业务校验由调用方负责。"""
    if (failure := getattr(response, "error", None)) is not None:
        body = failure.model_dump() if isinstance(failure, BaseModel) else failure
        error = ProviderError("LLM response failed", body={"error": body})
        classified = classify_api_error(error)
        raise LLMRuntimeError(
            ClassifiedError(classified.reason, classified.status_code, _failure_detail(response))
        ) from error
    details = getattr(response, "incomplete_details", None)
    reason = getattr(details, "reason", None)
    if is_content_policy_response(getattr(response, "model_extra", None) or {}) or reason == "content_filter":
        raise _refusal()
    output = getattr(response, "output", None)
    if not isinstance(output, list):
        raise IncompleteLlmResponseError("invalid_output_shape", _failure_detail(response))
    if getattr(response, "status", None) != "completed" or details is not None:
        if any(
            getattr(part, "type", None) == "refusal"
            for item in output
            if getattr(item, "type", None) == "message" and isinstance(content := getattr(item, "content", None), list)
            for part in content
        ):
            raise _refusal()
        raise IncompleteLlmResponseError(
            reason if isinstance(reason, str) and reason else "unknown", _failure_detail(response)
        )
    if not valid_identifier(getattr(response, "id", None)):
        raise IncompleteLlmResponseError("invalid_response_id", _failure_detail(response))
    calls: set[str] = set()
    item_ids: set[str] = set()
    for item in output:
        validate_response_item(item)
        if item.type != "function_call":
            continue
        if (item_id := getattr(item, "id", None)) is not None:
            if not valid_identifier(item_id) or item_id in item_ids:
                raise IncompleteLlmResponseError("invalid_tool_item_id", _failure_detail(response))
            item_ids.add(item_id)
        if (
            not valid_identifier(call_id := getattr(item, "call_id", None))
            or call_id in calls
            or not valid_identifier(getattr(item, "name", None))
            or not isinstance(arguments := getattr(item, "arguments", None), str)
            or not valid_db_text(arguments)
        ):
            raise IncompleteLlmResponseError("invalid_terminal_tool_calls", _failure_detail(response))
        calls.add(call_id)
