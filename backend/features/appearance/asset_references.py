"""全身候选的保留期与检查依据回收。"""

from datetime import timedelta

from infrastructure.assets.references import asset_paths
from infrastructure.models import id_in
from infrastructure.text import ensure_utc, utc_now
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer

from .models import FullbodyCandidate, FullbodyReviewJob


async def cleanup_obsolete_assets(db: AsyncSession, user_id: int) -> set[str]:
    image, job = FullbodyCandidate, FullbodyReviewJob
    rows = await db.execute(
        select(image.id, image.status, image.updated_at, job)
        .outerjoin(job, job.candidate_id == image.id)
        .options(defer(job.checkpoint))
        .where(image.user_id == user_id, image.status.in_(("accepted", "rejected")))
    )
    cutoff = utc_now() - timedelta(days=90)
    expired = []
    for candidate_id, status, updated_at, review in rows:
        if review is not None:
            review.finish(accepted=status == "accepted")
        finished = review.finished_at if review is not None else updated_at
        if finished and ensure_utc(finished) < cutoff:
            expired.append(candidate_id)
    if not expired:
        return set()
    removed = await db.execute(
        delete(image)
        .where(image.user_id == user_id, id_in(image.id, expired), image.status.in_(("accepted", "rejected")))
        .returning(image.image_url, image.base_fullbody_url, image.review_json)
    )
    return asset_paths([tuple(row) for row in removed], user_id)
