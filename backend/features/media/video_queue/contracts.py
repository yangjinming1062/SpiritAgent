"""视频尝试的归属和用户可见进度。"""

from datetime import datetime
from typing import Literal

from infrastructure.api_ids import ResourceId
from pydantic import BaseModel, ConfigDict

type VideoQueueKind = Literal["media", "visuals"]
type VideoQueueReadiness = Literal["ready", "pending", "paused", "gone"]

VIDEO_QUEUE_RECHECK_SECONDS = 5


class VideoQueueOwner(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    kind: VideoQueueKind
    user_id: ResourceId
    job_id: ResourceId
    generation_id: str


class VideoQueueInfo(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    state: Literal["waiting", "rate_limited", "blocked"]
    next_retry_at: datetime | None = None


class VideoAttemptPending(Exception):
    """原尝试尚未交付，由业务让出执行位置并等待队列。"""


class VideoQueueStoppedError(RuntimeError):
    """本地尝试已结束，禁止自动派生另一笔付费制作。"""

    can_fallback = False

    def __init__(self, message: str, *, reason: str = "queue_stopped") -> None:
        super().__init__(message)
        self.reason = reason
