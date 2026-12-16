"""按已保存的伙伴决定准备完整影像。"""

import hashlib
import json
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from itertools import zip_longest
from typing import Literal
from uuid import uuid4

from features.accounts.queries import user_is_active
from features.action_library.queries import (
    ActionPlanningMaterial,
    action_by_preset_key,
    approved_action_planning_materials,
)
from features.appearance.identity import load_identity_reference
from features.appearance.queries import available_outfit_snapshots
from features.appearance.query_contracts import OutfitSnapshot
from features.companion.persona_service import onboarded_user_ids
from features.companion.planning_queries import planning_persona
from features.companion.rhythm import read_rhythm, rhythm_prompt_context
from features.configuration.settings.values import get_user_setting
from features.jobs.service import job_request_binding, requested_job_id
from features.life.queries import (
    active_pursuit_title,
    empty_state_view,
    get_life_state_view,
    shared_activity_topics,
    upcoming_shared_visual_context,
)
from features.media.identity_contracts import VisualIdentitySnapshot
from features.media.visual_semantics import DayPhase
from features.scenes.queries import ScenePlanningMaterial, ready_scene_planning_materials
from features.visuals.eligibility import existing_asset
from features.visuals.generation import cinematic_image_block_reason
from features.visuals.outfit_transition import advance_stage_routine
from features.visuals.queries import creation_preferences, presentation_markers, read_current_outfit_reference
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
    PreparationBrief,
    PreparationChoice,
    PreparationDecision,
    PreparationItem,
    PreparationJob,
    PreparationRequest,
    PreparationStock,
    SavedPreparation,
    ScheduledMoment,
    active_preparation_job,
    lock_current_preparation,
    preparation_base_scene,
    preparation_blocked,
    preparation_input_revision,
    preparation_job,
    preparation_result,
    preparation_stock,
    queue_waiting_preparation,
    recent_preparation_work,
    save_preparation,
    saved_preparation,
)
from features.visuals.stage_selection import project_stage_intent, stage_day_phase
from infrastructure.ai.error_classifier import FailoverReason, LLMRuntimeError
from infrastructure.ai.llm_client import resolve_provider_chain
from infrastructure.ai.prompt_engineer import LlmJsonValidationError, call_llm_json
from infrastructure.ai.response_validation import IncompleteLlmResponseError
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
from runtime.events.emit import emit_ws_event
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
    "呈现角色清醒时安静、自然的日常陪伴，适合长时间循环。选择舒适、有可靠支撑的姿态，"
    "全程保持头部朝向、视线落点、重心和持物接触稳定。用一处符合身体结构的可辨微动表现生命感，"
    "例如呼吸带来胸口或衣料轻微起伏。固定机位、构图和光线，首尾以连续的姿态和节奏接上。"
)

_HORIZON = timedelta(hours=4)
_PREPARE_AHEAD = timedelta(minutes=30)
_INSTRUCTIONS = {
    "zh": """以 character 的身份想想，到了 starts_at，你想把接下来这段时间花在哪里、做什么？先看作息、明确的当前活动和已确认安排。空闲时间由你自己支配。结合性格、背景里的爱好、职业、可用的地点与物品，选几段有联系的日常。earlier_moments 是上一轮的打算。已经反复工作和休息时，优先转向自己在工作之外的兴趣。让人从手上的事、身边的物品和在房间里的位置看出变化。

资料只提供背景。shared_topics 是过去自己公开过的日常标题，current.pursuit 是公开的事项主题。过去的话题可以自然结束。虚拟画面不代表真实成果、用户参与或已发生的事。reason 用一句话说想做什么、为什么适合此刻，不虚构他人、习惯或约定。

stock 按穿着分组成片。有能表现这件事的成片就直接用，优先选能在原地短暂歇息再继续的组合。可以在开头换装，之后只在转向另一件需要不同穿着的事情时再换。相连的活动和休息保持同一身，中间小歇会优先用本轮选过的同场景、同动作且穿着相符的版本。
moments 从 starts_at 开始，最晚到 horizon，最多 12 段。画面不够就提前结束，之后会再安排。local_time 是现在，睡眠中提前准备起床后的日常。每段用 duration_minutes 填停留分钟数，取 5 至 45 的整数。长活动可以在短暂休息或换一个阶段后继续。安睡和起身按实际作息单独播放。没有合适活动可留空。
• visual_id 填 stock 中 clips 的 id。库存为空时每段 visual_id 都填 null。references 只作画面参考。day_phase 为空可跨时段，否则对照 daylight 安排。
• 想用本轮新的日常视频时，item 填它在 items 中的序号，第一项为 1，第二项为 2。此时 visual_id 选制作期间愿意先做的事。没有指定时优先用同场景同穿着下该动作的成片，其次沿用本轮选过的相符活动或安静画面。
• on_screen 是实际显示的作品，standby 是用户选的待机画面。只在希望回到原穿着和待机画面时同时留空 visual_id 和 item，留意光线。""",
    "en": """As character, decide how and where you would like to spend the time starting at starts_at. Honor your routine, current activity and confirmed plans. Free time is your own. Choose a few connected activities using your personality, interests in your background, occupation and available spaces and objects. earlier_moments are prior plans. After several cycles of work and breaks, favor a personal interest outside work. Let the actions, props and positions in the room show the change.

Treat inputs as context. shared_topics are titles of past days you shared and current.pursuit is a public goal. Earlier topics can come to a close. Virtual scenes imply no real results, shared history or user participation. Give one sentence in reason about why the choice fits this moment without inventing people, habits or appointments.

Use clips in stock grouped by outfit when they show the activity. Prefer a compatible group that lets you pause and resume in one place. You may change at the beginning and again if a different activity calls for different clothes. Keep one outfit through connected activities. During a break between repeats of an activity, the player favors a version you picked with the same scene and action that keeps the outfit.
List up to 12 consecutive moments starting at starts_at and ending by horizon. Stop early if suitable clips run out. You can make another plan later. local_time is now. During sleep, prepare the day after waking. Use an integer duration_minutes from 5 to 45 for each. For longer activities return after a natural break or another phase. Sleep and waking follow the actual routine separately. Leave moments empty if nothing fits.
• Use an id from the clips in stock as visual_id. When stock is empty set every visual_id to null. Use references for context only. Respect daylight unless day_phase is null.
• For a new routine video set item to its position in items, 1 for the first or 2 for the second. Use visual_id for a stock alternative while it is pending. When omitted, the system looks for the requested action in the same setting and outfit, then a compatible activity or quiet shot chosen in this plan.
• on_screen marks the displayed work. Set both visual_id and item to null only to restore the original outfit and standby scene. Consider its lighting.""",
}
_PRODUCTION = {
    "zh": """items 选零到两项需要提前制作的视频。优先补接下来缺少合适成片的时段和库存表达不了的持续活动。避免只为细微姿势或穿着的差异重复制作。work 中 queued、running 正在处理，waiting_conditions 等待条件变化，paused_by_user 尊重暂停，未决任务不能当作库存。
换一件衣服就能使用已有画面时无需重拍。新作优先表现不同的事情或同一件事的另一阶段。每项用给出的 outfit_id、scene_id 和 action_id，activity_type 填新片的目标活动。按给出的顺序尽早开工，给排队、生成和检查留出时间。每项 requirements 只用一两句短话写出时段、位置、一个看得懂的动作和必要物品。外观、陈设、构图与具体表演交给参考图和后续制作。
moments 只安排 routine 类型的日常动作。选择能在 duration_seconds 秒内持续重复的一个阶段，保留必要操作和停顿，物品和姿态自然接回开头。sleep 和 wake 只用于作息衔接，留在 items 里。wake 从 sleep_openings 中选一对 outfit_id 和 scene_id 原样填写，或沿用本轮前一项 sleep 的这两个值。沿用睡姿和穿着，只描述在片长内起身的动作。清醒后的换装另行安排。""",
    "en": """Use items for zero, one or two videos to be prepared as early as possible in the order given. Prioritize upcoming times of day and sustained activities missing from stock. Avoid duplicates differing only by clothes or pose. In work, queued and running are pending, waiting_conditions needs changed conditions, paused_by_user must stay paused. Unresolved work is unavailable.
Use an existing scene in another outfit when it fits. Choose a different activity or a different stage of one for new work. Choose supplied outfit_id, scene_id and action_id. Set activity_type to the intended activity of the new clip. Allow time for waiting, production and review. In one or two short sentences give the time of day, place, one legible activity and essential props in requirements. Leave appearance, furnishings, framing and performance details to the references and production.
Only use routine actions in moments. Choose one phase that can recur within duration_seconds, with necessary actions and pauses. Pose and props must reconnect naturally. Keep sleep and wake in items for the actual routine. For wake copy one exact pair of outfit_id and scene_id from sleep_openings or the preceding sleep item. Keep the sleeping pose and clothes as the starting point. Describe only how to get up within the clip. Plan any change of clothes for later.""",
}
_STOCK_ONLY = {
    "zh": "本次只安排库存。在 stock 中选择一组适合此刻做事和休息的穿着。全部 visual_id 从这一组的 clips 中选，可以再次使用。items 填空数组，每段 item 填 null。",
    "en": "Use stock only. Choose one outfit group suited to the current activity and breaks. Use only visual_id values from its clips, repeating them when appropriate. Return an empty items list and set item to null in each moment.",
}


@dataclass(frozen=True, slots=True)
class _Context:
    basis: str
    starts_at: datetime
    horizon: datetime
    awake_until: datetime | None
    timezone: str | None
    phase: DayPhase
    asleep: bool
    identity: VisualIdentitySnapshot
    outfits: list[OutfitSnapshot]
    target: tuple[int, int]
    language: str
    scene_title: str
    upcoming: list[dict[str, str]]
    scenes: list[ScenePlanningMaterial]
    idle_scene: ScenePlanningMaterial | None
    idle_action_id: int | None
    actions: list[ActionPlanningMaterial]
    default_visual_id: int | None
    data: dict[str, JsonValue]


class _PreparationChanged(RuntimeError):
    pass


def _digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


async def _available_outfits(db: AsyncSession, user_id: int, current_id: int | None) -> list[OutfitSnapshot]:
    outfits = await available_outfit_snapshots(db, user_id)
    return sorted(outfits, key=lambda outfit: (outfit.id != current_id, not outfit.is_initial, outfit.id))


def _find_scene(scenes: list[ScenePlanningMaterial], reference: SceneMediaRef | None) -> ScenePlanningMaterial | None:
    if reference is None:
        return None
    return next(
        (scene for scene in scenes if scene.id == reference.scene_id and scene.media_path == reference.path), None
    )


def _planning_window(
    starts_at: datetime, awake_until: datetime | None, timezone: str | None
) -> tuple[datetime, DayPhase]:
    # 每次只选光线匹配的成片，换时段时从交界处续排。
    phase, boundary = stage_day_phase(starts_at, timezone)
    end = min(t for t in (starts_at + _HORIZON, awake_until, boundary) if t and t > starts_at)
    return end, phase


async def _context(db: AsyncSession, user_id: int) -> _Context | None:
    if not await user_is_active(db, user_id) or user_id not in await onboarded_user_ids(db, (user_id,)):
        return None
    prefs = await creation_preferences(db, user_id)
    life = await get_life_state_view(db, user_id) or empty_state_view(user_id)
    intent = project_stage_intent(life, await active_pursuit_title(db, user_id, life.active_pursuit_id))
    adopted = await read_current_outfit_reference(db, user_id)
    avatar = await load_identity_reference(db, user_id)
    outfits = await _available_outfits(db, user_id, adopted.material_id if adopted else None)
    persona = await planning_persona(db, user_id)
    if avatar is None or not outfits or persona is None:
        return None
    now = utc_now()
    rhythm = await read_rhythm(db, user_id, now=now)
    # 夜里直接为下一段清醒时间备片。正常起床时沿用已排好的日常。
    starts_at = rhythm.next_change_at if rhythm.state == "asleep" and rhythm.next_change_at else now
    awake = await read_rhythm(db, user_id, now=starts_at) if starts_at != now else rhythm
    horizon, phase = _planning_window(starts_at, awake.next_change_at, rhythm.timezone)
    routine = await rhythm_prompt_context(db, user_id)
    upcoming = await upcoming_shared_visual_context(db, user_id, now)
    language = await get_user_setting(db, user_id, "language")
    scenes = [row for row in await ready_scene_planning_materials(db, user_id) if existing_asset(row.media_path)]
    actions = await approved_action_planning_materials(db, user_id)
    idle = await action_by_preset_key(db, user_id, "idle")
    idle_action_id = idle.id if idle and idle.status == "approved" else None
    named = [scene for scene in scenes if scene.title.strip().casefold() == intent.scene_title.strip().casefold()]
    base = await preparation_base_scene(db, user_id) if scenes else None
    idle_scene = (named[0] if len(named) == 1 else None) or _find_scene(scenes, base) or (scenes[0] if scenes else None)
    target = (prefs.target_width, prefs.target_height) if prefs.target_width and prefs.target_height else DEFAULT_TARGET
    data = {
        "character": {
            key: value[:350]
            for key, value in persona.definition.items()
            if key in {"name", "biological_type", "personality", "occupation", "background"}
        },
        "current": {
            "pursuit": intent.focus[:120],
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
            "identity": avatar.identity.model_dump(mode="json"),
            "outfits": sorted((str(outfit.id), outfit.fullbody_url) for outfit in outfits),
            "idle_scene_id": data["idle_scene_id"],
            "scenes": [(scene.prompt_data(), scene.media_path) for scene in scenes],
            "actions": [(action.id, action.updated_at.isoformat()) for action in actions],
            "target": target,
            "rhythm_transition": format_local_iso(awake.next_change_at, rhythm.timezone),
        }
    )
    return _Context(
        basis,
        starts_at,
        horizon,
        awake.next_change_at,
        rhythm.timezone,
        phase,
        rhythm.state == "asleep",
        avatar.identity,
        outfits,
        target,
        language if isinstance(language, str) else "",
        intent.scene_title,
        upcoming,
        scenes,
        idle_scene,
        idle_action_id,
        actions,
        prefs.default_visual_id,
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
        outfits=[(outfit.id, outfit.fullbody_url) for outfit in context.outfits],
        identity_id=context.identity.avatar_id,
        identity_revision=context.identity.revision,
        target=context.target,
        versions=[(opening.visual_id, opening.version)] if opening else None,
    )
    current_paths = {(scene.id, scene.media_path) for scene in context.scenes}
    return [
        row
        for row in rows
        if (row.source.scene.scene_id, row.source.scene.path) in current_paths and existing_asset(row.source.scene.path)
    ]


def _stock_payload(row: PreparationStock, context: _Context, displayed: int | None) -> dict[str, JsonValue]:
    source = row.source
    actual = source.media_semantics
    return {
        "id": str(row.visual_id)
        if row.routine_loop() and actual and (not actual.day_phase or actual.day_phase == context.phase)
        else None,
        "outfit_id": str(source.outfit.material_id),
        "media_kind": row.kind,
        "scene_id": str(source.scene.scene_id),
        "scene": source.scene.title[:80],
        "action": source.action.name[:80],
        "activity": actual.activity_type if actual else None,
        "day_phase": actual.day_phase if actual else None,
        "description": row.description[:160],
        "sleep_opening": row.first_frame() is not None,
        "on_screen": row.visual_id == displayed,
        "standby": row.visual_id == context.default_visual_id,
    }


def _fit(groups: dict[str, list[dict[str, JsonValue]]], budget: int) -> dict[str, list[dict[str, JsonValue]]]:
    selected: dict[str, list[dict[str, JsonValue]]] = {key: [] for key in groups}
    budget -= json_tokens(selected)
    for batch in zip_longest(*groups.values()):
        for key, row in zip(groups, batch, strict=True):
            if row is None:
                continue
            cost = json_tokens(row) + 2
            if key == "stock":
                # 可用片号还会出现在结构化输出的枚举中。
                cost += json_tokens(row["id"]) + 6
            if cost <= budget:
                selected[key].append(row)
                budget -= cost
    return selected


async def _snapshot(db: AsyncSession, user_id: int, context: _Context, item: PreparationRequest) -> VisualSnapshot:
    if item.outfit_id is None:
        raise ComboAssemblyError("影像准备缺少造型")
    return await load_visual_snapshot(
        db,
        user_id,
        outfit_id=item.outfit_id,
        scene_id=item.scene_id,
        action_id=item.action_id,
        requirements=item.requirements,
        target_width=context.target[0],
        target_height=context.target[1],
    )


async def _coverage(
    db: AsyncSession, user_id: int, context: _Context, stock: list[PreparationStock]
) -> PreparationItem | None:
    scene, action_id = context.idle_scene, context.idle_action_id
    if scene is None or action_id is None:
        return None
    # 仅冷启动缺少可持续的公开画面时准备一段。衣柜扩充本身不产生待机片任务。
    if any(row.routine_loop() for row in stock):
        return None
    outfit = context.outfits[0]
    request = PreparationRequest(
        key=f"idle-{outfit.id}",
        outfit_id=outfit.id,
        scene_id=scene.id,
        action_id=action_id,
        media_kind="video",
        requirements=_IDLE_REQUIREMENTS,
    )
    snapshot = await _snapshot(db, user_id, context, request)
    request_id = f"stage-idle:{_digest(_material_basis(snapshot))}:{outfit.id}"
    if await requested_job_id(db, user_id, request_id) is None and not await preparation_blocked(db, user_id, snapshot):
        return PreparationItem(request=request, snapshot=snapshot, request_id=request_id)
    return None


def _action_use(action: ActionPlanningMaterial) -> Literal["routine", "sleep", "wake"] | None:
    if action.clip_kind == "loop":
        if "sleeping" in action.semantic_tags:
            return "sleep"
        if "periodic" in action.allowed_triggers:
            return "routine"
    elif "waking" in action.semantic_tags:
        return "wake"
    return None


async def _planning_materials(
    user_id: int,
    context: _Context,
    stock: list[PreparationStock],
    previous: PreparationDecision | None,
    *,
    can_create: bool,
    budget: int,
) -> tuple[dict[str, list[dict[str, JsonValue]]], list[PreparationStock]]:
    work = []
    async with SESSION_LOCAL() as db:
        topics = await shared_activity_topics(db, user_id)
        if can_create:
            work = await recent_preparation_work(db, user_id, outfit_ids=[outfit.id for outfit in context.outfits])
    displayed = (await presentation_markers(user_id)).current_visual_id
    upcoming_scene_ids = {row.get("scene_id") for row in context.upcoming}
    upcoming_action_ids = {row.get("action_id") for row in context.upcoming}
    scenes = sorted(
        context.scenes,
        key=lambda scene: (
            scene.title.strip().casefold() != context.scene_title.strip().casefold(),
            str(scene.id) not in upcoming_scene_ids,
        ),
    )
    actions = (
        sorted(context.actions, key=lambda action: str(action.id) not in upcoming_action_ids) if can_create else []
    )
    ranked = sorted(
        stock,
        key=lambda row: (
            row.visual_id != displayed,
            row.visual_id != context.default_visual_id,
            row.source.scene.title.strip().casefold() != context.scene_title.strip().casefold(),
            not row.routine_loop(),
            row.source.outfit.material_id,
        ),
    )
    have_sleep = any(row.routine_loop(asleep_at="night") and row.first_frame() for row in ranked)
    # 已有可接续的安睡片时不为每套穿着重做。起身只在准备睡眠或实际睡眠中补齐。
    need_sleep = not have_sleep and (context.phase == "night" or context.asleep)
    inventory = [
        _stock_payload(row, context, displayed)
        for row in ranked
        if row.kind == "video" or row.visual_id in (context.default_visual_id, displayed)
    ]
    descriptions = {(row.visual_id, row.version): row.description for row in ranked}
    intentions = {item.request.key: item.request.requirements for item in previous.items} if previous else {}
    available_actions = [
        {**row.prompt_data(), "use": use, "duration_seconds": row.duration_seconds}
        for row in actions
        if (use := _action_use(row))
        and (use == "routine" or (use == "sleep" and need_sleep) or (use == "wake" and (need_sleep or context.asleep)))
    ]
    action_ids = {row["id"] for row in available_actions}
    groups = {
        "outfits": [
            {"id": str(outfit.id), "name": outfit.name, "description": (outfit.description or "")[:140]}
            for outfit in context.outfits
        ],
        "scenes": [row.prompt_data() for row in scenes],
        "actions": available_actions,
        "upcoming": [dict(row) for row in context.upcoming],
        "shared_topics": [dict(row) for row in topics],
        "stock": [row for row in inventory if row["id"]],
        "sleep_openings": [row for row in inventory if can_create and context.asleep and row["sleep_opening"]],
        "references": [row for row in inventory if not row["id"] and (row["standby"] or row["on_screen"])],
        "work": [row for row in work if row["action_id"] in action_ids],
        "earlier_moments": [
            {
                "from": format_local_iso(moment.starts_at, context.timezone),
                "activity": moment.activity_type,
                "plan": (
                    intentions.get(moment.item, "")
                    if moment.item
                    else descriptions.get((moment.visual_id, moment.version), "")
                )[:120],
            }
            for moment in previous.moments
            if moment.starts_at < context.starts_at
        ][-4:]
        if previous
        else [],
        "previous_plan": [
            {
                "outfit_id": str(item.request.outfit_id),
                "scene_id": str(item.request.scene_id),
                "action_id": str(item.request.action_id),
                "requirements": item.request.requirements[:220],
            }
            for item in previous.items
            if can_create and item.job_id is None and not item.skipped and item.request.media_kind == "video"
        ]
        if previous
        else [],
    }
    return _fit(groups, budget), ranked


async def _decide(
    user_id: int,
    context: _Context,
    stock: list[PreparationStock],
    previous: PreparationDecision | None,
    *,
    can_create: bool,
) -> PreparationDecision | None:
    if not context.scenes or (not context.actions and not stock):
        return None
    config = await load_user_llm_config(user_id, AiTaskKey.proactive)
    if not config.is_configured:
        return None
    payload = {
        **context.data,
        "starts_at": format_local_iso(context.starts_at, context.timezone),
        "horizon": format_local_iso(context.horizon, context.timezone),
        "daylight": context.phase,
        "can_create": can_create,
    }
    instructions = (
        resolve_prompt_text(_INSTRUCTIONS, context.language)
        + "\n\n"
        + resolve_prompt_text(_PRODUCTION if can_create else _STOCK_ONLY, context.language)
        + "\n"
        + resolve_prompt_text(
            {
                "zh": "只返回含 reason、items、moments 的 JSON 对象，安排由系统执行，无需调用工具。",
                "en": "Return a single JSON object with reason, items and moments. The system carries out this plan. Do not call tools.",
            },
            context.language,
        )
    )
    schema = PreparationChoice.model_json_schema()
    if not can_create:
        schema["properties"]["items"] = {"type": "array", "maxItems": 0, "items": {"type": "null"}}
        schema["$defs"] = {"PreparationMoment": schema["$defs"]["PreparationMoment"]}
        schema["$defs"]["PreparationMoment"]["properties"]["item"] = {"type": "null"}
    selected, ranked = await _planning_materials(
        user_id,
        context,
        stock,
        previous,
        can_create=can_create,
        budget=material_budget(config.chain, instructions, payload, schema),
    )
    if not selected["stock"] and (not selected["outfits"] or not selected["scenes"] or not selected["actions"]):
        return None
    outfit_ids = {row["id"] for row in selected["outfits"]}
    scene_ids = {row["id"] for row in selected["scenes"]}
    choices = {str(row["id"]): str(row["use"]) for row in selected["actions"]}
    sleep_sources = {(row["outfit_id"], row["scene_id"]) for row in selected["sleep_openings"]}
    sleep_openings = {
        (str(row.source.outfit.material_id), str(row.source.scene.scene_id)): InventoryOpening(
            kind="inventory", visual_id=row.visual_id, version=row.version
        )
        for row in reversed(ranked)
        if (str(row.source.outfit.material_id), str(row.source.scene.scene_id)) in sleep_sources and row.first_frame()
    }
    loop_ids = {row["id"] for row in selected["stock"]}
    playable = {str(row.visual_id): row for row in ranked if str(row.visual_id) in loop_ids}
    if not can_create and not playable:
        return None
    by_outfit: dict[str, list[dict[str, JsonValue]]] = {}
    for row in selected["stock"]:
        by_outfit.setdefault(str(row["outfit_id"]), []).append({k: v for k, v in row.items() if k != "outfit_id"})
    selected["stock"] = [
        {"outfit_id": outfit, "clips": clips}
        for outfit, clips in sorted(by_outfit.items(), key=lambda pair: -len({clip["activity"] for clip in pair[1]}))
    ]
    # 只允许引用本次实际送达且可用于持续日常的成片。展示时仍需按当时条件复核。
    schema["$defs"]["PreparationMoment"]["properties"]["visual_id"] = (
        {"enum": [*playable, None]} if playable else {"type": "null"}
    )

    def parse(value: JsonValue) -> tuple[PreparationChoice, list[PreparationRequest]]:
        choice = PreparationChoice.model_validate(value)
        if choice.items and not can_create:
            raise LlmJsonValidationError("creation_unavailable", fields=("items",))
        requests: list[PreparationRequest] = []
        openings: dict[tuple[str, str], InventoryOpening | PlannedOpening] = dict(sleep_openings)
        for position, item in enumerate(choice.items, 1):
            outfit, scene = str(item.outfit_id), str(item.scene_id)
            use = choices.get(str(item.action_id))
            if outfit not in outfit_ids or scene not in scene_ids or use is None:
                raise LlmJsonValidationError("unknown_material", fields=("outfit_id", "action_id", "scene_id"))
            opening = None
            if use == "wake":
                opening = openings.get((outfit, scene))
                if opening is None:
                    raise LlmJsonValidationError("wake_requires_matching_sleep", fields=("scene_id", "outfit_id"))
            elif use == "sleep":
                openings[(outfit, scene)] = PlannedOpening(kind="planned", item=str(position))
            requests.append(
                PreparationRequest(
                    **item.model_dump(exclude={"activity_type"}), key=str(position), media_kind="video", opening=opening
                )
            )
        for moment in choice.moments:
            if moment.visual_id is not None and str(moment.visual_id) not in playable:
                raise LlmJsonValidationError("use_supplied_loop", fields=("visual_id",))
        return choice, requests

    async def before_call() -> None:
        require_new_generation_call(user_id)

    choice, requests = await call_llm_json(
        config,
        instructions,
        {**payload, **selected},
        schema=schema,
        schema_name="visual_stage_preparation",
        reasoning_effort="low" if can_create else "none",
        max_output_tokens=8192,
        parse_output=parse,
        repair_prompt=(
            "Preserve valid selections, ordering and timing. Use 1-based item positions for new routine videos. "
            "Clear invalid references. For wake match the sleeping outfit and scene in sleep_openings or the "
            "previous sleep item. If there is no match, omit that request."
        ),
        before_call=before_call,
    )
    items: list[PreparationItem] = []
    if requests:
        async with user_asset_lock(user_id), SESSION_LOCAL() as db:
            for request in requests:
                snapshot = await _snapshot(db, user_id, context, request)
                items.append(PreparationItem(request=request, snapshot=snapshot))
    moments, end = _arrange_moments(
        context, choice, playable, {key for key, use in choices.items() if use == "routine"}
    )
    review_at = min(context.horizon, max(context.starts_at + _INVENTORY_RECHECK, end))
    # 在现有片段结束前给下一轮选片、排队和制作留出时间。
    if (
        moments
        and moments[-1].ends_at == end
        and end - context.starts_at >= _PREPARE_AHEAD
        and (context.awake_until is None or end < context.awake_until)
    ):
        review_at = max(context.starts_at + _INVENTORY_RECHECK, end - _PREPARE_AHEAD)
    return PreparationDecision(
        id=uuid4().hex,
        reason=choice.reason,
        moments=moments,
        items=items,
        review_at=review_at,
    )


def _waiting_clip(
    goal: PreparationBrief, playable: dict[str, PreparationStock], selected: set[int], phase: DayPhase
) -> PreparationStock | None:
    """即使制作队列繁忙，已经能演出的动作也可以按时开始。"""
    matched = quiet = None
    for row in playable.values():
        source = row.source
        actual = source.media_semantics
        if (
            source.outfit.material_id != goal.outfit_id
            or source.scene.scene_id != goal.scene_id
            or actual is None
            or actual.day_phase not in (None, phase)
        ):
            continue
        if source.action.action_id == goal.action_id and actual.activity_type == goal.activity_type:
            return row
        if row.visual_id not in selected:
            continue
        if actual.activity_type == goal.activity_type or goal.activity_type in actual.semantic_tags:
            matched = matched or row
        elif actual.activity_type == "idle":
            quiet = row
    return matched or quiet


def _match_break_outfits(moments: list[ScheduledMoment], playable: dict[str, PreparationStock]) -> None:
    """小歇后回到原活动，或连续休息时，优先沿用已有穿着能演出的同一动作。"""
    chosen = [playable[str(m.visual_id)] if m.visual_id and not m.item else None for m in moments]
    for index, pause in enumerate(moments[1:], 1):
        before = moments[index - 1]
        if pause.activity_type not in {"idle", "resting"} or before.ends_at != pause.starts_at:
            continue
        first, rest = chosen[index - 1], chosen[index]
        if not first or not rest or first.source.scene.content_hash != rest.source.scene.content_hash:
            continue
        outfit_id = first.source.outfit.material_id
        if rest.source.outfit.material_id == outfit_id:
            continue
        returning = (
            index + 1 < len(moments) and pause.ends_at == moments[index + 1].starts_at and chosen[index + 1] == first
        )
        if not returning and before.activity_type != pause.activity_type:
            continue
        # 连续休息仍要能看到不同画面，只有夹在同一段画面中间的换装才允许直接延续原画面。
        for row in chosen:
            if (
                row
                and (returning or row.visual_id != first.visual_id)
                and row.source.outfit.material_id == outfit_id
                and row.source.scene.content_hash == rest.source.scene.content_hash
                and row.source.action.media_basis() == rest.source.action.media_basis()
                and row.source.media_semantics
                and row.source.media_semantics.activity_type == pause.activity_type
            ):
                pause.visual_id, pause.version = row.visual_id, row.version
                chosen[index] = row
                break


def _arrange_moments(
    context: _Context,
    choice: PreparationChoice,
    playable: dict[str, PreparationStock],
    routine_actions: set[str],
) -> tuple[list[ScheduledMoment], datetime]:
    # 睡醒由真实作息触发，模型为其预留的时间不登记成可反复播放的活动。
    goals = {index: item for index, item in enumerate(choice.items, 1) if str(item.action_id) in routine_actions}
    selected = {m.visual_id for m in choice.moments if m.visual_id is not None}
    moments: list[ScheduledMoment] = []
    start = context.starts_at
    end = context.horizon
    for moment in choice.moments:
        end = min(start + timedelta(minutes=moment.duration_minutes), context.horizon)
        goal = goals.get(moment.item) if moment.item else None
        selected_stock = playable.get(str(moment.visual_id))
        if goal and not selected_stock:
            selected_stock = _waiting_clip(goal, playable, selected, context.phase)
        actual = selected_stock.source.media_semantics if selected_stock else None
        activity = goal.activity_type if goal else actual.activity_type if actual and not moment.item else None
        if activity:
            moments.append(
                ScheduledMoment(
                    activity_type=activity,
                    item=str(moment.item) if goal else None,
                    visual_id=selected_stock.visual_id if selected_stock else None,
                    starts_at=start,
                    ends_at=end,
                    version=selected_stock.version if selected_stock else None,
                )
            )
        if end >= context.horizon:
            break
        start = end
    _match_break_outfits(moments, playable)
    return moments, end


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
    db: AsyncSession,
    user_id: int,
    snapshot: VisualSnapshot,
    item: PreparationItem,
    usage: tuple[str, str] | None,
) -> tuple[str | None, bool]:
    source = snapshot.source
    if not isinstance(source, CinematicSource):
        raise ComboAssemblyError("备片需要整景影像")
    material = (_material_basis(snapshot), source.opening_frame.content_hash if source.opening_frame else None)
    basis = _digest((*material, usage) if usage else material)
    fingerprint = visual_snapshot_hash(snapshot)
    available = None
    waiting = False
    for slot in range(_VARIANT_SLOTS):
        request_id = f"stage-variant:{basis}:{slot}:{source.outfit.material_id}"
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
        # 暂停原因与新要求一起交给 preparation_blocked 核对。
        if job.state in {"queued", "running", "unknown"}:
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
                result = await preparation_result(db, user_id, job.id)
            if result is None:
                return None, False
            reused = InventoryOpening(kind="inventory", visual_id=result.visual_id, version=result.version)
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
            and row.source.outfit.material_id == frozen.outfit.material_id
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
            current = await _snapshot(db, user_id, context, item.request)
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
            moment = next((m for m in plan.moments if m.item == item.request.key), None)
            usage = (moment.activity_type, stage_day_phase(moment.starts_at, context.timezone)[0]) if moment else None
            for row in stock:
                if (
                    row.source.outfit.material_id != source.outfit.material_id
                    or row.source.outfit.content_hash != source.outfit.content_hash
                    or row.source.scene.content_hash != source.scene.content_hash
                ):
                    continue
                if item.request_id is not None and row.routine_loop():
                    item.skipped = True
                    return "done"
                if row.source.action.media_basis() != source.action.media_basis():
                    continue
                actual = row.source.media_semantics
                if usage and (
                    not actual
                    or actual.activity_type != usage[0]
                    or actual.day_phase not in (None, usage[1])
                    or "sleeping" in actual.semantic_tags
                ):
                    continue
                if row.kind == "image":
                    if (
                        preferred_opening is None
                        and not opening
                        and (not usage or _same_requirements(row.source.requirements, source.requirements))
                    ):
                        preferred_opening = row.file
                    continue
                if row.source.opening_frame != source.opening_frame:
                    continue
                matching_videos += 1
                # 同一环境、造型与动作在这个光线时段已有对应活动，措辞变化不需要重拍。
                if (usage and row.routine_loop()) or _same_requirements(row.source.requirements, source.requirements):
                    if moment or row.first_frame() is not None:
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
                request_id, waiting = await _variant_request(db, user_id, snapshot, item, usage)
                if waiting:
                    return "waiting"
                if request_id is None:
                    item.skipped = item.job_id is None
                    return "done"
            if await preparation_blocked(db, user_id, snapshot):
                item.skipped = True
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


async def _store(
    user_id: int, prior: SavedPreparation | None, value: SavedPreparation, *, refresh_stage: bool = False
) -> bool:
    if prior is None or value.decision.id != prior.decision.id:
        refresh_stage = bool(value.decision.moments or (prior and prior.decision.moments))
    async with SESSION_LOCAL() as db:
        saved = await save_preparation(db, user_id, value, expected_revision=prior.revision if prior else None)
        if saved and refresh_stage:
            emit_ws_event(db, user_id=user_id, event_type="companion.visual.presentation_updated", payload={})
        await db.commit()
    if saved and refresh_stage:
        await advance_stage_routine(user_id)
    return saved


async def _review(
    user_id: int, context: _Context, stock: list[PreparationStock], previous: PreparationDecision, *, can_create: bool
) -> PreparationDecision | None:
    """完整计划无有效交付时，可单独询问现有作品的播放顺序，绝不从残缺输出受理制作。"""
    try:
        return await _decide(user_id, context, stock, previous, can_create=can_create)
    except (IncompleteLlmResponseError, LLMRuntimeError) as exc:
        if (
            not can_create
            or not stock
            or (
                isinstance(exc, LLMRuntimeError)
                and exc.classified.reason not in (FailoverReason.empty_result, FailoverReason.format_error)
            )
        ):
            raise
        logger.warning("Stage decision incomplete, selecting from inventory", extra={"user_id": user_id})
        return await _decide(user_id, context, stock, previous, can_create=False)


async def _run(user_id: int) -> None:
    begin_local_scope()
    async with user_request_scope(user_id) as acquired:
        if acquired:
            with library_work(None):
                await _reconcile(user_id)


def _continue_moments(previous: PreparationDecision, following: PreparationDecision, now: datetime) -> None:
    """两轮各自从 1 编号。保留仍在播放或即将播放的片段，只接续已经受理的结果或复用版本。"""
    remaining = [m.model_copy() for m in previous.moments if m.ends_at > now]
    bindings = {}
    for item in previous.items:
        if not any(m.item == item.request.key for m in remaining) or (item.job_id is None and not item.reused_opening):
            continue
        key = bindings[item.request.key] = f"current-{len(bindings) + 1}"
        request = item.request.model_copy(update={"key": key})
        following.items.append(item.model_copy(update={"request": request, "skipped": True}))
    for moment in remaining:
        if moment.item:
            moment.item = bindings.get(moment.item)
    following.moments[:0] = remaining


async def _reconcile(user_id: int) -> None:
    async with SESSION_LOCAL() as db:
        if await queue_waiting_preparation(db, user_id) is not None:
            await db.commit()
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
    review_due = not decision.planned or (decision.review_at is not None and decision.review_at <= now)
    async with SESSION_LOCAL() as db:
        active = await active_preparation_job(db, user_id)
        providers = await _video_capability(db, user_id)
        stock = await _stock(db, user_id, context) if review_due or (providers and not active) else []
    current = SavedPreparation(revision, input_revision, context.basis, decision, now)
    # 制作排队或供应商不可用时，仍能独立安排已有成片。
    if review_due and (providers or any(row.routine_loop() for row in stock)):
        start = decision.moments[-1].ends_at if decision.moments else now
        planning = context
        if now < start and not context.asleep and (not context.awake_until or start < context.awake_until):
            horizon, phase = _planning_window(start, context.awake_until, context.timezone)
            planning = replace(context, starts_at=start, horizon=horizon, phase=phase)
        try:
            choice = await _review(user_id, planning, stock, decision, can_create=providers)
        except (IncompleteLlmResponseError, LLMRuntimeError, ComboAssemblyError):
            logger.warning("Complete-scene preparation decision unavailable", extra={"user_id": user_id}, exc_info=True)
            choice = None
        if choice is not None:
            async with SESSION_LOCAL() as db:
                refreshed = await _context(db, user_id)
            if refreshed is None or refreshed.basis != context.basis:
                schedule_stage_preparation(user_id)
                return
            if planning.starts_at != context.starts_at:
                _continue_moments(decision, choice, utc_now())
            decision = choice
            current = replace(current, decision=decision)
        else:
            decision.review_at = min(planning.horizon, utc_now() + _INVENTORY_RECHECK)
            decision.planned = True

    now = utc_now()
    next_check = now + _INVENTORY_RECHECK
    if decision.review_at is not None and decision.review_at > now:
        next_check = min(next_check, decision.review_at)
    # 有即将开工的日常活动就先做它，冷启动的通用待机不占用同一个制作名额。
    scheduled = {moment.item for moment in decision.moments if moment.item and moment.ends_at > now}
    ready_to_make = any(
        item.request.key in scheduled
        and item.job_id is None
        and not item.skipped
        and (item.request.submit_at is None or item.request.submit_at <= now)
        for item in decision.items
    )
    coverage = None
    if providers and not active and not ready_to_make:
        async with SESSION_LOCAL() as db:
            coverage = await _coverage(db, user_id, context, stock)
    decision.coverage = coverage
    if not providers or active:
        await _store(
            user_id, saved, replace(current, due_at=min(next_check, now + _JOB_POLL) if active else next_check)
        )
        return
    if not await _store(user_id, saved, current):
        return
    if coverage is not None:
        status = await _submit(user_id, context, current, coverage)
        if status == "changed":
            schedule_stage_preparation(user_id)
            return
        due_at = next_check if status == "unavailable" else now + _JOB_POLL
        await _store(user_id, current, replace(current, revision=revision + 1, due_at=due_at))
        return

    deadlines = [next_check]
    submitted = False
    refresh_stage = False
    for item in decision.items:
        if item.job_id is not None or item.skipped:
            continue
        if item.request.key not in scheduled and any(m.item == item.request.key for m in decision.moments):
            item.skipped = True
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
            refresh_stage |= item.request.key in scheduled and (submitted or item.reused_opening is not None)
            if submitted:
                deadlines.append(now + _JOB_POLL)
    await _store(
        user_id,
        current,
        replace(current, revision=revision + 1, due_at=min(deadlines)),
        refresh_stage=refresh_stage,
    )


async def _video_capability(db: AsyncSession, user_id: int) -> bool:
    if not await resolve_provider_chain(db, user_id, "video_gen", task=AiTaskKey.visuals):
        return False
    return await cinematic_image_block_reason(db, user_id) is None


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
