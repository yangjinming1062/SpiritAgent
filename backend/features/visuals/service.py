"""影像库的公开操作：制作受理、播放协调与呈现偏好。"""

import asyncio
import hashlib
import json
from collections.abc import Awaitable, Callable
from typing import Literal
from uuid import uuid4

from infrastructure.assets.references import asset_paths
from infrastructure.async_io import KeyedLocks
from infrastructure.database import SESSION_LOCAL
from infrastructure.library_visibility import current_library_work
from infrastructure.text import ensure_utc, utc_now
from runtime.events.emit import emit_ws_event
from runtime.presentation import PlayableSurface, visual_surface_accepts
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from features.appearance.identity import visual_identity_is_current
from features.assets.lifecycle import enqueue_asset_cleanup
from features.companion.proactive_runtime import get_presentation_snapshot
from features.jobs.service import bind_job_assets, bind_job_request, requested_job_id
from features.life.schemas import LifeStepRequest
from features.life.use_cases import presentation_revision_matches, require_step_submission
from features.media.review_evidence import asset_file_hash

from .eligibility import automatic_media_blocks, existing_asset
from .generation import (
    cancel_stored_video_attempt,
    cancel_visual_job,
    cinematic_image_block_reason,
    initialize_visual_video_chain,
    pause_visual_job,
    schedule_visual_job,
)
from .geometry import visual_aspect_ratio
from .image_upgrade import read_upgrade_image
from .life import RECOVERY_PENDING, bind_creation_step, settle_visual_steps
from .models import VisualImportJob, VisualItem, VisualJob, VisualPlayback, VisualPresentation, VisualVersion
from .policy import visual_autonomous_block_reason
from .ports import scene_reference_exists
from .publication import require_source_outfit
from .queries import frozen_stage_reference as _frozen_stage_reference
from .queries import image_upgrade_state, job_view, presentation_state, scene_reference_usable
from .repository import (
    VisualCapabilityError,
    VisualStateError,
    active_pending_command,
    cancel_pending_command,
    clear_pending_command,
    clear_presented_pointers,
    discard_job_draft,
    dispatch_play_command,
    emit_playback_receipt,
    local_presented_frame,
    notify_visuals_updated,
    playback_row,
    presentation_outfit,
    presented_frame,
    presented_item,
    presented_version,
    require_presentation_row,
    resolve_upgrade_playback,
    stage_composition,
    touch_presentation,
    version_view,
    visual_clip_kind,
    visual_is_short_action,
    visual_item,
    visual_job_row,
    visual_playable,
    visual_plays_as_loop,
    visual_progress,
    visual_snapshot,
)
from .schemas import (
    ActorClipRef,
    CinematicSource,
    ComboMaterialRef,
    LocalVisualReceipt,
    PlaybackReceiptKind,
    PlaybackSource,
    PlaybackStatus,
    PresentedScene,
    PresentedVisual,
    SceneMediaRef,
    SceneMediaSource,
    StageComposition,
    StageCompositionLayout,
    StageIntent,
    StagePresentation,
    VisualCreationPlan,
    VisualCreationSource,
    VisualFrameRef,
    VisualImageUpgradeRequest,
    VisualJobProgress,
    VisualJobView,
    VisualMediaKind,
    VisualPlayCommand,
    VisualPresentationView,
    VisualSnapshot,
    VisualUpgradeImageRef,
    carries_character,
    carries_scene,
    video_generation_kind,
    visual_snapshot_hash,
)
from .static_presentation import restore_static_presentation
from .wardrobe import change_outfit, ensure_current_outfit, outfit_reference

_LOCKS = KeyedLocks[int]()


class VisualPresentationConflictError(VisualStateError):
    """判断期间生活或呈现已变化，应按最新状态重评。"""


class VisualRequestConflictError(ValueError):
    """创建请求身份已绑定不同的制作内容或输入；客户端应换新请求身份或重新整理。"""


def _lock(user_id: int) -> asyncio.Lock:
    return _LOCKS[user_id]


def _action_description(snapshot: VisualSnapshot) -> str:
    source = snapshot.source
    if source.kind == "scene":
        return source.scene.title or "环境媒体"
    return f"{source.action.name}：{source.action.motion_description}"


def _with_feedback(snapshot: VisualSnapshot, feedback: str, video_feedback: str) -> VisualSnapshot:
    """要求写回冻结输入对应变体的 feedback 字段。"""

    source = snapshot.source
    return snapshot.model_copy(
        update={"source": source.model_copy(update={"feedback": feedback, "video_feedback": video_feedback})}
    )


def _source_ids(snapshot: VisualSnapshot) -> dict[str, int | None]:
    source = snapshot.source
    return {
        "outfit_id": source.outfit.material_id if source.kind in ("actor", "cinematic") else None,
        "scene_id": source.scene.scene_id if source.kind in ("scene", "cinematic") else None,
        "action_id": source.action.action_id if source.kind in ("actor", "cinematic") else None,
    }


def _progress_duration(snapshot: VisualSnapshot) -> int:
    """环境媒体没有动作时长；沿视频供应商的最短可用档（当前统一 5 秒）。"""

    source = snapshot.source
    return source.action.duration_seconds if source.kind != "scene" else 5


def _progress_plan(snapshot: VisualSnapshot) -> VisualCreationPlan | None:
    source = snapshot.source
    return source.plan if source.kind in ("actor", "cinematic") else None


def _customization_priority(feedback: str | None, video_feedback: str | None) -> Literal["general", "video"]:
    """只有视频要求被修改时，冲突维度才以视频要求为准。"""

    return "video" if (video_feedback or "").strip() and not (feedback or "").strip() else "general"


def _source_image(item: VisualItem) -> str | None:
    """重做沿用的合格起始图：视频是真实输入图，图片是成品本身。"""

    return item.input_image_path if item.media_kind == "video" else item.media_path


def _refresh_stage_composition(
    state: VisualPresentation,
    item: PresentedVisual,
    *,
    selection: str = "base",
    life_revision: int | None = None,
    life_activity_type: str | None = None,
) -> None:
    """开播回执推进基础组合：actor 进入主体层、scene 进入环境层、cinematic 整片接管。

    环境媒体替换环境层时保留主体层；主体媒体替换主体层时保留环境层；完整影像
    同时清空分层引用，短动作结束后回退到 loop 指针恢复分层画面。持续画面的
    选择来源随组合记录：生活驱动的整片记录当时生活修订与活动类别，用户/伙伴
    点播记为 user，普通轮换与恢复回落 base；下一次生活意图变化据此重新核对。
    """

    current = StageComposition.model_validate(state.composition_json) if state.composition_json else None
    static = StagePresentation.model_validate(state.current_static_json) if state.current_static_json else None
    snapshot = visual_snapshot(item)
    src = snapshot.source
    character = carries_character(src)
    outfit = src.outfit if character else presentation_outfit(state)
    scene = (
        src.scene if carries_scene(src) else (static.scene if static else current.scene_material if current else None)
    )
    identity_path = (
        src.identity_path
        if character
        else (static.identity_path if static else current.identity_path if current else None)
    )
    identity_hash = (
        src.identity_hash
        if character
        else (static.identity_hash if static else current.identity_hash if current else None)
    )
    layout = (
        current.layout
        if current is not None
        else StageCompositionLayout(layer_order=["cinematic", "effects"])
        if item.asset_kind == "cinematic"
        else StageCompositionLayout()
    )
    # 生活上下文只挂在生活驱动且持续播放的整片上；短动作与一次性播放不携带。
    is_life_sustained = (
        selection == "life"
        and item.asset_kind == "cinematic"
        and visual_plays_as_loop(item, snapshot)
        and life_revision is not None
        and life_activity_type is not None
    )
    context = (
        {"selection_source": "life", "life_revision": life_revision, "life_activity_type": life_activity_type}
        if is_life_sustained
        else {"selection_source": "user" if selection == "user" else "base"}
    )
    if item.asset_kind == "cinematic":
        state.composition_json = StageComposition(
            mode="cinematic",
            cinematic=ActorClipRef(visual_id=item.id, version=item.version),
            outfit_material=outfit,
            scene_material=scene,
            identity_path=identity_path,
            identity_hash=identity_hash,
            layout=layout,
            **context,
        ).model_dump(mode="json")
        return
    layered = current if current is not None and current.mode == "layered" else None
    actor = layered.actor if layered else None
    scene_visual_id = layered.scene_visual_id if layered else None
    scene_version = layered.scene_version if layered else None
    if item.asset_kind == "actor":
        actor = ActorClipRef(visual_id=item.id, version=item.version)
    else:
        scene_visual_id, scene_version = item.id, item.version
    state.composition_json = StageComposition(
        mode="layered",
        scene_visual_id=scene_visual_id,
        scene_version=scene_version,
        actor=actor,
        outfit_material=outfit,
        scene_material=scene,
        identity_path=identity_path,
        identity_hash=identity_hash,
        layout=layout,
        **{"selection_source": context["selection_source"]},
    ).model_dump(mode="json")


async def _creation_media_kind(
    db: AsyncSession,
    user_id: int,
    snapshot: VisualSnapshot,
    requested: VisualMediaKind | None,
    pending: dict[str, VisualJob],
    progress: VisualJobProgress,
) -> VisualMediaKind:
    kind = requested or "video"
    if kind in pending or snapshot.source.kind != "cinematic":
        return kind
    if kind == "video":
        try:
            await initialize_visual_video_chain(db, user_id, snapshot.source.action.clip_kind, progress)
        except VisualCapabilityError:
            if requested is not None:
                raise
            kind = "image"
        else:
            if snapshot.source.opening_frame or progress.preferred_opening:
                return kind
    if kind not in pending and (reason := await cinematic_image_block_reason(db, user_id)):
        if requested is None and "image" in pending:
            return "image"
        raise VisualCapabilityError(reason)
    return kind


async def create_visual_job(
    user_id: int,
    *,
    snapshot: VisualSnapshot,
    target_kind: VisualMediaKind | None,
    source: VisualCreationSource,
    feedback: str = "",
    video_feedback: str = "",
    request_id: str | None = None,
    life_step: LifeStepRequest | None = None,
    verify_admission: Callable[[AsyncSession, int], Awaitable[None]] | None = None,
    preferred_opening: VisualFrameRef | None = None,
) -> VisualJobView:
    """受理一次新建制作；request_id 作为受理幂等键，重复提交返回同一工作项。"""

    if target_kind not in (None, "image", "video"):
        raise VisualStateError("不支持的影像类型")
    if snapshot.source.analysis_pending:
        raise VisualStateError("影像内容尚未整理完成，请先完成分析")
    if snapshot.source.kind == "scene" and target_kind == "image":
        # 环境静态图就是已就绪素材本身，无需再走制作链。
        raise VisualStateError("环境已有静态图片，只有动态环境需要制作")
    if snapshot.source.kind == "actor" and target_kind == "image":
        raise VisualStateError("透明主体动画须制作视频")
    if life_step is not None and life_step.idempotency_key != request_id:
        raise VisualStateError("生活步骤与制作请求的身份必须一致")
    if source == "stage_preparation" and verify_admission is None:
        raise VisualStateError("整景准备工作项需要核对当前决定")
    if preferred_opening is not None and (
        source != "stage_preparation"
        or target_kind != "video"
        or snapshot.source.kind != "cinematic"
        or snapshot.source.opening_frame is not None
    ):
        raise VisualStateError("已有起始图仅用于未指定接续画面的整景视频准备")
    snapshot = _with_feedback(snapshot, feedback, video_feedback)
    combo_hash = visual_snapshot_hash(snapshot)
    async with _lock(user_id), SESSION_LOCAL() as db:
        await require_presentation_row(db, user_id, lock=True)
        if request_id:
            existing = await _requested_job(db, user_id, request_id, combo_hash)
            if existing is not None:
                if existing.purpose != "create" or (target_kind is not None and existing.target_kind != target_kind):
                    raise VisualRequestConflictError("这个创建请求已经用于另一次制作")
                await bind_creation_step(db, user_id, existing, life_step)
                return await _commit_visual_admission(db, existing, verify_admission)
        await require_source_outfit(db, user_id, snapshot)
        await require_step_submission(db, user_id, life_step)
        pending = await db.scalars(
            select(VisualJob).where(
                VisualJob.user_id == user_id,
                VisualJob.library_work_id == current_library_work(),
                VisualJob.purpose == "create",
                VisualJob.state.in_(("queued", "running", "paused", "unknown")),
                VisualJob.target_kind.in_((target_kind,) if target_kind else ("video", "image")),
                VisualJob.asset_kind == snapshot.kind,
                VisualJob.snapshot_json.contains(
                    {"target_width": snapshot.target_width, "target_height": snapshot.target_height}
                ),
            )
        )
        matching: dict[str, VisualJob] = {}
        for job in pending:
            if visual_snapshot(job) == snapshot:
                matching[job.target_kind] = job
                if job.target_kind == (target_kind or "video"):
                    break
        progress = VisualJobProgress(
            generation_id=uuid4().hex,
            target_width=snapshot.target_width,
            target_height=snapshot.target_height,
            customization_priority=_customization_priority(feedback, video_feedback),
            aspect_ratio=visual_aspect_ratio(snapshot.target_width, snapshot.target_height),
            duration_seconds=_progress_duration(snapshot),
            action_description=_action_description(snapshot),
            creation_plan=_progress_plan(snapshot),
            preferred_opening=preferred_opening,
        )
        target_kind = await _creation_media_kind(db, user_id, snapshot, target_kind, matching, progress)
        if existing := matching.get(target_kind):
            if request_id:
                await bind_job_request(db, user_id, existing.id, request_id, combo_hash)
            await bind_creation_step(db, user_id, existing, life_step)
            return await _commit_visual_admission(db, existing, verify_admission)
        progress.image_only = target_kind == "image"
        job = VisualJob(
            user_id=user_id,
            purpose="create",
            request_source=source,
            target_kind=target_kind,
            asset_kind=snapshot.kind,
            snapshot_json=snapshot.model_dump(mode="json"),
            **_source_ids(snapshot),
            feedback=feedback,
            video_feedback=video_feedback,
            state="queued",
            stage="prepare",
            checkpoint=progress.model_dump(mode="json"),
        )
        db.add(job)
        await db.flush()
        await bind_job_assets(
            db,
            user_id,
            job.id,
            asset_paths([job.snapshot_json, preferred_opening.model_dump() if preferred_opening else None], user_id),
            "input",
        )
        if request_id:
            await bind_job_request(db, user_id, job.id, request_id, combo_hash)
        await bind_creation_step(db, user_id, job, life_step)
        await notify_visuals_updated(db, user_id)
        view = await _commit_visual_admission(db, job, verify_admission)
    schedule_visual_job(user_id, job.id)
    return view


async def _commit_visual_admission(
    db: AsyncSession, job: VisualJob, verify_admission: Callable[[AsyncSession, int], Awaitable[None]] | None
) -> VisualJobView:
    view = await job_view(db, job)
    if verify_admission is not None:
        # 外键和素材引用先落入事务，核对执行资格之后只提交。
        await db.flush()
        await verify_admission(db, job.id)
    await db.commit()
    return view


async def _requested_job(db: AsyncSession, user_id: int, request_id: str, fingerprint: str) -> VisualJob | None:
    try:
        job_id = await requested_job_id(db, user_id, request_id, fingerprint)
    except ValueError as exc:
        raise VisualRequestConflictError(str(exc)) from exc
    if job_id is None:
        return None
    return await db.scalar(select(VisualJob).where(VisualJob.user_id == user_id, VisualJob.id == job_id))


async def _active_target_job(
    db: AsyncSession, user_id: int, visual_id: int, *, exclude_job_id: int | None = None
) -> VisualJob | None:
    query = select(VisualJob).where(
        VisualJob.user_id == user_id,
        VisualJob.target_visual_id == visual_id,
        VisualJob.state.in_(("queued", "running", "paused", "unknown")),
    )
    if exclude_job_id is not None:
        query = query.where(VisualJob.id != exclude_job_id)
    return await db.scalar(query.order_by(VisualJob.id.desc()).limit(1))


async def upgrade_image_to_video(user_id: int, visual_id: int, body: VisualImageUpgradeRequest) -> VisualJobView:
    """冻结选中的照片及用户要求，在原作品上登记异步视频制作。"""

    request_id = f"upgrade:{body.request_id}"
    fingerprint = hashlib.sha256(
        json.dumps([visual_id, body.expected_version, body.description], ensure_ascii=False).encode()
    ).hexdigest()
    async with _lock(user_id), SESSION_LOCAL() as db:
        await require_presentation_row(db, user_id, lock=True)
        if existing := await _requested_job(db, user_id, request_id, fingerprint):
            return await job_view(db, existing)
        item = await visual_item(db, user_id, visual_id, lock=True)
        if item.version != body.expected_version:
            raise VisualRequestConflictError("影像版本已更新，请刷新后再升级")
        if pending := await _active_target_job(db, user_id, visual_id):
            if (
                pending.purpose != "upgrade"
                or pending.expected_version != item.version
                or (pending.video_feedback != body.description)
            ):
                raise VisualRequestConflictError("这张图片已有制作任务，请先查看该任务")
            await bind_job_request(db, user_id, pending.id, request_id, fingerprint)
            return await _commit_visual_admission(db, pending, None)
        snapshot = visual_snapshot(item)
        source = snapshot.source
        await require_source_outfit(db, user_id, snapshot)
        analysis = await db.scalar(
            select(VisualImportJob).where(VisualImportJob.user_id == user_id, VisualImportJob.visual_id == visual_id)
        )
        state = image_upgrade_state(item, snapshot, analysis)
        if state != "available" or source.kind not in {"cinematic", "scene"} or item.current_version_id is None:
            reason = {
                "analysis_required": "请先完成图片的素材分析与确认",
                "animated": "多帧动图已经有连续画面，只能升级静态图片",
                "image_unavailable": "原图文件无法读取",
            }.get(state, "这份影像无法升级成视频")
            raise VisualStateError(reason)
        if not await scene_reference_usable(db, user_id, source.scene):
            raise VisualStateError("原图关联的环境素材不可用，请先确认环境")
        if source.kind == "cinematic" and not await visual_identity_is_current(db, user_id, source.identity):
            raise VisualStateError("原图中的伙伴形象已更新，无法按原身份制作")
        opening = VisualUpgradeImageRef(
            version_id=item.current_version_id,
            path=item.media_path,
            content_hash=item.content_hash,
            usage=source.media_semantics if source.kind == "cinematic" else None,
        )
        await asyncio.to_thread(read_upgrade_image, opening)
        update = {
            "image_upgrade": opening,
            "presentation_approved": False,
            "video_feedback": body.description,
        }
        if source.kind == "cinematic":
            update.update(opening_frame=None, delivery_first_frame=None)
        else:
            update["clip_kind"] = "loop"
        snapshot = VisualSnapshot(
            source=source.model_copy(update=update), target_width=item.width, target_height=item.height
        )
        progress = VisualJobProgress(
            generation_id=uuid4().hex,
            customization_priority="video",
            target_width=item.width,
            target_height=item.height,
            aspect_ratio=visual_aspect_ratio(item.width, item.height),
            duration_seconds=_progress_duration(snapshot),
            action_description=_action_description(snapshot),
            creation_plan=_progress_plan(snapshot),
            pose_path=opening.path,
        )
        await initialize_visual_video_chain(db, user_id, video_generation_kind(snapshot.source), progress)
        job = VisualJob(
            user_id=user_id,
            target_visual_id=visual_id,
            purpose="upgrade",
            request_source="user_requested",
            expected_version=item.version,
            target_kind="video",
            asset_kind=snapshot.kind,
            outfit_id=item.outfit_id,
            scene_id=item.scene_id,
            action_id=item.action_id,
            feedback=source.feedback,
            result_image_id=visual_id,
            result_image_version_id=opening.version_id,
            snapshot_json=snapshot.model_dump(mode="json"),
            checkpoint=progress.model_dump(mode="json"),
            video_feedback=body.description,
            state="queued",
            stage="prepare",
        )
        db.add(job)
        await db.flush()
        await bind_job_assets(db, user_id, job.id, asset_paths(job.snapshot_json, user_id), "input")
        await bind_job_request(db, user_id, job.id, request_id, fingerprint)
        await notify_visuals_updated(db, user_id)
        view = await _commit_visual_admission(db, job, None)
    schedule_visual_job(user_id, job.id)
    return view


async def regenerate_visual(
    user_id: int,
    visual_id: int,
    *,
    expected_version: int,
    feedback: str | None = None,
    video_feedback: str | None = None,
) -> VisualJobView:
    """重做所选影像：沿用冻结组合与已保存要求，通用要求会重新准备起始画面。"""

    async with _lock(user_id), SESSION_LOCAL() as db:
        await require_presentation_row(db, user_id, lock=True)
        item = await visual_item(db, user_id, visual_id, lock=True)
        if item.version != expected_version:
            raise VisualStateError("影像已按新版本更新，请刷新后重试")
        snapshot = visual_snapshot(item)
        await require_source_outfit(db, user_id, snapshot)
        if not visual_playable(item) and snapshot.source.image_upgrade is None:
            raise VisualStateError("影像文件缺失，无法重做")
        if snapshot.source.analysis_pending:
            raise VisualStateError("影像内容尚未整理完成，请先完成分析")
        if snapshot.source.kind == "scene" and item.media_kind == "image":
            raise VisualStateError("环境静态图片是环境素材本身，请在环境库中重做")
        source_image = _source_image(item)
        general = snapshot.source.feedback if feedback is None else feedback.strip()
        video_requirements = snapshot.source.video_feedback if video_feedback is None else video_feedback.strip()
        changed_general = general != snapshot.source.feedback
        snapshot = _with_feedback(snapshot, general, video_requirements)
        pending = await _active_target_job(db, user_id, item.id)
        if pending is not None:
            if pending.purpose == "upgrade":
                raise VisualStateError("这张图片正在升级，请先处理当前制作")
            return await job_view(db, pending)
        reuse = item.media_kind == "video" and not changed_general and source_image is not None
        original = snapshot.source.image_upgrade
        if original is not None:
            await asyncio.to_thread(read_upgrade_image, original)
            source_image, reuse = original.path, True
        fixed_redo_opening = None
        opening_item_id = item.id if original is not None else None
        opening_version_id = original.version_id if original is not None else None
        if (
            original is None
            and reuse
            and source_image
            and isinstance(snapshot.source, CinematicSource)
            and video_generation_kind(snapshot.source) == "loop"
        ):
            opening_version_id = item.input_image_version_id
            opening_hash = item.input_image_hash
            opening = await db.execute(
                select(VisualVersion.visual_id, VisualVersion.media_path).where(
                    VisualVersion.user_id == user_id,
                    VisualVersion.visual_id == item.input_image_id,
                    VisualVersion.id == opening_version_id,
                    VisualVersion.media_kind == "image",
                    VisualVersion.content_hash == opening_hash,
                )
            )
            if (version := opening.one_or_none()) is None or opening_hash is None:
                raise VisualStateError("无法确认视频原来的起始画面")
            # 同哈希的首帧可在入库时去重到另一文件，以已绑定图片版本的路径为准。
            opening_item_id, source_image = version
            fixed_redo_opening = VisualFrameRef(path=source_image, content_hash=opening_hash)
        progress = VisualJobProgress(
            generation_id=uuid4().hex,
            target_width=snapshot.target_width,
            target_height=snapshot.target_height,
            customization_priority=_customization_priority(feedback, video_feedback),
            image_only=item.media_kind == "image",
            aspect_ratio=visual_aspect_ratio(snapshot.target_width, snapshot.target_height),
            duration_seconds=_progress_duration(snapshot),
            action_description=_action_description(snapshot),
            creation_plan=None if item.media_kind == "image" or changed_general else _progress_plan(snapshot),
            previous_pose_path=source_image if item.media_kind == "video" and not reuse else None,
            fixed_redo_opening=fixed_redo_opening,
            pose_path=source_image if reuse else "",
            image_confirmed=reuse,
            regenerate_image=False,
        )
        job = VisualJob(
            user_id=user_id,
            target_visual_id=item.id,
            purpose="regenerate",
            request_source="user_requested",
            target_kind=item.media_kind,
            expected_version=expected_version,
            asset_kind=snapshot.kind,
            snapshot_json=snapshot.model_dump(mode="json"),
            result_image_id=opening_item_id,
            result_image_version_id=opening_version_id,
            outfit_id=item.outfit_id,
            scene_id=item.scene_id,
            action_id=item.action_id,
            feedback=general,
            video_feedback=video_requirements,
            state="queued",
            stage="prepare",
            checkpoint=progress.model_dump(mode="json"),
        )
        db.add(job)
        await db.flush()
        await bind_job_assets(
            db,
            user_id,
            job.id,
            asset_paths([job.snapshot_json, fixed_redo_opening.path if fixed_redo_opening else None], user_id),
            "input",
        )
        await notify_visuals_updated(db, user_id)
        view = await job_view(db, job)
        await db.commit()
    schedule_visual_job(user_id, job.id)
    return view


async def _life_context_is_current(
    db: AsyncSession, user_id: int, state: VisualPresentation, life_revision: int | None, life_activity_type: str | None
) -> bool:
    """生活驱动画面只能在其冻结的意图仍是当前意图时恢复或开播。"""

    intent = state.intent_json
    return bool(
        isinstance(intent, dict)
        and intent.get("activity_kind") != "intent"
        and intent.get("activity_type") != "idle"
        and intent.get("life_revision") == life_revision
        and intent.get("activity_type") == life_activity_type
        and await presentation_revision_matches(db, user_id, life_revision)
    )


async def _life_playback_is_current(
    db: AsyncSession, user_id: int, state: VisualPresentation, play: VisualPlayback
) -> bool:
    if play.selection != "life":
        return True
    return await _life_context_is_current(db, user_id, state, play.life_revision, play.life_activity_type)


async def play_visual(
    user_id: int,
    visual_id: int,
    *,
    source: PlaybackSource,
    origin: Literal["user", "life"] | None = None,
    version: int | None = None,
    play_once: bool = False,
    expected_state_revision: int | None = None,
    expected_life_revision: int | None = None,
) -> VisualPlayCommand:
    if play_once and source != "manual":
        raise VisualStateError("播放一次仅用于用户点播")
    async with SESSION_LOCAL() as db:
        state = await require_presentation_row(db, user_id, lock=True)
        if (expected_state_revision is not None and state.state_revision != expected_state_revision) or (
            expected_life_revision is not None
            and not await presentation_revision_matches(db, user_id, expected_life_revision)
        ):
            raise VisualPresentationConflictError("活动或呈现已变化，请重新判断")
        current = await visual_item(db, user_id, visual_id)
        item: VisualItem | PresentedVisual = current
        version_id = current.current_version_id
        if version is not None and version != item.version:
            selected = await db.scalar(
                select(VisualVersion).where(
                    VisualVersion.visual_id == visual_id,
                    VisualVersion.user_id == user_id,
                    VisualVersion.number == version,
                    VisualVersion.removed_at.is_(None),
                )
            )
            if selected is None:
                raise VisualStateError("影像版本已不可用，请刷新后重试")
            item, version_id = version_view(item, selected), selected.id
        if version_id is not None and (item is current or item.media_kind == "image"):
            item, version_id = await resolve_upgrade_playback(db, current, item, version_id)
        if not visual_playable(item):
            raise VisualStateError("影像文件缺失，请重新制作")
        snapshot = visual_snapshot(item)
        if not snapshot.source.presentation_approved:
            raise VisualStateError("影像尚未通过呈现审核，可在影像库中预览")
        # 生活导演点播必须由当前有效意图驱动：生活已推进时不受理旧意图的选择。
        intent_revision: int | None = None
        intent_activity: str | None = None
        if source == "life":
            if origin != "life":
                raise VisualStateError("生活演出必须由舞台意图驱动")
            intent = StageIntent.model_validate(state.intent_json) if state.intent_json else None
            if intent is None or intent.life_revision != expected_life_revision:
                raise VisualPresentationConflictError("活动或呈现已变化，请重新判断")
            if intent.activity_kind == "intent" or intent.activity_type == "idle":
                raise VisualPresentationConflictError("当前没有可呈现的进行中活动")
            if not await presentation_revision_matches(db, user_id, intent.life_revision):
                raise VisualPresentationConflictError("活动或呈现已变化，请重新判断")
            intent_revision = intent.life_revision
            intent_activity = intent.activity_type
        selection = (
            "life"
            if source == "life"
            else "user"
            if source in ("manual", "autonomous") and origin == "user"
            else "base"
        )
        if source == "autonomous":
            blocked = await visual_autonomous_block_reason(db, state, item)
            if blocked is not None:
                raise VisualStateError(f"当前不适合自主播放：{blocked}")
        if source in ("manual", "autonomous", "life"):
            _require_stage_media_match(snapshot, _frozen_stage_reference(state))
        if source in ("autonomous", "life"):
            media_source = snapshot.source
            semantics = getattr(media_source, "media_semantics", None)
            if item.asset_kind == "cinematic" and semantics is not None and "waking" in semantics.semantic_tags:
                raise VisualStateError("起身视频需要接续本次实际显示的安睡画面")
            action = getattr(media_source, "action", None)
            if automatic_media_blocks(
                media_kind=item.media_kind,
                asset_kind=item.asset_kind,
                media_path=item.media_path,
                auto_selectable=semantics.auto_selectable if semantics is not None else None,
                clip_kind=visual_clip_kind(item, snapshot),
                body=item.body_json,
                presentation_approved=media_source.presentation_approved,
                review_result=snapshot.review_result,
                reference_source=media_source.model_dump(mode="json"),
                media_content_hash=item.content_hash,
                scene_reference=getattr(media_source, "scene", None) is not None,
                action_clip_kind=action.clip_kind if action else None,
            ):
                raise VisualStateError("这个版本暂不支持自动演出，可以在影像库预览")
        _play, command = await dispatch_play_command(
            db,
            user_id,
            item,
            source=source,
            version_id=version_id,
            snapshot=snapshot,
            selection=selection,
            play_once=play_once,
            life_revision=intent_revision,
            life_activity_type=intent_activity,
        )
        await db.commit()
        return command


async def _validate_default_wallpaper(db: AsyncSession, state: VisualPresentation, item: VisualItem) -> VisualSnapshot:
    """核对用户指定的默认壁纸；显式选择仍须通过呈现安全边界。"""

    if item.status != "ready" or item.current_version is None:
        raise VisualStateError("影像当前版本尚未就绪")
    if item.asset_kind not in {"scene", "cinematic"}:
        raise VisualStateError("只有环境或完整场景影像可以作为默认壁纸")
    if not visual_playable(item):
        raise VisualStateError("影像文件缺失，请重新制作")

    snapshot = visual_snapshot(item)
    source = snapshot.source
    if not isinstance(source, (CinematicSource, SceneMediaSource)) or not source.presentation_approved:
        raise VisualStateError("影像尚未通过呈现审核，可在影像库中预览")
    if not (source.image_upgrade or visual_plays_as_loop(item, snapshot)):
        raise VisualStateError("一次性动作不能作为默认壁纸")

    scene = source.scene
    if not existing_asset(scene.path):
        raise VisualStateError("默认壁纸的环境素材不可用")
    if scene.scene_id is not None and not await scene_reference_exists(db, state.user_id, scene.scene_id):
        raise VisualStateError("默认壁纸引用的环境已失效")
    if isinstance(source, CinematicSource):
        if (
            not await visual_identity_is_current(db, state.user_id, source.identity, fullbody_path=source.identity_path)
            or await asyncio.to_thread(asset_file_hash, source.identity_path) != source.identity_hash
        ):
            raise VisualStateError("这份影像与伙伴当前形象不符，请重新制作")
        outfit = await outfit_reference(db, state.user_id, source.outfit.material_id)
        if outfit is None or outfit.path != source.outfit.path or outfit.content_hash != source.outfit.content_hash:
            raise VisualStateError("这份影像关联的造型已不可用")
    return snapshot


def _require_stage_media_match(snapshot: VisualSnapshot, reference: tuple[ComboMaterialRef | None, str | None]) -> None:
    """客户端导演点播只允许当前舞台身份与造型的媒体，避免旧造型画面混入当前呈现。"""

    source = snapshot.source
    if source.kind == "scene" or (source.kind == "analysis" and source.asset_kind == "scene"):
        return
    outfit, identity_hash = reference
    if outfit is None or identity_hash is None:
        raise VisualStateError("当前舞台尚未准备好，请稍后再试")
    if source.identity_hash != identity_hash:
        raise VisualStateError("这份影像与伙伴当前形象不符，请重新制作")
    if (
        source.outfit is None
        or source.outfit.material_id != outfit.material_id
        or source.outfit.content_hash != outfit.content_hash
    ):
        raise VisualStateError("这份影像与当前穿着的造型不符，请先换装或重新制作")


async def _playback_is_current(
    db: AsyncSession, state: VisualPresentation, play: VisualPlayback, item: PresentedVisual | None
) -> bool:
    presentation = get_presentation_snapshot(state.user_id)
    return (
        presentation is not None
        and presentation.revision == play.presentation_epoch == state.presentation_epoch
        and play.state_revision == state.state_revision
        and ensure_utc(play.expires_at) > utc_now()
        and item is not None
        and item.version == play.visual_version
        and _playback_outfit_matches(state, item)
        and visual_surface_accepts(presentation.surface, item.asset_kind)
        and bool(play.snapshot_json)
        and play.snapshot_json.get("target_surface") == presentation.surface
        and (presentation.surface != "desktop" or state.default_visual_id is None or play.source != "restore")
        and await _life_playback_is_current(db, state.user_id, state, play)
    )


def _playback_outfit_matches(state: VisualPresentation, item: PresentedVisual) -> bool:
    try:
        _require_stage_media_match(visual_snapshot(item), _frozen_stage_reference(state))
    except VisualStateError:
        return False
    return True


async def claim_playback(user_id: int, play_id: str, *, client_id: str, target_surface: PlayableSurface) -> bool:
    async with _lock(user_id), SESSION_LOCAL() as db:
        state = await require_presentation_row(db, user_id, lock=True)
        play = await playback_row(db, user_id, play_id)
        if play.status not in {"queued", "claimed"}:
            return False
        if ensure_utc(play.expires_at) <= utc_now():
            play.status = "expired"
            play.error = "播放指令已过期，请重新播放"
            emit_playback_receipt(db, user_id, play_id, "expired", None)
            clear_pending_command(state, play_id)
            await db.commit()
            return False
        if play.client_id is not None and play.client_id != client_id:
            return False
        frozen_surface = (play.snapshot_json or {}).get("target_surface")
        if frozen_surface != target_surface:
            return False
        item = await presented_version(db, user_id, play.version_id)
        stale = not await _playback_is_current(db, state, play, item)
        blocked = None
        if not stale and item is not None and play.source == "autonomous":
            blocked = await visual_autonomous_block_reason(db, state, item, excluded_play_id=play.play_id)
        if stale or blocked is not None:
            play.status = "expired"
            play.error = "播放指令已过期，请重新播放" if stale else f"当前不适合自主播放：{blocked}"
            emit_playback_receipt(db, user_id, play_id, "expired", None)
            clear_pending_command(state, play_id)
            await db.commit()
            return False
        play.client_id = client_id
        play.status = "claimed"
        await db.commit()
        return True


async def restore_presentation(user_id: int) -> VisualPlayCommand | None:
    """恢复持续呈现，不重播旧短动作，也不开始制作。"""
    async with _lock(user_id), SESSION_LOCAL() as db:
        presence = get_presentation_snapshot(user_id)
        if presence is None or presence.surface == "none":
            raise VisualStateError("桌面呈现上下文尚未就绪")
        state = await ensure_current_outfit(db, user_id)
        wallpaper_configured = presence.surface == "desktop" and state.default_visual_id is not None
        if state.pending_command_json:
            pending = active_pending_command(state)
            if (
                pending is not None
                and visual_surface_accepts(presence.surface, pending.asset_kind)
                and pending.target_surface == presence.surface
                and pending.presentation_epoch == presence.revision
                and pending.state_revision == state.state_revision
                and (not wallpaper_configured or pending.source != "restore")
            ):
                pending_is_life = pending.source == "life" or (
                    pending.composition is not None and pending.composition.selection_source == "life"
                )
                pending_play = await db.scalar(
                    select(VisualPlayback).where(
                        VisualPlayback.user_id == user_id, VisualPlayback.play_id == pending.play_id
                    )
                )
                if not pending_is_life or (
                    pending_play is not None
                    and pending_play.status in {"queued", "claimed"}
                    and await _life_playback_is_current(db, user_id, state, pending_play)
                ):
                    return pending
            await cancel_pending_command(db, state)
        if wallpaper_configured:
            if state.pending_static_json is not None:
                await restore_static_presentation(db, user_id, state, presentation_epoch=presence.revision)
            await db.commit()
            return None
        if await restore_static_presentation(db, user_id, state, presentation_epoch=presence.revision):
            await db.commit()
            return None
        composition = stage_composition(state)
        if (
            composition is not None
            and composition.selection_source == "life"
            and not await _life_context_is_current(
                db, user_id, state, composition.life_revision, composition.life_activity_type
            )
        ):
            # 已结束的生活整片不能作为恢复目标；清掉失效指针后由客户端按当前目录
            # 解析普通基础舞台，避免重连再次派发同一段旧活动影像。
            state.composition_json = StageComposition(
                mode="layered",
                outfit_material=composition.outfit_material,
                scene_material=composition.scene_material,
                identity_path=composition.identity_path,
                identity_hash=composition.identity_hash,
                layout=StageCompositionLayout(),
                selection_source="base",
            ).model_dump(mode="json")
            clear_presented_pointers(state)
            await touch_presentation(db, user_id)
            await db.commit()
            return None
        version_id = (
            state.current_version_id
            if presence.surface == "sprite"
            else state.loop_version_id or state.current_version_id
        )
        if presence.surface == "sprite" and composition is not None and composition.actor is not None:
            version_id = await db.scalar(
                select(VisualVersion.id).where(
                    VisualVersion.user_id == user_id,
                    VisualVersion.visual_id == composition.actor.visual_id,
                    VisualVersion.number == composition.actor.version,
                )
            )
        if version_id is None:
            await db.commit()
            return None
        item = await presented_version(db, user_id, version_id)
        if (
            item is None
            or not visual_surface_accepts(presence.surface, item.asset_kind)
            or not _playback_outfit_matches(state, item)
        ):
            await db.commit()
            return None
        if item.asset_kind == "cinematic" and composition is not None and composition.mode == "layered":
            # 分层组合由当前活动与环境重选整片。
            await db.commit()
            return None
        if visual_is_short_action(item) and not (
            version_id == state.loop_version_id and visual_snapshot(item).source.image_upgrade
        ):
            if state.loop_version_id is None and visual_snapshot(item).source.image_upgrade:
                return None
            version_id = state.loop_version_id or item.input_image_version_id
            if version_id is None:
                return None
            item = await presented_version(db, user_id, version_id)
            if (
                item is None
                or (visual_is_short_action(item) and not visual_snapshot(item).source.image_upgrade)
                or not visual_surface_accepts(presence.surface, item.asset_kind)
            ):
                return None
        # 恢复沿用组合既有选择来源与生活上下文：生活驱动的整片持续画面在恢复后
        # 仍按生活演出核对，用户手选画面保持 user；恢复动作本身不重置来源。
        restored_selection = "base"
        restored_life_revision = None
        restored_life_activity = None
        if (
            composition is not None
            and item.asset_kind == "cinematic"
            and composition.cinematic is not None
            and composition.cinematic.visual_id == item.id
            and composition.cinematic.version == item.version
            and composition.selection_source in ("life", "user")
        ):
            restored_selection = composition.selection_source
            restored_life_revision = composition.life_revision if composition.selection_source == "life" else None
            restored_life_activity = composition.life_activity_type if composition.selection_source == "life" else None
        current = await visual_item(db, user_id, item.id)
        item, version_id = await resolve_upgrade_playback(db, current, item, version_id)
        if not visual_playable(item):
            raise VisualStateError("恢复的影像文件缺失")
        _play, command = await dispatch_play_command(
            db,
            user_id,
            item,
            source="restore",
            version_id=version_id,
            selection=restored_selection,
            life_revision=restored_life_revision,
            life_activity_type=restored_life_activity,
        )
        await db.commit()
        return command


async def record_playback(
    user_id: int,
    play_id: str,
    *,
    status: PlaybackStatus | Literal["interrupted"],
    receipt_kind: PlaybackReceiptKind | None = None,
    client_id: str | None = None,
    error: str | None = None,
) -> None:
    """记录实际播放回执；静态投影如实记账，不冒充动作执行。中断按失败终态入账。"""

    if status not in {"started", "finished", "failed", "expired", "interrupted"}:
        raise VisualStateError("不支持的播放回执状态")
    terminal: PlaybackStatus = "failed" if status == "interrupted" else status
    async with _lock(user_id), SESSION_LOCAL() as db:
        state = await require_presentation_row(db, user_id, lock=True)
        play = await playback_row(db, user_id, play_id)
        if not client_id or play.client_id != client_id:
            raise VisualStateError("这个播放由其他设备处理")
        if play.status in {"finished", "failed", "expired"}:
            return
        if status == "started":
            if play.status == "started":
                return
            item = await presented_version(db, user_id, play.version_id)
            if item is None or play.status != "claimed" or not await _playback_is_current(db, state, play, item):
                raise VisualStateError("播放指令已失效，不能记录为已呈现")
            if receipt_kind != item.media_kind:
                raise VisualStateError("播放回执与当前呈现方式不一致")
            frozen = PresentedVisual.model_validate(play.snapshot_json).model_copy(
                update={
                    "title": item.title,
                    "description": item.description,
                    "receipt_kind": receipt_kind,
                    "presentation_epoch": play.presentation_epoch,
                }
            )
            snapshot = visual_snapshot(frozen)
            continuous = play.selection != "temporary" and visual_plays_as_loop(frozen, snapshot)
            if continuous:
                _refresh_stage_composition(
                    state,
                    frozen,
                    selection=play.selection,
                    life_revision=play.life_revision,
                    life_activity_type=play.life_activity_type,
                )
            state.current_visual_id = item.id
            state.local_snapshot_json = None
            if continuous:
                state.current_static_json = None
            state.pending_static_json = None
            state.current_version_id = play.version_id
            state.current_snapshot_json = frozen.model_dump(mode="json")
            if continuous:
                state.loop_visual_id = item.id
                state.loop_snapshot_json = state.current_snapshot_json
                state.loop_version_id = play.version_id
            clear_pending_command(state, play_id)
            await db.execute(
                update(VisualPlayback)
                .where(
                    VisualPlayback.user_id == user_id,
                    VisualPlayback.play_id != play_id,
                    VisualPlayback.status == "started",
                )
                .values(status="failed", error="已由新的呈现接替", updated_at=utc_now())
            )
            play.status = "started"
            play.started_at = utc_now()
            play.receipt_kind = receipt_kind or play.receipt_kind
            emit_playback_receipt(db, user_id, play_id, "started", receipt_kind)
            await touch_presentation(db, user_id)
            await db.commit()
            return
        if status == "finished" and play.status != "started":
            raise VisualStateError("影像尚未实际呈现，不能记录完成")
        if receipt_kind is not None and play.receipt_kind is not None and receipt_kind != play.receipt_kind:
            raise VisualStateError("播放回执类型已经变化")
        play.status = terminal
        play.receipt_kind = receipt_kind or play.receipt_kind
        play.error = error
        clear_pending_command(state, play_id)
        # 结束回执只结算本次画面，较新的待播指令仍使用它受理时的修订。
        if _settle_short_play(state, play) and active_pending_command(state) is None:
            await touch_presentation(db, user_id)
        emit_playback_receipt(db, user_id, play_id, terminal, receipt_kind)
        await db.commit()


async def record_local_playback(user_id: int, body: LocalVisualReceipt) -> None:
    view = await presentation_state(user_id)
    plan = view.stage_plan
    async with _lock(user_id), SESSION_LOCAL() as db:
        state = await require_presentation_row(db, user_id, lock=True)
        presence = get_presentation_snapshot(user_id)
        if (
            presence is None
            or presence.surface != body.target_surface
            or presence.revision != body.presentation_epoch
            or view.presentation_epoch != body.presentation_epoch
            or state.state_revision != body.state_revision
            or view.state_revision != body.state_revision
            or view.default_visual_id != state.default_visual_id
            or (body.receipt_kind != "empty" and active_pending_command(state) is not None)
            or (plan is not None and not await presentation_revision_matches(db, user_id, plan.life_revision))
        ):
            raise VisualPresentationConflictError("活动或呈现已变化，请重新读取画面")
        previous = local_presented_frame(state, presence)
        if body.receipt_kind == "empty" or body.scene_hash is not None:
            scene = None if body.receipt_kind == "empty" else await _local_scene(db, user_id, view, body)
            frame = PresentedScene(
                scene=scene, target_surface=body.target_surface, presentation_epoch=presence.revision
            )
        else:
            if isinstance(previous, PresentedVisual) and (previous.id, previous.version, previous.receipt_kind) == (
                body.visual_id,
                body.visual_version,
                body.receipt_kind,
            ):
                return
            frame = await _local_visual(db, user_id, state, view, body)
        if frame == previous:
            return
        if state.pending_command_json is not None and active_pending_command(state) is None:
            await cancel_pending_command(db, state)
        state.local_snapshot_json = frame.model_dump(mode="json")
        emit_ws_event(db, user_id=user_id, event_type="companion.visual.presentation_updated", payload={})
        await db.commit()


async def _local_scene(
    db: AsyncSession, user_id: int, view: VisualPresentationView, body: LocalVisualReceipt
) -> SceneMediaRef:
    wallpaper = view.default_wallpaper if body.target_surface == "desktop" else None
    for scene in (
        view.stage_plan.scene if view.stage_plan else None,
        view.static_presentation.scene if view.static_presentation else None,
        view.composition.scene_material if view.composition else None,
        wallpaper.composition.scene_material if wallpaper else None,
    ):
        if (
            scene is not None
            and scene.content_hash == body.scene_hash
            and await scene_reference_usable(db, user_id, scene)
        ):
            return scene
    raise VisualStateError("环境图已不在当前舞台候选中")


async def _local_visual(
    db: AsyncSession, user_id: int, state: VisualPresentation, view: VisualPresentationView, body: LocalVisualReceipt
) -> PresentedVisual:
    plan = view.stage_plan
    layers = [*plan.cinematic_variants, plan.wake_cinematic, plan.scene_media] if plan else []
    allowed: set[tuple[int, int]] = set()
    wallpaper = view.default_wallpaper if body.target_surface == "desktop" else None
    if wallpaper is not None and (media := wallpaper.composition.media) is not None:
        layers.extend((media.cinematic, media.scene))
    for layer in layers:
        if layer is not None:
            allowed.add((layer.visual_id, layer.version))
            if body.receipt_kind == "image" and layer.fallback_image:
                allowed.add((layer.visual_id, layer.fallback_image.version))
    if body.visual_id is None or (body.visual_id, body.visual_version) not in allowed:
        raise VisualStateError("影像已不在当前舞台候选中")
    item = await visual_item(db, user_id, body.visual_id)
    version = await db.scalar(
        select(VisualVersion).where(
            VisualVersion.user_id == user_id,
            VisualVersion.visual_id == item.id,
            VisualVersion.number == body.visual_version,
        )
    )
    if version is None:
        raise VisualStateError("影像版本已不可用")
    shown = version_view(item, version)
    source = visual_snapshot(shown).source
    if carries_scene(source) and not await scene_reference_usable(db, user_id, source.scene):
        raise VisualStateError("影像引用的环境已不可用")
    if source.kind == "cinematic" and source.media_semantics and "waking" in source.media_semantics.semantic_tags:
        previous = presented_frame(state, get_presentation_snapshot(user_id))
        required = plan.wake_cinematic_from if plan is not None else None
        if (
            not isinstance(previous, PresentedVisual)
            or required is None
            or previous.receipt_kind != "video"
            or (previous.id, previous.version) != (required.visual_id, required.version)
        ):
            raise VisualStateError("起身视频缺少本次实际显示的安睡画面")
    if (
        shown.asset_kind not in {"cinematic", "scene"}
        or not visual_playable(shown)
        or (body.receipt_kind == "video" and shown.media_kind != "video")
        or (
            body.receipt_kind == "image"
            and shown.media_kind == "video"
            and (source.image_upgrade or not existing_asset(shown.poster_path))
        )
    ):
        raise VisualStateError("本地呈现与影像版本不符")
    return shown.model_copy(
        update={
            "presentation_epoch": body.presentation_epoch,
            "target_surface": body.target_surface,
            "receipt_kind": body.receipt_kind,
        }
    )


def _settle_short_play(state: VisualPresentation, play: VisualPlayback) -> bool:
    """短动作结束后回到持续影像；更新的播放已接管时不回退。"""

    current = presented_item(state)
    if (
        current is None
        or current.play_id != play.play_id
        or (play.selection != "temporary" and not visual_is_short_action(current))
        or current.receipt_kind == "window_static"
    ):
        return False
    if current.target_surface == "desktop" and state.local_snapshot_json is None:
        # 结束回执先结算指令，桌面仍保留末帧，直到下一次实际显示反馈。
        state.local_snapshot_json = current.model_dump(mode="json")
    state.current_visual_id = state.loop_visual_id
    state.current_version_id = state.loop_version_id
    state.current_snapshot_json = state.loop_snapshot_json
    return True


async def pause_job(user_id: int, job_id: int) -> VisualJobView:
    async with _lock(user_id):
        async with SESSION_LOCAL() as db:
            job = await visual_job_row(db, user_id, job_id, lock=True)
            progress = visual_progress(job)
            if (
                progress is None
                or job.state not in {"queued", "running", "paused", "unknown"}
                or progress.paused_by_user
            ):
                return await job_view(db, job)
            if job.state in {"queued", "running"}:
                progress.recovery_stage = job.stage
                job.stage = "paused"
            progress.paused_by_user = True
            job.state = "paused"
            job.checkpoint = progress.model_dump(mode="json")
            await settle_visual_steps(db, user_id, job)
            await notify_visuals_updated(db, user_id)
            await db.commit()
        await pause_visual_job(job_id, progress=progress)
        async with SESSION_LOCAL() as db:
            return await job_view(db, await visual_job_row(db, user_id, job_id))


async def resume_job(user_id: int, job_id: int) -> VisualJobView:
    async with _lock(user_id), SESSION_LOCAL() as db:
        job = await visual_job_row(db, user_id, job_id, lock=True)
        progress = visual_progress(job)
        if job.state != "paused" or progress is None or not progress.paused_by_user:
            return await job_view(db, job)
        progress.paused_by_user = False
        job.stage = RECOVERY_PENDING
        job.not_before = job.not_before or utc_now()
        job.checkpoint = progress.model_dump(mode="json")
        await settle_visual_steps(db, user_id, job)
        await notify_visuals_updated(db, user_id)
        view = await job_view(db, job)
        await db.commit()
    schedule_visual_job(user_id, job_id)
    return view


async def cancel_job(user_id: int, job_id: int) -> VisualJobView:
    async with _lock(user_id), SESSION_LOCAL() as db:
        job = await visual_job_row(db, user_id, job_id, lock=True)
        if job.state in {"succeeded", "cancelled", "failed"}:
            return await job_view(db, job)
        progress = visual_progress(job)
        await discard_job_draft(db, user_id, job)
        if job.purpose == "upgrade":
            job.result_image_id = job.result_image_version_id = None
        job.state, job.stage, job.error = "cancelled", "cancelled", None
        job.not_before = None
        await settle_visual_steps(db, user_id, job)
        await notify_visuals_updated(db, user_id)
        await db.flush()
        await db.refresh(job)
        view = await job_view(db, job)
        await db.commit()
    cancel_visual_job(job_id)
    if progress is not None:
        await cancel_stored_video_attempt(user_id, job_id, progress)
    return view


async def delete_visual(user_id: int, visual_id: int) -> None:
    """删除未被呈现、播放或其它成品引用的用户上传影像。"""

    async with _lock(user_id), SESSION_LOCAL() as db:
        state = await require_presentation_row(db, user_id, lock=True)
        item = await visual_item(db, user_id, visual_id, lock=True)
        snapshot = visual_snapshot(item)
        if not snapshot.source.original_path:
            raise VisualStateError("只能删除用户上传的影像")
        if state.current_visual_id == visual_id or state.loop_visual_id == visual_id:
            raise VisualStateError("当前呈现正在使用这份影像，请先切换画面")
        local = local_presented_frame(state, get_presentation_snapshot(user_id))
        if isinstance(local, PresentedVisual) and local.id == visual_id:
            raise VisualStateError("当前呈现正在使用这份影像，请先切换画面")
        if state.default_visual_id == visual_id:
            raise VisualStateError("这份影像是默认壁纸，请先取消默认壁纸")
        composition = stage_composition(state)
        if composition is not None and (
            composition.scene_visual_id == visual_id
            or (composition.actor is not None and composition.actor.visual_id == visual_id)
            or (composition.cinematic is not None and composition.cinematic.visual_id == visual_id)
        ):
            raise VisualStateError("当前舞台组合正在使用这份影像，请先切换画面")
        if await db.scalar(
            select(VisualPlayback.id)
            .where(VisualPlayback.user_id == user_id, VisualPlayback.visual_id == visual_id)
            .limit(1)
        ):
            raise VisualStateError("这份影像已有播放记录，不能删除")
        if await db.scalar(
            select(VisualVersion.id)
            .where(
                VisualVersion.user_id == user_id,
                VisualVersion.input_image_id == visual_id,
                VisualVersion.visual_id != visual_id,
            )
            .limit(1)
        ):
            raise VisualStateError("这份影像已被其它成品作为起始画面引用，不能删除")
        if await db.scalar(
            select(VisualJob.id)
            .where(
                VisualJob.user_id == user_id,
                (VisualJob.target_visual_id == visual_id)
                | (VisualJob.result_visual_id == visual_id)
                | (VisualJob.result_image_id == visual_id),
                ~(
                    (VisualJob.purpose == "upgrade")
                    & (VisualJob.state == "cancelled")
                    & VisualJob.result_image_id.is_(None)
                    & VisualJob.result_visual_id.is_(None)
                ),
            )
            .limit(1)
        ):
            raise VisualStateError("这份影像仍被制作记录引用，不能删除")
        import_job = await db.scalar(
            select(VisualImportJob)
            .where(VisualImportJob.user_id == user_id, VisualImportJob.visual_id == visual_id)
            .with_for_update()
        )
        if import_job is not None and import_job.state in {"queued", "running", "paused", "unknown"}:
            raise VisualStateError("影像分析尚未结束，请先取消或等待完成")
        versions = list(
            await db.scalars(
                select(VisualVersion).where(VisualVersion.user_id == user_id, VisualVersion.visual_id == visual_id)
            )
        )
        paths = set()
        for version in versions:
            paths |= asset_paths(version.snapshot_json, user_id)
            paths |= asset_paths(version.body_json, user_id)
            paths |= {path for path in (version.media_path, version.poster_path, version.input_image_path) if path}
        if import_job is not None:
            paths |= asset_paths(import_job.result_json, user_id)
            paths |= asset_paths(import_job.context_json, user_id)
            # VisualImportJob 是 jobs 的 joined-table 子类；直接让 visual_id 的外键
            # 级联只会删除详情行，父任务和 job_assets 仍会留下。显式删除子类实例
            # 让 ORM 按 joined-table 生命周期一并删除共享任务父行。
            await db.delete(import_job)
            await db.flush()
        await db.delete(item)
        await db.flush()
        await enqueue_asset_cleanup(db, user_id, paths, expedite=True)
        await notify_visuals_updated(db, user_id)
        await db.commit()


async def update_presentation_preferences(
    user_id: int,
    *,
    default_visual_id: int | None = None,
    set_default_visual: bool = False,
    target_width: int | None = None,
    target_height: int | None = None,
) -> VisualPresentationView:
    async with _lock(user_id), SESSION_LOCAL() as db:
        state = await require_presentation_row(db, user_id, lock=True)
        changed = False
        size_changed = False
        outfit_changed_name = None
        if set_default_visual:
            if default_visual_id is not None:
                item = await visual_item(db, user_id, default_visual_id, lock=True)
                source = (await _validate_default_wallpaper(db, state, item)).source
                if isinstance(source, CinematicSource):
                    outfit = await change_outfit(db, state, source.outfit.material_id, sync_stage=True)
                    if outfit is not None:
                        outfit_changed_name = outfit.name
                if item.opening_only:
                    item.opening_only = False
                    changed = True
            if state.default_visual_id != default_visual_id:
                state.default_visual_id = default_visual_id
                changed = True
                pending = active_pending_command(state)
                if (
                    default_visual_id is not None
                    and pending
                    and pending.target_surface == "desktop"
                    and pending.source == "restore"
                ):
                    await cancel_pending_command(db, state)
        if (target_width is None) != (target_height is None):
            raise VisualStateError("目标画幅须同时给出宽和高")
        if (
            target_width is not None
            and target_height is not None
            and (state.target_width != target_width or state.target_height != target_height)
        ):
            state.target_width = target_width
            state.target_height = target_height
            size_changed = True
        if size_changed:
            await touch_presentation(db, user_id)
            emit_ws_event(db, user_id=user_id, event_type="companion.visual.preparation_requested", payload={})
        elif changed:
            await notify_visuals_updated(db, user_id)
        await db.commit()
    view = await presentation_state(user_id)
    return view.model_copy(update={"wallpaper_outfit_changed_name": outfit_changed_name})
