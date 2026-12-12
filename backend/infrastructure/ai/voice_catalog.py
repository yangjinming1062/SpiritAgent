from infrastructure.ai.providers.base import ProviderConfig, ServiceType, TTSProvider
from infrastructure.ai.providers.registry import try_resolve
from infrastructure.ai.voice_types import VoiceEntry


def builtin_voices(config: ProviderConfig, language: str | None) -> tuple[VoiceEntry, ...] | None:
    """None 表示该模型不接受内置音色，空目录仍可由供应商自行选择默认声音。"""
    adapter = try_resolve(ServiceType.tts, config.provider_name)
    if adapter is None or not issubclass(adapter, TTSProvider):
        return None
    if adapter.BUILTIN_VOICE_MODEL is not None and config.model != adapter.BUILTIN_VOICE_MODEL:
        return None
    voices = adapter.VOICE_CATALOG
    return tuple(v for v in voices if v.language in (language, "multi")) if language else voices


def default_voice_id(config: ProviderConfig, language: str) -> str:
    voices = builtin_voices(config, language if language in ("zh", "en") else None)
    if not voices:
        return ""
    return next((v.id for v in voices if v.gender == "neutral"), voices[0].id)
