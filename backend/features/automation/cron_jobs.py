from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from croniter import croniter
from infrastructure.database import SESSION_LOCAL
from infrastructure.domain_locks import lock_domain
from infrastructure.logger import get_logger
from infrastructure.text import utc_now
from runtime.memory_scope import MemoryScope, validate_memory_scope
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from features.automation.models import CRON_NAME_MAX_LENGTH, CRON_SCHEDULE_MAX_LENGTH, CronJob
from features.conversation.automation_queries import create_task_conversation, owned_task_conversation_id

logger = get_logger(__name__)

SPECIAL_CRON_KIND = "special"
STANDARD_CRON_KIND = "standard"
_CRON_KINDS = frozenset({SPECIAL_CRON_KIND, STANDARD_CRON_KIND})
_JOB_IMMUTABLE_FIELDS = frozenset({"id", "user_id", "conversation_id", "system_preset_id"})
_INTENT_INVALIDATING_FIELDS = ("prompt", "schedule", "kind", "expires_at", "is_paused", "requires_desktop")
JobIntentInvalidator = Callable[[AsyncSession, int, int], Awaitable[None]]
_invalidate_job_intents: JobIntentInvalidator | None = None


@dataclass(frozen=True, slots=True)
class StandardTurnInput:
    name: str
    prompt: str
    conversation_id: int | None
    expires_at: datetime | None


def set_job_intent_invalidator(fn: JobIntentInvalidator) -> None:
    global _invalidate_job_intents
    _invalidate_job_intents = fn


async def _invalidate_intents(db: AsyncSession, user_id: int, job_id: int) -> None:
    if _invalidate_job_intents is None:
        raise RuntimeError("Cron job intent invalidator is not registered")
    await _invalidate_job_intents(db, user_id, job_id)


def _validate_kind(kind: str, scope: MemoryScope) -> str:
    normalized = (kind or "").strip().lower()
    if normalized not in _CRON_KINDS:
        raise ValueError("kind must be one of: special, standard")
    if normalized == SPECIAL_CRON_KIND and scope.system_preset_id != "companion":
        raise ValueError("Special jobs require the companion preset")
    return normalized


def _validate_job_text(name: str | None, schedule: str | None) -> None:
    for field, value, limit in (("name", name, CRON_NAME_MAX_LENGTH), ("schedule", schedule, CRON_SCHEDULE_MAX_LENGTH)):
        if value is None:
            continue
        if len(value) > limit:
            raise ValueError(f"{field} must be at most {limit} characters")
        if "\x00" in value:
            raise ValueError(f"{field} must not contain NUL characters")


def _validate_job_prompt(prompt: object) -> None:
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError("prompt 必须包含任务内容，例如“整理今天的待办事项”。")
    if "\x00" in prompt:
        raise ValueError("任务内容不能包含空字符，请移除后重新保存")


def compute_next_run_at(schedule: str, base: datetime) -> datetime | None:
    try:
        # croniter 保留 base 的 tzinfo——aware 进 aware 出。
        return croniter(schedule, base).get_next(datetime)
    except Exception as exc:  # croniter 的公开异常集合随版本变化，非法表达式统一转为暂停任务
        logger.error("Invalid cron expression", extra={"schedule": schedule, "error": str(exc)})
        return None


def _refresh_schedule(job: CronJob) -> None:
    next_run = compute_next_run_at(job.schedule, utc_now())
    if next_run is None:
        job.is_paused = True
        job.next_run_at = None
    else:
        job.next_run_at = next_run


async def _get_scoped_job(db: AsyncSession, scope: MemoryScope, job_id: int) -> CronJob | None:
    return await db.scalar(
        select(CronJob).where(
            CronJob.id == job_id, CronJob.user_id == scope.user_id, CronJob.system_preset_id == scope.system_preset_id
        )
    )


async def create_job(
    scope: MemoryScope,
    prompt: str,
    schedule: str,
    name: str = "cron job",
    one_shot: bool = False,
    kind: str = STANDARD_CRON_KIND,
    expires_at: datetime | None = None,
    *,
    requires_desktop: bool = False,
) -> dict[str, Any]:
    async with SESSION_LOCAL() as db:
        job = await create_job_in_session(
            db, scope, prompt, schedule, name, one_shot, kind, expires_at, requires_desktop=requires_desktop
        )
        await db.commit()
        return job


async def create_job_in_session(
    db: AsyncSession,
    scope: MemoryScope,
    prompt: str,
    schedule: str,
    name: str = "cron job",
    one_shot: bool = False,
    kind: str = STANDARD_CRON_KIND,
    expires_at: datetime | None = None,
    *,
    next_run_at: datetime | None = None,
    requires_desktop: bool = False,
) -> dict[str, Any]:
    """在调用方事务内创建任务；一次性业务安排可指定准确的受理时刻。"""
    normalized_kind = _validate_kind(kind, scope)
    if requires_desktop and normalized_kind != SPECIAL_CRON_KIND:
        raise ValueError("requires_desktop applies only to a special companion schedule")
    _validate_job_prompt(prompt)
    _validate_job_text(name, schedule)
    validate_memory_scope(scope)
    user_id = scope.user_id
    if next_run_at is not None and (not one_shot or next_run_at.utcoffset() is None):
        raise ValueError("Explicit run time requires a one-shot job and a timezone")
    await lock_domain(db, user_id, "automation")
    job = CronJob(
        user_id=user_id,
        system_preset_id=scope.system_preset_id,
        name=name,
        schedule=schedule,
        prompt=prompt,
        kind=normalized_kind,
        requires_desktop=requires_desktop,
        is_paused=False,
        one_shot=one_shot,
        expires_at=expires_at,
    )
    if next_run_at is None:
        _refresh_schedule(job)
    else:
        job.next_run_at = next_run_at
    if normalized_kind == STANDARD_CRON_KIND:
        job.conversation_id = await create_task_conversation(db, user_id, name)
    db.add(job)
    await db.flush()
    return job.to_dict()


async def get_job(scope: MemoryScope, job_id: int) -> dict[str, Any] | None:
    validate_memory_scope(scope)
    async with SESSION_LOCAL() as db:
        job = await _get_scoped_job(db, scope, job_id)
        return job.to_dict() if job else None


async def read_standard_turn(db: AsyncSession, user_id: int, job_id: int) -> StandardTurnInput | None:
    """调度锁内读取仍能执行的周期任务及其当前输入。"""
    row = (
        await db.execute(
            select(CronJob.name, CronJob.prompt, CronJob.conversation_id, CronJob.expires_at).where(
                CronJob.id == job_id,
                CronJob.user_id == user_id,
                CronJob.kind == STANDARD_CRON_KIND,
                CronJob.is_paused.is_(False),
            )
        )
    ).one_or_none()
    return StandardTurnInput(*row) if row is not None else None


async def list_jobs(
    scope: MemoryScope, include_paused: bool = False, *, cursor: int | None = None
) -> tuple[list[dict[str, Any]], int | None]:
    validate_memory_scope(scope)
    async with SESSION_LOCAL() as db:
        stmt = select(CronJob).where(
            CronJob.user_id == scope.user_id, CronJob.system_preset_id == scope.system_preset_id
        )
        if not include_paused:
            stmt = stmt.where(CronJob.is_paused.is_(False))
        if cursor is not None:
            stmt = stmt.where(CronJob.id < cursor)
        page_size = 32
        jobs = (await db.scalars(stmt.order_by(CronJob.id.desc()).limit(page_size + 1))).all()
        return [job.to_dict() for job in jobs[:page_size]], jobs[page_size - 1].id if len(jobs) > page_size else None


async def update_job(scope: MemoryScope, job_id: int, updates: dict[str, Any]) -> dict[str, Any] | None:
    if "kind" in updates:
        updates["kind"] = _validate_kind(updates["kind"], scope)
    if "prompt" in updates:
        _validate_job_prompt(updates["prompt"])
    _validate_job_text(updates.get("name"), updates.get("schedule"))
    validate_memory_scope(scope)
    user_id = scope.user_id
    async with SESSION_LOCAL() as db:
        await lock_domain(db, user_id, "automation")
        job = await _get_scoped_job(db, scope, job_id)
        if not job:
            return None
        previous_intent = tuple(getattr(job, field) for field in _INTENT_INVALIDATING_FIELDS)
        if updates.get("requires_desktop") and updates.get("kind", job.kind) != SPECIAL_CRON_KIND:
            raise ValueError("requires_desktop applies only to a special companion schedule")
        for key, value in updates.items():
            if key in _JOB_IMMUTABLE_FIELDS or not hasattr(job, key):
                continue
            setattr(job, key, value)
        if "schedule" in updates or "is_paused" in updates and not job.one_shot:
            _refresh_schedule(job)
        if job.kind == STANDARD_CRON_KIND:
            job.requires_desktop = False
        if job.kind == STANDARD_CRON_KIND and job.conversation_id is None:
            job.conversation_id = await create_task_conversation(db, user_id, job.name)
        elif job.kind == SPECIAL_CRON_KIND:
            job.conversation_id = None
        if previous_intent != tuple(getattr(job, field) for field in _INTENT_INVALIDATING_FIELDS):
            await _invalidate_intents(db, user_id, job.id)
        await db.commit()
        return job.to_dict()


async def remove_job(scope: MemoryScope, job_id: int) -> bool:
    validate_memory_scope(scope)
    user_id = scope.user_id
    async with SESSION_LOCAL() as db:
        await lock_domain(db, user_id, "automation")
        job = await _get_scoped_job(db, scope, job_id)
        if not job:
            return False
        await _invalidate_intents(db, user_id, job.id)
        await db.delete(job)
        await db.commit()
        return True


async def resolve_job_conversation(
    db: AsyncSession, user_id: int, job_id: int | None, conversation_id: int | None, name: str
) -> int:
    """在同一事务检查会话归属、补建缺失会话，并回写仍在调度的周期任务。"""
    if conversation_id is not None:
        existing = await owned_task_conversation_id(db, user_id, conversation_id)
        if existing is not None:
            return existing
    created_id = await create_task_conversation(db, user_id, name)
    if job_id is not None:
        await db.execute(
            update(CronJob).where(CronJob.id == job_id, CronJob.user_id == user_id).values(conversation_id=created_id)
        )
    return created_id
