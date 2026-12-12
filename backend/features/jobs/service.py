"""任务身份和生命周期的事务内公共操作。"""

from collections.abc import Collection
from dataclasses import dataclass
from datetime import datetime, timedelta

from features.assets.service import ensure_assets_in_session, referenced_asset_paths
from infrastructure.job_models import JobRecord
from infrastructure.models import id_in
from infrastructure.text import utc_now
from sqlalchemy import ARRAY, BigInteger, Select, case, delete, func, literal, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.selectable import CTE

from .models import JobAsset, JobRequest

RETAINED_JOB_ASSET_ROLE = "retained"


@dataclass(frozen=True, slots=True)
class CompletedJob:
    revision: int
    finished_at: datetime
    updated_at: datetime


@dataclass(frozen=True)
class JobControl:
    id: int
    kind: str
    state: str
    stage: str
    revision: int
    cancel_requested: bool
    cleanup_pending: bool
    checkpoint: dict | None = None


async def owned_job_control(
    db: AsyncSession, user_id: int, job_id: int, *, lock: bool = False, include_checkpoint: bool = False
) -> JobControl | None:
    statement = select(
        JobRecord.id,
        JobRecord.kind,
        JobRecord.state,
        JobRecord.stage,
        JobRecord.revision,
        JobRecord.cancel_requested,
        JobRecord.cleanup_pending,
    ).where(JobRecord.user_id == user_id, JobRecord.id == job_id)
    if include_checkpoint:
        statement = statement.add_columns(JobRecord.checkpoint)
    if lock:
        statement = statement.with_for_update()
    row = (await db.execute(statement)).mappings().first()
    return JobControl(**row) if row else None


async def mark_jobs_for_cleanup(db: AsyncSession, user_id: int, job_ids: Collection[int], *, discard: bool) -> None:
    """业务已按 ID 锁定作业。外部取消尚未完成时保留原状态和资产。"""
    if not job_ids:
        return
    now = utc_now()
    statement = update(JobRecord).where(JobRecord.user_id == user_id, id_in(JobRecord.id, job_ids))
    if discard:
        statement = statement.values(
            state="cancelled",
            stage="discarded",
            finished_at=case((JobRecord.state == "cancelled", JobRecord.finished_at), else_=now),
        )
    else:
        statement = statement.values(cleanup_pending=True)
    await db.execute(statement.values(revision=JobRecord.revision + 1, updated_at=now))


async def remove_discarded_jobs(db: AsyncSession, user_id: int, job_ids: Collection[int]) -> None:
    await db.execute(
        delete(JobRecord).where(
            JobRecord.user_id == user_id,
            id_in(JobRecord.id, job_ids),
            JobRecord.state == "cancelled",
            JobRecord.stage == "discarded",
        )
    )


def completion_cte(user_id: int, job_id: int, expected_revision: int, checkpoint: dict) -> CTE:
    """固定的任务完成片段；由拥有业务结果的语句组合执行，守卫不向调用方开放。"""
    now = utc_now()
    return (
        update(JobRecord.__table__)
        .where(
            JobRecord.id == job_id,
            JobRecord.user_id == user_id,
            JobRecord.revision == expected_revision,
            JobRecord.state.in_(("queued", "running")),
            JobRecord.cancel_requested.is_(False),
            JobRecord.cleanup_pending.is_(False),
        )
        .values(
            state="succeeded",
            stage="complete",
            revision=JobRecord.revision + 1,
            error=None,
            checkpoint=checkpoint,
            finished_at=now,
            updated_at=now,
        )
        .returning(JobRecord.id.label("job_id"), JobRecord.revision, JobRecord.finished_at, JobRecord.updated_at)
        .cte("completed_job")
    )


@dataclass(frozen=True, slots=True)
class JobRequestBinding:
    job_id: int
    fingerprint: str


async def job_request_binding(db: AsyncSession, user_id: int, request_id: str) -> JobRequestBinding | None:
    row = (
        await db.execute(
            select(JobRequest.job_id, JobRequest.fingerprint).where(
                JobRequest.user_id == user_id, JobRequest.request_id == request_id
            )
        )
    ).one_or_none()
    return JobRequestBinding(*row) if row is not None else None


async def requested_job_id(
    db: AsyncSession, user_id: int, request_id: str, fingerprint: str | None = None
) -> int | None:
    binding = await job_request_binding(db, user_id, request_id)
    if binding is None:
        return None
    if fingerprint is not None and binding.fingerprint != fingerprint:
        raise ValueError("请求标识已用于不同的制作输入")
    return binding.job_id


async def bind_job_request(db: AsyncSession, user_id: int, job_id: int, request_id: str, fingerprint: str) -> None:
    inserted = await db.scalar(
        insert(JobRequest)
        .values(user_id=user_id, job_id=job_id, request_id=request_id, fingerprint=fingerprint)
        .on_conflict_do_nothing(constraint="uq_job_requests_user_request")
        .returning(JobRequest.job_id)
    )
    if inserted is None:
        existing = await requested_job_id(db, user_id, request_id, fingerprint)
        if existing != job_id:
            raise ValueError("请求标识已经绑定另一个工作项")


async def bind_job_assets(db: AsyncSession, user_id: int, job_id: int, paths: Collection[str], role: str) -> None:
    assets = await ensure_assets_in_session(db, user_id, paths)
    await bind_job_asset_ids(db, user_id, job_id, list(assets.values()), role)


async def bind_job_asset_ids(
    db: AsyncSession, user_id: int, job_id: int, asset_ids: Collection[int], role: str
) -> None:
    if asset_ids:
        ids = func.unnest(literal(sorted(set(asset_ids)), ARRAY(BigInteger))).column_valued("asset_id")
        await db.execute(
            insert(JobAsset)
            .from_select(
                ["user_id", "job_id", "asset_id", "role"],
                select(literal(user_id, BigInteger), literal(job_id, BigInteger), ids, literal(role)),
            )
            .on_conflict_do_nothing(constraint="uq_job_assets_role")
        )


async def replace_job_assets(
    db: AsyncSession, user_id: int, job_id: int, paths: Collection[str], role: str
) -> set[str]:
    """同步所属任务的一组引用，返回本事务释放的路径。"""
    assets = await ensure_assets_in_session(db, user_id, paths)
    await bind_job_asset_ids(db, user_id, job_id, list(assets.values()), role)
    removed = delete(JobAsset).where(JobAsset.user_id == user_id, JobAsset.job_id == job_id, JobAsset.role == role)
    if assets:
        removed = removed.where(~id_in(JobAsset.asset_id, assets.values()))
    released = removed.returning(JobAsset.asset_id).cte("released")
    return await referenced_asset_paths(db, user_id, select(released.c.asset_id))


async def job_asset_paths(db: AsyncSession, user_id: int, candidates: set[int] | None = None) -> set[str]:
    ids = (
        select(JobAsset.asset_id)
        .join(JobRecord, JobRecord.id == JobAsset.job_id)
        .where(
            JobAsset.user_id == user_id,
            or_(
                JobAsset.role == RETAINED_JOB_ASSET_ROLE,
                JobRecord.cleanup_pending.is_(True),
                JobRecord.finished_at.is_(None),
                JobRecord.finished_at >= utc_now() - timedelta(days=7),
            ),
        )
    )
    return await referenced_asset_paths(db, user_id, ids, candidates=candidates)


async def cleanup_job_assets(db: AsyncSession, user_id: int) -> set[str]:
    now = utc_now()
    completed = (
        JobRecord.user_id == user_id,
        JobRecord.state.in_(("succeeded", "failed", "cancelled")),
        JobRecord.cleanup_pending.is_(False),
        JobRecord.finished_at < now - timedelta(days=7),
    )
    expired = (JobAsset.job_id.in_(select(JobRecord.id).where(*completed)), JobAsset.role != RETAINED_JOB_ASSET_ROLE)
    released = delete(JobAsset).where(*expired).returning(JobAsset.asset_id).cte("released")
    paths = await referenced_asset_paths(db, user_id, select(released.c.asset_id))
    clear_error = (JobRecord.finished_at < now - timedelta(days=90)) & JobRecord.error.is_not(None)
    await db.execute(
        update(JobRecord)
        .where(*completed, or_(JobRecord.checkpoint.is_not(None), clear_error))
        .values(checkpoint=None, error=case((clear_error, None), else_=JobRecord.error))
    )
    return paths


def settled_job_ids() -> Select[tuple[int]]:
    """内部保留期按物理任务的终态判定，涵盖未公开作品。"""
    jobs = JobRecord.__table__.c
    return select(jobs.id).where(jobs.state.in_(("succeeded", "failed", "cancelled")), jobs.cleanup_pending.is_(False))


async def owned_job_kind(db: AsyncSession, user_id: int, job_id: int) -> str | None:
    return await db.scalar(select(JobRecord.kind).where(JobRecord.id == job_id, JobRecord.user_id == user_id))
