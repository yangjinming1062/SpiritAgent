"""聊天回合、委派和标题生成使用的会话数据入口。"""

from dataclasses import fields

from infrastructure.api_ids import parse_resource_id
from infrastructure.database import SESSION_LOCAL
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from features.conversation.main_conversation import get_or_create_main_conversation
from features.conversation.memory_scope import conversation_memory_scope
from features.conversation.models import Conversation, Message
from features.conversation.snapshots import ConversationSnapshot, MessageSnapshot


def conversation_snapshot(conv: Conversation) -> ConversationSnapshot:
    return ConversationSnapshot(**{field.name: getattr(conv, field.name) for field in fields(ConversationSnapshot)})


def message_snapshot(row: Message) -> MessageSnapshot:
    return MessageSnapshot(**{field.name: getattr(row, field.name) for field in fields(MessageSnapshot)})


async def turn_conversation(db: AsyncSession, session_id: str, user_id: int) -> ConversationSnapshot | None:
    row = await Conversation.by_session_id(db, session_id, user_id=user_id)
    return conversation_snapshot(row) if row is not None else None


async def ensure_main_conversation(db: AsyncSession, user_id: int, *, commit: bool = True) -> ConversationSnapshot:
    row = await get_or_create_main_conversation(db, user_id, commit=commit)
    return conversation_snapshot(row)


async def turn_message(db: AsyncSession, message_id: int) -> MessageSnapshot | None:
    row = await db.get(Message, message_id)
    return message_snapshot(row) if row is not None else None


async def conversation_topic_ids(db: AsyncSession, conv: ConversationSnapshot) -> tuple[int, ...]:
    """来源引用跨摘要保留，清空水位前的分享不再进入当前会话上下文。"""
    references = Message.reply_json["used_topic_ids"]
    used_topics = await db.scalars(
        select(references)
        .distinct()
        .where(
            Message.conversation_id == conv.id,
            Message.id > conv.context_after_message_id,
            Message.content_type == "companion_reply",
            references != [],
        )
    )
    # reply_json 的 ResourceId 是字符串，查询 BIGINT 前转回整数。
    return tuple(sorted({parse_resource_id(topic_id) for topic_ids in used_topics for topic_id in topic_ids}))


async def create_delegated_conversation(user_id: int, parent_id: int | None) -> str | None:
    async with SESSION_LOCAL() as db:
        parent = await db.get(Conversation, parent_id) if parent_id else None
        if parent is None:
            return None
        conversation_memory_scope(parent, user_id)
        conv = Conversation(
            user_id=user_id,
            parent_id=parent_id,
            title="Subagent Task",
            system_preset_id=parent.system_preset_id,
            is_automation=parent.is_automation,
        )
        db.add(conv)
        await db.commit()
        return str(conv.id)
