from infrastructure.assets.references import asset_paths
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import WSEvent
from .queries import may_reference_asset, remove_events


async def _event_assets(db: AsyncSession, user_id: int, *, cleanup: bool) -> set[str]:
    live = WSEvent.status.in_(("PENDING", "PROCESSING"))
    query = select(WSEvent.id, WSEvent.payload).where(
        WSEvent.user_id == user_id, ~live if cleanup else live, may_reference_asset()
    )
    rows = await db.stream(query.execution_options(yield_per=512))
    paths: set[str] = set()
    removed: list[int] = []
    try:
        async for event_id, payload in rows:
            if found := asset_paths(payload, user_id):
                paths.update(found)
                if cleanup:
                    removed.append(event_id)
    finally:
        await rows.close()
    if removed:
        await remove_events(db, user_id, removed)
    return paths


async def live_asset_paths(db: AsyncSession, user_id: int, _candidates: set[int] | None = None) -> set[str]:
    return await _event_assets(db, user_id, cleanup=False)


async def cleanup_obsolete_assets(db: AsyncSession, user_id: int) -> set[str]:
    return await _event_assets(db, user_id, cleanup=True)
