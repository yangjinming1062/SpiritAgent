import time
from collections.abc import Awaitable, Callable, Sequence
from functools import partial

from infrastructure.ai.call_context import ai_call_context
from infrastructure.ai.error_classifier import (
    FailoverReason,
    LlmCallBlockedError,
    ProviderInputUnavailableError,
    classify_api_error,
)
from infrastructure.ai.llm_client import MissingLlmConfigError, build_provider
from infrastructure.ai.llm_debug import log_event, new_call_id
from infrastructure.ai.models import ModelModality
from infrastructure.ai.providers.base import BaseProvider, ChatProvider, ProviderConfig
from infrastructure.ai.providers.registry import effective_input_modalities
from infrastructure.logger import get_logger
from infrastructure.paid_calls import log_paid_call

logger = get_logger(__name__)


async def execute_media_with_fallback[T](
    chain: Sequence[ProviderConfig],
    required_modalities: frozenset[ModelModality],
    call_fn: Callable[[ChatProvider, bool, bool], Awaitable[T]],
    *,
    user_id: int | None,
    stream_started: Callable[[], bool] | None = None,
) -> T:
    """依配置顺序尝试，按模型能力装配原生音频或转写。"""
    has_audio = ModelModality.audio in required_modalities
    text_requirements = required_modalities - {ModelModality.audio}
    compatible = [config for config in chain if text_requirements <= effective_input_modalities(config)]
    transcript_unavailable = False

    def uses_native_audio(config: ProviderConfig) -> bool:
        return has_audio and ModelModality.audio in effective_input_modalities(config)

    async def call(provider: ChatProvider, has_next: bool) -> T:
        nonlocal transcript_unavailable
        try:
            return await call_fn(provider, uses_native_audio(provider.config), has_next)
        except ProviderInputUnavailableError:
            transcript_unavailable = True
            raise

    return await _execute_with_fallback(
        compatible,
        ChatProvider,
        call,
        user_id=user_id,
        stream_started=stream_started,
        prefer_content_policy_error=False,
        can_attempt=lambda config: not transcript_unavailable or uses_native_audio(config),
    )


async def execute_with_fallback[P: BaseProvider, T](
    chain: Sequence[ProviderConfig],
    provider_type: type[P],
    call_fn: Callable[[P], Awaitable[T]],
    *,
    user_id: int | None,
    stream_started: Callable[[], bool] | None = None,
    stop_on_content_policy: bool = False,
) -> T:
    return await _execute_with_fallback(
        chain,
        provider_type,
        lambda provider, _has_next: call_fn(provider),
        user_id=user_id,
        stream_started=stream_started,
        stop_on_content_policy=stop_on_content_policy,
    )


async def _execute_with_fallback[P: BaseProvider, T](
    chain: Sequence[ProviderConfig],
    provider_type: type[P],
    call_fn: Callable[[P, bool], Awaitable[T]],
    *,
    user_id: int | None,
    stream_started: Callable[[], bool] | None,
    prefer_content_policy_error: bool = True,
    stop_on_content_policy: bool = False,
    can_attempt: Callable[[ProviderConfig], bool] | None = None,
) -> T:
    """按链调用；结果未知、成品下载失败或流已开始后停止。独立生成默认优先保留内容策略拦截供提示词清洗，聊天按末项实际错误收尾。"""
    if not chain:
        raise MissingLlmConfigError("no provider configured")

    content_policy_error: Exception | None = None
    chain_call_id = new_call_id()
    chain_started = time.monotonic()
    chain_size = len(chain)

    def next_attempt(start: int) -> int:
        if can_attempt is None:
            return start
        return next((index for index in range(start, chain_size) if can_attempt(chain[index])), chain_size)

    idx = next_attempt(0)
    while idx < chain_size:
        config = chain[idx]
        service = config.service_type.value
        log = partial(
            log_event,
            call_id=chain_call_id,
            service=service,
            provider=config.provider_name,
            model=config.model,
            call_site=__name__,
            chain_index=idx,
            chain_size=chain_size,
            user_id=user_id,
            task=config.task.value if config.task is not None else None,
            config_source=config.config_source,
        )
        provider = build_provider(config, provider_type)
        log(phase="chain_attempt")
        started = time.monotonic()
        try:
            with ai_call_context(config.task):
                result = await call_fn(provider, next_attempt(idx + 1) < chain_size)
        except LlmCallBlockedError:
            raise
        except Exception as exc:
            input_unavailable = isinstance(exc, ProviderInputUnavailableError)
            classified = classify_api_error(exc)
            if not input_unavailable and classified.reason == FailoverReason.result_download_failed:
                log_paid_call(
                    config.provider_name,
                    service,
                    user_id=user_id,
                    model=config.model,
                    duration_ms=round((time.monotonic() - started) * 1000),
                )
            if prefer_content_policy_error and classified.reason == FailoverReason.content_policy_blocked:
                content_policy_error = exc
            log_failure = partial(
                log,
                status="error",
                reason=classified.reason.value,
                status_code=classified.status_code,
                error_message=classified.message,
                failure_stage="input" if input_unavailable else "provider",
            )
            next_index = next_attempt(idx + 1)
            started_streaming = stream_started is not None and stream_started()
            can_fallback = (
                (input_unavailable or classified.should_fallback)
                and not started_streaming
                and not (stop_on_content_policy and classified.reason == FailoverReason.content_policy_blocked)
            )
            if next_index < chain_size and can_fallback:
                next_config = chain[next_index]
                logger.warning(
                    "provider input unavailable; falling back"
                    if input_unavailable
                    else "provider failed; falling back",
                    extra={
                        "service": service,
                        "failed_provider": config.provider_name,
                        "model": config.model,
                        "reason": classified.reason.value,
                        "status_code": classified.status_code,
                        # 部分供应商把根因藏在 200 响应体（如 MiniMax base_resp），reason 本身不足以定位。
                        "error": classified.message,
                        "next_provider": next_config.provider_name,
                    },
                )
                log_failure(phase="chain_fallback", next_provider=next_config.provider_name)
                idx = next_index
                continue
            log_failure(phase="chain_result", total_chain_latency_ms=int((time.monotonic() - chain_started) * 1000))
            if content_policy_error is not None and can_fallback:
                raise content_policy_error
            raise
        duration_ms = round((time.monotonic() - started) * 1000)
        # 经本链完成的计费调用在此记账；同步调用无任务 id，按供应商、模型与耗时记账。
        log_paid_call(config.provider_name, service, user_id=user_id, model=config.model, duration_ms=duration_ms)
        log(
            phase="chain_result",
            status="success",
            latency_ms=duration_ms,
            total_chain_latency_ms=int((time.monotonic() - chain_started) * 1000),
        )
        return result
    raise AssertionError("unreachable: the last chain slot either returns or raises")
