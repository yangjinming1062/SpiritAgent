"""正式成品、呈现与制作的文件引用。"""

from collections.abc import Collection
from datetime import timedelta

from infrastructure.models import id_in
from infrastructure.text import utc_now
from sqlalchemy import delete, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from features.assets.lifecycle import enqueue_asset_cleanup
from features.assets.references import scanned_asset_paths
from features.assets.service import referenced_asset_paths

from .models import VisualJob, VisualPlayback, VisualPresentation, VisualVersion, VisualVersionAsset


async def live_asset_paths(db: AsyncSession, user_id: int, candidates: set[int] | None = None) -> set[str]:
    ids = select(VisualVersionAsset.asset_id).where(VisualVersionAsset.user_id == user_id)
    paths = await referenced_asset_paths(db, user_id, ids, candidates=candidates)
    paths |= await scanned_asset_paths(
        db,
        user_id,
        select(
            VisualPresentation.pending_static_json,
            VisualPresentation.current_static_json,
            VisualPresentation.composition_json,
            VisualPresentation.local_snapshot_json,
        ).where(VisualPresentation.user_id == user_id),
    )
    return paths


async def release_visual_assets(db: AsyncSession, user_id: int, version_ids: Collection[int]) -> None:
    """释放成品关系及文件，回收时复查其它业务的引用。"""
    assets = select(VisualVersionAsset.asset_id).where(
        VisualVersionAsset.user_id == user_id, id_in(VisualVersionAsset.version_id, version_ids)
    )
    paths = await referenced_asset_paths(db, user_id, assets)
    versions = VisualVersion.__table__
    await db.execute(delete(versions).where(versions.c.user_id == user_id, id_in(versions.c.id, version_ids)))
    await enqueue_asset_cleanup(db, user_id, paths, expedite=True)


async def cleanup_obsolete_assets(db: AsyncSession, user_id: int) -> set[str]:
    await db.execute(
        update(VisualJob.__table__)
        .where(
            VisualJob.id.in_(
                select(VisualJob.id).where(
                    VisualJob.user_id == user_id,
                    VisualJob.state.in_(("succeeded", "failed", "cancelled")),
                    VisualJob.cleanup_pending.is_(False),
                    VisualJob.finished_at < utc_now() - timedelta(days=90),
                    or_(VisualJob.snapshot_json != {}, VisualJob.feedback != "", VisualJob.video_feedback != ""),
                )
            )
        )
        .values(snapshot_json={}, feedback="", video_feedback="")
    )
    await db.execute(
        delete(VisualPlayback).where(
            VisualPlayback.user_id == user_id,
            VisualPlayback.status.not_in(("queued", "claimed", "started")),
            VisualPlayback.updated_at < utc_now() - timedelta(days=7),
        )
    )
    return set()
