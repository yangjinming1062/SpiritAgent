"""按消息顺序重建历史，回填引用、视频进度和工具名称。"""

from typing import NamedTuple

from infrastructure.assets.asset_store import client_asset_url
from infrastructure.logger import get_logger
from infrastructure.models import id_in
from infrastructure.text import valid_identifier
from sqlalchemy import ColumnElement, Row, and_, case, column, func, or_, select, true
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from features.conversation.models import CALL_RECORD_SUBTYPE, PRIVATE_CHECKPOINT_SUBTYPE, Message
from features.conversation.quote_contracts import QuoteTarget
from features.conversation.quotes import resolve_quotes
from features.conversation.replacement import replaceable_reply_expression
from features.conversation.replies import CompanionReply, MediaBubble
from features.conversation.reply_audio import client_reply_bubbles
from features.conversation.snapshots import stored_tool_calls
from features.media.queries import get_video_jobs

logger = get_logger(__name__)


def visible_in_history() -> ColumnElement[bool]:
    return and_(
        Message.call_record_id.is_(None),
        Message.subtype.is_distinct_from(PRIVATE_CHECKPOINT_SUBTYPE),
        or_(Message.subtype.is_distinct_from(CALL_RECORD_SUBTYPE), Message.call_duration_ms.is_not(None)),
    )


async def _fill_tool_names(db: AsyncSession, conv_id: int, results: dict[int, dict]) -> None:
    # 调用可能在页外，且供应商可在后续回合复用 call_id。只匹配结果之前最近的公开调用。
    target = aliased(Message)
    calls = case((func.jsonb_typeof(Message.tool_calls) == "array", Message.tool_calls))
    entries = func.jsonb_array_elements(calls).table_valued(column("value", JSONB))
    entry = entries.c.value
    stmt = (
        select(target.id, entry["name"])
        .select_from(Message)
        .join(entries, true())
        .join(target, entry["call_id"] == func.to_jsonb(target.tool_call_id))
        .where(
            Message.conversation_id == conv_id,
            Message.role == "assistant",
            Message.tool_calls.is_not(None),
            visible_in_history(),
            Message.id < target.id,
            target.conversation_id == conv_id,
            id_in(target.id, results.keys()),
        )
        .distinct(target.id)
        .order_by(target.id, Message.id.desc())
    )
    for message_id, name in await db.execute(stmt):
        if valid_identifier(name) and valid_identifier(results[message_id]["tool_call_id"]):
            results[message_id]["tool_name"] = name
        else:
            results[message_id]["tool_name"] = ""
            logger.warning("Invalid stored tool call for result", extra={"message_id": message_id})


def client_media_entries(media: list[dict[str, str]]) -> list[dict[str, str]]:
    """把媒体条目里的裸资产路径改写为客户端可鉴权加载的 /api/companion/asset/ URL；其余形态原样保留。"""
    return [
        {
            **entry,
            **{
                key: client_asset_url(entry[key])
                for key in ("url", "audio_url")
                if isinstance(entry.get(key), str) and entry[key]
            },
        }
        for entry in media
    ]


class _PendingVideo(NamedTuple):
    user_id: int
    message_id: int
    job_id: int
    media_id: str
    view: dict


async def build_session_messages(
    conv_id: int,
    db: AsyncSession,
    *,
    before_id: int | None = None,
    latest: int | None = None,
    only_ids: list[int] | None = None,
) -> list[dict]:
    stmt = select(
        Message.id,
        Message.user_id,
        Message.role,
        Message.content,
        Message.content_type,
        Message.subtype,
        Message.reply_to_json,
        Message.reply_json,
        Message.media_json,
        Message.reasoning_content,
        Message.tool_calls,
        Message.tool_call_id,
        Message.call_duration_ms,
        Message.created_at,
        Message.inbox_delivery,
        Message.inbox_position,
        Message.media_followup_key,
        replaceable_reply_expression(conv_id).label("replaceable_id"),
    ).where(Message.conversation_id == conv_id, visible_in_history())
    if before_id is not None:
        stmt = stmt.where(Message.id < before_id)
    if only_ids is not None:
        stmt = stmt.where(id_in(Message.id, only_ids))
    stmt = stmt.order_by(Message.id.desc()).limit(latest) if latest is not None else stmt.order_by(Message.id)
    # 每批校验并转换为交付格式，只保留需要回填的引用和队列信息。
    targets: list[tuple[dict, QuoteTarget]] = []
    pending: list[_PendingVideo] = []
    batch_size = 768
    if (latest is not None and latest <= batch_size) or (only_ids is not None and len(only_ids) <= batch_size):
        result = [_history_item(msg, targets, pending) for msg in await db.execute(stmt)]
    else:
        result = []
        rows = await db.stream(stmt.execution_options(yield_per=batch_size))
        try:
            async for batch in rows.partitions():
                result.extend(_history_item(msg, targets, pending) for msg in batch)
        finally:
            await rows.close()
    if latest is not None:
        result.reverse()

    if targets:
        quotes = await resolve_quotes(db, conv_id, (target for _, target in targets), thumbnails=True)
        for item, target in targets:
            item["reply_to"] = quotes[target].preview.model_dump(mode="json")
    if pending:
        jobs = await get_video_jobs(db, pending[0].user_id, {video.job_id for video in pending})
        for video in pending:
            job = jobs.get(video.job_id)
            if (
                job is not None
                and job.session_id == str(conv_id)
                and job.reply_message_id == video.message_id
                and job.media_id == video.media_id
                and job.cleanup_requested_at is None
                and job.video_queue is not None
            ):
                video.view["video_queue"] = job.video_queue.model_dump(mode="json")

    names: dict[str, str] = {}
    unresolved: dict[int, dict] = {}
    for item in result:
        if item["role"] == "assistant" and "tool_calls" in item:
            names.update((call["call_id"], call["name"]) for call in item["tool_calls"])
        if item["role"] == "tool" and "tool_call_id" in item:
            item["tool_name"] = names.get(item["tool_call_id"], "")
            if only_ids is not None or (not item["tool_name"] and len(result) == latest):
                unresolved[item["id"]] = item
    if unresolved:
        await _fill_tool_names(db, conv_id, unresolved)
    return result


def _history_item(msg: Row, targets: list[tuple[dict, QuoteTarget]], pending: list[_PendingVideo]) -> dict:
    item: dict = {"role": msg.role, "content": msg.content, "content_type": msg.content_type}
    if msg.inbox_delivery and msg.media_followup_key:
        item["inbox_position"] = msg.inbox_position or msg.id
    if msg.reply_to_json and msg.role != "tool":
        targets.append((item, QuoteTarget.model_validate(msg.reply_to_json)))
    if msg.subtype:
        item["subtype"] = msg.subtype
    if msg.call_duration_ms is not None:
        item["call_duration_ms"] = msg.call_duration_ms
    if isinstance(msg.media_json, list) and msg.media_json:
        item["media"] = client_media_entries([e for e in msg.media_json if isinstance(e, dict)])
    if msg.reply_json:
        reply = CompanionReply.from_saved_snapshot(msg.reply_json, msg.content or "")
        bubbles = client_reply_bubbles(reply)
        for bubble, client_bubble in zip(reply.bubbles, bubbles, strict=True):
            if (
                isinstance(bubble, MediaBubble)
                and bubble.type == "video"
                and bubble.status == "pending"
                and bubble.job_id is not None
            ):
                pending.append(_PendingVideo(msg.user_id, msg.id, bubble.job_id, bubble.media_id, client_bubble))
        item["bubbles"] = bubbles
    if msg.reasoning_content:
        item["reasoning"] = msg.reasoning_content
    item["id"] = msg.id
    if msg.role == "assistant" and msg.tool_calls is None:
        item["can_replace_reply"] = msg.id == msg.replaceable_id
    if msg.created_at is not None:
        item["timestamp"] = int(msg.created_at.timestamp() * 1000)

    if msg.tool_calls and (calls := stored_tool_calls(msg.id, msg.tool_calls)):
        item["tool_calls"] = calls

    if msg.tool_call_id:
        item["tool_call_id"] = msg.tool_call_id
    return item
