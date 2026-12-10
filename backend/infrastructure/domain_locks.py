"""账户内聚合的事务锁；不同业务不会竞争同一 users 行。"""

from collections.abc import Collection

from sqlalchemy import ColumnElement, String, func, literal, select
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import SessionTransaction


def transaction_owner(db: AsyncSession) -> SessionTransaction | None:
    """SAVEPOINT 回滚会释放其中取得的锁；缓存不得跨嵌套事务复用。"""
    return db.sync_session.get_nested_transaction() or db.sync_session.get_transaction()


def transaction_owns(current: SessionTransaction | None, owner: SessionTransaction | None) -> bool:
    """当前事务可复用祖先持有的锁，不能复用已经结束的子事务锁。"""
    while current is not None and current.is_active:
        if current is owner:
            return True
        current = current.parent
    return False


def _lock_name(user_id: int, domain: str) -> str:
    if user_id <= 0 or not domain:
        raise ValueError("领域锁需要有效账户与领域")
    return f"spiritagent:{domain}:{user_id}"


def _domain_key(user_id: int, domain: str) -> ColumnElement[int]:
    return func.hashtextextended(_lock_name(user_id, domain), 0)


async def lock_domain(db: AsyncSession, user_id: int, domain: str) -> None:
    await db.execute(select(func.pg_advisory_xact_lock(_domain_key(user_id, domain))))


async def lock_domains(db: AsyncSession, user_ids: Collection[int], domain: str) -> None:
    if user_ids:
        names = [_lock_name(user_id, domain) for user_id in sorted(set(user_ids))]
        keys = func.unnest(literal(names, ARRAY(String))).table_valued("name", with_ordinality="position")
        keys = keys.render_derived()
        await db.execute(
            select(func.pg_advisory_xact_lock(func.hashtextextended(keys.c.name, 0))).order_by(keys.c.position)
        )


async def try_lock_domain(db: AsyncSession, user_id: int, domain: str) -> bool:
    return bool(await db.scalar(select(func.pg_try_advisory_xact_lock(_domain_key(user_id, domain)))))
