from collections.abc import Iterable

from pydantic import BaseModel, ConfigDict, Field


class VoiceEntry(BaseModel):
    model_config = ConfigDict(frozen=True)

    id: str
    provider: str
    label: str
    gender: str
    language: str = ""
    tags: tuple[str, ...] = Field(default_factory=tuple)
    description: str = ""


def build_voice_catalog(
    provider: str, entries: Iterable[tuple[str, str, str, str, list[str], str]]
) -> tuple[VoiceEntry, ...]:
    return tuple(
        VoiceEntry(
            id=voice_id,
            provider=provider,
            label=label,
            gender=gender,
            language=language,
            tags=tuple(tags),
            description=description,
        )
        for voice_id, label, gender, language, tags, description in entries
    )
