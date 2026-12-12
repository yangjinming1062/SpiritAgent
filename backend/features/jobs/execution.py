"""持久任务的认领、租约与结算。业务事务可原子登记工作或提交终态。"""

from collections.abc import Callable, Collection
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Literal
from uuid import uuid4

from infrastructure.backoff import backoff_for_poll
from infrastructure.database import SESSION_LOCAL
from infrastructure.models import id_in
from infrastructure.redact import storage_diagnostic
from sqlalchemy import DateTime, Integer, Select, String, bindparam, case, column, func, select, true, update, values
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased
from sqlalchemy.sql.dml import Update

from .models import DurableWorkItem

LEASE_SECONDS = 60
_LEASE = timedelta(seconds=LEASE_SECONDS)
_READY_STATES = ("pending", "retry")
_ACTIVE_STATES = ("leased", "retry")


@dataclass(frozen=True, slots=True)
class Work:
    id: int
    kind: str
    user_id: int
    subject_id: int
    key: str
    payload: dict | None
    attempt: int
    lease_token: str


@dataclass(frozen=True, slots=True)
class WorkTrigger:
    user_id: int
    subject_id: int
    key: str
    payload: dict | None = None
    not_before: datetime | None = None


@dataclass(frozen=True, slots=True)
class WorkResult:
    state: Literal["succeeded", "failed", "cancelled", "uncertain", "retry", "hold"]
    error: str | None = None
    retry_after: float | None = None
    on_settled: Callable[[AsyncSession], None] | None = None


async def enqueue_work(db: AsyncSession, kind: str, *triggers: WorkTrigger) -> set[tuple[int, int, str]]:
    """同一身份只登记一次。同一业务对象最多保留一次在途执行和一次后续触发。"""
    if not triggers:
        return set()
    item = DurableWorkItem
    rows = await db.execute(
        insert(item.__table__)
        .values(kind=kind, not_before=func.coalesce(bindparam("start_at", type_=DateTime(timezone=True)), func.now()))
        .on_conflict_do_nothing()
        .returning(item.user_id, item.subject_id, item.key),
        [
            {
                "user_id": trigger.user_id,
                "subject_id": trigger.subject_id,
                "key": trigger.key,
                "payload": trigger.payload,
                "start_at": trigger.not_before,
            }
            for trigger in triggers
        ],
    )
    return {(user_id, subject_id, key) for user_id, subject_id, key in rows}


def _ready_work() -> Select[tuple[int]]:
    item = DurableWorkItem
    active = aliased(DurableWorkItem)
    earlier_run = select(active.id).where(
        active.kind == item.kind,
        active.user_id == item.user_id,
        active.subject_id == item.subject_id,
        active.state.in_(_ACTIVE_STATES),
        active.id != item.id,
    )
    return (
        select(item.id)
        .where(
            item.state.in_(_READY_STATES),
            item.not_before <= func.now(),
            ~earlier_run.exists(),
        )
        .order_by(item.not_before, item.id)
        .with_for_update(skip_locked=True)
    )


async def claim_work(kind: str, *, target: tuple[int, int, str] | None = None, limit: int = 1) -> list[Work]:
    item = DurableWorkItem
    ready = _ready_work().where(item.kind == kind).limit(limit)
    if target is not None:
        user_id, subject_id, key = target
        ready = ready.where(item.user_id == user_id, item.subject_id == subject_id, item.key == key)
    return await _claim(ready)


async def claim_available_work(capacity: dict[str, int]) -> list[Work]:
    if not capacity:
        return []
    budgets = values(column("kind", String), column("slots", Integer), name="work_budgets").data(list(capacity.items()))
    candidates = (
        _ready_work().where(DurableWorkItem.kind == budgets.c.kind).limit(budgets.c.slots).lateral("work_candidates")
    )
    return await _claim(select(candidates.c.id).select_from(budgets.join(candidates, true())))


async def _claim(ready: Select[tuple[int]]) -> list[Work]:
    item = DurableWorkItem
    async with SESSION_LOCAL() as db:
        rows = (
            await db.execute(
                update(item)
                .where(item.id.in_(ready))
                .values(
                    state="leased",
                    lease_token=uuid4().hex,
                    lease_until=func.clock_timestamp() + _LEASE,
                    attempt=item.attempt + 1,
                )
                .returning(
                    item.id,
                    item.kind,
                    item.user_id,
                    item.subject_id,
                    item.key,
                    item.payload,
                    item.attempt,
                    item.lease_token,
                )
            )
        ).all()
        await db.commit()
    return [Work(*row) for row in rows]


def _named_work(kind: str, user_id: int, subject_id: int, key: str) -> Update:
    item = DurableWorkItem
    return update(item).where(
        item.kind == kind, item.user_id == user_id, item.subject_id == subject_id, item.key == key
    )


async def hold_work(db: AsyncSession, *, kind: str, user_id: int, subject_id: int, key: str) -> bool:
    item = DurableWorkItem
    paused = await db.scalar(
        _named_work(kind, user_id, subject_id, key)
        .where(item.state.in_(("pending", *_ACTIVE_STATES)), item.effects_started.is_(False))
        .values(state="held", lease_token=None, lease_until=None)
        .returning(item.id)
    )
    return paused is not None


async def wake_work(
    db: AsyncSession, *, kind: str, user_id: int, subject_id: int, key: str, resume_held: bool = False
) -> bool:
    """唤醒待执行的工作，只有显式恢复才解除暂停。"""
    item = DurableWorkItem
    states = ("held", *_READY_STATES) if resume_held else _READY_STATES
    woken = await db.scalar(
        _named_work(kind, user_id, subject_id, key)
        .where(item.state.in_(states))
        .values(
            state=case((item.state == "held", "pending"), else_=item.state),
            not_before=func.least(item.not_before, func.now()),
        )
        .returning(item.id)
    )
    return woken is not None


async def cancel_job_work(db: AsyncSession, *, kind: str, user_id: int, job_ids: Collection[int]) -> None:
    """只取消以任务 ID 为键、尚未产生外部副作用的执行。"""
    if not job_ids:
        return
    item = DurableWorkItem
    await db.execute(
        update(item)
        .where(
            item.kind == kind,
            item.user_id == user_id,
            id_in(item.subject_id, job_ids),
            item.key == item.subject_id.cast(String),
            item.state.in_(("held", "pending", *_ACTIVE_STATES)),
            item.effects_started.is_(False),
        )
        .values(state="cancelled", lease_token=None, lease_until=None, payload=None, error=None, finished_at=func.now())
    )


async def recover_leases(*, restart: bool = False) -> list[tuple[int, str, int, int]]:
    """安全阶段接续原工作。外部行为可能发生时保留未知结果。"""
    item = DurableWorkItem
    async with SESSION_LOCAL() as db:
        leased = update(item).where(item.state == "leased")
        if not restart:
            # 一次结算或连接卡顿期间仍可派发其他工作；被锁住的过期租约留给下一轮。
            expired = (
                select(item.id)
                .where(item.state == "leased", item.lease_until <= func.now())
                .with_for_update(skip_locked=True)
            )
            leased = leased.where(item.id.in_(expired))
        recovered = (
            await db.execute(
                leased.values(
                    state=case((item.effects_started, "uncertain"), else_="retry"),
                    lease_token=None,
                    lease_until=None,
                    not_before=func.now(),
                    finished_at=case((item.effects_started, func.now()), else_=None),
                    error=case((item.effects_started, "执行连接中断，外部结果尚未核实"), else_=None),
                ).returning(item.id, item.kind, item.user_id, item.subject_id, item.effects_started)
            )
        ).all()
        await db.commit()
    return [(row.id, row.kind, row.user_id, row.subject_id) for row in recovered if row.effects_started]


def _leased(work: Work) -> Update:
    item = DurableWorkItem
    return update(item).where(
        item.id == work.id,
        item.state == "leased",
        item.lease_token == work.lease_token,
        item.lease_until > func.clock_timestamp(),
    )


async def renew_work(work: Work) -> bool:
    async with SESSION_LOCAL() as db:
        renewed = await db.scalar(
            _leased(work).values(lease_until=func.clock_timestamp() + _LEASE).returning(DurableWorkItem.id)
        )
        await db.commit()
    return renewed is not None


async def begin_effects(work: Work, *, db: AsyncSession | None = None) -> bool:
    """副作用前登记边界。事务确认后才可执行外部操作。"""
    statement = (
        _leased(work)
        .where(DurableWorkItem.effects_started.is_(False))
        .values(effects_started=True)
        .returning(DurableWorkItem.id)
    )
    if db is not None:
        return await db.scalar(statement) is not None
    async with SESSION_LOCAL() as own_db:
        marked = await own_db.scalar(statement)
        await own_db.commit()
        return marked is not None


async def settle_work(db: AsyncSession, work: Work, result: WorkResult) -> str | None:
    item = DurableWorkItem
    values = {"lease_token": None, "lease_until": None, "error": storage_diagnostic(result.error, max_chars=512)}
    if result.state in ("retry", "hold"):
        values.update(
            state=case(
                (item.effects_started.is_(True), "uncertain"), else_="retry" if result.state == "retry" else "held"
            ),
            finished_at=case((item.effects_started.is_(True), func.now()), else_=None),
        )
        if result.state == "retry" or values["error"] is None:
            values["error"] = case(
                (item.effects_started.is_(True), "执行中断，外部结果尚未核实"), else_=values["error"]
            )
        if result.state == "retry":
            delay = result.retry_after
            if delay is None:
                delay = backoff_for_poll(work.attempt - 1, base_interval=2, max_interval=120)
            values["not_before"] = func.now() + timedelta(seconds=max(0, delay))
    else:
        values.update(state=result.state, finished_at=func.now())
        if result.state != "uncertain":
            values["payload"] = None
    settled = await db.scalar(_leased(work).values(**values).returning(item.state))
    if settled is not None and result.on_settled is not None:
        result.on_settled(db)
    return settled
