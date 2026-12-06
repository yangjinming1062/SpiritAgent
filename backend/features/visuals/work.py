"""将影像工作项登记到持久执行器。"""

from sqlalchemy.ext.asyncio import AsyncSession

from features.jobs.execution import enqueue_work, wake_work

from .life import RECOVERY_PENDING
from .models import VisualJob

VISUAL_WORK_KIND = "visual.generate"


async def enqueue_visual_job(db: AsyncSession, job: VisualJob, *, wake: bool = False) -> None:
    if job.state not in {"queued", "running"} and (job.state, job.stage) != ("paused", RECOVERY_PENDING):
        return
    await enqueue_work(
        db,
        kind=VISUAL_WORK_KIND,
        user_id=job.user_id,
        subject_id=job.id,
        key=str(job.id),
        payload={"library_work_id": job.library_work_id},
        not_before=job.not_before,
    )
    if wake:
        await wake_work(
            db, kind=VISUAL_WORK_KIND, user_id=job.user_id, subject_id=job.id, key=str(job.id), resume_held=True
        )
