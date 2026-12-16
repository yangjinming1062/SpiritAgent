"""账户穿着与舞台目标的事务更新。"""

import asyncio
from uuid import uuid4

from infrastructure.database import SESSION_LOCAL
from infrastructure.library_visibility import library_work
from infrastructure.text import utc_now
from runtime.events.emit import emit_ws_event
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from features.appearance.identity import load_identity_reference
from features.appearance.queries import (
    default_outfit_snapshots,
    outfit_asset_available,
    ready_outfit_snapshot,
)
from features.appearance.query_contracts import OutfitSnapshot
from features.companion.proactive_runtime import get_presentation_snapshot
from features.life.use_cases import current_presentation_revision
from features.media.review_evidence import asset_file_hash

from .models import VisualPlayback, VisualPresentation
from .repository import (
    VisualStateError,
    cancel_pending_command,
    clear_presented_pointers,
    emit_playback_receipt,
    notify_visuals_updated,
    require_presentation_row,
    stage_composition,
    touch_presentation,
)
from .schemas import ComboMaterialRef, StageComposition, StageCompositionLayout, StagePresentation
from .wallpaper import clear_incompatible_wallpaper, confirmed_stage_reference


async def _material(outfit: OutfitSnapshot) -> ComboMaterialRef | None:
    if not outfit_asset_available(outfit.fullbody_url):
        return None
    digest = await asyncio.to_thread(asset_file_hash, outfit.fullbody_url)
    if digest is None:
        return None
    return ComboMaterialRef(
        material_id=outfit.id,
        path=outfit.fullbody_url,
        name=outfit.name,
        description=outfit.description or "",
        content_hash=digest,
        revision=outfit.updated_at,
    )


async def outfit_reference(db: AsyncSession, user_id: int, outfit_id: int | None) -> ComboMaterialRef | None:
    if outfit_id is None:
        return None
    with library_work(None):
        outfit = await ready_outfit_snapshot(db, user_id, outfit_id)
    return await _material(outfit) if outfit is not None else None


async def default_outfit_reference(
    db: AsyncSession, user_id: int, *, excluded_outfit_id: int | None = None
) -> ComboMaterialRef | None:
    with library_work(None):
        outfits = await default_outfit_snapshots(db, user_id, excluded_id=excluded_outfit_id)
    for outfit in outfits:
        if material := await _material(outfit):
            return material
    return None


async def change_outfit(
    db: AsyncSession,
    state: VisualPresentation,
    outfit_id: int | None,
    *,
    excluded_outfit_id: int | None = None,
    sync_stage: bool = False,
    temporary: bool = False,
) -> ComboMaterialRef | None:
    """换装调用方须持有账户呈现行锁。空 ID 表示恢复默认选衣。"""

    user_id = state.user_id
    if outfit_id is None:
        outfit = await default_outfit_reference(db, user_id, excluded_outfit_id=excluded_outfit_id)
    else:
        outfit = await outfit_reference(db, user_id, outfit_id)
        if outfit is None:
            raise VisualStateError("请选择造型库中素材可用的已入柜造型")
    selected_id = outfit.material_id if outfit else None
    changed = selected_id != state.current_outfit_id
    if not changed and not sync_stage:
        return None

    avatar = await load_identity_reference(db, user_id)
    identity_path = avatar.seed_fullbody_url if avatar else None
    identity_hash = await asyncio.to_thread(asset_file_hash, identity_path) if identity_path else None
    existing, existing_identity = confirmed_stage_reference(state)
    if not changed and existing is None and outfit is None:
        return None
    if (
        not changed
        and existing is not None
        and outfit is not None
        and existing.material_id == selected_id
        and existing.content_hash == outfit.content_hash
        and existing_identity == identity_hash
    ):
        return None
    composition = stage_composition(state)
    static = StagePresentation.model_validate(state.current_static_json) if state.current_static_json else None
    scene = (static.scene if static else None) or (composition.scene_material if composition else None)
    environment_layer = composition if composition is not None and composition.mode == "layered" else None
    state.composition_json = StageComposition(
        mode="layered",
        layout=environment_layer.layout if environment_layer else StageCompositionLayout(),
        selection_source="base",
        outfit_material=outfit,
        identity_path=identity_path if identity_hash else None,
        identity_hash=identity_hash,
        scene_material=scene,
        scene_visual_id=environment_layer.scene_visual_id if environment_layer else None,
        scene_version=environment_layer.scene_version if environment_layer else None,
    ).model_dump(mode="json")
    if temporary:
        # 连续活动可多次换装，结束时仍回到第一段之前的穿着。
        original = state.routine_return_outfit_id or state.current_outfit_id
        state.routine_return_outfit_id = original if original != selected_id else None
    else:
        state.routine_return_outfit_id = None
        await clear_incompatible_wallpaper(db, state, outfit=outfit, identity_hash=identity_hash)
    state.current_outfit_id = selected_id
    reason = "伙伴已换装"
    await cancel_pending_command(db, state, reason=reason)
    clear_presented_pointers(state)
    state.local_snapshot_json = state.current_static_json = state.pending_static_json = None
    interrupted = await db.execute(
        update(VisualPlayback)
        .where(VisualPlayback.user_id == user_id, VisualPlayback.status == "started")
        .values(status="failed", error=reason, updated_at=utc_now())
        .returning(VisualPlayback.play_id, VisualPlayback.receipt_kind)
    )
    for play_id, receipt_kind in interrupted:
        emit_playback_receipt(db, user_id, play_id, "failed", receipt_kind)
    await touch_presentation(db, user_id)
    presence = get_presentation_snapshot(user_id)
    if presence is not None and presence.surface == "sprite" and outfit is not None:
        state.presentation_epoch = presence.revision
        state.pending_static_json = StagePresentation(
            request_id=uuid4().hex,
            presentation_epoch=presence.revision,
            state_revision=state.state_revision,
            life_revision=await current_presentation_revision(db, user_id),
            outfit=outfit,
            scene=scene,
            identity_path=identity_path if identity_hash else None,
            identity_hash=identity_hash,
            error="造型与环境尚未就绪" if scene is None or identity_hash is None else None,
        ).model_dump(mode="json")
    if changed:
        emit_ws_event(db, user_id=user_id, event_type="companion.outfit.updated", payload={"outfit_id": selected_id})
    if not temporary:
        emit_ws_event(
            db, user_id=user_id, event_type="companion.visual.preparation_requested", payload={"outfit_changed": True}
        )
    return outfit if changed else None


async def ensure_current_outfit(db: AsyncSession, user_id: int) -> VisualPresentation:
    state = await require_presentation_row(db, user_id, lock=True)
    current = await outfit_reference(db, user_id, state.current_outfit_id)
    await change_outfit(db, state, current.material_id if current else None, sync_stage=True)
    return state


async def mark_manual_selection(db: AsyncSession, state: VisualPresentation) -> None:
    """手动采用当前造型也须结束临时换装，避免下一次扫描撤销选择。"""
    state.manual_selection_at = utc_now()
    if state.routine_return_outfit_id is not None:
        state.routine_return_outfit_id = None
        outfit, identity_hash = confirmed_stage_reference(state)
        await clear_incompatible_wallpaper(db, state, outfit=outfit, identity_hash=identity_hash)


async def select_current_outfit(user_id: int, outfit_id: int) -> None:
    async with SESSION_LOCAL() as db:
        state = await require_presentation_row(db, user_id, lock=True)
        changed = await change_outfit(db, state, outfit_id, sync_stage=True)
        await mark_manual_selection(db, state)
        if not changed:
            await notify_visuals_updated(db, user_id)
        await db.commit()


async def sync_current_outfit(user_id: int) -> None:
    async with SESSION_LOCAL() as db:
        await ensure_current_outfit(db, user_id)
        await db.commit()
