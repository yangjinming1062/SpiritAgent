"""自主造型制作的持久检查点和素材引用。"""

from typing import Any

from infrastructure.database import SESSION_LOCAL
from runtime.events.emit import emit_ws_event
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from features.jobs.service import bind_job_assets
from features.life.use_cases import update_business_steps_in_session
from features.media.continuations import finish_media_operation

from .models import OutfitCreationJob


async def complete_outfit_creation(db: AsyncSession, job: OutfitCreationJob, outfit_id: int) -> None:
    job.result_outfit_id, job.state, job.stage, job.error = outfit_id, "succeeded", "complete", None
    await finish_media_operation(db, job.user_id, f"outfit:{job.source_key}:continue", {"outfit_id": str(outfit_id)})
    emit_ws_event(db, user_id=job.user_id, event_type="media.review.updated", payload={"job_id": str(job.id)})
    await update_business_steps_in_session(
        db,
        job.user_id,
        kind="outfit.create",
        business_ref={"job_id": job.id},
        state="completed",
        result_ref={"job_id": job.id, "outfit_id": outfit_id},
    )


async def read_outfit_progress(user_id: int, job_id: int) -> dict[str, Any]:
    async with SESSION_LOCAL() as db:
        value = await db.scalar(
            select(OutfitCreationJob.checkpoint).where(
                OutfitCreationJob.user_id == user_id, OutfitCreationJob.id == job_id
            )
        )
        return dict(value or {})


async def save_outfit_progress(user_id: int, job_id: int, *, paths: set[str] | None = None, **values: Any) -> None:
    async with SESSION_LOCAL() as db:
        row = await db.scalar(
            select(OutfitCreationJob)
            .where(OutfitCreationJob.user_id == user_id, OutfitCreationJob.id == job_id)
            .with_for_update()
        )
        if row is None or row.state not in {"running", "queued"}:
            raise ValueError("造型制作任务已失效")
        row.checkpoint = {**(row.checkpoint or {}), **values}
        if row.request_source == "autonomous" and "image_chain" in values:
            row.stage = "image"
        if paths:
            await bind_job_assets(db, user_id, job_id, paths, "generation")
        await db.commit()
