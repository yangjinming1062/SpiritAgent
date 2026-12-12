"""定时任务归属的到期查询与事务内 CAS 推进。"""

import re
from dataclasses import dataclass, fields
from datetime import datetime

from infrastructure.models import id_in
from sqlalchemy import ARRAY, BigInteger, Boolean, DateTime, String, delete, func, literal, select, tuple_, update
from sqlalchemy.ext.asyncio import AsyncSession

from features.accounts.queries import active_account_ids

from .cron_jobs import compute_next_run_at
from .models import CronJob


@dataclass(frozen=True, slots=True)
class DueJob:
    id: int
    user_id: int
    name: str
    schedule: str
    next_run_at: datetime
    prompt: str
    one_shot: bool
    kind: str
    conversation_id: int | None
    expires_at: datetime | None
    requires_desktop: bool


_DUE_COLUMNS = tuple(getattr(CronJob, field.name) for field in fields(DueJob))
_NUMERIC_SCHEDULE = re.compile(r"[0-9*/ ,\-]+")


async def due_jobs(
    db: AsyncSession,
    now: datetime,
    *,
    limit: int,
    cursor: tuple[datetime, int] | None = None,
) -> list[DueJob]:
    """到期计划按时交接；陪伴意图负责有效期和现场资格。"""
    query = select(*_DUE_COLUMNS).where(
        CronJob.user_id.in_(active_account_ids()),
        CronJob.is_paused.is_(False),
        CronJob.next_run_at.is_not(None),
        CronJob.next_run_at <= now,
    )
    if cursor is not None:
        query = query.where(tuple_(CronJob.next_run_at, CronJob.id) > cursor)
    rows = (await db.execute(query.order_by(CronJob.next_run_at, CronJob.id).limit(limit))).all()
    return [DueJob(*row) for row in rows]


async def advance_due_jobs(
    db: AsyncSession, due_jobs: list[DueJob], now: datetime, active_users: set[int]
) -> list[DueJob]:
    # 内容或轨别修改未必改变调度游标；持有用户锁后核对快照，防止撤销的旧意图再次交接。
    ids = [job.id for job in due_jobs if job.user_id in active_users]
    if not ids:
        return []
    current_jobs = {
        row.id: DueJob(*row)
        for row in await db.execute(select(*_DUE_COLUMNS).where(id_in(CronJob.id, ids), CronJob.is_paused.is_(False)))
    }
    ready = [job for job in due_jobs if current_jobs.get(job.id) == job]
    if not ready:
        return []
    # 只在同一基准时刻复用普通数字计划，含 R 等扩展语法时逐条求值。
    schedules: dict[str, datetime | None] = {}
    next_runs = []
    for job in ready:
        if job.one_shot:
            next_runs.append(None)
        elif not _NUMERIC_SCHEDULE.fullmatch(job.schedule):
            next_runs.append(compute_next_run_at(job.schedule, now))
        else:
            if job.schedule not in schedules:
                schedules[job.schedule] = compute_next_run_at(job.schedule, now)
            next_runs.append(schedules[job.schedule])
    times = ARRAY(DateTime(timezone=True))
    advances = (
        func.unnest(
            literal([job.id for job in ready], ARRAY(BigInteger)),
            literal([job.schedule for job in ready], ARRAY(String)),
            literal([job.next_run_at for job in ready], times),
            literal(next_runs, times),
            literal([job.one_shot for job in ready], ARRAY(Boolean)),
        )
        .table_valued("id", "schedule", "previous_run", "next_run", "one_shot")
        .render_derived("advances")
    )
    won = set(
        await db.scalars(
            update(CronJob)
            .where(
                CronJob.id == advances.c.id,
                CronJob.schedule == advances.c.schedule,
                CronJob.next_run_at == advances.c.previous_run,
                CronJob.is_paused.is_(False),
            )
            .values(next_run_at=advances.c.next_run, is_paused=~advances.c.one_shot & advances.c.next_run.is_(None))
            .returning(CronJob.id)
        )
    )
    return [
        job
        for job, next_run in zip(ready, next_runs, strict=True)
        if job.id in won and (job.one_shot or next_run is not None)
    ]


async def delete_consumed_one_shots(db: AsyncSession, jobs: list[DueJob]) -> None:
    ids = [job.id for job in jobs if job.one_shot]
    if ids:
        await db.execute(delete(CronJob).where(id_in(CronJob.id, ids), CronJob.next_run_at.is_(None)))


async def delete_expired_jobs(db: AsyncSession, job_ids: set[int], now: datetime) -> None:
    await db.execute(delete(CronJob).where(id_in(CronJob.id, job_ids), CronJob.expires_at <= now))
