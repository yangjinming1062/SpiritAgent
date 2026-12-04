"""补写已发布影像缺失的检索资料。"""

from dataclasses import dataclass

from infrastructure.ai.error_classifier import LlmCallBlockedError
from infrastructure.assets.paths import parse_companion_asset_path
from infrastructure.async_io import run_blocking
from infrastructure.database import SESSION_LOCAL
from infrastructure.library_visibility import current_library_work, library_work
from infrastructure.logger import get_logger
from infrastructure.text import resolve_language
from runtime.background import TaskScope
from runtime.paid_work import require_new_generation_call
from runtime.user_maintenance import is_user_in_maintenance
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from features.configuration.settings.values import get_user_setting
from features.media.review_evidence import asset_file_hash

from .catalog import describe_visual_catalog, sample_visual_catalog
from .models import VisualItem, VisualVersion
from .repository import write_visual_catalog
from .schemas import VisualAssetKind, VisualMediaKind

_PENDING: dict[int, dict[int, int | None]] = {}
_TASKS = TaskScope("visuals.catalog")
_STOPPING = False
logger = get_logger(__name__)


@dataclass(frozen=True, slots=True)
class _CatalogInput:
    version_id: int
    asset_kind: VisualAssetKind
    media_kind: VisualMediaKind
    media_path: str
    content_hash: str
    duration_ms: int | None
    language: str


def _catalog_filters() -> tuple:
    source = VisualVersion.snapshot_json["source"]
    return (
        VisualItem.status == "ready",
        VisualItem.opening_only.is_(False),
        VisualVersion.removed_at.is_(None),
        or_(source["original_path"].astext.is_(None), source["image_upgrade"].astext.is_not(None)),
        or_(VisualVersion.title == "", VisualVersion.description == ""),
    )


async def _catalog_input(db: AsyncSession, user_id: int, visual_id: int) -> _CatalogInput | None:
    row = (
        await db.execute(
            select(
                VisualVersion.id,
                VisualItem.asset_kind,
                VisualVersion.media_kind,
                VisualVersion.media_path,
                VisualVersion.content_hash,
                VisualVersion.duration_ms,
            )
            .join(VisualVersion, VisualVersion.id == VisualItem.current_version_id)
            .where(VisualItem.user_id == user_id, VisualItem.id == visual_id, *_catalog_filters())
        )
    ).one_or_none()
    if row is None:
        return None
    parsed = parse_companion_asset_path(row.media_path)
    if parsed is None or parsed[0] != user_id:
        return None
    language = resolve_language(await get_user_setting(db, user_id, "language"))
    return _CatalogInput(*row, language)


async def _fill_catalog(user_id: int, visual_id: int) -> None:
    require_new_generation_call(user_id)
    async with SESSION_LOCAL() as db:
        expected = await _catalog_input(db, user_id, visual_id)
    if expected is None:
        return
    if await run_blocking(asset_file_hash, expected.media_path) != expected.content_hash:
        logger.warning("Visual catalog media unavailable", extra={"user_id": user_id, "visual_id": visual_id})
        return
    frames, times = await run_blocking(
        sample_visual_catalog, expected.media_path, expected.media_kind, expected.duration_ms
    )

    async def before_submit() -> None:
        require_new_generation_call(user_id)
        async with SESSION_LOCAL() as db:
            if await _catalog_input(db, user_id, visual_id) != expected:
                raise LlmCallBlockedError("成品资料或版本已变化")

    catalog = await describe_visual_catalog(
        user_id,
        media_kind=expected.media_kind,
        asset_kind=expected.asset_kind,
        frames=frames,
        frame_times_seconds=times,
        language=expected.language,
        before_submit=before_submit,
    )
    require_new_generation_call(user_id)
    if await run_blocking(asset_file_hash, expected.media_path) != expected.content_hash:
        return
    async with SESSION_LOCAL() as db:
        if await _catalog_input(db, user_id, visual_id) == expected:
            await write_visual_catalog(db, user_id, visual_id, expected.version_id, expected.content_hash, catalog)
            await db.commit()


async def _run_catalog_jobs(user_id: int) -> None:
    while pending := _PENDING.get(user_id):
        visual_id = next(iter(pending))
        work_id = pending.pop(visual_id)
        try:
            with library_work(work_id):
                await _fill_catalog(user_id, visual_id)
        except LlmCallBlockedError:
            continue
        except Exception:
            logger.warning(
                "Visual catalog recovery failed", extra={"user_id": user_id, "visual_id": visual_id}, exc_info=True
            )


def schedule_visual_catalog(user_id: int, visual_id: int) -> None:
    if _STOPPING or is_user_in_maintenance(user_id):
        return
    _PENDING.setdefault(user_id, {})[visual_id] = current_library_work()

    def finished(_done: object) -> None:
        # 同键可能已被新 worker 接管，只清理没有继任者的待办。
        if _TASKS.running(user_id) is None:
            _PENDING.pop(user_id, None)

    _TASKS.spawn(
        user_id, lambda: _run_catalog_jobs(user_id), name=f"visual-catalog-{user_id}", user_id=user_id, on_done=finished
    )


async def resume_visual_catalog_jobs(user_id: int | None = None) -> None:
    global _STOPPING
    if user_id is None:
        _STOPPING = False
    async with SESSION_LOCAL() as db:
        query = (
            select(VisualItem.user_id, VisualItem.id, VisualItem.library_work_id)
            .join(VisualVersion, VisualVersion.id == VisualItem.current_version_id)
            .where(*_catalog_filters())
            .execution_options(discover_private_works=True)
        )
        if user_id is not None:
            query = query.where(VisualItem.user_id == user_id)
        rows = list(await db.execute(query.order_by(VisualItem.user_id, VisualItem.id)))
    for owner_id, visual_id, work_id in rows:
        with library_work(work_id):
            schedule_visual_catalog(owner_id, visual_id)


async def stop_visual_catalog_jobs() -> None:
    global _STOPPING
    _STOPPING = True


async def drain_visual_catalog_jobs() -> None:
    await stop_visual_catalog_jobs()
    await _TASKS.drain()
