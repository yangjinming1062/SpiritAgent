import asyncio
import contextlib
import io
import json
import re
import wave
from collections.abc import AsyncGenerator, AsyncIterable, AsyncIterator
from typing import ClassVar
from urllib.parse import urlsplit
from uuid import uuid4

import numpy as np
from websockets.asyncio.client import ClientConnection

from infrastructure.ai.providers._provider_errors import parse_stream_event
from infrastructure.ai.providers.base import (
    ProviderCapabilityError,
    ProviderConfig,
    ProviderError,
    STTProvider,
    STTResult,
    STTStreamEvent,
)
from infrastructure.ai.providers.http import ProviderResultUnknownError
from infrastructure.ai.providers.openai_compat import transcribe_input_audio
from infrastructure.ai.speech_contracts import Transcript
from infrastructure.async_io import cancel_and_wait
from infrastructure.network import connect_service_websocket


class QwenSTTProvider(STTProvider):
    provider_name = "qwen"
    DEFAULT_BASE_URL: ClassVar[str] = "https://maas.qianwenaiapi.com/compatible-mode/v1"
    supports_streaming: ClassVar[bool] = True
    # 只接受任务式流协议，Realtime 和 Message 的事件格式不同。
    STREAMING_MODELS: ClassVar[frozenset[str]] = frozenset(
        {
            "qwen-audio-3.1-asr-flash-streaming",
            "qwen-audio-3.0-asr-flash-streaming",
        }
    )
    STREAMING_SAMPLE_RATE: ClassVar[int] = 16_000

    async def transcribe(self, audio: bytes, *, mime_type: str = "audio/wav", language: str = "auto") -> STTResult:
        if self.config.model.strip().lower() in self.STREAMING_MODELS:
            return await self._transcribe_recording(audio, language)
        return await transcribe_input_audio(
            self.config,
            audio,
            mime_type=mime_type,
            asr_options={"language": language} if language and language != "auto" else None,
        )

    async def _transcribe_recording(self, audio: bytes, language: str) -> STTResult:
        with wave.open(io.BytesIO(audio), "rb") as wav:
            if wav.getnchannels() != 1 or wav.getsampwidth() != 2:
                raise ProviderCapabilityError("Qwen streaming STT requires mono PCM16 WAV input")
            sample_rate = wav.getframerate()

            async def chunks() -> AsyncIterator[bytes]:
                while chunk := wav.readframes(max(1, sample_rate // 10)):
                    yield chunk

            events = self.transcribe_stream(chunks(), mime_type=f"audio/pcm;rate={sample_rate}", language=language)
            transcript = Transcript()
            async with contextlib.aclosing(events) as stream:
                async for event in stream:
                    if event.final and event.text.strip():
                        transcript.commit(event.text, event.sentence_id)
        return STTResult(transcript.text())

    @classmethod
    def supports_streaming_config(cls, config: ProviderConfig) -> bool:
        model = config.model.strip().lower()
        if model not in cls.STREAMING_MODELS:
            return False
        host = urlsplit(config.base_url).hostname or ""
        # 任务式协议需要工作空间所在地域的 DashScope 端点。
        return host.endswith(".maas.aliyuncs.com") and host.count(".") >= 3

    def _stream_url(self) -> str:
        parsed = urlsplit(self.config.base_url)
        host = parsed.hostname or ""
        if self.supports_streaming_config(self.config):
            return f"wss://{host}/api-ws/v1/inference"
        raise ProviderCapabilityError(
            "Qwen realtime STT requires a supported streaming model and workspace-specific DashScope endpoint"
        )

    @staticmethod
    def _source_rate(mime_type: str) -> int:
        rates = re.findall(r"(?:^|;)\s*rate\s*=\s*([^;]*)", mime_type, re.IGNORECASE)
        if not rates:
            return 24_000
        value = rates[0].strip()
        if len(rates) != 1 or not re.fullmatch(r"[0-9]{1,10}", value) or not (rate := int(value)):
            raise ProviderCapabilityError("Qwen realtime STT requires a positive PCM sample rate")
        return rate

    @staticmethod
    async def _resample_pcm(audio: AsyncIterable[bytes], source_rate: int, target_rate: int) -> AsyncIterator[bytes]:
        # 相位以目标采样率为分母。保留最后一个样本供跨块插值，避免小块丢帧和累积舍入误差。
        tail = b""
        phase = 0
        async for chunk in audio:
            if len(chunk) % 2:
                raise ProviderCapabilityError("Qwen realtime STT requires complete PCM16 samples")
            if not chunk:
                continue
            if source_rate == target_rate:
                yield chunk
                continue
            samples = np.frombuffer(tail + chunk, dtype="<i2")
            span = (len(samples) - 1) * target_rate
            tail = chunk[-2:]
            if phase >= span:
                phase -= span
                continue
            positions = np.arange(phase, span, source_rate, dtype=np.int64)
            phase += len(positions) * source_rate - span
            index, fraction = np.divmod(positions, target_rate)
            values = samples[index] * (target_rate - fraction) + samples[index + 1] * fraction
            yield np.rint(values / target_rate).astype("<i2").tobytes()
        if tail and phase < target_rate:
            yield tail

    async def _send_audio(
        self, websocket: ClientConnection, audio: AsyncIterable[bytes], task_id: str, input_drained: asyncio.Event
    ) -> None:
        async for chunk in audio:
            if chunk:
                await websocket.send(chunk)
        input_drained.set()
        await websocket.send(
            json.dumps(
                {
                    "header": {"action": "finish-task", "task_id": task_id, "streaming": "duplex"},
                    "payload": {"input": {}},
                }
            )
        )

    @staticmethod
    async def _receive(websocket: ClientConnection, sender: asyncio.Task[None] | None) -> str | bytes:
        if sender is None:
            return await websocket.recv()
        if sender.done():
            sender.result()
            return await websocket.recv()
        incoming = asyncio.create_task(websocket.recv())
        try:
            await asyncio.wait((incoming, sender), return_when=asyncio.FIRST_COMPLETED)
            if sender.done():
                sender.result()
            return await incoming
        finally:
            await cancel_and_wait([incoming])

    async def transcribe_stream(
        self,
        audio: AsyncIterable[bytes],
        *,
        mime_type: str = "audio/pcm;rate=24000",
        language: str = "auto",
    ) -> AsyncGenerator[STTStreamEvent]:
        if "pcm" not in mime_type.lower():
            raise ProviderCapabilityError("Qwen realtime STT requires PCM input")
        task_id = str(uuid4())
        model = self.config.model.strip()
        stream_url = self._stream_url()
        source_rate = self._source_rate(mime_type)
        sample_rate = self.STREAMING_SAMPLE_RATE
        parameters = {"format": "pcm", "sample_rate": sample_rate, "heartbeat": True}
        language = language.split("-", 1)[0].lower() if language and language != "auto" else ""
        if language:
            parameters["language_hints"] = [language]
        websocket: ClientConnection | None = None
        sender: asyncio.Task[None] | None = None
        input_drained = asyncio.Event()
        request_pending = False
        partial: set[int | None] = set()
        try:
            websocket = await connect_service_websocket(
                stream_url,
                headers={"Authorization": f"Bearer {self.config.api_key}"},
                open_timeout=30,
            )
            request_pending = True
            await websocket.send(
                json.dumps(
                    {
                        "header": {"action": "run-task", "task_id": task_id, "streaming": "duplex"},
                        "payload": {
                            "task_group": "audio",
                            "task": "asr",
                            "function": "recognition",
                            "model": model,
                            "parameters": parameters,
                            "input": {},
                        },
                    }
                )
            )
            while True:
                async with asyncio.timeout(30 if sender is None else 120):
                    event = parse_stream_event(await self._receive(websocket, sender), channel="Qwen streaming STT")
                header = event.get("header")
                if not isinstance(header, dict) or header.get("task_id", task_id) != task_id:
                    raise ProviderError("Qwen STT task does not match the request")
                event_type = header.get("event")
                if event_type == "task-failed":
                    request_pending = False
                    raise ProviderError(
                        str(header.get("error_message") or "Qwen realtime STT failed"), status_code=502, body=event
                    )
                if sender is None:
                    if event_type != "task-started":
                        raise ProviderError("Qwen realtime STT task did not start", status_code=502, body=event)
                    sender = asyncio.create_task(
                        self._send_audio(
                            websocket, self._resample_pcm(audio, source_rate, sample_rate), task_id, input_drained
                        ),
                        name="qwen.stt.audio",
                    )
                elif event_type == "result-generated":
                    payload = event.get("payload")
                    output = payload.get("output") if isinstance(payload, dict) else None
                    sentence = output.get("sentence") if isinstance(output, dict) else None
                    if not isinstance(sentence, dict) or type(sentence.get("heartbeat", False)) is not bool:
                        raise ProviderError("Qwen STT returned an invalid sentence")
                    if sentence.get("heartbeat"):
                        continue
                    text = sentence.get("text")
                    sentence_id = sentence.get("sentence_id")
                    final = sentence.get("sentence_end", False)
                    if (
                        not isinstance(text, str)
                        or type(final) is not bool
                        or sentence_id is not None
                        and (type(sentence_id) is not int or sentence_id < 0)
                    ):
                        raise ProviderError("Qwen STT returned invalid sentence fields")
                    if final:
                        partial.discard(sentence_id)
                    elif text.strip():
                        partial.add(sentence_id)
                    yield STTStreamEvent(text=text, final=final, language=language or None, sentence_id=sentence_id)
                elif event_type == "task-finished":
                    if partial:
                        raise ProviderError("Qwen STT ended with unconfirmed sentences")
                    if not input_drained.is_set():
                        raise ProviderError(
                            "Qwen realtime STT finished before receiving the full input", status_code=502
                        )
                    await sender
                    break
                else:
                    raise ProviderError("Unexpected Qwen STT event")
        except Exception as exc:
            if request_pending:
                raise ProviderResultUnknownError("WebSocket", stream_url) from exc
            raise
        finally:
            try:
                await cancel_and_wait([sender])
            finally:
                if websocket is not None:
                    with contextlib.suppress(Exception):
                        await websocket.close()
