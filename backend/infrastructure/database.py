from collections.abc import AsyncIterator
from typing import Annotated

from fastapi import Depends
from pgvector.asyncpg import register_vector
from sqlalchemy import AdaptedConnection, event, make_url
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import DBAPIError, OperationalError
from sqlalchemy.exc import TimeoutError as PoolTimeout
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import ConnectionPoolEntry

from infrastructure.config import SETTINGS
from infrastructure.models import ModelBase


def database_url(drivername: str) -> str:
    """按驱动改写配置里的数据库 URL（asyncpg 引擎、psycopg 迁移、纯 postgresql LISTEN 专线）。"""
    return make_url(SETTINGS.database_url).set(drivername=drivername).render_as_string(hide_password=False)


ENGINE: AsyncEngine = create_async_engine(
    database_url("postgresql+asyncpg"),
    pool_size=20,
    max_overflow=10,
    pool_recycle=3600,
    pool_pre_ping=True,
    hide_parameters=True,
)


@event.listens_for(ENGINE.sync_engine, "connect")
def _register_vector(connection: AdaptedConnection, _record: ConnectionPoolEntry) -> None:
    connection.run_async(register_vector)


SESSION_LOCAL = async_sessionmaker(ENGINE, autoflush=False, expire_on_commit=False)


def transient_database_error(exc: Exception) -> bool:
    """仅用于可重放的本地事务。数据和约束错误重试同一写入也无法恢复。"""
    if isinstance(exc, DBAPIError):
        if exc.connection_invalidated:
            return True
        # asyncpg 的数据错误也可能只包装成 DBAPIError。仅重试连接、事务冲突和暂时不可用。
        code = getattr(exc.orig, "sqlstate", None)
        if code:
            return code.startswith(("08", "40", "53")) or code in {"55P03", "57014", "57P01", "57P02", "57P03"}
        return isinstance(exc, OperationalError)
    return isinstance(exc, (OSError, PoolTimeout)) and not isinstance(exc, (PermissionError, FileNotFoundError))


async def get_or_create_user_row[T: ModelBase](
    db: AsyncSession, model: type[T], user_id: int, *, lock: bool = False
) -> T:
    """取得以 user_id 为主键的状态行；并发初始化使用获胜事务的行。"""
    row = await db.get(model, user_id, with_for_update=lock, populate_existing=lock)
    if row is not None:
        return row
    created = await db.scalar(
        insert(model).values(user_id=user_id).on_conflict_do_nothing(index_elements=["user_id"]).returning(model)
    )
    if created is not None:
        return created
    return await db.get_one(model, user_id, with_for_update=lock, populate_existing=lock)


async def get_db() -> AsyncIterator[AsyncSession]:
    async with SESSION_LOCAL() as db:
        yield db


DbSession = Annotated[AsyncSession, Depends(get_db)]
