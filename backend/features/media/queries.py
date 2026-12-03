"""制作任务查询、消息绑定及失效操作；事务归调用方。"""

from collections.abc import Collection

from infrastructure.request_errors import RequestError
from infrastructure.text import utc_now
from runtime.events.emit import emit_ws_event
from sqlalchemy import or_, select, union_all
from sqlalchemy.ext.asyncio import AsyncSession

from .chain import MediaChainState, video_failure_message
from .contracts import ReleasedVideoJobs, VideoJobAssetReferences, VideoJobSnapshot
from .identity_contracts import VisualIdentitySnapshot
from .models import ImageGenJob, VideoGenJob
from .reference_reader import visual_identity_is_current
from .review_contracts import MediaSelection, VisualReview
from .video_queue.contracts import VideoQueueInfo
from .video_queue.service import video_attempt_queue_info


async def source_media_jobs(
    db: AsyncSession, user_id: int, conversation_id: int, source_id: int, job_ids: Collection[int]
) -> set[int]:
    """同一回复可回答多个用户输入，作品按制作任务绑定的原请求区分。"""
    if not job_ids:
        return set()
    queries = [
        select(model.id).where(
            model.owner_id == user_id,
            model.conversation_id == conversation_id,
            model.source_message_id == source_id,
            model.id.in_(job_ids),
        )
        for model in (ImageGenJob, VideoGenJob)
    ]
    return set(await db.scalars(union_all(*queries)))


def video_job_snapshot(row: VideoGenJob, queue_info: VideoQueueInfo | None = None) -> VideoJobSnapshot:
    return VideoJobSnapshot(
        id=row.id,
        user_id=row.user_id,
        revision=row.revision,
        session_id=str(row.conversation_id) if row.conversation_id is not None else None,
        source_message_id=row.source_message_id,
        request_scope=row.params_json.get("request_scope"),
        structured_reply=row.structured_reply,
        media_id=row.media_id,
        reply_message_id=row.reply_message_id,
        status={"queued": "retry_pending", "unknown": "result_unknown", "cancelled": "discarded"}.get(
            row.state, row.stage if row.state in {"running", "paused"} else row.state
        ),
        video_url=row.video_url,
        error_reason=row.error_reason,
        error_message=row.error,
        cleanup_requested_at=row.cleanup_requested_at,
        receive_only=(row.checkpoint or {}).get("receive_only", False),
        selection=MediaSelection.model_validate(row.selection_json) if row.selection_json else None,
        review=VisualReview.model_validate(row.review_result_json) if row.review_result_json else None,
        video_queue=queue_info if row.state not in ("succeeded", "failed", "cancelled") else None,
    )


async def get_job(db: AsyncSession, job_id: int, user_id: int) -> VideoJobSnapshot | None:
    row = await db.scalar(select(VideoGenJob).where(VideoGenJob.id == job_id, VideoGenJob.user_id == user_id))
    return await video_job_snapshot_async(db, row) if row is not None else None


async def conversation_video_job(db: AsyncSession, user_id: int, job_id: int) -> VideoGenJob | None:
    return await db.scalar(
        select(VideoGenJob).where(
            VideoGenJob.id == job_id,
            VideoGenJob.user_id == user_id,
            VideoGenJob.conversation_id.is_not(None),
        )
    )


async def chat_video_by_media_id(
    db: AsyncSession, user_id: int, session_id: str, request_scope: str, media_id: str
) -> VideoJobSnapshot | None:
    row = await db.scalar(select(VideoGenJob).where(VideoGenJob.owner_id == user_id, VideoGenJob.media_id == media_id))
    if row is None:
        return None
    if (
        row.conversation_id != int(session_id)
        or row.params_json["request_scope"] != request_scope
        or row.cleanup_requested_at is not None
    ):
        raise RequestError(409, "原视频任务已不可用")
    return await video_job_snapshot_async(db, row)


async def get_video_jobs(db: AsyncSession, user_id: int, job_ids: Collection[int]) -> dict[int, VideoJobSnapshot]:
    if not job_ids:
        return {}
    rows = await db.scalars(select(VideoGenJob).where(VideoGenJob.id.in_(job_ids), VideoGenJob.user_id == user_id))
    snapshots = await _video_job_snapshots(db, list(rows))
    return {snapshot.id: snapshot for snapshot in snapshots}


async def _video_job_snapshots(db: AsyncSession, rows: Collection[VideoGenJob]) -> tuple[VideoJobSnapshot, ...]:
    requests = {
        row.id: MediaChainState.model_validate(row.checkpoint or {}).active_queue_request
        for row in rows
        if row.state not in {"succeeded", "failed", "cancelled"}
    }
    info = await video_attempt_queue_info(db, {request for request in requests.values() if request})
    return tuple(video_job_snapshot(row, info.get(requests.get(row.id))) for row in rows)


async def video_job_snapshot_async(db: AsyncSession, row: VideoGenJob) -> VideoJobSnapshot:
    return (await _video_job_snapshots(db, (row,)))[0]


async def pending_conversation_video_jobs(
    db: AsyncSession, user_id: int, session_id: str, request_scope: str | None = None
) -> tuple[VideoJobSnapshot, ...]:
    statement = select(VideoGenJob).where(
        VideoGenJob.user_id == user_id,
        VideoGenJob.conversation_id == int(session_id),
        VideoGenJob.cleanup_requested_at.is_(None),
    )
    if request_scope is not None:
        statement = statement.where(VideoGenJob.params_json["request_scope"].astext == request_scope)
    else:
        statement = statement.where(~VideoGenJob.state.in_(("succeeded", "failed", "unknown", "cancelled")))
    return await _video_job_snapshots(db, list(await db.scalars(statement.order_by(VideoGenJob.id))))


def reject_video_delivery(row: VideoGenJob, reason: str, decision: MediaSelection | None = None) -> None:
    row.state, row.stage, row.error_reason, row.error = "failed", "failed", reason, video_failure_message(reason)
    chain = MediaChainState.model_validate(row.checkpoint or {})
    chain.selections[0] = decision or MediaSelection(mode="not_delivered", reason=row.error)
    row.selection_json = chain.selections[0].model_dump(mode="json")
    chain.finish()
    row.checkpoint = chain.model_dump(mode="json")
    row.video_url = row.candidate_video_url = None
    row.review_result_json = {}


async def bind_video_reply(
    db: AsyncSession, *, user_id: int, session_id: str, job_id: int, media_id: str, message_id: int
) -> VideoJobSnapshot:
    row = await db.scalar(select(VideoGenJob).where(VideoGenJob.id == job_id).with_for_update())
    if row is None or row.user_id != user_id or row.conversation_id != int(session_id) or row.media_id != media_id:
        raise ValueError("Video task does not belong to this reply")
    if row.reply_message_id not in (None, message_id) and row.state not in ("succeeded", "failed", "unknown"):
        raise ValueError("Pending video already belongs to another reply")
    frozen_identity = row.params_json.get("identity_snapshot")
    if (
        row.reply_message_id is None
        and row.state not in {"failed", "cancelled", "unknown"}
        and frozen_identity
        and not await visual_identity_is_current(db, user_id, VisualIdentitySnapshot.model_validate(frozen_identity))
    ):
        reject_video_delivery(row, "identity_changed")
    if row.reply_message_id is None and row.structured_reply:
        row.reply_message_id = message_id
    emit_ws_event(db, user_id=user_id, event_type="media.review.updated", payload={"job_id": str(job_id)})
    await db.flush()
    return await video_job_snapshot_async(db, row)


async def transfer_reply_videos(
    db: AsyncSession, *, user_id: int, session_id: str, from_message_id: int, to_message_id: int
) -> tuple[VideoJobSnapshot, ...]:
    """替换回答时先锁视频再锁消息；交接与消息替换由调用方同事务提交。"""
    rows = await db.scalars(
        select(VideoGenJob)
        .where(VideoGenJob.reply_message_id == from_message_id)
        .order_by(VideoGenJob.id)
        .with_for_update()
    )
    transferred = []
    for row in rows:
        if row.user_id != user_id or row.conversation_id != int(session_id) or not row.structured_reply:
            raise ValueError("Video task does not belong to this reply")
        row.reply_message_id = to_message_id
        await db.flush()
        transferred.append(row)
    return await _video_job_snapshots(db, transferred)


def _asset_references(row: VideoGenJob) -> VideoJobAssetReferences:
    return VideoJobAssetReferences(
        video_url=row.video_url,
        candidate_video_url=row.candidate_video_url,
        params_json=row.params_json,
        generation_state_json=row.checkpoint or {},
    )


async def invalidate_conversation_video_jobs(
    db: AsyncSession, user_id: int, message_ids: Collection[int], session_ids: Collection[str] = ()
) -> ReleasedVideoJobs:
    """源用户消息先由会话所有者加锁；视频行依 ID 锁定，与终态交付保持相同顺序。"""
    ownership = or_(VideoGenJob.source_message_id.in_(message_ids), VideoGenJob.reply_message_id.in_(message_ids))
    if session_ids:
        ownership = or_(ownership, VideoGenJob.conversation_id.in_([int(value) for value in session_ids]))
    rows = list(
        await db.scalars(
            select(VideoGenJob)
            .where(VideoGenJob.user_id == user_id, ownership)
            .order_by(VideoGenJob.id)
            .with_for_update()
        )
    )
    for row in rows:
        row.cleanup_requested_at = utc_now()
        row.cleanup_pending = True
    return ReleasedVideoJobs(
        job_ids=frozenset(row.id for row in rows), references=tuple(_asset_references(row) for row in rows)
    )
