"""把晚到的媒体结算到引用原请求的一条消息，重复通知从原回复回源。"""

import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from infrastructure.async_io import KeyedLocks
from infrastructure.database import SESSION_LOCAL
from infrastructure.text import resolve_language
from runtime.events.emit import emit_ws_event
from runtime.events.queries import processing_event
from runtime.turn_ownership import conversation_lock
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from features.configuration.settings.values import load_user_settings
from features.conversation.asset_bindings import flush_conversation
from features.conversation.formatting import message_text
from features.conversation.models import Message
from features.conversation.quote_contracts import QuoteTarget
from features.conversation.replies import CompanionReply, MediaBubble, TextBubble
from features.media.queries import source_media_jobs

_locks = KeyedLocks[tuple[int, int]]()


@dataclass
class _Delivery:
    source: Message
    arrival: MediaBubble
    waiting: list[MediaBubble]
    inline: list[MediaBubble]
    previous: Message | None

    @property
    def needs_explanation(self) -> bool:
        return self.previous is None and all(b.status == "failed" for b in self.waiting)


async def _delivery(
    db: AsyncSession, user_id: int, message_id: int, source_id: int, media_id: str, *, lock: bool = False
) -> _Delivery | None:
    query = select(Message).where(Message.id == message_id, Message.user_id == user_id)
    origin = await db.scalar(query.with_for_update() if lock else query)
    if origin is None or origin.reply_json is None:
        return None
    source = await db.scalar(
        select(Message).where(
            Message.id == source_id,
            Message.conversation_id == origin.conversation_id,
            Message.role == "user",
            Message.user_id == user_id,
        )
    )
    if source is None:
        return None
    original = CompanionReply.from_saved_snapshot(origin.reply_json, origin.content or "")
    media = [b for b in original.bubbles if isinstance(b, MediaBubble)]
    waiting = [b for b in media if b.followup_source_id == source.id]
    arrival = next((b for b in waiting if b.media_id == media_id), None)
    if arrival is None:
        return None
    result = await db.scalar(
        select(Message).where(
            Message.media_followup_key == f"chat-media:{source.id}", Message.conversation_id == origin.conversation_id
        )
    )
    inline = [b for b in media if b.status == "ready" and b.followup_source_id is None]
    return _Delivery(source, arrival, waiting, inline, result)


async def publish_media_followup(
    event_id: int,
    user_id: int,
    message_id: int,
    source_id: int,
    media_id: str,
    explain: Callable[[int, str, list[str], list[str], str], Awaitable[str | None]],
) -> None:
    async with _locks[(user_id, source_id)]:
        failure_line = None
        fallback = None
        async with SESSION_LOCAL() as db:
            if not await processing_event(db, user_id, event_id):
                return
            group = await _delivery(db, user_id, message_id, source_id, media_id)
            if group is None or (group.arrival.status != "ready" and not group.needs_explanation):
                return
            conversation_id = group.source.conversation_id
            if group.needs_explanation:
                owned = await source_media_jobs(
                    db, user_id, conversation_id, source_id, {b.job_id for b in group.inline if b.job_id is not None}
                )
                delivered = [b.type for b in group.inline if b.job_id in owned]
                failed = [b.type for b in group.waiting]
                request = message_text(group.source)
                settings = await load_user_settings(db, user_id, {"language"})
                language = resolve_language(settings.get("language"))
                fallback = (
                    "等待中的作品未能送达。"
                    if language == "zh"
                    else "The outstanding attachments could not be delivered."
                )
        if fallback:
            failure_line = await explain(user_id, request, failed, delivered, language)
        async with conversation_lock(str(conversation_id)), SESSION_LOCAL() as db:
            if not await processing_event(db, user_id, event_id, lock=True):
                return
            group = await _delivery(db, user_id, message_id, source_id, media_id, lock=True)
            if group is None:
                return
            source, existing = group.source, group.previous
            target = QuoteTarget.message(source_id)
            reply = None
            if group.arrival.status == "ready":
                earlier = []
                if existing and existing.reply_json:
                    previous = CompanionReply.from_saved_snapshot(existing.reply_json, existing.content or "")
                    earlier = [b for b in previous.bubbles if isinstance(b, MediaBubble)]
                if any(b.media_id == media_id for b in earlier):
                    return
                ready = group.arrival.model_copy(update={"job_id": None, "followup_source_id": None})
                reply = CompanionReply(bubbles=[*earlier, ready], reply_to=target)
            elif not group.needs_explanation or fallback is None:
                return
            elif failure_line:
                reply = CompanionReply(bubbles=[TextBubble(type="text", text=failure_line)], reply_to=target)
            content = (
                json.dumps(
                    [b.model_dump(include={"type", "text", "media_id"}) for b in reply.bubbles], ensure_ascii=False
                )
                if reply
                else fallback
            )
            row = existing or Message(
                user_id=user_id, conversation_id=source.conversation_id, media_followup_key=f"chat-media:{source_id}"
            )
            if existing is not None:
                # 与原消息 ID 共用序列，旧设备水位与新到达的作品可以直接比较。
                row.inbox_position = await db.scalar(
                    select(func.nextval(func.pg_get_serial_sequence("messages", "id")))
                )
            row.role = "assistant" if reply else "system"
            row.content_type = "companion_reply" if reply else "text"
            row.content = content
            row.subtype = "status_proactive" if reply else "status_media_failed"
            row.inbox_delivery = True
            row.reply_to_json = target.model_dump(mode="json")
            row.reply_json = reply.model_dump(mode="json") if reply else None
            db.add(row)
            await flush_conversation(db)
            emit_ws_event(
                db,
                user_id=user_id,
                event_type="message.media_delivery",
                payload={
                    "session_id": str(source.conversation_id),
                    "message_id": str(row.id),
                    "inbox_position": str(row.inbox_position or row.id),
                },
            )
            emit_ws_event(
                db,
                user_id=user_id,
                event_type="session.list_changed",
                payload={"session_id": str(source.conversation_id)},
            )
            await db.commit()
