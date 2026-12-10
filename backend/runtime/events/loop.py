"""WS 事件 outbox 存储回路：认领、重试、死信、LISTEN/NOTIFY 专线与投递确认。本模块不认识具体业务处理器；交付语义（原子认领、指数退避、超限死信）与事件表结构只在这里。"""

import asyncio
import contextlib
import random
import secrets
from collections.abc import Callable, Collection, Coroutine
from datetime import datetime, timedelta
from functools import partial
from typing import Any

import asyncpg
from infrastructure.async_io import cancel_and_wait
from infrastructure.correlation import begin_local_scope
from infrastructure.database import SESSION_LOCAL
from infrastructure.library_visibility import library_work
from infrastructure.logger import get_logger
from infrastructure.redact import storage_diagnostic
from infrastructure.text import utc_now
from sqlalchemy import Row, and_, func, or_, select, update
from sqlalchemy.sql.elements import ColumnElement

from runtime.background import BackgroundTask, TaskScope
from runtime.desktop.connection import MANAGER, remote_event_types, set_event_loop_hooks
from runtime.events.models import WSEvent

logger = get_logger(__name__)

WS_EVENT_CLAIM_BATCH_SIZE = 100
MAX_OUTBOX_RETRIES = 5  # 超过即转入 FAILED 死信状态
STALE_LOCK_TIMEOUT_SECONDS = 60
MAX_BACKOFF_SECONDS = 60
_LISTEN_HEARTBEAT_SECONDS = 15.0
_LISTEN_HEARTBEAT_TIMEOUT_SECONDS = 5.0
_RECONNECT_DELAY_SECONDS = 5.0
_WAKEUP_WAIT_TIMEOUT_SECONDS = 60.0
WORKER_ID = f"worker-{secrets.token_hex(4)}"  # 进程唯一，用于原子锁追踪

InternalEventHandler = Callable[[int, dict[str, Any]], Coroutine[Any, Any, None]]
DurableEventHandler = Callable[[int, int, dict[str, Any]], Coroutine[Any, Any, None]]

# 需要进程内处理器的事件类型及其处理器；由装配层在应用导入期注册（bootstrap/registrations.py），先于事件回路启动
_handlers: dict[str, InternalEventHandler] = {}
_durable_handlers: dict[str, DurableEventHandler] = {}

_EVENT_TASKS = TaskScope[tuple[str, int, int]]("events.handlers")
_GATEWAY_ACKS: set[int] = set()
_GATEWAY_ACK_LOCK = asyncio.Lock()


def register_internal_event_handler(event_type: str, handler: InternalEventHandler) -> None:
    _handlers[event_type] = handler


def register_durable_event_handler(event_type: str, handler: DurableEventHandler) -> None:
    """业务完成后才确认，处理器按事件 ID 或稳定业务键幂等重投。"""
    _durable_handlers[event_type] = handler


_WAKEUP = asyncio.Event()

_EVENT_LOOP = BackgroundTask("event_store.event_loop")


async def interrupt_user_event_tasks(user_id: int, *event_types: str) -> int:
    pending = [
        task
        for key in tuple(_EVENT_TASKS)
        if key[1] == user_id and key[0] in event_types and (task := _EVENT_TASKS.running(key)) is not None
    ]
    await cancel_and_wait(pending)
    return len(pending)


async def drain_event_tasks() -> None:
    await _EVENT_TASKS.drain()


def compute_backoff(retry_count: int) -> timedelta:
    """指数退避叠加等比抖动（Equal Jitter），避免多副本同步唤醒重投导致尖峰。"""
    base = min(MAX_BACKOFF_SECONDS, 2**retry_count)
    half = base / 2
    return timedelta(seconds=random.uniform(half, base))


async def _recover_stale_locks() -> None:
    """恢复超过 STALE_LOCK_TIMEOUT_SECONDS 仍处于 PROCESSING 的僵尸锁行。"""
    cutoff = utc_now() - timedelta(seconds=STALE_LOCK_TIMEOUT_SECONDS)
    stale = select(WSEvent.id).where(WSEvent.status == "PROCESSING", WSEvent.locked_at < cutoff)
    # 当前单实例持有的任务可能仍在等待模型；重启后新进程会回收原 worker 的认领。
    running = [key[2] for key in _EVENT_TASKS if key[0] in _durable_handlers and _EVENT_TASKS.running(key)]
    if running:
        stale = stale.where(~and_(WSEvent.locked_by == WORKER_ID, WSEvent.id.in_(running)))
    async with SESSION_LOCAL() as db:
        await db.execute(
            update(WSEvent)
            .where(WSEvent.id.in_(stale.with_for_update(skip_locked=True)))
            .values(status="PENDING", locked_by=None, locked_at=None)
        )
        await db.commit()


def _dispatchable(user_ids: list[int]) -> ColumnElement[bool]:
    return or_(
        WSEvent.event_type.in_((*_handlers, *_durable_handlers)),
        WSEvent.user_id.in_(MANAGER.local_user_ids()),
        and_(WSEvent.user_id.in_(user_ids), WSEvent.event_type.in_(remote_event_types())),
    )


async def _retry_wait(scan_started_at: datetime) -> float:
    user_ids = MANAGER.event_user_ids()
    if not user_ids and not (_handlers or _durable_handlers):
        return _WAKEUP_WAIT_TIMEOUT_SECONDS
    async with SESSION_LOCAL() as db:
        retry_at = await db.scalar(
            select(func.min(WSEvent.next_retry_at)).where(
                _dispatchable(user_ids),
                WSEvent.status == "PENDING",
                WSEvent.next_retry_at > scan_started_at,
            )
        )
    if retry_at is None:
        return _WAKEUP_WAIT_TIMEOUT_SECONDS
    return min(_WAKEUP_WAIT_TIMEOUT_SECONDS, max(0.0, (retry_at - utc_now()).total_seconds()))


async def _claim_pending_events(local_user_ids: list[int]) -> list[Row]:
    """以原子锁认领待投递事件，按创建顺序返回（UPDATE ... RETURNING 不保证顺序）。"""
    now = utc_now()
    async with SESSION_LOCAL() as db:
        subq = (
            select(WSEvent.id)
            .where(
                _dispatchable(local_user_ids),
                WSEvent.status == "PENDING",
                WSEvent.next_retry_at <= now,
            )
            .order_by(WSEvent.created_at, WSEvent.id)
            .limit(WS_EVENT_CLAIM_BATCH_SIZE)
            .with_for_update(skip_locked=True)
            .scalar_subquery()
        )
        rows = (
            await db.execute(
                update(WSEvent)
                .where(WSEvent.id.in_(subq))
                .values(status="PROCESSING", locked_by=WORKER_ID, locked_at=now)
                .returning(
                    WSEvent.id,
                    WSEvent.event_type,
                    WSEvent.payload,
                    WSEvent.user_id,
                    WSEvent.created_at,
                    WSEvent.retry_count,
                    WSEvent.library_work_id,
                )
            )
        ).all()
        await db.commit()
    return sorted(rows, key=lambda row: (row.created_at, row.id))


async def _mark_events_delivered(event_ids: list[int]) -> None:
    if not event_ids:
        return
    now = utc_now()
    async with SESSION_LOCAL() as db:
        await db.execute(
            update(WSEvent)
            .where(WSEvent.id.in_(event_ids), WSEvent.status != "DELIVERED")
            .values(status="DELIVERED", delivered_at=now, locked_by=None, error_message=None)
        )
        await db.commit()


async def _mark_event_failure(event_id: int, current_retries: int, error: str, *, wake: bool = False) -> None:
    now = utc_now()
    diagnostic = storage_diagnostic(error, max_chars=500)
    new_retry_count = current_retries + 1
    if new_retry_count >= MAX_OUTBOX_RETRIES:
        # FAILED 是终态死信，按 created_at 由 GC 清理，重试时间取当前时刻。
        new_status = "FAILED"
        next_retry = now
    else:
        new_status = "PENDING"
        next_retry = now + compute_backoff(current_retries)

    async with SESSION_LOCAL() as db:
        result = await db.execute(
            update(WSEvent)
            .where(WSEvent.id == event_id, WSEvent.status == "PROCESSING", WSEvent.locked_by == WORKER_ID)
            .values(
                status=new_status,
                retry_count=new_retry_count,
                next_retry_at=next_retry,
                locked_by=None,
                locked_at=None,
                error_message=diagnostic,
            )
            .returning(WSEvent.event_type, WSEvent.user_id)
        )
        await db.commit()
    if (event := result.one_or_none()) is None:
        return
    if new_status == "PENDING":
        if wake:
            _WAKEUP.set()
    else:
        logger.error(
            "outbox event reached dead letter state",
            extra={
                "event_id": event_id,
                "event_type": event.event_type,
                "user_id": event.user_id,
                "worker_id": WORKER_ID,
                "retries": new_retry_count,
                "error": diagnostic,
            },
        )


async def _defer_backpressure(event_ids: list[int]) -> None:
    if not event_ids:
        return
    async with SESSION_LOCAL() as db:
        await db.execute(
            update(WSEvent)
            .where(WSEvent.id.in_(event_ids), WSEvent.status == "PROCESSING", WSEvent.locked_by == WORKER_ID)
            .values(
                status="PENDING",
                next_retry_at=utc_now() + compute_backoff(0),
                locked_by=None,
                locked_at=None,
                error_message="Waiting for a gateway with queue capacity",
            )
        )
        await db.commit()


async def _publish_internal_event(event_type: str, event_id: int, user_id: int, payload: dict) -> None:
    try:
        # 业务确认独立结算；网关丢失这次刷新时须回源取快照。
        await MANAGER.publish_event(user_id, event_type, payload)
    except Exception:
        logger.warning(
            "internal event client notification deferred to snapshot",
            extra={"event_id": event_id, "event_type": event_type, "user_id": user_id},
            exc_info=True,
        )


async def _consume_durable(
    event_type: str, event_id: int, user_id: int, payload: dict, retries: int, work_id: int | None
) -> None:
    try:
        await _durable_handlers[event_type](event_id, user_id, payload)
    except Exception as exc:
        logger.exception(
            "durable outbox handler failed",
            extra={"event_type": event_type, "event_id": event_id, "user_id": user_id, "attempt": retries + 1},
        )
        await _mark_event_failure(event_id, retries, str(exc), wake=True)
        return
    # 取消或进程中断保留 PROCESSING 供恢复。提交之后、确认之前的崩溃会重放同一事件。
    await _mark_events_delivered([event_id])
    if work_id is None and event_type in remote_event_types():
        await _publish_internal_event(event_type, event_id, user_id, payload)


async def _flush_gateway_delivered() -> None:
    """将所有已由 writer 成功送达客户端的 Outbox 事件批量标记为 DELIVERED。"""
    for user_id in MANAGER.event_user_ids():
        for dispatcher in MANAGER.event_dispatchers(user_id):
            _GATEWAY_ACKS.update(dispatcher.drain_delivered_ids())
    await _persist_gateway_acks()


async def _persist_gateway_acks(event_ids: Collection[int] = ()) -> None:
    # 连接关闭会移除 writer，确认由回路接管并保存到数据库提交成功。
    _GATEWAY_ACKS.update(event_ids)
    async with _GATEWAY_ACK_LOCK:
        if _GATEWAY_ACKS:
            batch = list(_GATEWAY_ACKS)
            await _mark_events_delivered(batch)
            _GATEWAY_ACKS.difference_update(batch)


async def _periodic_flusher_loop() -> None:
    while True:
        await asyncio.sleep(1.0)
        try:
            await _flush_gateway_delivered()
        except Exception:
            logger.warning(
                "outbox gateway acknowledgements await storage",
                extra={"pending_acks": len(_GATEWAY_ACKS), "worker_id": WORKER_ID},
                exc_info=True,
            )


async def _listen_heartbeat(conn: asyncpg.Connection) -> None:
    """有界探活 LISTEN 专线，半开连接终止后唤醒主回路重连。"""
    while not conn.is_closed():
        await asyncio.sleep(_LISTEN_HEARTBEAT_SECONDS)
        try:
            await conn.execute("SELECT 1", timeout=_LISTEN_HEARTBEAT_TIMEOUT_SECONDS)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.warning("WS event loop LISTEN heartbeat failed", exc_info=True)
            conn.terminate()
            _WAKEUP.set()
            return


async def ws_event_loop(dsn: str) -> None:
    """基于 PostgreSQL LISTEN/NOTIFY 的 outbox 派发：进程持有专用 asyncpg 连接（被 LISTEN pin 住）；连接出错或被服务端断开后 5s 重连，避免 PG 重启/网络抖动让派发器失聪。"""
    logger.info("Starting background WS event loop with PG LISTEN/NOTIFY.")

    def _listener(_conn: asyncpg.Connection, _pid: int, _channel: str, _payload: str) -> None:
        _WAKEUP.set()

    def _on_terminated(_conn: asyncpg.Connection) -> None:
        # 唤醒等待中的派发轮次，让循环立即发现断线并重连
        _WAKEUP.set()

    flusher_task = asyncio.create_task(_periodic_flusher_loop())
    try:
        while True:
            try:
                conn = await asyncpg.connect(dsn)
                try:
                    conn.add_termination_listener(_on_terminated)
                    await conn.add_listener("ws_events_channel", _listener)
                    # 首轮不等唤醒：启动前或断线期间提交的事件没有送达本连接的通知
                    heartbeat_task = asyncio.create_task(_listen_heartbeat(conn), name="event_store.listen-heartbeat")
                    try:
                        while not conn.is_closed():
                            _WAKEUP.clear()
                            scan_started_at = utc_now()
                            await _process_events()
                            if not conn.is_closed() and not _WAKEUP.is_set():
                                timeout = await _retry_wait(scan_started_at)
                                if timeout:
                                    with contextlib.suppress(TimeoutError):
                                        await asyncio.wait_for(_WAKEUP.wait(), timeout=timeout)
                    finally:
                        await cancel_and_wait((heartbeat_task,))
                        with contextlib.suppress(Exception):
                            async with asyncio.timeout(_LISTEN_HEARTBEAT_TIMEOUT_SECONDS):
                                await conn.remove_listener("ws_events_channel", _listener)
                finally:
                    await conn.close(timeout=_LISTEN_HEARTBEAT_TIMEOUT_SECONDS)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning(
                    "WS event loop connection failed, reconnecting in %ss", _RECONNECT_DELAY_SECONDS, exc_info=True
                )
            else:
                logger.warning("WS event loop LISTEN connection closed, reconnecting in %ss", _RECONNECT_DELAY_SECONDS)
            await asyncio.sleep(_RECONNECT_DELAY_SECONDS)
    finally:
        await cancel_and_wait((flusher_task,))
        with contextlib.suppress(Exception):
            await _flush_gateway_delivered()


async def _process_events() -> None:
    begin_local_scope()
    await _flush_gateway_delivered()
    await _recover_stale_locks()
    while True:
        claimed_count, backpressure = await _dispatch_claimed_batch()
        if claimed_count < WS_EVENT_CLAIM_BATCH_SIZE or backpressure:
            break
    await _flush_gateway_delivered()


async def _dispatch_claimed_batch() -> tuple[int, bool]:
    """认领并派发一批待投递事件，返回认领数量与是否有事件未能交给用户派发器。"""
    local_user_ids = MANAGER.event_user_ids()
    if not local_user_ids and not (_handlers or _durable_handlers):
        return 0, False
    claimed = await _claim_pending_events(local_user_ids)

    blocked_ids: list[int] = []
    handled_delivered_ids: list[int] = []
    for event_id, event_type, payload, user_id, _, retry_count, work_id in claimed:
        if payload is None:
            logger.warning("Skipping and failing unparseable WSEvent", extra={"event_id": event_id})
            await _mark_event_failure(event_id, retry_count, error="Unparseable JSON payload")
            continue

        if event_type in _durable_handlers:
            with library_work(work_id):
                _EVENT_TASKS.spawn(
                    (event_type, user_id, event_id),
                    partial(_consume_durable, event_type, event_id, user_id, payload, retry_count, work_id),
                    user_id=user_id,
                )
            continue

        handler = _handlers.get(event_type)
        if handler is not None:
            with library_work(work_id):
                _EVENT_TASKS.spawn(
                    (event_type, user_id, event_id),
                    partial(handler, user_id, payload),
                    user_id=user_id,
                )
            handled_delivered_ids.append(event_id)
            # 受众为 all 的事件在内部处理之外仍要送达客户端；本行已按内部处理认领，推送失败不回退业务唤醒。
            if work_id is None and event_type in remote_event_types():
                await _publish_internal_event(event_type, event_id, user_id, payload)
            continue

        if work_id is not None:
            handled_delivered_ids.append(event_id)
            continue
        try:
            enqueued = await MANAGER.publish_event(user_id, event_type, payload, event_id=event_id)
        except Exception as e:
            logger.exception(
                "Failed to dispatch event to user",
                extra={"event_id": event_id, "event_type": event_type, "user_id": user_id},
            )
            await _mark_event_failure(event_id, retry_count, error=str(e))
            continue
        if not enqueued:
            blocked_ids.append(event_id)

    await _defer_backpressure(blocked_ids)
    if handled_delivered_ids:
        await _mark_events_delivered(handled_delivered_ids)
    return len(claimed), bool(blocked_ids)


def start_event_loop(dsn: str) -> None:
    """装配传输层事件回路钩子并启动派发循环。"""
    set_event_loop_hooks(notify=_WAKEUP.set, deliver_ack=_persist_gateway_acks)
    _EVENT_LOOP.start(ws_event_loop(dsn))


async def stop_event_loop() -> None:
    """取消事件循环 task 并等待其退出；await 可避免晚到的派发与关闭拆除竞速。"""
    await _EVENT_LOOP.stop()
