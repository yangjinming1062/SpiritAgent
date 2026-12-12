from sqlalchemy import and_, select
from sqlalchemy.ext.asyncio import AsyncSession

from features.conversation.main_conversation import SPECIAL_KIND, STANDARD_KIND
from features.conversation.models import Conversation, Message, parse_session_id


async def find_user_message(
    db: AsyncSession, user_id: int, session_id: str, source_message_id: int, *, latest_only: bool = False
) -> tuple[Conversation | None, Message | None]:
    """编辑允许任意有效用户行；重试必须是最后一条用户行，不能跳过通话或特殊消息。"""
    conv_id = parse_session_id(session_id)
    if conv_id is None:
        return None, None
    target = and_(
        Message.conversation_id == Conversation.id,
        Message.id == source_message_id,
        Message.role == "user",
        Message.subtype.is_(None),
        Message.call_record_id.is_(None),
        Message.id > Conversation.context_after_message_id,
    )
    if latest_only:
        latest = (
            select(Message.id)
            .where(Message.conversation_id == conv_id, Message.role == "user")
            .order_by(Message.id.desc())
            .limit(1)
            .correlate(None)
        )
        target &= Message.id == latest.scalar_subquery()
    row = (
        await db.execute(
            select(Conversation, Message)
            .outerjoin(Message, target)
            .where(
                Conversation.id == conv_id,
                Conversation.user_id == user_id,
                Conversation.is_automation.is_(False),
                Conversation.kind.in_((STANDARD_KIND, SPECIAL_KIND)),
            )
        )
    ).one_or_none()
    return (row[0], row[1]) if row else (None, None)
