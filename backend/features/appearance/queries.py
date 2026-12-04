"""外观模块公开的身份引用。"""

from collections.abc import Collection
from typing import Any

from infrastructure.assets.asset_store import resolve_asset_reference
from infrastructure.models import id_in
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from features.companion.appearance_ports import AppearanceReadiness
from features.companion.queries import portrait_is_confirmed

from .models import AvatarAsset, CompanionOutfit, OutfitSource
from .query_contracts import AvatarSnapshot, OutfitSnapshot


async def active_identity_reference(db: AsyncSession, user_id: int) -> str | None:
    return await db.scalar(
        select(AvatarAsset.seed_fullbody_url).where(AvatarAsset.user_id == user_id, AvatarAsset.active.is_(True))
    )


async def appearance_readiness(db: AsyncSession, user_ids: Collection[int]) -> dict[int, AppearanceReadiness]:
    rows = await db.execute(
        select(AvatarAsset.user_id, AvatarAsset.seed_fullbody_url, AvatarAsset.identity_revision).where(
            id_in(AvatarAsset.user_id, user_ids), AvatarAsset.active.is_(True)
        )
    )
    return {user_id: AppearanceReadiness(path, revision >= 1) for user_id, path, revision in rows}


async def confirmed_media_reference_paths(db: AsyncSession, user_id: int) -> tuple[str, ...]:
    avatar = await db.scalar(select(AvatarAsset).where(AvatarAsset.user_id == user_id, AvatarAsset.active.is_(True)))
    if avatar is None:
        return ()
    portrait_confirmed = await portrait_is_confirmed(db, user_id)
    if portrait_confirmed is None:
        return ()
    return tuple(
        path
        for path in (
            avatar.seed_fullbody_url if avatar.is_fullbody_confirmed else None,
            avatar.asset_url if portrait_confirmed else None,
        )
        if path
    )


async def avatar_snapshot(db: AsyncSession, user_id: int, avatar_id: int) -> AvatarSnapshot | None:
    row = await db.scalar(select(AvatarAsset).where(AvatarAsset.user_id == user_id, AvatarAsset.id == avatar_id))
    return AvatarSnapshot.model_validate(row) if row is not None else None


def outfit_identity_matches(source_json: dict[str, Any], identity_reference_path: str) -> bool:
    """只核对全身来源；人物设定修改不改变身体身份。"""
    source = OutfitSource.model_validate(source_json)
    return bool(identity_reference_path) and source.identity_reference_path == identity_reference_path


async def ready_outfit_snapshot(db: AsyncSession, user_id: int, outfit_id: int) -> OutfitSnapshot | None:
    row = await db.scalar(
        select(CompanionOutfit).where(
            CompanionOutfit.user_id == user_id, CompanionOutfit.id == outfit_id, CompanionOutfit.status == "ready"
        )
    )
    return OutfitSnapshot.model_validate(row) if row is not None else None


async def initial_outfit_snapshot(db: AsyncSession, user_id: int) -> OutfitSnapshot | None:
    row = await db.scalar(
        select(CompanionOutfit)
        .where(
            CompanionOutfit.user_id == user_id, CompanionOutfit.status == "ready", CompanionOutfit.is_initial.is_(True)
        )
        .order_by(CompanionOutfit.id)
        .limit(1)
    )
    return OutfitSnapshot.model_validate(row) if row is not None else None


async def default_outfit_snapshots(
    db: AsyncSession, user_id: int, *, excluded_id: int | None = None
) -> list[OutfitSnapshot]:
    query = select(CompanionOutfit).where(CompanionOutfit.user_id == user_id, CompanionOutfit.status == "ready")
    if excluded_id is not None:
        query = query.where(CompanionOutfit.id != excluded_id)
    rows = await db.scalars(query.order_by(CompanionOutfit.is_initial.desc(), CompanionOutfit.id))
    return [OutfitSnapshot.model_validate(row) for row in rows]


async def ready_outfit_snapshots(
    db: AsyncSession, user_id: int, *, limit: int = 50, cursor: int | None = None
) -> list[OutfitSnapshot]:
    rows = await db.scalars(
        select(CompanionOutfit)
        .where(
            CompanionOutfit.user_id == user_id,
            CompanionOutfit.status == "ready",
            *([CompanionOutfit.id < cursor] if cursor is not None else []),
        )
        .order_by(CompanionOutfit.id.desc())
        .limit(max(1, min(limit, 100)))
    )
    return [OutfitSnapshot.model_validate(row) for row in rows]


def outfit_asset_available(path: str) -> bool:
    resolved = resolve_asset_reference(path)
    return resolved is not None and resolved[1] == "image/png"


async def available_outfit_snapshots(db: AsyncSession, user_id: int) -> list[OutfitSnapshot]:
    outfits = []
    cursor = None
    while True:
        page = await ready_outfit_snapshots(db, user_id, limit=100, cursor=cursor)
        outfits.extend(outfit for outfit in page if outfit_asset_available(outfit.fullbody_url))
        if len(page) < 100:
            return outfits
        cursor = page[-1].id


async def count_ready_outfits(db: AsyncSession, user_id: int) -> int:
    return int(
        await db.scalar(
            select(func.count())
            .select_from(CompanionOutfit)
            .where(CompanionOutfit.user_id == user_id, CompanionOutfit.status == "ready")
        )
        or 0
    )


async def search_outfit_snapshots(
    db: AsyncSession, user_id: int, keywords: list[str], *, limit: int = 30, cursor: int | None = None
) -> tuple[list[OutfitSnapshot], bool]:
    """按名称或描述命中任一关键词检索已就绪造型；无关键词时返回最新一页。

    第二个返回值表示关键词命中是否还有更多，供候选目录判断截断。
    """

    limit = max(1, min(limit, 100))
    conditions: list[Any] = [CompanionOutfit.user_id == user_id, CompanionOutfit.status == "ready"]
    if cursor is not None:
        conditions.append(CompanionOutfit.id < cursor)
    if keywords:
        conditions.append(
            or_(
                *[
                    or_(
                        CompanionOutfit.name.icontains(word, autoescape=True),
                        CompanionOutfit.description.icontains(word, autoescape=True),
                    )
                    for word in keywords[:8]
                ]
            )
        )
    rows = list(
        await db.scalars(
            select(CompanionOutfit).where(*conditions).order_by(CompanionOutfit.id.desc()).limit(limit + 1)
        )
    )
    return [OutfitSnapshot.model_validate(row) for row in rows[:limit]], len(rows) > limit


async def outfit_planning_materials(db: AsyncSession, user_id: int) -> list[dict[str, str]]:
    rows = await db.execute(
        select(CompanionOutfit.id, CompanionOutfit.name, CompanionOutfit.description)
        .where(CompanionOutfit.user_id == user_id, CompanionOutfit.status == "ready")
        .order_by(CompanionOutfit.id.desc())
    )
    return [
        {"id": str(identifier), "name": name, "description": description or ""}
        for identifier, name, description in rows
    ]
