"""复制可派生历史与摘要边界；资产复制和客户端挂载由调用方完成。"""

import json

from infrastructure.models import id_in
from sqlalchemy import BigInteger, Row, Text, case, cast, exists, func, insert, literal, select
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.ext.asyncio import AsyncSession

from features.assets.references import message_asset_paths
from features.conversation.asset_bindings import bind_message_references, message_voice_references
from features.conversation.context_window import CHECKPOINT_SUBTYPES
from features.conversation.main_conversation import STANDARD_KIND, UI_ONLY_SUBTYPES
from features.conversation.memory_scope import conversation_memory_scope
from features.conversation.models import CALL_RECORD_SUBTYPE, PRIVATE_CHECKPOINT_SUBTYPE, Conversation, Message
from features.conversation.quote_contracts import QuoteTarget
from features.conversation.replies import CompanionReply, MediaBubble


class ForkNotAllowedError(Exception):
    """任务会话不可派生。"""


class SourceNotFoundError(Exception):
    """源会话不存在 / 不属于该用户 / 源消息不在源会话内。"""


async def fork_conversation_from_message(
    db: AsyncSession, user_id: int, source_session_id: str, source_message_id: int
) -> tuple[Conversation, int]:
    """调用方持有账户资产锁，完成附件交接后再提交。"""
    src = await Conversation.by_session_id(db, source_session_id, user_id=user_id)
    if src is None:
        raise SourceNotFoundError(f"源会话不存在或不属于当前用户: {source_session_id!r}")

    conversation_memory_scope(src, user_id)

    if src.is_automation:
        raise ForkNotAllowedError("任务会话不可派生")

    crosses_call = (
        exists()
        .where(
            Message.conversation_id == src.id,
            Message.call_record_id <= source_message_id,
            Message.id > source_message_id,
        )
        .correlate(None)
    )
    anchor = await db.scalar(
        select(crosses_call)
        .select_from(Message)
        .where(
            Message.id == source_message_id,
            Message.conversation_id == src.id,
            Message.call_record_id.is_(None),
            Message.subtype.is_distinct_from(CALL_RECORD_SUBTYPE),
            Message.subtype.is_distinct_from(PRIVATE_CHECKPOINT_SUBTYPE),
        )
    )
    if anchor is None:
        raise SourceNotFoundError(f"源消息不在会话内: message_id={source_message_id} session_id={source_session_id!r}")
    if anchor:
        raise ForkNotAllowedError("请选择通话结束之后的消息派生")

    # 一次分配副本 ID，跨批次引用也能在插入时直接改写，不依赖连续序号。
    source = (
        select(
            Message.id,
            func.nextval(select(func.pg_get_serial_sequence("messages", "id")).scalar_subquery()),
            case((Message.media_followup_key.is_not(None), Message.reply_to_json["message_id"].astext)),
        )
        .where(
            Message.conversation_id == src.id,
            Message.id <= source_message_id,
            Message.id > src.context_after_message_id,
            Message.subtype.is_(None) | Message.subtype.notin_(tuple(UI_ONLY_SUBTYPES - {CALL_RECORD_SUBTYPE})),
        )
        .order_by(Message.id)
        .with_for_update(read=True)
    )
    copies: dict[int, int] = {}
    followups: set[int] = set()
    allocated = await db.stream(source)
    try:
        async for old_id, new_id, followup in allocated:
            copies[old_id] = new_id
            if followup is not None:
                followups.add(int(followup))
    finally:
        await allocated.close()
    if not copies:
        raise SourceNotFoundError(
            f"无可派生的消息：会话 {source_session_id!r} 在 message_id={source_message_id} 之前没有可复制行"
        )

    new_conv = Conversation(
        user_id=user_id,
        forked_from_id=src.id,
        kind=STANDARD_KIND,
        title=f"{(src.title or '新对话')} — 副本",
        settings_json=src.settings_json,
        system_preset_id=src.system_preset_id,
    )
    db.add(new_conv)
    await db.flush()
    # 只取需要验证或重定向的字段，普通文本和推理原文由数据库直接复制。
    query = (
        select(
            Message.id,
            Message.role,
            Message.content_type,
            Message.subtype,
            case(((Message.role == "tool") | (Message.content_type != "text"), Message.content)).label("content"),
            Message.reply_to_json,
            Message.reply_json,
            Message.media_followup_key,
            Message.media_json,
            Message.tool_calls,
            Message.call_record_id,
            Message.summary_through_message_id,
        )
        .where(Message.conversation_id == src.id, id_in(Message.id, copies.keys()))
        .order_by(Message.id)
    )
    paths: dict[int, set[str]] = {}
    voices: dict[int, set[str]] = {}
    rows = await db.stream(query.execution_options(yield_per=1200))
    try:
        async for batch in rows.partitions():
            for row in batch:
                if found := message_asset_paths(row, user_id):
                    paths[copies[row.id]] = found
                if refs := message_voice_references(row.reply_json):
                    voices[copies[row.id]] = refs
            await _insert_batch(db, new_conv, batch, copies, followups)
    finally:
        await rows.close()
    await bind_message_references(db, user_id, paths, voices)
    return new_conv, len(copies)


_COPY_FIELDS = (
    "role",
    "subtype",
    "content",
    "content_type",
    "tool_calls",
    "tool_call_id",
    "media_json",
    "reasoning_content",
    "generation_origin_json",
    "life_excerpt_id",
    "call_last_seen_at",
    "call_duration_ms",
    "created_at",
)


def _remap(
    row: Row, copies: dict[int, int], followups: set[int]
) -> tuple[int, int, str | None, str | None, str | None, int | None, int | None]:
    quote = row.reply_to_json
    followup_key = None
    if quote and (target := copies.get(int(quote["message_id"]))) is not None:
        quote = {**quote, "message_id": str(target)}
        if row.media_followup_key:
            followup_key = f"chat-media:{target}"
    delivery = None
    if row.reply_json is not None:
        reply = CompanionReply.from_saved_snapshot(row.reply_json, row.content or "")
        for bubble in reply.bubbles:
            if isinstance(bubble, MediaBubble):
                bubble.job_id = None
                if bubble.status in {"pending", "result_unknown"}:
                    bubble.status, bubble.url, bubble.error = "failed", None, "生成任务属于原会话"
                if original := bubble.followup_source_id:
                    bubble.followup_source_id = copies.get(original) if original in followups else None
        reply.reply_to = QuoteTarget.model_validate(quote) if quote else None
        delivery = reply.model_dump_json()
    if row.call_record_id is not None and row.call_record_id not in copies:
        raise SourceNotFoundError("通话记录不在可派生历史中")
    boundary = None
    if row.subtype in CHECKPOINT_SUBTYPES:
        if row.summary_through_message_id not in copies:
            raise SourceNotFoundError("摘要覆盖边界不在可派生历史中")
        boundary = copies[row.summary_through_message_id]
    return (
        row.id,
        copies[row.id],
        json.dumps(quote, ensure_ascii=False) if quote else None,
        delivery,
        followup_key,
        copies[row.call_record_id] if row.call_record_id is not None else None,
        boundary,
    )


async def _insert_batch(
    db: AsyncSession, target: Conversation, batch: list[Row], copies: dict[int, int], followups: set[int]
) -> None:
    old, new, quotes, replies, keys, calls, summaries = zip(
        *(_remap(row, copies, followups) for row in batch), strict=True
    )
    mapped = (
        func.unnest(
            literal(old, ARRAY(BigInteger)),
            literal(new, ARRAY(BigInteger)),
            literal(quotes, ARRAY(Text)),
            literal(replies, ARRAY(Text)),
            literal(keys, ARRAY(Text)),
            literal(calls, ARRAY(BigInteger)),
            literal(summaries, ARRAY(BigInteger)),
        )
        .table_valued("old", "new", "quote", "reply", "key", "call_id", "summary")
        .render_derived()
    )
    fields = mapped.c
    table = Message.__table__
    # Token、耗时和收件箱状态使用新消息默认值。
    values = (
        select(
            fields.new,
            table.c.user_id,
            literal(target.id),
            cast(fields.quote, JSONB),
            cast(fields.reply, JSONB),
            fields.key,
            fields.call_id,
            fields.summary,
            *(table.c[name] for name in _COPY_FIELDS),
        )
        .select_from(table.join(mapped, table.c.id == fields.old))
        .where(
            table.c.user_id == target.user_id,
            table.c.conversation_id == target.forked_from_id,
        )
    )
    result = await db.execute(
        insert(table).from_select(
            [
                "id",
                "user_id",
                "conversation_id",
                "reply_to_json",
                "reply_json",
                "media_followup_key",
                "call_record_id",
                "summary_through_message_id",
                *_COPY_FIELDS,
            ],
            values,
            include_defaults=False,
        )
    )
    if result.rowcount != len(batch):
        raise SourceNotFoundError("派生期间源消息发生变化")
