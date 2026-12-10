"""账户事务锁；身份管理和需共同提交的账户操作共用。"""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from infrastructure.request_errors import RequestError
from runtime.user_maintenance import user_request_scope
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import User


async def lock_account(db: AsyncSession, user_id: int) -> None:
    await db.execute(select(User.id).where(User.id == user_id).with_for_update())


@asynccontextmanager
async def account_request_scope(user_id: int) -> AsyncIterator[None]:
    """维护开始后拒绝新操作，并让维护等待已受理的请求。"""
    async with user_request_scope(user_id) as acquired:
        if not acquired:
            raise RequestError(status_code=503, message="用户数据正在维护，请稍后重试。")
        yield
