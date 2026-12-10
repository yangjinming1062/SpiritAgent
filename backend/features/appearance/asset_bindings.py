"""维护外观资产外键与任务写入期间的回收保护。"""

from infrastructure.assets.references import asset_paths
from sqlalchemy import delete, inspect, or_, select, union_all
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from features.assets.service import ensure_assets_in_session, referenced_asset_paths

from .models import (
    AppearanceAsset,
    AppearanceImageJob,
    AppearancePreparationJob,
    AvatarAsset,
    CompanionOutfit,
    FullbodyCandidate,
    OutfitCreationJob,
    VisualObservationJob,
)

_REFERENCES = {
    AvatarAsset: ("avatar_id", ("asset_url", "seed_fullbody_url", "fullbody_review_json")),
    AppearancePreparationJob: ("preparation_job_id", ("portrait_source_path", "body_source_path")),
    VisualObservationJob: ("observation_job_id", ("portrait_source_path", "body_source_path")),
    CompanionOutfit: ("outfit_id", ("fullbody_url", "source_json")),
    FullbodyCandidate: ("candidate_id", ("image_url", "base_fullbody_url", "review_json")),
}
_PRIMARY_ASSETS = {
    AvatarAsset: {"portrait_asset_id": "asset_url", "fullbody_asset_id": "seed_fullbody_url"},
    CompanionOutfit: {"asset_id": "fullbody_url"},
    FullbodyCandidate: {"asset_id": "image_url", "base_asset_id": "base_fullbody_url"},
}


async def sync_appearance_assets(db: AsyncSession, user_id: int) -> None:
    changed = []
    for row in db.new | db.dirty:
        descriptor = _REFERENCES.get(type(row))
        if descriptor is None or row.user_id != user_id:
            continue
        owner_key, fields = descriptor
        state = inspect(row)
        missing_outfit_asset = isinstance(row, CompanionOutfit) and bool(row.fullbody_url) and row.asset_id is None
        if (
            not state.pending
            and not missing_outfit_asset
            and not any(state.attrs[field].history.has_changes() for field in fields)
        ):
            continue
        paths = asset_paths([getattr(row, field) for field in fields], user_id)
        if isinstance(row, AvatarAsset):
            # 当前指针替换后，正式身份原图仍由该头像持有。
            paths |= asset_paths([state.attrs[field].history.deleted for field in fields], user_id)
        changed.append((row, owner_key, paths))
    if not changed:
        return
    paths = {path for _, _, values in changed for path in values}
    assets = await ensure_assets_in_session(db, user_id, paths)
    for row, _, _ in changed:
        for field, path_field in _PRIMARY_ASSETS.get(type(row), {}).items():
            setattr(row, field, assets.get(getattr(row, path_field)))
    await db.flush()
    conditions = [
        getattr(AppearanceAsset, owner_key) == row.id
        for row, owner_key, _ in changed
        if not isinstance(row, AvatarAsset)
    ]
    if conditions:
        await db.execute(delete(AppearanceAsset).where(AppearanceAsset.user_id == user_id, or_(*conditions)))
    bindings = [
        {
            "user_id": user_id,
            "avatar_id": None,
            "outfit_id": None,
            "candidate_id": None,
            "preparation_job_id": None,
            "observation_job_id": None,
            owner_key: row.id,
            "asset_id": assets[path],
        }
        for row, owner_key, values in changed
        for path in sorted(values - {getattr(row, field) for field in _PRIMARY_ASSETS.get(type(row), {}).values()})
    ]
    if bindings:
        await db.execute(insert(AppearanceAsset).on_conflict_do_nothing(), bindings)


async def commit_appearance(db: AsyncSession, user_id: int) -> None:
    await sync_appearance_assets(db, user_id)
    await db.commit()


async def flush_appearance(db: AsyncSession, user_id: int) -> None:
    await sync_appearance_assets(db, user_id)
    await db.flush()


async def appearance_asset_paths(db: AsyncSession, user_id: int, candidates: set[int] | None = None) -> set[str]:
    queries = [select(AppearanceAsset.asset_id).where(AppearanceAsset.user_id == user_id)]
    queries.extend(
        select(getattr(model, field)).where(model.user_id == user_id, getattr(model, field).is_not(None))
        for model, fields in _PRIMARY_ASSETS.items()
        for field in fields
    )
    # 重启后回收也需保护已经落盘、尚未交接为候选的文件。
    live_states = ("queued", "running", "paused", "unknown")
    image_path = AppearanceImageJob.checkpoint["pending_path"].astext
    outfit_path = OutfitCreationJob.checkpoint["image_chain"]["pending_path"].astext
    pending = union_all(
        select(image_path)
        .select_from(AppearanceImageJob)
        .where(
            AppearanceImageJob.user_id == user_id, AppearanceImageJob.state.in_(live_states), image_path.is_not(None)
        ),
        select(outfit_path)
        .select_from(OutfitCreationJob)
        .where(
            OutfitCreationJob.user_id == user_id, OutfitCreationJob.state.in_(live_states), outfit_path.is_not(None)
        ),
    )
    return await referenced_asset_paths(db, user_id, union_all(*queries), candidates=candidates) | asset_paths(
        list(await db.scalars(pending)), user_id
    )
