"""业务模块提供资产引用与清理操作，资产回收只消费事务内结果。"""

from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass

from infrastructure.library_visibility import all_asset_references
from sqlalchemy import Select, select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import Asset

type References = Callable[[AsyncSession, int, set[int] | None], Awaitable[set[str]]]
type Cleanup = Callable[[AsyncSession, int], Awaitable[set[str]]]
type Forget = Callable[[AsyncSession, int, Select[tuple[str]]], Awaitable[None]]


@dataclass(frozen=True)
class AssetContribution:
    name: str
    references: References
    cleanup: Cleanup | None = None
    forget: Forget | None = None


_CONTRIBUTIONS: tuple[AssetContribution, ...] | None = None


def configure_asset_contributions(contributions: Sequence[AssetContribution]) -> None:
    global _CONTRIBUTIONS
    names = [contribution.name for contribution in contributions]
    if len(names) != len(set(names)):
        raise ValueError("Duplicate asset contribution")
    _CONTRIBUTIONS = tuple(contributions)


def asset_contributions() -> tuple[AssetContribution, ...]:
    if _CONTRIBUTIONS is None:
        raise RuntimeError("Asset contributions have not been registered")
    return _CONTRIBUTIONS


async def cleanup_obsolete_references(db: AsyncSession, user_id: int) -> set[str]:
    with all_asset_references(db):
        released: set[str] = set()
        for contribution in asset_contributions():
            if contribution.cleanup is not None:
                released |= await contribution.cleanup(db, user_id)
        return released


async def forget_deleted_references(db: AsyncSession, user_id: int) -> None:
    paths = select(Asset.path).where(Asset.user_id == user_id, Asset.state == "deleted")
    with all_asset_references(db):
        for contribution in asset_contributions():
            if contribution.forget is not None:
                await contribution.forget(db, user_id, paths)
