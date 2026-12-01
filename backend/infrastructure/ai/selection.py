"""记录实际交付的生成来源。"""

from uuid import UUID

from pydantic import BaseModel, ConfigDict

from infrastructure.ai.providers.base import ProviderConfig, ServiceType
from infrastructure.ai.tasks import AiTaskKey


class GenerationOrigin(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    task: AiTaskKey
    service_type: ServiceType
    provider_id: UUID
    model_card_id: UUID
    model: str

    @classmethod
    def from_config(cls, config: ProviderConfig) -> "GenerationOrigin":
        if config.task is None:
            raise ValueError("generation origin requires an AI task")
        return cls(
            task=config.task,
            service_type=config.service_type,
            provider_id=config.provider_id,
            model_card_id=config.model_card_id,
            model=config.model,
        )
