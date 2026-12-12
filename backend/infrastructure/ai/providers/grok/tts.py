from typing import ClassVar

from infrastructure.ai.providers._provider_errors import raise_for_provider_response
from infrastructure.ai.providers.base import TTSProvider, TTSResult, pick_catalog_voice
from infrastructure.ai.speech_contracts import SpeechStyle
from infrastructure.ai.voice_types import build_voice_catalog

# xAI 内置音色目录的本地子集；合成仅消费下方目录。
_GROK_VOICES: tuple[tuple[str, str, str], ...] = (
    ("eve", "Eve", "female"),  # docs default
    ("ara", "Ara", "female"),
    ("sal", "Sal", "neutral"),
    ("rex", "Rex", "male"),
    ("leo", "Leo", "male"),
    ("luna", "Luna", "female"),
    ("orion", "Orion", "neutral"),
    ("atlas", "Atlas", "male"),
)


class GrokTTSProvider(TTSProvider):
    """内置音色仅支持英文，接口直接返回 MP3。"""

    provider_name = "grok"
    DEFAULT_BASE_URL: ClassVar[str] = "https://api.x.ai/v1"
    VOICE_CATALOG = build_voice_catalog(
        provider_name,
        (
            (voice_id, label, gender, "en", [label, "英文"], f"xAI built-in voice: {label}")
            for voice_id, label, gender in _GROK_VOICES
        ),
    )

    async def synthesize(self, text: str, *, voice: str, speech_style: SpeechStyle | None) -> TTSResult:
        chosen_voice = pick_catalog_voice(voice, self.VOICE_CATALOG, provider=self.provider_name)
        payload = {
            "text": text,
            "voice_id": chosen_voice,
            "language": "en",
            "output_format": {"codec": "mp3", "sample_rate": 24000, "bit_rate": 128000},
        }
        resp = await self.http_client.post("/tts", json=payload)
        # 成功体是音频，错误可能以 HTTP 200 的 JSON 信封返回。
        if (
            not resp.is_success
            or "json" in resp.headers.get("content-type", "")
            or resp.content[:64].lstrip().startswith(b"{")
        ):
            raise_for_provider_response(resp, family=self.provider_name)
        return TTSResult.from_audio(resp.content, chosen_voice)
