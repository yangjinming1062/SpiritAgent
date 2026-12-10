"""账户只读查询与事务锁。"""

from collections.abc import Collection

from infrastructure.request_errors import RequestError
from sqlalchemy import Select, select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import User
from .snapshots import AccountIdentity


def active_account_ids() -> Select[tuple[int]]:
    return select(User.id).where(User.is_active.is_(True))


async def list_user_ids(db: AsyncSession) -> list[int]:
    return list(await db.scalars(select(User.id)))


async def user_is_active(db: AsyncSession, user_id: int, *, share_lock: bool = False) -> bool:
    statement = select(User.is_active).where(User.id == user_id)
    return bool(await db.scalar(statement.with_for_update(read=True) if share_lock else statement))


async def require_account(db: AsyncSession, user_id: int) -> AccountIdentity:
    user = await db.scalar(select(User).where(User.id == user_id))
    if user is None:
        raise RequestError(status_code=404, message="用户不存在。")
    return AccountIdentity(user.id, user.username)


async def account_exists(db: AsyncSession, user_id: int) -> bool:
    return await db.scalar(select(User.id).where(User.id == user_id)) is not None


async def delete_account_record(db: AsyncSession, user_id: int) -> None:
    user = await db.scalar(select(User).where(User.id == user_id))
    if user is not None:
        await db.delete(user)


async def lock_active_user_ids(db: AsyncSession, user_ids: Collection[int]) -> set[int]:
    """保持账户状态稳定，允许引用账户的并发事务获取外键检查锁。"""
    return set(
        await db.scalars(
            select(User.id)
            .where(User.id.in_(sorted(user_ids)), User.is_active.is_(True))
            .order_by(User.id)
            .with_for_update(key_share=True)
        )
    )
