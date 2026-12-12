from infrastructure.ai.providers.openai_compat import OpenAIEmbeddingProvider


class CustomEmbeddingProvider(OpenAIEmbeddingProvider):
    """SDK 追加 /embeddings，按模型原生维度返回向量。"""

    provider_name = "custom"
