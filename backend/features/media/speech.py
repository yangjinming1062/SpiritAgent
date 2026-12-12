"""所有语音消费方共用的音色解析；供应商只消费校验后的声音输入。"""

from collections.abc import AsyncGenerator
from contextlib import aclosing
from dataclasses import dataclass, replace

from infrastructure.ai.llm_client import MissingLlmConfigError, build_provider, resolve_provider_chain
from infrastructure.ai.llm_fallback import execute_with_fallback
from infrastructure.ai.models import ModelModality
from infrastructure.ai.providers.base import (
    ProviderCapabilityError,
    ProviderConfig,
    ServiceType,
    TTSProvider,
    TTSResult,
    TTSStreamChunk,
    VoiceReferenceAudio,
)
from infrastructure.ai.providers.registry import provider_supports_streaming, try_resolve
from infrastructure.ai.providers.speech_style import supports_speech_performance
from infrastructure.ai.speech_contracts import SpeechStyle
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.ai.voice_catalog import builtin_voices, default_voice_id
from infrastructure.assets.asset_store import resolve_asset_reference
from infrastructure.assets.paths import parse_companion_asset_path
from infrastructure.assets.write_protection import protect_asset_write, user_asset_lock
from infrastructure.async_io import run_blocking
from infrastructure.database import SESSION_LOCAL
from infrastructure.logger import get_logger
from sqlalchemy.ext.asyncio import AsyncSession

from .voice_contracts import CustomVoiceSnapshot
from .voice_queries import resolve_custom_voice

logger = get_logger(__name__)


def _reference_bytes(user_id: int, path: str) -> VoiceReferenceAudio:
    parsed = parse_companion_asset_path(path)
    if parsed is None or parsed[0] != user_id:
        raise ValueError("声音样本不属于当前账户")
    resolved = resolve_asset_reference(path)
    if resolved is None or resolved[1] != "audio/wav":
        raise ValueError("声音样本不可读取，请重新录制或上传")
    return VoiceReferenceAudio(audio=resolved[0].read_bytes(), mime="audio/wav")


@dataclass
class _VoiceRoute:
    chain: list[ProviderConfig]
    selected: str = ""
    custom: CustomVoiceSnapshot | None = None
    reference: VoiceReferenceAudio | None = None

    def voice_for(self, config: ProviderConfig, language: str) -> str:
        return self.selected if self.custom or self.selected else default_voice_id(config, language)


async def _route_voice(
    user_id: int, voice: str, language: str, chain: list[ProviderConfig], custom: CustomVoiceSnapshot | None
) -> _VoiceRoute:
    if custom is not None:
        selected = next(
            (
                config
                for config in chain
                if config.provider_name == custom.provider
                and config.model == custom.model
                and str(config.model_card_id) == custom.model_card_id
            ),
            None,
        )
        if selected is None:
            raise ValueError("Selected voice TTS configuration is no longer available")
        adapter = try_resolve(ServiceType.tts, selected.provider_name)
        if adapter is None or not issubclass(adapter, TTSProvider):
            raise ValueError("Selected TTS provider is unavailable")
        reference = None
        if custom.reference_path is not None:
            if custom.prompt:
                raise ValueError("Voice design and reference audio cannot be combined")
            if selected.model != adapter.VOICE_CLONE_MODEL or ModelModality.audio not in selected.input_modalities:
                raise ValueError("Selected TTS configuration does not support voice cloning")
            async with user_asset_lock(user_id):
                protect_asset_write(custom.reference_path)
                try:
                    reference = await run_blocking(_reference_bytes, user_id, custom.reference_path)
                except OSError as exc:
                    raise ValueError("声音样本已不可读取，请重新录制或上传") from exc
        elif custom.prompt.strip():
            if adapter.VOICE_DESIGN_GUIDE is None or (
                adapter.VOICE_DESIGN_MODEL is not None and selected.model != adapter.VOICE_DESIGN_MODEL
            ):
                raise ValueError("Selected TTS configuration does not support voice design")
        else:
            raise ValueError("Custom voice requires its design prompt or reference audio")
        return _VoiceRoute([selected], custom.provider_voice_id, custom, reference)

    name, _, voice_id = voice.partition(":")
    candidates = []
    matches = []
    target = language if language in ("zh", "en") else None
    for config in chain:
        catalog = builtin_voices(config, target)
        if catalog is None or (target and not catalog):
            continue
        candidates.append(config)
        if name == config.provider_name and any(item.id == voice_id for item in catalog):
            matches.append(config)
    return _VoiceRoute(matches, voice_id) if matches else _VoiceRoute(candidates)


async def resolve_reply_voice(
    db: AsyncSession, user_id: int, voice: str, language: str
) -> tuple[ProviderConfig | None, str]:
    try:
        custom = await resolve_custom_voice(db, user_id, voice)
        chain = await resolve_provider_chain(db, user_id, ServiceType.tts, task=AiTaskKey.companion_voice)
        route = await _route_voice(user_id, voice, language, chain, custom)
        for config in route.chain:
            name = config.provider_name
            if supports_speech_performance(name):
                return config, voice if custom else f"{name}:{route.voice_for(config, language)}"
    except ValueError:
        logger.warning("Reply voice unavailable; continuing with text", extra={"user_id": user_id}, exc_info=True)
    return None, ""


async def _synthesis_route(
    user_id: int,
    task: AiTaskKey,
    voice: str,
    language: str,
    speech_style: SpeechStyle | None,
    preserve_performance: bool,
    *,
    streaming: bool,
) -> _VoiceRoute:
    async with SESSION_LOCAL() as db:
        custom = await resolve_custom_voice(db, user_id, voice)
        chain = await resolve_provider_chain(db, user_id, ServiceType.tts, task=task)
    if not chain:
        if preserve_performance and not streaming:
            raise ValueError("Voice message TTS configuration is no longer available")
        raise MissingLlmConfigError()
    if preserve_performance:
        if speech_style is None:
            raise ValueError("Voice message requires speech performance")
        chain = [
            config
            for config in chain
            if config.provider_name == speech_style.provider and config.model == speech_style.model
        ]
        if not chain:
            raise ValueError("Voice message TTS configuration is no longer available")

    route = await _route_voice(user_id, voice, language, chain, custom)
    if not route.chain and not streaming:
        raise MissingLlmConfigError(f"no TTS provider supports language {language!r}")
    if preserve_performance:
        if not route.chain or not (route.custom or route.selected):
            raise ValueError("Voice message TTS configuration is no longer available")
        route.chain = route.chain[:1]
    if streaming:
        route.chain = [
            config
            for config in route.chain
            if provider_supports_streaming(ServiceType.tts, config.provider_name, config)
        ]
        if not route.chain:
            raise ProviderCapabilityError("configured TTS providers do not support streaming")
    return route


async def synthesize_speech(
    user_id: int,
    text: str,
    voice: str = "",
    language: str = "",
    speech_style: SpeechStyle | None = None,
    *,
    task: AiTaskKey,
    preserve_performance: bool = False,
) -> TTSResult:
    route = await _synthesis_route(user_id, task, voice, language, speech_style, preserve_performance, streaming=False)

    async def synthesize(provider: TTSProvider) -> TTSResult:
        if route.reference is not None:
            return await provider.synthesize_with_reference(
                text, reference_audio=route.reference, speech_style=speech_style
            )
        if route.custom is not None:
            return await provider.synthesize_designed(
                text, prompt=route.custom.prompt, voice=route.selected, speech_style=speech_style
            )
        return await provider.synthesize(
            text, speech_style=speech_style, voice=route.voice_for(provider.config, language)
        )

    result = await execute_with_fallback(route.chain, TTSProvider, synthesize, user_id=user_id)
    return replace(result, voice=voice) if route.custom else result


async def stream_synthesize_speech(
    user_id: int,
    text: str,
    voice: str = "",
    language: str = "",
    speech_style: SpeechStyle | None = None,
    *,
    task: AiTaskKey,
    preserve_performance: bool = False,
) -> AsyncGenerator[TTSStreamChunk]:
    route = await _synthesis_route(user_id, task, voice, language, speech_style, preserve_performance, streaming=True)
    provider = build_provider(route.chain[0], TTSProvider)
    chunks = provider.synthesize_stream(
        text,
        voice=route.voice_for(provider.config, language),
        speech_style=speech_style,
        design_prompt=route.custom.prompt if route.custom else "",
        reference_audio=route.reference,
    )
    async with aclosing(chunks):
        async for chunk in chunks:
            yield chunk
