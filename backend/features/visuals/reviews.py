"""影像工作项的只读状态，供媒体继续操作查询。"""

from infrastructure.database import SESSION_LOCAL

from features.media.review_views import MediaJobView

from .repository import visual_job_row


async def visual_review_view(user_id: int, job_id: int) -> MediaJobView:
    async with SESSION_LOCAL() as db:
        row = await visual_job_row(db, user_id, job_id)
        return MediaJobView(
            id=row.id,
            kind=row.kind,
            state=row.state,
            stage=row.stage,
            revision=row.revision,
            required_slots=1,
            ready_slots=int(row.state == "succeeded"),
            complete=row.state == "succeeded",
            slots=[],
        )
