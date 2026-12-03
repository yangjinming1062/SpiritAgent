"""影像制作向公共视频队列提供的任务有效性检查。"""

from typing import Literal

from infrastructure.ai.error_classifier import LlmCallBlockedError
from infrastructure.database import SESSION_LOCAL
from infrastructure.library_visibility import library_work
from runtime.paid_work import GenerationWorkPaused

from features.media.chain import MediaChainState
from features.media.video_queue.contracts import VideoQueueOwner

from .generation import require_visual_generation_submission, visual_progress
from .models import VisualJob


async def inspect_visual_video_owner(
    owner: VideoQueueOwner, before_submit: bool = True, request_id: str | None = None
) -> Literal["ready", "pending", "paused", "gone"]:
    async with SESSION_LOCAL() as db:
        job = await db.get(VisualJob, owner.job_id, execution_options={"discover_private_works": True})
        if (
            job is None
            or job.user_id != owner.user_id
            or (job.purpose in {"regenerate", "upgrade"} and job.target_visual_id is None)
        ):
            return "gone"
        progress = visual_progress(job)
        if progress is None or not progress.video_chain_json:
            return "gone"
        chain = MediaChainState.model_validate_json(progress.video_chain_json)
        if chain.generation_id != owner.generation_id:
            return "gone"
        if request_id is not None and chain.active_queue_request and chain.active_queue_request != request_id:
            return "gone"
        # 暂停可恢复：已登记尝试保留到用户继续或明确取消，不在暂停期间撤销远端工作。
        if job.state == "paused":
            return "paused"
        if job.state not in {"queued", "running"}:
            return "gone"
        if not chain.active_queue_request:
            return "pending"
        if not progress.image_confirmed:
            return "gone"
    if not before_submit:
        return "ready"
    try:
        with library_work(job.library_work_id):
            await require_visual_generation_submission(owner.user_id, owner.job_id, chain.generation_id)
    except GenerationWorkPaused:
        return "paused"
    except LlmCallBlockedError:
        return "gone"
    return "ready"
