import base64
from collections.abc import AsyncGenerator
from typing import ClassVar

import httpx

from infrastructure.ai.providers.base import (
    ProviderCapabilityError,
    ProviderConfig,
    ProviderError,
    TTSProvider,
    TTSResult,
    TTSStreamChunk,
    VoiceDesignResult,
    VoiceReferenceAudio,
    pick_catalog_voice,
)
from infrastructure.ai.providers.http import ProviderResultUnknownError, get_async_client
from infrastructure.ai.providers.speech_style import speech_style_matches, styled_speech_text
from infrastructure.ai.speech_contracts import MiMoSpeechStyle, SpeechStyle
from infrastructure.ai.voice_types import build_voice_catalog
from infrastructure.constants import MAX_VOICE_DESIGN_PROMPT_CHARS, VOICE_REFERENCE_MAX_BASE64_BYTES

VOICEDESIGN_MODEL = "mimo-v2.5-tts-voicedesign"
VOICECLONE_MODEL = "mimo-v2.5-tts-voiceclone"
BUILTIN_VOICE_MODEL = "mimo-v2.5-tts"
# 流式合成固定 24 kHz PCM16LE 单声道，与通话播放采样率一致。
PCM_FORMAT = "pcm16"
PCM_MIME = "audio/pcm;rate=24000"


def _delta_audio(delta: object) -> str:
    """读取流式分片里的 Base64 音频；SDK 可能以 dict 或对象承载未建模字段。"""
    audio = getattr(delta, "audio", None)
    if audio is None:
        extra = getattr(delta, "model_extra", None)
        audio = extra.get("audio") if isinstance(extra, dict) else None
    data = audio.get("data") if isinstance(audio, dict) else getattr(audio, "data", None)
    if data is not None and not isinstance(data, str):
        raise ProviderError("MiMo streaming TTS returned invalid audio", status_code=502)
    return data or ""


class MiMoTTSProvider(TTSProvider):
    provider_name = "mimo"
    DEFAULT_BASE_URL: ClassVar[str] = "https://token-plan-cn.xiaomimimo.com/v1"
    # 内置音色模型支持 24 kHz PCM 增量输出；设计/克隆音色仍走整段合成。
    supports_streaming: ClassVar[bool] = True
    VOICE_DESIGN_MODEL: ClassVar[str | None] = VOICEDESIGN_MODEL
    VOICE_CLONE_MODEL: ClassVar[str | None] = VOICECLONE_MODEL
    BUILTIN_VOICE_MODEL: ClassVar[str | None] = BUILTIN_VOICE_MODEL
    VOICE_DESIGN_GUIDE = """\
用1至4句刻画声音，选取鲜明且协调的特征：性别与年龄感、音色质感、习惯语气、语速和节奏；需要时补充口音。
描述具体的声音特点，例如声线低沉醇厚、咬字轻巧、语气温暖或节奏从容。不写混响、回声等后期音效。\
"""
    VOICE_CATALOG = build_voice_catalog(
        provider_name,
        [
            # 标识、名称、性别、语言、匹配标签、描述
            (
                "mimo_default",
                "默认音色",
                "neutral",
                "multi",
                ["默认", "温柔", "自然", "中性"],
                "MiMo 默认音色，自然温和。",
            ),
            ("冰糖", "冰糖", "female", "zh", ["冰糖", "温柔", "甜", "女", "中文"], "温柔甜美的中文女声。"),
            ("茉莉", "茉莉", "female", "zh", ["茉莉", "清亮", "自然", "女", "中文"], "清亮自然的中文女声。"),
            ("苏打", "苏打", "male", "zh", ["苏打", "清爽", "男", "中文"], "清爽干净的中文男声。"),
            ("白桦", "白桦", "male", "zh", ["白桦", "沉稳", "低沉", "男", "中文"], "沉稳低沉的中文男声。"),
            (
                "Mia",
                "Mia",
                "female",
                "en",
                ["Mia", "bright", "warm", "female", "english"],
                "Bright warm English female voice.",
            ),
            (
                "Chloe",
                "Chloe",
                "female",
                "en",
                ["Chloe", "cheerful", "lively", "female", "english"],
                "Cheerful lively English female voice.",
            ),
            ("Milo", "Milo", "male", "en", ["Milo", "friendly", "male", "english"], "Friendly English male voice."),
            (
                "Dean",
                "Dean",
                "male",
                "en",
                ["Dean", "calm", "deep", "male", "english"],
                "Calm deep English male voice.",
            ),
        ],
    )

    def __init__(self, config: ProviderConfig) -> None:
        super().__init__(config)
        self._client = get_async_client(config.api_key, config.base_url)

    @classmethod
    def supports_streaming_config(cls, config: ProviderConfig) -> bool:
        return config.model == BUILTIN_VOICE_MODEL

    def _request_parts(
        self,
        text: str,
        voice: str,
        speech_style: SpeechStyle | None,
        *,
        audio_format: str = "mp3",
        design_prompt: str = "",
        reference_audio: VoiceReferenceAudio | None = None,
    ) -> tuple[str, list[dict], dict, str]:
        model = self.config.model
        if design_prompt and reference_audio is not None:
            raise ValueError("Voice design and reference audio cannot be combined")
        required_model = BUILTIN_VOICE_MODEL
        if reference_audio is not None:
            required_model = VOICECLONE_MODEL
        elif design_prompt:
            required_model = VOICEDESIGN_MODEL
        if required_model != model:
            raise ValueError(f"MiMo 当前音色需要配置 {required_model} 模型卡片")
        instruction = ""
        if isinstance(speech_style, MiMoSpeechStyle) and speech_style_matches(speech_style, self.provider_name, model):
            instruction = speech_style.instruction or ""
            text = styled_speech_text(text, speech_style)
        if reference_audio is not None:
            if reference_audio.mime not in {"audio/wav", "audio/mpeg", "audio/mp3"}:
                raise ValueError("MiMo 声音克隆只支持 WAV 或 MP3 参考音频")
            if not reference_audio.audio:
                raise ValueError("MiMo 声音克隆参考音频为空")
            encoded = base64.b64encode(reference_audio.audio).decode("ascii")
            if len(encoded) > VOICE_REFERENCE_MAX_BASE64_BYTES:
                raise ValueError("MiMo 声音克隆参考音频 Base64 不能超过 10 MB")
            messages = [{"role": "user", "content": instruction}, {"role": "assistant", "content": text}]
            return (
                model,
                messages,
                {"format": audio_format, "voice": f"data:{reference_audio.mime};base64,{encoded}"},
                "",
            )
        if design_prompt:
            if not design_prompt.strip():
                raise ValueError("voice design prompt is empty")
            if len(design_prompt) > MAX_VOICE_DESIGN_PROMPT_CHARS:
                raise ValueError(f"prompt exceeds {MAX_VOICE_DESIGN_PROMPT_CHARS} chars")
            messages = [
                {"role": "user", "content": design_prompt + ("\n\n" + instruction if instruction else "")},
                {"role": "assistant", "content": text},
            ]
            return model, messages, {"format": audio_format, "optimize_text_preview": False}, ""
        chosen_voice = pick_catalog_voice(voice, self.VOICE_CATALOG, provider=self.provider_name)
        messages = [{"role": "user", "content": instruction}, {"role": "assistant", "content": text}]
        return self.config.model, messages, {"format": audio_format, "voice": chosen_voice}, chosen_voice

    async def synthesize(self, text: str, *, voice: str, speech_style: SpeechStyle | None) -> TTSResult:
        model, messages, audio_kwargs, chosen_voice = self._request_parts(text, voice, speech_style)
        return await self._synthesize_request(model, messages, audio_kwargs, chosen_voice)

    async def synthesize_designed(
        self, text: str, *, prompt: str, voice: str, speech_style: SpeechStyle | None
    ) -> TTSResult:
        if not prompt.strip():
            raise ValueError("voice design prompt is empty")
        model, messages, audio_kwargs, chosen_voice = self._request_parts(text, "", speech_style, design_prompt=prompt)
        return await self._synthesize_request(model, messages, audio_kwargs, chosen_voice)

    async def synthesize_with_reference(
        self, text: str, *, reference_audio: VoiceReferenceAudio, speech_style: SpeechStyle | None
    ) -> TTSResult:
        model, messages, audio_kwargs, chosen_voice = self._request_parts(
            text, "", speech_style, reference_audio=reference_audio
        )
        return await self._synthesize_request(model, messages, audio_kwargs, chosen_voice)

    async def _synthesize_request(
        self, model: str, messages: list[dict], audio_kwargs: dict, chosen_voice: str
    ) -> TTSResult:
        response = await self._client.chat.completions.create(model=model, messages=messages, audio=audio_kwargs)
        if len(response.choices) != 1:
            raise ProviderError("MiMo TTS requires one completion", status_code=502)
        choice = response.choices[0]
        if choice.finish_reason != "stop":
            raise RuntimeError(f"MiMo TTS response did not complete: {choice.finish_reason}")
        if not getattr(choice.message, "audio", None):
            raise RuntimeError("MiMo TTS returned no audio")
        return TTSResult.from_audio(base64.b64decode(choice.message.audio.data, validate=True), chosen_voice)

    async def synthesize_stream(
        self,
        text: str,
        *,
        voice: str,
        speech_style: SpeechStyle | None,
        design_prompt: str = "",
        reference_audio: VoiceReferenceAudio | None = None,
    ) -> AsyncGenerator[TTSStreamChunk]:
        if reference_audio is not None or design_prompt:
            raise ProviderCapabilityError("MiMo 流式合成只支持内置音色")
        if not text.strip():
            raise ValueError("MiMo streaming TTS text is empty")
        model, messages, audio_kwargs, chosen_voice = self._request_parts(
            text, voice, speech_style, audio_format=PCM_FORMAT
        )
        stream = await self._client.chat.completions.create(
            model=model, messages=messages, audio=audio_kwargs, stream=True
        )
        pending = b""
        emitted = False
        completed = False
        try:
            async for chunk in stream:
                if not chunk.choices:  # 用量分片不含候选。
                    continue
                if completed or len(chunk.choices) != 1 or chunk.choices[0].index != 0:
                    raise ProviderError("MiMo streaming TTS returned an unexpected choice", status_code=502)
                choice = chunk.choices[0]
                if choice.finish_reason not in (None, "stop"):
                    raise ProviderError(f"MiMo streaming TTS did not complete: {choice.finish_reason}", status_code=502)
                completed = choice.finish_reason == "stop"
                encoded = _delta_audio(choice.delta)
                if not encoded:
                    continue
                try:
                    pending += base64.b64decode(encoded, validate=True)
                except (TypeError, ValueError) as exc:
                    raise ProviderError("MiMo streaming TTS returned invalid audio", status_code=502) from exc
                # 分片边界可能落在采样中间，保留余量让每块都是完整 PCM16。
                cut = len(pending) - len(pending) % 2
                if not cut:
                    continue
                emitted = True
                yield TTSStreamChunk(audio=pending[:cut], mime=PCM_MIME, voice=chosen_voice)
                pending = pending[cut:]
        except httpx.TransportError as exc:
            raise ProviderResultUnknownError("POST", str(self._client.base_url.join("chat/completions"))) from exc
        finally:
            await stream.close()
        if not completed or pending:
            raise ProviderError("MiMo streaming TTS ended without a complete PCM result", status_code=502)
        if not emitted:
            raise ProviderCapabilityError("MiMo streaming TTS returned no audio")
        yield TTSStreamChunk(audio=b"", mime=PCM_MIME, final=True, voice=chosen_voice)

    async def design_voice(self, prompt: str, *, preview_text: str) -> VoiceDesignResult:
        result = await self.synthesize_designed(preview_text, prompt=prompt, voice="", speech_style=None)
        return VoiceDesignResult(
            voice_id="", trial_audio=result.audio, trial_audio_mime=result.mime, provider=self.provider_name
        )
