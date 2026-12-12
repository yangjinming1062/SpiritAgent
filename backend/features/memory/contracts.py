from dataclasses import dataclass
from datetime import datetime
from typing import Annotated, Any, Literal

from infrastructure.api_ids import ResourceId
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field


@dataclass(frozen=True)
class NarrativeMemorySnapshot:
    id: int
    content: str
    content_version: int
    basis: str
    context: str
    local_date: str | None


class MemoryEvidence(BaseModel):
    fingerprint: str
    message_id: ResourceId | None = Field(default=None, exclude_if=lambda value: value is None)
    quote: str | None = Field(default=None, exclude_if=lambda value: value is None)
    stance: Literal["supports", "opposes"] | None = Field(default=None, exclude_if=lambda value: value is None)
    created_at: str | None = Field(default=None, exclude_if=lambda value: value is None)
    source_unavailable: bool | None = Field(default=None, exclude_if=lambda value: value is None)


_Timestamp = Annotated[str, BeforeValidator(lambda value: value.isoformat() if isinstance(value, datetime) else value)]


class MemorySummary(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: ResourceId
    content_version: int
    content: str
    context: str
    kind: str
    slot_key: str | None
    category: str | None
    tags: list[str]
    basis: Literal["explicit", "inferred", "observed", "system"]
    status: Literal["active", "candidate", "invalidated", "forgotten"]
    usage: Literal["contextual", "background"]
    reason: str
    source_kind: str
    updated_at: _Timestamp
    expires_at: _Timestamp | None
    reviewed_at: _Timestamp | None


class MemoryRecord(MemorySummary):
    evidence: list[MemoryEvidence]


class MemoryConflictError(ValueError):
    pass


class MemoryListItem(MemorySummary):
    system_preset_id: str
    importance: float
    created_at: _Timestamp


class MemoryDetail(MemoryListItem):
    evidence: list[MemoryEvidence]
    revisions: list[dict[str, Any]]
