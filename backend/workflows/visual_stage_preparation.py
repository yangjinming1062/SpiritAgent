"""按已保存的伙伴决定准备完整影像。"""

import hashlib
import json
from dataclasses import dataclass, replace
from datetime import timedelta
from itertools import zip_longest
from typing import Literal
from uuid import uuid4

from features.accounts.queries import user_is_active
from features.action_library.queries import (
    ActionPlanningMaterial,
    action_by_preset_key,
    approved_action_planning_materials,
)
from features.appearance.identity import load_visual_identity
from features.appearance.queries import ready_outfit_snapshots
from features.appearance.query_contracts import OutfitSnapshot
from features.companion.persona_service import onboarded_user_ids
from features.companion.planning_queries import planning_persona
from features.companion.rhythm import read_rhythm, rhythm_prompt_context
from features.configuration.settings.values import get_user_setting
from features.jobs.service import job_request_binding, requested_job_id
from features.life.queries import empty_state_view, get_life_state_view, upcoming_shared_visual_context
from features.media.identity_contracts import VisualIdentitySnapshot
from features.media.image_generation import resolve_image_gen_chain
from features.scenes.queries import ScenePlanningMaterial, ready_scene_planning_materials
from features.visuals.eligibility import existing_asset
from features.visuals.generation import schedule_visual_job
from features.visuals.queries import (
    creation_preferences,
    read_current_outfit_reference,
    read_preparation_wallpaper_scene,
)
from features.visuals.repository import VisualCapabilityError
from features.visuals.schemas import (
    ActorOpeningFrame,
    CinematicSource,
    SceneMediaRef,
    VisualSnapshot,
    visual_snapshot_hash,
)
from features.visuals.service import create_visual_job
from features.visuals.stage_preparation import (
    InventoryOpening,
    PlannedOpening,
    PreparationChoice,
    PreparationDecision,
    PreparationItem,
    PreparationJob,
    PreparationRequest,
    PreparationStock,
    SavedPreparation,
    active_preparation_job,
    lock_current_preparation,
    pending_idle_work,
    preparation_base_scene,
    preparation_input_revision,
    preparation_job,
    preparation_result_version,
    preparation_stock,
    queue_waiting_preparation,
    recent_preparation_work,
    save_preparation,
    saved_preparation,
)
from features.visuals.stage_selection import project_stage_intent
from infrastructure.ai.error_classifier import LLMRuntimeError
from infrastructure.ai.llm_client import resolve_provider_chain, resolve_vision_chain
from infrastructure.ai.prompt_engineer import call_llm_json
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.ai.token_budget import json_tokens, material_budget
from infrastructure.ai.user_config import load_user_llm_config
from infrastructure.assets.write_protection import user_asset_lock
from infrastructure.correlation import begin_local_scope
from infrastructure.database import SESSION_LOCAL
from infrastructure.library_visibility import library_work
from infrastructure.logger import get_logger
from infrastructure.text import format_local_iso, resolve_prompt_text, utc_now
from pydantic import JsonValue
from runtime.background import TaskScope
from runtime.paid_work import require_new_generation_call
from runtime.user_maintenance import user_request_scope
from sqlalchemy.ext.asyncio import AsyncSession

from workflows.visuals_companion import DEFAULT_TARGET, ComboAssemblyError, load_visual_snapshot

logger = get_logger(__name__)
_TASKS = TaskScope[int]("visuals.stage_preparation")
_STOPPING = False
_JOB_POLL = timedelta(minutes=1)
_INVENTORY_RECHECK = timedelta(minutes=15)
_VARIANT_SLOTS = 2
_IDLE_REQUIREMENTS = (
    "呈现角色清醒时安静、自然的日常陪伴。依据角色的身体和所在环境选择舒服的姿态与真实支撑，"
    "在自然停顿中保持可见的轻微身体变化，例如视线或重心缓慢移动，让动作在原姿态自然接续。"
    "构图能看清这些变化，保持机位、环境和光线稳定。"
)

_INSTRUCTIONS = {
    "zh": (
        "你正在以当前角色的身份准备可以公开展示的完整画面。根据性格、当前活动、已确认安排、"
        "作息与已有作品，判断现在是否值得制作。可以继续使用作品、等待情境变化，或给出一个复查时间。"
        "库存缺少某种组合本身不是制作理由。不为尚未确定的安排编造地点或已发生的活动。"
        "每次最多准备四段。每项从所给造型、环境和动作中各选一个并填写 outfit_id、scene_id、action_id，media_kind 填 video。"
        "优先准备近期能接续的循环或互动，其他造型用于有明确用途的情境。requirements 描述可见的活动、"
        "运动、实际支撑、取景和用途。衣着和陈设由参考图提供。待机也应看见自然、轻微的角色动作，"
        "镜头稳定，保持能够自然接续的姿态。同一用途的多个版本须有可见差异，"
        "已有或在途的同等画面不重复制作。submit_at 用含时区的时间，null 表示可现在开始。"
        "review_at 表示何时再次评估，null 表示等情境变化。"
        "需要从安睡接续起身时，用 opening 引用目录标明可接续的安睡视频版本，"
        "或引用本计划中较早登记的同环境、同造型安睡视频；其余情况留空。只输出符合契约的决定。"
    ),
    "en": (
        "As this character, decide whether to prepare complete visuals that can be shown publicly. "
        "Use the character traits, current activity, confirmed arrangements, routine, and existing work. "
        "You may reuse existing work, wait for a change, or name a time to review. A missing combination alone "
        "does not justify a creation. Do not invent locations or narrate uncertain plans as completed events. "
        "Prepare up to four videos. Choose a supplied outfit, setting and action for each item using "
        "outfit_id, scene_id and action_id. Set "
        "media_kind to video. Prefer loops or reactions that fit the expected situation and choose other outfits when "
        "they suit a specific purpose. Describe the visible activity, motion, physical support, framing and purpose "
        "in requirements. The references supply the outfit and furnishings. Use natural, perceptible character motion "
        "in quiet idle scenes, with a steady camera and a pose that can continue at the loop boundary. Variations "
        "for one purpose should be visibly distinct. Reuse equivalent finished or pending work. "
        "submit_at includes a timezone or is null to start now. review_at schedules reconsideration or is null "
        "to wait for changed circumstances. For a continuous wake-up, use opening to reference an approved sleep "
        "version marked as usable, or an earlier sleep video with the same setting and outfit in this plan. "
        "Otherwise leave it null. "
        "Return only the structured decision."
    ),
}


@dataclass(frozen=True, slots=True)
class _Context:
    basis: str
    identity: VisualIdentitySnapshot
    outfits: list[OutfitSnapshot]
    target: tuple[int, int]
    language: str
    scene_title: str
    upcoming: list[dict[str, str]]
    scenes: list[ScenePlanningMaterial]
    idle_scene: ScenePlanningMaterial | None
    idle_wallpaper: SceneMediaRef | None
    idle_action_id: int | None
    actions: list[ActionPlanningMaterial]
    data: dict[str, JsonValue]


class _PreparationChanged(RuntimeError):
    pass


def _digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


async def _available_outfits(db: AsyncSession, user_id: int, current_id: int | None) -> list[OutfitSnapshot]:
    outfits = []
    cursor = None
    while True:
        page = await ready_outfit_snapshots(db, user_id, limit=100, cursor=cursor)
        outfits.extend(outfit for outfit in page if existing_asset(outfit.fullbody_url))
        if len(page) < 100:
            break
        cursor = page[-1].id
    return sorted(outfits, key=lambda outfit: (outfit.id != current_id, not outfit.is_initial, outfit.id))


def _find_scene(scenes: list[ScenePlanningMaterial], reference: SceneMediaRef | None) -> ScenePlanningMaterial | None:
    if reference is None:
        return None
    return next(
        (scene for scene in scenes if scene.id == reference.scene_id and scene.media_path == reference.path), None
    )


async def _context(db: AsyncSession, user_id: int) -> _Context | None:
    if not await user_is_active(db, user_id) or user_id not in await onboarded_user_ids(db, (user_id,)):
        return None
    prefs = await creation_preferences(db, user_id)
    intent = project_stage_intent(await get_life_state_view(db, user_id) or empty_state_view(user_id))
    adopted = await read_current_outfit_reference(db, user_id)
    identity = await load_visual_identity(db, user_id)
    outfits = await _available_outfits(db, user_id, adopted.material_id if adopted else None)
    persona = await planning_persona(db, user_id)
    if identity is None or not outfits or persona is None:
        return None
    now = utc_now()
    rhythm = await read_rhythm(db, user_id, now=now)
    routine = await rhythm_prompt_context(db, user_id)
    upcoming = await upcoming_shared_visual_context(db, user_id, now)
    language = await get_user_setting(db, user_id, "language")
    scenes = [row for row in await ready_scene_planning_materials(db, user_id) if existing_asset(row.media_path)]
    actions = await approved_action_planning_materials(db, user_id)
    idle = await action_by_preset_key(db, user_id, "idle")
    idle_action_id = idle.id if idle and idle.status == "approved" else None
    named = [scene for scene in scenes if scene.title.strip().casefold() == intent.scene_title.strip().casefold()]
    wallpaper = await read_preparation_wallpaper_scene(db, user_id)
    wallpaper_material = next((scene for scene in scenes if wallpaper and scene.id == wallpaper.scene_id), None)
    idle_wallpaper = wallpaper if wallpaper_material else None
    base = await preparation_base_scene(db, user_id) if scenes else None
    idle_scene = (
        (replace(wallpaper_material, media_path=idle_wallpaper.path) if wallpaper_material and idle_wallpaper else None)
        or (named[0] if len(named) == 1 else None)
        or _find_scene(scenes, base)
        or (scenes[0] if scenes else None)
    )
    target = (prefs.target_width, prefs.target_height) if prefs.target_width and prefs.target_height else DEFAULT_TARGET
    data = {
        "character": {
            key: value[:350]
            for key, value in persona.definition.items()
            if key in {"name", "biological_type", "personality", "occupation", "hobbies", "setting"}
        },
        "current": {
            "activity": intent.activity[:350],
            "activity_kind": intent.activity_kind,
            "activity_type": intent.activity_type,
            "scene": intent.scene_title[:150],
            "scene_tags": intent.scene_tags,
        },
        "routine": {
            "timezone": rhythm.timezone,
            "bedtime": routine.usual_bedtime,
            "rise_time": routine.usual_rise_time,
        },
        "current_outfit_id": str(outfits[0].id),
        "idle_scene_id": str(idle_scene.id) if idle_scene else None,
    }
    basis = _digest(
        {
            **{key: data[key] for key in ("character", "current", "routine")},
            "upcoming": upcoming,
            "identity": identity.model_dump(mode="json"),
            "outfits": [(str(outfit.id), outfit.fullbody_url) for outfit in outfits],
            "idle_scene_id": data["idle_scene_id"],
            "idle_wallpaper": (idle_wallpaper.path, idle_wallpaper.content_hash) if idle_wallpaper else None,
            "scenes": [(scene.prompt_data(), scene.media_path) for scene in scenes],
            "actions": [(action.id, action.updated_at.isoformat()) for action in actions],
            "target": target,
            "rhythm_state": rhythm.state,
            "rhythm_transition": format_local_iso(rhythm.next_change_at, rhythm.timezone),
        }
    )
    return _Context(
        basis,
        identity,
        outfits,
        target,
        language if isinstance(language, str) else "",
        intent.scene_title,
        upcoming,
        scenes,
        idle_scene,
        idle_wallpaper,
        idle_action_id,
        actions,
        {
            **data,
            "local_time": format_local_iso(now, rhythm.timezone) or now.isoformat(),
            "rhythm": {
                "state": rhythm.state,
                "next_change_at": format_local_iso(rhythm.next_change_at, rhythm.timezone),
            },
            "target": list(target),
        },
    )


async def _stock(
    db: AsyncSession, user_id: int, context: _Context, *, opening: InventoryOpening | None = None
) -> list[PreparationStock]:
    rows = await preparation_stock(
        db,
        user_id,
        outfit_paths=[outfit.fullbody_url for outfit in context.outfits],
        identity_id=context.identity.avatar_id,
        identity_revision=context.identity.revision,
        target=context.target,
        visual_id=opening.visual_id if opening else None,
        version_number=opening.version if opening else None,
    )
    current_paths = {(scene.id, scene.media_path) for scene in context.scenes}
    if context.idle_wallpaper is not None and context.idle_wallpaper.scene_id is not None:
        current_paths.add((context.idle_wallpaper.scene_id, context.idle_wallpaper.path))
    return [
        row
        for row in rows
        if (row.source.scene.scene_id, row.source.scene.path) in current_paths and existing_asset(row.source.scene.path)
    ]


def _stock_payload(row: PreparationStock) -> dict[str, JsonValue]:
    source = row.source
    actual = source.media_semantics
    return {
        "id": str(row.visual_id),
        "version": row.version,
        "outfit_id": str(source.outfit.material_id),
        "media_kind": row.kind,
        "scene_id": str(source.scene.scene_id),
        "scene": source.scene.title[:80],
        "action_id": str(source.action.action_id),
        "action": source.action.name[:80],
        "activity": actual.activity_type if actual else None,
        "day_phase": actual.day_phase if actual else None,
        "description": row.description[:220],
        "sleep_opening": row.first_frame() is not None,
    }


def _fit(groups: dict[str, list[dict[str, JsonValue]]], budget: int) -> dict[str, list[dict[str, JsonValue]]]:
    selected: dict[str, list[dict[str, JsonValue]]] = {key: [] for key in groups}
    budget -= json_tokens(selected)
    for batch in zip_longest(*groups.values()):
        for key, row in zip(groups, batch, strict=True):
            if row is not None and (cost := json_tokens(row) + 2) <= budget:
                selected[key].append(row)
                budget -= cost
    return selected


async def _snapshot(
    db: AsyncSession, user_id: int, context: _Context, item: PreparationRequest, *, coverage: bool = False
) -> VisualSnapshot:
    if item.outfit_id is None:
        raise ComboAssemblyError("影像准备缺少造型")
    snapshot = await load_visual_snapshot(
        db,
        user_id,
        outfit_id=item.outfit_id,
        scene_id=item.scene_id,
        action_id=item.action_id,
        requirements=item.requirements,
        target_width=context.target[0],
        target_height=context.target[1],
    )
    wallpaper = context.idle_wallpaper
    if coverage and wallpaper and wallpaper.scene_id == item.scene_id and isinstance(snapshot.source, CinematicSource):
        return snapshot.model_copy(update={"source": snapshot.source.model_copy(update={"scene": wallpaper})})
    return snapshot


async def _coverage(
    db: AsyncSession, user_id: int, context: _Context, stock: list[PreparationStock]
) -> PreparationItem | None:
    scene, action_id = context.idle_scene, context.idle_action_id
    if scene is None or action_id is None:
        return None
    ready = {(row.source.outfit.path, row.source.scene.path) for row in stock if row.is_idle_loop()}
    ready_outfits = {outfit_path for outfit_path, _ in ready}
    pending = await pending_idle_work(
        db,
        user_id,
        outfit_paths=[outfit.fullbody_url for outfit in context.outfits],
        identity_id=context.identity.avatar_id,
        identity_revision=context.identity.revision,
        action_id=action_id,
        target=context.target,
    )
    scene_paths = {material.media_path for material in context.scenes}
    scene_paths.add(scene.media_path)
    pending_outfits = {outfit_path for outfit_path, scene_path in pending if scene_path in scene_paths}
    for index, outfit in enumerate(context.outfits):
        pair = (outfit.fullbody_url, scene.media_path)
        covered = (
            pair in ready or pair in pending
            if index == 0
            else outfit.fullbody_url in ready_outfits or outfit.fullbody_url in pending_outfits
        )
        if covered:
            continue
        request = PreparationRequest(
            key=f"idle-{outfit.id}",
            outfit_id=outfit.id,
            scene_id=scene.id,
            action_id=action_id,
            media_kind="video",
            requirements=_IDLE_REQUIREMENTS,
        )
        snapshot = await _snapshot(db, user_id, context, request, coverage=True)
        request_id = "stage-idle:" + _digest(_material_basis(snapshot))
        if await requested_job_id(db, user_id, request_id) is None:
            return PreparationItem(request=request, snapshot=snapshot, request_id=request_id)
    return None


async def _decide(
    user_id: int, context: _Context, stock: list[PreparationStock], previous: PreparationDecision | None
) -> PreparationDecision | None:
    if not context.scenes or not context.actions:
        return None
    config = await load_user_llm_config(user_id, AiTaskKey.proactive)
    if not config.is_configured:
        return None
    async with SESSION_LOCAL() as db:
        work = await recent_preparation_work(db, user_id, outfit_ids=[outfit.id for outfit in context.outfits])
    payload = context.data
    instructions = resolve_prompt_text(_INSTRUCTIONS, context.language)
    schema = PreparationChoice.model_json_schema()
    upcoming_scene_ids = {row.get("scene_id") for row in context.upcoming}
    upcoming_action_ids = {row.get("action_id") for row in context.upcoming}
    scenes = sorted(
        context.scenes,
        key=lambda scene: (
            scene.title.strip().casefold() != context.scene_title.strip().casefold(),
            str(scene.id) not in upcoming_scene_ids,
        ),
    )
    actions = sorted(context.actions, key=lambda action: str(action.id) not in upcoming_action_ids)
    stock.sort(key=lambda row: row.source.scene.title.strip().casefold() != context.scene_title.strip().casefold())
    groups = {
        "outfits": [
            {"id": str(outfit.id), "name": outfit.name, "description": (outfit.description or "")[:350]}
            for outfit in context.outfits
        ],
        "scenes": [row.prompt_data() for row in scenes],
        "actions": [row.prompt_data() for row in actions],
        "upcoming": [dict(row) for row in context.upcoming],
        "stock": [_stock_payload(row) for row in stock if row.kind == "video"],
        "work": work,
        "previous_plan": [
            {
                "outfit_id": str(item.request.outfit_id),
                "scene_id": str(item.request.scene_id),
                "action_id": str(item.request.action_id),
                "kind": item.request.media_kind,
                "requirements": item.request.requirements[:300],
                "submit_at": item.request.submit_at.isoformat() if item.request.submit_at else None,
            }
            for item in previous.items
            if item.job_id is None and not item.skipped and item.request.media_kind == "video"
        ]
        if previous
        else [],
    }
    selected = _fit(groups, material_budget(config.chain, instructions, payload, schema))
    if not selected["outfits"] or not selected["scenes"] or not selected["actions"]:
        return None
    outfit_ids = {row["id"] for row in selected["outfits"]}
    scene_ids = {row["id"] for row in selected["scenes"]}
    action_ids = {row["id"] for row in selected["actions"]}
    stock_choices = {(row["id"], row["version"]): row for row in selected["stock"]}

    def parse(value: JsonValue) -> PreparationChoice:
        choice = PreparationChoice.model_validate(value)
        if choice.review_at is not None and choice.review_at <= utc_now():
            raise ValueError("A review time must be in the future")
        for item in choice.items:
            if (
                str(item.outfit_id) not in outfit_ids
                or str(item.scene_id) not in scene_ids
                or str(item.action_id) not in action_ids
                or item.media_kind != "video"
            ):
                raise ValueError("Use available materials and media types")
            if isinstance(item.opening, InventoryOpening):
                opening = stock_choices.get((str(item.opening.visual_id), item.opening.version))
                if (
                    not opening
                    or opening["scene_id"] != str(item.scene_id)
                    or opening["outfit_id"] != str(item.outfit_id)
                    or not opening["sleep_opening"]
                ):
                    raise ValueError("The opening must be a supplied sleep version with the same setting and outfit")
        if any(str(identifier) not in {key[0] for key in stock_choices} for identifier in choice.reuse_visual_ids):
            raise ValueError("Reuse a version supplied in stock")
        return choice

    async def before_call() -> None:
        require_new_generation_call(user_id)

    choice = await call_llm_json(
        config,
        instructions,
        {**payload, **selected},
        schema=schema,
        schema_name="visual_stage_preparation",
        parse_output=parse,
        repair_prompt=(
            "Correct only structure. Preserve the decision to create or reuse, item keys, materials, "
            "requirements, prerequisites, and all planned times."
        ),
        before_call=before_call,
    )
    items: list[PreparationItem] = []
    async with user_asset_lock(user_id), SESSION_LOCAL() as db:
        for request in choice.items:
            snapshot = await _snapshot(db, user_id, context, request)
            items.append(PreparationItem(request=request, snapshot=snapshot))
    return PreparationDecision(
        id=uuid4().hex,
        reason=choice.reason,
        reuse_visual_ids=choice.reuse_visual_ids,
        items=items,
        review_at=choice.review_at,
    )


def _material_basis(snapshot: VisualSnapshot) -> tuple:
    source = snapshot.source
    if not isinstance(source, CinematicSource):
        raise ValueError("A complete-scene preparation must freeze its environment")
    return (
        source.identity.model_dump(mode="json"),
        source.identity_hash,
        source.portrait_hash,
        source.identity_reference_role,
        source.outfit.content_hash,
        source.scene.content_hash,
        source.action.media_basis(),
        snapshot.target_width,
        snapshot.target_height,
    )


async def _job_for_item(user_id: int, plan: PreparationDecision, item: PreparationItem) -> PreparationJob | None:
    async with SESSION_LOCAL() as db:
        job_id = item.job_id or await requested_job_id(db, user_id, _request_id(plan, item))
        return await preparation_job(db, user_id, job_id) if job_id is not None else None


def _request_id(plan: PreparationDecision, item: PreparationItem) -> str:
    return item.request_id or f"stage-preparation:{plan.id}:{item.request.key}"


def _same_requirements(first: str, second: str) -> bool:
    return first.split() == second.split()


async def _variant_request(
    db: AsyncSession, user_id: int, snapshot: VisualSnapshot, item: PreparationItem
) -> tuple[str | None, bool]:
    source = snapshot.source
    if not isinstance(source, CinematicSource):
        raise ComboAssemblyError("备片需要整景影像")
    basis = _digest((_material_basis(snapshot), source.opening_frame.content_hash if source.opening_frame else None))
    fingerprint = visual_snapshot_hash(snapshot)
    available = None
    waiting = False
    for slot in range(_VARIANT_SLOTS):
        request_id = f"stage-variant:{basis}:{slot}"
        binding = await job_request_binding(db, user_id, request_id)
        if binding is None:
            available = available or request_id
            continue
        job = await preparation_job(db, user_id, binding.job_id)
        if job is None:
            continue
        if binding.fingerprint == fingerprint or (
            job.requirements is not None and _same_requirements(job.requirements, source.requirements)
        ):
            item.job_id = job.id
            return None, False
        if job.state in {"queued", "running", "paused", "unknown"}:
            waiting = True
    return (None if waiting else available), waiting


async def _opening(
    user_id: int, context: _Context, plan: PreparationDecision, item: PreparationItem
) -> tuple[ActorOpeningFrame | None, bool]:
    reference = item.request.opening
    if reference is None:
        return None, False
    if isinstance(reference, PlannedOpening):
        dependency = next(candidate for candidate in plan.items if candidate.request.key == reference.item)
        reused = dependency.reused_opening
        if reused is None:
            job = await _job_for_item(user_id, plan, dependency)
            if job is None or job.state in {"queued", "running", "paused", "unknown"}:
                return None, not dependency.skipped
            if job.state != "succeeded" or job.result_visual_id is None:
                return None, False
            async with SESSION_LOCAL() as db:
                version = await preparation_result_version(db, user_id, job.id)
            if version is None:
                return None, False
            reused = InventoryOpening(kind="inventory", visual_id=job.result_visual_id, version=version)
        async with SESSION_LOCAL() as db:
            rows = await _stock(db, user_id, context, opening=reused)
    else:
        async with SESSION_LOCAL() as db:
            rows = await _stock(db, user_id, context, opening=reference)
    frozen = item.snapshot.source
    if not isinstance(frozen, CinematicSource):
        raise ValueError("A wake-up must have a frozen environment")
    for row in rows:
        if (
            row.source.scene.content_hash == frozen.scene.content_hash
            and row.source.outfit.content_hash == frozen.outfit.content_hash
            and (opening := row.first_frame())
            and existing_asset(opening.path)
        ):
            return opening, False
    return None, False


async def _submit(
    user_id: int, context: _Context, saved: SavedPreparation, item: PreparationItem
) -> Literal["done", "waiting", "unavailable", "stale", "changed"]:
    plan = saved.decision
    if job := await _job_for_item(user_id, plan, item):
        item.job_id = job.id
        return "done"
    if item.request.media_kind != "video":
        item.skipped = True
        return "done"
    opening, waiting = await _opening(user_id, context, plan, item)
    if waiting:
        return "waiting"
    if item.request.opening is not None and opening is None:
        item.skipped = True
        return "done"

    async def verify_admission(db: AsyncSession, job_id: int) -> None:
        refreshed = await _context(db, user_id)
        if refreshed is None or refreshed.basis != context.basis:
            raise _PreparationChanged
        # 持锁直至工作项提交，已开始等待的上下文写入只能排在此次受理之后。
        if not await lock_current_preparation(db, user_id, saved) or await active_preparation_job(
            db, user_id, exclude_job_id=job_id
        ):
            raise _PreparationChanged

    try:
        async with user_asset_lock(user_id), SESSION_LOCAL() as db:
            current = await _snapshot(db, user_id, context, item.request, coverage=item.request_id is not None)
            if _material_basis(current) != _material_basis(item.snapshot):
                item.skipped = True
                return "stale"
            source = item.snapshot.source
            if not isinstance(source, CinematicSource):
                raise ValueError("A complete-scene preparation must have a frozen environment")
            if "waking" in source.action.semantic_tags and opening is None:
                item.skipped = True
                return "done"
            if opening:
                source = source.model_copy(update={"opening_frame": opening})
            stock = await _stock(db, user_id, context)
            preferred_opening = None
            matching_videos = 0
            for row in stock:
                if (
                    row.source.outfit.content_hash != source.outfit.content_hash
                    or row.source.scene.content_hash != source.scene.content_hash
                ):
                    continue
                if item.request_id is not None and row.is_idle_loop():
                    item.skipped = True
                    return "done"
                if row.source.action.media_basis() != source.action.media_basis():
                    continue
                if row.kind == "image":
                    if preferred_opening is None and not opening:
                        preferred_opening = row.file
                    continue
                if row.source.opening_frame != source.opening_frame:
                    continue
                matching_videos += 1
                if _same_requirements(row.source.requirements, source.requirements):
                    if row.first_frame() is not None:
                        item.reused_opening = InventoryOpening(
                            kind="inventory", visual_id=row.visual_id, version=row.version
                        )
                    item.skipped = True
                    return "done"
            snapshot = item.snapshot.model_copy(update={"source": source})
            request_id = item.request_id
            if request_id is None:
                if matching_videos >= _VARIANT_SLOTS:
                    item.skipped = True
                    return "done"
                request_id, waiting = await _variant_request(db, user_id, snapshot, item)
                if waiting:
                    return "waiting"
                if request_id is None:
                    item.skipped = item.job_id is None
                    return "done"
            await db.commit()
            job = await create_visual_job(
                user_id,
                snapshot=snapshot,
                target_kind="video",
                source="stage_preparation",
                request_id=request_id,
                verify_admission=verify_admission,
                preferred_opening=preferred_opening,
            )
            item.job_id = job.id
    except _PreparationChanged:
        return "changed"
    except VisualCapabilityError:
        return "unavailable"
    except ComboAssemblyError:
        item.skipped = True
        return "stale"
    return "done"


async def _store(user_id: int, prior: SavedPreparation | None, value: SavedPreparation) -> bool:
    async with SESSION_LOCAL() as db:
        saved = await save_preparation(db, user_id, value, expected_revision=prior.revision if prior else None)
        await db.commit()
    return saved


async def _run(user_id: int) -> None:
    begin_local_scope()
    async with user_request_scope(user_id) as acquired:
        if acquired:
            with library_work(None):
                await _reconcile(user_id)


async def _reconcile(user_id: int) -> None:
    async with SESSION_LOCAL() as db:
        if (job_id := await queue_waiting_preparation(db, user_id)) is not None:
            await db.commit()
            schedule_visual_job(user_id, job_id)
            return
        saved = await saved_preparation(db, user_id)
        input_revision = await preparation_input_revision(db, user_id)
        context = await _context(db, user_id)
    if context is None:
        return
    now = utc_now()
    same_context = saved is not None and saved.basis == context.basis
    if same_context and saved and saved.input_revision == input_revision and saved.due_at and saved.due_at > now:
        return

    decision = (
        saved.decision
        if saved is not None and same_context
        else PreparationDecision(id=uuid4().hex, reason="", planned=False)
    )
    revision = saved.revision + 1 if saved else 1
    next_check = now + _INVENTORY_RECHECK
    async with SESSION_LOCAL() as db:
        active = await active_preparation_job(db, user_id)
        providers = not active and await _video_capability(db, user_id)
        stock = await _stock(db, user_id, context) if providers else []
        coverage = await _coverage(db, user_id, context, stock) if providers else None
    current = SavedPreparation(revision, input_revision, context.basis, decision, now)
    if not providers:
        await _store(user_id, saved, replace(current, due_at=now + _JOB_POLL if active else next_check))
        return
    if coverage is not None:
        decision.coverage = coverage
        if not await _store(user_id, saved, current):
            return
        status = await _submit(user_id, context, current, coverage)
        if status == "changed":
            schedule_stage_preparation(user_id)
            return
        due_at = next_check if status == "unavailable" else now + _JOB_POLL
        await _store(user_id, current, replace(current, revision=revision + 1, due_at=due_at))
        return
    decision.coverage = None

    review_due = decision.review_at is not None and decision.review_at <= now
    if not decision.planned or review_due:
        try:
            choice = await _decide(user_id, context, stock, decision)
        except (LLMRuntimeError, ComboAssemblyError):
            logger.warning("Complete-scene preparation decision unavailable", extra={"user_id": user_id}, exc_info=True)
            choice = None
        if choice is None:
            await _store(user_id, saved, replace(current, due_at=next_check))
            return
        async with SESSION_LOCAL() as db:
            refreshed = await _context(db, user_id)
        if refreshed is None or refreshed.basis != context.basis:
            schedule_stage_preparation(user_id)
            return
        decision = choice
        current = replace(current, decision=decision)
    if not await _store(user_id, saved, current):
        return

    deadlines = [next_check]
    if decision.review_at is not None:
        deadlines.append(decision.review_at)
    submitted = False
    for item in decision.items:
        if item.job_id is not None or item.skipped:
            continue
        submit_at = item.request.submit_at
        if submit_at is not None and submit_at > now:
            deadlines.append(submit_at)
            continue
        if submitted:
            deadlines.append(now + _JOB_POLL)
            continue
        status = await _submit(user_id, context, current, item)
        if status == "changed":
            schedule_stage_preparation(user_id)
            return
        if status == "waiting":
            deadlines.append(now + _JOB_POLL)
        elif status == "unavailable":
            continue
        elif status == "stale":
            decision.review_at = now
            deadlines.append(now + _JOB_POLL)
        else:
            submitted = item.job_id is not None
            if submitted:
                deadlines.append(now + _JOB_POLL)
    await _store(
        user_id,
        current,
        replace(current, revision=revision + 1, due_at=min(deadlines)),
    )


async def _video_capability(db: AsyncSession, user_id: int) -> bool:
    if not await resolve_provider_chain(db, user_id, "video_gen", task=AiTaskKey.visuals):
        return False
    images = await resolve_image_gen_chain(db, user_id, task=AiTaskKey.visuals, has_reference=True)
    return bool(images.providers and await resolve_vision_chain(db, user_id, task=AiTaskKey.visuals))


def schedule_stage_preparation(user_id: int) -> None:
    if not _STOPPING:
        _TASKS.schedule(user_id, lambda: _run(user_id), name=f"visuals.stage_preparation.{user_id}", user_id=user_id)


async def queue_stage_preparation(user_id: int) -> None:
    schedule_stage_preparation(user_id)


async def start_stage_preparation() -> None:
    global _STOPPING
    _STOPPING = False


async def stop_stage_preparation() -> None:
    global _STOPPING
    _STOPPING = True
    await _TASKS.drain()
