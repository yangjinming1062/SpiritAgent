"""Outbox 的引用与历史失效操作。"""

from collections.abc import Collection

from infrastructure.assets.references import asset_paths
from infrastructure.models import id_in, id_value_pairs, text_in
from sqlalchemy import ARRAY, ColumnElement, Text, and_, any_, case, delete, literal, or_, select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession

from .contracts import CHAT_MEDIA_FOLLOWUP
from .models import WSEvent


async def processing_event(db: AsyncSession, user_id: int, event_id: int, *, lock: bool = False) -> bool:
    """撤回会删除未完成的事件；业务最终写入与撤回按同一行串行。"""
    query = select(WSEvent.id).where(WSEvent.id == event_id, WSEvent.user_id == user_id, WSEvent.status == "PROCESSING")
    return await db.scalar(query.with_for_update() if lock else query) is not None


async def remove_events(db: AsyncSession, user_id: int, ids: Collection[int]) -> None:
    if not ids:
        return
    await db.execute(delete(WSEvent).where(WSEvent.user_id == user_id, id_in(WSEvent.id, ids)))


async def retire_visual_play_events(db: AsyncSession, user_id: int, visuals: Collection[tuple[int, int]]) -> None:
    if not visuals:
        return
    keys = id_value_pairs(visuals)
    await db.execute(
        delete(WSEvent).where(
            WSEvent.user_id == user_id,
            WSEvent.event_type == "companion.visual.play",
            tuple_(WSEvent.payload["visual_id"].astext, WSEvent.payload["visual_version"].astext).in_(
                select(keys.c.id.cast(Text), keys.c.value.cast(Text))
            ),
        )
    )


def may_reference_asset() -> ColumnElement[bool]:
    # 百分号和反斜线可能隐藏 URL 编码或嵌套 JSON 转义，仍交给完整解析。
    markers = literal(["%asset%", r"%\%%", r"%\\%"], ARRAY(Text))
    return WSEvent.payload.cast(Text).like(any_(markers))


async def invalidate_history_events(
    db: AsyncSession,
    user_id: int,
    message_ids: Collection[int],
    job_ids: Collection[str],
    session_ids: Collection[str],
    *,
    followup_sources: Collection[int] = (),
) -> set[str]:
    """删除所有失效通知，仅回传可能含资产的负载并提取本账户路径。"""
    if not message_ids and not job_ids and not session_ids and not followup_sources:
        return set()
    message_keys = [str(mid) for mid in message_ids]
    belongs = or_(
        text_in(WSEvent.payload["message_id"].astext, message_keys),
        text_in(WSEvent.payload["status_message_id"].astext, message_keys),
        and_(
            WSEvent.event_type == CHAT_MEDIA_FOLLOWUP,
            text_in(WSEvent.payload["source_id"].astext, [str(mid) for mid in followup_sources]),
        ),
        and_(WSEvent.event_type.startswith("video_gen."), text_in(WSEvent.payload["task_id"].astext, job_ids)),
        and_(
            text_in(WSEvent.payload["session_id"].astext, session_ids),
            WSEvent.event_type.in_(
                (
                    "message.voice",
                    "message.media",
                    "message.media_delivery",
                    CHAT_MEDIA_FOLLOWUP,
                    "companion.message",
                    "video_gen.completed",
                    "video_gen.failed",
                )
            ),
        ),
    )
    removed = (
        delete(WSEvent)
        .where(WSEvent.user_id == user_id, belongs)
        .returning(case((may_reference_asset(), WSEvent.payload)).label("payload"))
        .cte()
    )
    payloads = await db.scalars(select(removed.c.payload).where(removed.c.payload.is_not(None)))
    return asset_paths(payloads.all(), user_id)
