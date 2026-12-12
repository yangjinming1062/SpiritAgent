from collections.abc import Iterable
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter


class SpeechSegment(BaseModel):
    """句内标记的落点：text 串按序拼回本泡台词，tag/pause 作用于所属段起始处。"""

    model_config = ConfigDict(extra="forbid")

    text: str = Field(min_length=0, max_length=4000)
    tag: str | None = Field(default=None, min_length=1, max_length=80, pattern=r"^[^\[\]()<>，,、;；\r\n]+$")
    pause: float | None = Field(default=None, ge=0.01, le=99.99, multiple_of=0.01)


class MiMoSpeechStyle(BaseModel):
    model_config = ConfigDict(extra="forbid")

    provider: Literal["mimo"]
    model: str = Field(min_length=1, max_length=100)
    styles: list[Annotated[str, Field(min_length=1, max_length=80, pattern=r"^[^\[\]()<>\r\n]+$")]] = Field(
        default_factory=list, max_length=4
    )
    instruction: str | None = Field(default=None, min_length=1, max_length=500)
    segments: list[SpeechSegment] = Field(default_factory=list, max_length=12)


class MiniMaxSpeechStyle(BaseModel):
    model_config = ConfigDict(extra="forbid")

    provider: Literal["minimax"]
    model: str = Field(min_length=1, max_length=100)
    emotion: (
        Literal["happy", "sad", "angry", "fearful", "disgusted", "surprised", "calm", "fluent", "whisper"] | None
    ) = None
    speed: float = Field(default=1, ge=0.5, le=2)
    segments: list[SpeechSegment] = Field(default_factory=list, max_length=12)


SpeechStyle = Annotated[MiMoSpeechStyle | MiniMaxSpeechStyle, Field(discriminator="provider")]


SPEECH_STYLE_ADAPTER = TypeAdapter(SpeechStyle)


class Transcript:
    """同一编号的终稿可更正，临时字幕只参与当前预览。"""

    def __init__(self) -> None:
        self._final: dict[int, str] = {}
        self._next = 0

    def commit(self, text: str, sentence_id: int | None) -> None:
        key = self._next if sentence_id is None else sentence_id
        self._next = max(self._next, key + 1)
        self._final[key] = text.strip()

    def text(self, partial: str = "") -> str:
        return _join_sentences([*(self._final[key] for key in sorted(self._final)), partial.strip()])


def _join_sentences(parts: Iterable[str]) -> str:
    """拼接识别段落，按语种与标点决定词间空格。"""
    result = ""
    punctuation = "，。！？；：,.!?;:)]}»、"
    for part in parts:
        if not part:
            continue
        if not result:
            result = part
        elif result.endswith((" ", "\n")) or part[0] in punctuation:
            result += part
        elif result[-1].isascii() and part[0].isascii() and (result[-1].isalnum() or part[0].isalnum()):
            result += " " + part
        else:
            result += part
    return result
