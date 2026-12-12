import base64

from infrastructure.ai.providers._provider_errors import transcription_result
from infrastructure.ai.providers.base import EmbeddingProvider, ProviderConfig, ProviderError, STTResult
from infrastructure.ai.providers.http import get_async_client


class OpenAIEmbeddingProvider(EmbeddingProvider):
    def __init__(self, config: ProviderConfig) -> None:
        super().__init__(config)
        self._client = get_async_client(config.api_key, config.base_url)

    async def embed(self, texts: list[str], *, purpose: str = "db") -> list[list[float]]:
        if not texts:
            return []
        res = await self._client.embeddings.create(input=texts, model=self.config.model)
        items = sorted(res.data, key=lambda item: item.index)
        if [item.index for item in items] != list(range(len(texts))):
            raise ProviderError("embedding response indices do not match the input batch")
        return [item.embedding for item in items]


async def transcribe_input_audio(
    config: ProviderConfig, audio: bytes, *, mime_type: str, asr_options: dict[str, str] | None
) -> STTResult:
    b64_audio = base64.b64encode(audio).decode("utf-8")
    response = await get_async_client(config.api_key, config.base_url).chat.completions.create(
        model=config.model,
        messages=[
            {
                "role": "user",
                "content": [{"type": "input_audio", "input_audio": {"data": f"data:{mime_type};base64,{b64_audio}"}}],
            }
        ],
        extra_body={"asr_options": asr_options} if asr_options is not None else {},
    )
    if not response.choices or len(response.choices) != 1:
        raise ProviderError(f"{config.provider_name} transcription requires exactly one choice", status_code=502)
    choice = response.choices[0]
    if choice.finish_reason != "stop" or not choice.message or choice.message.refusal:
        raise ProviderError(f"{config.provider_name} transcription did not complete", status_code=502)
    return transcription_result(choice.message.content, family=config.provider_name)
