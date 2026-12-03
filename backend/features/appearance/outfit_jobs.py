"""自主造型制作受理和恢复，复用衣柜的生成与采纳流程。"""

import asyncio
import hashlib
from contextlib import suppress
from dataclasses import dataclass
from datetime import timedelta
from functools import partial

from infrastructure.ai.tasks import AiTaskKey
from infrastructure.assets.asset_store import resolve_asset_reference
from infrastructure.assets.paths import parse_companion_asset_path
from infrastructure.async_io import KeyedLocks
from infrastructure.database import SESSION_LOCAL
from infrastructure.library_visibility import current_library_work
from infrastructure.text import ensure_utc, utc_now
from runtime.background import TaskScope
from runtime.events.emit import emit_ws_event
from runtime.paid_work import GenerationWorkPaused
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from features.jobs.service import bind_job_assets, bind_job_request, requested_job_id
from features.life.schemas import LifeStepRequest
from features.life.use_cases import (
    bind_step_in_session,
    require_step_submission,
    resume_business_media_in_session,
    update_business_steps_in_session,
    wait_business_media_in_session,
)
from features.media.character_images import ImageChainState
from features.media.continuations import wait_for_media
from features.media.image_generation import ImageResultDownloadError, image_generation_block_reason
from features.media.review_contracts import review_passes
from features.media.review_evidence import review_media_intact

from .identity import require_visual_identity
from .models import AvatarAsset, CompanionOutfit, OutfitCreationJob
from .outfit_progress import complete_outfit_creation
from .outfit_service import (
    OutfitContinuationBlocked,
    OutfitImageUnavailableError,
    confirm_outfit,
    create_outfit_draft,
    outfit_creation_block_reason,
)

_LOCKS = KeyedLocks[int]()
_ADMISSION_LOCKS = KeyedLocks[int]()
_QUEUED_CREATIONS = TaskScope[int]("appearance.outfit_creations")


@dataclass(frozen=True)
class OutfitCreation:
    id: int
    state: str
    stage: str
    outfit_id: int | None
    error: str | None


@dataclass(frozen=True)
class OutfitImageReference:
    path: str
    description: str | None = None


def _view(row: OutfitCreationJob) -> OutfitCreation:
    outfit_id = row.result_outfit_id if row.state == "succeeded" else None
    return OutfitCreation(row.id, row.state, row.stage, outfit_id, row.error)


async def _matches_adopted_candidate(job: OutfitCreationJob, outfit: CompanionOutfit) -> bool:
    if outfit.status != "ready" or job.result_outfit_id != outfit.id:
        return False
    chain = ImageChainState.model_validate((job.checkpoint or {}).get("image_chain", {}))
    candidate = chain.best() if chain.phase == "complete" else None
    if candidate is None or not review_passes(candidate.review, ("identity", "goal", "quality")):
        return False
    return await asyncio.to_thread(review_media_intact, candidate.review.evidence, outfit.fullbody_url)


async def read_outfit_creation(
    user_id: int, job_id: int | None = None, *, request_id: str | None = None
) -> OutfitCreation | None:
    async with SESSION_LOCAL() as db:
        if request_id is not None:
            job_id = await requested_job_id(db, user_id, request_id)
        if job_id is None:
            return None
        row = await db.scalar(
            select(OutfitCreationJob).where(
                OutfitCreationJob.id == job_id,
                OutfitCreationJob.user_id == user_id,
                OutfitCreationJob.request_source == "autonomous",
            )
        )
    if row is None and request_id is not None:
        raise ValueError("原造型制作已清理，不能重新提交同一请求")
    return _view(row) if row else None


async def create_outfit_job(
    user_id: int,
    description: str,
    request: LifeStepRequest,
    *,
    from_chat: bool = False,
    reference: OutfitImageReference | None = None,
) -> OutfitCreation:
    async with _ADMISSION_LOCKS[user_id], SESSION_LOCAL() as db:
        fingerprint = hashlib.sha256((reference.path if reference else description).encode()).hexdigest()
        job_id = await requested_job_id(db, user_id, request.idempotency_key, fingerprint)
        if job_id is not None:
            row = await db.get(OutfitCreationJob, job_id)
            if row is None:
                raise ValueError("原造型制作已清理，不能重新提交同一请求")
            return _view(row)
        if reason := await outfit_creation_block_reason(db, user_id):
            raise ValueError(reason)
        identity = await require_visual_identity(db, user_id)
        avatar = await db.get(AvatarAsset, identity.avatar_id)
        if avatar is None:
            raise ValueError("确认形象已失效")
        checkpoint = {"identity": identity.model_dump(mode="json"), "identity_path": avatar.seed_fullbody_url}
        paths = {avatar.seed_fullbody_url}
        if reference:
            parsed = parse_companion_asset_path(reference.path)
            resolved = resolve_asset_reference(reference.path)
            if parsed is None or parsed[0] != user_id or resolved is None or not resolved[1].startswith("image/"):
                raise ValueError("造型参考图不可用")
            paths.add(reference.path)
        if from_chat:
            # 另一条消息可以保留同一设计。绑定其请求回执，继续由原任务和生活步骤负责制作。
            pending = await db.scalar(
                select(OutfitCreationJob)
                .where(
                    OutfitCreationJob.user_id == user_id,
                    OutfitCreationJob.library_work_id == current_library_work(),
                    OutfitCreationJob.request_source == "autonomous",
                    OutfitCreationJob.state.in_(("queued", "running", "paused", "unknown")),
                    OutfitCreationJob.cancel_requested.is_(False),
                    OutfitCreationJob.cleanup_pending.is_(False),
                    OutfitCreationJob.description == description,
                    OutfitCreationJob.checkpoint.contains(checkpoint),
                    OutfitCreationJob.checkpoint["reference_image_path"].astext
                    == (reference.path if reference else None),
                )
                .order_by(OutfitCreationJob.id)
                .limit(1)
            )
            if pending:
                await bind_job_request(db, user_id, pending.id, request.idempotency_key, fingerprint)
                await db.commit()
                return _view(pending)
            checkpoint["chat_admitted"] = True
        if reason := await image_generation_block_reason(db, user_id, task=AiTaskKey.outfit, has_reference=True):
            raise OutfitImageUnavailableError(reason)
        if reference:
            checkpoint["reference_image_path"] = reference.path
            checkpoint["reference_description"] = reference.description
        await require_step_submission(db, user_id, request)
        row = OutfitCreationJob(user_id=user_id, description=description, checkpoint=checkpoint)
        db.add(row)
        await db.flush()
        await bind_job_assets(db, user_id, row.id, paths, "input")
        await bind_job_request(db, user_id, row.id, request.idempotency_key, fingerprint)
        await bind_step_in_session(db, user_id, request, business_ref={"job_id": row.id})
        if from_chat:
            emit_ws_event(db, user_id=user_id, event_type="outfit.creation.continue", payload={"job_id": str(row.id)})
        await db.commit()
        await db.refresh(row)
        return _view(row)


async def run_outfit_job(user_id: int, job_id: int, *, recovering: bool = False) -> OutfitCreation:
    async with _LOCKS[user_id]:
        async with SESSION_LOCAL() as db:
            row = await db.scalar(
                select(OutfitCreationJob).where(OutfitCreationJob.user_id == user_id, OutfitCreationJob.id == job_id)
            )
            if row is None:
                raise ValueError("造型制作不存在")
            if row.request_source != "autonomous" or row.cancel_requested:
                return _view(row)
            progress = row.checkpoint or {}
            download_retry = row.state == "unknown" and progress.get("failure_code") == "result_download_failed"
            if download_retry:
                if row.not_before is not None and ensure_utc(row.not_before) > utc_now():
                    return _view(row)
                if not await resume_business_media_in_session(db, user_id, "outfit.create", job_id):
                    return _view(row)
                row.state, row.error, row.not_before = "running", None, None
                retry_chain = ImageChainState.model_validate(progress["image_chain"])
                retry_chain.resume_download()
                progress = {**progress, "failure_code": None, "image_chain": retry_chain.model_dump(mode="json")}
                row.checkpoint = progress
            if row.state == "unknown" and row.result_outfit_id is not None:
                outfit = await db.scalar(
                    select(CompanionOutfit).where(
                        CompanionOutfit.user_id == user_id, CompanionOutfit.id == row.result_outfit_id
                    )
                )
                if outfit is not None and await _matches_adopted_candidate(row, outfit):
                    await complete_outfit_creation(db, row, outfit.id)
                    await db.commit()
            if row.state not in {"queued", "running"}:
                return _view(row)
            if reason := await outfit_creation_block_reason(db, user_id, row):
                return await _hold_outfit_permission(db, user_id, row, reason)
            if recovering and not download_retry and row.state == "running" and "image_chain" in progress:
                image_chain = ImageChainState.model_validate(progress["image_chain"])
                if image_chain.active_index is not None or image_chain.candidates:
                    image_chain.resume_download()
                    row.checkpoint = {**progress, "image_chain": image_chain.model_dump(mode="json")}
            row.state = "running"
            description = row.description
            await db.commit()
        try:
            async with SESSION_LOCAL() as db:
                outfit = await create_outfit_draft(db, user_id, description=description, job_id=job_id)
                if outfit.status == "draft":
                    outfit = await confirm_outfit(db, user_id, outfit.id, creation_job_id=job_id)
                if outfit.status != "ready":
                    raise ValueError("原造型未就绪，不能记录完成")
                row = await db.get(OutfitCreationJob, job_id, with_for_update=True)
                if row is None:
                    raise ValueError("造型制作已失效")
                if row.state != "succeeded":
                    if row.state != "running" or not await _matches_adopted_candidate(row, outfit):
                        raise ValueError("已入柜的造型与原任务的质检结果不一致")
                    if reason := await outfit_creation_block_reason(db, user_id, row, lock=True):
                        raise OutfitContinuationBlocked(reason)
                    await complete_outfit_creation(db, row, outfit.id)
                    await db.commit()
                return _view(row)
        except (OutfitContinuationBlocked, OutfitImageUnavailableError) as exc:
            async with SESSION_LOCAL() as db:
                current = await db.get(OutfitCreationJob, job_id, with_for_update=True)
                if current is not None and current.state not in {"cancelled", "succeeded"}:
                    return await _hold_outfit_permission(db, user_id, current, str(exc))
                return _view(current) if current else OutfitCreation(job_id, "cancelled", "cancelled", None, str(exc))
        except BaseException as exc:
            async with SESSION_LOCAL() as db:
                row = await db.get(OutfitCreationJob, job_id)
                if row is not None and row.state == "running":
                    progress = row.checkpoint or {}
                    chain = ImageChainState.model_validate(progress.get("image_chain", {}))
                    if (
                        progress.get("chat_admitted")
                        and isinstance(exc, (asyncio.CancelledError, GenerationWorkPaused))
                        and not chain.unknown_submission()
                    ):
                        raise
                    download_failed = isinstance(exc, ImageResultDownloadError) or isinstance(
                        exc.__cause__, ImageResultDownloadError
                    )
                    unknown = download_failed or isinstance(exc, asyncio.CancelledError) or chain.unknown_submission()
                    row.state, row.error = (
                        "unknown" if unknown else "failed",
                        "制作中断，须核对原结果" if unknown else str(exc),
                    )
                    if download_failed:
                        row.checkpoint = {**progress, "failure_code": "result_download_failed"}
                        row.not_before = utc_now() + timedelta(minutes=15)
                        row.error = str(exc)
                    await update_business_steps_in_session(
                        db,
                        user_id,
                        kind="outfit.create",
                        business_ref={"job_id": job_id},
                        state=row.state,
                        error=row.error,
                        failure_code="result_download_failed"
                        if download_failed
                        else "result_unknown"
                        if unknown
                        else "execution_failed",
                    )
                    await db.commit()
            raise


async def _run_queued_creation(user_id: int, job_id: int, *, recovering: bool) -> None:
    # 账户维护结束后从同一任务继续。
    with suppress(GenerationWorkPaused):
        await run_outfit_job(user_id, job_id, recovering=recovering)


def _schedule_creation(user_id: int, job_id: int, *, recovering: bool = False) -> None:
    _QUEUED_CREATIONS.spawn(
        job_id,
        partial(_run_queued_creation, user_id, job_id, recovering=recovering),
        user_id=user_id,
    )


async def outfit_creation_continue_requested(user_id: int, payload: dict) -> None:
    _schedule_creation(user_id, int(payload["job_id"]))


async def recover_chat_outfit_jobs(user_id: int | None = None) -> None:
    async with SESSION_LOCAL() as db:
        query = select(OutfitCreationJob.user_id, OutfitCreationJob.id).where(
            OutfitCreationJob.checkpoint["chat_admitted"].as_boolean().is_(True),
            or_(
                OutfitCreationJob.state.in_(("queued", "running")),
                (OutfitCreationJob.state == "unknown")
                & (OutfitCreationJob.checkpoint["failure_code"].astext == "result_download_failed"),
            ),
            or_(OutfitCreationJob.not_before.is_(None), OutfitCreationJob.not_before <= utc_now()),
        )
        if user_id is not None:
            query = query.where(OutfitCreationJob.user_id == user_id)
        jobs = list(await db.execute(query))
    for owner, job_id in jobs:
        _schedule_creation(owner, job_id, recovering=True)


async def drain_outfit_creations() -> None:
    await _QUEUED_CREATIONS.drain()


async def _hold_outfit_permission(
    db: AsyncSession, user_id: int, row: OutfitCreationJob, reason: str
) -> OutfitCreation:
    row.state, row.stage, row.error = "paused", "confirmation", reason
    row.checkpoint = {**(row.checkpoint or {}), "permission_wait": True}
    await wait_for_media(
        db,
        user_id=user_id,
        owner_kind="outfit.create",
        owner_job_id=row.id,
        dependency_job_id=row.id,
        operation_id=f"outfit:{row.source_key}:continue",
        automatic=row.request_source == "autonomous",
        context={"source": row.request_source},
    )
    await wait_business_media_in_session(db, user_id, "outfit.create", row.id, reason, code="permission_wait")
    await db.commit()
    return _view(row)
