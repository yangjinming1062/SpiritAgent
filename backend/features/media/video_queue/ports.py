"""业务有效性与结果唤醒由 bootstrap 显式装配。"""

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass

from sqlalchemy.ext.asyncio import AsyncSession

from features.jobs.execution import wake_work

from .contracts import VideoQueueKind, VideoQueueOwner, VideoQueueReadiness

type OwnerInspector = Callable[[VideoQueueOwner, bool, str | None], Awaitable[VideoQueueReadiness]]


@dataclass(frozen=True, slots=True)
class VideoQueuePort:
    inspect: OwnerInspector
    work_kind: str


_PORTS: dict[VideoQueueKind, VideoQueuePort] = {}


def configure_video_queue_ports(ports: Mapping[VideoQueueKind, VideoQueuePort]) -> None:
    _PORTS.clear()
    _PORTS.update(ports)


async def inspect_owner(
    owner: VideoQueueOwner, before_submit: bool = True, request_id: str | None = None
) -> VideoQueueReadiness:
    port = _PORTS.get(owner.kind)
    if port is None:
        raise RuntimeError("Video queue owner inspector is not configured")
    return await port.inspect(owner, before_submit, request_id)


async def wake_owner_work(db: AsyncSession, owner: VideoQueueOwner) -> None:
    if port := _PORTS.get(owner.kind):
        await wake_work(db, kind=port.work_kind, user_id=owner.user_id, subject_id=owner.job_id, key=str(owner.job_id))
