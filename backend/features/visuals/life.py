"""制作工作项与生活步骤共用业务事务；一次制作可以兑现多个创作请求。"""

from collections.abc import Sequence

from sqlalchemy.ext.asyncio import AsyncSession

from features.life.episode_media import EpisodeOriginalAsset
from features.life.schemas import LifeEventInput, LifeStepRequest
from features.life.use_cases import (
    bind_step_in_session,
    resume_business_media_in_session,
    update_business_steps_in_session,
    wait_business_media_in_session,
)

from .models import VisualJob
from .repository import visual_progress

RESUME_WAITING = "resume_waiting"
RECOVERY_WAITING = "recovery_waiting"
RECOVERY_PENDING = "recovery_pending"


async def bind_creation_step(db: AsyncSession, user_id: int, job: VisualJob, request: LifeStepRequest | None) -> None:
    if request is None:
        return
    progress = visual_progress(job)
    if job.request_source == "base_preparation":
        job.request_source = "autonomous"
    await bind_step_in_session(
        db,
        user_id,
        request,
        business_ref={"job_id": job.id, "generation_id": progress.generation_id if progress is not None else None},
    )
    await settle_visual_steps(db, user_id, job)


async def settle_visual_steps(
    db: AsyncSession,
    user_id: int,
    job: VisualJob,
    *,
    result_ref: dict | None = None,
    additional_events: Sequence[LifeEventInput] = (),
    original_media: EpisodeOriginalAsset | None = None,
) -> None:
    if job.state == "paused":
        progress = visual_progress(job)
        recovering = job.stage == RECOVERY_PENDING and progress is not None and not progress.paused_by_user
        await wait_business_media_in_session(
            db,
            user_id,
            "visual.generate",
            job.id,
            "后台将继续处理影像" if recovering else "制作已暂停",
            code="media_resume_waiting" if recovering else "media_paused",
        )
        return
    if job.state == "queued" and job.stage in {RESUME_WAITING, RECOVERY_WAITING}:
        await wait_business_media_in_session(
            db,
            user_id,
            "visual.generate",
            job.id,
            "等待继续制作",
            code="media_resume_waiting",
        )
        return
    if job.state not in {"succeeded", "failed", "cancelled", "unknown"}:
        return
    checkpoint = job.checkpoint if isinstance(job.checkpoint, dict) else {}
    if job.request_source == "base_preparation":
        return
    completed = job.state == "succeeded"
    failure_code = None if completed else checkpoint.get("failure_reason") or None
    await update_business_steps_in_session(
        db,
        user_id,
        kind="visual.generate",
        business_ref={"job_id": job.id},
        state="completed" if completed else job.state,
        result_ref={
            "job_id": job.id,
            "visual_id": job.result_visual_id,
            "visual_version_id": job.result_version_id,
            **(result_ref or {}),
        },
        error=None if completed else job.error,
        failure_code=failure_code,
        next_step="结合生活情境决定是否呈现" if completed else None,
        additional_events=additional_events,
        original_media=original_media,
    )


async def restart_visual_steps(db: AsyncSession, user_id: int, job: VisualJob) -> bool:
    progress = visual_progress(job)
    return await resume_business_media_in_session(
        db, user_id, "visual.generate", job.id, generation_id=progress.generation_id if progress else None
    )
