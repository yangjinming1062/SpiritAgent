"""复制可派生历史与摘要边界；资产复制和客户端挂载由调用方完成。"""

from dataclasses import dataclass

from infrastructure.assets.write_protection import user_asset_lock
from sqlalchemy import exists, select
from sqlalchemy.ext.asyncio import AsyncSession

from features.conversation.asset_bindings import commit_conversation, flush_conversation
from features.conversation.context_window import CHECKPOINT_SUBTYPES
from features.conversation.main_conversation import STANDARD_KIND, UI_ONLY_SUBTYPES
from features.conversation.memory_scope import conversation_memory_scope
from features.conversation.models import CALL_RECORD_SUBTYPE, PRIVATE_CHECKPOINT_SUBTYPE, Conversation, Message
from features.conversation.replies import CompanionReply, MediaBubble


class ForkNotAllowedError(Exception):
    """任务会话不可派生。"""


class SourceNotFoundError(Exception):
    """源会话不存在 / 不属于该用户 / 源消息不在源会话内。"""


@dataclass(frozen=True)
class ForkResult:
    session_id: str
    message_count: int


async def _fork_conversation_from_message(
    db: AsyncSession, user_id: int, source_session_id: str, source_message_id: int
) -> ForkResult:
    src = await Conversation.by_session_id(db, source_session_id, user_id=user_id)
    if src is None:
        raise SourceNotFoundError(f"源会话不存在或不属于当前用户: {source_session_id!r}")

    conversation_memory_scope(src, user_id)

    if src.is_automation:
        raise ForkNotAllowedError("任务会话不可派生")

    src_msg = (
        await db.execute(
            select(Message.id, Message.subtype, Message.call_record_id).where(
                Message.id == source_message_id, Message.conversation_id == src.id
            )
        )
    ).first()
    if (
        src_msg is None
        or src_msg.call_record_id is not None
        or src_msg.subtype in {CALL_RECORD_SUBTYPE, PRIVATE_CHECKPOINT_SUBTYPE}
    ):
        raise SourceNotFoundError(f"源消息不在会话内: message_id={source_message_id} session_id={source_session_id!r}")

    if await db.scalar(
        select(
            exists().where(
                Message.conversation_id == src.id,
                Message.call_record_id <= source_message_id,
                Message.id > source_message_id,
            )
        )
    ):
        raise ForkNotAllowedError("请选择通话结束之后的消息派生")

    # 通话记录虽不进模型上下文，仍随已经完成的通话整组复制。
    rows = (
        (
            await db.execute(
                select(Message)
                .where(
                    Message.conversation_id == src.id,
                    Message.id <= source_message_id,
                    Message.id > src.context_after_message_id,
                    Message.subtype.is_(None) | Message.subtype.notin_(tuple(UI_ONLY_SUBTYPES - {CALL_RECORD_SUBTYPE})),
                )
                .order_by(Message.id)
            )
        )
        .scalars()
        .all()
    )

    if not rows:
        # 源消息自身是界面专用行时防御性兜底，正常路径不会到这里
        raise SourceNotFoundError(
            f"无可派生的消息：会话 {source_session_id!r} 在 message_id={source_message_id} 之前没有可复制行"
        )

    # 继承 settings_json 让 runtime 启动即处于暖态；派生会话是独立的顶层会话，只记录来源。
    new_conv = Conversation(
        user_id=user_id,
        forked_from_id=src.id,
        kind=STANDARD_KIND,
        title=f"{(src.title or '新对话')} — 副本",
        settings_json=src.settings_json,
        system_preset_id=src.system_preset_id,
        is_automation=src.is_automation,
        is_deletable=True,
        is_renamable=True,
    )
    db.add(new_conv)
    await flush_conversation(db)

    # 副本不累计原生成 Token；tool_calls / media_json / content_type 原样复制以保证工具调用链自洽。
    copies: dict[int, Message] = {}
    for row in rows:
        copied_reply = row.reply_json
        if copied_reply:
            reply = CompanionReply.from_saved_snapshot(copied_reply, row.content or "")
            for bubble in reply.bubbles:
                if isinstance(bubble, MediaBubble):
                    bubble.job_id = None
                    if bubble.status in {"pending", "result_unknown"}:
                        bubble.status, bubble.url, bubble.error = "failed", None, "生成任务属于原会话"
            copied_reply = reply.model_dump(mode="json")
        copy = Message(
            life_excerpt_id=row.life_excerpt_id,
            user_id=user_id,
            conversation_id=new_conv.id,
            role=row.role,
            subtype=row.subtype,
            content=row.content,
            tool_calls=row.tool_calls,
            tool_call_id=row.tool_call_id,
            prompt_tokens=0,
            completion_tokens=0,
            turn_duration_ms=0,
            content_type=row.content_type,
            media_json=row.media_json,
            reasoning_content=row.reasoning_content,
            generation_origin_json=row.generation_origin_json,
            reply_json=copied_reply,
            created_at=row.created_at,
            call_last_seen_at=row.call_last_seen_at,
            call_duration_ms=row.call_duration_ms,
        )
        db.add(copy)
        copies[row.id] = copy
    await flush_conversation(db)
    followup_sources = {int(r.reply_to_json["message_id"]) for r in rows if r.media_followup_key and r.reply_to_json}
    for row in rows:
        copied = copies[row.id]
        if row.reply_to_json:
            source_target = copies.get(int(row.reply_to_json["message_id"]))
            copied.reply_to_json = (
                {**row.reply_to_json, "message_id": str(source_target.id)} if source_target else row.reply_to_json
            )
            if source_target and row.media_followup_key:
                copied.media_followup_key = f"chat-media:{source_target.id}"
        if copied.reply_json:
            snapshot = {
                **copied.reply_json,
                "reply_to": copied.reply_to_json,
                "bubbles": [dict(b) for b in copied.reply_json["bubbles"]],
            }
            for bubble in snapshot["bubbles"]:
                if source := bubble.get("followup_source_id"):
                    original_id = int(source)
                    bubble["followup_source_id"] = (
                        str(copies[original_id].id)
                        if original_id in followup_sources and original_id in copies
                        else None
                    )
            copied.reply_json = snapshot
        if row.call_record_id is not None:
            record = copies.get(row.call_record_id)
            if record is None:
                raise SourceNotFoundError("通话记录不在可派生历史中")
            copies[row.id].call_record_id = record.id
        if row.subtype in CHECKPOINT_SUBTYPES:
            boundary = copies.get(row.summary_through_message_id)
            if boundary is None:
                raise SourceNotFoundError("摘要覆盖边界不在可派生历史中")
            copies[row.id].summary_through_message_id = boundary.id

    await commit_conversation(db)

    return ForkResult(session_id=str(new_conv.id), message_count=len(rows))


async def fork_conversation_from_message(
    db: AsyncSession, user_id: int, source_session_id: str, source_message_id: int
) -> ForkResult:
    async with user_asset_lock(user_id):
        return await _fork_conversation_from_message(db, user_id, source_session_id, source_message_id)
