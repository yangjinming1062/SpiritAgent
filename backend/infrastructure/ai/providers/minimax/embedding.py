from typing import ClassVar

from infrastructure.ai.providers.base import EmbeddingProvider, ProviderError
from infrastructure.ai.providers.minimax._errors import raise_for_minimax_response


class MiniMaxEmbeddingProvider(EmbeddingProvider):
    provider_name = "minimax"
    DEFAULT_BASE_URL: ClassVar[str] = "https://api.minimaxi.com"

    async def embed(self, texts: list[str], *, purpose: str = "db") -> list[list[float]]:
        if not texts:
            return []
        payload = {"model": self.config.model, "texts": texts, "type": purpose}
        resp = await self.http_client.post("/v1/embeddings", json=payload)
        body = raise_for_minimax_response(resp)
        vectors = body.get("vectors")
        if not vectors or not isinstance(vectors, list):
            raise ProviderError("MiniMax embedding returned empty or invalid vectors", status_code=502)
        return vectors
