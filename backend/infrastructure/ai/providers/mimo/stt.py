from typing import ClassVar

from infrastructure.ai.providers.base import STTProvider, STTResult
from infrastructure.ai.providers.openai_compat import transcribe_input_audio


class MiMoSTTProvider(STTProvider):
    provider_name = "mimo"
    DEFAULT_BASE_URL: ClassVar[str] = "https://token-plan-cn.xiaomimimo.com/v1"

    async def transcribe(self, audio: bytes, *, mime_type: str = "audio/wav", language: str = "auto") -> STTResult:
        return await transcribe_input_audio(self.config, audio, mime_type=mime_type, asr_options={"language": language})
