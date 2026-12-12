"""一个派发器轮询各业务队列，执行阶段由业务处理器负责。"""

import asyncio
from collections.abc import Awaitable, Callable

from infrastructure.async_io import cancel_and_wait
from infrastructure.correlation import begin_local_scope
from infrastructure.database import SESSION_LOCAL, transient_database_error
from infrastructure.logger import get_logger
from runtime.background import BackgroundTask, TaskScope
from runtime.user_maintenance import is_user_in_maintenance, user_request_scope
from sqlalchemy.exc import SQLAlchemyError

from .execution import (
    LEASE_SECONDS,
    Work,
    WorkResult,
    claim_available_work,
    claim_work,
    recover_leases,
    renew_work,
    settle_work,
)

WorkHandler = Callable[[Work], Awaitable[WorkResult]]
logger = get_logger(__name__)
_POLL_SECONDS = 1
_RENEW_SECONDS = 15
_STORAGE_RETRY_SECONDS = 2
_PER_KIND_CONCURRENCY = 12

_POLLER = BackgroundTask("jobs.durable_work.dispatcher")
_TASKS = TaskScope[tuple[str, int, int, str]]("jobs.durable_work")
_CLAIM_LOCK = asyncio.Lock()
_HANDLERS: dict[str, WorkHandler] = {}
_SETTLE_ON_MAINTENANCE: frozenset[str] = frozenset()
_accepting = False


def configure_work(handlers: dict[str, WorkHandler], *, settle_on_maintenance: frozenset[str] = frozenset()) -> None:
    global _SETTLE_ON_MAINTENANCE
    _HANDLERS.clear()
    _HANDLERS.update(handlers)
    _SETTLE_ON_MAINTENANCE = settle_on_maintenance


def _fields(work: Work) -> dict[str, str | int]:
    return {
        "work_id": work.id,
        "kind": work.kind,
        "user_id": work.user_id,
        "subject_id": work.subject_id,
        "work_key": work.key,
        "attempt": work.attempt,
    }


async def _heartbeat(work: Work, runner: asyncio.Task) -> None:
    loop = asyncio.get_running_loop()
    last_renewed = loop.time()
    delay = _RENEW_SECONDS
    while True:
        await asyncio.sleep(delay)
        try:
            async with asyncio.timeout(_STORAGE_RETRY_SECONDS):
                renewed = await renew_work(work)
        except (OSError, SQLAlchemyError):
            if loop.time() - last_renewed < LEASE_SECONDS - _STORAGE_RETRY_SECONDS:
                delay = _STORAGE_RETRY_SECONDS
                continue
        except Exception:
            logger.exception("Durable work heartbeat failed", extra=_fields(work))
        else:
            if renewed:
                last_renewed = loop.time()
                delay = _RENEW_SECONDS
                continue
        logger.warning("Durable work lease lost", extra=_fields(work))
        runner.cancel("durable_work_lease_lost")
        return


async def _store_result(work: Work, result: WorkResult) -> None:
    while True:
        try:
            async with asyncio.timeout(10), SESSION_LOCAL() as db:
                state = await settle_work(db, work, result)
                await db.commit()
            break
        except Exception as exc:
            details = {**_fields(work), "result": result.state, "error_type": type(exc).__name__}
            if transient_database_error(exc):
                logger.warning("Durable work outcome awaits storage", extra=details)
                await asyncio.sleep(_STORAGE_RETRY_SECONDS)
                continue
            # 结算回调或数据永久无效时保留工作与原结果，不能无限续租或重跑业务。
            if result.state == "uncertain" and result.on_settled is None:
                raise
            logger.error("Durable work settlement requires reconciliation", extra=details)
            result = WorkResult("uncertain", error=f"settlement_{result.state}: {type(exc).__name__}")
    if state is None:
        logger.info("Durable work outcome no longer owns the lease", extra={**_fields(work), "result": result.state})
    elif state in ("failed", "uncertain"):
        logger.warning("Durable work settled with incomplete result", extra={**_fields(work), "result": state})


async def _run_claimed(work: Work, handler: WorkHandler) -> None:
    begin_local_scope()
    runner = asyncio.current_task()
    assert runner is not None
    heartbeat = asyncio.create_task(_heartbeat(work, runner))
    result: WorkResult | None = None
    try:
        async with user_request_scope(work.user_id) as allowed:
            try:
                result = await handler(work) if allowed else WorkResult("retry", retry_after=5)
            except Exception as exc:
                logger.exception("Durable work handler failed", extra=_fields(work))
                result = WorkResult("retry", error=type(exc).__name__)
            await _store_result(work, result)
    except asyncio.CancelledError:
        try:
            async with asyncio.timeout(_STORAGE_RETRY_SECONDS):
                await _store_result(work, result or WorkResult("retry", retry_after=0))
        except (OSError, SQLAlchemyError):
            logger.warning("Durable work will be recovered after lease expiry", extra=_fields(work), exc_info=True)
        raise
    finally:
        await cancel_and_wait((heartbeat,))


def _running_subject(subject: tuple[str, int, int]) -> asyncio.Task[None] | None:
    for identity in _TASKS:
        if identity[:3] == subject and (task := _TASKS.running(identity)) is not None:
            return task
    return None


async def _launch(work: Work, handler: WorkHandler) -> asyncio.Task[None] | None:
    subject = work.kind, work.user_id, work.subject_id
    identity = (*subject, work.key)
    if (
        _accepting
        and not is_user_in_maintenance(work.user_id)
        and _running_subject(subject) is None
        and _TASKS.spawn(
            identity,
            lambda: _run_claimed(work, handler),
            name=f"jobs.durable_work:{work.kind}:{work.id}",
            user_id=work.user_id,
            cancel_on_maintenance=work.kind not in _SETTLE_ON_MAINTENANCE,
        )
    ):
        return _TASKS.running(identity)
    # 暂停后立即恢复等交错可能在上个协程退出前重新认领。
    async with asyncio.timeout(_STORAGE_RETRY_SECONDS):
        await _store_result(work, WorkResult("retry", retry_after=1))
    return None


async def run_work(kind: str, user_id: int, subject_id: int, key: str, handler: WorkHandler) -> bool:
    """需要立即读取领域结果时，等待同一工作收尾或认领它。"""
    identity = kind, user_id, subject_id, key
    async with _CLAIM_LOCK:
        task = _TASKS.running(identity)
        if task is None:
            if not _accepting or sum(item[0] == kind for item in _TASKS) >= _PER_KIND_CONCURRENCY:
                return False
            async with asyncio.timeout(5):
                work = await claim_work(kind, target=(user_id, subject_id, key))
            task = await _launch(work[0], handler) if work else None
    if task is None:
        return False
    await asyncio.shield(task)
    return True


async def cancel_running_work(
    kind: str, user_id: int, subject_id: int, *, message: str = "durable_work_interrupted"
) -> None:
    await cancel_and_wait((_running_subject((kind, user_id, subject_id)),), message=message)


async def _recover(*, restart: bool = False) -> None:
    for work_id, kind, user_id, subject_id in await recover_leases(restart=restart):
        logger.error(
            "Durable work requires outcome reconciliation",
            extra={"work_id": work_id, "kind": kind, "user_id": user_id, "subject_id": subject_id},
        )


async def _dispatch() -> None:
    while _accepting:
        begin_local_scope()
        try:
            async with _CLAIM_LOCK:
                capacity = dict.fromkeys(_HANDLERS, _PER_KIND_CONCURRENCY)
                for kind, _, _, _ in _TASKS:
                    capacity[kind] -= 1
                async with asyncio.timeout(5):
                    await _recover()
                    claimed = await claim_available_work({kind: slots for kind, slots in capacity.items() if slots > 0})
                for work in claimed:
                    await _launch(work, _HANDLERS[work.kind])
        except Exception:
            logger.exception("Durable work dispatch failed; retrying")
        await asyncio.sleep(_POLL_SECONDS)


async def start_work() -> None:
    global _accepting
    if _accepting:
        return
    await _recover(restart=True)
    _accepting = True
    _POLLER.start(_dispatch())


async def stop_work() -> None:
    global _accepting
    _accepting = False
    await _POLLER.stop()


async def drain_work() -> None:
    await _TASKS.drain()
