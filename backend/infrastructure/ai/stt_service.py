"""STT 供应商链调用：真实增量与累计音频快照共用同一路识别事件。"""

import asyncio
import io
import wave
from collections.abc import AsyncGenerator, AsyncIterable, Callable
from contextlib import aclosing, suppress
from dataclasses import dataclass

import numpy as np

from infrastructure.ai.error_classifier import LlmCallBlockedError, classify_api_error
from infrastructure.ai.llm_client import MissingLlmConfigError, build_provider, resolve_provider_chain
from infrastructure.ai.llm_fallback import execute_with_fallback
from infrastructure.ai.providers.base import ProviderConfig, ServiceType, STTProvider, STTStreamEvent
from infrastructure.ai.providers.registry import provider_supports_streaming
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.async_io import cancel_and_wait
from infrastructure.database import SESSION_LOCAL
from infrastructure.logger import get_logger

logger = get_logger(__name__)

# 非增量供应商的快照节奏与预算：快照只影响字幕和结束等待，最终结果仍以完整音频为准。
SNAPSHOT_INTERVAL_SECONDS = 1.2
SNAPSHOT_MAX_REQUESTS = 4
SNAPSHOT_MIN_AUDIO_SECONDS = 1.0
SNAPSHOT_SILENCE_WINDOW_SECONDS = 0.1
SNAPSHOT_SILENCE_RMS = 0.006


@dataclass(frozen=True)
class SpeechAudioSource:
    """一路待识别语音：分片只消费一次，快照返回当前累计的 16 位单声道 PCM。"""

    chunks: AsyncIterable[bytes]
    snapshot: Callable[[], bytes]
    finished: asyncio.Event
    sample_rate: int


def _pcm_wav(pcm: bytes, sample_rate: int) -> bytes:
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(sample_rate)
        wav.writeframes(pcm)
    return output.getvalue()


def _silent_tail(pcm: bytes | memoryview, sample_rate: int) -> bool:
    """每个窗口都须低于静音阈值，短促语音不能被整段平均掉。"""
    samples = np.frombuffer(pcm, dtype="<i2")
    window = max(1, int(sample_rate * SNAPSHOT_SILENCE_WINDOW_SECONDS))
    threshold = (32768 * SNAPSHOT_SILENCE_RMS) ** 2
    # 峰值是所有窗口 RMS 的上界。单个采样已耗尽整窗能量时也无需逐窗求和。
    peak = max(int(samples.max(initial=0)), -int(samples.min(initial=0)))
    if peak * peak < threshold:
        return True
    if peak * peak >= threshold * window:
        return False
    stop = len(samples) // window * window
    blocks = samples[:stop].reshape(-1, window)
    energy = np.einsum("ij,ij->i", blocks, blocks, dtype=np.int64)
    if np.any(energy >= threshold * window):
        return False
    tail = samples[stop:]
    return not len(tail) or int(np.einsum("i,i->", tail, tail, dtype=np.int64)) < threshold * len(tail)


async def _transcribe_audio_chain(
    user_id: int, chain: list[ProviderConfig], audio: bytes, mime_type: str, language: str
) -> str:
    result = await execute_with_fallback(
        chain,
        STTProvider,
        lambda provider: provider.transcribe(audio, mime_type=mime_type, language=language),
        user_id=user_id,
    )
    return result.text


async def transcribe_audio(user_id: int, audio: bytes, mime_type: str, language: str = "auto") -> str:
    """走供应商链整段转写，返回识别文本；链解析为空抛 MissingLlmConfigError。"""
    async with SESSION_LOCAL() as db:
        chain = await resolve_provider_chain(db, user_id, ServiceType.stt, task=AiTaskKey.speech_input)
    return await _transcribe_audio_chain(user_id, chain, audio, mime_type, language)


async def _snapshot_result(task: asyncio.Task[str], user_id: int) -> str | Exception:
    """明确失败的快照可继续识别，提交未知结束本路识别。"""
    try:
        return (await task).strip()
    except (asyncio.CancelledError, LlmCallBlockedError):
        raise
    except Exception as exc:
        if not classify_api_error(exc).should_fallback:
            raise
        logger.warning("STT snapshot request failed", extra={"user_id": user_id}, exc_info=True)
        return exc


async def _snapshot_recognize(
    user_id: int, source: SpeechAudioSource, chain: list[ProviderConfig], *, language: str
) -> AsyncGenerator[STTStreamEvent]:
    """首项提供滚动字幕，录音结束后才可按原顺序回退。"""
    min_bytes = int(source.sample_rate * 2 * SNAPSHOT_MIN_AUDIO_SECONDS)
    pending: asyncio.Task[str] | None = None
    requests = 0
    snapshot_bytes = 0
    snapshot_result: str | Exception | None = None
    last_bytes, last_text = 0, ""
    try:
        while not source.finished.is_set():
            if pending is not None and pending.done():
                snapshot_result = await _snapshot_result(pending, user_id)
                pending = None
                if isinstance(snapshot_result, str) and snapshot_result:
                    last_bytes, last_text = snapshot_bytes, snapshot_result
                    yield STTStreamEvent(text=last_text)
            elif pending is None and requests < SNAPSHOT_MAX_REQUESTS:
                pcm = source.snapshot()
                if len(pcm) >= min_bytes and len(pcm) > snapshot_bytes:
                    requests += 1
                    snapshot_bytes = len(pcm)
                    pending = asyncio.create_task(
                        _transcribe_audio_chain(
                            user_id, chain[:1], _pcm_wav(pcm, source.sample_rate), "audio/wav", language
                        ),
                        name="stt.snapshot",
                    )
            with suppress(TimeoutError):
                await asyncio.wait_for(source.finished.wait(), timeout=SNAPSHOT_INTERVAL_SECONDS)
        if pending is not None:
            snapshot_result = await _snapshot_result(pending, user_id)
            pending = None
            if isinstance(snapshot_result, str) and snapshot_result:
                last_bytes, last_text = snapshot_bytes, snapshot_result
        final_pcm = source.snapshot()
        if not final_pcm:
            return
        if (
            last_text
            and len(final_pcm) >= last_bytes
            and _silent_tail(memoryview(final_pcm)[last_bytes:], source.sample_rate)
        ):
            logger.info("STT snapshot reused", extra={"user_id": user_id, "requests": requests})
            yield STTStreamEvent(text=last_text, final=True)
            return
        if len(final_pcm) == snapshot_bytes:
            if not isinstance(snapshot_result, Exception):
                return
            chain = chain[1:]
            if not chain:
                raise snapshot_result
        text = (
            await _transcribe_audio_chain(
                user_id, chain, _pcm_wav(final_pcm, source.sample_rate), "audio/wav", language
            )
        ).strip()
        logger.info("STT snapshot finalized", extra={"user_id": user_id, "requests": requests})
        if text:
            yield STTStreamEvent(text=text, final=True)
    finally:
        if pending is not None:
            await cancel_and_wait([pending])


async def stream_transcribe_audio(
    user_id: int,
    source: SpeechAudioSource,
    *,
    language: str = "auto",
) -> AsyncGenerator[STTStreamEvent]:
    """首项支持真实增量时持续识别，否则使用快照和可重放的整段录音。"""
    async with SESSION_LOCAL() as db:
        chain = await resolve_provider_chain(db, user_id, ServiceType.stt, task=AiTaskKey.speech_input)
    if not chain:
        raise MissingLlmConfigError("no STT provider configured")
    config = chain[0]
    if provider_supports_streaming(ServiceType.stt, config.provider_name, config):
        provider = build_provider(config, STTProvider)
        events = provider.transcribe_stream(
            source.chunks, mime_type=f"audio/pcm;rate={source.sample_rate}", language=language
        )
        async with aclosing(events) as stream:
            async for event in stream:
                yield event
        return
    async with aclosing(_snapshot_recognize(user_id, source, chain, language=language)) as events:
        async for event in events:
            yield event
