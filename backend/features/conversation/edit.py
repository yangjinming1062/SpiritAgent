"""用户消息的文本替换；附件保留，源消息及其后的历史在同一事务中替换。"""

import json
import re
from pathlib import Path

from infrastructure.text import safe_json_loads
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession

from features.conversation.asset_releases import collect_message_asset_releases
from features.conversation.attachments import detached_attachments
from features.conversation.formatting import message_text
from features.conversation.last_user_message import find_user_message
from features.conversation.models import Message

_ATTACHMENT_DIRECTIVE = re.compile(r"^@(file|folder):", re.IGNORECASE)


class EditNotAllowedError(ValueError):
    """消息已经过期、不可编辑或输入无效；失败不改变历史。"""


async def replace_user_message(
    db: AsyncSession, user_id: int, session_id: str, source_message_id: int, text: str
) -> tuple[Message, set[int], list[Path]]:
    """会话及资产锁由调用方持有，替换和受理账本在同一事务提交。"""
    if not text.strip():
        raise EditNotAllowedError("编辑后的消息不能为空")
    conv, source = await find_user_message(db, user_id, session_id, source_message_id)
    if conv is None:
        raise EditNotAllowedError("会话不存在或不支持编辑消息")
    if source is None:
        raise EditNotAllowedError("消息不存在、不可编辑或已过期，请刷新后重试")

    # 文件 / 文件夹引用仍存于正文末尾；编辑器只修改可见文本，不丢失原引用。
    directives = [line for line in message_text(source).splitlines() if _ATTACHMENT_DIRECTIVE.match(line.strip())]
    content = "\n".join([text.strip(), *directives])
    if source.content_type == "multimodal_v1":
        parts = safe_json_loads(source.content or "", default=None)
        if not isinstance(parts, list) or any(not isinstance(part, dict) for part in parts):
            raise EditNotAllowedError("原消息附件格式无效，无法编辑")
        content = json.dumps(
            [{"type": "input_text", "text": content}, *(part for part in parts if part.get("type") != "input_text")],
            ensure_ascii=False,
        )

    replacement = Message(
        user_id=user_id,
        conversation_id=conv.id,
        role="user",
        content=content,
        content_type=source.content_type,
        reply_to_json=source.reply_to_json,
    )
    removed = await collect_message_asset_releases(db, user_id, [conv.id], from_message_id=source_message_id)
    # 原行的附件由替换行继承，只有之后的消息可能释放文件。
    files = await detached_attachments(db, conv.id, source_message_id + 1)
    await db.execute(delete(Message).where(Message.conversation_id == conv.id, Message.id >= source_message_id))
    conv.history_revision += 1
    db.add(replacement)
    return replacement, removed, files
