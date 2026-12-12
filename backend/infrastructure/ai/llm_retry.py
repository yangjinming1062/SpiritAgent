import asyncio
import time
from collections.abc import AsyncGenerator
from dataclasses import asdict, dataclass, field
from io import StringIO
from typing import Any

from openai import AsyncOpenAI

from infrastructure.ai.call_context import current_call_task
from infrastructure.ai.error_classifier import (
    ClassifiedError,
    FailoverReason,
    LlmCallBlockedError,
    LLMRuntimeError,
    classify_api_error,
)
from infrastructure.ai.llm_debug import (
    log_event,
    new_call_id,
    summarize_error,
    summarize_llm_request,
    summarize_llm_response,
    truncate_for_log,
)
from infrastructure.ai.providers._audio_responses import AudioChatResponsesClient
from infrastructure.ai.providers._companion_format import ChatSchemaResponsesClient
from infrastructure.ai.providers.base import ProviderConfig
from infrastructure.ai.providers.registry import effective_input_modalities, resolve_context_tokens
from infrastructure.ai.responses import approx_responses_tokens, request_input_modalities
from infrastructure.ai.token_budget import request_output_budget
from infrastructure.ai.usage import LlmUsageAccumulator, current_usage_accumulator, read_llm_usage
from infrastructure.config import SETTINGS
from infrastructure.logger import get_logger
from infrastructure.network import ai_http_timeout

logger = get_logger(__name__)


@dataclass
class _Call:
    config: ProviderConfig
    site: str
    stream: bool
    call_id: str = field(default_factory=new_call_id)
    started: float = field(default_factory=time.monotonic)
    task: str | None = field(default_factory=current_call_task)
    accumulator: LlmUsageAccumulator | None = field(default_factory=current_usage_accumulator)

    def log(self, phase: str, **fields: Any) -> None:
        log_event(
            call_id=self.call_id,
            service="llm",
            provider=self.site,
            model=self.config.model,
            call_site=self.site,
            phase=phase,
            stream=self.stream,
            task=self.task,
            **fields,
        )

    def finish(self, status: str, raw_usage: object = None, **fields: Any) -> None:
        usage = read_llm_usage(raw_usage)
        if self.accumulator is not None:
            self.accumulator.add(usage)
        latency = int((time.monotonic() - self.started) * 1000)
        logger.info(
            "LLM usage",
            extra={
                "call_id": self.call_id,
                "provider": self.config.provider_name,
                "provider_id": str(self.config.provider_id),
                "model": self.config.model,
                "model_card_id": str(self.config.model_card_id),
                "task": self.task,
                "status": status,
                "stream": self.stream,
                "latency_ms": latency,
                "usage": {**asdict(usage), "cache_hit_rate": usage.cache_hit_rate},
            },
        )
        if status == "completed":
            self.log("response", latency_ms=latency, status="success", **fields)
        else:
            self.log("error", latency_ms=latency, status=status, **fields)


async def _guarded_stream(stream: Any, call: _Call) -> AsyncGenerator[Any]:
    events = function_calls = length = 0
    preview = StringIO() if SETTINGS.llm_debug_logging else None
    cap = SETTINGS.llm_debug_max_chars
    usage = finish_reason = None
    status: str | None = None
    fields: dict[str, Any] = {}
    try:
        async for chunk in stream:
            if not events:
                fields["time_to_first_chunk_ms"] = int((time.monotonic() - call.started) * 1000)
            events += 1
            event_type = getattr(chunk, "type", "")
            if preview is not None and isinstance(delta := getattr(chunk, "delta", None), str):
                if cap <= 0 or length < cap:
                    preview.write(delta if cap <= 0 else delta[: cap - length])
                length += len(delta)
            if (
                event_type == "response.output_item.done"
                and getattr(getattr(chunk, "item", None), "type", None) == "function_call"
            ):
                function_calls += 1
            if event_type in {"response.completed", "response.incomplete", "response.failed"}:
                response = getattr(chunk, "response", None)
                usage = getattr(response, "usage", None) or usage
                status = event_type.removeprefix("response.")
                details = getattr(response, "incomplete_details", None)
                finish_reason = getattr(details, "reason", None) or getattr(response, "status", None)
                if status == "completed" and (
                    finish_reason != "completed" or details is not None or getattr(response, "error", None)
                ):
                    status = "error"
            elif event_type == "error":
                status = "error"
            elif (event_usage := getattr(chunk, "usage", None)) is not None:
                usage = event_usage
            yield chunk
    except (GeneratorExit, asyncio.CancelledError):
        # 消费方收到终态后会立即 aclose。
        status = status or "cancelled"
        raise
    except LlmCallBlockedError as exc:
        status = "blocked"
        fields["error"] = summarize_error(exc)
        raise
    except Exception as exc:
        error = LLMRuntimeError(classify_api_error(exc))
        logger.warning("LLM stream raised mid-iteration", extra={"reason": error.classified.reason.value})
        status = "error"
        fields["error"] = summarize_error(error)
        raise error from exc
    finally:
        # Chat 适配器可能先收到用量，再遇到断流。
        usage = usage or getattr(stream, "usage", None)
        try:
            await stream.close()
        except Exception as exc:
            logger.warning("Failed to close LLM stream", extra={"error_type": type(exc).__name__})
        finally:
            if preview is not None:
                fields["response"] = {
                    "num_events": events,
                    "content_preview": truncate_for_log(preview.getvalue(), original_len=length)[0],
                    "content_original_chars": length,
                    "finish_reason": finish_reason,
                    "function_call_count": function_calls,
                }
                if usage is not None:
                    fields["response"]["usage"] = asdict(read_llm_usage(usage))
            call.finish(status or "error", usage, **fields)


async def call_with_retry(
    client: AsyncOpenAI | ChatSchemaResponsesClient, *, config: ProviderConfig, **create_kwargs: Any
) -> Any:
    """瞬时重试由 SDK 负责，切换供应商由 execute_with_fallback 决定。"""
    context_length = resolve_context_tokens(config)
    if create_kwargs.get("model") != config.model:
        raise ValueError("调用模型必须来自当前能力卡片")
    required_media = request_input_modalities(create_kwargs.get("input"))
    if not required_media <= effective_input_modalities(config):
        raise LLMRuntimeError(
            ClassifiedError(FailoverReason.model_not_found, None, "当前模型卡片不支持请求中的媒体类型")
        )
    create_kwargs["max_output_tokens"] = request_output_budget(config, create_kwargs)
    if config.provider_name == "mimo" and required_media & {"audio", "video"}:
        if not isinstance(client, AsyncOpenAI):
            raise ValueError("音频请求不能使用文本格式恢复客户端")
        client = AudioChatResponsesClient(client)
    elif "audio" in required_media:
        # 音频时长和转写只参与预算或历史，不发送给供应商。
        def wire(value: Any) -> Any:
            if isinstance(value, list):
                return [wire(item) for item in value]
            if isinstance(value, dict):
                if value.get("type") == "input_audio":
                    return {key: item for key, item in value.items() if key in {"type", "format", "data", "audio_url"}}
                return {key: wire(item) for key, item in value.items()}
            return value

        create_kwargs["input"] = wire(create_kwargs.get("input"))
    create_kwargs["timeout"] = ai_http_timeout()
    call = _Call(config, client.base_url.host or config.provider_name, bool(create_kwargs.get("stream")))
    call.log("request", request=summarize_llm_request(create_kwargs), context_length=context_length)
    try:
        result = await client.responses.create(**create_kwargs, extra_headers={"Idempotency-Key": call.call_id})
    except (LlmCallBlockedError, asyncio.CancelledError) as exc:
        call.finish("cancelled" if isinstance(exc, asyncio.CancelledError) else "blocked")
        raise
    except Exception as exc:
        input_items = create_kwargs.get("input")
        classified = classify_api_error(
            exc,
            approx_tokens=approx_responses_tokens(str(create_kwargs.get("instructions") or ""), input_items),
            context_length=context_length,
            num_messages=len(input_items or []),
        )
        call.finish(
            "error",
            error={
                **summarize_error(exc),
                "reason": classified.reason.value,
                "should_fallback": classified.should_fallback,
                "classified_message": classified.message,
            },
        )
        raise LLMRuntimeError(classified) from exc

    if call.stream:
        return _guarded_stream(result, call)
    call.finish(
        str(getattr(result, "status", "unknown")),
        getattr(result, "usage", None),
        response=summarize_llm_response(result),
    )
    return result
