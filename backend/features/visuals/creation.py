"""影像活动的冻结计划、已有画面检查与有界修复状态。"""

import asyncio
import hashlib
import json
from collections.abc import Awaitable, Callable
from typing import Literal

from infrastructure.ai.prompt_engineer import vision_chat_json
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.assets.asset_store import (
    build_data_uri,
    compute_file_sha256,
    read_valid_image_data_uri,
    resolve_asset_reference,
    validate_image_bytes,
)
from pydantic import BaseModel, ConfigDict, Field, model_validator

from features.media.identity_review import review_character_image_goal
from features.media.prompts import portrait_source_roles
from features.media.review_contracts import ReviewEvidence, VisualReview, visual_reference_basis

from .models import VisualJob
from .ports import read_planning_context
from .prompt_assembly import action_performance_direction
from .prompts import (
    ACTOR_FRAMING_REQUIREMENT,
    ACTOR_OPENING_REQUIREMENTS,
    ACTOR_PLAN_OUTPUT,
    ACTOR_SCREEN_REQUIREMENT,
    CINEMATIC_PLAN_OUTPUT,
    DESKTOP_LOOP_MOTION,
    VISUAL_CREATION_PLAN,
    VISUAL_OPENING_REPAIR,
    VISUAL_USER_IMAGE_DIRECTION,
)
from .repository import VisualStateError, visual_snapshot
from .schemas import (
    VISUAL_CORRECTION_LIMIT,
    ActorClipSource,
    CinematicSource,
    OpeningReview,
    OutfitCrop,
    VisualCreationPlan,
    VisualJobProgress,
    video_generation_kind,
)
from .studio_reference import VisualReferenceMissing, studio_planning_images


class VisualCreationError(VisualStateError):
    def __init__(self, message: str, failure_reason: str, *, repair_reason: str | None = None) -> None:
        super().__init__(message)
        self.failure_reason = failure_reason
        self.repair_reason = repair_reason


class _CreationDecision(BaseModel):
    model_config = ConfigDict(extra="forbid")

    supported: bool = Field(strict=True)
    reason: str = Field(max_length=200)
    plan: VisualCreationPlan | None

    @model_validator(mode="after")
    def valid_plan(self) -> "_CreationDecision":
        if self.supported != (self.plan is not None):
            raise ValueError("支持活动时必须提供计划，不支持时计划须为空")
        return self


class _CinematicCreationDecision(_CreationDecision):
    small_face_detail: bool = Field(
        strict=True, description="原生采样提示。宽景同时须看清主体面容或细微神态时选 true。"
    )

    @model_validator(mode="before")
    @classmethod
    def apply_sampling_default(cls, value: object) -> object:
        if isinstance(value, dict) and value.keys() == _CreationDecision.model_fields.keys():
            # 只有采样提示缺席时，已获支持的计划用细节画布；结构与活动可行性仍须完整通过校验。
            return {**value, "small_face_detail": value["supported"] is True}
        return value


class _ActorCreationDecision(_CreationDecision):
    opening_source: Literal["generate", "outfit"] = Field(description="为活动画新开场，或直接沿用造型原图已有的姿势")
    reuse_pose_requirement: str = Field(
        max_length=240, description="原要求中明确沿用参考姿势或只改其取景的原文片段，其余为空。"
    )
    outfit_crop: OutfitCrop | None = Field(description="复用造型姿势且需局部取景时，给出图 2 的归一化取景框。")


class _OpeningRepair(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    opening_description: str = Field(min_length=1, max_length=1800)


async def read_character_references(
    snapshot: ActorClipSource | CinematicSource, *, include_scene: bool = False
) -> tuple[str, ...]:
    references = [(snapshot.portrait_path, snapshot.portrait_hash)]
    if snapshot.identity_reference_role == "fullbody":
        references.append((snapshot.identity_path, snapshot.identity_hash))
    references.append((snapshot.outfit.path, snapshot.outfit.content_hash))
    if include_scene and snapshot.kind == "cinematic":
        references.append((snapshot.scene.path, snapshot.scene.content_hash))
    return tuple(
        await asyncio.gather(*(asyncio.to_thread(read_visual_reference, path, digest) for path, digest in references))
    )


async def _planning_references(
    snapshot: ActorClipSource | CinematicSource, opening: str | None
) -> tuple[tuple[str, ...], str]:
    if opening:
        if snapshot.opening_frame is not None and opening == snapshot.opening_frame.path:
            image = await asyncio.to_thread(read_visual_reference, opening, snapshot.opening_frame.content_hash)
        else:
            image = await asyncio.to_thread(read_valid_image_data_uri, opening)
        if not image:
            raise VisualStateError("活动参考画面无法读取，请重新准备素材")
        portrait = await asyncio.to_thread(read_visual_reference, snapshot.portrait_path, snapshot.portrait_hash)
        images = (image, portrait)
        roles = "图 1 提供实际画面、造型和空间，图 2 提供主体原有的面容或固有辨识特征。"
    else:
        images = await read_character_references(snapshot, include_scene=True)
        roles = portrait_source_roles(
            separate_body=snapshot.identity_reference_role == "fullbody", include_scene=snapshot.kind == "cinematic"
        )
    if isinstance(snapshot, CinematicSource) and (reference := snapshot.studio_reference) and reference.video is None:
        try:
            images += await asyncio.to_thread(studio_planning_images, reference)
        except VisualReferenceMissing as exc:
            raise VisualCreationError(str(exc), "evidence_invalid") from exc
        roles += VISUAL_USER_IMAGE_DIRECTION
    return images, roles


async def ensure_creation_plan(
    user_id: int,
    job: VisualJob,
    snapshot: ActorClipSource | CinematicSource,
    progress: VisualJobProgress,
    *,
    before_submit: Callable[[], Awaitable[None]],
) -> None:
    if progress.creation_plan is not None:
        return
    paired = snapshot.opening_frame
    opening = paired.path if paired else progress.pose_path or progress.previous_pose_path
    images, reference_roles = await _planning_references(snapshot, opening)
    payload = {
        "reference_mode": "opening" if opening else "sources",
        "fixed_opening": paired is not None,
        "reference_roles": reference_roles,
        "asset_kind": snapshot.kind,
        "media_kind": job.target_kind,
        "target_dimensions": [progress.target_width, progress.target_height],
        "personality": snapshot.persona.get("personality", ""),
        "current_mood": snapshot.persona.get("current_mood", ""),
        "character_context": {}
        if job.request_source in {"base_preparation", "stage_preparation"}
        else (await read_planning_context(user_id, snapshot)).model_dump(),
        "action": progress.action_description,
        **({"performance": action_performance_direction(snapshot)} if job.target_kind == "video" else {}),
        "requirements": snapshot.requirements,
        "feedback": job.feedback,
        "video_feedback": job.video_feedback,
        "customization_priority": progress.customization_priority,
        "kind": video_generation_kind(snapshot) if job.target_kind == "video" else snapshot.action.clip_kind,
        "duration_seconds": progress.duration_seconds,
    }
    if snapshot.kind == "actor":
        decision = await vision_chat_json(
            user_id,
            VISUAL_CREATION_PLAN + "\n" + ACTOR_OPENING_REQUIREMENTS + "\n" + ACTOR_PLAN_OUTPUT,
            payload,
            response_model=_ActorCreationDecision,
            schema_name="visual_creation_plan",
            preserve_choices=("supported", "opening_source"),
            reference_images=images,
            before_submit=before_submit,
            task=AiTaskKey.visuals,
        )
    else:
        prompt = VISUAL_CREATION_PLAN + "\n" + CINEMATIC_PLAN_OUTPUT
        if job.target_kind == "video" and video_generation_kind(snapshot) == "loop":
            prompt += "\n" + DESKTOP_LOOP_MOTION
        decision = await vision_chat_json(
            user_id,
            prompt,
            payload,
            response_model=_CinematicCreationDecision,
            schema_name="visual_creation_plan",
            preserve_choices=("supported", "small_face_detail"),
            reference_images=images,
            before_submit=before_submit,
            task=AiTaskKey.visuals,
        )
    if not decision.supported:
        raise VisualCreationError(decision.reason or "当前角色或环境不适合这个活动", "activity_unsupported")
    progress.creation_plan = decision.plan
    progress.small_face_detail = isinstance(decision, _CinematicCreationDecision) and decision.small_face_detail
    progress.reuse_outfit_pose = (
        isinstance(decision, _ActorCreationDecision)
        and decision.opening_source == "outfit"
        and bool(decision.reuse_pose_requirement)
        and any(
            decision.reuse_pose_requirement in text
            for text in (snapshot.requirements, job.feedback, job.video_feedback, progress.action_description)
            if text
        )
        and snapshot.identity_reference_role == "portrait"
        and not opening
    )
    progress.outfit_crop = (
        decision.outfit_crop if isinstance(decision, _ActorCreationDecision) and progress.reuse_outfit_pose else None
    )
    progress.motion_prompt = ""


async def ensure_opening_repair(
    user_id: int,
    job: VisualJob,
    progress: VisualJobProgress,
    *,
    snapshot: ActorClipSource | CinematicSource,
    before_submit: Callable[[], Awaitable[None]],
) -> None:
    if not progress.repair_reason or progress.repair_description:
        return
    images, reference_roles = await _planning_references(snapshot, progress.previous_pose_path)
    repair = await vision_chat_json(
        user_id,
        VISUAL_OPENING_REPAIR + ("\n" + ACTOR_OPENING_REQUIREMENTS if snapshot.kind == "actor" else ""),
        {
            "media_kind": job.target_kind,
            "creation_plan": progress.creation_plan.model_dump() if progress.creation_plan else None,
            "personality": snapshot.persona.get("personality", ""),
            "current_mood": snapshot.persona.get("current_mood", ""),
            "requirements": snapshot.requirements,
            "user_requirements": job.feedback,
            "video_feedback": job.video_feedback,
            "customization_priority": progress.customization_priority,
            "review_reason": progress.repair_reason,
            "reference_role": "opening" if progress.previous_pose_path else "identity",
            "reference_roles": reference_roles,
        },
        response_model=_OpeningRepair,
        schema_name="visual_opening_repair",
        reference_images=images,
        before_submit=before_submit,
        task=AiTaskKey.visuals,
    )
    progress.repair_description = repair.opening_description


def opening_requirements(job: VisualJob, progress: VisualJobProgress, *, for_review: bool = True) -> str:
    plan = progress.creation_plan
    if plan is None:
        raise VisualStateError("活动制作计划尚未准备好")
    source = visual_snapshot(job).source
    if source.kind not in {"actor", "cinematic"}:
        raise VisualStateError("只有角色影像需要活动起始画面")
    still = job.target_kind == "image"
    description = progress.repair_description or plan.opening_description
    if not for_review:
        # 生图直接消费静态场记；原始要求和两类反馈仍按冻结优先级覆盖计划。
        notes = [description]
        if plan.required_props:
            notes.append("必要用品：" + "、".join(plan.required_props))
        updates = (job.feedback, job.video_feedback)
        if progress.customization_priority == "general":
            updates = updates[::-1]
        requirements = [s for s in (progress.action_description, source.requirements, *updates) if s]
        if requirements:
            moment = "画出活动中有代表性的一个瞬间" if still else "画出开场的瞬间"
            notes.append(f"活动与制作要求（依次只更新明确涉及的部分，{moment}）：" + "\n".join(requirements))
        return "\n".join(notes)
    if still:
        goal = {
            "activity": progress.action_description,
            "proposed_moment": description,
            "pose_scope": "核对这一瞬间可见的姿态、受力和接触。未被明确指定且非活动必需的姿态细节可自然调整。",
            "required_props": plan.required_props,
            "moment_scope": "单张成品描绘活动中有代表性的一个瞬间，准备、动作进行中或完成时均可。用户指定时刻时，核对此刻应当可见的结果。",
        }
        customization_scope = "按所选时刻核对画面可见要求"
    else:
        goal = {
            "activity": progress.action_description,
            "proposed_opening": description,
            **(
                {
                    "screen_scope": ACTOR_SCREEN_REQUIREMENT
                    + "策划或修复描述自行选择的幕布色值不能成为拒收条件；有用户明确要求时按该要求判断。",
                    "framing_scope": ACTOR_FRAMING_REQUIREMENT
                    + "proposed_opening 是实现建议，不能把自选裁切误作用户要求。",
                }
                if source.kind == "actor"
                else {}
            ),
            "pose_scope": "上述姿态是实现活动的设计方案；未被用户明确指定、也非动作必需的脚距、视线角度和重心细节可自然调整，以身体有可靠支撑且能开始目标动作的单一状态为准",
            "required_props": plan.required_props,
            "motion_scope": "静态图只需具备后续运动的起始条件，不要求同时呈现运动过程、结束状态或多个阶段",
        }
        customization_scope = "只核对静态可见要求和后续运动的起始条件"
    goal.update(
        requirements=source.requirements,
        user_requirements=job.feedback,
        video_feedback=job.video_feedback,
        customization_priority=progress.customization_priority,
        customization_scope=customization_scope
        + "；requirements 是最初的制作要求，两类调整只修正明确涉及的维度；两类调整冲突时按 customization_priority 采用较新一方，其余有效要求继续生效",
    )
    if not still:
        goal["opening_state"] = "单个可执行的活动开始状态，必要物品可见且可操作，姿态有合理支撑和接触关系"
    return json.dumps(goal, ensure_ascii=False)


def opening_image_hash(path: str) -> str:
    resolved = resolve_asset_reference(path)
    if resolved is None:
        raise VisualCreationError("起始画面无法读取", "evidence_invalid")
    try:
        return compute_file_sha256(resolved[0])
    except FileNotFoundError as exc:
        raise VisualCreationError("起始画面文件已失效", "evidence_invalid") from exc


def opening_requirements_hash(requirements: str, evidence: ReviewEvidence) -> str:
    if json.loads(evidence.context_json).get("generation_prompt") != requirements:
        raise VisualCreationError("原检查的制作要求已变化", "evidence_invalid")
    return hashlib.sha256(requirements.encode()).hexdigest()


def read_visual_reference_bytes(path: str | None, expected_hash: str | None) -> tuple[bytes, str]:
    resolved = resolve_asset_reference(path)
    if resolved is None:
        raise VisualStateError("画面检查的参考图片无法读取，请重新准备素材")
    try:
        data = resolved[0].read_bytes()
        if expected_hash is not None and hashlib.sha256(data).hexdigest() != expected_hash:
            raise VisualStateError("画面检查的参考图片已变化，请重新准备制作")
        return validate_image_bytes(data)
    except (OSError, ValueError) as exc:
        raise VisualStateError("画面检查的参考图片无法读取，请重新准备素材") from exc


def read_visual_reference(path: str | None, expected_hash: str | None) -> str:
    return build_data_uri(*read_visual_reference_bytes(path, expected_hash))


async def review_existing_opening(
    user_id: int,
    job: VisualJob,
    progress: VisualJobProgress,
    *,
    snapshot: ActorClipSource | CinematicSource,
    before_submit: Callable[[], Awaitable[None]],
    save_progress: Callable[[], Awaitable[None]],
) -> OpeningReview:
    image_hash = await asyncio.to_thread(opening_image_hash, progress.pose_path)
    requirements = opening_requirements(job, progress)
    requirements_hash = hashlib.sha256(requirements.encode()).hexdigest()
    basis = visual_reference_basis(snapshot.model_dump(mode="json"))
    opening = progress.opening_review
    if opening:
        previous = opening.report
        if (
            opening.image_hash != image_hash
            or opening.requirements_hash != requirements_hash
            or previous.reference_basis != basis
        ):
            raise VisualCreationError("原检查的图片、参考或要求已变化", "evidence_invalid")
        if previous.status == "complete" and (
            previous.model_verdict == "pass"
            or previous.needs_new_portrait_candidate
            or all(d and d.verdict != "review" for d in (previous.identity, previous.goal, previous.quality))
        ):
            return opening
    else:
        previous = None
        opening = OpeningReview(
            image_hash=image_hash,
            requirements_hash=requirements_hash,
            report=VisualReview(required=("identity", "goal", "quality"), status="unavailable", reference_basis=basis),
        )
        progress.opening_review = opening
    image, reference, secondary, environment, portrait = "", "", None, None, None
    if not opening.report.evidence:
        image = await asyncio.to_thread(read_valid_image_data_uri, progress.pose_path)
        if not image:
            raise VisualStateError("起始画面无法读取")
        character = await read_character_references(snapshot)
        portrait, reference, secondary = character[0], character[-2], character[-1]
        if snapshot.kind == "cinematic":
            environment = await asyncio.to_thread(
                read_visual_reference, snapshot.scene.path, snapshot.scene.content_hash
            )

    async def save_evidence(evidence: ReviewEvidence) -> None:
        opening.report.evidence = evidence
        await save_progress()

    opening.report = await review_character_image_goal(
        user_id,
        reference,
        image,
        secondary_uri=secondary,
        portrait_uri=portrait,
        generation_prompt=requirements,
        identity_reference_mode=snapshot.identity_reference_mode,
        previous=previous,
        environment_uri=environment,
        task=AiTaskKey.visuals,
        before_submit=before_submit,
        evidence=opening.report.evidence,
        save_evidence=save_evidence,
    )
    opening.report.reference_basis = basis
    return opening


def can_edit_opening(review: VisualReview | None) -> bool:
    """底图会延续外观与画风，只有这两项均已核实时才沿用它调整活动条件。"""
    return (
        review is not None
        and review.status == "complete"
        and review.evidence is not None
        and review.identity is not None
        and review.identity.verdict == "pass"
        and review.quality is not None
        and review.quality.verdict == "pass"
    )


def can_repair_portrait(review: VisualReview | None) -> bool:
    return bool(
        review
        and review.status == "complete"
        and review.evidence
        and json.loads(review.evidence.context_json).get("portrait_edit_suitable")
    )


def begin_opening_repair(
    job: VisualJob,
    progress: VisualJobProgress,
    *,
    reason: str,
    reference_path: str | None,
    repair_portrait: bool = False,
    new_budget: bool = False,
) -> None:
    if progress.correction_rounds >= VISUAL_CORRECTION_LIMIT or (
        not new_budget and job.repair_count >= job.repair_limit
    ):
        raise VisualCreationError("这次未能准备好适合活动的画面", "image_unsuitable", repair_reason=reason)
    progress.correction_rounds += 1
    progress.recovery = "correcting"
    if new_budget:
        job.repair_count = 0
        progress.motion_replan_count = 0
    else:
        job.repair_count += 1
    progress.repair_reason = reason
    progress.repair_description = ""
    progress.previous_pose_path = reference_path
    progress.repair_portrait = repair_portrait
    progress.regenerate_image = not bool(reference_path)
    progress.pose_path = ""
    progress.image_chain_json = None
    progress.opening_review = None
    progress.opening_catalog = None
    progress.review_result = None
    progress.identity_evidence = None
    progress.video_evidence = None
    progress.image_confirmed = False
    progress.image_only = True
    progress.motion_prompt = ""
    progress.failure_reason = ""
