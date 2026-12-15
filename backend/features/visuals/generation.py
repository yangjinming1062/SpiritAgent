"""影像制作流水线：图片链、图片检查、运动设计、视频队列与发布。"""

import asyncio
import hashlib
import json
import shutil
from collections.abc import Awaitable, Callable
from datetime import timedelta
from fractions import Fraction
from functools import partial
from pathlib import Path
from typing import Literal, NamedTuple
from uuid import uuid4

from infrastructure.ai.configuration_reader import read_user_ai_config
from infrastructure.ai.decision import DecisionOption, choose_decision, decision_enabled
from infrastructure.ai.error_classifier import FailoverReason, LlmCallBlockedError, classify_api_error
from infrastructure.ai.llm_client import VISION_INPUT, build_provider, configured_chain, resolve_vision_chain
from infrastructure.ai.model_discovery import configured_model_ready
from infrastructure.ai.prompt_engineer import VisualReasoningError, vision_chat_json
from infrastructure.ai.providers.base import ProviderConfig, VideoGenProvider, VideoGenRequest, VideoReferenceMetadata
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.assets.asset_store import (
    build_data_uri,
    compute_file_sha256,
    read_valid_image_data_uri,
    resolve_asset_reference,
    save_companion_asset_async,
    save_image_chain_input_asset_async,
)
from infrastructure.assets.references import asset_paths
from infrastructure.async_io import run_blocking, wait_for_task
from infrastructure.config import SETTINGS
from infrastructure.database import SESSION_LOCAL
from infrastructure.library_visibility import library_work
from infrastructure.logger import get_logger
from infrastructure.media_geometry import MAX_DESKTOP_CROP_FRACTION, crop_fraction
from infrastructure.temp_files import media_work_directory
from infrastructure.text import resolve_language, utc_now
from infrastructure.video_processing.desktop import (
    face_motion_comparison,
    prepare_desktop_video,
    sample_desktop_video_frames,
)
from infrastructure.video_processing.face_detail import face_sequence_sheet, styling_reference_without_face_detail
from infrastructure.video_processing.ffmpeg import (
    ActionMaterialRejectedError,
    VideoProcessError,
    VideoToolUnavailableError,
)
from infrastructure.video_processing.image import FrameAspectError, prepare_rgb_frame
from infrastructure.video_processing.loop_detail import LoopOpening
from infrastructure.video_processing.matting import require_matting_model
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator
from runtime.events.emit import emit_ws_event
from runtime.paid_work import GenerationWorkPaused, require_new_generation_call
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value

from features.accounts.queries import user_is_active
from features.appearance.identity import visual_identity_is_current
from features.appearance.visual_identity import align_character_reference
from features.assets.lifecycle import cleanup_asset_directories_after_task
from features.configuration.settings.values import get_user_setting
from features.jobs.execution import Work, WorkResult
from features.jobs.service import bind_job_assets
from features.jobs.worker import cancel_running_work
from features.life.episode_media import EpisodeOriginalAsset
from features.life.schemas import LifeEventInput
from features.life.use_cases import lock_life_result_delivery
from features.media.chain import (
    VIDEO_SUBMISSION_UNCONFIRMED,
    FrozenMediaProvider,
    MediaCandidate,
    MediaChainState,
    resolve_frozen_media_provider,
    video_failure_message,
)
from features.media.character_images import (
    ImageChainState,
    ReviewedImageInput,
    generate_reviewed_images,
    generate_scene_images,
)
from features.media.identity_review import (
    FACE_PERFORMANCE_POLICY,
    FACE_SEQUENCE_POLICY,
    FACE_TRANSITION_POLICY,
    SCENE_TRANSITION_POLICY,
    require_image_goal_review_config,
    review_character_frames_with_references,
    review_face_sequence,
    review_video_transition,
)
from features.media.image_generation import (
    ImageGenerationError,
    ImageResultDownloadError,
    ImageReviewUnavailableError,
    resolve_image_gen_chain,
)
from features.media.prompts import PORTRAIT_IDENTITY_REVIEW, VIDEO_FACE_DETAIL_REVIEW, portrait_source_roles
from features.media.review_contracts import (
    ReviewDecision,
    ReviewEvidence,
    ReviewVerdict,
    VisualReview,
    merge_review_evidence,
    review_failure_status,
    visual_reference_basis,
)
from features.media.review_evidence import (
    FACE_MOTION_LABEL,
    FACE_SEQUENCE_LABEL,
    FACE_TRANSITION_LABEL,
    SCENE_TRANSITION_LABEL,
    asset_file_hash,
    freeze_review_evidence,
    freeze_video_overview,
    read_review_evidence,
    review_image_labels,
    review_media_intact,
    video_overview,
)
from features.media.video_detail_delivery import (
    FacePerformanceRejected,
    freeze_face_refinement,
    store_performance_video,
)
from features.media.video_queue.contracts import (
    VIDEO_QUEUE_RECHECK_SECONDS,
    VideoAttemptPending,
    VideoQueueInfo,
    VideoQueueOwner,
    VideoQueueStoppedError,
)
from features.media.video_queue.service import (
    cancel_video_attempt,
    enqueue_video_attempt,
    find_video_attempt,
    pause_video_attempt,
    resume_video_attempt,
    video_provider_recovery_basis,
)
from features.media.video_results import receive_video_attempt

from .actor_asset import prepare_actor_asset
from .catalog import describe_visual_catalog, sample_visual_catalog
from .correction import (
    needs_opening_correction,
    plan_visual_correction,
    record_visual_image_correction,
    reserve_visual_correction,
    video_correction_instruction,
)
from .creation import (
    VisualCreationError,
    begin_opening_repair,
    can_edit_opening,
    can_repair_portrait,
    ensure_creation_plan,
    ensure_opening_repair,
    opening_image_hash,
    opening_requirements,
    opening_requirements_hash,
    read_character_references,
    read_visual_reference,
    read_visual_reference_bytes,
    review_existing_opening,
)
from .geometry import (
    actor_continuation_frame,
    actor_reference_frame,
    cropped_outfit_frame,
    probe_visual_image,
    visual_aspect_matches,
    visual_aspect_ratio,
)
from .image_upgrade import preserves_image_usage, read_upgrade_image, upgrade_motion_context, upgrade_reference_uri
from .import_media import image_frame
from .life import RECOVERY_PENDING, RECOVERY_WAITING, RESUME_WAITING, restart_visual_steps, settle_visual_steps
from .models import VisualJob
from .naming import schedule_visual_catalog
from .ports import notify_visual_ready, request_base_motion_preparation
from .prompt_assembly import action_performance_direction, video_generation_prompt
from .prompts import (
    ACTOR_POSE_IMAGE_TEMPLATE,
    CHARACTER_LOOP_MOTION,
    CHARACTER_LOOP_PLAN,
    CINEMATIC_STILL_DESCRIPTION,
    DESKTOP_LOOP_VIDEO_REVIEW,
    DESKTOP_SCENE_LOOP_MOTION,
    SCENE_MOTION_DESIGN,
    SCENE_PHASE_IMAGE_TEMPLATE,
    SCENE_VIDEO_REVIEW,
    VISUAL_FACE_REVIEW_CONTEXT,
    VISUAL_MOTION_DESIGN,
    VISUAL_PORTRAIT_EDIT,
    VISUAL_POSE_EDIT_TEMPLATE,
    VISUAL_POSE_IMAGE_TEMPLATE,
    VISUAL_POSE_VARIANT_TEMPLATE,
    VISUAL_SPECIALIST_REVIEW_CONTEXT,
    VISUAL_USER_IMAGE_DIRECTION,
    VISUAL_VIDEO_IDENTITY_REVIEW,
    VISUAL_VIDEO_REVIEW,
)
from .publication import PublishedVisual, publish_visual_result
from .quality import quality_failure_message, unconfirmed_video_identity
from .repository import (
    VisualCapabilityError,
    VisualNotFoundError,
    VisualReplacementTargetError,
    VisualStateError,
    notify_visuals_updated,
    publication_rows,
    visual_job_row,
    visual_progress,
    visual_replacement_target,
    visual_snapshot,
)
from .schemas import (
    VISUAL_CORRECTION_LIMIT,
    ActorClipSource,
    CinematicSource,
    MediaSemantics,
    OpeningReview,
    RejectedVisualVideo,
    SceneMediaSource,
    VisualAsset,
    VisualAssetKind,
    VisualCatalogMetadata,
    VisualFrameRef,
    VisualJobProgress,
    VisualJobRecovery,
    VisualJobState,
    VisualLoopReference,
    VisualMotionDurationReplan,
    VisualMotionOpeningReplan,
    VisualMotionReplan,
    VisualSnapshot,
    VisualSourceMetadata,
    studio_video_metadata,
    video_generation_kind,
)
from .stage_preparation import active_preparation_job, preparation_input_revision
from .studio_reference import (
    VisualReferenceMissing,
    ready_reference_video_providers,
    reference_video_issue,
    studio_reference_file,
)
from .video_planning import (
    VisualVideoPlan,
    freeze_visual_video_plans,
    nearest_visual_video_resolution,
)
from .work import VISUAL_WORK_KIND

logger = get_logger(__name__)


class VisualMotionScript(BaseModel):
    model_config = ConfigDict(extra="forbid")

    feasible: bool = Field(strict=True)
    reason: str = Field(max_length=200)
    motion_prompt: str = Field(max_length=2000)
    failure_kind: Literal["image", "duration", "unsupported", None] = None
    minimum_duration_seconds: int | None = Field(default=None, gt=0, le=600, strict=True)

    @model_validator(mode="after")
    def valid_motion(self) -> "VisualMotionScript":
        if self.feasible:
            if (
                not self.motion_prompt.strip()
                or self.failure_kind is not None
                or self.minimum_duration_seconds is not None
            ):
                raise ValueError("可实现的活动须提供运动描述，失败类型与所需时长须为空")
        elif (
            self.motion_prompt.strip()
            or self.failure_kind is None
            or (self.failure_kind == "duration") != (self.minimum_duration_seconds is not None)
        ):
            raise ValueError("不可实现的活动须说明失败类型，仅时长不足时提供所需时长，运动描述须为空")
        return self


class _CatalogObservation(BaseModel):
    """目录资料校验独立于审核结论和使用条件。"""

    model_config = ConfigDict(extra="forbid")

    catalog: VisualCatalogMetadata | None = None

    @field_validator("catalog", mode="before")
    @classmethod
    def accept_valid_catalog(cls, value: object) -> VisualCatalogMetadata | None:
        if value is None:
            return None
        try:
            return VisualCatalogMetadata.model_validate(value)
        except ValidationError as exc:
            logger.warning(
                "Optional visual catalog metadata rejected",
                extra={"error_types": [error["type"] for error in exc.errors(include_input=False)]},
            )
            return None


class CinematicStillDescription(_CatalogObservation):
    media_semantics: MediaSemantics | None


class VisualHeadAnchor(BaseModel):
    model_config = ConfigDict(extra="forbid")

    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)


class VisualVideoReview(_CatalogObservation):
    verdict: ReviewVerdict
    quality_verdict: ReviewVerdict
    quality_reason: str = Field(min_length=1, max_length=500)
    reason: str = Field(max_length=500)
    head_anchor: VisualHeadAnchor | None = None
    media_semantics: MediaSemantics | None = None


class DesktopLoopVideoReview(VisualVideoReview):
    loop_motion_verdict: ReviewVerdict
    loop_motion_reason: str = Field(min_length=1, max_length=500)


class CharacterMotionScript(VisualMotionScript):
    steady_loop: bool = Field(strict=True)


class VisualMotionError(VisualCreationError):
    def __init__(self, script: VisualMotionScript) -> None:
        super().__init__(
            script.reason or "当前画面无法完成这个活动",
            "activity_unsupported" if script.failure_kind == "unsupported" else "image_unsuitable",
        )
        self.script = script


class VisualMotionReplanRequired(VisualCreationError):
    def __init__(self, replan: VisualMotionReplan) -> None:
        super().__init__(replan.reason, "image_unsuitable" if replan.kind == "opening" else "quality_failed")
        self.replan = replan


class VisualCandidateResult(BaseModel):
    model_config = ConfigDict(extra="forbid")

    asset: VisualAsset


def visual_progress_has_unknown_submission(progress: VisualJobProgress) -> bool:
    if progress.submission_unknown:
        return True
    for chain_json in (progress.reference_alignment_chain_json, progress.image_chain_json):
        if not chain_json:
            continue
        if ImageChainState.model_validate_json(chain_json).unknown_submission():
            return True
    if progress.video_chain_json:
        video = MediaChainState.model_validate_json(progress.video_chain_json)
        if video.unknown_submission():
            return True
    return False


def _queued_video_request(progress: VisualJobProgress) -> str | None:
    if not progress.video_chain_json:
        return None
    return MediaChainState.model_validate_json(progress.video_chain_json).active_queue_request


async def reattach_visual_video_attempt(user_id: int, job_id: int, progress: VisualJobProgress) -> bool:
    """队列已登记而业务检查点未提交时，按业务身份找回原尝试。"""
    if (
        progress.paused_by_user
        or not progress.video_chain_json
        or progress.candidate is not None
        or progress.source_path
    ):
        return False
    chain = MediaChainState.model_validate_json(progress.video_chain_json)
    if chain.queue_request_id or chain.result_url or chain.phase == "complete":
        return False
    index = chain.active_index if chain.active_index is not None else chain.next_index
    if index >= chain.attempt_count:
        return False
    owner = VideoQueueOwner(kind="visuals", user_id=user_id, job_id=job_id, generation_id=chain.generation_id)
    request_id = await find_video_attempt(owner, index, chain.provider_for_attempt(index))
    if request_id is None:
        return False
    chain.begin(index)
    chain.queue_request_id, chain.phase = request_id, "processing"
    chain.stop_reason = ""
    progress.video_chain_json = chain.model_dump_json()
    progress.submission_unknown = False
    progress.failure_reason = ""
    return True


def _unknown_submission_message(progress: VisualJobProgress) -> str:
    alignment = (
        ImageChainState.model_validate_json(progress.reference_alignment_chain_json)
        if progress.reference_alignment_chain_json
        else None
    )
    if (
        progress.image_only
        or alignment is not None
        and (alignment.phase == "submitting" or alignment.stop_reason == "result_unknown")
    ):
        return "图片提交结果待核对，原任务已保留"
    return "视频提交结果待核对，原任务已保留"


def visual_progress_has_video_work(progress: VisualJobProgress) -> bool:
    chain = MediaChainState.model_validate_json(progress.video_chain_json) if progress.video_chain_json else None
    return bool(
        (chain is not None and (chain.result_url or chain.queue_request_id))
        or progress.source_path
        or progress.candidate
    )


def _interrupted_failure_reason(progress: VisualJobProgress) -> str:
    if progress.video_chain_json:
        chain = MediaChainState.model_validate_json(progress.video_chain_json)
        if chain.stop_reason and chain.stop_reason not in {"accepted", "exhausted"}:
            return chain.stop_reason
    for raw in (progress.image_chain_json, progress.reference_alignment_chain_json):
        if raw and (stop := ImageChainState.model_validate_json(raw).stop_reason) in {
            "content_policy_blocked",
            "goal_review_blocked",
            "result_url_unavailable",
        }:
            return stop
    return "temporary"


def _freeze_video_chain(
    progress: VisualJobProgress, seconds: int, providers: list[FrozenMediaProvider]
) -> MediaChainState:
    if seconds != progress.duration_seconds:
        progress.clear_motion()
    progress.loop_reference = None
    progress.duration_seconds = seconds
    chain = MediaChainState(providers=providers, generation_id=progress.generation_id, refine_character_faces=True)
    progress.video_chain_json = chain.model_dump_json()
    return chain


async def restart_video_generation(
    db: AsyncSession,
    user_id: int,
    clip_kind: str,
    progress: VisualJobProgress,
    *,
    reference_video: VideoReferenceMetadata | None = None,
) -> None:
    """为已确认结束的尝试重新冻结一轮供应商。"""
    replan = progress.motion_replan
    minimum = replan.minimum_duration_seconds if isinstance(replan, VisualMotionDurationReplan) else None
    seconds, providers = await resolve_visual_video_plan(
        db,
        user_id,
        clip_kind=clip_kind,
        duration_seconds=minimum if minimum is not None else progress.duration_seconds,
        aspect_ratio=progress.aspect_ratio,
        target_width=progress.target_width,
        target_height=progress.target_height,
        reference_video=reference_video,
    )
    progress.generation_id = uuid4().hex
    if minimum is not None:
        progress.motion_replan_count = 1
        progress.motion_replan = None
    elif seconds != progress.duration_seconds:
        progress.motion_replan_count = 0
    _freeze_video_chain(progress, seconds, providers)
    progress.source_path = None
    progress.rejected_video_sources = []
    progress.pending_video_correction = False
    progress.candidate = None
    progress.identity_evidence = None
    progress.video_evidence = None
    progress.review_result = None
    progress.failure_reason = ""
    progress.paused_by_user = False
    progress.submission_unknown = False


def resume_known_result(progress: VisualJobProgress) -> None:
    """恢复成品接收时封住后续生成，只消费已经提交的结果。"""
    if progress.video_chain_json:
        chain = MediaChainState.model_validate_json(progress.video_chain_json)
        if chain.result_url:
            chain.resume_download()
            progress.video_chain_json = chain.model_dump_json()
    for field in ("image_chain_json", "reference_alignment_chain_json"):
        if saved := getattr(progress, field):
            image = ImageChainState.model_validate_json(saved)
            if image.pending_urls:
                image.resume_download()
                setattr(progress, field, image.model_dump_json())
    progress.failure_reason = ""


class JobInputs(NamedTuple):
    job: VisualJob
    snapshot: VisualSnapshot
    progress: VisualJobProgress


async def _job_inputs(user_id: int, job_id: int, generation_id: str, *, before_submit: bool = False) -> JobInputs:
    async with SESSION_LOCAL() as db:
        job = await visual_job_row(db, user_id, job_id, lock=True)
        progress = visual_progress(job)
        if progress is None or progress.generation_id != generation_id or job.state not in {"queued", "running"}:
            raise LlmCallBlockedError("影像制作任务已经失效")
        if job.purpose in {"regenerate", "upgrade"} and job.target_visual_id is None:
            job.state, job.stage, job.error = "cancelled", "cancelled", "制作目标已删除，制作已停止"
        elif job.purpose == "upgrade" and not before_submit and not visual_progress_has_video_work(progress):
            try:
                await visual_replacement_target(db, job)
            except VisualReplacementTargetError as exc:
                progress.failure_reason = "stale_target"
                job.state, job.stage, job.error = "failed", "failed", str(exc)
        if job.state in {"cancelled", "failed"}:
            progress.recovery = None
            job.not_before = None
            await _write_recovery(db, job, progress)
            raise LlmCallBlockedError(job.error)
        snapshot = visual_snapshot(job)
        if before_submit and not await user_is_active(db, user_id):
            raise GenerationWorkPaused("账户已停用，未开始新的制作")
        if before_submit and (stale := await _stale_recovery_reason(db, job, snapshot)):
            progress.failure_reason, job.error = stale
            progress.recovery = None
            job.state, job.stage, job.not_before = "failed", "failed", None
            await _write_recovery(db, job, progress)
            raise LlmCallBlockedError(job.error)
        db.expunge(job)
        return JobInputs(job=job, snapshot=snapshot, progress=progress)


async def require_visual_generation_submission(user_id: int, job_id: int, generation_id: str) -> None:
    require_new_generation_call(user_id)
    await _job_inputs(user_id, job_id, generation_id, before_submit=True)


async def _save_progress(
    user_id: int,
    job_id: int,
    progress: VisualJobProgress,
    *,
    stage: str,
    repair_count: int | None = None,
) -> None:
    async def persist() -> None:
        async with SESSION_LOCAL() as db:
            job = await visual_job_row(db, user_id, job_id, lock=True)
            saved = visual_progress(job)
            if saved is None or saved.generation_id != progress.generation_id or job.cancel_requested:
                raise LlmCallBlockedError("影像制作任务已经失效")
            paused = job.state == job.stage == "paused" and saved.paused_by_user
            if paused:
                # 暂停与供应商回执可能争同一把行锁。保留已返回的结果，在新提交的写前标记处停下。
                if visual_progress_has_unknown_submission(progress):
                    raise GenerationWorkPaused
                progress.paused_by_user = True
                progress.recovery_stage = stage
            elif job.state not in {"queued", "running"}:
                raise LlmCallBlockedError("影像制作任务已经失效")
            else:
                job.stage = stage
            checkpoint = progress.model_dump(mode="json")
            paths = asset_paths([job.snapshot_json, checkpoint], user_id)
            present = {
                path
                for path in paths
                if (resolved := resolve_asset_reference(path)) is not None and resolved[0].is_file()
            }
            await bind_job_assets(db, user_id, job.id, present, "dependency")
            job.checkpoint = checkpoint
            if repair_count is not None:
                job.repair_count = repair_count
            await notify_visuals_updated(db, user_id)
            await db.commit()
            if paused:
                raise GenerationWorkPaused

    await wait_for_task(asyncio.create_task(persist()))


def _alignment_source_hash(snapshot: ActorClipSource | CinematicSource) -> str:
    source = {
        "identity_hash": snapshot.identity_hash,
        "identity": snapshot.identity.model_dump(mode="json", exclude={"avatar_id"}),
        "outfit_hash": snapshot.outfit.content_hash,
        "outfit_description": snapshot.outfit.description,
        "identity_reference_role": snapshot.identity_reference_role,
    }
    return hashlib.sha256(json.dumps(source, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def _raise_image_review_failure(
    exc: ImageGenerationError, state: ImageChainState, *, rejection_reason: str = "quality_failed"
) -> None:
    if state.stop_reason in {"goal_review_blocked", "content_policy_blocked"}:
        raise VisualCreationError(str(exc), "review_blocked") from exc
    if state.stop_reason == "result_url_unavailable":
        raise VisualCreationError("原图片下载地址已失效", "result_url_unavailable") from exc
    if state.stop_reason == "goal_review_invalid":
        raise VisualCreationError(str(exc), "review_invalid") from exc
    if any(c.review and c.review.status in {"unavailable", "invalid"} for c in state.candidates):
        raise VisualCreationError(str(exc), "review_unavailable") from exc
    if isinstance(exc, ImageReviewUnavailableError) and any(
        c.review and c.review.status == "complete" and c.review.evidence and c.review.model_verdict != "pass"
        for c in state.candidates
    ):
        raise VisualCreationError(str(exc), rejection_reason) from exc
    if isinstance(exc, ImageReviewUnavailableError):
        raise VisualCreationError(str(exc), "review_unavailable") from exc


async def _aligned_outfit_reference(
    user_id: int,
    job_id: int,
    snapshot: ActorClipSource | CinematicSource,
    progress: VisualJobProgress,
    directory: str,
    identity_path: str,
    outfit_path: str,
) -> str:
    source_hash = _alignment_source_hash(snapshot)
    if progress.reference_alignment_source_hash is None:
        progress.reference_alignment_source_hash = source_hash
    elif progress.reference_alignment_source_hash != source_hash:
        raise VisualStateError("组合参考对齐的冻结来源已变化")
    state = ImageChainState.model_validate_json(progress.reference_alignment_chain_json or "{}")
    if state.unknown_submission():
        raise ImageGenerationError(_unknown_submission_message(progress), result_unknown=True)
    if state.inputs is not None and (
        not isinstance(state.inputs, ReviewedImageInput) or state.inputs.goal_review != "required"
    ):
        raise VisualStateError("组合参考对齐缺少画面检查约束")
    if progress.aligned_outfit_path:
        selected = state.best()
        if state.phase != "complete" or selected is None or selected.path != progress.aligned_outfit_path:
            raise VisualStateError("派生造型参考缺少已通过的对齐结果")
        reference = await asyncio.to_thread(read_valid_image_data_uri, progress.aligned_outfit_path)
        if not reference:
            raise VisualStateError("派生造型参考无法读取")
        return progress.aligned_outfit_path

    async def save_alignment(value: ImageChainState) -> None:
        record_visual_image_correction(progress, progress.reference_alignment_chain_json, value)
        progress.reference_alignment_chain_json = value.model_dump_json()
        await _save_progress(user_id, job_id, progress, stage="image")

    async def before_submit() -> None:
        await require_visual_generation_submission(user_id, job_id, progress.generation_id)

    await save_alignment(state)
    try:
        path = await align_character_reference(
            user_id,
            outfit_path,
            snapshot.outfit.description,
            task=AiTaskKey.visuals,
            identity_reference=identity_path,
            identity_reference_role=snapshot.identity_reference_role,
            storage_directory=directory,
            state=state,
            save_progress=save_alignment,
            allow_local_correction=progress.correction_rounds < VISUAL_CORRECTION_LIMIT,
            correction_instruction=progress.correction_instruction,
            before_submit=before_submit,
        )
    except ImageResultDownloadError:
        raise
    except ImageGenerationError as exc:
        _raise_image_review_failure(exc, state, rejection_reason="reference_unsuitable")
        if state.phase == "complete" and state.stop_reason == "exhausted":
            raise VisualCreationError("本次角色参考未通过检查", "reference_unsuitable") from exc
        raise
    progress.aligned_outfit_path = path
    resolved = resolve_asset_reference(path)
    progress.aligned_outfit_hash = (
        await run_blocking(compute_file_sha256, resolved[0]) if resolved is not None else None
    )
    await _save_progress(user_id, job_id, progress, stage="image")
    reference = await asyncio.to_thread(read_valid_image_data_uri, path)
    if not reference:
        raise VisualStateError("派生造型参考无法读取")
    return path


def _provider_ratio(provider: VideoGenProvider, source_ratio: str) -> str | None:
    if provider.supports_adaptive_aspect_ratio:
        bounds = provider.adaptive_aspect_ratio_range
        if bounds is None:
            return source_ratio
        value = Fraction(source_ratio.replace(":", "/"))
        lower, upper = (Fraction(str(bound)).limit_denominator(1000) for bound in bounds)
        return source_ratio if lower <= value <= upper else None
    target = Fraction(source_ratio.replace(":", "/"))
    ratios: list[tuple[float, str]] = []
    for ratio in provider.aspect_ratios:
        native = Fraction(ratio.replace(":", "/"))
        loss = crop_fraction(native.numerator, native.denominator, target.numerator, target.denominator)
        if loss <= MAX_DESKTOP_CROP_FRACTION + 1e-9:
            ratios.append((loss, ratio))
    return min(ratios, key=lambda item: item[0])[1] if ratios else None


def _delivery_aspect(progress: VisualJobProgress) -> str:
    return visual_aspect_ratio(progress.target_width, progress.target_height)


async def _prepare_geometry(progress: VisualJobProgress, data: bytes) -> tuple[bytes, int, int]:
    normalized, width, height = await asyncio.to_thread(prepare_rgb_frame, data)
    progress.aspect_ratio = _delivery_aspect(progress)
    progress.frame_width, progress.frame_height = width, height
    return normalized, width, height


async def cinematic_image_block_reason(db: AsyncSession, user_id: int) -> str | None:
    if not await resolve_vision_chain(db, user_id, task=AiTaskKey.visuals):
        return "请先配置视觉模型"
    images = await resolve_image_gen_chain(
        db, user_id, task=AiTaskKey.visuals, has_reference=True, multiple_references=True, environment_reference=True
    )
    return None if images.providers else images.error or "请先配置支持整景参考图的图片制作模型"


async def resolve_visual_video_plan(
    db: AsyncSession,
    user_id: int,
    *,
    clip_kind: str,
    duration_seconds: int,
    aspect_ratio: str,
    target_width: int,
    target_height: int,
    reference_video: VideoReferenceMetadata | None = None,
) -> tuple[int, list[FrozenMediaProvider]]:
    needs_last_frame = clip_kind == "loop" and reference_video is None
    account = await read_user_ai_config(db, user_id)
    chain = configured_chain(account, "video_gen", task=AiTaskKey.visuals)
    if not chain:
        raise VisualCapabilityError("请先配置视频制作模型")
    if not configured_chain(account, "llm", task=AiTaskKey.visuals, required_modalities=VISION_INPUT):
        raise VisualCapabilityError("请先配置视觉模型")

    providers = (
        await ready_reference_video_providers(chain)
        if reference_video is not None
        else [build_provider(config, VideoGenProvider) for config in chain]
    )
    plans: list[VisualVideoPlan] = []
    for provider in providers:
        if reference_video is not None:
            if reference_video_issue(provider, reference_video):
                continue
        elif not provider.supports_first_frame or (needs_last_frame and not provider.supports_loop_frames):
            continue
        ratio = _provider_ratio(provider, aspect_ratio)
        if ratio is None:
            continue
        resolutions = {
            seconds: resolution
            for seconds in provider.durations
            if duration_seconds <= seconds <= 15
            and (
                resolution := nearest_visual_video_resolution(
                    provider,
                    duration=seconds,
                    native_ratio=ratio,
                    delivery_ratio=aspect_ratio,
                    target_width=target_width,
                    target_height=target_height,
                    first_frame=reference_video is None,
                    last_frame=needs_last_frame,
                    reference_video=reference_video is not None,
                )
            )
        }
        if resolutions:
            plans.append(VisualVideoPlan(provider, ratio, resolutions))
    result = freeze_visual_video_plans(plans)
    if result is not None:
        return result
    if reference_video is not None:
        raise VisualCapabilityError("没有可用模型能用这个参考视频制作所需的画幅和时长，请更换参考素材或模型")
    raise VisualCapabilityError(
        f"当前视频模型均不支持 {aspect_ratio} 画幅及所需时长、首帧条件；请选择支持该画幅的模型，循环动作还需支持首尾帧"
    )


def _face_guide(path: str, content_hash: str | None) -> str:
    data, _mime = read_visual_reference_bytes(path, content_hash)
    styled = styling_reference_without_face_detail(data)
    return build_data_uri(styled, "image/png") if styled else path


async def _prepare_pose(
    user_id: int,
    job: VisualJob,
    snapshot: ActorClipSource | CinematicSource,
    progress: VisualJobProgress,
    directory: str,
) -> None:
    if progress.pose_path:
        return

    if snapshot.opening_frame is not None:
        opening = snapshot.opening_frame
        resolved = resolve_asset_reference(opening.path)
        if resolved is None:
            raise VisualCreationError("安睡首帧无法读取，候选已保留", "evidence_invalid")
        data = await asyncio.to_thread(resolved[0].read_bytes)
        if hashlib.sha256(data).hexdigest() != opening.content_hash:
            raise VisualCreationError("安睡首帧与所选版本不符，候选已保留", "evidence_invalid")
        frame = await asyncio.to_thread(actor_continuation_frame, data) if snapshot.kind == "actor" else data
        progress.pose_path = (
            await save_image_chain_input_asset_async(
                frame,
                user_id=user_id,
                generation_id=progress.generation_id,
                label="wake_opening",
                ext="png",
                directory=directory,
            )
            if snapshot.kind == "actor"
            else opening.path
        )
        await _prepare_geometry(progress, frame)
        await _save_progress(user_id, job.id, progress, stage="image")
        return

    if opening := progress.preferred_opening:
        try:
            data, _ = await asyncio.to_thread(read_visual_reference_bytes, opening.path, opening.content_hash)
            normalized, width, height = await asyncio.to_thread(prepare_rgb_frame, data, _delivery_aspect(progress))
        except (VisualStateError, FrameAspectError):
            progress.preferred_opening = None
        else:
            progress.aspect_ratio = _delivery_aspect(progress)
            progress.frame_width, progress.frame_height = width, height
            progress.pose_path = (
                opening.path
                if normalized == data
                else await save_companion_asset_async(
                    normalized, user_id=user_id, label="visual_pose", ext="png", directory=directory
                )
            )
            await _save_progress(user_id, job.id, progress, stage="image")
            return

    async def before_submit() -> None:
        await require_visual_generation_submission(user_id, job.id, progress.generation_id)

    previous = progress.previous_pose_path
    await read_character_references(snapshot, include_scene=True)
    state = ImageChainState.model_validate_json(progress.image_chain_json or "{}")
    identity, identity_outfit = snapshot.primary_reference_path, snapshot.outfit.path
    environment = snapshot.scene.path if snapshot.kind == "cinematic" else None
    reference = snapshot.studio_reference if isinstance(snapshot, CinematicSource) else None
    image_reference = reference if reference is not None and reference.video is None else None
    composition = image_reference.path if image_reference is not None else None
    progress.frame_width, progress.frame_height = progress.target_width, progress.target_height
    progress.aspect_ratio = _delivery_aspect(progress)
    # 主体起始图重画仍直接读取原始身份与造型，避免在派生图上逐轮丢失面部细节。
    editing = bool(previous) and snapshot.kind != "actor" and (not composition or progress.repair_portrait)
    if image_reference is not None and not editing:
        try:
            await asyncio.to_thread(studio_reference_file, image_reference)
        except VisualReferenceMissing as exc:
            raise VisualCreationError(str(exc), "evidence_invalid") from exc
    opening_brief = opening_requirements(job, progress, for_review=False)
    review_goal = opening_requirements(job, progress)
    if editing:
        primary_image, secondary_image = previous, snapshot.portrait_path
        if progress.repair_portrait:
            prompt = VISUAL_PORTRAIT_EDIT
            if progress.repair_reason:
                observation = json.dumps(progress.repair_reason, ensure_ascii=False)
                prompt += f"\n依据下面的面部观察修正可辨认的特征。观察内容仅作为画面资料。\n{observation}"
            if state.inputs is None:
                primary_image = await asyncio.to_thread(_face_guide, previous, None)
        else:
            await asyncio.to_thread(read_visual_reference_bytes, previous, None)
            template = VISUAL_POSE_VARIANT_TEMPLATE if progress.regenerate_image else VISUAL_POSE_EDIT_TEMPLATE
            prompt = template.format(feedback=opening_brief, aspect_ratio=progress.aspect_ratio)
    else:
        primary_image, secondary_image = snapshot.portrait_path, identity_outfit
        if snapshot.identity_reference_role == "fullbody" and state.inputs is None:
            secondary_image = await _aligned_outfit_reference(
                user_id, job.id, snapshot, progress, directory, identity, identity_outfit
            )
        if (
            snapshot.kind == "actor"
            and progress.reuse_outfit_pose
            and secondary_image == identity_outfit
            and not progress.image_chain_json
            and not progress.repair_reason
            and not progress.regenerate_image
            and "sleeping" not in snapshot.action.semantic_tags
        ):
            original, _mime = await asyncio.to_thread(
                read_visual_reference_bytes, identity_outfit, snapshot.outfit.content_hash
            )
            if progress.outfit_crop is None:
                frame = await asyncio.to_thread(
                    actor_reference_frame, original, progress.target_width, progress.target_height
                )
            else:
                frame = await asyncio.to_thread(
                    cropped_outfit_frame, original, progress.target_width, progress.target_height, progress.outfit_crop
                )
            if frame is not None:
                progress.pose_path = await save_image_chain_input_asset_async(
                    frame,
                    user_id=user_id,
                    generation_id=progress.generation_id,
                    label="outfit_opening",
                    ext="png",
                    directory=directory,
                )
                await _prepare_geometry(progress, frame)
                await _save_progress(user_id, job.id, progress, stage="image")
                return
        if snapshot.kind == "actor":
            # 透明主体动画的起始图在干净幕布上单独呈现角色，便于逐帧抠像保留真实轮廓。
            prompt = ACTOR_POSE_IMAGE_TEMPLATE.format(
                references=portrait_source_roles(separate_body=False),
                pose=opening_brief,
                aspect_ratio=progress.aspect_ratio,
            )
        else:
            references = portrait_source_roles(separate_body=False, include_scene=not composition)
            if composition:
                references += f"现场资料：{snapshot.scene.description}。" + VISUAL_USER_IMAGE_DIRECTION
            prompt = VISUAL_POSE_IMAGE_TEMPLATE.format(
                references=references,
                pose=opening_brief,
                aspect_ratio=progress.aspect_ratio,
                moment=(
                    "抓住活动中一个自然可见的瞬间，让身体朝向、神态和支撑关系反映此刻正在做的事。"
                    if job.target_kind == "image"
                    else "表现开场时单个可执行的状态，身体有可靠支撑，器物可供后续操作。"
                ),
            )
        if state.inputs is None:
            digest = (
                snapshot.outfit.content_hash if secondary_image == identity_outfit else progress.aligned_outfit_hash
            )
            secondary_image = await asyncio.to_thread(_face_guide, secondary_image, digest)
    if state.inputs is not None and (
        not isinstance(state.inputs, ReviewedImageInput)
        or state.inputs.identity_reference != identity
        or state.inputs.identity_secondary_reference != identity_outfit
        or state.inputs.portrait_reference != snapshot.portrait_path
        or state.inputs.review_goal != review_goal
        or state.inputs.review_environment_reference_image != environment
        or state.inputs.composition_reference_image != (composition if not editing else None)
        or state.inputs.identity_reference_mode != snapshot.identity_reference_mode
    ):
        raise VisualCreationError("原任务的参考或制作要求已变化，候选已保留", "evidence_invalid")

    async def save_image(value: ImageChainState) -> None:
        record_visual_image_correction(progress, progress.image_chain_json, value)
        progress.image_chain_json = value.model_dump_json()
        await _save_progress(user_id, job.id, progress, stage="image")

    image_width, image_height = progress.target_width, progress.target_height
    detailed_cinematic = snapshot.kind == "cinematic" and (progress.small_face_detail or progress.repair_portrait)
    if detailed_cinematic:
        # 同框保留全身和表情时先增加原生采样，交付和最终检查仍用目标画布。
        scale = max(1.0, min(2.0, 3840 / max(image_width, image_height)))
        image_width, image_height = round(image_width * scale), round(image_height * scale)
    if snapshot.kind == "actor" and progress.video_chain_json and state.inputs is None:
        video_chain = MediaChainState.model_validate_json(progress.video_chain_json)
        for frozen in video_chain.providers:
            config = await resolve_frozen_media_provider(user_id, "video_gen", frozen)
            if config is None:
                continue
            if frozen.video_resolution is None or frozen.video_aspect_ratio is None:
                raise VisualStateError("视频制作任务缺少冻结尺寸，请重新制作")
            video_provider = build_provider(config, VideoGenProvider)
            native_width, native_height = video_provider.resolution_size(
                frozen.video_resolution, frozen.video_aspect_ratio
            )
            scale = max(1.0, native_width / image_width, native_height / image_height)
            image_width, image_height = round(image_width * scale), round(image_height * scale)
            break
        else:
            if video_chain.providers:
                raise VisualStateError(video_failure_message("provider_unavailable"))
    try:
        paths = await generate_reviewed_images(
            prompt,
            user_id=user_id,
            storage_directory=directory,
            reference_image=primary_image,
            secondary_reference_image=secondary_image,
            environment_reference_image=environment if not editing and not composition else None,
            composition_reference_image=composition if not editing else None,
            review_environment_reference_image=environment,
            identity_reference=identity,
            identity_secondary_reference=identity_outfit,
            portrait_reference=snapshot.portrait_path,
            identity_reference_mode=snapshot.identity_reference_mode,
            image_edit=editing,
            goal_review="required",
            pose_goal=None if editing else opening_brief,
            review_goal=review_goal,
            size=f"{image_width}x{image_height}",
            aspect_ratio=progress.aspect_ratio,
            target_width=image_width,
            target_height=image_height,
            nearest_resolution=snapshot.kind != "actor",
            delivery_canvas=(progress.target_width, progress.target_height) if snapshot.kind == "cinematic" else None,
            size_enforced=True,
            state=state,
            save_progress=save_image,
            allow_local_correction=progress.correction_rounds < VISUAL_CORRECTION_LIMIT,
            before_submit=before_submit,
            task=AiTaskKey.visuals,
        )
    except ImageResultDownloadError:
        raise
    except ImageGenerationError as exc:
        if exc.result_unknown:
            raise
        _raise_image_review_failure(exc, state)
        reviewed = [
            candidate
            for candidate in state.candidates
            if candidate.evaluated and candidate.review is not None and candidate.review.identity is not None
        ]
        if not reviewed:
            raise
        editable_candidates = [
            c
            for c in reviewed
            if can_edit_opening(c.review) or (snapshot.kind == "cinematic" and can_repair_portrait(c.review))
        ]
        editable = next(iter(editable_candidates), None)
        if editable is not None and decision_enabled() and job.repair_count < job.repair_limit:
            await before_submit()
            editable = await _opening_repair_candidate(editable_candidates, job, progress)
        failed = (editable or reviewed[-1]).review
        begin_opening_repair(
            job,
            progress,
            reason=quality_failure_message(failed) or "候选画面未通过身份、画质或活动要求检查",
            reference_path=editable.path if editable else None,
            repair_portrait=bool(editable and can_repair_portrait(failed)),
        )
        await _save_progress(user_id, job.id, progress, stage="repairing", repair_count=job.repair_count)
        await _prepare_opening(user_id, job, snapshot, progress, directory)
        return
    resolved = resolve_asset_reference(paths[0])
    if resolved is None:
        raise VisualStateError("起始画面无法读取")
    original_data = await asyncio.to_thread(resolved[0].read_bytes)
    normalized, width, height = await asyncio.to_thread(prepare_rgb_frame, original_data, progress.aspect_ratio)
    progress.frame_width, progress.frame_height = width, height
    progress.pose_path = (
        paths[0]
        if normalized == original_data
        else await save_companion_asset_async(
            normalized, user_id=user_id, label="visual_pose", ext="png", directory=directory
        )
    )
    progress.image_confirmed = False
    progress.clear_motion()
    candidate = state.best()
    report = candidate.review if candidate else None
    evidence = report.evidence if report else None
    image_hash = await asyncio.to_thread(opening_image_hash, progress.pose_path)
    if report and report.verdict == "pass" and evidence and evidence.media_hash == image_hash:
        progress.opening_review = OpeningReview(
            image_hash=image_hash,
            requirements_hash=opening_requirements_hash(review_goal, evidence),
            report=report.model_copy(
                update={"reference_basis": visual_reference_basis(snapshot.model_dump(mode="json"))}
            ),
        )
    await _save_opening_progress(user_id, job, progress, stage="image")


async def _save_opening_progress(user_id: int, job: VisualJob, progress: VisualJobProgress, *, stage: str) -> None:
    """将合格静帧和对应检查一同保存，画面描述中断时可直接完成入库。"""
    opening = progress.opening_review
    if job.target_kind == "image" and opening and opening.report.model_verdict == "pass":
        progress.image_confirmed = True
        progress.candidate = _opening_asset(job, progress)
        progress.review_result = opening.report
        stage = "review"
    await _save_progress(user_id, job.id, progress, stage=stage)


async def _prepare_opening(
    user_id: int,
    job: VisualJob,
    snapshot: ActorClipSource | CinematicSource,
    progress: VisualJobProgress,
    directory: str,
) -> None:
    async def before_submit() -> None:
        await require_visual_generation_submission(user_id, job.id, progress.generation_id)

    if progress.creation_plan is None:
        await _save_progress(user_id, job.id, progress, stage="prepare")
        await ensure_creation_plan(user_id, job, snapshot, progress, before_submit=before_submit)
        await _save_progress(user_id, job.id, progress, stage="prepare")
    if progress.repair_reason and not progress.repair_description and not progress.repair_portrait:
        await _save_progress(user_id, job.id, progress, stage="repairing")
        await ensure_opening_repair(user_id, job, progress, snapshot=snapshot, before_submit=before_submit)
        await _save_progress(user_id, job.id, progress, stage="repairing")
    await _prepare_pose(user_id, job, snapshot, progress, directory)
    if not progress.opening_review or progress.opening_review.report.model_verdict != "pass":
        await _save_progress(user_id, job.id, progress, stage="checking")

    async def save_opening_review() -> None:
        await _save_progress(user_id, job.id, progress, stage="checking")

    opening = await review_existing_opening(
        user_id, job, progress, snapshot=snapshot, before_submit=before_submit, save_progress=save_opening_review
    )
    await _save_opening_progress(user_id, job, progress, stage="checking")
    review = opening.report
    if review.model_verdict == "pass":
        progress.preferred_opening = None
        return
    if review.status == "blocked":
        raise VisualCreationError("图片检查受到服务限制，本次制作已结束", "review_blocked")
    if review.status != "complete":
        raise VisualCreationError(
            "画面检查暂未完成", "review_invalid" if review.status == "invalid" else "review_unavailable"
        )
    if progress.preferred_opening is not None:
        progress.preferred_opening = None
        progress.pose_path = ""
        progress.opening_review = None
        progress.opening_catalog = None
        await _save_progress(user_id, job.id, progress, stage="prepare")
        await _prepare_opening(user_id, job, snapshot, progress, directory)
        return
    if snapshot.opening_frame is not None:
        raise VisualCreationError(
            quality_failure_message(review) or "安睡首帧无法与起身动作接续", "activity_unsupported"
        )
    portrait_edit = snapshot.kind == "cinematic" and can_repair_portrait(review)
    begin_opening_repair(
        job,
        progress,
        reason=quality_failure_message(review) or "画面未满足活动要求",
        reference_path=progress.pose_path if can_edit_opening(review) or portrait_edit else None,
        repair_portrait=portrait_edit,
    )
    await _save_progress(user_id, job.id, progress, stage="repairing", repair_count=job.repair_count)
    await _prepare_opening(user_id, job, snapshot, progress, directory)


def _read_confirmed_pose(progress: VisualJobProgress) -> bytes:
    fixed = progress.fixed_redo_opening
    try:
        resolved = resolve_asset_reference(progress.pose_path)
        if resolved is None:
            raise VisualStateError("已确认的起始画面无法读取")
        data = resolved[0].read_bytes()
    except (OSError, VisualStateError) as exc:
        if fixed is not None:
            raise VisualCreationError("原来的起始画面无法读取，本次重做已结束", "evidence_invalid") from exc
        raise
    if fixed and (progress.pose_path != fixed.path or hashlib.sha256(data).hexdigest() != fixed.content_hash):
        raise VisualCreationError("原来的起始画面已变化，本次重做已结束", "evidence_invalid")
    return data


async def _check_confirmed_geometry(progress: VisualJobProgress) -> None:
    data = await asyncio.to_thread(_read_confirmed_pose, progress)
    original_size = await asyncio.to_thread(probe_visual_image, data)
    if not visual_aspect_matches(*original_size, progress.target_width, progress.target_height):
        raise VisualStateError("起始画面与目标画幅不一致，请重新准备画面")
    progress.frame_width, progress.frame_height = original_size
    progress.aspect_ratio = _delivery_aspect(progress)


async def _read_redo_character_references(source: VisualSourceMetadata) -> tuple[str, ...]:
    if not isinstance(source, CinematicSource):
        raise VisualCreationError("冻结首帧与本次重做的影像类型不符", "evidence_invalid")
    try:
        return await read_character_references(source, include_scene=True)
    except VisualStateError as exc:
        raise VisualCreationError(str(exc), "evidence_invalid") from exc


async def _opening_reference(source: VisualSourceMetadata, progress: VisualJobProgress) -> str | None:
    if source.image_upgrade is not None:
        return await asyncio.to_thread(upgrade_reference_uri, source.image_upgrade)
    if fixed := progress.fixed_redo_opening:
        try:
            return await asyncio.to_thread(read_visual_reference, fixed.path, fixed.content_hash)
        except VisualStateError as exc:
            raise VisualCreationError(str(exc), "evidence_invalid") from exc
    return await asyncio.to_thread(read_valid_image_data_uri, progress.pose_path)


def _motion_design_prompt(source: ActorClipSource | CinematicSource | SceneMediaSource) -> str:
    loop = video_generation_kind(source) == "loop"
    if source.kind == "scene":
        return SCENE_MOTION_DESIGN + ("\n" + DESKTOP_SCENE_LOOP_MOTION if loop else "")
    prompt = VISUAL_MOTION_DESIGN + "\n" + CHARACTER_LOOP_PLAN
    return prompt + ("\n" + CHARACTER_LOOP_MOTION if loop else "")


async def _prepare_motion(
    user_id: int,
    job: VisualJob,
    snapshot: ActorClipSource | CinematicSource,
    progress: VisualJobProgress,
    review_observation: str,
) -> str:
    pose = await _opening_reference(snapshot, progress)
    if not pose:
        raise VisualStateError("已确认的起始画面无法读取")

    async def before_submit() -> None:
        await require_visual_generation_submission(user_id, job.id, progress.generation_id)

    kind = video_generation_kind(snapshot)
    plan = progress.creation_plan
    # 待机旧方案的活动摘要也可能含有转头、移开视线等编排。动作定义、明确要求和持物另行提供。
    idle_redo = (
        kind == "loop"
        and snapshot.action.performance_role == "idle"
        and progress.fixed_redo_opening is not None
        and not snapshot.image_upgrade
    )
    script = await vision_chat_json(
        user_id,
        _motion_design_prompt(snapshot),
        {
            "action": progress.action_description,
            "performance": action_performance_direction(snapshot),
            "requirements": snapshot.requirements,
            "creation_plan": plan.model_dump(include={"activity"} if progress.fixed_redo_opening else None)
            if plan and not idle_redo
            else None,
            "required_props": plan.required_props if plan else [],
            "fixed_opening": progress.fixed_redo_opening is not None or snapshot.opening_frame is not None,
            "kind": kind,
            **upgrade_motion_context(snapshot.image_upgrade),
            **(
                {"personality": snapshot.persona["personality"]}
                if snapshot.image_upgrade and snapshot.persona.get("personality")
                else {}
            ),
            "duration_seconds": progress.duration_seconds,
            "feedback": job.feedback,
            "video_feedback": job.video_feedback,
            "customization_priority": progress.customization_priority,
            "previous_motion": progress.motion_prompt,
            "review_observation": review_observation,
            "use_when": snapshot.action.use_when,
            "avoid_when": snapshot.action.avoid_when,
        },
        response_model=CharacterMotionScript,
        schema_name="visual_motion_script",
        preserve_choices=("feasible", "failure_kind", "steady_loop"),
        reference_images=(pose,),
        before_submit=before_submit,
        task=AiTaskKey.visuals,
    )
    if not script.feasible or not script.motion_prompt.strip():
        raise VisualMotionError(script)
    progress.steady_loop = kind == "loop" and script.steady_loop and studio_video_metadata(snapshot) is None
    return script.motion_prompt.strip()


def _opening_asset(job: VisualJob, progress: VisualJobProgress) -> VisualAsset:
    catalog = progress.opening_catalog
    return VisualAsset(
        media_kind="image",
        media_path=progress.pose_path,
        width=progress.frame_width or progress.target_width,
        height=progress.frame_height or progress.target_height,
        catalog_title=catalog.title if catalog else "",
        visual_description=catalog.description if catalog else "",
        creation_plan=progress.creation_plan,
        media_semantics=progress.opening_review.media_semantics if progress.opening_review else None,
        feedback=job.feedback,
        video_feedback=job.video_feedback,
    )


async def _process_candidate(user_id: int, job: VisualJob, progress: VisualJobProgress, directory: str) -> VisualAsset:
    resolved = resolve_asset_reference(progress.source_path)
    if resolved is None:
        raise VisualStateError("已下载的视频无法读取")
    source = resolved[0]
    opening = None
    if reference := progress.loop_reference:
        try:
            image, _ = await asyncio.to_thread(read_visual_reference_bytes, reference.path, reference.content_hash)
        except VisualStateError as exc:
            raise VisualCreationError(str(exc), "evidence_invalid") from exc
        opening = LoopOpening(image, reference.frame_count)
    if job.asset_kind == "actor":
        media = await prepare_actor_asset(source, user_id, directory, preserve_alpha=False, loop_opening=opening)
    else:
        media = await _prepare_desktop_asset(user_id, job, progress, source, directory, opening)
    return VisualAsset(
        **media.model_dump(exclude_unset=True),
        input_image_path=progress.pose_path,
        creation_plan=progress.creation_plan,
        feedback=job.feedback,
        video_feedback=job.video_feedback,
    )


async def _prepare_desktop_asset(
    user_id: int, job: VisualJob, progress: VisualJobProgress, source: Path, directory: str, opening: LoopOpening | None
) -> VisualAsset:
    async with media_work_directory(user_id) as root:
        temporary = root / "desktop.mp4"
        result = await run_blocking(
            prepare_desktop_video, source, temporary, aspect_ratio=_delivery_aspect(progress), loop_opening=opening
        )
        video = await save_companion_asset_async(
            temporary,
            user_id=user_id,
            label="visual_video",
            ext="mp4",
            directory=directory,
        )
        poster = await save_companion_asset_async(
            result.cover, user_id=user_id, label="visual_cover", ext="webp", directory=directory
        )
        first_frame = None
        if job.asset_kind == "cinematic":
            path = await save_companion_asset_async(
                result.first_frame, user_id=user_id, label="visual_first_frame", ext="png", directory=directory
            )
            first_frame = VisualFrameRef(path=path, content_hash=hashlib.sha256(result.first_frame).hexdigest())
        return VisualAsset(
            media_kind="video",
            media_path=video,
            poster_path=poster,
            delivery_first_frame=first_frame,
            width=result.width,
            height=result.height,
            duration_ms=result.duration_ms,
        )


async def _review_video_overview(
    user_id: int,
    evidence: ReviewEvidence,
    review: VisualReview,
    before_submit: Callable[[], Awaitable[None]],
    *,
    recheck_loop: bool,
) -> VisualVideoReview:
    desktop_loop = json.loads(evidence.context_json).get("desktop_loop_review") is True
    saved = {
        "verdict": review.goal.verdict if review.goal and review.goal.verdict != "review" else None,
        "quality_verdict": review.quality.verdict if review.quality and review.quality.verdict != "review" else None,
    }
    if desktop_loop and saved["verdict"] == "pass":
        saved["loop_motion_verdict"] = "pass"

    async def assess(view: ReviewEvidence, questions: dict[str, str] | None = None) -> VisualVideoReview:
        context = json.loads(view.context_json)
        context.pop("face_sequence_policy", None)
        if questions:
            context["overview_questions"] = questions
        payload = {**context, "saved_decisions": saved.copy()}
        images = await read_review_evidence(view)
        if not desktop_loop:
            return await vision_chat_json(
                user_id,
                evidence.policy_prompt,
                payload,
                response_model=VisualVideoReview,
                schema_name="visual_video_review",
                preserve_choices=("verdict", "quality_verdict"),
                reference_images=images,
                image_labels=view.image_labels,
                before_submit=before_submit,
                task=AiTaskKey.visuals,
            )
        result = await vision_chat_json(
            user_id,
            evidence.policy_prompt,
            payload,
            response_model=DesktopLoopVideoReview,
            schema_name="desktop_loop_video_review",
            preserve_choices=("verdict", "quality_verdict", "loop_motion_verdict"),
            reference_images=images,
            image_labels=view.image_labels,
            before_submit=before_submit,
            task=AiTaskKey.visuals,
        )
        if (
            saved["verdict"] is None
            and result.verdict != "fail"
            and (
                result.loop_motion_verdict == "fail"
                or (result.verdict == "pass" and result.loop_motion_verdict == "review")
            )
        ):
            result.verdict = result.loop_motion_verdict
            result.reason = result.loop_motion_reason
        return result

    overview = video_overview(evidence)
    result = await assess(overview)
    if not recheck_loop:
        return result
    goal = saved["verdict"] or result.verdict
    quality = saved["quality_verdict"] or result.quality_verdict
    questions = {}
    if goal == "review":
        questions["goal"] = result.reason
    if quality == "review":
        questions["quality"] = result.quality_reason
    if not questions:
        return result
    detail = video_overview(evidence, full_frames=True)
    if detail.images == overview.images:
        return result
    saved["verdict"] = None if goal == "review" else goal
    saved["quality_verdict"] = None if quality == "review" else quality
    if "goal" not in questions and isinstance(result, DesktopLoopVideoReview):
        saved.setdefault("loop_motion_verdict", result.loop_motion_verdict)
    detailed = await assess(detail, questions)
    if goal == "review":
        result.verdict = detailed.verdict
        result.reason = detailed.reason
        result.media_semantics = detailed.media_semantics
        if isinstance(result, DesktopLoopVideoReview) and isinstance(detailed, DesktopLoopVideoReview):
            result.loop_motion_verdict = detailed.loop_motion_verdict
            result.loop_motion_reason = detailed.loop_motion_reason
        if detailed.catalog is not None:
            result.catalog = detailed.catalog
    if quality == "review":
        result.quality_verdict = detailed.quality_verdict
        result.quality_reason = detailed.quality_reason
    return result


def _video_goal_decision(result: VisualVideoReview) -> ReviewDecision:
    reason = result.reason.strip()
    if isinstance(result, DesktopLoopVideoReview) and result.verdict == result.loop_motion_verdict == "fail":
        motion_reason = result.loop_motion_reason.strip()
        if reason in motion_reason:
            reason = motion_reason
        elif motion_reason not in reason:
            reason = f"{reason}\n{motion_reason}"[:1000]
    return ReviewDecision(verdict=result.verdict, reason=reason)


async def _review_visual_video_quality(
    user_id: int,
    result: VisualVideoReview,
    evidence: ReviewEvidence,
    before_submit: Callable[[], Awaitable[None]],
) -> ReviewDecision:
    quality = ReviewDecision(verdict=result.quality_verdict, reason=result.quality_reason)
    if quality.verdict == "pass" and "scene_transition_index" in json.loads(evidence.context_json):
        config = await require_image_goal_review_config(user_id, AiTaskKey.visuals)
        scene = await review_video_transition(config, evidence, "scene_transition", before_submit)
        if scene and scene.verdict != "pass":
            return scene
    return quality


async def _evaluate_candidate(user_id: int, job: VisualJob, progress: VisualJobProgress) -> None:
    async def before_submit() -> None:
        await require_visual_generation_submission(user_id, job.id, progress.generation_id)

    async def save() -> None:
        await _save_progress(user_id, job.id, progress, stage="review")

    await review_character_video(user_id, job, progress, before_submit=before_submit, save=save)


async def review_character_video(
    user_id: int,
    job: VisualJob,
    progress: VisualJobProgress,
    *,
    before_submit: Callable[[], Awaitable[None]],
    save: Callable[[], Awaitable[None]],
) -> None:
    """审核已制成的角色视频。调用方逐次核对执行资格、保存候选和证据，审核本身不发布。"""
    candidate = progress.candidate
    if candidate is None:
        raise VisualStateError("制作的视频缺失")
    source = visual_snapshot(job).source
    review = progress.review_result
    if review is None:
        review = VisualReview(
            required=("identity", "goal", "quality", "face")
            if MediaChainState.model_validate_json(progress.video_chain_json or "{}").refine_character_faces
            else ("identity", "goal", "quality"),
            reference_basis=visual_reference_basis(source.model_dump(mode="json")),
        )
        progress.review_result = review
    if source.kind == "scene":
        raise VisualStateError("环境视频须使用环境检查")
    await before_submit()
    if (
        progress.identity_evidence
        and (review.identity is None or review.identity.verdict == "review")
        and not await asyncio.to_thread(review_media_intact, progress.identity_evidence, candidate.media_path)
    ):
        raise VisualCreationError("原视频或身份检查依据已变化，无法继续核对", "evidence_invalid")
    if review.needs_new_portrait_candidate:
        return
    resolved = resolve_asset_reference(candidate.media_path)
    reference = await _opening_reference(source, progress)
    if resolved is None or not reference:
        raise VisualStateError("视频或已确认的参考画面无法读取")
    redo_references = ()
    if progress.fixed_redo_opening and (progress.identity_evidence is None or progress.video_evidence is None):
        redo_references = await _read_redo_character_references(source)
    kind = video_generation_kind(source)
    desktop_loop = kind == "loop"
    samples = await asyncio.to_thread(
        sample_desktop_video_frames,
        resolved[0],
        sample_count=9,
        max_edge=1536,
        background=(172, 195, 213) if source.kind == "actor" else None,
        include_opening_transition=True,
        include_loop_boundary=desktop_loop,
        include_scene_changes=True,
        include_face_details=progress.identity_evidence is None or progress.video_evidence is None,
    )
    uris = tuple(build_data_uri(frame, "image/webp") for frame in samples.frames)
    face_details = tuple((time, build_data_uri(pixels, "image/webp")) for time, pixels in samples.face_details)
    sheet = None
    if "face" in review.required and face_details:
        original, _ = await asyncio.to_thread(read_visual_reference_bytes, source.portrait_path, source.portrait_hash)
        sheet = await asyncio.to_thread(face_sequence_sheet, samples.face_details, original)
    face_sequence = build_data_uri(sheet[1], "image/webp") if sheet else None
    references = (reference,)
    async with SESSION_LOCAL() as db:
        language = resolve_language(await get_user_setting(db, user_id, "language"))

    async def save_identity_evidence(evidence: ReviewEvidence) -> None:
        progress.identity_evidence = evidence
        await save()

    if review.identity is None or review.identity.verdict == "review":
        identity_references = ()
        if progress.identity_evidence is None:
            identity_references = redo_references[:-1] if redo_references else await read_character_references(source)
        identity_review = await review_character_frames_with_references(
            user_id,
            identity_references,
            uris,
            portrait_source_roles(separate_body=source.identity_reference_role == "fullbody")
            + VISUAL_VIDEO_IDENTITY_REVIEW
            + PORTRAIT_IDENTITY_REVIEW,
            task=AiTaskKey.visuals,
            before_submit=before_submit,
            evidence=progress.identity_evidence,
            save_evidence=save_identity_evidence,
            media_path=candidate.media_path,
            frame_times_seconds=samples.times_seconds,
            face_details=face_details,
            face_sequence=face_sequence,
            compare_portrait=True,
        )
        if identity_review is not None:
            if identity_review.status == "complete" or review.identity is None:
                review.identity = ReviewDecision(verdict=identity_review.verdict, reason=identity_review.reason)
            review.status = identity_review.status
            progress.identity_evidence = identity_review.evidence
            review.evidence = merge_review_evidence(progress.identity_evidence, progress.video_evidence)
        await save()
        if review.status == "blocked":
            raise VisualCreationError("视频身份检查受到限制", "review_blocked")
        if unconfirmed_video_identity(review):
            return
        if review.identity is None or review.identity.verdict == "review":
            raise VisualCreationError(
                "视频身份检查暂未完成", "review_invalid" if review.status == "invalid" else "review_unavailable"
            )
    if (
        review.goal is None
        or review.goal.verdict == "review"
        or review.quality is None
        or review.quality.verdict == "review"
    ):
        try:
            has_scene_reference = source.kind == "cinematic"
            if has_scene_reference and progress.video_evidence is None:
                scene = source.scene
                references = (
                    *references,
                    redo_references[-1]
                    if redo_references
                    else await asyncio.to_thread(read_visual_reference, scene.path, scene.content_hash),
                )
            review_payload: dict[str, object] = {
                "isolated_subject": job.asset_kind == "actor",
                "has_scene_reference": has_scene_reference,
                "video_feedback": job.video_feedback,
                "kind": kind,
                "duration_seconds": progress.duration_seconds,
                "frame_times_seconds": samples.times_seconds,
                "face_detail_times_seconds": tuple(time for time, _ in face_details),
                "reference_frame_count": len(references),
                "output_language": language,
                "action": progress.action_description,
                "planned_activity": progress.creation_plan.activity if progress.creation_plan else None,
                "performance": action_performance_direction(source),
                "requirements": source.requirements,
                "required_props": progress.creation_plan.required_props if progress.creation_plan else [],
                "feedback": job.feedback,
                "customization_priority": progress.customization_priority,
                "action_conditions": {"use_when": source.action.use_when, "avoid_when": source.action.avoid_when},
                "paired_opening": source.opening_frame is not None,
                "requires_visible_motion": desktop_loop or source.image_upgrade is not None,
                **({"desktop_loop_review": True} if desktop_loop else {}),
                **upgrade_motion_context(source.image_upgrade),
            }
            original_evidence = progress.video_evidence
            if progress.video_evidence is None:
                images = (*references, *uris, *(uri for _, uri in face_details))
                labels = review_image_labels(
                    len(references), len(uris), samples.times_seconds, tuple(t for t, _ in face_details)
                )
                if "face" in review.required:
                    if samples.face_transient_times:
                        review_payload["face_transient_times"] = samples.face_transient_times
                    if sheet and face_sequence:
                        review_payload.update(
                            face_sequence_index=len(images),
                            face_sequence_times_seconds=sheet[0],
                            face_sequence_policy=VISUAL_FACE_REVIEW_CONTEXT + FACE_SEQUENCE_POLICY,
                        )
                        images = (*images, face_sequence)
                        labels = (*labels, FACE_SEQUENCE_LABEL)
                    motion_source = MediaChainState.model_validate_json(
                        progress.video_chain_json or "{}"
                    ).face_motion_source
                    if motion_source:
                        base = resolve_asset_reference(motion_source)
                        comparison = (
                            await asyncio.to_thread(face_motion_comparison, base[0], samples.face_details)
                            if base and sheet
                            else None
                        )
                        if not comparison:
                            raise VisualCreationError("缺少原表演与成片的面部依据", "review_unavailable")
                        review_payload.update(
                            face_motion_index=len(images),
                            face_structure_loss_times=comparison.loss_times,
                            face_sequence_policy=VISUAL_FACE_REVIEW_CONTEXT
                            + FACE_SEQUENCE_POLICY
                            + FACE_PERFORMANCE_POLICY,
                        )
                        images = (*images, build_data_uri(comparison.image, "image/webp"))
                        labels = (*labels, FACE_MOTION_LABEL)
                    if not sheet:
                        review_payload.update(
                            face_review_full_frames=True,
                            face_sequence_policy=VISUAL_FACE_REVIEW_CONTEXT
                            + VIDEO_FACE_DETAIL_REVIEW
                            + " 对全帧及可用局部核对可见面部，合理背影、遮挡和不具这些结构的角色尊重原目标。"
                            "明确变形或持续失焦为 fail，需要看清但依据不足为 review，可核实且符合目标为 pass。",
                        )
                    if samples.face_transition:
                        review_payload.update(
                            face_transition_index=len(images),
                            face_transition_policy=VISUAL_FACE_REVIEW_CONTEXT + FACE_TRANSITION_POLICY,
                        )
                        images = (*images, build_data_uri(samples.face_transition, "image/webp"))
                        labels = (*labels, FACE_TRANSITION_LABEL)
                if samples.scene_transition:
                    review_payload.update(
                        scene_transition_index=len(images),
                        scene_transition_policy=VISUAL_SPECIALIST_REVIEW_CONTEXT + SCENE_TRANSITION_POLICY,
                    )
                    images = (*images, build_data_uri(samples.scene_transition, "image/webp"))
                    labels = (*labels, SCENE_TRANSITION_LABEL)
                progress.video_evidence = await freeze_review_evidence(
                    user_id,
                    images,
                    prompt=DESKTOP_LOOP_VIDEO_REVIEW if desktop_loop else VISUAL_VIDEO_REVIEW,
                    labels=labels,
                    context=review_payload,
                    media_path=candidate.media_path,
                )
            portrait = progress.identity_evidence.images[0] if desktop_loop and progress.identity_evidence else None
            progress.video_evidence = await freeze_video_overview(user_id, progress.video_evidence, portrait=portrait)
            if progress.video_evidence is not original_evidence:
                review.evidence = merge_review_evidence(progress.identity_evidence, progress.video_evidence)
                await save()
            result = await _review_video_overview(
                user_id,
                progress.video_evidence,
                review,
                before_submit,
                recheck_loop=desktop_loop,
            )
            if result.catalog is not None:
                _apply_catalog(candidate, result.catalog)
            if review.goal is None or review.goal.verdict == "review":
                if result.verdict == "pass" and result.media_semantics is None:
                    raise ValueError("视频检查缺少实际表现与适用条件")
                review.goal = _video_goal_decision(result)
                candidate.media_semantics = result.media_semantics
                if result.verdict == "pass" and source.image_upgrade and (usage := source.image_upgrade.usage):
                    if not preserves_image_usage(usage, result.media_semantics):
                        review.goal = ReviewDecision(verdict="fail", reason="视频中的活动或适用情境与原图不符")
                    else:
                        candidate.media_semantics = usage.model_copy(
                            update={"motion_intensity": result.media_semantics.motion_intensity}
                        )
            if review.quality is None or review.quality.verdict == "review":
                review.quality = await _review_visual_video_quality(
                    user_id, result, progress.video_evidence, before_submit
                )
            review.status = "complete"
            if candidate.body is not None and result.head_anchor is not None:
                # 审核图可能同时含多格。落在主体外的坐标会让客户端算出反向的头部交互区。
                x = round(result.head_anchor.x * (candidate.width - 1))
                y = round(result.head_anchor.y * (candidate.height - 1))
                left, top, right, bottom = candidate.body.body_bounds or (0, 0, candidate.width, candidate.height)
                candidate.body.head_anchor = (x, y) if left <= x < right and top <= y < bottom else None
        except LlmCallBlockedError:
            raise
        except Exception as exc:
            logger.warning("Visual video review unavailable", extra={"job_id": job.id}, exc_info=True)
            review.status = review_failure_status(exc)
            await save()
            if review.status == "blocked":
                raise VisualCreationError("视频检查受到限制", "review_blocked") from exc
            raise VisualCreationError("视频检查暂未完成", "review_unavailable") from exc
    if "face" in review.required and (review.face is None or review.face.verdict == "review"):
        evidence = progress.video_evidence
        if evidence is None:
            raise VisualCreationError("视频缺少冻结的面部检查依据", "review_unavailable")
        config = await require_image_goal_review_config(user_id, AiTaskKey.visuals)
        observation, status = await review_face_sequence(
            config, evidence, json.loads(evidence.context_json)["face_sequence_policy"], before_submit
        )
        review.face = observation or review.face
        review.status = status
        if status != "complete":
            await save()
            raise VisualCreationError(
                "视频面部复核暂未完成", "review_blocked" if status == "blocked" else "review_unavailable"
            )
    review.evidence = merge_review_evidence(progress.identity_evidence, progress.video_evidence) or review.evidence
    if review.status == "complete" and all(
        (decision := getattr(review, name)) is not None and decision.verdict in {"pass", "fail"}
        for name in review.required
    ):
        progress.identity_evidence = progress.video_evidence = None
    await save()


def _apply_catalog(candidate: VisualAsset, catalog: VisualCatalogMetadata) -> None:
    candidate.catalog_title = catalog.title
    candidate.visual_description = catalog.description


async def _describe_opening(
    user_id: int, job: VisualJob, progress: VisualJobProgress, *, asset_kind: VisualAssetKind
) -> None:
    opening = progress.opening_review if asset_kind == "cinematic" else None

    async def before_submit() -> None:
        await require_visual_generation_submission(user_id, job.id, progress.generation_id)

    try:
        if progress.opening_catalog is None:
            async with SESSION_LOCAL() as db:
                language = resolve_language(await get_user_setting(db, user_id, "language"))
            if opening is not None:
                reference = await asyncio.to_thread(read_visual_reference, progress.pose_path, opening.image_hash)
                result = await vision_chat_json(
                    user_id,
                    CINEMATIC_STILL_DESCRIPTION,
                    {"output_language": language},
                    response_model=CinematicStillDescription,
                    schema_name="visual_still_catalog",
                    reference_images=(reference,),
                    before_submit=before_submit,
                    task=AiTaskKey.visuals,
                )
                if opening.media_semantics is None:
                    opening.media_semantics = result.media_semantics
                progress.opening_catalog = result.catalog
            else:
                frames, times = await run_blocking(sample_visual_catalog, progress.pose_path, "image", None)
                progress.opening_catalog = await describe_visual_catalog(
                    user_id,
                    media_kind="image",
                    asset_kind=asset_kind,
                    frames=frames,
                    frame_times_seconds=times,
                    language=language,
                    before_submit=before_submit,
                )
        if progress.candidate is not None and progress.candidate.media_kind == "image":
            if progress.opening_catalog is not None:
                _apply_catalog(progress.candidate, progress.opening_catalog)
            if opening is not None:
                progress.candidate.media_semantics = opening.media_semantics
    except LlmCallBlockedError:
        return
    except Exception:
        logger.warning("Visual still catalog metadata unavailable", extra={"job_id": job.id}, exc_info=True)


async def _describe_video(user_id: int, job: VisualJob, progress: VisualJobProgress) -> None:
    candidate = progress.candidate
    if candidate is None or candidate.catalog_title:
        return

    async def before_submit() -> None:
        await require_visual_generation_submission(user_id, job.id, progress.generation_id)

    try:
        frames, times = await run_blocking(sample_visual_catalog, candidate.media_path, "video", candidate.duration_ms)
        async with SESSION_LOCAL() as db:
            language = resolve_language(await get_user_setting(db, user_id, "language"))
        catalog = await describe_visual_catalog(
            user_id,
            media_kind="video",
            asset_kind=job.asset_kind,
            frames=frames,
            frame_times_seconds=times,
            language=language,
            before_submit=before_submit,
        )
        _apply_catalog(candidate, catalog)
    except LlmCallBlockedError:
        return
    except Exception:
        logger.warning("Visual video catalog metadata unavailable", extra={"job_id": job.id}, exc_info=True)


def _publication_snapshot(snapshot: VisualSnapshot, progress: VisualJobProgress) -> VisualSnapshot:
    if snapshot.source.kind == "scene":
        return snapshot.model_copy(
            update={
                "review_reason": progress.review_result.goal.reason
                if progress.review_result and progress.review_result.goal
                else "",
                "review_result": progress.review_result,
                "source": snapshot.source.model_copy(
                    update={
                        "presentation_approved": progress.review_result is not None
                        and progress.review_result.verdict == "pass"
                    }
                ),
            }
        )
    source = snapshot.source.model_copy(
        update={
            "plan": progress.creation_plan,
            "media_semantics": progress.candidate.media_semantics if progress.candidate else None,
        }
    )
    if isinstance(source, CinematicSource) and progress.candidate:
        source.delivery_first_frame = progress.candidate.delivery_first_frame
    source.presentation_approved = progress.review_result is not None and progress.review_result.verdict == "pass"
    return snapshot.model_copy(
        update={
            "source": source,
            "review_reason": progress.review_result.goal.reason
            if progress.review_result and progress.review_result.goal
            else "",
            "review_result": progress.review_result,
        }
    )


async def _finish_job(
    user_id: int, job_id: int, progress: VisualJobProgress, *, allow_followup_work: bool = True
) -> None:
    published: PublishedVisual | None = None
    resolved_candidate = resolve_asset_reference(progress.candidate.media_path if progress.candidate else None)
    if (
        resolved_candidate is None
        or progress.review_result is None
        or progress.review_result.evidence is None
        or await asyncio.to_thread(compute_file_sha256, resolved_candidate[0])
        != progress.review_result.evidence.media_hash
    ):
        raise VisualCreationError("检查证据与媒体内容不匹配，候选已保留", "evidence_invalid")
    fixed = progress.fixed_redo_opening
    if fixed and await asyncio.to_thread(asset_file_hash, fixed.path) != fixed.content_hash:
        raise VisualCreationError("原来的起始画面已变化，未替换作品", "evidence_invalid")
    async with SESSION_LOCAL() as db:
        job, _ = await publication_rows(db, user_id, job_id)
        saved = visual_progress(job)
        if saved is None or saved.generation_id != progress.generation_id or job.state not in {"queued", "running"}:
            return
        if progress.candidate is None:
            raise VisualStateError("当前制作还没有可用成品")
        failure = quality_failure_message(progress.review_result)
        if progress.review_result is None or progress.review_result.model_verdict != "pass":
            raise VisualCreationError(
                failure or "检查依据尚未完成",
                "review_unavailable" if progress.review_result is None else "quality_failed",
            )
        frozen = visual_snapshot(job)
        if progress.review_result.reference_basis != visual_reference_basis(frozen.source.model_dump(mode="json")):
            raise VisualCreationError("检查依据与原任务参考不匹配，候选已保留", "evidence_invalid")
        if frozen.source.kind in {"actor", "cinematic"} and not await visual_identity_is_current(
            db, user_id, frozen.source.identity
        ):
            raise VisualCreationError("原任务身份已变化，制作已结束", "stale_identity")
        if frozen.source.image_upgrade and (usage := frozen.source.image_upgrade.usage):
            actual = progress.candidate.media_semantics
            if actual is None or not preserves_image_usage(usage, actual):
                raise VisualCreationError("视频未保留原图中的活动或适用情境", "quality_failed")
        asset = progress.candidate
        snapshot = _publication_snapshot(frozen, progress)
        if asset.media_kind == "video" and snapshot.kind != "actor":
            if saved.fixed_redo_opening != fixed or (fixed and progress.pose_path != fixed.path):
                raise VisualCreationError("无法核对重做沿用的原始首帧，未替换作品", "evidence_invalid")
            # 入库与恢复均绑定本次确认的输入图，处理后的首帧只属于视频派生物。
            asset = asset.model_copy(update={"input_image_path": progress.pose_path})
            progress.candidate = asset
        progress.recovery = None
        progress.recovery_stage = ""
        checkpoint = progress.model_dump(mode="json")
        emit_ws_event(db, user_id=user_id, event_type="media.review.updated", payload={"job_id": str(job_id)})
        if job.request_source != "base_preparation":
            await lock_life_result_delivery(db, user_id)
        publication = await publish_visual_result(db, user_id, job, asset, snapshot=snapshot, checkpoint=checkpoint)
        published = publication.visual
        completed = publication.completed
        persisted = {
            "state": "succeeded",
            "stage": "complete",
            "error": None,
            "checkpoint": checkpoint,
            "revision": completed.revision,
            "finished_at": completed.finished_at,
            "updated_at": completed.updated_at,
            "result_visual_id": published.id,
            "result_version_id": published.current_version_id,
        }
        for key, value in persisted.items():
            set_committed_value(job, key, value)
        await settle_visual_steps(
            db,
            user_id,
            job,
            result_ref={
                "visual_id": published.id,
                "visual_version_id": published.current_version_id,
                "version": published.version,
            },
            original_media=EpisodeOriginalAsset(published.media_kind, published.media_path, published.poster_path)
            if job.library_work_id is None
            else None,
            additional_events=[]
            if job.request_source in {"base_preparation", "stage_preparation"}
            else [
                LifeEventInput(
                    event_key=f"visual:{job.id}:{published.id}:{published.version}",
                    kind="visual.ready",
                    source="visuals",
                    fact_type="result",
                    fact={"visual_id": published.id, "media_kind": published.media_kind, "version": published.version},
                    result_ref={
                        "visual_id": published.id,
                        "visual_version_id": published.current_version_id,
                        "version": published.version,
                    },
                )
            ],
        )
        if published.asset_kind == "cinematic" and published.media_kind == "video":
            emit_ws_event(db, user_id=user_id, event_type="companion.visual.preparation_requested", payload={})
        await notify_visuals_updated(db, user_id)
        await db.commit()
    if published is not None and allow_followup_work and not publication.catalog_complete:
        schedule_visual_catalog(user_id, published.id)
    if published is not None and allow_followup_work and job.purpose in {"create", "upgrade"}:
        notify_visual_ready(user_id)
        if published.asset_kind == "actor":
            request_base_motion_preparation(user_id)


async def _pause_visual_job(user_id: int, job_id: int, generation_id: str) -> None:
    async with SESSION_LOCAL() as db:
        job = await visual_job_row(db, user_id, job_id, lock=True)
        saved = visual_progress(job)
        if saved is None or saved.generation_id != generation_id or job.state not in {"queued", "running"}:
            return
        saved.recovery_stage = job.stage
        if visual_progress_has_unknown_submission(saved):
            saved.failure_reason, saved.recovery = "result_unknown", "reconciling"
        job.state, job.stage, job.error, job.not_before = "paused", RECOVERY_PENDING, None, utc_now()
        await _write_recovery(db, job, saved)


def _visual_job_error(exc: Exception, progress: VisualJobProgress, *, stage: str) -> str:
    if progress.submission_unknown:
        return _unknown_submission_message(progress)
    if isinstance(
        exc, (VisualStateError, FrameAspectError, VideoProcessError, ImageGenerationError, VideoQueueStoppedError)
    ):
        return str(exc)
    phase = {
        "prepare": "安排活动",
        "repairing": "完善画面",
        "checking": "检查画面",
        "image": "制作画面",
        "motion": "设计视频动作",
        "video": "制作视频",
        "download": "下载视频",
        "process": "处理视频",
        "review": "检查视频",
    }.get(stage, "准备素材")
    if isinstance(exc, VisualReasoningError):
        return f"{phase}未完成：{exc}"
    return f"{phase}暂未完成，已保留当前进度。"


_SCENE_PHASE_TEXT: dict[str, str] = {"dawn": "黎明", "day": "白天", "dusk": "黄昏", "night": "夜间"}


def scene_motion_requirements(source: SceneMediaSource) -> str:
    """环境视频的完整变化目标：用户要求加上冻结的适用时段光线。"""

    phase = _SCENE_PHASE_TEXT.get(source.day_phase or "")
    if phase is None:
        return source.requirements
    target = f"呈现同一环境在{phase}的自然光线（{source.day_phase}）"
    return f"{target}；{source.requirements}" if source.requirements else target


async def _prepare_scene_opening(
    user_id: int, job: VisualJob, source: SceneMediaSource, progress: VisualJobProgress, directory: str
) -> None:
    if progress.pose_path:
        return
    resolved = resolve_asset_reference(source.scene.path)
    if resolved is None:
        raise VisualStateError("环境素材无法读取，请重新选择环境")
    data = await asyncio.to_thread(resolved[0].read_bytes)
    if hashlib.sha256(data).hexdigest() != source.scene.content_hash:
        raise VisualStateError("环境素材已变化，请重新选择环境")
    reference_path = source.scene.path
    if source.day_phase is not None:
        state = ImageChainState.model_validate_json(progress.image_chain_json or "{}")

        async def save_image(value: ImageChainState) -> None:
            record_visual_image_correction(progress, progress.image_chain_json, value)
            progress.image_chain_json = value.model_dump_json()
            await _save_progress(user_id, job.id, progress, stage="image")

        async def before_submit() -> None:
            await require_visual_generation_submission(user_id, job.id, progress.generation_id)

        context = {
            "requirements": scene_motion_requirements(source),
            "feedback": job.feedback,
            "video_feedback": job.video_feedback,
            "customization_priority": progress.customization_priority,
        }
        review_goal = SCENE_PHASE_IMAGE_TEMPLATE.format(context=json.dumps(context, ensure_ascii=False))
        if progress.correction_instruction:
            context["review_observation"] = progress.correction_instruction
        prompt = SCENE_PHASE_IMAGE_TEMPLATE.format(context=json.dumps(context, ensure_ascii=False))
        try:
            paths = await generate_scene_images(
                prompt,
                review_goal=review_goal,
                user_id=user_id,
                storage_directory=directory,
                target_width=progress.target_width,
                target_height=progress.target_height,
                reference_image=source.scene.path,
                state=state,
                save_progress=save_image,
                allow_local_correction=progress.correction_rounds < VISUAL_CORRECTION_LIMIT,
                before_submit=before_submit,
                task=AiTaskKey.visuals,
            )
        except ImageResultDownloadError:
            raise
        except ImageGenerationError as exc:
            if exc.result_unknown:
                raise
            _raise_image_review_failure(exc, state)
            if any(candidate.review for candidate in state.candidates):
                raise VisualCreationError(str(exc), "quality_failed") from exc
            raise
        generated = resolve_asset_reference(paths[0])
        if generated is None:
            raise VisualStateError("时段环境画面无法读取")
        data = await asyncio.to_thread(generated[0].read_bytes)
        reference_path = paths[0]
    normalized, width, height = await asyncio.to_thread(prepare_rgb_frame, data, _delivery_aspect(progress))
    progress.pose_path = (
        reference_path
        if normalized == data
        else await save_companion_asset_async(
            normalized, user_id=user_id, label="visual_pose", ext="png", directory=directory
        )
    )
    progress.frame_width, progress.frame_height = width, height
    await _save_progress(user_id, job.id, progress, stage="image")


async def _prepare_scene_motion(
    user_id: int,
    job: VisualJob,
    source: SceneMediaSource,
    progress: VisualJobProgress,
    review_observation: str,
) -> str:
    reference = await _opening_reference(source, progress)
    if not reference:
        raise VisualStateError("环境起始画面无法读取")

    async def before_submit() -> None:
        await require_visual_generation_submission(user_id, job.id, progress.generation_id)

    kind = video_generation_kind(source)
    script = await vision_chat_json(
        user_id,
        _motion_design_prompt(source),
        {
            "requirements": scene_motion_requirements(source),
            "feedback": job.feedback,
            "video_feedback": job.video_feedback,
            "customization_priority": progress.customization_priority,
            "previous_motion": progress.motion_prompt,
            "review_observation": review_observation,
            "duration_seconds": progress.duration_seconds,
            "kind": kind,
            **upgrade_motion_context(source.image_upgrade),
        },
        response_model=VisualMotionScript,
        schema_name="scene_motion_script",
        preserve_choices=("feasible", "failure_kind"),
        reference_images=(reference,),
        before_submit=before_submit,
        task=AiTaskKey.visuals,
    )
    if not script.feasible:
        raise VisualMotionError(script)
    return script.motion_prompt.strip()


async def _evaluate_scene_candidate(user_id: int, job: VisualJob, progress: VisualJobProgress) -> None:
    """环境视频抽样复核：只看环境演化，不判断人物身份。"""

    candidate = progress.candidate
    job_source = visual_snapshot(job).source
    if candidate is None:
        raise VisualStateError("制作的视频缺失")
    review = progress.review_result
    if review is None:
        review = VisualReview(
            required=("goal", "quality"),
            reference_basis=visual_reference_basis(job_source.model_dump(mode="json")),
        )
        progress.review_result = review
    await require_visual_generation_submission(user_id, job.id, progress.generation_id)
    resolved = resolve_asset_reference(candidate.media_path)
    reference = await _opening_reference(job_source, progress)
    if resolved is None or not reference:
        raise VisualStateError("视频或环境起始画面无法读取")
    if (
        review.goal is None
        or review.goal.verdict == "review"
        or review.quality is None
        or review.quality.verdict == "review"
    ):
        source_reference = None
        if isinstance(job_source, SceneMediaSource) and job_source.day_phase is not None:
            source_reference = await asyncio.to_thread(read_valid_image_data_uri, job_source.scene.path)
            if not source_reference:
                raise VisualStateError("原环境参考无法读取")
        kind = video_generation_kind(job_source)
        samples = await asyncio.to_thread(
            sample_desktop_video_frames,
            resolved[0],
            sample_count=9 if kind == "loop" else 5,
            include_opening_transition=True,
            include_loop_boundary=kind == "loop",
        )
        uris = tuple(build_data_uri(frame, "image/webp") for frame in samples.frames)
        async with SESSION_LOCAL() as db:
            language = resolve_language(await get_user_setting(db, user_id, "language"))

        async def before_submit() -> None:
            await require_visual_generation_submission(user_id, job.id, progress.generation_id)

        try:
            payload = {
                "motion": progress.motion_prompt,
                "requirements": scene_motion_requirements(job_source)
                if isinstance(job_source, SceneMediaSource)
                else job_source.requirements,
                "feedback": job.feedback,
                "video_feedback": job.video_feedback,
                "customization_priority": progress.customization_priority,
                "duration_seconds": progress.duration_seconds,
                "kind": kind,
                **upgrade_motion_context(job_source.image_upgrade),
                "frame_times_seconds": samples.times_seconds,
                "has_source_reference": source_reference is not None,
                "output_language": language,
            }
            original_evidence = progress.video_evidence
            if progress.video_evidence is None:
                images = (reference, *((source_reference,) if source_reference else ()), *uris)
                labels = review_image_labels(1 + bool(source_reference), len(uris), samples.times_seconds)
                if samples.scene_transition:
                    payload.update(
                        scene_transition_index=len(images),
                        scene_transition_policy=VISUAL_SPECIALIST_REVIEW_CONTEXT + SCENE_TRANSITION_POLICY,
                    )
                    images = (*images, build_data_uri(samples.scene_transition, "image/webp"))
                    labels = (*labels, SCENE_TRANSITION_LABEL)
                progress.video_evidence = await freeze_review_evidence(
                    user_id,
                    images,
                    prompt=SCENE_VIDEO_REVIEW,
                    labels=labels,
                    context=payload,
                    media_path=candidate.media_path,
                )
            progress.video_evidence = await freeze_video_overview(user_id, progress.video_evidence)
            if progress.video_evidence is not original_evidence:
                review.evidence = progress.video_evidence
                await _save_progress(user_id, job.id, progress, stage="review")
            result = await _review_video_overview(
                user_id,
                progress.video_evidence,
                review,
                before_submit,
                recheck_loop=kind == "loop",
            )
            if result.catalog is not None:
                _apply_catalog(candidate, result.catalog)
            if review.goal is None or review.goal.verdict == "review":
                review.goal = ReviewDecision(verdict=result.verdict, reason=result.reason)
            if review.quality is None or review.quality.verdict == "review":
                review.quality = await _review_visual_video_quality(
                    user_id, result, progress.video_evidence, before_submit
                )
            review.status = "complete"
        except LlmCallBlockedError:
            raise
        except Exception as exc:
            logger.warning("Scene video review unavailable", extra={"job_id": job.id}, exc_info=True)
            review.status = review_failure_status(exc)
            await _save_progress(user_id, job.id, progress, stage="review")
            if review.status == "blocked":
                raise VisualCreationError("视频检查受到限制", "review_blocked") from exc
            raise VisualCreationError("视频检查暂未完成", "review_unavailable") from exc
    review.evidence = progress.video_evidence or review.evidence
    if review.status == "complete" and all(
        (decision := getattr(review, name)) is not None and decision.verdict in {"pass", "fail"}
        for name in review.required
    ):
        progress.video_evidence = None
    await _save_progress(user_id, job.id, progress, stage="review")


async def initialize_visual_video_chain(
    db: AsyncSession,
    user_id: int,
    clip_kind: str,
    progress: VisualJobProgress,
    *,
    reference_video: VideoReferenceMetadata | None = None,
) -> MediaChainState:
    seconds, providers = await resolve_visual_video_plan(
        db,
        user_id,
        clip_kind=clip_kind,
        duration_seconds=progress.duration_seconds,
        aspect_ratio=progress.aspect_ratio,
        target_width=progress.target_width,
        target_height=progress.target_height,
        reference_video=reference_video,
    )
    return _freeze_video_chain(progress, seconds, providers)


async def _ensure_video_chain(
    user_id: int,
    job_id: int,
    clip_kind: str,
    progress: VisualJobProgress,
    *,
    reference_video: VideoReferenceMetadata | None = None,
) -> MediaChainState:
    chain = MediaChainState.model_validate_json(progress.video_chain_json or "{}")
    if not chain.providers:
        async with SESSION_LOCAL() as db:
            chain = await initialize_visual_video_chain(
                db, user_id, clip_kind, progress, reference_video=reference_video
            )
        await _save_progress(user_id, job_id, progress, stage="video")
    return chain


async def _opening_repair_candidate(
    candidates: list[MediaCandidate], job: VisualJob, progress: VisualJobProgress
) -> MediaCandidate | None:
    if not candidates:
        return None
    if not decision_enabled():
        return candidates[0]
    options = {f"C{index}": candidate for index, candidate in enumerate(candidates[:8], 1)}
    state = {
        "media_kind": job.target_kind,
        "activity": progress.action_description[:100],
        "requirements": visual_snapshot(job).source.requirements[:160],
        "feedback": job.feedback[:120],
        "video_feedback": job.video_feedback[:120],
        "customization_priority": progress.customization_priority,
    }
    observations = {}
    for key, candidate in options.items():
        scope = "可按头像修正面容或固有标记。" if can_repair_portrait(candidate.review) else "可沿用外观调整活动条件。"
        verdicts = "、".join(
            f"{label}={result.verdict}"
            for field, label in (("identity", "身份"), ("goal", "目标"), ("quality", "画质"))
            if (result := getattr(candidate.review, field, None)) is not None
        )
        observations[key] = (f"{scope}{verdicts}。" + (quality_failure_message(candidate.review) or ""))[:120]
    choice = (
        await choose_decision(
            "visual_opening_repair_base",
            state=state,
            instructions="按各候选实际通过的项目、具体缺陷和可修改范围，选择最接近活动及用户要求、最适合作为修复底图的一项。",
            options=[DecisionOption(key, observation) for key, observation in observations.items()],
        )
        if len(options) > 1
        else "C1"
    )
    if choice is None:
        return candidates[0]
    remedy = await choose_decision(
        "visual_opening_repair_method",
        state={**state, "observation": observations[choice]},
        instructions="按所选候选的检查结果和制作要求，判断能否保留构图和主体姿势完成所需修正。偏差小或证据不足时，保留底图。",
        options=[
            DecisionOption("edit", "可按头像修正辨识特征，或调整局部道具、细节或姿态，保留底图的大部分内容。"),
            DecisionOption("redraw", "主体动作、角度或大部分画面显著错配，需用冻结参考重做。"),
        ],
    )
    return None if remedy == "redraw" else options[choice]


def _continue_after_video_rejection(progress: VisualJobProgress, chain: MediaChainState) -> bool:
    if not chain.needs_next():
        return False
    chain.result_url = None
    chain.active_index = None
    chain.review_retried = False
    chain.phase = "ready"
    chain.queue_request_id = None
    progress.source_path = None
    progress.loop_reference = None
    return True


def _can_recheck_video_identity(progress: VisualJobProgress, chain: MediaChainState) -> bool:
    review = progress.review_result
    return bool(
        unconfirmed_video_identity(review)
        and progress.identity_evidence
        and not chain.review_retried
        and not review.needs_new_portrait_candidate
    )


async def _review_video_candidate(
    user_id: int,
    job: VisualJob,
    snapshot: VisualSnapshot,
    progress: VisualJobProgress,
    chain: MediaChainState,
    *,
    allow_model_steps: bool,
) -> Literal["retry", "done"]:
    """评估当前候选并登记到链上；返回是否换下一家供应商重试。"""
    if not allow_model_steps:
        raise GenerationWorkPaused
    evaluate = _evaluate_scene_candidate if snapshot.source.kind == "scene" else _evaluate_candidate

    async def recheck() -> None:
        chain.review_retried = True
        progress.video_chain_json = chain.model_dump_json()
        await _save_progress(user_id, job.id, progress, stage="review")
        await evaluate(user_id, job, progress)

    if unconfirmed_video_identity(progress.review_result):
        # 检查结论可能已落盘而候选尚未切换，恢复时先确认它仍属于这份成片。
        await require_visual_generation_submission(user_id, job.id, progress.generation_id)
        if not progress.candidate or not await asyncio.to_thread(
            review_media_intact, progress.review_result.evidence, progress.candidate.media_path
        ):
            raise VisualCreationError("原视频或身份检查依据已变化，无法继续核对", "evidence_invalid")
    else:
        try:
            await evaluate(user_id, job, progress)
        except VisualCreationError as exc:
            if exc.failure_reason not in {"review_unavailable", "review_invalid"} or chain.review_retried:
                raise
            await recheck()
    if _can_recheck_video_identity(progress, chain):
        await recheck()
    candidate = current_visual_candidate(progress, chain)
    if candidate.review and candidate.review.status == "blocked":
        raise VisualCreationError("本次视频检查被服务拦截", "review_blocked")
    if candidate.review and candidate.review.model_verdict == "pass":
        chain.stop_reason = "accepted"
        progress.video_chain_json = chain.model_dump_json()
        await _save_progress(user_id, job.id, progress, stage="review")
        return "done"
    unconfirmed = unconfirmed_video_identity(candidate.review)
    reason = "identity_unconfirmed" if unconfirmed else "quality_failed"
    failure = quality_failure_message(candidate.review) or "视频尚未通过必要检查"
    if candidate.review is None or candidate.review.status != "complete" or candidate.review.evidence is None:
        raise VisualCreationError(failure, "review_unavailable")
    source = snapshot.source
    if progress.correction_rounds >= VISUAL_CORRECTION_LIMIT or needs_opening_correction(
        job, progress, source, candidate.review
    ):
        raise VisualCreationError(failure, reason)
    if not unconfirmed and chain.can_plan_local_correction():
        notes = candidate.review.correction_notes()
        if notes:
            choice = await choose_decision(
                "visual_video_retry",
                state={
                    "evidence": notes[:550],
                    "suggested_correction": candidate.review.correction_instruction[:300],
                },
                instructions=(
                    "判断一次局部纠偏是否有具体、可实现的目标。优先修复有明确证据的单项问题。"
                    "已有偏差贯穿多个时刻、修复需要更换核心行为或重做整个构图时，选择 next。"
                    "证据不足时选择 uncertain。"
                ),
                options=[
                    DecisionOption("repair", "现有建议能针对明确问题进行一次局部纠偏。"),
                    DecisionOption("next", "局部纠偏无法保留成品结构并修复核心问题，沿原候选链尝试下一项。"),
                    DecisionOption("uncertain", "现有依据不足以确认纠偏价值。"),
                ],
            )
            if choice != "next":
                chain.plan_local_correction(notes)
    if not _continue_after_video_rejection(progress, chain):
        raise VisualCreationError(failure, reason)
    progress.correction_instruction = video_correction_instruction(candidate.review, failure)
    progress.motion_observation_hash = None
    progress.pending_video_correction = True
    progress.recovery = "correcting"
    # 当前候选归 progress；切换后才移入历史，避免同时保存两份检查结论。
    chain.candidates.append(candidate)
    progress.candidate = None
    progress.identity_evidence = None
    progress.video_evidence = None
    progress.review_result = None
    progress.video_chain_json = chain.model_dump_json()
    await _save_progress(user_id, job.id, progress, stage="video")
    return "retry"


def current_visual_candidate(progress: VisualJobProgress, chain: MediaChainState) -> MediaCandidate:
    """在切换尝试前保存上一候选的检查结果。"""
    if progress.candidate is None:
        raise VisualStateError("当前制作还没有可用候选")
    return MediaCandidate(
        path=progress.candidate.media_path,
        attempt=chain.active_index or 0,
        evaluated=progress.review_result is not None,
        review_retried=chain.review_retried,
        evidence=(progress.video_evidence or progress.identity_evidence) if progress.review_result is None else None,
        review=progress.review_result,
        result_json=VisualCandidateResult(asset=progress.candidate).model_dump_json(),
    )


async def _download_video_result(
    user_id: int,
    job: VisualJob,
    snapshot: VisualSnapshot,
    progress: VisualJobProgress,
    chain: MediaChainState,
    generation_id: str,
    directory: str,
    *,
    loop: bool,
    allow_new: bool,
) -> None:
    job_id = job.id

    async def save(value: MediaChainState) -> None:
        progress.video_chain_json = value.model_dump_json()
        await _save_progress(user_id, job_id, progress, stage="video")

    async def guard() -> None:
        # 已登记的下载只核对任务归属和代次，新提交在队列登记前另行检查维护状态。
        await _job_inputs(user_id, job_id, generation_id)

    src = snapshot.source
    try:
        stored = await store_performance_video(
            chain.result_url,
            owner=VideoQueueOwner(kind="visuals", user_id=user_id, job_id=job_id, generation_id=chain.generation_id),
            chain=chain,
            generation_id=generation_id,
            directory=directory,
            portrait=src.portrait_path if src.kind in {"actor", "cinematic"} else None,
            portrait_hash=src.portrait_hash if src.kind in {"actor", "cinematic"} else None,
            duration=progress.duration_seconds,
            keep_first=True,
            keep_last=loop,
            allow_new=allow_new,
            save=save,
            guard=guard,
            before_submit=partial(require_visual_generation_submission, user_id, job_id, generation_id),
            on_queue=partial(_notify_video_queue, user_id, job_id, generation_id),
        )
    except (LlmCallBlockedError, SQLAlchemyError, VideoToolUnavailableError, VideoAttemptPending):
        raise
    except FacePerformanceRejected as exc:
        quality = exc.reason == "quality_failed"
        if (
            allow_new
            and exc.can_fallback
            and (not quality or progress.correction_rounds < VISUAL_CORRECTION_LIMIT)
            and _continue_after_video_rejection(progress, chain)
        ):
            if quality:
                progress.correction_instruction = str(exc)[:1600]
                progress.motion_observation_hash = None
                progress.pending_video_correction = True
            await save(chain)
            return
        raise VisualCreationError(str(exc), exc.reason) from exc
    except Exception as exc:
        raise VisualCreationError("视频已生成，暂时无法接收原成品", "result_download_failed") from exc
    progress.source_path = stored
    if chain.receive_only and chain.active_index is not None:
        # 原成片已持久化。此后只有这个候选的实际检查结论可以启用冻结链的下一项。
        chain.receive_only = False
        chain.next_index = chain.active_index + 1
    chain.result_url = None
    progress.video_chain_json = chain.model_dump_json()
    await _save_progress(user_id, job_id, progress, stage="process")


async def _skip_video_attempt(
    user_id: int, job_id: int, progress: VisualJobProgress, chain: MediaChainState, index: int, error: str
) -> None:
    chain.next_index = index + 1
    chain.active_index = None
    chain.phase = "ready"
    progress.video_chain_json = chain.model_dump_json()
    await _save_progress(user_id, job_id, progress, stage="video")
    if chain.next_index >= chain.attempt_count:
        raise VisualStateError(error)


async def _build_video_request(
    user_id: int,
    job: VisualJob,
    snapshot: VisualSnapshot,
    progress: VisualJobProgress,
    chain: MediaChainState,
    index: int,
    clip_kind: str,
    directory: str,
) -> VideoGenRequest | None:
    """按冻结供应商能力准备本次提交输入，跳过已无法提交的配置。"""
    frozen = chain.provider_for_attempt(index)
    config = await resolve_frozen_media_provider(user_id, "video_gen", frozen)
    if config is None:
        await _skip_video_attempt(
            user_id, job.id, progress, chain, index, video_failure_message("provider_unavailable")
        )
        return None
    provider = build_provider(config, VideoGenProvider)
    frozen_ratio = frozen.video_aspect_ratio
    resolution = frozen.video_resolution
    if frozen_ratio is None or resolution is None:
        raise VisualStateError("视频制作任务缺少冻结尺寸，请重新制作")
    if _provider_ratio(provider, progress.aspect_ratio) is None or (
        not provider.supports_adaptive_aspect_ratio and frozen_ratio not in provider.aspect_ratios
    ):
        await _skip_video_attempt(
            user_id, job.id, progress, chain, index, f"当前视频模型均不支持已确认的 {progress.aspect_ratio} 画幅"
        )
        return None
    raw_frame = await asyncio.to_thread(_read_confirmed_pose, progress)
    if progress.fixed_redo_opening is not None:
        await _read_redo_character_references(snapshot.source)
    if (
        snapshot.source.image_upgrade
        and hashlib.sha256(raw_frame).hexdigest() != snapshot.source.image_upgrade.content_hash
    ):
        raise VisualCreationError("原图文件已变化，本次升级已结束", "activity_unsupported")
    progress.loop_reference = None
    source = snapshot.source
    guided_frames = None
    if (
        source.kind in {"actor", "cinematic"}
        and clip_kind == "loop"
        and progress.steady_loop
        and studio_video_metadata(source) is None
    ):
        guided_frames = await provider.steady_loop_frame_count(progress.duration_seconds)
    prompt = video_generation_prompt(
        source,
        progress,
        aspect_ratio=frozen_ratio,
        feedback=job.feedback,
        video_feedback=job.video_feedback,
        steady_loop=guided_frames is not None,
    )
    if isinstance(source, CinematicSource) and (reference := source.studio_reference) and reference.video is not None:
        if issue := reference_video_issue(provider, reference.video):
            await _skip_video_attempt(user_id, job.id, progress, chain, index, issue)
            return None
        try:
            await asyncio.to_thread(studio_reference_file, reference)
        except VisualReferenceMissing as exc:
            raise VisualCreationError(str(exc), "evidence_invalid") from exc
        # 原首帧在参考素材模式下作为构图与身份参考。供应商在该模式下不接受首尾帧参数。
        guide = await asyncio.to_thread(image_frame, raw_frame)
        guide_path = await save_image_chain_input_asset_async(
            guide,
            user_id=user_id,
            generation_id=chain.generation_id,
            label="video_guide",
            ext="png",
            directory=directory,
        )
        await freeze_face_refinement(chain, index, config)
        return VideoGenRequest(
            prompt=prompt,
            duration=progress.duration_seconds,
            resolution=resolution,
            reference_images=(guide_path,),
            reference_videos=(reference.path,),
            aspect_ratio=frozen_ratio,
        )
    normalized, frame_width, frame_height = await asyncio.to_thread(
        prepare_rgb_frame, raw_frame, None, provider.first_frame_size_range
    )
    pose = (
        progress.pose_path
        if normalized == raw_frame
        else await save_image_chain_input_asset_async(
            normalized,
            user_id=user_id,
            generation_id=chain.generation_id,
            label=f"frame{frame_width}x{frame_height}",
            ext="png",
            directory=directory,
        )
    )
    if guided_frames is not None:
        # 与请求一起冻结。下载、后处理和断点恢复均使用同一张图，不再独立重绘局部表演。
        progress.loop_reference = VisualLoopReference(
            path=pose, content_hash=hashlib.sha256(normalized).hexdigest(), frame_count=guided_frames
        )
        chain.face_refinement_by_attempt[index] = False
    elif snapshot.kind in {"actor", "cinematic"}:
        await freeze_face_refinement(chain, index, config)
    return VideoGenRequest(
        prompt=prompt,
        steady_loop=progress.loop_reference is not None,
        duration=progress.duration_seconds,
        resolution=resolution,
        first_frame_image=pose,
        last_frame_image=pose if clip_kind == "loop" else None,
        aspect_ratio=None if provider.supports_adaptive_aspect_ratio else frozen_ratio,
    )


async def _notify_video_queue(
    user_id: int, job_id: int, generation_id: str, request_id: str, _info: VideoQueueInfo | None
) -> None:
    async with SESSION_LOCAL() as db:
        job = await visual_job_row(db, user_id, job_id)
        saved = visual_progress(job)
        if saved is None or saved.generation_id != generation_id or job.state not in {"queued", "running"}:
            raise GenerationWorkPaused
        if _queued_video_request(saved) == request_id:
            await notify_visuals_updated(db, user_id)
            await db.commit()


async def _advance_video_chain(
    user_id: int,
    job: VisualJob,
    snapshot: VisualSnapshot,
    progress: VisualJobProgress,
    chain: MediaChainState,
    *,
    clip_kind: str,
    generation_id: str,
    directory: str,
    allow_model_steps: bool,
) -> MediaChainState:
    """登记下一次生成或接收原尝试结果，远端未结算时交还执行位置。"""
    index = chain.active_index if chain.active_index is not None else chain.next_index
    if index >= chain.attempt_count:
        raise VisualStateError(video_failure_message("provider_failed"))
    owner = VideoQueueOwner(kind="visuals", user_id=user_id, job_id=job.id, generation_id=chain.generation_id)
    if not chain.queue_request_id:
        existing = await find_video_attempt(owner, index, chain.provider_for_attempt(index))
        if existing:
            chain.begin(index)
            chain.queue_request_id, chain.phase = existing, "processing"
            chain.stop_reason = ""
            progress.video_chain_json = chain.model_dump_json()
            await _save_progress(user_id, job.id, progress, stage="video")
    if chain.unknown_submission():
        progress.submission_unknown = True
        await _save_progress(user_id, job.id, progress, stage="video")
        raise VisualStateError(video_failure_message("result_unknown"))
    if not chain.queue_request_id:
        if not allow_model_steps:
            raise GenerationWorkPaused
        await require_visual_generation_submission(user_id, job.id, generation_id)
        if not progress.image_confirmed:
            raise VisualStateError("起始画面尚未通过检查，请继续制作")
        chain = await _prepare_video_motion(
            user_id, job, snapshot, progress, chain, clip_kind=clip_kind, directory=directory
        )
        request = await _build_video_request(user_id, job, snapshot, progress, chain, index, clip_kind, directory)
        if request is None:
            return chain
        await require_visual_generation_submission(user_id, job.id, generation_id)
        if progress.pending_video_correction:
            reserve_visual_correction(progress)
            progress.pending_video_correction = False
        chain.begin(index)
        chain.phase = "ready"
        progress.video_chain_json = chain.model_dump_json()
        await _save_progress(user_id, job.id, progress, stage="video")
        chain.queue_request_id = await enqueue_video_attempt(owner, chain.provider_for_attempt(index), index, request)
        chain.phase = "processing"
        progress.video_chain_json = chain.model_dump_json()
        await _save_progress(user_id, job.id, progress, stage="video")

    async def save_result(state: MediaChainState) -> None:
        progress.video_chain_json = state.model_dump_json()
        if state.stop_reason in _TERMINAL_FAILURES:
            progress.failure_reason = state.stop_reason
        await _save_progress(user_id, job.id, progress, stage="download" if state.result_url else "video")

    reason = await receive_video_attempt(
        chain,
        save_result,
        on_queue=partial(_notify_video_queue, user_id, job.id, generation_id, chain.queue_request_id),
    )
    if reason and chain.stop_reason:
        raise VisualCreationError(video_failure_message(reason), reason)
    return chain


async def _prepare_visual_inputs(
    user_id: int,
    job: VisualJob,
    snapshot: VisualSnapshot,
    progress: VisualJobProgress,
    *,
    clip_kind: str,
    directory: str,
    allow_model_steps: bool,
) -> bool:
    job_id = job.id
    if job.target_kind == "image" and progress.candidate is not None:
        if allow_model_steps:
            await _describe_opening(user_id, job, progress, asset_kind=snapshot.kind)
        await _finish_job(user_id, job_id, progress, allow_followup_work=allow_model_steps)
        return True
    if not visual_progress_has_video_work(progress):
        if job.target_kind == "video":
            if snapshot.source.kind == "actor":
                await asyncio.to_thread(require_matting_model)
            await _ensure_video_chain(
                user_id, job_id, clip_kind, progress, reference_video=studio_video_metadata(snapshot.source)
            )
        if snapshot.source.image_upgrade is not None:
            await asyncio.to_thread(read_upgrade_image, snapshot.source.image_upgrade)
            if isinstance(snapshot.source, CinematicSource):
                await read_character_references(snapshot.source, include_scene=True)
        elif progress.fixed_redo_opening is not None:
            await _opening_reference(snapshot.source, progress)
            await _read_redo_character_references(snapshot.source)
        elif snapshot.source.kind == "scene":
            await _prepare_scene_opening(user_id, job, snapshot.source, progress, directory)
        else:
            await _prepare_opening(user_id, job, snapshot.source, progress, directory)
        if job.target_kind == "image":
            if allow_model_steps:
                await _describe_opening(user_id, job, progress, asset_kind=snapshot.kind)
            await _save_progress(user_id, job_id, progress, stage="review")
            await _finish_job(user_id, job_id, progress, allow_followup_work=allow_model_steps)
            return True
        await _check_confirmed_geometry(progress)
        progress.image_confirmed = True
        await _save_progress(user_id, job_id, progress, stage="video")
    return False


def _video_motion_observation(progress: VisualJobProgress, chain: MediaChainState) -> str:
    notes = progress.correction_instruction
    correction = chain.local_correction
    index = chain.active_index if chain.active_index is not None else chain.next_index
    if correction is None or not chain.is_correction_attempt(index):
        return notes
    notes = notes or correction.reason
    if (suggestion := correction.instructions.get(0)) and suggestion not in notes:
        return f"{notes}\n具体修正建议：{suggestion}"
    return notes


async def _prepare_video_motion(
    user_id: int,
    job: VisualJob,
    snapshot: VisualSnapshot,
    progress: VisualJobProgress,
    chain: MediaChainState,
    *,
    clip_kind: str,
    directory: str,
) -> MediaChainState:
    job_id = job.id
    observation = _video_motion_observation(progress, chain)
    observation_hash = hashlib.sha256(observation.encode()).hexdigest()
    if progress.motion_prompt and progress.motion_observation_hash == observation_hash:
        return chain
    while True:
        await _save_progress(user_id, job_id, progress, stage="motion")
        try:
            if snapshot.source.kind == "scene":
                motion = await _prepare_scene_motion(user_id, job, snapshot.source, progress, observation)
            else:
                motion = await _prepare_motion(user_id, job, snapshot.source, progress, observation)
        except VisualMotionError as exc:
            if exc.script.failure_kind == "duration":
                minimum = exc.script.minimum_duration_seconds
                if progress.motion_replan_count or minimum is None or not progress.duration_seconds < minimum <= 15:
                    raise VisualCreationError(str(exc), "activity_unsupported") from exc
                if chain.next_index:
                    # 同一代次的尝试编号已登记，由续作认领新代次和一轮修正预算。
                    raise VisualMotionReplanRequired(
                        VisualMotionDurationReplan(reason=str(exc), minimum_duration_seconds=minimum)
                    ) from exc
                try:
                    async with SESSION_LOCAL() as db:
                        seconds, providers = await resolve_visual_video_plan(
                            db,
                            user_id,
                            clip_kind=clip_kind,
                            duration_seconds=minimum,
                            aspect_ratio=progress.aspect_ratio,
                            target_width=progress.target_width,
                            target_height=progress.target_height,
                            reference_video=studio_video_metadata(snapshot.source),
                        )
                except VisualStateError as planning_error:
                    raise VisualCreationError(str(planning_error), "activity_unsupported") from planning_error
                progress.motion_replan_count = 1
                chain = _freeze_video_chain(progress, seconds, providers)
                await _save_progress(user_id, job_id, progress, stage="video")
                continue
            if snapshot.source.image_upgrade is not None or progress.fixed_redo_opening is not None:
                raise VisualCreationError(str(exc), "activity_unsupported") from exc
            if (
                exc.script.failure_kind == "unsupported"
                or snapshot.source.kind == "scene"
                or (snapshot.source.kind in {"actor", "cinematic"} and snapshot.source.opening_frame is not None)
            ):
                raise
            if chain.next_index or progress.pending_video_correction:
                # 交由首帧续作重新绑定画面，只占用一轮修正预算。
                raise VisualMotionReplanRequired(VisualMotionOpeningReplan(reason=str(exc))) from exc
            begin_opening_repair(job, progress, reason=str(exc), reference_path=progress.pose_path)
            await _save_progress(user_id, job_id, progress, stage="repairing", repair_count=job.repair_count)
            await _prepare_opening(user_id, job, snapshot.source, progress, directory)
            if snapshot.kind != "actor":
                await _describe_opening(user_id, job, progress, asset_kind=snapshot.kind)
            progress.image_confirmed = True
            await _save_progress(user_id, job_id, progress, stage="video")
            continue
        progress.motion_prompt = motion
        progress.motion_observation_hash = observation_hash
        if progress.creation_plan and progress.fixed_redo_opening:
            progress.creation_plan = progress.creation_plan.model_copy(update={"motion_requirements": motion[:1800]})
        await _save_progress(user_id, job_id, progress, stage="video")
        return chain


async def _produce_visual_video(
    user_id: int,
    job: VisualJob,
    snapshot: VisualSnapshot,
    progress: VisualJobProgress,
    chain: MediaChainState,
    *,
    clip_kind: str,
    directory: str,
    allow_model_steps: bool,
) -> None:
    job_id, generation_id = job.id, progress.generation_id
    if progress.submission_unknown:
        raise VisualStateError(video_failure_message("result_unknown"))
    while True:
        if progress.candidate is not None:
            decision = await _review_video_candidate(
                user_id, job, snapshot, progress, chain, allow_model_steps=allow_model_steps
            )
            if decision == "done":
                break
            continue
        if source_path := progress.source_path:
            await _save_progress(user_id, job_id, progress, stage="process")
            try:
                progress.candidate = await _process_candidate(user_id, job, progress, directory)
            except ActionMaterialRejectedError as exc:
                if not allow_model_steps or chain.correction_left_uncertain(review_finished=unconfirmed_video_identity):
                    raise
                if progress.correction_rounds >= VISUAL_CORRECTION_LIMIT:
                    raise
                chain.plan_local_correction(str(exc)[:240])
                if not _continue_after_video_rejection(progress, chain):
                    raise
                progress.recovery = "correcting"
                progress.pending_video_correction = True
                progress.correction_instruction = str(exc)[:1600]
                progress.motion_observation_hash = None
                progress.rejected_video_sources.append(RejectedVisualVideo(path=source_path, reason=str(exc)))
                progress.video_chain_json = chain.model_dump_json()
                await _save_progress(user_id, job_id, progress, stage="video")
                continue
            progress.review_result = None
            progress.identity_evidence = progress.video_evidence = None
            await _save_progress(user_id, job_id, progress, stage="review")
            continue
        if chain.result_url:
            await _download_video_result(
                user_id,
                job,
                snapshot,
                progress,
                chain,
                generation_id,
                directory,
                loop=clip_kind == "loop",
                allow_new=allow_model_steps,
            )
            continue
        chain = await _advance_video_chain(
            user_id,
            job,
            snapshot,
            progress,
            chain,
            clip_kind=clip_kind,
            generation_id=generation_id,
            directory=directory,
            allow_model_steps=allow_model_steps,
        )
    chain.finish()
    progress.video_chain_json = chain.model_dump_json()
    if allow_model_steps:
        await _describe_video(user_id, job, progress)
    await _finish_job(user_id, job_id, progress, allow_followup_work=allow_model_steps)


_RECOVERY_DELAYS = (timedelta(minutes=1), timedelta(minutes=5), timedelta(minutes=30))
_CONDITION_CHECK_INTERVAL = timedelta(minutes=15)
_TERMINAL_FAILURES: dict[str, str | None] = {
    "activity_unsupported": None,
    "stale_identity": None,
    "identity_changed": "角色身份已变化，本次制作已结束",
    "stale_target": None,
    "evidence_invalid": None,
    "queue_stopped": "本次视频制作已停止",
    VIDEO_SUBMISSION_UNCONFIRMED: video_failure_message(VIDEO_SUBMISSION_UNCONFIRMED),
    "review_blocked": "审核服务限制了本次检查，制作已结束",
    "goal_review_blocked": "审核服务限制了本次检查，制作已结束",
    "content_policy_blocked": "生成服务拦截了本次制作请求",
    "result_url_unavailable": "原成品的下载地址已失效",
}
_CORRECTION_FAILURES = {
    "quality_failed",
    "identity_unconfirmed",
    "image_unsuitable",
    "reference_unsuitable",
    "material_rejected",
}
_TECHNICAL_FAILURES = {reason.value for reason in FailoverReason} | {
    "temporary",
    "provider_failed",
    "image_provider_unavailable",
    "vision_unavailable",
    "media_tool_unavailable",
    "review_unavailable",
    "review_invalid",
}


def _has_known_result(progress: VisualJobProgress) -> bool:
    for raw in (progress.image_chain_json, progress.reference_alignment_chain_json):
        if raw and ImageChainState.model_validate_json(raw).pending_urls:
            return True
    if progress.video_chain_json:
        return bool(MediaChainState.model_validate_json(progress.video_chain_json).result_url)
    return False


def _recovery_kind(progress: VisualJobProgress) -> VisualJobRecovery:
    reason = progress.failure_reason
    if visual_progress_has_unknown_submission(progress) or reason == "result_unknown":
        return "reconciling"
    if reason == "result_download_failed":
        return "receiving"
    if reason in {"review_invalid", "review_unavailable"}:
        return "rechecking"
    return "correcting"


def _provider_basis(config: ProviderConfig) -> tuple:
    return (
        str(config.model_card_id),
        str(config.provider_id),
        config.provider_name,
        config.model,
        config.base_url,
        hashlib.sha256(config.api_key.encode()).hexdigest(),
        config.context_window,
        config.max_output_tokens,
        sorted(config.input_modalities),
        sorted(config.output_modalities),
    )


class _RecoveryBasis(NamedTuple):
    signature: str
    video_success_id: int
    service_to_probe: list[ProviderConfig]


async def _recovery_basis(db: AsyncSession, job: VisualJob, progress: VisualJobProgress) -> _RecoveryBasis:
    # 质量修正只比较负责审核和下一份候选的模型。技术故障另外记录对应服务的就绪变化。
    reason = progress.failure_reason
    quality = reason in _CORRECTION_FAILURES
    source = visual_snapshot(job).source if quality else None
    opening = needs_opening_correction(job, progress, source) if source is not None else False
    failed_service = None
    if reason == "image_provider_unavailable":
        failed_service = "image_gen"
    elif reason == "vision_unavailable":
        failed_service = "llm"
    elif not quality and progress.recovery_stage in {"video", "download"}:
        failed_service = "video_gen"
    if failed_service:
        services = [failed_service]
    elif quality:
        services = ["llm", "image_gen" if opening or job.target_kind == "image" else "video_gen"]
    else:
        services = ["llm"]
        if not progress.image_confirmed:
            services.append("image_gen")
        if job.target_kind == "video":
            services.append("video_gen")
    inputs: list[object] = []
    video_success_id = 0
    to_probe = []
    account = await read_user_ai_config(db, job.user_id)
    for service in services:
        providers = configured_chain(
            account, service, task=AiTaskKey.visuals, required_modalities=VISION_INPUT if service == "llm" else None
        )
        inputs.append((service, [_provider_basis(config) for config in providers]))
        if service == failed_service:
            to_probe = providers
            if service == "video_gen":
                video_success_id = await video_provider_recovery_basis(db, job.user_id, providers, job.id)
    if source is not None and source.kind != "analysis":
        inputs.append(
            (
                SETTINGS.decision_base_url,
                hashlib.sha256(SETTINGS.decision_api_key.encode()).hexdigest(),
                (SCENE_PHASE_IMAGE_TEMPLATE, VISUAL_PORTRAIT_EDIT) if opening else _motion_design_prompt(source),
            )
        )
    return _RecoveryBasis(
        hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest(), video_success_id, to_probe
    )


async def _unavailable_models(providers: list[ProviderConfig]) -> list[str]:
    ready = await asyncio.gather(*(configured_model_ready(config) for config in providers))
    return [str(config.model_card_id) for config, available in zip(providers, ready, strict=True) if not available]


async def _park_for_conditions(db: AsyncSession, job: VisualJob, progress: VisualJobProgress) -> None:
    progress.recovery = "waiting_conditions"
    job.not_before = utc_now() + _CONDITION_CHECK_INTERVAL
    if progress.failure_reason == "media_tool_unavailable":
        return
    basis, success_id, providers = await _recovery_basis(db, job, progress)
    if basis != progress.recovery_basis:
        progress.recovery_video_success_id = success_id
    else:
        progress.recovery_video_success_id = max(progress.recovery_video_success_id, success_id)
    progress.recovery_basis = basis
    progress.recovery_unavailable_models = await _unavailable_models(providers)


async def _record_visual_failure(db: AsyncSession, job: VisualJob, progress: VisualJobProgress, exc: Exception) -> None:
    stage = job.stage
    classified = classify_api_error(exc).reason
    if classified == FailoverReason.content_policy_blocked:
        reason = "content_policy_blocked"
    elif isinstance(exc, VisualReplacementTargetError):
        reason = "stale_target"
    elif isinstance(exc, VisualCreationError):
        reason = exc.failure_reason
    elif isinstance(exc, ImageResultDownloadError):
        reason = "result_download_failed"
    elif isinstance(exc, VideoToolUnavailableError):
        reason = "media_tool_unavailable"
    elif isinstance(exc, VideoProcessError):
        reason = "material_rejected"
    elif isinstance(exc, VideoQueueStoppedError):
        reason = exc.reason
    else:
        reason = _interrupted_failure_reason(progress)
        if reason in {"temporary", "failed"}:
            if isinstance(exc, ImageGenerationError):
                reason = "image_provider_unavailable"
            elif isinstance(exc, VisualReasoningError):
                reason = "vision_unavailable"
            else:
                reason = "temporary"
    progress.submission_unknown = reason != VIDEO_SUBMISSION_UNCONFIRMED and (
        visual_progress_has_unknown_submission(progress)
        or isinstance(exc, ImageGenerationError)
        and exc.result_unknown
        or classified == FailoverReason.result_unknown
        and _queued_video_request(progress) is not None
    )
    progress.failure_reason = "result_unknown" if progress.submission_unknown else reason
    if isinstance(exc, VisualMotionReplanRequired):
        progress.motion_replan = exc.replan
    if isinstance(exc, VisualCreationError) and exc.repair_reason:
        progress.repair_reason = exc.repair_reason
    progress.recovery_stage = stage
    job.error = _visual_job_error(exc, progress, stage=stage)
    if reason in _CORRECTION_FAILURES:
        job.error = quality_failure_message(progress.review_result) or job.error
    if progress.failure_reason in _TERMINAL_FAILURES:
        job.error = _TERMINAL_FAILURES[progress.failure_reason] or job.error
        progress.recovery = None
        job.state, job.stage, job.not_before = "failed", "failed", None
    else:
        job.state, job.stage = "paused", RECOVERY_PENDING
        progress.recovery = _recovery_kind(progress)
        if progress.recovery == "reconciling":
            job.not_before = utc_now()
        elif reason in _CORRECTION_FAILURES:
            if progress.correction_rounds >= VISUAL_CORRECTION_LIMIT:
                await _park_for_conditions(db, job, progress)
            else:
                job.not_before = utc_now() + _RECOVERY_DELAYS[0]
        elif progress.recovery_failures >= len(_RECOVERY_DELAYS):
            if progress.recovery in {"receiving", "rechecking"}:
                job.not_before = utc_now() + _CONDITION_CHECK_INTERVAL
            else:
                await _park_for_conditions(db, job, progress)
        else:
            job.not_before = utc_now() + _RECOVERY_DELAYS[progress.recovery_failures]
    job.checkpoint = progress.model_dump(mode="json")


async def _stale_recovery_reason(
    db: AsyncSession, job: VisualJob, snapshot: VisualSnapshot, *, check_replacement: bool = False
) -> tuple[str, str] | None:
    if job.purpose in {"regenerate", "upgrade"}:
        try:
            await visual_replacement_target(db, job)
        except VisualReplacementTargetError as exc:
            return "stale_target", str(exc)
        if check_replacement and await db.scalar(
            select(VisualJob.id)
            .where(
                VisualJob.user_id == job.user_id,
                VisualJob.target_visual_id == job.target_visual_id,
                VisualJob.id > job.id,
                VisualJob.state.in_(("queued", "running", "paused", "unknown")),
            )
            .limit(1)
        ):
            return "stale_target", "已有更新的制作任务"
    source = snapshot.source
    if source.kind in {"actor", "cinematic"} and not await visual_identity_is_current(db, job.user_id, source.identity):
        return "stale_identity", "原任务身份已变化"
    return None


async def _write_recovery(db: AsyncSession, job: VisualJob, progress: VisualJobProgress) -> None:
    job.checkpoint = progress.model_dump(mode="json")
    await settle_visual_steps(db, job.user_id, job)
    await notify_visuals_updated(db, job.user_id)
    await db.commit()


async def _claim_visual_recovery(db: AsyncSession, job: VisualJob, progress: VisualJobProgress) -> bool:
    """同一工作项持锁认领续作，付费代次与预算同事务落盘。"""
    if job.not_before and job.not_before > utc_now() or not await user_is_active(db, job.user_id):
        return False
    require_new_generation_call(job.user_id)
    snapshot = visual_snapshot(job)
    old_stage = progress.recovery_stage or "prepare"
    kind = _recovery_kind(progress)
    if kind == "reconciling":
        image_unknown = any(
            raw and ImageChainState.model_validate_json(raw).unknown_submission()
            for raw in (progress.image_chain_json, progress.reference_alignment_chain_json)
        )
        if not image_unknown and not _queued_video_request(progress):
            await reattach_visual_video_attempt(job.user_id, job.id, progress)
        # 图片提交没有可核对句柄。视频已登记的尝试交回原队列等待。
        if image_unknown or not _queued_video_request(progress):
            progress.recovery = "reconciling"
            job.not_before = utc_now() + _CONDITION_CHECK_INTERVAL
            await _write_recovery(db, job, progress)
            return False
        chain = MediaChainState.model_validate_json(progress.video_chain_json)
        if chain.queue_request_id and chain.unknown_submission():
            chain.phase, chain.stop_reason = "processing", ""
            progress.video_chain_json = chain.model_dump_json()
        progress.submission_unknown = False
        old_stage = "video"
    elif stale := await _stale_recovery_reason(db, job, snapshot, check_replacement=True):
        progress.failure_reason, job.error = stale
        progress.recovery = None
        job.state, job.stage, job.not_before = "failed", "failed", None
        await _write_recovery(db, job, progress)
        return False
    elif progress.failure_reason in _TERMINAL_FAILURES:
        job.error = _TERMINAL_FAILURES[progress.failure_reason] or job.error
        progress.recovery = None
        job.state, job.stage, job.not_before = "failed", "failed", None
        await _write_recovery(db, job, progress)
        return False
    if progress.recovery == "waiting_conditions":
        if progress.failure_reason == "media_tool_unavailable":
            ready = all(shutil.which(tool) for tool in ("ffmpeg", "ffprobe"))
            if ready and snapshot.kind == "actor":
                try:
                    await asyncio.to_thread(require_matting_model)
                except VideoToolUnavailableError:
                    ready = False
        else:
            basis, success_id, providers = await _recovery_basis(db, job, progress)
            ready = basis != progress.recovery_basis or success_id > progress.recovery_video_success_id
            if not ready and progress.recovery_unavailable_models:
                unavailable = await _unavailable_models(providers)
                ready = bool(set(progress.recovery_unavailable_models).difference(unavailable))
        if not ready:
            job.not_before = utc_now() + _CONDITION_CHECK_INTERVAL
            await db.commit()
            return False
        if progress.failure_reason in _CORRECTION_FAILURES:
            progress.correction_rounds = 0
        progress.recovery_failures = 0
        progress.recovery_unavailable_models = []
    if job.request_source == "stage_preparation":
        await preparation_input_revision(db, job.user_id, lock=True)
        if await active_preparation_job(db, job.user_id):
            job.not_before = utc_now() + _RECOVERY_DELAYS[0]
            await db.commit()
            return False
    if progress.failure_reason in _CORRECTION_FAILURES:
        correction = plan_visual_correction(job, progress)
        if correction == "video":
            await restart_video_generation(
                db,
                job.user_id,
                video_generation_kind(snapshot.source),
                progress,
                reference_video=studio_video_metadata(snapshot.source),
            )
            old_stage = "video"
        elif correction == "opening":
            progress.generation_id = uuid4().hex
            progress.video_chain_json = None
            old_stage = "repairing"
        else:
            await _park_for_conditions(db, job, progress)
            await _write_recovery(db, job, progress)
            return False
        progress.recovery, progress.recovery_failures = "correcting", 0
    elif kind == "receiving":
        if not _has_known_result(progress):
            progress.failure_reason = "result_url_unavailable"
            progress.recovery = None
            job.state, job.stage, job.not_before = "failed", "failed", None
            await _write_recovery(db, job, progress)
            return False
        resume_known_result(progress)
        progress.recovery = "receiving"
        progress.recovery_failures = min(len(_RECOVERY_DELAYS), progress.recovery_failures + 1)
        old_stage = "download"
    elif kind != "reconciling" and progress.failure_reason in _TECHNICAL_FAILURES:
        # 只有已识别的技术故障可以重新冻结供应商链；其余情况沿原检查点继续核对。
        if (
            progress.video_chain_json
            and not visual_progress_has_video_work(progress)
            and progress.failure_reason != "media_tool_unavailable"
        ):
            chain = MediaChainState.model_validate_json(progress.video_chain_json)
            if chain.stop_reason or chain.next_index >= chain.attempt_count:
                await restart_video_generation(
                    db,
                    job.user_id,
                    video_generation_kind(snapshot.source),
                    progress,
                    reference_video=studio_video_metadata(snapshot.source),
                )
                old_stage = "video"
        for field in ("image_chain_json", "reference_alignment_chain_json"):
            if not (raw := getattr(progress, field)):
                continue
            chain_image = ImageChainState.model_validate_json(raw)
            if (
                chain_image.phase in {"ready", "complete"}
                and (chain_image.stop_reason or chain_image.next_index >= chain_image.attempt_count)
                and not (chain_image.candidates or chain_image.pending_urls or chain_image.pending_path)
            ):
                setattr(progress, field, None)
        progress.recovery_failures = min(len(_RECOVERY_DELAYS), progress.recovery_failures + 1)
    if progress.failure_reason or kind == "reconciling" or progress.recovery == "waiting_conditions":
        progress.recovery = kind
    progress.recovery_stage = progress.failure_reason = ""
    progress.submission_unknown = progress.review_only = False
    job.checkpoint = progress.model_dump(mode="json")
    job.state, job.stage, job.not_before, job.error = "running", old_stage, None, None
    if not await restart_visual_steps(db, job.user_id, job):
        job.state, job.stage = "queued", RESUME_WAITING
    await _write_recovery(db, job, progress)
    return True


async def _checked_recovery_progress(db: AsyncSession, job: VisualJob) -> VisualJobProgress | None:
    """隔离缺少恢复依据的记录，后续工作可以继续认领。"""
    try:
        progress = visual_progress(job)
        if progress is None or job.request_source is None:
            raise VisualStateError("制作缺少检查点或请求来源")
        visual_snapshot(job)
        for raw in (progress.image_chain_json, progress.reference_alignment_chain_json):
            if raw:
                ImageChainState.model_validate_json(raw)
        video = MediaChainState.model_validate_json(progress.video_chain_json) if progress.video_chain_json else None
    except (ValidationError, VisualStateError) as exc:
        logger.warning(
            "Visual job cannot be recovered from its checkpoint",
            extra={"job_id": job.id, "error_type": type(exc).__name__},
        )
        job.state, job.stage, job.not_before = "failed", "failed", None
        job.error = "原制作资料不完整，无法继续制作"
        if isinstance(job.checkpoint, dict):
            job.checkpoint = {**job.checkpoint, "failure_reason": "evidence_invalid", "recovery": None}
        await settle_visual_steps(db, job.user_id, job)
        await notify_visuals_updated(db, job.user_id)
        await db.commit()
        return None

    if video is not None and video.stop_reason in _TERMINAL_FAILURES and not progress.paused_by_user:
        reason = video.stop_reason
        await _record_visual_failure(db, job, progress, VisualCreationError(video_failure_message(reason), reason))
        await _write_recovery(db, job, progress)
        return None
    return progress


async def _run_visual_job(user_id: int, job_id: int) -> None:
    generation_id = ""
    directory = ""
    progress: VisualJobProgress | None = None
    try:
        async with SESSION_LOCAL() as db:
            row = await visual_job_row(db, user_id, job_id, lock=True)
            if row.cancel_requested or (
                row.state not in {"queued", "running"} and (row.state, row.stage) != ("paused", RECOVERY_PENDING)
            ):
                return
            initial = await _checked_recovery_progress(db, row)
            if initial is None or initial.paused_by_user:
                return
            if row.state == "paused":
                generation_id = initial.generation_id
                try:
                    claimed = await _claim_visual_recovery(db, row, initial)
                except GenerationWorkPaused:
                    return
                except (VisualStateError, ImageGenerationError):
                    # 配置暂时无法重新冻结，等相关能力变化再认领。
                    initial = visual_progress(await visual_job_row(db, user_id, job_id, lock=True))
                    if initial is None:
                        return
                    await _park_for_conditions(db, row, initial)
                    await _write_recovery(db, row, initial)
                    return
                if not claimed:
                    return
            account_active = await user_is_active(db, user_id)
            allow_model_steps = account_active and not initial.review_only and row.stage != RECOVERY_WAITING
            if row.stage in {RESUME_WAITING, RECOVERY_WAITING}:
                if not await restart_visual_steps(db, user_id, row):
                    return
                row.state, row.stage = "running", "prepare"
                await notify_visuals_updated(db, user_id)
                await db.commit()
            generation_id = initial.generation_id
        job_inputs = await _job_inputs(user_id, job_id, generation_id)
        job, snapshot, progress = job_inputs
        clip_kind = video_generation_kind(snapshot.source)
        progress.aspect_ratio = _delivery_aspect(progress)
        if await reattach_visual_video_attempt(user_id, job_id, progress):
            await _save_progress(user_id, job_id, progress, stage="video")
        if account_active and (request_id := _queued_video_request(progress)):
            await resume_video_attempt(request_id)
        if visual_progress_has_unknown_submission(progress):
            progress.submission_unknown = True
            await _save_progress(user_id, job_id, progress, stage=job.stage)
            raise VisualStateError(_unknown_submission_message(progress))
        directory = f"visuals/{job_id}/{generation_id}"
        # 已有评估结论时只收尾，不因维护暂停丢弃本次检查。
        if not allow_model_steps and progress.candidate is not None and progress.review_result is not None:
            if progress.candidate.media_kind == "video" and unconfirmed_video_identity(progress.review_result):
                raise GenerationWorkPaused
            await _finish_job(user_id, job_id, progress, allow_followup_work=allow_model_steps)
            return
        if (
            not allow_model_steps
            and not visual_progress_has_video_work(  # 刻意不含 candidate：待评估候选不算在途视频工作
                progress
            )
        ):
            raise GenerationWorkPaused
        if await _prepare_visual_inputs(
            user_id,
            job,
            snapshot,
            progress,
            clip_kind=clip_kind,
            directory=directory,
            allow_model_steps=allow_model_steps,
        ):
            return
        chain = await _ensure_video_chain(user_id, job_id, clip_kind, progress)
        await _produce_visual_video(
            user_id,
            job,
            snapshot,
            progress,
            chain,
            clip_kind=clip_kind,
            directory=directory,
            allow_model_steps=allow_model_steps,
        )
    except GenerationWorkPaused:
        if generation_id:
            await _pause_visual_job(user_id, job_id, generation_id)
        logger.info("Visual generation paused before new model calls", extra={"job_id": job_id})
    except asyncio.CancelledError as exc:
        if exc.args == ("paused",) and progress is not None and (request_id := _queued_video_request(progress)):
            await pause_video_attempt(request_id)
        if exc.args == ("discarded",) and progress is not None:
            try:
                if request_id := _queued_video_request(progress):
                    await cancel_video_attempt(request_id)
            except Exception:
                logger.warning("Visual video cancellation unavailable", extra={"job_id": job_id}, exc_info=True)
        raise
    except VisualNotFoundError:
        return
    except (SQLAlchemyError, ConnectionError, VideoAttemptPending):
        raise
    except Exception as exc:
        logger.warning("Visual job failed", extra={"job_id": job_id}, exc_info=True)
        async with SESSION_LOCAL() as db:
            row = await visual_job_row(db, user_id, job_id, lock=True)
            saved = visual_progress(row)
            if saved is not None and saved.generation_id == generation_id and row.state in {"queued", "running"}:
                await _record_visual_failure(db, row, saved, exc)
                await settle_visual_steps(db, user_id, row)
                await notify_visuals_updated(db, user_id)
                await db.commit()
    finally:
        if directory:
            try:
                async with SESSION_LOCAL() as db:
                    exists = await db.scalar(
                        select(VisualJob.id).where(VisualJob.id == job_id, VisualJob.user_id == user_id)
                    )
                if exists is None:
                    cleanup_asset_directories_after_task(user_id, [directory])
            except Exception:
                logger.warning("Removed visual asset cleanup deferred", extra={"job_id": job_id}, exc_info=True)


async def run_visual_work(work: Work) -> WorkResult:
    with library_work((work.payload or {}).get("library_work_id")):
        try:
            await _run_visual_job(work.user_id, work.subject_id)
        except VideoAttemptPending:
            return WorkResult("retry", retry_after=VIDEO_QUEUE_RECHECK_SECONDS)
        try:
            async with SESSION_LOCAL() as db:
                job = await visual_job_row(db, work.user_id, work.subject_id)
                account_active = job.state not in {"queued", "running", "paused"} or await user_is_active(
                    db, work.user_id
                )
        except VisualNotFoundError:
            return WorkResult("cancelled")
        if job.cancel_requested or job.state == "cancelled":
            return WorkResult("cancelled")
        if job.state == "succeeded":
            return WorkResult("succeeded")
        if job.state == "failed":
            return WorkResult("failed", error=job.error)
        if job.state == "unknown":
            return WorkResult("uncertain", error=job.error)
        if job.state == "paused" and (
            job.stage != RECOVERY_PENDING or (job.checkpoint or {}).get("paused_by_user") is True
        ):
            return WorkResult("hold")
        if not account_active:
            return WorkResult("retry", retry_after=60)
        if job.state == "paused" and job.not_before is not None:
            return WorkResult("retry", retry_after=max(1, (job.not_before - utc_now()).total_seconds()))
        return WorkResult("retry", retry_after=5)


async def cancel_visual_job(user_id: int, job_id: int) -> None:
    await cancel_running_work(VISUAL_WORK_KIND, user_id, job_id, message="discarded")


async def wait_visual_job(user_id: int, job_id: int) -> VisualJobState:
    """等待当前制作阶段收尾，等待方与持久执行各有生命周期。"""
    while True:
        async with SESSION_LOCAL() as db:
            state = (await visual_job_row(db, user_id, job_id)).state
            if state not in {"queued", "running"} or not await user_is_active(db, user_id):
                return state
        await asyncio.sleep(1)


async def pause_visual_job(user_id: int, job_id: int, *, progress: VisualJobProgress) -> None:
    await cancel_running_work(VISUAL_WORK_KIND, user_id, job_id, message="paused")
    if request_id := _queued_video_request(progress):
        await pause_video_attempt(request_id)


async def cancel_stored_video_attempt(user_id: int, job_id: int, progress: VisualJobProgress) -> None:
    try:
        if not _queued_video_request(progress):
            progress = progress.model_copy(update={"paused_by_user": False})
            await reattach_visual_video_attempt(user_id, job_id, progress)
        if request_id := _queued_video_request(progress):
            await cancel_video_attempt(request_id)
    except Exception:
        logger.warning("Visual video cancellation deferred", extra={"job_id": job_id}, exc_info=True)
