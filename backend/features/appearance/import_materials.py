"""衣柜对用户影像提取结果的受控入库；调用方持有采纳事务。"""

import asyncio
from collections.abc import Awaitable, Callable

from infrastructure.ai.selection import GenerationOrigin
from infrastructure.assets.asset_store import resolve_asset_reference
from infrastructure.domain_locks import lock_domain
from runtime.events.emit import emit_ws_event
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from features.media.identity_contracts import VisualIdentitySnapshot

from .asset_bindings import flush_appearance
from .avatar_service import validate_transparent_portrait
from .identity import visual_identity_is_current
from .models import CompanionOutfit, OutfitSource
from .query_contracts import OutfitSnapshot


async def accept_imported_outfit(
    db: AsyncSession,
    user_id: int,
    *,
    source_key: str,
    path: str,
    name: str,
    description: str,
    identity: VisualIdentitySnapshot,
    identity_path: str,
    reference_path: str | None = None,
    generation_origin: GenerationOrigin | None = None,
) -> OutfitSnapshot:
    await lock_domain(db, user_id, "appearance")
    existing = await db.scalar(
        select(CompanionOutfit).where(CompanionOutfit.user_id == user_id, CompanionOutfit.source_key == source_key)
    )
    if existing is not None:
        return OutfitSnapshot.model_validate(existing)
    if not await visual_identity_is_current(db, user_id, identity):
        raise ValueError("伙伴身份已变化，请重新核对提取的着装")
    resolved = resolve_asset_reference(path)
    if resolved is None:
        raise ValueError("提取的着装图片缺失")
    data = await asyncio.to_thread(resolved[0].read_bytes)
    await asyncio.to_thread(validate_transparent_portrait, data)
    row = CompanionOutfit(
        user_id=user_id,
        source_key=source_key,
        name=name[:64],
        description=description,
        description_status="ready",
        fullbody_url=path,
        status="ready",
        source_json=OutfitSource(
            description=description,
            identity_revision=identity.revision,
            identity_reference_path=identity_path,
            reference_image_path=reference_path,
            generation_origin=generation_origin,
        ).dump(),
    )
    db.add(row)
    await flush_appearance(db, user_id)
    emit_ws_event(db, user_id=user_id, event_type="companion.outfit.updated", payload={"outfit_id": row.id})
    emit_ws_event(db, user_id=user_id, event_type="companion.visual.preparation_requested", payload={})
    return OutfitSnapshot.model_validate(row)


async def undo_imported_outfit(
    db: AsyncSession, user_id: int, material_id: int, source_key: str, still_referenced: Callable[[], Awaitable[bool]]
) -> bool:
    """在来源素材锁内核对引用，返回是否因仍被使用而保留。"""
    await lock_domain(db, user_id, "appearance")
    row = await db.scalar(
        select(CompanionOutfit)
        .where(CompanionOutfit.user_id == user_id, CompanionOutfit.id == material_id)
        .with_for_update(of=CompanionOutfit)
    )
    if row is None:
        return False
    if row.source_key != source_key:
        raise ValueError("不能撤销并非由这次影像提取创建的着装")
    if await still_referenced():
        return True
    await db.delete(row)
    await db.flush()
    emit_ws_event(db, user_id=user_id, event_type="companion.outfit.updated", payload={"outfit_id": material_id})
    emit_ws_event(db, user_id=user_id, event_type="companion.visual.preparation_requested", payload={})
    return False
