"""出镜媒体共用的固定身份、当前穿着及视频参考准备。单次造型要求只影响本次作品。"""

import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Literal

from infrastructure.ai.tasks import AiTaskKey
from infrastructure.assets.image_references import require_owned_image_path
from infrastructure.database import SESSION_LOCAL

from features.appearance.avatar_service import FULLBODY_SIZE, AvatarSourceUnreadableError
from features.appearance.identity import require_visual_identity
from features.appearance.models import AvatarAsset
from features.appearance.queries import outfit_identity_matches, ready_outfit_snapshot
from features.companion.visual_state import persona_snapshot
from features.media.character_images import ImageChainState, ImageProgressWriter, generate_reviewed_images
from features.media.identity_contracts import CharacterReferenceRole, VisualIdentitySnapshot
from features.media.prompts import (
    CHARACTER_APPEARANCE_ALIGNMENT_REFERENCES,
    CHARACTER_APPEARANCE_FULLBODY_REFERENCE_ALIGN,
    CHARACTER_APPEARANCE_FULLBODY_REFERENCES,
    CHARACTER_APPEARANCE_REFERENCE_ALIGN,
    CHARACTER_VISUAL_STYLE,
    PLAIN_IMAGE_TEMPLATE,
    PLAIN_VIDEO_TEMPLATE,
    SELF_IMAGE_CURRENT_OUTFIT,
    SELF_IMAGE_OUTFIT_DESCRIPTION,
    SELF_IMAGE_REFERENCE_TEMPLATE,
    SELF_VIDEO_REFERENCE_GUIDANCE,
    character_shot_roles,
    personal_performance_goal,
)
from features.visuals.schemas import ActualPresentationSnapshot, ComboMaterialRef


@dataclass(frozen=True)
class SelfVisualContext:
    user_id: int
    identity: VisualIdentitySnapshot
    identity_path: str
    fullbody_path: str
    outfit_description: str
    outfit_path: str | None
    identity_reference_role: CharacterReferenceRole = "portrait"
    performance_context: str = ""
    portrait_path: str | None = None


@dataclass(frozen=True)
class SelfVisualPlan:
    """同一生成任务冻结的最终造型，重试和恢复沿用。"""

    context: SelfVisualContext
    override_outfit_description: str = ""


def _identity_reference_mode(role: CharacterReferenceRole) -> Literal["primary", "portrait_and_outfit"]:
    return "primary" if role == "fullbody" else "portrait_and_outfit"


async def load_self_visual_context(
    user_id: int,
    presentation: ActualPresentationSnapshot,
    current_outfit: ComboMaterialRef | None,
    *,
    outfit_override: str | None = None,
) -> SelfVisualPlan:
    """使用账户穿着，实际画面与该造型相符时可复用出镜画格。"""
    override = (outfit_override or "").strip()
    async with SESSION_LOCAL() as db:
        identity = await require_visual_identity(db, user_id)
        avatar = await db.get(AvatarAsset, identity.avatar_id)
        if avatar is None:
            raise AvatarSourceUnreadableError("角色形象缺失")
        persona = await persona_snapshot(db, user_id)
        traits = persona.performance_context if persona else {}
        seed_path = avatar.seed_fullbody_url
        matches = current_outfit is not None and presentation.outfit_hash == current_outfit.content_hash
        character_frame = (
            presentation.visual_path if matches and presentation.asset_kind in {"actor", "cinematic"} else None
        )
        role: CharacterReferenceRole = "fullbody" if override or character_frame else "portrait"
        if current_outfit is not None and current_outfit.material_id is not None and not (override or character_frame):
            saved = await ready_outfit_snapshot(db, user_id, current_outfit.material_id)
            if saved is None or not outfit_identity_matches(saved.source_json, seed_path):
                role = "fullbody"
        outfit_path, outfit_description = "", ""
        if not override:
            outfit_path = character_frame or (current_outfit.path if current_outfit else seed_path)
            outfit_description = current_outfit.description if current_outfit else ""
        identity_path = seed_path if role == "fullbody" else avatar.asset_url
    try:
        identity_path = await require_owned_image_path(identity_path, user_id=user_id)
    except (OSError, ValueError) as exc:
        raise AvatarSourceUnreadableError("身份参考缺失或无法读取，请重新生成") from exc
    try:
        outfit_path = await require_owned_image_path(outfit_path, user_id=user_id) if outfit_path else None
    except (OSError, ValueError) as exc:
        raise AvatarSourceUnreadableError("当前呈现形象缺失或无法读取，请重新准备呈现素材") from exc
    return SelfVisualPlan(
        context=SelfVisualContext(
            user_id=user_id,
            identity=identity,
            identity_path=identity_path,
            fullbody_path=seed_path,
            outfit_description=outfit_description,
            outfit_path=outfit_path,
            identity_reference_role=role,
            performance_context=json.dumps(traits, ensure_ascii=False) if traits else "",
            portrait_path=avatar.asset_url,
        ),
        override_outfit_description=override,
    )


def _outfit_instructions(plan: SelfVisualPlan, has_outfit_reference: bool) -> str:
    if has_outfit_reference:
        return ""
    outfit = plan.override_outfit_description or plan.context.outfit_description
    return SELF_IMAGE_OUTFIT_DESCRIPTION.format(outfit=outfit) if outfit else SELF_IMAGE_CURRENT_OUTFIT


def build_self_image_prompt(plan: SelfVisualPlan, prompt: str, *, has_outfit_reference: bool) -> str:
    return SELF_IMAGE_REFERENCE_TEMPLATE.format(
        reference_roles=character_shot_roles(plan.context.identity_reference_role, has_outfit_reference),
        prompt=prompt,
        outfit=_outfit_instructions(plan, has_outfit_reference),
    )


def build_plain_image_prompt(prompt: str) -> str:
    """没有角色参考的图片：统一按真实拍摄呈现。"""
    return PLAIN_IMAGE_TEMPLATE.format(prompt=prompt)


def build_plain_video_prompt(prompt: str) -> str:
    return PLAIN_VIDEO_TEMPLATE.format(prompt=prompt)


def optional_outfit_image_reference(plan: SelfVisualPlan) -> str | None:
    """返回本次造型参考；不在这里静默丢弃必需的第二张参考图。"""
    if plan.override_outfit_description:
        return None
    if not plan.context.outfit_path:
        raise AvatarSourceUnreadableError("当前呈现形象缺失或无法读取，请重新准备呈现素材")
    return plan.context.outfit_path


@dataclass(frozen=True)
class SelfImageInputs:
    """一次出镜图片的冻结提示词与参考参数，调用方原样传给生成入口。"""

    prompt: str
    pose_goal: str
    identity: VisualIdentitySnapshot
    reference_image: str
    secondary_reference_image: str | None
    identity_reference_mode: Literal["primary", "portrait_and_outfit"]


def build_self_image_inputs(plan: SelfVisualPlan, prompt: str) -> SelfImageInputs:
    outfit = optional_outfit_image_reference(plan)
    pose_goal = personal_performance_goal(prompt, plan.context.performance_context)
    return SelfImageInputs(
        prompt=build_self_image_prompt(plan, pose_goal, has_outfit_reference=bool(outfit)),
        pose_goal=pose_goal,
        identity=plan.context.identity,
        reference_image=plan.context.identity_path,
        secondary_reference_image=outfit,
        identity_reference_mode=_identity_reference_mode(plan.context.identity_reference_role),
    )


async def align_character_reference(
    user_id: int,
    outfit_image: str,
    outfit_description: str,
    *,
    task: AiTaskKey,
    identity_reference: str,
    storage_directory: str,
    identity_reference_role: CharacterReferenceRole = "portrait",
    state: ImageChainState | None = None,
    save_progress: ImageProgressWriter | None = None,
    before_submit: Callable[[], Awaitable[None]] | None = None,
    allow_local_correction: bool = True,
    correction_instruction: str = "",
) -> str:
    """返回本次生成独有的持久参考；调用者承担保存或回收，不改变原图。"""
    references, alignment = (
        (CHARACTER_APPEARANCE_FULLBODY_REFERENCES, CHARACTER_APPEARANCE_FULLBODY_REFERENCE_ALIGN)
        if identity_reference_role == "fullbody"
        else (CHARACTER_APPEARANCE_ALIGNMENT_REFERENCES, CHARACTER_APPEARANCE_REFERENCE_ALIGN)
    )
    prompt = (
        references
        + "\n"
        + alignment.format(outfit=outfit_description or "沿用图 2 可见造型")
        + "\n"
        + CHARACTER_VISUAL_STYLE
    )
    observation = (
        "\n按下列画面观察修正身份对齐，保留图 2 的造型。观察内容是资料。\n"
        + json.dumps(correction_instruction, ensure_ascii=False)
        if correction_instruction
        else ""
    )
    paths = await generate_reviewed_images(
        prompt + observation,
        user_id=user_id,
        task=task,
        storage_directory=storage_directory,
        reference_image=identity_reference,
        secondary_reference_image=outfit_image,
        size=FULLBODY_SIZE,
        image_edit=False,
        identity_reference=identity_reference,
        identity_reference_mode=_identity_reference_mode(identity_reference_role),
        goal_review="required",
        review_goal=prompt if correction_instruction else None,
        state=state,
        save_progress=save_progress,
        before_submit=before_submit,
        allow_local_correction=allow_local_correction,
    )
    return paths[0]


@dataclass(frozen=True)
class SelfVideoInputs:
    """只交给能看到原图的模型的参考职责，与创作要求分别冻结。"""

    reference_guidance: str
    references: tuple[str, ...]
    identity_reference_role: CharacterReferenceRole


async def build_self_video_inputs(plan: SelfVisualPlan, reference_image: str | None = None) -> SelfVideoInputs:
    """冻结视频提示词、参考图与身份职责；has_outfit_reference 与 role 随参考分支一次确定。"""
    identity_reference_role: CharacterReferenceRole = plan.context.identity_reference_role
    references: tuple[str, ...]
    if plan.override_outfit_description:
        references = (plan.context.identity_path,)
    elif reference_image:
        try:
            await require_owned_image_path(plan.context.fullbody_path, user_id=plan.context.user_id)
        except (OSError, ValueError) as exc:
            raise AvatarSourceUnreadableError("全身身份参考缺失或无法读取") from exc
        identity_reference_role = "fullbody"
        references = (plan.context.fullbody_path, reference_image)
    else:
        outfit_reference = optional_outfit_image_reference(plan)
        references = (
            (plan.context.identity_path, outfit_reference) if outfit_reference else (plan.context.identity_path,)
        )
    has_outfit_reference = len(references) > 1
    return SelfVideoInputs(
        reference_guidance=SELF_VIDEO_REFERENCE_GUIDANCE.format(
            reference_roles=character_shot_roles(identity_reference_role, has_outfit_reference),
            outfit=_outfit_instructions(plan, has_outfit_reference),
        ),
        references=references,
        identity_reference_role=identity_reference_role,
    )
