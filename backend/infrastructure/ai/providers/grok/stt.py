from typing import ClassVar

from infrastructure.ai.providers._audio_mime import audio_extension_for_mime
from infrastructure.ai.providers._provider_errors import raise_for_provider_response, transcription_result
from infrastructure.ai.providers.base import STTProvider, STTResult


class GrokSTTProvider(STTProvider):
    """单次转写固定模型，自动识别语言。"""

    provider_name = "grok"
    DEFAULT_BASE_URL: ClassVar[str] = "https://api.x.ai/v1"

    async def transcribe(self, audio: bytes, *, mime_type: str = "audio/wav", language: str = "auto") -> STTResult:
        ext = audio_extension_for_mime(mime_type)
        files = {"file": (f"audio.{ext}", audio, mime_type)}

        resp = await self.http_client.post("/stt", files=files)
        body = raise_for_provider_response(resp, family=self.provider_name)
        return transcription_result(body.get("text"), family=self.provider_name)
