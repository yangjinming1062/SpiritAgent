"""事务性回收登记和正式资产磁盘补偿；任务取消由应用层在提交之后组织。"""

import asyncio
from collections.abc import Iterable
from contextlib import suppress
from datetime import datetime
from pathlib import Path

from infrastructure.assets.asset_store import unlink_asset_file
from infrastructure.assets.paths import parse_companion_asset_path, valid_asset_relative_path
from infrastructure.assets.write_protection import (
    asset_write_in_progress,
    prune_completed_asset_writes,
    user_asset_lock,
)
from infrastructure.async_io import run_blocking
from infrastructure.config import SETTINGS
from infrastructure.database import SESSION_LOCAL
from infrastructure.logger import get_logger
from infrastructure.text import utc_now
from runtime.user_maintenance import track_user_task
from sqlalchemy import Text, func, literal, select
from sqlalchemy.dialects.postgresql import ARRAY, insert
from sqlalchemy.ext.asyncio import AsyncSession

from features.assets.contributions import cleanup_obsolete_references, forget_deleted_references
from features.assets.models import Asset
from features.assets.references import collect_live_asset_paths

logger = get_logger(__name__)
_ASSET_SUFFIXES = {
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".gif",
    ".json",
    ".mp4",
    ".webm",
    ".mov",
    ".mkv",
    ".mp3",
    ".wav",
    ".ogg",
    ".flac",
    ".aac",
    ".m4a",
}


async def enqueue_asset_cleanup(
    db: AsyncSession, user_id: int, paths: Iterable[str], *, not_before: datetime | None = None, expedite: bool = False
) -> None:
    owned = {path for path in paths if (parsed := parse_companion_asset_path(path)) and parsed[0] == user_id}
    if not owned:
        return
    now = utc_now()
    statement = insert(Asset)
    updates = {"state": "cleanup", "requested_at": now}
    if expedite:
        updates["not_before"] = func.least(Asset.not_before, statement.excluded.not_before)
    statement = statement.on_conflict_do_update(index_elements=[Asset.user_id, Asset.path], set_=updates)
    paths_to_release = func.unnest(literal(sorted(owned), type_=ARRAY(Text))).column_valued("path")
    await db.execute(
        statement.from_select(
            ["user_id", "path", "requested_at", "not_before", "state"],
            select(literal(user_id), paths_to_release, literal(now), literal(not_before or now), literal("cleanup")),
        )
    )


def _report_scan_error(error: OSError) -> None:
    if not isinstance(error, (FileNotFoundError, NotADirectoryError)):
        raise error


def _disk_assets(user_id: int, directory: str = "") -> set[str]:
    if user_id <= 0 or (directory and not valid_asset_relative_path(directory)):
        raise ValueError("invalid asset directory")
    root = Path(SETTINGS.data_dir) / "companion-assets" / str(user_id)
    if root.is_symlink() or not root.exists():
        return set()
    scan_root = root
    for part in directory.split("/") if directory else ():
        scan_root /= part
        if scan_root.is_symlink() or not scan_root.exists():
            return set()
    result: set[str] = set()
    for folder, dirs, files in scan_root.walk(on_error=_report_scan_error, follow_symlinks=False):
        dirs[:] = [name for name in dirs if not (folder / name).is_symlink()]
        for filename in files:
            if Path(filename).suffix.lower() not in _ASSET_SUFFIXES:
                continue
            path = folder / filename
            if not path.is_symlink() and path.is_file():
                relative = path.relative_to(Path(SETTINGS.data_dir)).as_posix()
                if parse_companion_asset_path(relative):
                    result.add(relative)
    return result


async def collect_asset_directory_paths(user_id: int, directory: str) -> set[str]:
    """只枚举指定账户内的专属目录；是否可删除仍由统一引用复查决定。"""
    if not directory:
        raise ValueError("asset directory is required")
    return await asyncio.to_thread(_disk_assets, user_id, directory)


async def cleanup_asset_directories(user_id: int, directories: Iterable[str]) -> None:
    """删除提交和任务收尾后补扫专属目录，磁盘或数据库故障由定时发现补偿。"""
    try:
        paths: set[str] = set()
        for directory in directories:
            paths |= await collect_asset_directory_paths(user_id, directory)
        async with SESSION_LOCAL() as db:
            await enqueue_asset_cleanup(db, user_id, paths, expedite=True)
            await db.commit()
    except Exception:
        logger.warning("Asset directory cleanup deferred", extra={"user_id": user_id}, exc_info=True)
    await cleanup_user_assets(user_id)


def cleanup_asset_directories_after_task(user_id: int, directories: Iterable[str]) -> None:
    """等待当前写入所有者退出后清理，避免本次请求自身的写入保护阻止回收。"""
    owned = tuple(directories)
    task = asyncio.current_task()
    if task is None:
        raise RuntimeError("asset cleanup requires a task owner")

    def finished(_task: asyncio.Task) -> None:
        track_user_task(
            user_id,
            asyncio.create_task(cleanup_asset_directories(user_id, owned), name=f"asset-cleanup-{user_id}"),
            cancel_on_maintenance=False,
        )

    task.add_done_callback(finished)


def _remove_empty_directories(user_id: int) -> None:
    root = Path(SETTINGS.data_dir) / "companion-assets" / str(user_id)
    if root.is_symlink() or not root.exists():
        return
    for directory, _, _ in root.walk(top_down=False, follow_symlinks=False):
        if directory != root and not directory.is_symlink():
            # 非空目录留给仍持有其中资源的业务。
            with suppress(OSError):
                directory.rmdir()


def _unlink_unreferenced(user_id: int, paths: list[str]) -> dict[str, str | None]:
    """仅返回实际尝试的文件，None 表示删除成功。"""
    results: dict[str, str | None] = {}
    for path in paths:
        if asset_write_in_progress(path):
            continue
        try:
            parsed = parse_companion_asset_path(path)
            if parsed is None or parsed[0] != user_id:
                raise ValueError("Invalid asset owner or path")
            unlink_asset_file(*parsed)
        except (OSError, ValueError) as exc:
            results[path] = str(exc)[:1000]
            logger.warning("Asset cleanup will retry", extra={"user_id": user_id, "path": path}, exc_info=True)
        else:
            results[path] = None
    return results


async def _cleanup_user_assets(user_id: int, *, discover: bool = False) -> int:
    """先持久化待办，再锁内只读核对与删除，最后保存结果；不持文件锁等待业务行锁。"""
    prune_completed_asset_writes()
    async with SESSION_LOCAL() as db:
        released = await cleanup_obsolete_references(db, user_id)
        await db.flush()
        if discover:
            referenced = await collect_live_asset_paths(db, user_id)
            released |= await asyncio.to_thread(_disk_assets, user_id) - referenced
        await enqueue_asset_cleanup(db, user_id, released)
        await db.commit()

    deleted = 0
    async with user_asset_lock(user_id), SESSION_LOCAL() as db:
        # 先锁资产行再读业务引用，与引用登记共用顺序；跳过正在被业务采纳的文件。
        pending = list(
            await db.scalars(
                select(Asset)
                .where(Asset.user_id == user_id, Asset.not_before <= utc_now(), Asset.state == "cleanup")
                .order_by(Asset.not_before, Asset.id)
                .limit(200)
                .with_for_update(skip_locked=True)
            )
        )
        if pending:
            referenced = await collect_live_asset_paths(
                db, user_id, candidates={entry.id: entry.path for entry in pending}
            )
            results = await run_blocking(
                _unlink_unreferenced, user_id, [row.path for row in pending if row.path not in referenced]
            )
            now = utc_now()
            for row in pending:
                row.updated_at = now
                if row.path in results:
                    row.last_error = results[row.path]
                    if row.last_error is None:
                        row.state = "deleted"
                        deleted += 1
                        continue
                    row.attempts += 1
                row.not_before = now
            await db.commit()
            if deleted:
                await run_blocking(_remove_empty_directories, user_id)

    # 释放资产锁再写业务表。以持久终态为准，重启或上次断连后即使没有新删除也能补偿。
    async with SESSION_LOCAL.begin() as db:
        await forget_deleted_references(db, user_id)
    return deleted


async def cleanup_user_assets(user_id: int, *, discover: bool = False) -> int:
    """回收失败保留持久化待办，不把已成功提交的用户操作报告为失败。"""
    try:
        return await _cleanup_user_assets(user_id, discover=discover)
    except Exception:
        logger.warning("Asset cleanup deferred", extra={"user_id": user_id}, exc_info=True)
        return 0
