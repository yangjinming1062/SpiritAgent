"""用户主动更换最新终端回答；原输入与已执行工具保持同一回合。"""

from dataclasses import dataclass

from sqlalchemy import Row, and_, case, func, or_, select, true
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased
from sqlalchemy.sql.selectable import ScalarSelect, Subquery

from features.conversation.context_window import checkpoint_query
from features.conversation.formatting import message_text
from features.conversation.main_conversation import SPECIAL_KIND, STANDARD_KIND
from features.conversation.models import Conversation, Message, parse_session_id
from features.conversation.snapshots import MessageSnapshot
from features.conversation.turn_access import message_snapshot


class ReplyReplacementNotAllowedError(ValueError):
    pass


@dataclass(frozen=True)
class ReplyReplacement:
    source_message_id: int
    text: str
    previous: MessageSnapshot


_LATEST_REQUIRED = "只能更换最新一轮的完整回答，请刷新后重试"


def _replacement_pair(conv_id: int | None) -> Subquery:
    """先取末轮再校验，避免跳过后续消息。列表和替换共用此查询。"""
    ordinary = and_(Message.subtype.is_(None), Message.call_record_id.is_(None))
    terminal = and_(
        ordinary,
        Message.role == "assistant",
        Message.tool_calls.is_(None),
        or_(Message.content != "", Message.media_json != [], Message.reply_json != {}),
    )
    latest = (
        select(Message.id, terminal.label("complete"))
        .where(Message.conversation_id == Conversation.id, Message.role.in_(("user", "assistant")))
        .order_by(Message.id.desc())
        .limit(1)
        .correlate(Conversation)
        .lateral()
    )
    source = (
        select(Message.id, ordinary.label("usable"))
        .where(Message.conversation_id == Conversation.id, Message.role == "user")
        .order_by(Message.id.desc())
        .limit(1)
        .correlate(Conversation)
        .lateral()
    )
    checkpoint = checkpoint_query(Conversation.id, Conversation.context_after_message_id).lateral()
    error = case(
        (latest.c.complete.is_not(True), _LATEST_REQUIRED),
        (or_(source.c.usable.is_not(True), source.c.id >= latest.c.id), "没有可复用的用户消息"),
        (and_(checkpoint.c.checkpoint_id.is_not(None), checkpoint.c.boundary_id.is_(None)), "会话摘要缺少有效的原消息"),
        (
            source.c.id <= func.greatest(Conversation.context_after_message_id, checkpoint.c.boundary_id),
            "该回合已不在当前上下文中，无法更换回答",
        ),
    )
    return (
        select(
            Conversation.user_id, latest.c.id.label("reply_id"), source.c.id.label("source_id"), error.label("error")
        )
        .select_from(Conversation)
        .outerjoin(latest, true())
        .outerjoin(source, true())
        .outerjoin(checkpoint, true())
        .where(
            Conversation.id == conv_id,
            Conversation.is_automation.is_(False),
            Conversation.parent_id.is_(None),
            Conversation.kind.in_((STANDARD_KIND, SPECIAL_KIND)),
        )
        .subquery()
    )


def replaceable_reply_expression(conv_id: int) -> ScalarSelect[int]:
    pair = _replacement_pair(conv_id)
    return select(pair.c.reply_id).where(pair.c.error.is_(None)).scalar_subquery()


def _require_source(row: Row | None, message_id: int) -> int:
    if row is None:
        raise ReplyReplacementNotAllowedError("当前会话不支持换一个回答")
    if row.reply_id != message_id:
        raise ReplyReplacementNotAllowedError(_LATEST_REQUIRED)
    if row.error:
        raise ReplyReplacementNotAllowedError(row.error)
    return row.source_id


async def replacement_source_id(db: AsyncSession, user_id: int, session_id: str, message_id: int) -> int:
    pair = _replacement_pair(parse_session_id(session_id))
    row = (await db.execute(select(pair).where(pair.c.user_id == user_id))).one_or_none()
    return _require_source(row, message_id)


async def reply_replacement_target(
    db: AsyncSession, user_id: int, session_id: str, message_id: int
) -> ReplyReplacement:
    pair = _replacement_pair(parse_session_id(session_id))
    source = aliased(Message)
    query = (
        select(pair, source.content, source.content_type, source.reply_json, Message)
        .outerjoin(source, source.id == pair.c.source_id)
        .outerjoin(Message, Message.id == pair.c.reply_id)
        .where(pair.c.user_id == user_id)
    )
    row = (await db.execute(query)).one_or_none()
    source_id = _require_source(row, message_id)
    return ReplyReplacement(source_id, message_text(row), message_snapshot(row.Message))
