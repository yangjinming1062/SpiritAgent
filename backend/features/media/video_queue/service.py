"""按供应商与实际凭据串行受理远端视频，业务消费不占名额。"""

import asyncio
import logging
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Collection
from dataclasses import replace
from datetime import datetime, timedelta
from functools import partial
from uuid import uuid4

from infrastructure.ai.error_classifier import ClassifiedError, FailoverReason, LLMRuntimeError, classify_api_error
from infrastructure.ai.llm_client import build_provider, resolve_video_poll_config
from infrastructure.ai.llm_fallback import execute_with_fallback
from infrastructure.ai.providers.base import (
    ProviderConfig,
    VideoGenProvider,
    VideoGenRequest,
    VideoJobStatus,
)
from infrastructure.ai.providers.http import ProviderResultUnknownError
from infrastructure.assets.asset_store import build_data_uri, normalize_asset_reference, resolve_asset_reference
from infrastructure.assets.image_references import materialize_image_references, owned_image_path
from infrastructure.assets.paths import parse_companion_asset_path
from infrastructure.async_io import settle_task
from infrastructure.constants import VISUAL_REFERENCE_VIDEO_MAX_BYTES
from infrastructure.database import ENGINE, SESSION_LOCAL, transient_database_error
from infrastructure.hashing import sha256_hex
from infrastructure.logger import get_logger
from infrastructure.models import id_in, text_in
from infrastructure.redact import redact_sensitive_text
from infrastructure.text import utc_now, valid_identifier
from pydantic import TypeAdapter
from runtime.background import BackgroundTask, TaskScope
from runtime.paid_work import GenerationWorkPaused
from runtime.user_maintenance import is_user_in_maintenance
from sqlalchemy import ARRAY, ColumnElement, Text, and_, case, delete, func, literal, or_, select, text, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession
from sqlalchemy.orm import defer, load_only
from sqlalchemy.sql.dml import Update

from features.jobs.service import bind_job_assets, settled_job_ids
from features.media.chain import (
    VIDEO_SUBMISSION_UNCONFIRMED,
    FrozenMediaProvider,
    resolve_frozen_media_provider,
    video_failure_message,
    video_provider_failure_reason,
)
from features.media.video_polling import poll_video_task

from .contracts import VideoAttemptPending, VideoQueueInfo, VideoQueueOwner, VideoQueueStoppedError
from .models import MAX_PROVIDER_TASK_ID_LENGTH, ProviderAttempt, ProviderLane
from .ports import inspect_owner, wake_owner_work

logger = get_logger(__name__)
_ACTIVE = ("claimed", "submitting", "processing", "blocked")
_PENDING = ("queued", "rate_limited", "paused")
_TERMINAL = ("succeeded", "failed", "cancelled", "stopped")
_RECEIPT_WRITE_SECONDS = 15
_LEADER_PROBE_SECONDS = 5
_LEADER_RETRY_SECONDS = 2
_PROGRESS_CACHE_LIMIT = 4096
_REQUEST = TypeAdapter(VideoGenRequest)
_STATUS = TypeAdapter(VideoJobStatus)
_DISPATCHER = BackgroundTask("media.video_queue.dispatcher")
_WORK = TaskScope("media.video_queue.workers")
_CONFIGS: dict[str, ProviderConfig] = {}
_REPORTED_PROGRESS: OrderedDict[str, VideoQueueInfo | None] = OrderedDict()
_STOPPING = False
_LEADER: AsyncConnection | None = None
_LEADER_KEY = 0x564944454F515545


def _diagnostic(request_id: str, message: object) -> str | None:
    if message is None:
        return None
    message = str(message).replace("\x00", "�")
    config = _CONFIGS.get(request_id)
    if config is not None and config.api_key:
        message = message.replace(config.api_key, "***")
    return redact_sensitive_text(message)


def _owner(row: ProviderAttempt) -> VideoQueueOwner | None:
    if row.user_id is None or row.job_id is None:
        return None
    return VideoQueueOwner(kind=row.owner_kind, user_id=row.user_id, job_id=row.job_id, generation_id=row.generation_id)


async def _lane_id(config: ProviderConfig) -> int:
    async with SESSION_LOCAL() as db:
        await db.execute(
            insert(ProviderLane)
            .values(provider=config.provider_name, credential_fingerprint=sha256_hex(config.api_key))
            .on_conflict_do_nothing(constraint="uq_video_queue_credential")
        )
        lane_id = await db.scalar(
            select(ProviderLane.id).where(
                ProviderLane.provider == config.provider_name,
                ProviderLane.credential_fingerprint == sha256_hex(config.api_key),
            )
        )
        await db.commit()
    if lane_id is None:
        raise RuntimeError("Video queue lane was not created")
    return lane_id


async def _read(request_id: str) -> tuple[ProviderAttempt, ProviderLane]:
    async with SESSION_LOCAL() as db:
        pair = (
            await db.execute(
                select(ProviderAttempt, ProviderLane)
                .options(defer(ProviderAttempt.request_json, raiseload=True))
                .outerjoin(ProviderLane, ProviderLane.id == ProviderAttempt.lane_id)
                .where(ProviderAttempt.token == request_id)
            )
        ).one_or_none()
        if pair is None:
            raise VideoQueueStoppedError("视频制作任务已结束")
        row, lane = pair
        if lane is None:
            raise RuntimeError("Video queue lane is missing")
        return row, lane


async def _wake_terminal_owner(db: AsyncSession, row: ProviderAttempt) -> None:
    if row.state in _TERMINAL and (owner := _owner(row)) is not None:
        await wake_owner_work(db, owner)


async def _commit_transition(db: AsyncSession, row: ProviderAttempt) -> None:
    row.updated_at = utc_now()
    await _wake_terminal_owner(db, row)
    await db.commit()


async def _change(request_id: str, *, expected: tuple[str, ...] | None = None, **values: object) -> bool:
    async with SESSION_LOCAL() as db:
        row = await db.scalar(select(ProviderAttempt).where(ProviderAttempt.token == request_id).with_for_update())
        if row is None or (expected is not None and row.state not in expected):
            return False
        for key, value in values.items():
            setattr(row, key, value)
        await _commit_transition(db, row)
    return True


async def enqueue_video_attempt(
    owner: VideoQueueOwner,
    frozen: FrozenMediaProvider,
    attempt_index: int,
    request: VideoGenRequest,
) -> str:
    """同一尝试只登记一次，已登记的请求返回原尝试标识。"""
    existing = await find_video_attempt(owner, attempt_index, frozen)
    if existing is not None:
        return existing
    config = await resolve_frozen_media_provider(owner.user_id, "video_gen", frozen)
    if config is None:
        raise VideoQueueStoppedError("视频服务配置已变更，请重新发起制作")
    paths = {key: owned_image_path(value, owner.user_id) for key, value in _image_references(request).items()}
    request = _with_image_references(request, paths)
    videos = tuple(_owned_video_path(value, owner.user_id) for value in request.reference_videos)
    request = replace(request, reference_videos=videos)
    lane_id = await _lane_id(config)
    async with SESSION_LOCAL() as db:
        await bind_job_assets(db, owner.user_id, owner.job_id, set(paths.values()).union(videos), "input")
        await db.execute(
            insert(ProviderAttempt)
            .values(
                token=uuid4().hex,
                lane_id=lane_id,
                user_id=owner.user_id,
                owner_kind=owner.kind,
                job_id=owner.job_id,
                generation_id=owner.generation_id,
                attempt_index=attempt_index,
                frozen_json=frozen.model_dump(mode="json"),
                request_json=_REQUEST.dump_python(request, mode="json"),
                model=frozen.model,
                state="queued",
                enqueued_at=utc_now(),
                cancel_requested=False,
                pause_requested=False,
                rate_limit_count=0,
            )
            .on_conflict_do_nothing(constraint="uq_video_queue_attempt")
        )
        row = await db.scalar(
            select(ProviderAttempt)
            .where(ProviderAttempt.generation_id == owner.generation_id, ProviderAttempt.attempt_index == attempt_index)
            .with_for_update()
        )
        if row is None or _owner(row) != owner or row.frozen_json != frozen.model_dump(mode="json"):
            raise VideoQueueStoppedError("视频制作任务的归属或冻结配置不一致")
        if row.state == "paused":
            row.state, row.pause_requested, row.enqueued_at = "queued", False, utc_now()
        await db.commit()
        return row.token


async def find_video_attempt(owner: VideoQueueOwner, attempt_index: int, frozen: FrozenMediaProvider) -> str | None:
    """先按持久尝试身份恢复，配置变动不能让原请求被跳过或重新提交。"""
    async with SESSION_LOCAL() as db:
        row = await db.scalar(
            select(ProviderAttempt).where(
                ProviderAttempt.generation_id == owner.generation_id,
                ProviderAttempt.attempt_index == attempt_index,
            )
        )
        if row is None:
            return None
        if _owner(row) != owner or row.capability != "video" or row.frozen_json != frozen.model_dump(mode="json"):
            raise VideoQueueStoppedError("视频制作任务的归属或冻结配置不一致")
        return row.token


def _image_references(request: VideoGenRequest) -> dict[str, str]:
    values = {
        "first": request.first_frame_image,
        "last": request.last_frame_image,
        **{f"ref{index}": value for index, value in enumerate(request.reference_images)},
    }
    if request.observed_hold_images:
        values["hold_opening"], values["hold_resting"] = request.observed_hold_images
    return {key: value for key, value in values.items() if value}


def _with_image_references(request: VideoGenRequest, references: dict[str, str]) -> VideoGenRequest:
    return replace(
        request,
        first_frame_image=references.get("first"),
        last_frame_image=references.get("last"),
        reference_images=tuple(references[f"ref{index}"] for index in range(len(request.reference_images))),
        observed_hold_images=(references["hold_opening"], references["hold_resting"])
        if request.observed_hold_images
        else None,
    )


def _owned_video_path(reference: str, user_id: int) -> str:
    path = normalize_asset_reference(reference)
    parsed = parse_companion_asset_path(path)
    if parsed is None or parsed[0] != user_id:
        raise ValueError("参考视频必须属于当前账户")
    return path


def _video_reference_uri(reference: str, user_id: int) -> str:
    resolved = resolve_asset_reference(_owned_video_path(reference, user_id))
    if resolved is None or resolved[1] not in {"video/mp4", "video/quicktime"}:
        raise ValueError("参考视频无法读取")
    with resolved[0].open("rb") as handle:
        data = handle.read(VISUAL_REFERENCE_VIDEO_MAX_BYTES + 1)
    if not 0 < len(data) <= VISUAL_REFERENCE_VIDEO_MAX_BYTES:
        raise ValueError("参考视频超过大小限制或文件为空")
    return build_data_uri(data, resolved[1])


def _queue_info(state: str, not_before: datetime | None) -> VideoQueueInfo | None:
    if state == "blocked":
        return VideoQueueInfo(state="blocked")
    if state in _PENDING:
        if not_before and not_before > utc_now():
            return VideoQueueInfo(state="rate_limited", next_retry_at=not_before)
        return VideoQueueInfo(state="waiting")
    return None


async def video_attempt_queue_info(db: AsyncSession, request_ids: Collection[str]) -> dict[str, VideoQueueInfo | None]:
    """在调用方事务内批量投影尝试进度，不另开会话或保存业务镜像。"""
    if not request_ids:
        return {}
    rows = await db.execute(
        select(ProviderAttempt.token, ProviderAttempt.state, ProviderLane.not_before)
        .join(ProviderLane, ProviderLane.id == ProviderAttempt.lane_id)
        .where(text_in(ProviderAttempt.token, request_ids))
    )
    return {token: _queue_info(state, not_before) for token, state, not_before in rows}


async def video_provider_recovery_basis(
    db: AsyncSession, user_id: int, providers: list[ProviderConfig], exclude_job_id: int
) -> int:
    """已配置视频端点的新成功记录可证明之前不可用的生成能力已恢复。"""
    if not providers:
        return 0
    matches = (
        func.unnest(
            literal([config.provider_name for config in providers], ARRAY(Text)),
            literal([sha256_hex(config.api_key) for config in providers], ARRAY(Text)),
            literal([config.model for config in providers], ARRAY(Text)),
            literal([config.base_url for config in providers], ARRAY(Text)),
        )
        .table_valued("provider", "fingerprint", "model", "base_url")
        .render_derived()
    )
    latest = await db.scalar(
        select(func.max(ProviderAttempt.id))
        .join(ProviderLane, ProviderLane.id == ProviderAttempt.lane_id)
        .join(
            matches,
            and_(
                ProviderLane.provider == matches.c.provider,
                ProviderLane.credential_fingerprint == matches.c.fingerprint,
                ProviderAttempt.model == matches.c.model,
                ProviderAttempt.frozen_json["base_url"].astext == matches.c.base_url,
            ),
        )
        .where(
            ProviderAttempt.user_id == user_id,
            ProviderAttempt.job_id.is_distinct_from(exclude_job_id),
            ProviderAttempt.state == "succeeded",
        )
    )
    return latest or 0


async def get_video_attempt_status(request_id: str) -> VideoJobStatus | None:
    row, _lane = await _read(request_id)
    return _status(row)


def _status(row: ProviderAttempt) -> VideoJobStatus | None:
    if row.state == "stopped" and row.error_reason == VIDEO_SUBMISSION_UNCONFIRMED:
        raise VideoQueueStoppedError(
            video_failure_message(VIDEO_SUBMISSION_UNCONFIRMED), reason=VIDEO_SUBMISSION_UNCONFIRMED
        )
    if row.state in ("stopped", "cancelled") or (row.cancel_requested and row.state in _TERMINAL):
        raise VideoQueueStoppedError("本次视频制作已结束，请按需重新发起")
    if row.result_json is not None or row.state == "succeeded":
        try:
            result = _STATUS.validate_python(row.result_json)
        except ValueError as exc:
            raise VideoQueueStoppedError("视频任务的结果记录不可用") from exc
        if (
            result.task_id != row.provider_task_id
            or result.status != row.state
            or result.status not in ("succeeded", "failed")
            or result.status == "succeeded"
            and not (result.download_url or "").strip()
        ):
            raise VideoQueueStoppedError("视频任务与结果记录不一致")
        return result
    if row.state == "failed":
        try:
            reason = FailoverReason(row.error_reason or "unknown")
        except ValueError:
            reason = FailoverReason.unknown
        raise LLMRuntimeError(ClassifiedError(reason, row.error_status_code, row.error_message or "视频提交失败"))
    return None


async def require_video_attempt_result(
    request_id: str, *, on_queue: Callable[[VideoQueueInfo | None], Awaitable[None]] | None = None
) -> VideoJobStatus:
    """检查一次原尝试。远端仍在运行时，业务可释放租约并等待队列唤醒。"""
    if _STOPPING:
        raise asyncio.CancelledError
    try:
        row, lane = await _read(request_id)
    except (SQLAlchemyError, OSError) as exc:
        if not transient_database_error(exc):
            raise
        logger.warning(
            "video queue state read awaits retry",
            extra={"queue_request_id": request_id, "error_type": type(exc).__name__},
        )
        raise VideoAttemptPending from exc

    if row.state in ("stopped", "cancelled"):
        _status(row)
    if row.state not in _TERMINAL and (
        row.state == "paused"
        or row.pause_requested
        or (row.user_id is not None and is_user_in_maintenance(row.user_id))
    ):
        raise GenerationWorkPaused
    if on_queue is not None:
        info = _queue_info(row.state, lane.not_before)
        if request_id not in _REPORTED_PROGRESS or _REPORTED_PROGRESS[request_id] != info:
            try:
                await on_queue(info)
            except GenerationWorkPaused:
                raise
            except Exception as exc:
                # 进度写回失败时继续核对原尝试。
                logger.warning(
                    "video queue delivery awaits retry", extra={"queue_request_id": request_id}, exc_info=True
                )
                raise VideoAttemptPending from exc
            _REPORTED_PROGRESS[request_id] = info
        _REPORTED_PROGRESS.move_to_end(request_id)
        if len(_REPORTED_PROGRESS) > _PROGRESS_CACHE_LIMIT:
            _REPORTED_PROGRESS.popitem(last=False)
    result = _status(row)
    if result is None:
        raise VideoAttemptPending
    return result


async def acknowledge_video_attempt(request_id: str) -> None:
    item = ProviderAttempt
    async with SESSION_LOCAL.begin() as db:
        await db.execute(
            update(item)
            .where(item.token == request_id, item.state.in_(_TERMINAL), item.consumed_at.is_(None))
            .values(consumed_at=utc_now(), request_json=None)
        )
    _REPORTED_PROGRESS.pop(request_id, None)


def _cancellation(*filters: ColumnElement[bool]) -> Update:
    """尚未提交的工作直接取消；已提交的只登记意向，远端仍需收尾。"""
    item = ProviderAttempt
    return (
        update(item)
        .where(*filters, item.state.not_in(_TERMINAL), ~item.cancel_requested)
        .values(
            cancel_requested=True,
            request_json=None,
            state=case((item.state.in_(_PENDING + ("claimed",)), "cancelled"), else_=item.state),
            updated_at=utc_now(),
        )
    )


async def _cancel_attempts(db: AsyncSession, condition: ColumnElement[bool]) -> None:
    item = ProviderAttempt
    changed = await db.scalars(
        _cancellation(condition)
        .returning(item)
        .options(load_only(item.state, item.owner_kind, item.user_id, item.job_id, item.generation_id))
    )
    owners = {
        (row.owner_kind, row.job_id): owner
        for row in changed
        if row.state == "cancelled" and (owner := _owner(row)) is not None
    }
    for owner in owners.values():
        await wake_owner_work(db, owner)


async def cancel_video_attempt(request_id: str) -> None:
    async with SESSION_LOCAL.begin() as db:
        await _cancel_attempts(db, ProviderAttempt.token == request_id)


async def pause_video_attempt(request_id: str) -> None:
    item = ProviderAttempt
    async with SESSION_LOCAL.begin() as db:
        await db.execute(
            update(item)
            .where(item.token == request_id, item.state.in_(_PENDING + ("claimed",)))
            .values(pause_requested=True, state="paused", updated_at=utc_now())
        )


async def resume_video_attempt(request_id: str) -> None:
    item = ProviderAttempt
    async with SESSION_LOCAL.begin() as db:
        await db.execute(
            update(item)
            .where(item.token == request_id, item.state == "paused", ~item.cancel_requested)
            .values(state="queued", pause_requested=False, enqueued_at=utc_now(), updated_at=utc_now())
        )


async def cancel_removed_video_attempts(db: AsyncSession, user_id: int, job_ids: Collection[int]) -> None:
    """作业即将删除，连同旧轮次一起撤销，不再唤醒该作业。"""
    item = ProviderAttempt
    await db.execute(_cancellation(item.owner_kind == "media", item.user_id == user_id, id_in(item.job_id, job_ids)))


async def anonymize_user_video_queue(user_id: int) -> None:
    """清除用户内容，保留已登记远端任务的收尾记录。"""
    item = ProviderAttempt
    async with SESSION_LOCAL.begin() as db:
        await _cancel_attempts(db, item.user_id == user_id)
        await db.execute(
            update(item)
            .where(item.user_id == user_id)
            .values(
                user_id=None,
                job_id=None,
                request_json=None,
                result_json=None,
                error_reason=None,
                error_status_code=None,
                error_message=None,
                consumed_at=case((item.state.in_(_TERMINAL), utc_now())),
                updated_at=utc_now(),
            )
        )


async def _readiness(row: ProviderAttempt, *, before_submit: bool = True) -> str:
    owner = _owner(row)
    if owner is None:
        return "gone"
    if is_user_in_maintenance(owner.user_id):
        return "paused"
    return await inspect_owner(owner, before_submit, row.token)


async def _config(row: ProviderAttempt, lane: ProviderLane) -> ProviderConfig | None:
    remembered = _CONFIGS.get(row.token) if row.state in _ACTIVE else None
    if remembered is not None:
        return remembered
    frozen = FrozenMediaProvider.model_validate(row.frozen_json)
    if not row.provider_task_id:
        if row.user_id is None:
            return None
        return await resolve_frozen_media_provider(row.user_id, "video_gen", frozen)

    # 续查已受理任务只需原供应商、端点和密钥。
    async with SESSION_LOCAL() as db:
        return await resolve_video_poll_config(
            db,
            row.user_id,
            provider_name=frozen.provider,
            base_url=frozen.base_url,
            credential_fingerprint=lane.credential_fingerprint,
            model_card_id=frozen.model_card_id,
            model=frozen.model,
        )


async def _finish(request_id: str, status: VideoJobStatus) -> None:
    async with SESSION_LOCAL() as db:
        row = await db.scalar(select(ProviderAttempt).where(ProviderAttempt.token == request_id).with_for_update())
        if row is None or row.state not in _ACTIVE or row.provider_task_id != status.task_id:
            return
        row.request_json = None
        if row.cancel_requested or row.user_id is None or row.job_id is None:
            row.state, row.result_json = "cancelled", None
            row.error_reason, row.error_status_code, row.error_message = None, None, None
            if row.user_id is None or row.job_id is None:
                row.consumed_at = utc_now()
        elif status.status == "unavailable":
            row.state, row.result_json = "stopped", None
            row.error_reason, row.error_status_code = "queue_stopped", None
            row.error_message = _diagnostic(row.token, status.error)
        else:
            status = replace(status, error=_diagnostic(row.token, status.error))
            row.state = "succeeded" if status.status == "succeeded" else "failed"
            row.result_json = _STATUS.dump_python(status, mode="json")
            row.error_reason = video_provider_failure_reason(status.error) if status.status == "failed" else None
            row.error_message = redact_sensitive_text(status.error)
        await _commit_transition(db, row)
    _CONFIGS.pop(request_id, None)


async def _stop_unconfirmed_submission(message: str, *, request_id: str | None = None) -> None:
    """缺少可续查的句柄时释放占用，保留尝试身份以阻止重发。"""
    statement = update(ProviderAttempt).where(
        ProviderAttempt.capability == "video",
        ProviderAttempt.state.in_(("submitting", "processing", "blocked")),
        or_(ProviderAttempt.provider_task_id.is_(None), ProviderAttempt.provider_task_id == ""),
    )
    if request_id is not None:
        statement = statement.where(ProviderAttempt.token == request_id)
    async with SESSION_LOCAL() as db:
        rows = list(
            await db.scalars(
                statement.values(
                    state="stopped",
                    request_json=None,
                    error_reason=VIDEO_SUBMISSION_UNCONFIRMED,
                    error_status_code=None,
                    error_message=_diagnostic(request_id, message) if request_id is not None else message,
                    updated_at=utc_now(),
                ).returning(ProviderAttempt)
            )
        )
        for row in rows:
            await _wake_terminal_owner(db, row)
        await db.commit()
    for row in rows:
        logger.warning(
            "video queue stopped an unconfirmed submission",
            extra={
                "queue_request_id": row.token,
                "lane_id": row.lane_id,
                "job_id": row.job_id,
                "reason": VIDEO_SUBMISSION_UNCONFIRMED,
            },
        )


async def _defer_remote_check(row: ProviderAttempt, message: str, *, reason: str) -> None:
    async with SESSION_LOCAL() as db:
        lane = await db.get(ProviderLane, row.lane_id, with_for_update=True)
        current = await db.get(ProviderAttempt, row.id, with_for_update=True)
        if lane is None or current is None or current.state not in _ACTIVE or not current.provider_task_id:
            return
        current.state = "blocked"
        current.error_reason = "result_unknown"
        current.error_message = _diagnostic(row.token, message)
        current.updated_at = utc_now()
        retry_at = current.updated_at + timedelta(seconds=60)
        lane.not_before = retry_at = max(lane.not_before or retry_at, retry_at)
        await db.commit()
    logger.warning(
        "video queue deferred polling of an accepted task",
        extra={
            "queue_request_id": row.token,
            "provider_task_id": row.provider_task_id,
            "lane_id": row.lane_id,
            "job_id": row.job_id,
            "next_retry_at": retry_at.isoformat(),
            "reason": reason,
        },
    )


async def _select_lane_request(lane_id: int) -> tuple[ProviderAttempt, ProviderLane] | None:
    async with SESSION_LOCAL() as db:
        lane = await db.get(ProviderLane, lane_id, with_for_update=True)
        if lane is None:
            return None
        if lane.not_before and lane.not_before > utc_now():
            return None
        active = await db.scalar(
            select(ProviderAttempt)
            .where(ProviderAttempt.lane_id == lane_id, ProviderAttempt.state.in_(_ACTIVE))
            .order_by(ProviderAttempt.enqueued_at, ProviderAttempt.id)
            .limit(1)
        )
        if active is not None:
            return active, lane
        queued = await db.scalar(
            select(ProviderAttempt)
            .where(ProviderAttempt.lane_id == lane_id, ProviderAttempt.state.in_(("queued", "rate_limited")))
            .order_by(ProviderAttempt.enqueued_at, ProviderAttempt.id)
            .limit(1)
        )
        return (queued, lane) if queued is not None else None


async def _claim(row: ProviderAttempt) -> bool:
    async with SESSION_LOCAL() as db:
        lane = await db.get(ProviderLane, row.lane_id, with_for_update=True)
        if lane is None or (lane.not_before and lane.not_before > utc_now()):
            return False
        active = await db.scalar(
            select(ProviderAttempt.id)
            .where(ProviderAttempt.lane_id == lane.id, ProviderAttempt.state.in_(_ACTIVE))
            .limit(1)
        )
        first = await db.scalar(
            select(ProviderAttempt.id)
            .where(ProviderAttempt.lane_id == lane.id, ProviderAttempt.state.in_(("queued", "rate_limited")))
            .order_by(ProviderAttempt.enqueued_at, ProviderAttempt.id)
            .limit(1)
        )
        current = await db.get(ProviderAttempt, row.id, with_for_update=True)
        if (
            active is not None
            or first != row.id
            or current is None
            or current.lane_id != lane.id
            or current.state not in ("queued", "rate_limited")
        ):
            return False
        current.state, current.error_message = "claimed", None
        await db.commit()
        return True


async def _cooldown(row: ProviderAttempt, exc: Exception) -> None:
    delay = getattr(exc, "retry_after_seconds", None)
    if delay is None:
        delay = min(300, 30 * 2 ** min(row.rate_limit_count, 4))
    retry_at = utc_now() + timedelta(seconds=max(1.0, float(delay)))
    async with SESSION_LOCAL() as db:
        lane = await db.get(ProviderLane, row.lane_id, with_for_update=True)
        current = await db.get(ProviderAttempt, row.id, with_for_update=True)
        if lane is None or current is None or current.state != "submitting":
            return
        lane.not_before = max(lane.not_before or retry_at, retry_at)
        current.state = "cancelled" if current.cancel_requested else "rate_limited"
        current.rate_limit_count += 1
        current.error_reason, current.error_status_code = "rate_limit", 429
        current.error_message = _diagnostic(row.token, classify_api_error(exc).message)
        await _commit_transition(db, current)
    logger.warning("video queue rate limited", extra={"request_id": row.token, "next_retry_at": retry_at.isoformat()})


class _RemoteCancelled(Exception):
    pass


async def _persist_remote_receipt[T](request_id: str, stage: str, write: Callable[[], Awaitable[T]]) -> T:
    """已收到的供应商回执仅重试落库，停机时给写入留出收尾时间。"""

    async def persist() -> T:
        while True:
            try:
                async with asyncio.timeout(_RECEIPT_WRITE_SECONDS):
                    return await write()
            except (SQLAlchemyError, OSError) as exc:
                if not transient_database_error(exc):
                    raise
                logger.warning(
                    "video queue receipt awaits storage",
                    extra={"queue_request_id": request_id, "stage": stage, "error_type": type(exc).__name__},
                )
                await asyncio.sleep(1)

    writer = asyncio.create_task(persist())
    try:
        return await asyncio.shield(writer)
    except asyncio.CancelledError:
        deadline = asyncio.get_running_loop().call_later(_RECEIPT_WRITE_SECONDS, writer.cancel)
        try:
            (outcome,) = await settle_task(asyncio.gather(writer, return_exceptions=True))
        finally:
            deadline.cancel()
        if isinstance(outcome, BaseException):
            logger.error(
                "video queue receipt could not be stored before worker stopped",
                extra={"queue_request_id": request_id, "stage": stage, "error_type": type(outcome).__name__},
            )
        raise


async def _confirm_cancelled(request_id: str, task_id: str) -> None:
    async with SESSION_LOCAL() as db:
        row = await db.scalar(select(ProviderAttempt).where(ProviderAttempt.token == request_id).with_for_update())
        if row is None or row.state not in _ACTIVE or row.provider_task_id != task_id:
            return
        row.state, row.request_json, row.result_json = "cancelled", None, None
        row.error_reason, row.error_status_code, row.error_message = None, None, None
        if row.user_id is None or row.job_id is None:
            row.consumed_at = utc_now()
        await _commit_transition(db, row)


async def _record_accepted_handle(request_id: str, task_id: str) -> bool:
    async with SESSION_LOCAL() as db:
        row = await db.scalar(select(ProviderAttempt).where(ProviderAttempt.token == request_id).with_for_update())
        if row is None or not task_id.strip():
            return False
        if row.provider_task_id is not None:
            return row.provider_task_id == task_id and row.state == "processing"
        if row.state != "submitting":
            return False
        row.state, row.provider_task_id, row.request_json = "processing", task_id, None
        row.error_message = row.error_reason = row.error_status_code = None
        row.updated_at = utc_now()
        await db.commit()
        return True


async def _poll(row: ProviderAttempt, config: ProviderConfig) -> None:
    task_id = row.provider_task_id
    if not task_id:
        return
    provider = build_provider(config, VideoGenProvider)

    async def before_poll() -> bool:
        current, _lane = await _read(row.token)
        if current.state not in _ACTIVE or current.provider_task_id != row.provider_task_id:
            raise _RemoteCancelled
        if await _readiness(current, before_submit=False) == "gone" and not current.cancel_requested:
            await cancel_video_attempt(row.token)
            current, _lane = await _read(row.token)
        if current.cancel_requested:
            try:
                async with asyncio.timeout(15):
                    outcome = await provider.cancel(task_id)
            except Exception as exc:
                logger.warning(
                    "video queue cancellation awaits retry",
                    extra={
                        "queue_request_id": row.token,
                        "provider_task_id": task_id,
                        "provider": config.provider_name,
                        "reason": classify_api_error(exc).reason.value,
                        "error_type": type(exc).__name__,
                    },
                )
            else:
                if outcome == "cancelled":
                    await _persist_remote_receipt(row.token, "cancel", partial(_confirm_cancelled, row.token, task_id))
                    raise _RemoteCancelled
        return not current.cancel_requested

    try:
        status = await poll_video_task(provider, task_id, before_poll=before_poll)
    except _RemoteCancelled:
        return
    except SQLAlchemyError:
        raise  # 本地读取恢复后即可沿原句柄查询。
    except Exception as exc:
        classified = classify_api_error(exc)
        await _defer_remote_check(row, classified.message, reason=classified.reason.value)
        return
    await _persist_remote_receipt(row.token, "poll", partial(_finish, row.token, status))


async def _run_lane(lane_id: int) -> None:
    selected = await _select_lane_request(lane_id)
    if selected is None:
        return
    row, lane = selected
    task_id = row.provider_task_id
    try:
        if row.state in _ACTIVE:
            if not row.provider_task_id:
                if row.state == "claimed":
                    await _change(row.token, expected=("claimed",), state="queued")
                else:
                    await _stop_unconfirmed_submission("视频提交中断，未取得远端任务 ID", request_id=row.token)
                return
            config = await _config(row, lane)
            if config is None:
                await _defer_remote_check(row, "等待原视频服务配置恢复", reason="provider_config_missing")
                return
            _CONFIGS[row.token] = config
            if row.state == "blocked":
                if not await _change(row.token, expected=("blocked",), state="processing", error_message=None):
                    return
                row, _lane = await _read(row.token)
            await _poll(row, config)
            return
        readiness = await _readiness(row)
        if readiness == "pending":
            # 入队与业务引用落盘之间保留原队首，后到请求不能趁此窗口超前。
            return
        if readiness == "gone":
            await cancel_video_attempt(row.token)
            return
        if readiness == "paused":
            await _change(row.token, expected=_PENDING, state="paused")
            return
        config = await _config(row, lane)
        if config is None:
            await _change(
                row.token,
                expected=_PENDING,
                state="failed",
                error_reason="format_error",
                error_message="视频服务配置已变更，原请求无法提交",
                request_json=None,
            )
            return
        target_lane = await _lane_id(config)
        if target_lane != row.lane_id:
            await _change(
                row.token,
                expected=_PENDING,
                lane_id=target_lane,
                state="queued",
                enqueued_at=utc_now(),
                rate_limit_count=0,
                error_message=None,
            )
            return
        if not await _claim(row):
            return
        _CONFIGS[row.token] = config
        request = _REQUEST.validate_python(row.request_json or {})
        try:
            request = _with_image_references(
                request, await materialize_image_references(_image_references(request), user_id=row.user_id)
            )
            if request.reference_videos:
                videos = await asyncio.gather(
                    *(asyncio.to_thread(_video_reference_uri, path, row.user_id) for path in request.reference_videos)
                )
                request = replace(request, reference_videos=tuple(videos))
        except (OSError, ValueError):
            await _change(
                row.token,
                expected=("claimed",),
                state="failed",
                error_reason="format_error",
                error_message="视频参考素材无法读取，请重新准备素材",
                request_json=None,
            )
            return
        # 读取参考素材期间业务输入仍可变更，准备就绪后再核对这次付费提交。
        current, _lane = await _read(row.token)
        if current.state != "claimed":
            return
        readiness = await _readiness(current)
        if readiness == "pending":
            await _change(row.token, expected=("claimed",), state="queued")
            return
        if current.cancel_requested or readiness == "gone":
            await _change(row.token, expected=("claimed",), state="cancelled", request_json=None)
            return
        if current.pause_requested or readiness == "paused":
            await _change(row.token, expected=("claimed",), state="paused")
            return
        async with SESSION_LOCAL() as db:
            claimed = await db.get(ProviderAttempt, row.id, with_for_update=True)
            if claimed is None or claimed.state != "claimed":
                return
            if claimed.cancel_requested or claimed.pause_requested:
                claimed.state = "cancelled" if claimed.cancel_requested else "paused"
                await _commit_transition(db, claimed)
                return
            claimed.state = "submitting"
            await db.commit()

        async def submit(provider: VideoGenProvider) -> VideoJobStatus:
            status = await provider.submit(request)
            handle = status.task_id
            if not valid_identifier(handle) or len(handle) > MAX_PROVIDER_TASK_ID_LENGTH:
                logger.warning(
                    "video provider returned an invalid task handle",
                    extra={
                        "queue_request_id": row.token,
                        "lane_id": lane_id,
                        "job_id": row.job_id,
                        "provider": config.provider_name,
                        "handle_type": type(handle).__name__,
                        "handle_length": len(handle) if isinstance(handle, str) else None,
                    },
                )
                raise ProviderResultUnknownError("POST", config.base_url)
            return status

        try:
            status = await execute_with_fallback([config], VideoGenProvider, submit, user_id=row.user_id)
        except Exception as exc:
            classified = classify_api_error(exc)
            if classified.reason == FailoverReason.result_unknown or getattr(exc, "result_unknown", False):
                await _stop_unconfirmed_submission(classified.message, request_id=row.token)
            elif classified.reason == FailoverReason.rate_limit:
                await _cooldown(row, exc)
            else:
                await _change(
                    row.token,
                    expected=("submitting",),
                    state="failed",
                    error_reason=classified.reason.value,
                    error_status_code=classified.status_code,
                    error_message=_diagnostic(row.token, classified.message),
                    request_json=None,
                )
            logger.warning(
                "video queue submit interrupted",
                extra={
                    "queue_request_id": row.token,
                    "provider": config.provider_name,
                    "model": config.model,
                    "reason": classified.reason.value,
                    "status_code": classified.status_code,
                    "error": _diagnostic(row.token, classified.message),
                },
            )
            return
        task_id = status.task_id
        if not await _persist_remote_receipt(row.token, "submit", partial(_record_accepted_handle, row.token, task_id)):
            return
        current, _lane = await _read(row.token)
        if current.state == "processing" and current.provider_task_id == task_id:
            await _poll(current, config)
    except GenerationWorkPaused:
        await _change(row.token, expected=_PENDING + ("claimed",), state="paused")
    except asyncio.CancelledError:
        if not task_id:
            try:
                current, _lane = await _read(row.token)
                if current.state == "claimed":
                    await _change(row.token, expected=("claimed",), state="queued")
                elif current.state == "submitting" and not current.provider_task_id:
                    await _stop_unconfirmed_submission("视频提交被中断，未取得远端任务 ID", request_id=row.token)
            except (SQLAlchemyError, OSError):
                logger.warning("video queue interrupted attempt awaits recovery", extra={"queue_request_id": row.token})
        raise
    except Exception as exc:
        if transient_database_error(exc):
            logger.warning(
                "video queue database operation awaits retry",
                extra={
                    "queue_request_id": row.token,
                    "lane_id": lane_id,
                    "job_id": row.job_id,
                    "provider_task_id": task_id,
                    "error_type": type(exc).__name__,
                },
            )
            return
        current, _lane = await _read(row.token)
        classified = classify_api_error(exc)
        message = (
            f"视频队列数据写入或读取失败 ({type(exc).__name__})"
            if isinstance(exc, SQLAlchemyError)
            else classified.message
        )
        if current.state == "submitting" and not current.provider_task_id:
            await _stop_unconfirmed_submission(message, request_id=row.token)
        elif current.state in ("submitting", "processing", "blocked"):
            await _defer_remote_check(current, message, reason=classified.reason.value)
        else:
            await _change(
                row.token,
                expected=_PENDING + ("claimed",),
                state="stopped",
                request_json=None,
                error_message=_diagnostic(row.token, message),
            )
        logger.warning(
            "video queue worker interrupted",
            extra={
                "queue_request_id": row.token,
                "provider_task_id": task_id,
                "error": _diagnostic(row.token, message),
            },
        )
    finally:
        if not _STOPPING and row.token in _CONFIGS:
            try:
                current, _lane = await _read(row.token)
            except (SQLAlchemyError, OSError):
                pass  # 续查需保留原凭据，数据库恢复后再核对该尝试。
            except VideoQueueStoppedError:
                _CONFIGS.pop(row.token, None)
            else:
                if current.state not in _ACTIVE:
                    _CONFIGS.pop(row.token, None)


async def _resume_paused() -> None:
    async with SESSION_LOCAL() as db:
        rows = list(
            await db.scalars(
                select(ProviderAttempt)
                .options(
                    load_only(
                        ProviderAttempt.token,
                        ProviderAttempt.user_id,
                        ProviderAttempt.job_id,
                        ProviderAttempt.owner_kind,
                        ProviderAttempt.generation_id,
                    )
                )
                .where(ProviderAttempt.state == "paused")
            )
        )
    for row in rows:
        try:
            readiness = await _readiness(row)
        except Exception:
            logger.warning(
                "video queue owner inspection awaits retry", extra={"queue_request_id": row.token}, exc_info=True
            )
            continue
        if readiness == "ready":
            await _change(row.token, expected=("paused",), state="queued", pause_requested=False, enqueued_at=utc_now())
        elif readiness == "gone":
            await cancel_video_attempt(row.token)


async def _dispatch() -> None:
    global _LEADER
    while not _STOPPING:
        recovering = _LEADER is None
        try:
            if _LEADER is None:
                _LEADER = await _open_leader()
                await _recover_interrupted_attempts()
            async with asyncio.timeout(_LEADER_PROBE_SECONDS):
                await _LEADER.execute(text("SELECT 1"))
        except Exception as exc:
            logger.log(
                logging.WARNING if recovering else logging.ERROR,
                "video queue database leadership unavailable; dispatch paused until reacquired",
                extra={
                    "stage": "recover_leadership" if recovering else "probe_leadership",
                    "retry_seconds": _LEADER_RETRY_SECONDS,
                    "error_type": type(exc).__name__,
                    "db_error_code": getattr(getattr(exc, "orig", None), "sqlstate", None),
                },
                exc_info=True,
            )
            await _WORK.drain()
            connection, _LEADER = _LEADER, None
            if connection is not None:
                try:
                    await _close_leader(connection)
                except Exception:
                    logger.warning("video queue failed to close the former leader connection", exc_info=True)
            await asyncio.sleep(_LEADER_RETRY_SECONDS)
            continue
        if recovering:
            logger.info("video queue database leadership reacquired; dispatch resumed")
        try:
            await _resume_paused()
            async with SESSION_LOCAL() as db:
                lane_ids = list(
                    await db.scalars(
                        select(ProviderAttempt.lane_id)
                        .where(ProviderAttempt.state.in_(_ACTIVE + ("queued", "rate_limited")))
                        .distinct()
                    )
                )
            for lane_id in lane_ids:
                _WORK.spawn(lane_id, partial(_run_lane, lane_id), name=f"video-queue-{lane_id}")
        except Exception:
            logger.exception("video queue dispatcher awaits retry")
        await asyncio.sleep(0.5)


async def _open_leader() -> AsyncConnection:
    async with asyncio.timeout(_LEADER_PROBE_SECONDS):
        connection = await ENGINE.connect()
    try:
        async with asyncio.timeout(_LEADER_PROBE_SECONDS):
            await connection.execution_options(isolation_level="AUTOCOMMIT")
            if not await connection.scalar(text("SELECT pg_try_advisory_lock(:key)"), {"key": _LEADER_KEY}):
                raise RuntimeError("视频队列已由另一后端进程运行，请保持单实例部署")
    except BaseException:
        await _close_leader(connection)
        raise
    return connection


async def _recover_interrupted_attempts() -> None:
    async with SESSION_LOCAL() as db:
        await db.execute(
            update(ProviderAttempt)
            .where(ProviderAttempt.capability == "video", ProviderAttempt.state == "claimed")
            .values(state="queued", updated_at=utc_now())
        )
        await db.commit()
    await _stop_unconfirmed_submission("队列恢复前未取得远端任务 ID")


async def prepare_video_queue() -> None:
    """恢复持久队列；远端占用由独立任务继续收尾。"""
    global _STOPPING, _LEADER
    _STOPPING = False
    connection = await _open_leader()
    try:
        await _recover_interrupted_attempts()
        await cleanup_video_queue()
    except BaseException:
        await _close_leader(connection)
        raise
    _LEADER = connection


async def _close_leader(connection: AsyncConnection) -> None:
    try:
        # AUTOCOMMIT 仍有 SQLAlchemy 事务状态；取消探活后先清除失效事务，失联会话的锁随连接关闭释放。
        async with asyncio.timeout(_LEADER_PROBE_SECONDS):
            await connection.rollback()
            if not connection.invalidated:
                await connection.execute(text("SELECT pg_advisory_unlock(:key)"), {"key": _LEADER_KEY})
    except BaseException:
        await connection.invalidate()
        raise
    finally:
        await connection.close()


async def start_video_queue() -> None:
    _DISPATCHER.start(_dispatch())


async def stop_video_queue() -> None:
    global _STOPPING
    _STOPPING = True
    await _DISPATCHER.stop()


async def drain_video_queue() -> None:
    global _LEADER
    try:
        await _WORK.drain()
    finally:
        _CONFIGS.clear()
        _REPORTED_PROGRESS.clear()
        connection, _LEADER = _LEADER, None
        if connection is not None:
            await _close_leader(connection)


async def cleanup_video_queue() -> None:
    """清理业务已结算的尝试，保留仍可续查的占用。"""
    async with SESSION_LOCAL() as db:
        settled = ProviderAttempt.job_id.in_(settled_job_ids())
        cutoff = utc_now() - timedelta(days=7)
        # 取消或进程中断可能让已结算的未知提交失去结果接收方。
        await db.execute(
            delete(ProviderAttempt).where(
                ProviderAttempt.job_id.is_(None) | settled,
                ProviderAttempt.capability == "video",
                ProviderAttempt.state.in_(_TERMINAL),
                (ProviderAttempt.consumed_at < cutoff)
                | (
                    ProviderAttempt.consumed_at.is_(None)
                    & (ProviderAttempt.error_reason == VIDEO_SUBMISSION_UNCONFIRMED)
                    & (ProviderAttempt.updated_at < cutoff)
                ),
            )
        )
        await db.execute(
            delete(ProviderAttempt).where(
                settled,
                ProviderAttempt.capability == "image",
                ProviderAttempt.enqueued_at < utc_now() - timedelta(days=90),
            )
        )
        await db.commit()
