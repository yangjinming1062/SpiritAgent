"""在合适的生活情境中选择已能呈现的造型，并把采用交给实际开播回执。"""

import hashlib
import json
from dataclasses import dataclass

from infrastructure.ai.error_classifier import LLMRuntimeError
from infrastructure.ai.prompt_engineer import call_llm_json
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.ai.user_config import load_user_llm_config
from infrastructure.api_ids import ResourceId
from infrastructure.async_io import KeyedLocks
from infrastructure.database import SESSION_LOCAL
from infrastructure.library_visibility import library_work
from infrastructure.logger import get_logger
from infrastructure.text import resolve_prompt_text, utc_now
from pydantic import BaseModel, ConfigDict
from runtime.paid_work import require_new_generation_call
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from features.appearance.identity import load_visual_identity
from features.appearance.queries import ready_outfit_snapshot
from features.companion.planning_queries import planning_persona
from features.companion.proactive_runtime import (
    PresentationSnapshot,
    get_presentation_snapshot,
    get_user_proactive_record,
)
from features.companion.rhythm import read_rhythm
from features.configuration.settings.values import get_user_setting
from features.life.use_cases import presentation_revision_matches
from features.media.identity_contracts import VisualIdentitySnapshot
from features.media.visual_semantics import ActivityType, DayPhase

from .eligibility import automatic_media_blocks, existing_asset
from .geometry import visual_aspect_matches
from .models import VisualItem, VisualPresentation, VisualVersion
from .policy import visual_autonomous_block_reason
from .ports import read_stage_scene
from .queries import frozen_stage_reference, scene_reference_usable
from .repository import (
    active_pending_command,
    dispatch_play_command,
    require_presentation_row,
    stage_composition,
    version_view,
    visual_snapshot,
)
from .schemas import (
    ActorClipSource,
    CinematicSource,
    ComboMaterialRef,
    PresentedVisual,
    SceneMediaRef,
    SceneMediaSource,
    StageIntent,
    StagePresentation,
)
from .stage_selection import (
    cinematic_loop_allowed,
    compatible_activity,
    phase_compatible,
    stage_activity,
    stage_day_phase,
)

_LOCKS = KeyedLocks[int]()
logger = get_logger(__name__)
_MAX_CHOICES = 12
_INSTRUCTIONS = {
    "zh": (
        "以当前角色的身份，根据时段、地点、正在做的事和已穿的造型，判断此刻是否有具体理由换装。"
        "选择适合场合、活动、身体和角色习惯的造型。若当前穿着合适或没有明确缘由，沿用现在的选择，outfit_id 填 null。"
        "需要换装时，outfit_id 填所给候选之一的编号。只输出该字段。"
    ),
    "en": (
        "As this character, decide whether the time, place, activity and current outfit give you a concrete reason "
        "to change clothes now. Choose a supplied outfit that fits the occasion, activity, body and habits. "
        "If what you wear still suits the situation or you lack a clear reason, keep it and set outfit_id to null. "
        "Otherwise return a supplied outfit_id. Output only this field."
    ),
}


class _Choice(BaseModel):
    model_config = ConfigDict(extra="forbid")

    outfit_id: ResourceId | None


class _Decision(_Choice):
    context: str
    attempted: str | None = None
    adopted: bool = False


@dataclass(frozen=True)
class _Context:
    key: str
    presence: PresentationSnapshot
    outfit: ComboMaterialRef
    identity: VisualIdentitySnapshot
    identity_hash: str
    scene: SceneMediaRef
    activity: ActivityType
    phase: DayPhase
    intent: StageIntent
    target: tuple[int | None, int | None]


async def _context(db: AsyncSession, state: VisualPresentation) -> _Context | None:
    user_id = state.user_id
    presence = get_presentation_snapshot(user_id)
    if (
        not state.autonomous_enabled
        or not state.intent_json
        or presence is None
        or presence.surface == "none"
        or not get_user_proactive_record(user_id).available
        or state.pending_static_json is not None
    ):
        return None
    intent = StageIntent.model_validate(state.intent_json)
    now = utc_now()
    rhythm = await read_rhythm(db, user_id, now=now)
    if rhythm.state == "asleep" or rhythm.interacting or (rhythm.wake and rhythm.wake.expires_at > now):
        return None
    outfit, identity_hash = frozen_stage_reference(state)
    identity = await load_visual_identity(db, user_id)
    if outfit is None or not identity_hash or identity is None:
        return None
    activity = stage_activity(intent, rhythm)
    static = StagePresentation.model_validate(state.current_static_json) if state.current_static_json else None
    composition = stage_composition(state)
    scene = (static.scene if static else None) or (composition.scene_material if composition else None)
    wallpaper_id = None
    if presence.surface == "desktop" and activity == "idle" and state.default_visual_id is not None:
        wallpaper = await db.get(VisualItem, state.default_visual_id)
        if (
            wallpaper is not None
            and wallpaper.user_id == user_id
            and wallpaper.status == "ready"
            and wallpaper.current_version is not None
            and existing_asset(wallpaper.media_path)
        ):
            source = visual_snapshot(wallpaper).source
            if (
                isinstance(source, (SceneMediaSource, CinematicSource))
                and source.presentation_approved
                and await scene_reference_usable(db, user_id, source.scene)
            ):
                if wallpaper.media_kind == "image":
                    scene, wallpaper_id = source.scene, wallpaper.id
                elif isinstance(source, SceneMediaSource) or (
                    source.identity_hash == identity_hash and source.outfit.content_hash == outfit.content_hash
                ):
                    return None
    if wallpaper_id is None and intent.scene_title.strip():
        scene = await read_stage_scene(db, user_id, intent.scene_title)
    if scene is None or not await scene_reference_usable(db, user_id, scene):
        return None
    phase, next_phase = stage_day_phase(now, rhythm.timezone)
    key = hashlib.sha256(
        json.dumps(
            [
                intent.life_revision,
                activity,
                phase,
                str(next_phase),
                scene.content_hash,
                identity.model_dump(mode="json"),
            ]
        ).encode()
    ).hexdigest()
    return _Context(
        key,
        presence,
        outfit,
        identity,
        identity_hash,
        scene,
        activity,
        phase,
        intent,
        (state.target_width, state.target_height),
    )


async def _eligible_outfit(
    db: AsyncSession, user_id: int, context: _Context, visual: PresentedVisual
) -> ComboMaterialRef | None:
    snapshot = visual_snapshot(visual)
    source = snapshot.source
    if not isinstance(source, (ActorClipSource, CinematicSource)):
        return None
    if (
        visual.media_kind != "video"
        or source.identity != context.identity
        or source.identity_hash != context.identity_hash
        or source.action.clip_kind != "loop"
        or source.outfit.material_id is None
        or source.outfit.content_hash == context.outfit.content_hash
    ):
        return None
    actual = source.media_semantics
    tags = set(context.intent.scene_tags)
    if (
        actual is None
        or actual.activity_type != context.activity
        or {"sleeping", "waking"}.intersection(actual.semantic_tags)
        or not phase_compatible(actual.day_phase, context.phase, asleep=False)
    ):
        return None
    if isinstance(source, CinematicSource):
        width, height = context.target
        if (
            context.presence.surface == "sprite"
            or source.scene.content_hash != context.scene.content_hash
            or not await scene_reference_usable(db, user_id, source.scene)
            or (width and height and not visual_aspect_matches(visual.width, visual.height, width, height))
            or not cinematic_loop_allowed(actual, source.action.performance_role, source.action.allowed_triggers, tags)
        ):
            return None
    elif (
        context.presence.surface != "sprite"
        or "periodic" not in source.action.allowed_triggers
        or source.action.performance_role not in ("idle", "sustained")
        or not compatible_activity(actual, context.activity, tags)
    ):
        return None
    if automatic_media_blocks(
        media_kind="video",
        asset_kind=visual.asset_kind,
        media_path=visual.media_path,
        auto_selectable=actual.auto_selectable,
        clip_kind="loop",
        body=visual.body_json,
        presentation_approved=source.presentation_approved,
        review_result=snapshot.review_result,
        reference_source=source.model_dump(mode="json"),
        media_content_hash=visual.content_hash,
        action_clip_kind=source.action.clip_kind,
    ):
        return None
    outfit = await ready_outfit_snapshot(db, user_id, source.outfit.material_id)
    if outfit is None or outfit.fullbody_url != source.outfit.path or not existing_asset(outfit.fullbody_url):
        return None
    return source.outfit.model_copy(update={"name": outfit.name, "description": outfit.description or ""})


async def _candidates(
    db: AsyncSession, user_id: int, context: _Context, *, outfit_id: int | None = None
) -> dict[int, tuple[PresentedVisual, int, ComboMaterialRef]]:
    source = VisualVersion.snapshot_json["source"]
    asset_kind = "actor" if context.presence.surface == "sprite" else "cinematic"
    filters = [
        VisualItem.user_id == user_id,
        VisualItem.media_kind == "video",
        VisualItem.asset_kind == asset_kind,
        VisualItem.status == "ready",
        VisualVersion.user_id == user_id,
        VisualVersion.outfit_id.is_not(None),
        source["kind"].astext == asset_kind,
        source["identity_hash"].astext == context.identity_hash,
        source["outfit"]["content_hash"].astext != context.outfit.content_hash,
        source["media_semantics"]["activity_type"].astext == context.activity,
    ]
    if asset_kind == "cinematic":
        filters.append(source["scene"]["content_hash"].astext == context.scene.content_hash)
    if outfit_id is not None:
        filters.append(VisualVersion.outfit_id == outfit_id)
    rows = await db.stream(
        select(VisualItem, VisualVersion)
        .join(VisualVersion, VisualVersion.id == VisualItem.current_version_id)
        .where(*filters)
        .order_by(VisualVersion.id.desc()),
        execution_options={"yield_per": 32},
    )
    choices: dict[int, tuple[PresentedVisual, int, ComboMaterialRef]] = {}
    try:
        async for item, version in rows:
            if version.outfit_id in choices:
                continue
            visual = version_view(item, version)
            outfit = await _eligible_outfit(db, user_id, context, visual)
            if outfit is not None and outfit.material_id is not None:
                choices[outfit.material_id] = (visual, version.id, outfit)
                if outfit_id is not None or len(choices) >= _MAX_CHOICES:
                    break
    finally:
        await rows.close()
    return choices


def _attempt(context: _Context, visual: PresentedVisual) -> str:
    return f"{context.presence.surface}:{context.presence.revision}:{visual.id}:{visual.version}"


async def _is_current_version(db: AsyncSession, visual: PresentedVisual, version_id: int) -> bool:
    return (
        await db.scalar(
            select(VisualItem.id).where(
                VisualItem.user_id == visual.user_id,
                VisualItem.id == visual.id,
                VisualItem.current_version_id == version_id,
                VisualItem.status == "ready",
            )
        )
    ) is not None


async def outfit_playback_is_current(
    db: AsyncSession, state: VisualPresentation, visual: PresentedVisual, version_id: int
) -> bool:
    if not state.outfit_decision_json:
        return False
    with library_work(None):
        decision = _Decision.model_validate(state.outfit_decision_json)
        context = await _context(db, state)
        return bool(
            context is not None
            and decision.context == context.key
            and not decision.adopted
            and decision.outfit_id is not None
            and decision.outfit_id == visual.outfit_id
            and decision.attempted == _attempt(context, visual)
            and await presentation_revision_matches(db, state.user_id, context.intent.life_revision)
            and await _is_current_version(db, visual, version_id)
            and await _eligible_outfit(db, state.user_id, context, visual) is not None
        )


def confirm_outfit_decision(state: VisualPresentation) -> None:
    decision = _Decision.model_validate(state.outfit_decision_json)
    state.outfit_decision_json = decision.model_copy(update={"adopted": True}).model_dump(mode="json")


async def _choose(
    user_id: int, context: _Context, candidates: dict[int, tuple[PresentedVisual, int, ComboMaterialRef]]
) -> _Decision | None:
    async with SESSION_LOCAL() as db:
        persona = await planning_persona(db, user_id)
        language = await get_user_setting(db, user_id, "language")
    config = await load_user_llm_config(user_id, AiTaskKey.proactive)
    if persona is None or not config.is_configured:
        return None

    def parse(value: object) -> _Choice:
        choice = _Choice.model_validate(value)
        if choice.outfit_id is not None and choice.outfit_id not in candidates:
            raise ValueError("Select a supplied outfit_id or null")
        return choice

    try:
        choice = await call_llm_json(
            config,
            resolve_prompt_text(_INSTRUCTIONS, language if isinstance(language, str) else ""),
            {
                "character": {
                    key: value[:300]
                    for key, value in persona.definition.items()
                    if key in ("name", "biological_type", "personality", "occupation", "hobbies")
                },
                "time_of_day": context.phase,
                "environment": context.scene.title,
                "activity": context.activity,
                "activity_detail": context.intent.activity[:300]
                if context.activity == context.intent.activity_type
                else "",
                "wearing": {"name": context.outfit.name, "description": context.outfit.description[:240]},
                "available_outfits": [
                    {"outfit_id": str(identifier), "name": outfit.name, "description": outfit.description[:240]}
                    for identifier, (_visual, _version, outfit) in candidates.items()
                ],
            },
            schema=_Choice.model_json_schema(),
            schema_name="stage_outfit_choice",
            parse_output=parse,
            repair_prompt="Return the original choice as a supplied outfit_id or null.",
            before_call=lambda: _require_choice_call(user_id),
        )
    except LLMRuntimeError:
        logger.warning("Stage outfit decision unavailable", extra={"user_id": user_id}, exc_info=True)
        return None
    return _Decision(context=context.key, outfit_id=choice.outfit_id)


async def _require_choice_call(user_id: int) -> None:
    require_new_generation_call(user_id)


async def _consider(user_id: int) -> None:
    async with SESSION_LOCAL() as db:
        state = await db.get(VisualPresentation, user_id)
        if state is None or active_pending_command(state) or (context := await _context(db, state)) is None:
            return
        revision = state.state_revision
        saved = _Decision.model_validate(state.outfit_decision_json) if state.outfit_decision_json else None
        reusable = saved is not None and saved.context == context.key
        if reusable and (saved.adopted or saved.outfit_id is None):
            return
        candidates = await _candidates(db, user_id, context, outfit_id=saved.outfit_id if reusable else None)
    if not candidates:
        return
    decision = saved if reusable else await _choose(user_id, context, candidates)
    if decision is None:
        return
    async with SESSION_LOCAL() as db:
        state = await require_presentation_row(db, user_id, lock=True)
        current = await _context(db, state)
        if (
            current is None
            or state.state_revision != revision
            or current.key != context.key
            or current.presence != context.presence
            or not await presentation_revision_matches(db, user_id, current.intent.life_revision)
            or active_pending_command(state) is not None
        ):
            return
        if decision.outfit_id is not None:
            candidate = candidates.get(decision.outfit_id)
            if candidate is None:
                return
            visual, version_id, _ = candidate
            attempt = _attempt(current, visual)
            if (
                decision.attempted == attempt
                or not await _is_current_version(db, visual, version_id)
                or await _eligible_outfit(db, user_id, current, visual) is None
                or await visual_autonomous_block_reason(db, state, visual) is not None
            ):
                return
            state.outfit_decision_json = decision.model_copy(update={"attempted": attempt}).model_dump(mode="json")
            await dispatch_play_command(
                db,
                user_id,
                visual,
                source="life",
                version_id=version_id,
                selection="outfit",
                life_revision=current.intent.life_revision,
                life_activity_type=current.activity,
            )
        else:
            state.outfit_decision_json = decision.model_dump(mode="json")
        await db.commit()


async def consider_stage_outfit(user_id: int) -> None:
    async with _LOCKS[user_id]:
        with library_work(None):
            await _consider(user_id)
