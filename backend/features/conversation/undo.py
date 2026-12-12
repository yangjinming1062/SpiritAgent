"""撤回前核对会话与锚点，恢复可重新提交的正文、图片和引用。"""

from infrastructure.text import safe_json_loads
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from features.conversation.fork import SourceNotFoundError
from features.conversation.main_conversation import SPECIAL_KIND
from features.conversation.models import Conversation, Message
from features.conversation.quote_contracts import QuoteTarget
from features.conversation.quotes import resolve_quotes
from features.conversation.schemas import UndoAnchor, UndoAttachment


class UndoNotAllowedError(Exception):
    """会话 kind 不可撤回（special）。"""


async def resolve_undo_target(
    db: AsyncSession, user_id: int, session_id: str, source_message_id: int
) -> tuple[Conversation, UndoAnchor]:
    conv = await Conversation.by_session_id(db, session_id, user_id=user_id)
    if conv is None:
        raise SourceNotFoundError(f"会话不存在或不属于当前用户: {session_id!r}")

    if conv.is_automation or conv.kind == SPECIAL_KIND:
        raise UndoNotAllowedError(f"该类型会话不可撤回 (kind={conv.kind!r})")

    anchor_row = (
        await db.execute(
            select(
                Message.role, Message.call_record_id, Message.content, Message.content_type, Message.reply_to_json
            ).where(Message.id == source_message_id, Message.conversation_id == conv.id)
        )
    ).first()
    if anchor_row is None:
        raise SourceNotFoundError(f"锚点消息不在会话内: message_id={source_message_id} session_id={session_id!r}")

    if anchor_row.role != "user" or anchor_row.call_record_id is not None:
        raise UndoNotAllowedError(
            f"撤回仅支持 user-role 消息（source_message_id={source_message_id} 是 {anchor_row.role!r}）"
        )
    anchor = _undo_anchor(anchor_row.content, anchor_row.content_type)
    if anchor_row.reply_to_json:
        target = QuoteTarget.model_validate(anchor_row.reply_to_json)
        anchor.reply_to = (await resolve_quotes(db, conv.id, [target], thumbnails=True))[target].preview
    return conv, anchor


def _undo_anchor(content: str | None, content_type: str) -> UndoAnchor:
    """多模态行的用户正文固定在 parts[0]，其后的 input_text 是视频清理或降级占位；只有 data URL 图片能经提交流程重新附加，视频随撤回清理、不恢复。"""
    text = content or ""
    parts = safe_json_loads(text, default=None) if content_type == "multimodal_v1" else None
    if not isinstance(parts, list):
        return UndoAnchor(text=text, attachments=[])
    attachments = [
        UndoAttachment(type="image", url=part["image_url"])
        for part in parts
        if isinstance(part, dict)
        and part.get("type") == "input_image"
        and isinstance(part.get("image_url"), str)
        and part["image_url"].startswith("data:image/")
    ]
    first = parts[0] if parts else None
    body = first.get("text") if isinstance(first, dict) and first.get("type") == "input_text" else None
    return UndoAnchor(text=str(body or ""), attachments=attachments)
