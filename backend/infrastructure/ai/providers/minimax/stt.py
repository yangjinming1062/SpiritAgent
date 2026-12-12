from typing import ClassVar

from infrastructure.ai.providers._audio_mime import audio_extension_for_mime
from infrastructure.ai.providers._provider_errors import transcription_result
from infrastructure.ai.providers.base import STTProvider, STTResult
from infrastructure.ai.providers.minimax._errors import raise_for_minimax_response


class MiniMaxSTTProvider(STTProvider):
    """语言提示放在 HTTP 请求头，混合语言识别时省略。上游不接受 WebM。"""

    provider_name = "minimax"
    DEFAULT_BASE_URL: ClassVar[str] = "https://api.minimaxi.com"

    async def transcribe(self, audio: bytes, *, mime_type: str = "audio/wav", language: str = "auto") -> STTResult:
        ext = audio_extension_for_mime(mime_type)
        files = {"file": (f"audio.{ext}", audio, mime_type)}
        data = {"model": self.config.model}
        headers = {"language": language} if language and language != "auto" else None

        resp = await self.http_client.post("/v1/speech_to_text", files=files, data=data, headers=headers)
        return transcription_result(raise_for_minimax_response(resp).get("text"), family=self.provider_name)
