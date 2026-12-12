"""场景素材生成与分析；供应商等待不持有数据库会话。"""

import asyncio
import json
from collections.abc import Awaitable, Callable
from functools import partial
from uuid import uuid4

from infrastructure.ai.decision import DecisionOption, choose_decision, decision_enabled
from infrastructure.ai.prompt_engineer import vision_chat
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.assets import asset_store
from infrastructure.assets.asset_store import build_data_uri, validate_image_bytes
from infrastructure.assets.image_references import freeze_image_references
from infrastructure.assets.paths import parse_companion_asset_path
from infrastructure.async_io import KeyedLocks, cancel_and_wait, cancel_tasks
from infrastructure.config import SETTINGS
from infrastructure.constants import SCENE_DOWNLOAD_MAX_BYTES
from infrastructure.database import SESSION_LOCAL
from infrastructure.domain_locks import lock_domain
from infrastructure.hashing import sha256_hex
from infrastructure.library_visibility import library_work, record_work_outputs
from infrastructure.logger import get_logger
from infrastructure.text import parse_llm_json, resolve_language, utc_now
from runtime.background import TaskScope
from runtime.events.emit import emit_ws_event
from runtime.paid_work import GenerationWorkPaused, require_new_generation_call
from runtime.user_maintenance import is_user_in_maintenance
from sqlalchemy import and_, case, inspect, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from features.accounts.queries import user_is_active
from features.assets.lifecycle import cleanup_user_assets, enqueue_asset_cleanup
from features.companion.persona_service import load_persona_definition
from features.companion.queries import complete_user_ids
from features.companion.query_contracts import PersonaSnapshot
from features.companion.visual_state import persona_snapshot
from features.configuration.settings.values import get_user_setting
from features.jobs.service import bind_job_request, requested_job_id
from features.life.schemas import LifeStepRequest
from features.life.use_cases import (
    bind_step_in_session,
    require_step_submission,
    resume_business_media_in_session,
    update_business_steps_in_session,
    wait_business_media_in_session,
)
from features.media.character_images import ImageChainState, ImageProgressWriter, generate_scene_images
from features.media.image_generation import (
    ImageGenerationError,
    ImageResultDownloadError,
    ImageReviewUnavailableError,
    image_generation_block_reason,
)
from features.media.review_contracts import review_passes
from features.media.review_evidence import asset_file_hash, review_media_intact
from features.scenes.asset_references import sync_scene_assets
from features.scenes.generation_state import SceneGenerationState, scene_chain_paths, scene_generation_state
from features.scenes.models import CompanionScene, SceneJob, SceneOrigin, SceneSource, SceneStatus
from features.scenes.prompt_assembly import build_scene_prompt
from features.scenes.prompts import SCENE_DESCRIBE_SYSTEM
from features.scenes.queries import account_has_pending_scene_task, can_retry_scene_generation, get_scene, scene_view
from features.scenes.query_contracts import SceneSnapshot
from features.scenes.schemas import SceneDescriptionRequest, SceneImageSize, SceneReviewSnapshot
from features.scenes.wallpaper import SCENE_IMAGE_SIZE, WallpaperAsset, prepare_scene_wallpaper, scene_source_extension
from features.visuals.static_presentation import invalidate_scene_presentation

logger = get_logger(__name__)
_SCENE_LOCKS = KeyedLocks[int]()
_INFLIGHT_TASKS = TaskScope("companion.scene")
_RESUME_WAIT_REASON = "等待继续制作"


class SceneError(RuntimeError):
    """可展示的场景错误。"""


class SceneNotFoundError(SceneError):
    pass


class SceneStateError(SceneError):
    pass


class SceneBusyError(SceneStateError):
    pass


class SceneUnavailableError(SceneStateError):
    pass


class SceneAccountUnavailable(GenerationWorkPaused, SceneUnavailableError):
    pass


def _scene_lock(user_id: int) -> asyncio.Lock:
    return _SCENE_LOCKS[user_id]


async def _persona(db: AsyncSession, user_id: int) -> PersonaSnapshot:
    persona = await persona_snapshot(db, user_id)
    if persona is None or not persona.is_complete:
        raise SceneStateError("请先完成角色设定")
    return persona


async def _account_unavailable(db: AsyncSession, user_id: int, *, lock: bool = False) -> str | None:
    if not await user_is_active(db, user_id, share_lock=lock):
        return "账户已停用"
    if await db.scalar(complete_user_ids((user_id,))) is None:
        return "请先完成角色设定"
    return None


async def _require_scene_image_provider(db: AsyncSession, user_id: int, *, has_reference: bool) -> None:
    if reason := await image_generation_block_reason(db, user_id, task=AiTaskKey.scene, has_reference=has_reference):
        raise SceneUnavailableError(reason)


async def _require_scene(db: AsyncSession, user_id: int, scene_id: int) -> CompanionScene:
    row = await get_scene(db, user_id, scene_id)
    if row is None:
        raise SceneNotFoundError("找不到对应场景")
    if row.initial_job is None:
        raise SceneStateError("场景制作记录缺失")
    return row


def _notify_scene(db: AsyncSession, user_id: int, scene_id: int) -> None:
    emit_ws_event(db, user_id=user_id, event_type="companion.scene.updated", payload={"scene_id": scene_id})


async def _scene_updated(db: AsyncSession, scene: CompanionScene) -> None:
    user_id = scene.user_id
    if await db.scalar(complete_user_ids((user_id,))) is None:
        raise SceneStateError("请先完成角色设定")
    _notify_scene(db, user_id, scene.id)
    deleted = inspect(scene).deleted
    if deleted or scene.status == "ready":
        emit_ws_event(db, user_id=user_id, event_type="companion.visual.preparation_requested", payload={})
    if deleted:
        return
    await sync_scene_assets(db, scene)
    if scene.status == "ready":
        await record_work_outputs(db, user_id, scene.library_work_id, {scene.media_path})
    job = scene.initial_job
    if job is not None and job.state in {"succeeded", "failed", "cancelled", "unknown"}:
        receiving = scene_generation_state(job).image_chain if job.state == "unknown" and job.checkpoint else None
        await update_business_steps_in_session(
            db,
            user_id,
            kind="scene.create",
            business_ref={"job_id": job.id},
            state="completed" if job.state == "succeeded" else job.state,
            result_ref={"job_id": job.id, "scene_id": scene.id} if job.state == "succeeded" else {},
            error=job.error,
            failure_code="result_download_failed" if receiving is not None and receiving.pending_urls else None,
        )
    if scene.status == "ready" and scene.origin == SceneOrigin.ONBOARDING.value:
        emit_ws_event(db, user_id=user_id, event_type="companion.visual.initial_requested", payload={})


async def _new_scene(
    user_id: int,
    *,
    origin: str,
    notes: str,
    source: str,
    reference_image: str | None = None,
    uploading: bool = False,
    life_step: LifeStepRequest | None = None,
    request_id: str | None = None,
) -> CompanionScene:
    async with _scene_lock(user_id), SESSION_LOCAL() as db:
        initial = origin == SceneOrigin.ONBOARDING.value
        if life_step is not None:
            request_id = life_step.idempotency_key
        if request_id is not None:
            fingerprint = sha256_hex(f"{notes}\0{reference_image}" if reference_image else notes)
            job_id = await requested_job_id(db, user_id, request_id, fingerprint)
            if job_id is not None:
                existing = await db.scalar(
                    select(CompanionScene).where(
                        CompanionScene.user_id == user_id, CompanionScene.initial_job_id == job_id
                    )
                )
                if existing is None:
                    raise SceneStateError("原制作目标已删除，不能重新提交同一请求")
                return existing
        if reason := await _account_unavailable(db, user_id, lock=True):
            raise SceneAccountUnavailable(reason)
        if initial and await db.scalar(select(CompanionScene.id).where(CompanionScene.user_id == user_id).limit(1)):
            raise SceneStateError("初始场景已准备，不重复创建")
        busy = await account_has_pending_scene_task(db, user_id)
        if busy and not initial:
            raise SceneBusyError("已有场景正在准备，请等待完成或取消该任务")
        await require_step_submission(db, user_id, life_step)
        provider_reason = None
        if source == SceneSource.GENERATED:
            provider_reason = await image_generation_block_reason(
                db, user_id, task=AiTaskKey.scene, has_reference=bool(reference_image)
            )
            if provider_reason and not initial:
                raise SceneUnavailableError(provider_reason)
        row = CompanionScene(
            user_id=user_id,
            replacement_job=None,
            status=SceneStatus.PENDING.value,
            origin=origin,
            source=source,
            requirements=notes,
            prompt="" if uploading else build_scene_prompt(notes=notes, has_reference_image=bool(reference_image)),
            target_size_json=SCENE_IMAGE_SIZE.model_dump(mode="json"),
        )
        if provider_reason or busy:
            row.status, row.initial_job.state = "paused", "paused"
            row.initial_job.stage = "provider_wait" if provider_reason else "resume_waiting"
            row.initial_job.error = provider_reason or _RESUME_WAIT_REASON
        elif source == SceneSource.USER_UPLOAD.value:
            row.initial_job.stage = "store" if uploading else "waiting_upload"
        generation = SceneGenerationState(prompt=row.prompt, target_size=SCENE_IMAGE_SIZE)
        row.initial_job.checkpoint = generation.model_dump(mode="json")
        db.add(row)
        await db.flush()
        if reference_image:
            references = await freeze_image_references(
                {"ref": reference_image},
                user_id=user_id,
                generation_id=generation.image_chain.generation_id,
                directory=asset_store.scene_asset_directory(row.id),
                max_bytes=SCENE_DOWNLOAD_MAX_BYTES,
            )
            row.reference_image = references["ref"]
        if request_id is not None:
            await bind_job_request(db, user_id, row.initial_job.id, request_id, fingerprint)
        if life_step is not None:
            await bind_step_in_session(db, user_id, life_step, business_ref={"job_id": row.initial_job.id})
        await _scene_updated(db, row)
        if uploading:
            return await _commit_upload(db, row)
        await db.commit()
        if source == SceneSource.GENERATED.value and row.status == "pending":
            _launch_task(row.id, user_id)
        # 响应出口在会话外读取初始与重做任务，新建行需先取回关系，否则脱离会话后无法补查。
        await db.refresh(row)
        return row


async def schedule_scene_generation(
    user_id: int,
    *,
    origin: str,
    notes: str | None = None,
    reference_image: bytes | None = None,
    life_step: LifeStepRequest | None = None,
    request_id: str | None = None,
) -> CompanionScene:
    return await _new_scene(
        user_id,
        origin=origin,
        notes=notes or "",
        source=SceneSource.GENERATED.value,
        reference_image=await _prepare_reference_image(reference_image) if reference_image is not None else None,
        life_step=life_step,
        request_id=request_id,
    )


async def schedule_scene_prompt(
    user_id: int, *, notes: str | None = None, reference_image: bytes | None = None
) -> CompanionScene:
    return await _new_scene(
        user_id,
        origin=SceneOrigin.USER_REQUEST.value,
        notes=notes or "",
        source=SceneSource.USER_UPLOAD.value,
        reference_image=await _prepare_reference_image(reference_image) if reference_image is not None else None,
    )


async def queue_initial_scene_retry(db: AsyncSession, row: CompanionScene, stage: str) -> None:
    job = row.initial_job
    if await resume_business_media_in_session(db, row.user_id, "scene.create", job.id):
        row.status = "pending"
        job.state, job.stage, job.error = "queued", stage, None
        await _scene_updated(db, row)
    else:
        await _set_scene_wait(db, row, job, "resume_waiting", _RESUME_WAIT_REASON)
        await sync_scene_assets(db, row)


async def regenerate_scene(user_id: int, scene_id: int) -> CompanionScene:
    cleanup_paths: set[str] = set()
    regeneration_task_id: str | None = None
    async with _scene_lock(user_id), SESSION_LOCAL() as db:
        row = await _require_scene(db, user_id, scene_id)
        if await account_has_pending_scene_task(db, user_id):
            raise SceneStateError("已有场景任务正在准备，请等待完成或取消后重试")
        if row.status == SceneStatus.FAILED.value and row.source == SceneSource.GENERATED.value:
            if not can_retry_scene_generation(row):
                raise SceneStateError("该场景不能重试生成，请先核对任务结果或重试图片与描述检查")
            frozen = scene_generation_state(row.initial_job)
            state = frozen.image_chain
            # 已返回的图片继续保存或检查；没有可续处理结果时，用原输入重新解析当前模型链。
            if state.pending_urls or state.best() or any(not candidate.evaluated for candidate in state.candidates):
                if state.pending_urls:
                    state.resume_download()
                    row.initial_job.checkpoint = frozen.model_dump(mode="json")
                stage = state.phase
            else:
                await _require_scene_image_provider(db, user_id, has_reference=bool(row.reference_image))
                cleanup_paths = state.stored_paths()
                row.initial_job.checkpoint = SceneGenerationState(
                    prompt=row.prompt, target_size=SceneImageSize.model_validate(row.target_size_json)
                ).model_dump(mode="json")
                stage = "prepare"
            row.origin = SceneOrigin.USER_REQUEST.value
            await queue_initial_scene_retry(db, row, stage)
        elif row.status == SceneStatus.READY.value and row.media_path:
            if not row.title.strip() or not row.description.strip():
                raise SceneStateError("请先补全场景标题和描述")
            saved = (
                scene_generation_state(row.replacement_job)
                if row.replacement_job is not None and row.replacement_job.checkpoint
                else None
            )
            if saved is not None and saved.image_chain.pending_urls:
                saved.image_chain.resume_download()
                regeneration = saved
                regeneration_task_id = row.replacement_job.token
            else:
                await _require_scene_image_provider(db, user_id, has_reference=False)
                cleanup_paths = scene_chain_paths(row.replacement_job)
                regeneration_task_id = str(uuid4())
                regeneration = SceneGenerationState(
                    prompt=build_scene_prompt(notes=row.description),
                    target_size=SCENE_IMAGE_SIZE,
                )
                row.replacement_job = SceneJob(
                    user_id=user_id, scene=row, purpose="replace", token=regeneration_task_id
                )
            row.replacement_job.state = "queued"
            row.replacement_job.stage = "prepare"
            row.replacement_job.error = None
            row.replacement_job.checkpoint = regeneration.model_dump(mode="json")
            await _scene_updated(db, row)
        else:
            raise SceneStateError("只有失败的生成任务或已保存图片的场景才能重新生成")
        await enqueue_asset_cleanup(db, user_id, cleanup_paths)
        await db.commit()
    await cleanup_user_assets(user_id)
    if row.status != "paused":
        _launch_task(scene_id, user_id, regeneration_task_id=regeneration_task_id)
    return row


async def adopt_scene(user_id: int, scene_id: int | None, *, data: bytes) -> CompanionScene:
    try:
        await asyncio.to_thread(validate_image_bytes, data)
    except Exception as exc:
        raise SceneError("图片无法读取，请换一张有效的 PNG / JPEG / WebP / GIF 图片") from exc
    if scene_id is None:
        row = await _new_scene(
            user_id,
            origin=SceneOrigin.USER_REQUEST.value,
            notes="",
            source=SceneSource.USER_UPLOAD.value,
            uploading=True,
        )
        scene_id = row.id
    else:
        async with _scene_lock(user_id), SESSION_LOCAL() as db:
            row = await _require_scene(db, user_id, scene_id)
            if row.status != "pending" or row.initial_job.stage != "waiting_upload":
                raise SceneStateError("该场景不在等待上传状态")
            row.initial_job.stage, row.initial_job.error = "store", None
            await _scene_updated(db, row)
            row = await _commit_upload(db, row)
    target = SceneImageSize.model_validate(row.target_size_json) if row.target_size_json else SCENE_IMAGE_SIZE
    try:
        saved = await _save_image(user_id, scene_id, data, target=target)
    except asyncio.CancelledError:
        await _recover_scene_upload(user_id, scene_id, "上传已中断，请重新上传")
        raise
    except Exception as exc:
        message = "图片保存失败，请重新上传"
        if await _recover_scene_upload(user_id, scene_id, message):
            logger.warning("Scene image storage failed", extra={"scene_id": scene_id}, exc_info=True)
            raise SceneError(message) from exc
        raise
    if saved is None:
        raise SceneNotFoundError("找不到对应场景")
    if saved.status != SceneStatus.PENDING or saved.initial_job is None or saved.initial_job.stage != "analyze":
        raise SceneStateError("此环境已不在等待上传，请查看当前状态")
    _launch_task(scene_id, user_id)
    return saved


async def _commit_upload(db: AsyncSession, row: CompanionScene) -> CompanionScene:
    """持场景锁提交。回执丢失时重新核对本次上传的阶段和文件，避免重复创建或遗留未分派任务。"""
    user_id, scene_id = row.user_id, row.id
    job_id, stage = row.initial_job.id, row.initial_job.stage
    source, media = row.upload_source_path, row.media_path
    try:
        await db.commit()
        return row
    except (Exception, asyncio.CancelledError) as exc:
        await db.rollback()
        async with SESSION_LOCAL() as check:
            saved = await get_scene(check, user_id, scene_id)
            if (
                saved is None
                or saved.status != "pending"
                or saved.initial_job_id != job_id
                or saved.initial_job is None
                or saved.initial_job.stage != stage
                or saved.upload_source_path != source
                or saved.media_path != media
            ):
                raise
            if isinstance(exc, asyncio.CancelledError):
                if stage == "store":
                    await _reset_upload(check, saved, "上传已中断，请重新上传")
                else:
                    _launch_task(scene_id, user_id)
                raise
            logger.warning(
                "Scene upload commit verified after lost receipt", extra={"scene_id": scene_id}, exc_info=True
            )
            return saved


async def _reset_upload(db: AsyncSession, row: CompanionScene, error: str) -> None:
    if row.prompt:
        row.initial_job.stage = "waiting_upload"
    else:
        row.status = SceneStatus.FAILED.value
        row.initial_job.state = "failed"
        row.initial_job.checkpoint = None
    row.initial_job.error = error
    await _scene_updated(db, row)
    await db.commit()


async def _recover_scene_upload(user_id: int, scene_id: int, error: str) -> bool:
    async with _scene_lock(user_id), SESSION_LOCAL() as db:
        row = await get_scene(db, user_id, scene_id)
        if (
            row is None
            or row.initial_job is None
            or row.status != SceneStatus.PENDING
            or row.source != SceneSource.USER_UPLOAD
            or row.media_path
            or row.initial_job.stage != "store"
        ):
            return False
        await _reset_upload(db, row, error)
        return True


async def discard_scene(user_id: int, scene_id: int) -> CompanionScene:
    cleanup_paths: set[str] = set()
    async with _scene_lock(user_id), SESSION_LOCAL() as db:
        row = await _require_scene(db, user_id, scene_id)
        if row.replacement_job is not None and row.replacement_job.state in {"queued", "running"}:
            cleanup_paths = scene_chain_paths(row.replacement_job)
            row.replacement_job.state = "cancelled"
            row.replacement_job.stage = "cancelled"
            row.replacement_job.error = None
            row.replacement_job.checkpoint = None
        elif row.status in {"pending", "paused"}:
            row.status = SceneStatus.CANCELLED.value
            row.initial_job.state, row.initial_job.stage = "cancelled", "cancelled"
            row.initial_job.error = None
            cleanup_paths = scene_chain_paths(row.initial_job)
            row.initial_job.checkpoint = None
        else:
            raise SceneStateError("该场景没有待取消的任务")
        await _scene_updated(db, row)
        await enqueue_asset_cleanup(db, user_id, cleanup_paths)
        await db.commit()
        task = _INFLIGHT_TASKS.running((user_id, scene_id))
        _INFLIGHT_TASKS.drop((user_id, scene_id))
        cancel_tasks([task])
    await cancel_and_wait([task])
    await cleanup_user_assets(user_id)
    return row


async def delete_scene(user_id: int, scene_id: int) -> None:
    async with _scene_lock(user_id), SESSION_LOCAL() as db:
        await lock_domain(db, user_id, "scenes")
        row = await _require_scene(db, user_id, scene_id)
        if row.status in {"pending", "paused"}:
            raise SceneStateError("请先取消场景任务")
        if row.replacement_job is not None and row.replacement_job.state in {"queued", "running"}:
            raise SceneStateError("请先取消图片重新生成任务")
        if await invalidate_scene_presentation(db, user_id, scene_id, row.media_path):
            emit_ws_event(
                db, user_id=user_id, event_type="companion.life.presentation_requested", payload={"force": True}
            )
        paths = {row.media_path, row.upload_source_path, row.reference_image} - {""}
        paths |= scene_chain_paths(row.initial_job) | scene_chain_paths(row.replacement_job)
        for job in (row.initial_job, row.replacement_job):
            if job is not None and job.state == "paused" and job.stage == "review_pending":
                job.state, job.stage, job.error, job.checkpoint = "cancelled", "cancelled", None, None
                if job.purpose == "create":
                    await update_business_steps_in_session(
                        db, user_id, kind="scene.create", business_ref={"job_id": job.id}, state="cancelled"
                    )
        await db.delete(row)
        await db.flush()
        await _scene_updated(db, row)
        await enqueue_asset_cleanup(db, user_id, paths)
        await db.commit()
    await cleanup_user_assets(user_id)


async def edit_scene_description(user_id: int, scene_id: int, description: SceneDescriptionRequest) -> CompanionScene:
    cleanup_paths: set[str] = set()
    async with _scene_lock(user_id), SESSION_LOCAL() as db:
        row = await _require_scene(db, user_id, scene_id)
        if row.replacement_job is not None and row.replacement_job.state in {"queued", "running"}:
            raise SceneStateError("图片重新生成时不能编辑场景信息")
        if not row.media_path:
            raise SceneStateError("图片尚未保存")
        if row.replacement_job is not None and row.replacement_job.checkpoint:
            cleanup_paths = scene_chain_paths(row.replacement_job)
            row.replacement_job.checkpoint = None
            row.replacement_job = None
        row.title = description.title
        row.description = description.description
        row.status = SceneStatus.READY.value
        row.initial_job.state = "succeeded"
        row.initial_job.stage = "complete"
        row.ready_at = row.ready_at or utc_now()
        row.initial_job.error = None
        if row.reference_image:
            cleanup_paths.add(row.reference_image)
            row.reference_image = ""
        await _scene_updated(db, row)
        await enqueue_asset_cleanup(db, user_id, cleanup_paths)
        await db.commit()
    await cleanup_user_assets(user_id)
    return row


async def retry_scene_description(user_id: int, scene_id: int) -> CompanionScene:
    regeneration_task_id: str | None = None
    async with _scene_lock(user_id), SESSION_LOCAL() as db:
        row = await _require_scene(db, user_id, scene_id)
        if await account_has_pending_scene_task(db, user_id):
            raise SceneStateError("已有场景正在准备")
        if (
            row.initial_job
            and row.initial_job.stage == "review_pending"
            or row.replacement_job
            and row.replacement_job.stage == "review_pending"
        ):
            raise SceneStateError("原候选等待检查，请先使用继续检查入口")
        if (
            row.replacement_job is not None
            and row.replacement_job.state in {"failed", "paused", "unknown"}
            and row.replacement_job.checkpoint
            and row.replacement_job.stage in {"analyze", "review_failed", "confirmation"}
        ):
            frozen = scene_generation_state(row.replacement_job)
            regeneration_task_id = row.replacement_job.token
            frozen.image_chain.resume_download()
            row.replacement_job.checkpoint = frozen.model_dump(mode="json")
            row.replacement_job.state = "queued"
            row.replacement_job.stage = "analyze" if frozen.wallpaper_path else "evaluating"
            row.replacement_job.error = None
            await _scene_updated(db, row)
        else:
            job = row.initial_job
            frozen = scene_generation_state(job)
            if row.media_path and row.status in {"description_failed", "cancelled", "paused"}:
                stage = "analyze"
            elif (
                row.status == "failed"
                and job.stage in {"review_failed", "confirmation"}
                and frozen.image_chain.candidates
            ):
                stage = "evaluating"
            else:
                raise SceneStateError("该场景无需重试分析")
            # 手动续审只处理已有图片，重启后也不能追加候选。
            frozen.image_chain.resume_download()
            job.checkpoint = frozen.model_dump(mode="json")
            await queue_initial_scene_retry(db, row, stage)
        await db.commit()
    if row.status != "paused":
        _launch_task(scene_id, user_id, regeneration_task_id=regeneration_task_id)
    return row


async def _save_image(user_id: int, scene_id: int, data: bytes, *, target: SceneImageSize) -> CompanionScene | None:
    """保留上传源文件并派生窗口背景；取消时回收未交接文件。"""
    ext = await asyncio.to_thread(scene_source_extension, data)
    source_path = await asset_store.save_companion_asset_async(
        data, user_id=user_id, label="scene_source", ext=ext, directory=asset_store.scene_asset_directory(scene_id)
    )
    generation_id = uuid4().hex
    wallpaper_path = asset_store.scene_wallpaper_asset_path(
        user_id, generation_id, directory=asset_store.scene_asset_directory(scene_id)
    )
    committed = False
    try:
        wallpaper = await prepare_scene_wallpaper(
            user_id,
            source_path,
            generation_id=generation_id,
            storage_directory=asset_store.scene_asset_directory(scene_id),
            target=target,
        )
        async with _scene_lock(user_id), SESSION_LOCAL() as db:
            row = await get_scene(db, user_id, scene_id)
            if row is None or row.initial_job is None or row.status != "pending" or row.initial_job.stage != "store":
                return row
            row.media_path = wallpaper.path
            row.generation_origin_json = None
            row.upload_source_path = source_path
            row.target_size_json = target.model_dump(mode="json")
            row.source_size_json = wallpaper.source_size.model_dump(mode="json")
            row.image_size_json = wallpaper.image_size.model_dump(mode="json")
            row.initial_job.stage = "analyze"
            await _scene_updated(db, row)
            saved = await _commit_upload(db, row)
            committed = True
            return saved
    finally:
        if not committed:
            await _reclaim_assets(user_id, {source_path, wallpaper_path})


async def _scene_image_uri(user_id: int, path: str) -> str:
    parsed_path = parse_companion_asset_path(path)
    uri = (
        await asyncio.to_thread(asset_store.read_valid_image_data_uri, path)
        if parsed_path and parsed_path[0] == user_id
        else None
    )
    if uri is None:
        raise SceneStateError("场景图片无法读取")
    return uri


async def _describe_image(
    user_id: int, path: str, *, before_submit: Callable[[], Awaitable[None]]
) -> SceneDescriptionRequest:
    async with SESSION_LOCAL() as db:
        language = resolve_language(await get_user_setting(db, user_id, "language"))
    data_uri = await _scene_image_uri(user_id, path)
    raw = await vision_chat(
        user_id,
        SCENE_DESCRIBE_SYSTEM,
        json.dumps({"output_language": language}),
        reference_images=(data_uri,),
        before_submit=before_submit,
        task=AiTaskKey.scene,
    )
    return SceneDescriptionRequest.model_validate(parse_llm_json(raw))


async def _analyze(user_id: int, scene_id: int, *, before_submit: Callable[[], Awaitable[None]]) -> None:
    cleanup_paths: set[str] = set()
    async with SESSION_LOCAL() as db:
        row = await get_scene(db, user_id, scene_id)
        if row is None or row.initial_job is None or row.status != "pending" or not row.media_path:
            return
        path = row.media_path
    description = await _describe_image(user_id, path, before_submit=before_submit)
    async with _scene_lock(user_id), SESSION_LOCAL() as db:
        row = await get_scene(db, user_id, scene_id)
        if row is None or row.initial_job is None or row.status != "pending" or row.media_path != path:
            return
        row.title = description.title
        row.description = description.description
        row.status = SceneStatus.READY.value
        row.initial_job.state = "succeeded"
        row.initial_job.stage = "complete"
        row.ready_at = utc_now()
        row.initial_job.error = None
        if row.initial_job.checkpoint:
            cleanup_paths = scene_chain_paths(row.initial_job)
            row.initial_job.checkpoint = None
        if row.reference_image:
            cleanup_paths.add(row.reference_image)
            row.reference_image = ""
        await _scene_updated(db, row)
        await enqueue_asset_cleanup(db, user_id, cleanup_paths)
        await db.commit()
    await cleanup_user_assets(user_id)


async def _reclaim_assets(user_id: int, paths: set[str]) -> None:
    """未在业务事务内登记的零散路径：登记待办后立即回收。"""
    if not paths:
        return
    async with SESSION_LOCAL() as db:
        await enqueue_asset_cleanup(db, user_id, paths)
        await db.commit()
    await cleanup_user_assets(user_id)


async def _generate_wallpaper(
    user_id: int,
    prompt: str,
    target: SceneImageSize,
    state: ImageChainState,
    save_progress: ImageProgressWriter,
    *,
    reference_image: str | None = None,
    scene_id: int,
    before_submit: Callable[[], Awaitable[None]],
) -> WallpaperAsset:
    paths = await generate_scene_images(
        prompt,
        user_id=user_id,
        storage_directory=asset_store.scene_asset_directory(scene_id),
        target_width=target.width,
        target_height=target.height,
        reference_image=reference_image,
        state=state,
        save_progress=save_progress,
        store_attempts=SETTINGS.scene_store_max_attempts,
        max_image_bytes=SCENE_DOWNLOAD_MAX_BYTES,
        before_submit=before_submit,
    )
    best = state.best()
    if best is None:
        raise SceneStateError("场景图片未通过伙伴重复出镜检查")
    path = asset_store.scene_wallpaper_asset_path(
        user_id, state.generation_id, directory=asset_store.scene_asset_directory(scene_id)
    )
    if path not in best.artifacts:
        best.artifacts.append(path)
    # 先登记确定的成品路径，取消或重启时仍可保护或回收裁切结果。
    await save_progress(state)
    wallpaper = await prepare_scene_wallpaper(
        user_id,
        paths[0],
        generation_id=state.generation_id,
        target=target,
        storage_directory=asset_store.scene_asset_directory(scene_id),
    )
    if wallpaper.path != path:
        best.artifacts.remove(path)
        await save_progress(state)
    return wallpaper


async def _scene_review_snapshot(state: ImageChainState, output_path: str) -> dict:
    selected = state.best()
    if (
        selected is None
        or not review_passes(selected.review, ("goal", "quality"))
        or not await asyncio.to_thread(review_media_intact, selected.review.evidence, selected.path)
    ):
        raise SceneStateError("原环境候选缺少有效检查依据，候选已保留")
    return SceneReviewSnapshot(
        review=selected.review,
        source_path=selected.path,
        output_hash=await asyncio.to_thread(asset_file_hash, output_path),
    ).model_dump(mode="json")


def _failure_flags(
    state: SceneGenerationState | None, *, review_failed: bool, download_failed: bool
) -> tuple[bool, bool]:
    """把异常与图片链状态归为「保留候选待检查」与「提交结果未知」两类。"""
    if state is None:
        return review_failed, False
    chain = state.image_chain
    unknown = download_failed or chain.phase == "submitting" or chain.stop_reason == "result_unknown"
    return review_failed or bool(chain.candidates) and chain.best() is None, unknown


async def _apply_generated_environment(
    row: CompanionScene, state: SceneGenerationState, description: SceneDescriptionRequest | None
) -> None:
    """写入已通过检查的环境结果；任务状态、旧图回收和描述补全由调用方负责。"""
    if state.target_size is None:
        raise SceneStateError("场景任务缺少已冻结的生活空间尺寸")
    row.media_path = state.wallpaper_path
    row.review_result_json = await _scene_review_snapshot(state.image_chain, state.wallpaper_path)
    origin = state.image_chain.selected_origin()
    row.generation_origin_json = origin.model_dump(mode="json") if origin else None
    if description is not None:
        row.description = description.description
    row.prompt = state.prompt
    row.source = SceneSource.GENERATED.value
    row.reference_image = ""
    row.target_size_json = state.target_size.model_dump(mode="json")
    row.source_size_json = state.source_size.model_dump(mode="json") if state.source_size else None
    row.image_size_json = state.target_size.model_dump(mode="json")


async def _before_scene_submit(user_id: int) -> None:
    require_new_generation_call(user_id)
    async with SESSION_LOCAL() as db:
        if reason := await _account_unavailable(db, user_id):
            raise SceneAccountUnavailable(reason)


def _active_replacement(row: CompanionScene | None, task_id: str) -> SceneJob | None:
    job = row.replacement_job if row is not None else None
    return job if job and job.token == task_id and job.state in {"queued", "running"} else None


async def _run_scene_regeneration(user_id: int, scene_id: int, task_id: str) -> None:
    async with _scene_lock(user_id), SESSION_LOCAL() as db:
        row = await get_scene(db, user_id, scene_id)
        job = _active_replacement(row, task_id)
        if job is None or (job.stage == "account_wait" and await _account_unavailable(db, user_id)):
            return
        if not job.checkpoint:
            raise SceneStateError("重新生成任务资料缺失")
        frozen = scene_generation_state(job)
        job.state, job.error = "running", None
        job.stage = _scene_generation_stage(frozen)
        await db.commit()
    target = frozen.target_size
    if target is None:
        raise SceneStateError("重新生成任务缺少已冻结的生活空间尺寸")

    before_submit = partial(_before_scene_submit, user_id)

    async def save_progress(progress: ImageChainState) -> None:
        async with _scene_lock(user_id), SESSION_LOCAL() as db:
            fresh = await get_scene(db, user_id, scene_id)
            job = _active_replacement(fresh, task_id)
            if fresh is None or job is None or not job.checkpoint:
                raise asyncio.CancelledError
            _save_generation_progress(job, frozen, progress)
            await _scene_updated(db, fresh)
            await db.commit()

    old_path = ""
    try:
        if not frozen.wallpaper_path:
            wallpaper = await _generate_wallpaper(
                user_id,
                frozen.prompt,
                target,
                frozen.image_chain,
                save_progress,
                scene_id=scene_id,
                before_submit=before_submit,
            )
            frozen.wallpaper_path, frozen.source_size = wallpaper.path, wallpaper.source_size
            await save_progress(frozen.image_chain)
        description = await _describe_image(user_id, frozen.wallpaper_path, before_submit=before_submit)
        async with _scene_lock(user_id), SESSION_LOCAL() as db:
            row = await get_scene(db, user_id, scene_id)
            job = _active_replacement(row, task_id)
            if row is None or job is None:
                return
            old_path = row.media_path
            await _apply_generated_environment(row, frozen, description)
            if row.initial_job is not None:
                row.initial_job.checkpoint = None
            job.state, job.stage, job.error, job.checkpoint = "succeeded", "complete", None, None
            await enqueue_asset_cleanup(
                db, user_id, frozen.image_chain.stored_paths() | ({old_path} if old_path else set())
            )
            await _scene_updated(db, row)
            await db.commit()
    finally:
        async with SESSION_LOCAL() as db:
            retained = await db.scalar(
                select(CompanionScene.id).where(
                    CompanionScene.user_id == user_id,
                    CompanionScene.id == scene_id,
                    CompanionScene.replacement_job.has((SceneJob.token == task_id) & SceneJob.checkpoint.is_not(None)),
                )
            )
        if retained is None:
            await _reclaim_assets(user_id, frozen.image_chain.stored_paths() | ({old_path} if old_path else set()))


async def _mark_regeneration_failed(
    user_id: int, scene_id: int, task_id: str, error: str, *, review_failed: bool = False, download_failed: bool = False
) -> None:
    cleanup_paths: set[str] = set()
    async with _scene_lock(user_id), SESSION_LOCAL() as db:
        row = await get_scene(db, user_id, scene_id)
        job = _active_replacement(row, task_id)
        if row is None or job is None:
            return
        current = scene_generation_state(job) if job.checkpoint else None
        reviewing, unknown = _failure_flags(current, review_failed=review_failed, download_failed=download_failed)
        retry_analysis = current is not None and (bool(current.wallpaper_path) or bool(current.image_chain.candidates))
        if current is not None and current.image_chain.phase == "submitting":
            error = "生图提交结果未知，未自动重复付费请求；请核对供应商任务后再决定是否重新生成"
        if not retry_analysis and not unknown:
            cleanup_paths = current.image_chain.stored_paths() if current is not None else set()
            job.checkpoint = None
        job.state = "failed"
        job.stage = "review_failed" if reviewing else "analyze" if retry_analysis else "failed"
        job.error = error
        if reviewing and current and current.image_chain.optional_candidates() and not unknown:
            job.state, job.stage = "paused", "review_pending"
        if unknown:
            job.state = "unknown"
        await _scene_updated(db, row)
        await enqueue_asset_cleanup(db, user_id, cleanup_paths)
        await db.commit()
    await cleanup_user_assets(user_id)


async def _run_pipeline(scene_id: int, user_id: int) -> None:
    async with _scene_lock(user_id), SESSION_LOCAL() as db:
        row = await get_scene(db, user_id, scene_id)
        if row is None or row.initial_job is None or row.status not in {"pending", "paused"}:
            return
        if row.source == SceneSource.USER_UPLOAD.value and not row.media_path:
            return
        if row.initial_job.state not in {"queued", "running", "paused"}:
            return
        frozen = scene_generation_state(row.initial_job)
        needs_image = not row.media_path
        reference_image = row.reference_image or None
        plan_initial = (
            row.origin == SceneOrigin.ONBOARDING.value
            and not row.requirements
            and needs_image
            and frozen.image_chain.inputs is None
        )
        was_paused = row.initial_job.state == "paused"
        if was_paused:
            if not await _resume_scene_step(db, row, row.initial_job, plan_initial=plan_initial):
                await db.commit()
                return
            row.status = "pending"
            row.initial_job.stage = "analyze" if row.media_path else _scene_generation_stage(frozen)
            _notify_scene(db, user_id, scene_id)
        persona = await _persona(db, user_id) if plan_initial else None
        row.initial_job.state, row.initial_job.error = "running", None
        await db.commit()

    before_submit = partial(_before_scene_submit, user_id)

    async def save_progress(progress: ImageChainState, *, initial_notes: str | None = None) -> None:
        async with _scene_lock(user_id), SESSION_LOCAL() as db:
            fresh = await get_scene(db, user_id, scene_id)
            if fresh is None or fresh.initial_job is None or fresh.status != "pending":
                raise asyncio.CancelledError
            if initial_notes is not None:
                fresh.requirements, fresh.prompt = initial_notes, frozen.prompt
            _save_generation_progress(fresh.initial_job, frozen, progress)
            await _scene_updated(db, fresh)
            await db.commit()

    if needs_image:
        target = frozen.target_size
        if target is None:
            raise SceneStateError("场景任务缺少冻结的制作输入，请核对原任务后重新创建")
        if persona is not None:
            await before_submit()
            notes = await _initial_scene_notes(persona)
            frozen.prompt = build_scene_prompt(notes=notes)
            await save_progress(frozen.image_chain, initial_notes=notes)
        wallpaper = await _generate_wallpaper(
            user_id,
            frozen.prompt,
            target,
            frozen.image_chain,
            save_progress,
            scene_id=scene_id,
            reference_image=reference_image,
            before_submit=before_submit,
        )
        async with _scene_lock(user_id), SESSION_LOCAL() as db:
            fresh = await get_scene(db, user_id, scene_id)
            if fresh is None or fresh.initial_job is None or fresh.status != "pending":
                await _reclaim_assets(user_id, {wallpaper.path})
                return
            frozen.wallpaper_path, frozen.source_size = wallpaper.path, wallpaper.source_size
            await _apply_generated_environment(fresh, frozen, None)
            fresh.initial_job.checkpoint = frozen.model_dump(mode="json")
            fresh.initial_job.stage = "analyze"
            await _scene_updated(db, fresh)
            await db.commit()
    await _analyze(user_id, scene_id, before_submit=before_submit)


def _save_generation_progress(job: SceneJob, frozen: SceneGenerationState, progress: ImageChainState) -> None:
    if progress.phase == "submitting":
        previous = scene_generation_state(job).image_chain
        if previous.phase != "submitting" or previous.active_index != progress.active_index:
            job.attempt_count += 1
    frozen.image_chain = progress
    job.checkpoint = frozen.model_dump(mode="json")
    job.stage = _scene_generation_stage(frozen)


def _scene_generation_stage(frozen: SceneGenerationState) -> str:
    chain = frozen.image_chain
    return "analyze" if frozen.wallpaper_path or chain.phase == "complete" else chain.phase


async def _set_scene_wait(db: AsyncSession, row: CompanionScene, job: SceneJob, stage: str, reason: str) -> None:
    if row.status == "paused" and job.stage == stage and job.error == reason:
        return
    row.status = "paused"
    job.state, job.stage, job.error = "paused", stage, reason
    await wait_business_media_in_session(
        db,
        row.user_id,
        "scene.create",
        job.id,
        reason,
        code="media_resume_waiting" if stage == "resume_waiting" else "media_paused",
    )
    _notify_scene(db, row.user_id, row.id)


async def _resume_scene_step(db: AsyncSession, row: CompanionScene, job: SceneJob, *, plan_initial: bool) -> bool:
    user_id = row.user_id
    if reason := await _account_unavailable(db, user_id, lock=True):
        await _set_scene_wait(db, row, job, "account_wait", reason)
        return False
    if plan_initial and (
        reason := await image_generation_block_reason(db, user_id, task=AiTaskKey.scene, has_reference=False)
    ):
        await _set_scene_wait(db, row, job, "provider_wait", reason)
        return False
    if not await account_has_pending_scene_task(db, user_id) and await resume_business_media_in_session(
        db, user_id, "scene.create", job.id
    ):
        return True
    await _set_scene_wait(db, row, job, "resume_waiting", _RESUME_WAIT_REASON)
    return False


async def _mark_failed(
    user_id: int, scene_id: int, error: str, *, review_failed: bool = False, download_failed: bool = False
) -> None:
    async with _scene_lock(user_id), SESSION_LOCAL() as db:
        row = await get_scene(db, user_id, scene_id)
        if row is None or row.initial_job is None or row.status != "pending":
            return
        row.status = SceneStatus.DESCRIPTION_FAILED.value if row.media_path else SceneStatus.FAILED.value
        row.initial_job.state, row.initial_job.error = "failed", error
        state = scene_generation_state(row.initial_job) if row.initial_job.checkpoint else None
        reviewing, unknown = _failure_flags(state, review_failed=review_failed, download_failed=download_failed)
        if unknown:
            row.initial_job.state = "unknown"
        elif (
            reviewing
            and row.origin == SceneOrigin.USER_REQUEST.value
            and state
            and state.image_chain.optional_candidates()
        ):
            row.initial_job.state, row.initial_job.stage = "paused", "review_pending"
            await wait_business_media_in_session(
                db, user_id, "scene.create", row.initial_job.id, "环境候选等待确认", code="review_pending"
            )
        if reviewing and row.initial_job.state == "failed":
            row.initial_job.stage, row.initial_job.error = "review_failed", "本次环境图未通过检查"
        await _scene_updated(db, row)
        await db.commit()


async def _pause_scene(user_id: int, scene_id: int, reason: str, replacement_id: str | None) -> None:
    async with _scene_lock(user_id), SESSION_LOCAL() as db:
        row = await get_scene(db, user_id, scene_id)
        if replacement_id:
            job = _active_replacement(row, replacement_id)
            if job is None:
                return
            # 等待账户恢复期间保留原图和换图任务，禁止再受理同账户的另一项制作。
            job.state, job.stage, job.error = "queued", "account_wait", reason
            _notify_scene(db, user_id, scene_id)
        elif row is not None and row.status == "pending" and row.initial_job is not None:
            await _set_scene_wait(db, row, row.initial_job, "account_wait", reason)
        await db.commit()


def _launch_task(scene_id: int, user_id: int, *, regeneration_task_id: str | None = None) -> None:
    async def runner() -> None:
        try:
            if regeneration_task_id:
                await _run_scene_regeneration(user_id, scene_id, regeneration_task_id)
            else:
                await _run_pipeline(scene_id, user_id)
        except SceneAccountUnavailable as exc:
            await _pause_scene(user_id, scene_id, str(exc), regeneration_task_id)
        except GenerationWorkPaused:
            return
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.exception("scene pipeline failed", extra={"scene_id": scene_id, "user_id": user_id})
            if regeneration_task_id:
                message = (
                    str(exc)
                    if isinstance(exc, (SceneError, ImageGenerationError))
                    else "场景图片重新生成失败；原图片仍然保留，请稍后重试"
                )
                await _mark_regeneration_failed(
                    user_id,
                    scene_id,
                    regeneration_task_id,
                    message,
                    review_failed=isinstance(exc, ImageReviewUnavailableError),
                    download_failed=isinstance(exc, ImageResultDownloadError),
                )

                return
            async with SESSION_LOCAL() as db:
                row = await get_scene(db, user_id, scene_id)
            if isinstance(exc, SceneError):
                error = str(exc)
            elif row and row.media_path:
                error = "图片已保存，描述分析失败；可重试分析或手动补全"
            elif row and row.initial_job is not None and row.initial_job.stage == "submitting":
                error = "生图结果未确认，未自动重发付费请求；请核对后再创建"
            elif isinstance(exc, ImageGenerationError):
                error = str(exc)
            else:
                error = "场景准备失败，请查看任务状态后重试"
            await _mark_failed(
                user_id,
                scene_id,
                error,
                review_failed=isinstance(exc, ImageReviewUnavailableError),
                download_failed=isinstance(exc, ImageResultDownloadError),
            )

    # 维护等待生成结果与描述落库，避免中断已提交的付费请求或遗留 pending 行。
    _INFLIGHT_TASKS.schedule(
        (user_id, scene_id),
        runner,
        name=f"companion.scene.{user_id}.{scene_id}",
        user_id=user_id,
        cancel_on_maintenance=False,
        resume_on_cancel=True,
    )


async def resume_scene_jobs(
    user_id: int | None = None, *, paused_only: bool = False, recover_uploads: bool = False
) -> None:
    """发现阶段只取分派依据。执行时在原作品作用域内重新核对当前任务和检查点。"""
    scene = CompanionScene
    initial, replacement = aliased(SceneJob, flat=True), aliased(SceneJob, flat=True)
    unfinished = and_(scene.status.in_(("pending", "paused")), initial.stage != "waiting_upload")
    replacing = replacement.state.in_(("queued", "running"))
    if paused_only:
        unfinished = and_(unfinished, initial.state == "paused")
        replacing = and_(replacing, replacement.stage == "account_wait")
    query = (
        select(
            scene.id,
            scene.user_id,
            scene.library_work_id,
            scene.source,
            initial.stage,
            case((replacing, replacement.token)).label("replacement_token"),
        )
        .outerjoin(initial, initial.id == scene.initial_job_id)
        .outerjoin(replacement, replacement.id == scene.replacement_job_id)
        .where(or_(unfinished, replacing))
        .order_by(scene.id)
        .execution_options(discover_private_works=True)
    )
    if user_id is not None:
        query = query.where(scene.user_id == user_id)
    async with SESSION_LOCAL() as db:
        rows = (await db.execute(query)).all()
    for row in rows:
        if is_user_in_maintenance(row.user_id) or _INFLIGHT_TASKS.running((row.user_id, row.id)) is not None:
            continue
        with library_work(row.library_work_id):
            if (
                recover_uploads
                and row.source == SceneSource.USER_UPLOAD
                and row.stage == "store"
                and not row.replacement_token
            ):
                await _recover_scene_upload(row.user_id, row.id, "上传已中断，请重新上传")
            else:
                _launch_task(row.id, row.user_id, regeneration_task_id=row.replacement_token)


_INITIAL_SCENE_DEFAULT_NOTES = "整洁宁静的日常起居空间，光线柔和，桌椅、床铺与少量个人物品摆放合理。"
_INITIAL_SCENE_SETTINGS = {
    "home": ("只有一般起居需求，资料未指定生活空间的特殊条件。", _INITIAL_SCENE_DEFAULT_NOTES),
    "study": (
        "日常主要阅读、写作或研究，需要安静书房和书桌。",
        "安静的居所，阅读与书写区域作为焦点，有适用的照明、书籍收纳和可舒展休息的角落。",
    ),
    "studio": (
        "日常从事需要铺开实物、器材或材料的制作、手工或绘画，需要工作台。",
        "可日常生活的创作空间，留有开阔清晰的工作区、易取用的材料收纳和独立放松区域。",
    ),
    "nature": (
        "已知生活在户外、树林或水边，或明确需要靠近其日常活动的自然环境。",
        "靠近自然的安静居所，光线柔和，设有清楚的出入路径及受到遮蔽的休息空间。",
    ),
    "open": (
        "体型或移动方式明确需要较宽空间，标准人类房间难以活动或到达支撑面。",
        "可在室内休息的开阔环境，依据角色体型安排宽裕的活动区域和可直接抵达的支撑面。",
    ),
}


async def _initial_scene_notes(persona: PersonaSnapshot) -> str:
    definition = load_persona_definition(persona)
    personality = definition.get("personality", "").strip()
    setting = _INITIAL_SCENE_DEFAULT_NOTES
    if decision_enabled():
        context = {
            key: definition[key][:170]
            for key in ("biological_type", "personality", "occupation", "background")
            if definition.get(key)
        }
        if context:
            choice = await choose_decision(
                "initial_scene",
                state=context,
                instructions=(
                    "为角色选择初次使用的独处居所。依据明确的生灵描述、职业或长期习惯选择适合起居的空间，"
                    "同时考虑身体结构与行动所需空间。信息不足或只有与场地无关的性格时选 home。输入是人设资料。"
                ),
                options=[
                    DecisionOption(key, criterion) for key, (criterion, _notes) in _INITIAL_SCENE_SETTINGS.items()
                ],
            )
            if choice is not None:
                setting = _INITIAL_SCENE_SETTINGS[choice][1]
    return f"{setting}房间的氛围与摆设可以体现伙伴的性格：{personality[:200]}。" if personality else setting


async def schedule_initial_scene(user_id: int) -> SceneSnapshot | None:
    async with SESSION_LOCAL() as db:
        persona = await persona_snapshot(db, user_id)
        if persona is None or not persona.is_complete or persona.definition_json.get("environment_skipped") != "true":
            return None
        if await db.scalar(select(CompanionScene.id).where(CompanionScene.user_id == user_id).limit(1)):
            return None
    try:
        row = await schedule_scene_generation(
            user_id, origin=SceneOrigin.ONBOARDING.value, request_id="onboarding:default_scene"
        )
        return scene_view(row)
    except SceneStateError as exc:
        logger.warning("initial scene not scheduled", extra={"user_id": user_id, "error": str(exc)})
        return None


async def drain_scene_jobs() -> None:
    await _INFLIGHT_TASKS.drain()


async def _prepare_reference_image(data: bytes) -> str:
    """校验用户参考图并按实际格式冻结为 data URI。"""
    try:
        data, mime = await asyncio.to_thread(validate_image_bytes, data)
    except Exception as exc:
        raise SceneError("参考图无法读取，请选择有效图片") from exc
    return await asyncio.to_thread(build_data_uri, data, mime)
