from dataclasses import dataclass, fields
from datetime import datetime, timedelta

from infrastructure.text import utc_now
from pydantic import JsonValue
from runtime.presets import COMPANION_PRESET_ID
from sqlalchemy import ColumnElement, Select, SQLColumnExpression, and_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from features.configuration.settings.timezone import resolve_user_timezone
from features.conversation.formatting import companion_context_items, format_messages_compact
from features.conversation.main_conversation import UI_ONLY_SUBTYPES
from features.conversation.memory_scope import user_authored_conversation
from features.conversation.models import PRIVATE_CHECKPOINT_SUBTYPE, Conversation, Message
from features.conversation.snapshots import ConversationSnapshot, MessageSnapshot

CHECKPOINT_SUBTYPE = "compress_summary"
CHECKPOINT_SUBTYPES = frozenset({CHECKPOINT_SUBTYPE, PRIVATE_CHECKPOINT_SUBTYPE})


_SNAPSHOT_COLUMNS = tuple(getattr(Message, field.name) for field in fields(MessageSnapshot))


def context_visible_subtype() -> ColumnElement[bool]:
    return Message.subtype.is_(None) | Message.subtype.notin_((*UI_ONLY_SUBTYPES, *CHECKPOINT_SUBTYPES))


def checkpoint_query(
    conv_id: int | SQLColumnExpression[int], after: int | SQLColumnExpression[int]
) -> Select[tuple[int, int]]:
    """最新摘要必须指向本会话的原消息，失效时不能回退到更早的摘要。"""
    boundary = aliased(Message)
    return (
        select(Message.id.label("checkpoint_id"), boundary.id.label("boundary_id"))
        .outerjoin(
            boundary,
            and_(
                boundary.conversation_id == Message.conversation_id,
                boundary.id == Message.summary_through_message_id,
                boundary.subtype.is_(None) | boundary.subtype.notin_(CHECKPOINT_SUBTYPES),
            ),
        )
        .where(Message.conversation_id == conv_id, Message.id > after, Message.subtype.in_(CHECKPOINT_SUBTYPES))
        .order_by(Message.id.desc())
        .limit(1)
        .correlate(Conversation)
    )


def _watermark(after: int, boundary: int | None) -> int:
    if boundary is None:
        raise ValueError("Conversation summary requires an original message boundary")
    return max(after, boundary)


async def context_message_watermark(db: AsyncSession, conv: Conversation | ConversationSnapshot) -> int:
    stmt = checkpoint_query(conv.id, conv.context_after_message_id)
    row = (await db.execute(stmt)).one_or_none()
    return _watermark(conv.context_after_message_id, row.boundary_id) if row else conv.context_after_message_id


async def load_context_messages(
    db: AsyncSession, conv: Conversation | ConversationSnapshot, *, retain_from: int | None = None
) -> list[MessageSnapshot]:
    """按摘要的原消息覆盖边界读取未总结的历史，按消息 id 排序。"""
    watermark = conv.context_after_message_id
    query = checkpoint_query(conv.id, watermark).add_columns(*_SNAPSHOT_COLUMNS)
    checkpoint = (await db.execute(query)).one_or_none()
    rows = []
    if checkpoint:
        watermark = _watermark(watermark, checkpoint.boundary_id)
        rows.append(MessageSnapshot(*checkpoint[2:]))
    if retain_from is not None:
        watermark = max(conv.context_after_message_id, min(watermark, retain_from - 1))
    stmt = (
        select(*_SNAPSHOT_COLUMNS)
        .where(Message.conversation_id == conv.id, Message.id > watermark, context_visible_subtype())
        .order_by(Message.id)
    )
    rows.extend(MessageSnapshot(*row) for row in await db.execute(stmt))
    return rows


@dataclass(frozen=True)
class DeliveredLifeExcerpt:
    excerpt_id: int
    delivered_at: datetime
    bubbles: list[dict[str, JsonValue]]


async def delivered_life_excerpts(
    db: AsyncSession, user_id: int, conversation_id: int | None = None
) -> list[DeliveredLifeExcerpt]:
    query = (
        select(Message)
        .join(Conversation)
        .where(
            Message.user_id == user_id,
            Message.life_excerpt_id.is_not(None),
            Message.role == "assistant",
            Message.content_type == "companion_reply",
            Message.id > Conversation.context_after_message_id,
            user_authored_conversation(),
            Conversation.system_preset_id == COMPANION_PRESET_ID,
        )
    )
    if conversation_id is not None:
        query = query.where(Conversation.id == conversation_id)
    else:
        query = query.where(Message.inbox_delivery)
    rows = await db.scalars(query.order_by(Message.created_at.desc(), Message.id.desc()).limit(12))
    return [
        DeliveredLifeExcerpt(row.life_excerpt_id, row.created_at, companion_context_items(row, dialogue_only=True))
        for row in rows
        if row.life_excerpt_id is not None
    ]


async def load_recent_companion_exchange(
    db: AsyncSession,
    user_id: int,
    *,
    conversation_id: int | None = None,
    current_interaction: bool = True,
    proactive_only: bool = False,
) -> str:
    """即时状态参考半小时内的互动。关系判断保留最近的带日期往来，可以跨日及同预设顶层会话。"""
    now = utc_now()
    window = [Message.created_at >= now - timedelta(minutes=30)] if current_interaction else []
    if proactive_only:
        window.append(Message.inbox_delivery)
    elif conversation_id is None and not current_interaction:
        # 跨会话的往来记录只计实际发出的留言，分叉会话内仍可读取自己的完整历史。
        window.append(Message.subtype.is_distinct_from("status_proactive") | Message.inbox_delivery)
    if conversation_id is not None:
        window.append(Conversation.id == conversation_id)
    elif current_interaction:
        window.append(Conversation.kind == "special")
    rows = await db.scalars(
        select(Message)
        .join(Conversation)
        .where(
            Conversation.user_id == user_id,
            Conversation.system_preset_id == COMPANION_PRESET_ID,
            user_authored_conversation(),
            Message.id > Conversation.context_after_message_id,
            Message.role.in_(("user", "assistant")),
            context_visible_subtype(),
            Message.tool_calls.is_(None),
            Message.created_at <= now,
            *window,
        )
        .order_by(Message.created_at.desc(), Message.id.desc())
        .limit(6 if proactive_only else 16)
    )
    return format_messages_compact(
        list(reversed(rows.all())),
        user_local_tz=await resolve_user_timezone(db, user_id),
        max_content_chars=None if current_interaction else 600,
    )
