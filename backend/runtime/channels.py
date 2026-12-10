"""账户操作使用的连接生命周期端口，由启动装配绑定具体传输实现。"""

import asyncio
from collections.abc import Collection
from dataclasses import dataclass
from typing import Protocol

from infrastructure.async_io import wait_for_tasks


class DesktopCloser(Protocol):
    async def __call__(
        self, user_id: int, *, login_record_ids: Collection[int] | None = None, revoked_only: bool = False
    ) -> None: ...


class RemoteCloser(Protocol):
    async def __call__(
        self, user_id: int, device_ids: Collection[int] | None = None, *, revoked_only: bool = False
    ) -> None: ...


@dataclass(frozen=True, slots=True)
class ChannelLifecycle:
    close_desktop: DesktopCloser
    close_remote: RemoteCloser


_LIFECYCLE: ChannelLifecycle | None = None


def register_channel_lifecycle(lifecycle: ChannelLifecycle) -> None:
    global _LIFECYCLE
    _LIFECYCLE = lifecycle


def _channel_lifecycle() -> ChannelLifecycle:
    if _LIFECYCLE is None:
        raise RuntimeError("Channel lifecycle has not been registered")
    return _LIFECYCLE


async def reconcile_revoked_channels(user_id: int, *, desktop: bool = False, remote: bool = False) -> None:
    """撤权提交后等待所有指定连接收尾，请求取消不能中断复查。"""
    lifecycle = _channel_lifecycle()
    tasks = []
    if remote:
        tasks.append(asyncio.create_task(lifecycle.close_remote(user_id, revoked_only=True)))
    if desktop:
        tasks.append(asyncio.create_task(lifecycle.close_desktop(user_id, revoked_only=True)))
    for result in await wait_for_tasks(tasks):
        if isinstance(result, BaseException):
            raise result


async def terminate_user_gateway(user_id: int, *, login_record_ids: Collection[int] | None = None) -> None:
    if login_record_ids is None or login_record_ids:
        await _channel_lifecycle().close_desktop(user_id, login_record_ids=login_record_ids)


async def terminate_remote_sessions(user_id: int, device_ids: Collection[int] | None = None) -> None:
    if device_ids is None or device_ids:
        await _channel_lifecycle().close_remote(user_id, device_ids)
