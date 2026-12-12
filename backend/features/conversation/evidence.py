"""记忆审阅与陪伴触发消费的原始发言快照和事务内水位操作。"""

from collections.abc import Collection
from dataclasses import dataclass
from datetime import datetime

from infrastructure.models import id_in, id_value_pairs
from sqlalchemy import ColumnElement, Select, and_, case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from .context_window import context_visible_subtype
from .formatting import message_contains_text, message_text
from .memory_scope import user_authored_conversation
from .models import CALL_RECORD_SUBTYPE, Conversation, Message
from .submission_models import PromptSubmission


@dataclass(frozen=True, slots=True)
class OriginalMessageSnapshot:
    id: int
    conversation_id: int
    role: str
    content: str
    created_at: datetime


async def call_last_seen_at(db: AsyncSession, user_id: int, record_id: int) -> datetime | None:
    return await db.scalar(
        select(Message.call_last_seen_at).where(
            Message.id == record_id, Message.user_id == user_id, Message.subtype == CALL_RECORD_SUBTYPE
        )
    )


async def submission_last_active_at(db: AsyncSession, user_id: int, request_id: str) -> datetime | None:
    # 重启也会写入 interrupted 或从已存回复恢复 completed，恢复时间不能作为交流发生时间。
    return await db.scalar(
        select(
            case(
                (Message.id.is_not(None), Message.created_at),
                (PromptSubmission.status != "interrupted", PromptSubmission.updated_at),
            )
        )
        .select_from(PromptSubmission)
        .outerjoin(Message, Message.id == PromptSubmission.result_message_id)
        .where(PromptSubmission.user_id == user_id, PromptSubmission.request_id == request_id)
    )


def _reviewable_message() -> ColumnElement[bool]:
    return and_(
        user_authored_conversation(),
        Message.id > Conversation.context_after_message_id,
        Message.role.in_(("user", "assistant")),
        Message.subtype.is_(None),
        Message.tool_calls.is_(None),
    )


def review_scopes(active_user_ids: Select[tuple[int]]) -> Select[tuple[int, str]]:
    return select(Conversation.user_id, Conversation.system_preset_id).where(
        Conversation.user_id.in_(active_user_ids),
        select(Message.id)
        .where(
            Message.conversation_id == Conversation.id,
            _reviewable_message(),
            Message.id > Conversation.memory_reviewed_message_id,
        )
        .correlate(Conversation)
        .exists(),
    )


_ORIGINALS = select(
    Message.id,
    Message.conversation_id,
    Message.role,
    Message.created_at,
    Message.content_type,
    Message.content,
    Message.reply_json,
).join(Conversation)


async def _originals(db: AsyncSession, statement: Select) -> list[OriginalMessageSnapshot]:
    rows = await db.stream(statement.execution_options(yield_per=512))
    try:
        return [
            OriginalMessageSnapshot(row.id, row.conversation_id, row.role, message_text(row), row.created_at)
            async for batch in rows.partitions()
            for row in batch
        ]
    finally:
        await rows.close()


async def review_messages(
    db: AsyncSession,
    user_id: int,
    preset_id: str,
    *,
    session_id: int | None = None,
    through_message_id: int | None = None,
    new_only: bool = False,
    query: str | None = None,
    limit: int,
) -> list[OriginalMessageSnapshot]:
    statement = _ORIGINALS.where(
        Conversation.user_id == user_id, Conversation.system_preset_id == preset_id, _reviewable_message()
    )
    if session_id is not None:
        statement = statement.where(Conversation.id == session_id)
    if through_message_id is not None:
        statement = statement.where(Message.id <= through_message_id)
    if new_only:
        statement = statement.where(Message.id > Conversation.memory_reviewed_message_id)
    if query:
        statement = statement.where(message_contains_text(query))
    return await _originals(db, statement.order_by(Message.id.asc() if new_only else Message.id.desc()).limit(limit))


async def original_user_messages(
    db: AsyncSession, user_id: int, preset_id: str, message_ids: Collection[int]
) -> dict[int, OriginalMessageSnapshot]:
    rows = await _originals(
        db,
        _ORIGINALS.where(
            id_in(Message.id, message_ids),
            Message.role == "user",
            Message.subtype.is_(None),
            Conversation.user_id == user_id,
            Conversation.system_preset_id == preset_id,
            user_authored_conversation(),
            Message.id > Conversation.context_after_message_id,
        ),
    )
    return {row.id: row for row in rows}


async def source_conversation_exists(db: AsyncSession, user_id: int, preset_id: str, session_id: int) -> bool:
    return (
        await db.scalar(
            select(Conversation.id).where(
                Conversation.id == session_id,
                Conversation.user_id == user_id,
                Conversation.system_preset_id == preset_id,
                Conversation.is_automation.is_(False),
            )
        )
        is not None
    )


async def latest_scope_message_id(db: AsyncSession, user_id: int, preset_id: str) -> int:
    return (
        await db.scalar(
            select(func.max(Message.id))
            .join(Conversation)
            .where(Conversation.user_id == user_id, Conversation.system_preset_id == preset_id)
        )
        or 0
    )


async def latest_user_message_id(db: AsyncSession, user_id: int) -> int:
    return (
        await db.scalar(
            select(func.max(Message.id))
            .join(Conversation)
            .where(Conversation.user_id == user_id, user_authored_conversation(), Message.role == "user")
        )
        or 0
    )


def companion_conversation_users(user_ids: Select[tuple[int]], preset_id: str) -> Select[tuple[int]]:
    return select(Conversation.user_id).where(
        Conversation.user_id.in_(user_ids), Conversation.system_preset_id == preset_id, user_authored_conversation()
    )


def _nightly_scope(user_id: int, preset_id: str) -> ColumnElement[bool]:
    return and_(
        Conversation.user_id == user_id,
        Conversation.system_preset_id == preset_id,
        Message.id > Conversation.context_after_message_id,
        user_authored_conversation(),
        Message.role.in_(("user", "assistant")),
        context_visible_subtype(),
        Message.tool_calls.is_(None),
    )


async def nightly_messages(
    db: AsyncSession, user_id: int, preset_id: str, start: datetime, end: datetime
) -> list[OriginalMessageSnapshot]:
    return await _originals(
        db,
        _ORIGINALS.where(
            _nightly_scope(user_id, preset_id), Message.created_at >= start, Message.created_at < end
        ).order_by(Message.created_at, Message.id),
    )


async def nightly_user_message_count(
    db: AsyncSession, user_id: int, preset_id: str, start: datetime, end: datetime
) -> int:
    return (
        await db.scalar(
            select(func.count())
            .select_from(Message)
            .join(Conversation)
            .where(
                _nightly_scope(user_id, preset_id),
                Message.role == "user",
                Message.created_at >= start,
                Message.created_at < end,
            )
        )
        or 0
    )


async def advance_memory_review_cursors(
    db: AsyncSession, user_id: int, preset_id: str, cursors: dict[int, int]
) -> None:
    """同域已完成批次的水位一次更新，调用方拥有审阅事务。"""
    if not cursors:
        return
    progress = id_value_pairs(cursors.items())
    await db.execute(
        Conversation.__table__.update()
        .where(
            Conversation.user_id == user_id,
            Conversation.system_preset_id == preset_id,
            Conversation.id == progress.c.id,
        )
        .values(memory_reviewed_message_id=func.greatest(Conversation.memory_reviewed_message_id, progress.c.value))
    )
