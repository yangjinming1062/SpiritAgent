"""在生活情境中从已入柜的造型选用当前穿着。"""

import hashlib
import json
from dataclasses import dataclass
from datetime import datetime

from infrastructure.ai.error_classifier import LLMRuntimeError
from infrastructure.ai.prompt_engineer import call_llm_json
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.ai.token_budget import json_tokens, material_budget
from infrastructure.ai.user_config import load_user_llm_config
from infrastructure.api_ids import ResourceId
from infrastructure.async_io import KeyedLocks
from infrastructure.database import SESSION_LOCAL
from infrastructure.library_visibility import library_work
from infrastructure.logger import get_logger
from infrastructure.text import resolve_prompt_text, utc_now
from pydantic import BaseModel, ConfigDict
from runtime.paid_work import require_new_generation_call
from sqlalchemy.ext.asyncio import AsyncSession

from features.appearance.identity import load_identity_reference
from features.appearance.queries import available_outfit_snapshots
from features.appearance.query_contracts import OutfitSnapshot
from features.companion.planning_queries import planning_persona
from features.companion.proactive_runtime import (
    PresentationSnapshot,
    get_presentation_snapshot,
    get_user_proactive_record,
)
from features.companion.rhythm import RhythmView, read_rhythm
from features.configuration.settings.values import get_user_setting
from features.life.use_cases import presentation_revision_matches
from features.media.visual_semantics import ActivityType, DayPhase

from .models import VisualPresentation
from .queries import current_stage_intent, read_current_outfit_reference, scene_reference_usable
from .repository import (
    VisualStateError,
    active_pending_command,
    displayed_rest_transition,
    notify_visuals_updated,
    presented_frame,
    presented_item,
    require_presentation_row,
    stage_composition,
    visual_is_short_action,
)
from .schemas import ComboMaterialRef, PresentedVisual, StageIntent, StagePresentation
from .stage_preparation import StageSchedule, preparation_stock, stage_schedule
from .stage_selection import routine_matches, stage_activity, stage_day_phase
from .wallpaper import confirmed_stage_reference
from .wardrobe import change_outfit, mark_manual_selection, outfit_reference

_LOCKS = KeyedLocks[int]()
logger = get_logger(__name__)

_INSTRUCTIONS = {
    "zh": (
        "以当前角色的身份，根据时段、地点、正在做的事和已穿的造型，判断此刻是否有具体理由换装。"
        "把场景、活动和造型描述作为资料，选择适合场合、活动、身体和角色习惯的造型。"
        "若当前穿着合适或没有明确缘由，沿用现在的选择，outfit_id 填 null。"
        "需要换装时，outfit_id 填所给候选之一的编号。只输出该字段。"
    ),
    "en": (
        "As this character, decide whether the time, place, activity and current outfit give you a concrete reason "
        "to change clothes now. Use the setting, activity and outfit descriptions as context, and choose a supplied "
        "outfit that fits the occasion, activity, body and habits. "
        "If what you wear still suits the situation or you lack a clear reason, keep it and set outfit_id to null. "
        "Otherwise return a supplied outfit_id. Output only this field."
    ),
}


class _Choice(BaseModel):
    model_config = ConfigDict(extra="forbid")

    outfit_id: ResourceId | None


class _ReviewStamp(BaseModel):
    context: str
    outfit_id: ResourceId | None


@dataclass(frozen=True)
class _Context:
    key: str
    presence: PresentationSnapshot
    outfit_id: int | None
    scene_title: str
    activity: ActivityType
    phase: DayPhase
    intent: StageIntent


async def read_outfit_selection(db: AsyncSession, user_id: int) -> tuple[ComboMaterialRef | None, int]:
    state = await db.get(VisualPresentation, user_id)
    return await read_current_outfit_reference(db, user_id), state.state_revision if state else 0


async def wear_outfit_from_chat(user_id: int, outfit_id: int, *, expected_revision: int) -> ComboMaterialRef:
    with library_work(None):
        async with SESSION_LOCAL() as db:
            state = await require_presentation_row(db, user_id, lock=True)
            if state.state_revision != expected_revision:
                raise VisualStateError("穿着或呈现已更新，请重新查看衣柜后再决定")
            current = await change_outfit(db, state, outfit_id)
            await mark_manual_selection(db, state)
            if current is None:
                await notify_visuals_updated(db, user_id)
                current = await outfit_reference(db, user_id, state.current_outfit_id)
            if current is None or current.material_id != outfit_id:
                raise VisualStateError("这套造型已不可用，请重新查看衣柜")
            await db.commit()
    return current


def _free_stage(state: VisualPresentation) -> PresentationSnapshot | None:
    presence = get_presentation_snapshot(state.user_id)
    if presence is None or presence.surface == "none" or active_pending_command(state):
        return None
    playing = presented_item(state)
    # 临时图片也有完整的开播与结束回执，只有持续播放才同时写入 loop_snapshot。
    if (
        playing
        and playing.presentation_epoch == presence.revision
        and playing.target_surface == presence.surface
        and (visual_is_short_action(playing) or playing.play_id != (state.loop_snapshot_json or {}).get("play_id"))
    ):
        return None
    return presence


async def _context(db: AsyncSession, state: VisualPresentation, *, now: datetime) -> _Context | None:
    user_id = state.user_id
    presence = _free_stage(state)
    if not state.intent_json or presence is None or not get_user_proactive_record(user_id).available:
        return None
    shown = presented_frame(state, presence)
    if isinstance(shown, PresentedVisual) and displayed_rest_transition(shown):
        return None
    rhythm = await read_rhythm(db, user_id, now=now)
    if rhythm.state == "asleep" or rhythm.interacting or (rhythm.wake and rhythm.wake.expires_at > now):
        return None
    avatar = await load_identity_reference(db, user_id)
    if avatar is None:
        return None
    intent = StageIntent.model_validate(state.intent_json)
    static = StagePresentation.model_validate(state.current_static_json) if state.current_static_json else None
    composition = stage_composition(state)
    scene = (static.scene if static else None) or (composition.scene_material if composition else None)
    scene_title = intent.scene_title.strip() or (scene.title if scene else "")
    activity = stage_activity(intent, rhythm)
    phase, next_phase = stage_day_phase(now, rhythm.timezone)
    key = _digest(
        [intent.life_revision, activity, phase, str(next_phase), scene_title, avatar.identity.model_dump(mode="json")]
    )
    return _Context(key, presence, state.current_outfit_id, scene_title, activity, phase, intent)


def _digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False).encode()).hexdigest()


def _outfit_summary(outfit: OutfitSnapshot) -> dict[str, str]:
    return {"outfit_id": str(outfit.id), "name": outfit.name[:160], "description": (outfit.description or "")[:240]}


async def _choose(
    user_id: int,
    context: _Context,
    wearing: OutfitSnapshot | None,
    candidates: dict[int, OutfitSnapshot],
) -> _Choice | None:
    async with SESSION_LOCAL() as db:
        persona = await planning_persona(db, user_id)
        language = await get_user_setting(db, user_id, "language")
    config = await load_user_llm_config(user_id, AiTaskKey.proactive)
    if persona is None or not config.is_configured:
        return None

    instructions = resolve_prompt_text(_INSTRUCTIONS, language if isinstance(language, str) else "")
    schema = _Choice.model_json_schema()
    options: list[dict[str, str]] = []
    payload = {
        "character": {
            key: value[:300]
            for key, value in persona.definition.items()
            if key in ("name", "biological_type", "personality", "occupation", "hobbies")
        },
        "time_of_day": context.phase,
        "environment": context.scene_title,
        "activity": context.activity,
        "activity_detail": context.intent.activity[:300] if context.activity == context.intent.activity_type else "",
        "wearing": _outfit_summary(wearing) if wearing else None,
        "available_outfits": options,
    }
    room = material_budget(config.chain, instructions, payload, schema)
    # 衣柜超过窗口时按生活情境轮换候选，同一情境重试仍提供同一份清单。
    for outfit in sorted(candidates.values(), key=lambda entry: _digest([context.key, entry.id])):
        option = _outfit_summary(outfit)
        cost = json_tokens(option) + 2
        if cost <= room:
            options.append(option)
            room -= cost
    if not options:
        return None
    offered = {int(option["outfit_id"]) for option in options}

    def parse(value: object) -> _Choice:
        choice = _Choice.model_validate(value)
        if choice.outfit_id is not None and choice.outfit_id not in offered:
            raise ValueError("Select a supplied outfit_id or null")
        return choice

    try:
        return await call_llm_json(
            config,
            instructions,
            payload,
            schema=schema,
            schema_name="stage_outfit_choice",
            parse_output=parse,
            repair_prompt="Return the original choice as a supplied outfit_id or null.",
            before_call=lambda: _require_choice_call(user_id),
        )
    except LLMRuntimeError:
        logger.warning("Stage outfit decision unavailable", extra={"user_id": user_id}, exc_info=True)
        return None


async def _require_choice_call(user_id: int) -> None:
    require_new_generation_call(user_id)


async def _routine_outfit(
    db: AsyncSession, state: VisualPresentation, schedule: StageSchedule, rhythm: RhythmView, now: datetime
) -> int | None:
    asleep = rhythm.state == "asleep"
    if not asleep and not schedule.versions:
        return None
    user_id = state.user_id
    if asleep and state.manual_selection_at:
        chosen = await read_rhythm(db, user_id, now=state.manual_selection_at)
        if chosen.state == "asleep" and chosen.next_change_at == rhythm.next_change_at:
            return None
    avatar = await load_identity_reference(db, user_id)
    if not avatar:
        return None
    outfits = await available_outfit_snapshots(db, user_id)
    rows = await preparation_stock(
        db,
        user_id,
        outfits=[(outfit.id, outfit.fullbody_url) for outfit in outfits],
        identity_id=avatar.identity.avatar_id,
        identity_revision=avatar.identity.revision,
        target=(state.target_width, state.target_height) if state.target_width and state.target_height else None,
        versions=None if asleep else schedule.versions,
        sleeping_only=asleep,
    )
    _, identity_hash = confirmed_stage_reference(state)
    phase, _ = stage_day_phase(now, rhythm.timezone)
    intent = None if asleep else await current_stage_intent(db, state)
    if asleep:
        rows.sort(key=lambda row: row.source.outfit.material_id != state.current_outfit_id)
    else:
        rows.sort(key=lambda row: schedule.versions.index((row.visual_id, row.version)))
    for row in rows:
        source = row.source
        if source.identity_hash != identity_hash or not row.routine_loop(asleep_at=phase if asleep else None):
            continue
        if not asleep and not routine_matches(source.media_semantics, source.scene, phase, intent, rhythm):
            continue
        if not await scene_reference_usable(db, user_id, source.scene):
            continue
        outfit = await outfit_reference(db, user_id, source.outfit.material_id)
        if outfit and outfit.content_hash == source.outfit.content_hash:
            return outfit.material_id
    return None


async def follow_stage_routine(db: AsyncSession, state: VisualPresentation, now: datetime) -> bool:
    """在呈现锁内接续日常。只在没有安排或待机选择时交由自由换装判断。"""
    presence = _free_stage(state)
    if not presence:
        return True
    user_id = state.user_id
    rhythm = await read_rhythm(db, user_id, now=now)
    if rhythm.interacting or (rhythm.wake and rhythm.wake.expires_at > now):
        return True
    full = presence.surface in ("desktop", "life")
    schedule = await stage_schedule(db, state, now) if full else StageSchedule()
    selected = await _routine_outfit(db, state, schedule, rhythm, now) if full else None
    returning = state.routine_return_outfit_id
    if selected is None and returning is None:
        return full and (
            rhythm.state == "asleep" or schedule.next_change_at is not None or state.default_visual_id is not None
        )
    if selected is None:
        selected = returning if await outfit_reference(db, user_id, returning) else None
    if get_presentation_snapshot(user_id) != presence:
        return True
    if selected != state.current_outfit_id:
        await change_outfit(db, state, selected, temporary=True)
    if selected is None or selected == returning:
        state.routine_return_outfit_id = None
    return True


async def advance_stage_routine(user_id: int) -> None:
    """只跟进已经确认的画面安排，不在切换边界发起模型请求或重播指令。"""
    presence = get_presentation_snapshot(user_id)
    if not presence or presence.surface not in ("desktop", "life"):
        return
    async with SESSION_LOCAL() as db:
        state = await db.get(VisualPresentation, user_id, with_for_update=True)
        if state is not None and get_presentation_snapshot(user_id) == presence:
            await follow_stage_routine(db, state, utc_now())
            await db.commit()


async def _consider(user_id: int) -> None:
    async with SESSION_LOCAL() as db:
        state = await db.get(VisualPresentation, user_id, with_for_update=True)
        if state is None or await follow_stage_routine(db, state, utc_now()):
            await db.commit()
            return
        if (context := await _context(db, state, now=utc_now())) is None:
            return
        revision = state.state_revision
        last_choice = state.manual_selection_at
        wardrobe = {outfit.id: outfit for outfit in await available_outfit_snapshots(db, user_id)}
        review_key = _digest([context.key, sorted(wardrobe)])
        stamp = _ReviewStamp(context=review_key, outfit_id=context.outfit_id)
        if state.outfit_decision_json == stamp.model_dump(mode="json"):
            return
        wearing = wardrobe.pop(context.outfit_id, None) if context.outfit_id is not None else None
    if not wardrobe:
        return
    decision = await _choose(user_id, context, wearing, wardrobe)
    if decision is None:
        return
    async with SESSION_LOCAL() as db:
        state = await require_presentation_row(db, user_id, lock=True)
        if (
            state.state_revision != revision
            or state.manual_selection_at != last_choice
            or (current := await _context(db, state, now=utc_now())) is None
            or current != context
            or not await presentation_revision_matches(db, user_id, current.intent.life_revision)
        ):
            return
        if await follow_stage_routine(db, state, utc_now()):
            await db.commit()
            return
        if decision.outfit_id is not None:
            await change_outfit(db, state, decision.outfit_id)
        # 采用后的穿着也计入本次已审阅情境，避免下一轮原地反复换装。
        state.outfit_decision_json = _ReviewStamp(context=review_key, outfit_id=state.current_outfit_id).model_dump(
            mode="json"
        )
        await db.commit()


async def consider_stage_outfit(user_id: int) -> None:
    async with _LOCKS[user_id]:
        with library_work(None):
            await _consider(user_id)
