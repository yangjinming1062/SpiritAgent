from typing import Literal

from infrastructure.api_ids import MessageBoundary, ResourceId
from infrastructure.constants import POSTGRES_INT8_MAX, TITLE_MAX_CHARS
from pydantic import BaseModel, ConfigDict, Field
from runtime.conversation import SessionSettingsPatch

from features.conversation.client_contracts import SessionMessageView
from features.conversation.quote_contracts import MessageQuote


class DesktopSessionInfo(BaseModel):
    id: str
    kind: str
    title: str | None
    started_at: int
    last_active: int
    message_count: int
    preview: str | None
    pinned: bool
    archived: bool
    system_preset_id: str | None
    # 服务端按预设目录解析的图标键（自动化会话为 task），客户端直接使用。
    system_preset_icon_key: str | None


class DesktopSessionListResponse(BaseModel):
    limit: int
    has_more: bool
    next_cursor: str | None
    sessions: list[DesktopSessionInfo]


class CompanionInboxEntry(BaseModel):
    session_id: ResourceId
    message_id: ResourceId
    inbox_position: ResourceId
    timestamp: int
    is_main: bool
    title: str | None
    archived: bool


class CompanionInboxPage(BaseModel):
    entries: list[CompanionInboxEntry]
    next_cursor: ResourceId | None


class SessionReadBoundary(BaseModel):
    message_id: ResourceId | None
    inbox_position: ResourceId | None


class SessionCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    system_preset_id: str


class SessionForkRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source_message_id: MessageBoundary = Field(ge=0, le=POSTGRES_INT8_MAX)


class SessionHistoryResponse(BaseModel):
    messages: list[SessionMessageView]
    next_cursor: ResourceId | None
    has_more: bool


class DesktopSessionPatchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: str | None = Field(default=None, max_length=TITLE_MAX_CHARS, pattern=r"^[^\x00]*$")
    pinned: bool | None = None
    archived: bool | None = None
    settings: SessionSettingsPatch | None = None


class DesktopSessionOperationResponse(BaseModel):
    ok: bool = True


class UndoAttachment(BaseModel):
    type: Literal["image"]
    url: str


class UndoAnchor(BaseModel):
    """撤回后退回输入框的草稿：锚点消息的用户正文与可重新附加的图片，视频随撤回清理、不恢复。"""

    text: str
    attachments: list[UndoAttachment]
    reply_to: MessageQuote | None = None
