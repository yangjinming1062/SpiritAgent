"""一条引用固定一个原消息中的可见位置。客户端预览由服务端回源。"""

from typing import Literal

from infrastructure.api_ids import ResourceId
from infrastructure.constants import POSTGRES_INT8_MAX
from pydantic import BaseModel, ConfigDict, Field, model_validator


class QuoteTarget(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    message_id: ResourceId = Field(gt=0, le=POSTGRES_INT8_MAX)
    part: Literal["message", "text", "bubble", "attachment"]
    index: int = Field(ge=0, le=2**31 - 1, strict=True)

    @model_validator(mode="after")
    def valid_position(self) -> "QuoteTarget":
        if self.part == "message" and self.index != 0:
            raise ValueError("A whole message has position zero")
        return self

    @classmethod
    def message(cls, message_id: int) -> "QuoteTarget":
        return cls(message_id=message_id, part="message", index=0)


class MessageQuote(BaseModel):
    target: QuoteTarget
    author: Literal["assistant", "user", "system"] | None = None
    kind: Literal["text", "image", "video", "audio", "voice", "link", "status", "unavailable"]
    timestamp: int | None = None
    excerpt: str = ""
    image_url: str | None = None
