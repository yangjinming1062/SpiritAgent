"""生活情境投影：把有意义的生活变化投影为舞台意图，并兜底可显示的画面。

后端提供舞台意图和持久目标，本地常驻轮换与互动演出由客户端导演消费呈现目录完成。
静态目标用于宿主缺少可显示画面的情况。
"""

import asyncio
from datetime import datetime, timedelta
from uuid import uuid4

from features.appearance.identity import VisualIdentityNotReadyError, require_visual_identity
from features.appearance.queries import avatar_snapshot, initial_outfit_snapshot
from features.companion.proactive_runtime import get_presentation_snapshot
from features.life.queries import active_pursuit_title
from features.life.schemas import LifeStateView
from features.life.use_cases import mark_presentation_evaluated, pending_presentation_users, read_state
from features.scenes.queries import stage_scene_by_title
from features.scenes.snapshots import list_scene_snapshots
from features.visuals.material_selection import preferred_materials
from features.visuals.outfit_transition import consider_stage_outfit
from features.visuals.queries import StageRecoveryView, stage_recovery_view
from features.visuals.schemas import (
    ComboMaterialRef,
    SceneMediaRef,
    StagePresentation,
)
from features.visuals.stage_selection import project_stage_intent
from features.visuals.static_presentation import drop_pending_static, present_static
from features.visuals.static_presentation import record_stage_intent as persist_intent
from infrastructure.ai.decision import decision_enabled
from infrastructure.assets.asset_store import compute_file_sha256, resolve_asset_reference
from infrastructure.async_io import KeyedLocks
from infrastructure.database import SESSION_LOCAL
from infrastructure.logger import get_logger
from infrastructure.text import utc_now
from runtime.user_maintenance import user_request_scope
from sqlalchemy.ext.asyncio import AsyncSession

_LOCKS = KeyedLocks[int]()
_RETRY_AT: dict[int, datetime] = {}
logger = get_logger(__name__)


def _hash(path: str) -> str:
    resolved = resolve_asset_reference(path)
    if resolved is None:
        raise ValueError("静态呈现素材尚未就绪")
    return compute_file_sha256(resolved[0])


async def read_ready_stage_scene(db: AsyncSession, user_id: int, title: str) -> SceneMediaRef | None:
    scene = await stage_scene_by_title(db, user_id, title)
    if scene is None:
        return None
    resolved = resolve_asset_reference(scene.media_path)
    if resolved is None:
        return None
    try:
        content_hash = await asyncio.to_thread(compute_file_sha256, resolved[0])
    except FileNotFoundError:
        return None
    return SceneMediaRef(
        scene_id=scene.id,
        title=scene.title,
        path=scene.media_path,
        content_hash=content_hash,
        description=scene.description,
        revision=scene.updated_at,
    )


async def _fresh_static_snapshot(
    user_id: int, epoch: int, life: LifeStateView, projection: StageRecoveryView
) -> StagePresentation:
    """保留有效的冻结素材，只从库存补齐缺失部分。"""

    previous = projection.static_presentation
    composition = projection.composition
    target = StagePresentation(
        request_id=uuid4().hex,
        presentation_epoch=epoch,
        state_revision=0,
        life_revision=life.presentation_revision,
        outfit=previous.outfit if previous else composition.outfit_material if composition else None,
        scene=previous.scene if previous else composition.scene_material if composition else None,
        identity_path=previous.identity_path if previous else composition.identity_path if composition else None,
        identity_hash=previous.identity_hash if previous else composition.identity_hash if composition else None,
    )
    if target.outfit is not None and resolve_asset_reference(target.outfit.path) is None:
        target.outfit = None
    if target.scene is not None and resolve_asset_reference(target.scene.path) is None:
        target.scene = None
    if resolve_asset_reference(target.identity_path) is None:
        target.identity_path = target.identity_hash = None

    scene_options = []
    scene_title = life.current_scene.get("title") if life.activity_shared_with_user else ""
    async with SESSION_LOCAL() as db:
        if target.outfit is None:
            outfit = await initial_outfit_snapshot(db, user_id)
            if outfit is not None and outfit.fullbody_url:
                target.outfit = ComboMaterialRef(
                    material_id=outfit.id,
                    name=outfit.name,
                    path=outfit.fullbody_url,
                    content_hash=await asyncio.to_thread(_hash, outfit.fullbody_url),
                    description=outfit.description or "",
                )
        if target.scene is None:
            scene_options = (
                await list_scene_snapshots(
                    db, user_id, ready_only=True, limit=8 if scene_title and decision_enabled() else 1
                )
            ).scenes
        if not target.identity_path or not target.identity_hash:
            try:
                identity = await require_visual_identity(db, user_id)
            except VisualIdentityNotReadyError:
                avatar = None
            else:
                avatar = await avatar_snapshot(db, user_id, identity.avatar_id)
            if avatar is not None and avatar.seed_fullbody_url:
                target.identity_path = avatar.seed_fullbody_url
                target.identity_hash = await asyncio.to_thread(_hash, avatar.seed_fullbody_url)
    if scene_options:
        original = scene_options[0]
        preferred = (
            await preferred_materials(
                "static_stage_scene",
                f"在{scene_title}。{life.current_activity}",
                {
                    "scenes": [
                        {"id": str(scene.id), "title": scene.title, "description": scene.description}
                        for scene in scene_options
                        if scene.media_path
                    ]
                },
            )
            if len(scene_options) > 1 and isinstance(scene_title, str) and scene_title
            else {}
        )
        scene = next(
            (
                scene
                for scene in scene_options
                if str(scene.id) == preferred.get("scenes") and resolve_asset_reference(scene.media_path) is not None
            ),
            original,
        )
        if scene.media_path:
            target.scene = SceneMediaRef(
                scene_id=scene.id,
                title=scene.title,
                path=scene.media_path,
                content_hash=await asyncio.to_thread(_hash, scene.media_path),
                description=scene.description,
            )
    if target.outfit is None or target.scene is None or not target.identity_path or not target.identity_hash:
        target.error = "造型与环境尚未就绪"
    return target


async def _evaluate_life_presentation(user_id: int, *, force: bool = False) -> None:
    async with user_request_scope(user_id) as acquired:
        if not acquired:
            return
        async with _LOCKS[user_id]:
            presence = get_presentation_snapshot(user_id)
            if presence is None or presence.surface == "none":
                return
            async with SESSION_LOCAL() as db:
                projection = await stage_recovery_view(db, user_id)
                pending = user_id in await pending_presentation_users(db, user_id=user_id)
            waiting = projection.static_presentation
            stale_static = waiting is not None and (
                waiting.presentation_epoch != presence.revision
                or (waiting.receipt_kind is None and waiting.state_revision != projection.state_revision)
            )
            retry_static = waiting is not None and waiting.retry_at is not None and waiting.retry_at <= utc_now()
            pending_fallback = (
                presence.surface != "sprite"
                and projection.has_adopted_outfit
                and waiting is not None
                and waiting.receipt_kind is None
                and waiting.scene is not None
            )
            if not (force or pending or stale_static or retry_static or pending_fallback):
                return
            life = await read_state(user_id)
            if (
                get_presentation_snapshot(user_id) != presence
                or (await read_state(user_id)).presentation_revision != life.presentation_revision
            ):
                return
            # 静态目标只补充宿主没有可显示画面的情况；角色视频不能替代环境恢复。
            scene_title = life.current_scene.get("title") if life.activity_shared_with_user else ""
            current_scene = None
            if not projection.has_committed_scene and isinstance(scene_title, str) and scene_title.strip():
                async with SESSION_LOCAL() as db:
                    current_scene = await read_ready_stage_scene(db, user_id, scene_title)
            has_scene = projection.has_committed_scene or current_scene is not None
            needs_static = (
                not has_scene
                or not projection.has_adopted_outfit
                or (presence.surface == "sprite" and not projection.has_idle_actor)
            )
            if needs_static:
                # 冻结素材沿用，仅缺失或文件已删除时才从库存补齐；新代次换新的请求身份。
                if not (
                    waiting is not None
                    and waiting.receipt_kind is None
                    and waiting.life_revision == life.presentation_revision
                    and waiting.outfit is not None
                    and waiting.scene is not None
                    and waiting.identity_path is not None
                    and not stale_static
                    and not retry_static
                ):
                    snapshot = await _fresh_static_snapshot(user_id, presence.revision, life, projection)
                    if not await present_static(user_id, snapshot, expected_state_revision=projection.state_revision):
                        return
            elif pending_fallback and waiting is not None:
                await drop_pending_static(
                    user_id,
                    request_id=waiting.request_id,
                    expected_state_revision=projection.state_revision,
                    presentation_epoch=presence.revision,
                    life_revision=life.presentation_revision,
                )
            await record_stage_intent(user_id, life)
            await mark_presentation_evaluated(user_id, life.presentation_revision)


async def record_stage_intent(user_id: int, life: LifeStateView) -> None:
    """把有意义的生活变化投影为舞台意图；呈现系统只读取，不改生活事实。"""

    async with SESSION_LOCAL() as db:
        intent = project_stage_intent(life, await active_pursuit_title(db, user_id, life.active_pursuit_id))
        await persist_intent(db, user_id, intent)
        await db.commit()


async def life_presentation_requested(user_id: int, _payload: dict) -> None:
    await evaluate_life_presentation(user_id, force=_payload.get("force") is True)


async def evaluate_life_presentation(user_id: int, *, force: bool = False) -> None:
    if not force and _RETRY_AT.get(user_id, utc_now()) > utc_now():
        return
    try:
        await _evaluate_life_presentation(user_id, force=force)
        async with user_request_scope(user_id) as acquired:
            if acquired:
                await consider_stage_outfit(user_id)
        _RETRY_AT.pop(user_id, None)
    except Exception:
        _RETRY_AT[user_id] = utc_now() + timedelta(minutes=15)
        logger.warning("life presentation review failed; retry deferred", extra={"user_id": user_id}, exc_info=True)
        raise
