"""资产回收消费业务模块声明的引用，不访问其持久模型。"""

from typing import Any, Protocol

from infrastructure.assets.references import asset_paths
from infrastructure.library_visibility import all_asset_references
from sqlalchemy import Select
from sqlalchemy.ext.asyncio import AsyncSession

from features.assets.contributions import asset_contributions


class MessageAssetSnapshot(Protocol):
    content: str | None
    content_type: str
    role: str
    tool_calls: list[dict[str, Any]] | None
    media_json: list[dict[str, Any]] | None
    reply_json: dict[str, Any] | None


MESSAGE_ASSET_FIELDS = ("content", "tool_calls", "media_json", "reply_json")


def message_asset_paths(message: MessageAssetSnapshot, user_id: int) -> set[str]:
    fields = (
        MESSAGE_ASSET_FIELDS
        if message.content_type != "text" or message.role == "tool"
        else ("tool_calls", "media_json", "reply_json")
    )
    return asset_paths([getattr(message, field) for field in fields], user_id)


async def collect_live_asset_paths(
    db: AsyncSession, user_id: int, *, candidates: dict[int, str] | None = None
) -> set[str]:
    """发现阶段读完整目录；删除阶段只核对这一批已锁定的资产。"""
    with all_asset_references(db):
        referenced: set[str] = set()
        remaining = candidates.copy() if candidates is not None else None
        for contribution in asset_contributions():
            if remaining is None:
                referenced.update(await contribution.references(db, user_id, None))
                continue
            if not remaining:
                break
            paths = await contribution.references(db, user_id, set(remaining))
            for asset_id, path in list(remaining.items()):
                if path in paths:
                    referenced.add(path)
                    del remaining[asset_id]
        return referenced


async def scanned_asset_paths(db: AsyncSession, user_id: int, statement: Select) -> set[str]:
    """分批读取可能很大的检查点，仅在内存中保留已发现的正式路径。"""
    found: set[str] = set()
    rows = await db.stream(statement.execution_options(yield_per=64))
    try:
        async for row in rows:
            found.update(asset_paths(tuple(row), user_id))
    finally:
        await rows.close()
    return found
