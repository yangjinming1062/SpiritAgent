"""周期扫描与到期任务派发；扫描只发现工作，业务模块拥有执行与持久状态。"""

import json
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AsyncExitStack
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from functools import partial

from features.accounts.queries import active_account_ids, lock_active_user_ids, user_is_active
from features.automation.cron_jobs import STANDARD_CRON_KIND
from features.automation.scheduling import (
    DueJob,
    advance_due_jobs,
    delete_consumed_one_shots,
    delete_expired_jobs,
    due_jobs,
)
from features.companion.disturbance import get_disturbance_tier
from features.companion.intents import (
    ScheduledContact,
    claim_companion_intent,
    due_companion_users,
    enqueue_companion_intent,
    enqueue_scheduled_contacts,
    has_due_companion_intent,
)
from features.companion.persona_service import onboarded_user_ids
from features.companion.proactive_runtime import (
    get_user_proactive_record,
    has_recent_contact_review,
    note_outreach_throttle,
)
from features.companion.prompts import CHECK_IN_INTENT_TEXTS
from features.companion.queries import complete_user_ids
from features.companion.rhythm import due_rhythm_users, read_rhythm
from features.configuration.settings.queries import timezone_settings
from features.configuration.settings.values import get_user_setting
from features.conversation.context_window import load_recent_companion_exchange
from features.conversation.evidence import companion_conversation_users
from features.life.queries import due_review_user_ids
from features.life.use_cases import pending_presentation_users
from features.memory.memory_learning import list_memory_review_scopes
from features.memory.memory_review import review_memories
from features.topics.store import collecting_batches, has_unshared_topics
from features.visuals.stage_preparation import due_preparation_users
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.ai.user_config import resolve_user_llm_config
from infrastructure.config import SETTINGS
from infrastructure.correlation import begin_local_scope
from infrastructure.database import SESSION_LOCAL
from infrastructure.domain_locks import lock_domains
from infrastructure.logger import get_logger
from infrastructure.text import resolve_language, resolve_prompt_text, utc_now
from infrastructure.timezone import parse_timezone
from runtime.background import TaskScope
from runtime.desktop.connection import MANAGER
from runtime.events.outbox_gc import run_outbox_gc
from runtime.memory_scope import MemoryScope
from runtime.presets import COMPANION_PRESET_ID
from runtime.user_maintenance import is_user_in_maintenance, user_request_scope

from workflows.automation.standard_turns import enqueue_standard_turns
from workflows.companion_rhythm import ensure_personal_routine, update_account_rhythm
from workflows.life_decisions import consider_life
from workflows.life_presentation import evaluate_life_presentation
from workflows.nightly.nightly_activity import run_nightly_pipeline
from workflows.nightly.scheduling import NIGHTLY_UNFINISHED_STATUSES, close_expired_logs, nightly_logs
from workflows.nightly.topic_discovery import collect_topics
from workflows.nightly.window import in_nightly_window
from workflows.visual_stage_preparation import queue_stage_preparation

logger = get_logger(__name__)

_CONTACT_REVIEW_INTERVAL_SECONDS = 3600
_DUE_PAGE_SIZE = 200


@dataclass(frozen=True)
class ScheduledWork:
    """一次扫描发现的独立工作；扫描名、账户和 key 共同标识单飞身份。"""

    key: str
    run: Callable[[], Awaitable[object]]
    user_id: int | None = None


class ScanScheduler:
    """按周期间隔发现工作，按工作键单飞。"""

    def __init__(self, name: str) -> None:
        self._bag = TaskScope(name)
        self._next_scan: dict[str, float] = {}

    def scan(self, name: str, *, interval: float, discover: Callable[[], Awaitable[list[ScheduledWork]]]) -> None:
        now = time.monotonic()
        if now >= self._next_scan.get(name, 0.0) and self._bag.spawn(
            name, lambda: self._discover(name, discover), name=f"scheduler.scan.{name}"
        ):
            self._next_scan[name] = now + interval

    def submit(self, scan: str, item: ScheduledWork) -> None:
        if item.user_id is None or not is_user_in_maintenance(item.user_id):
            self._bag.spawn(
                (scan, item.user_id, item.key),
                lambda: self._run_work(item),
                name=f"scheduler.{scan}:{item.user_id}:{item.key}",
                user_id=item.user_id,
            )

    async def drain(self) -> None:
        await self._bag.drain()

    async def _discover(self, name: str, discover: Callable[[], Awaitable[list[ScheduledWork]]]) -> None:
        begin_local_scope()
        for item in await discover():
            self.submit(name, item)

    async def _run_work(self, item: ScheduledWork) -> None:
        # 后台工作跨越多个 tick，日志使用独立请求身份。
        begin_local_scope()
        await item.run()


# 扫描只发现并提交工作；同名发现与同一工作键各自单飞。
_SCANS = ScanScheduler("scheduler.cron")
_RHYTHM_SCANS = ScanScheduler("scheduler.rhythm")


async def drain() -> None:
    """取消并 await 所有后台 task；由 bootstrap/lifecycle.py 的停机 drain 调用，避免 SIGTERM 在 db.commit() 中途被 engine 释放。"""
    await _SCANS.drain()
    await _RHYTHM_SCANS.drain()


async def _due_job_pages(now: datetime) -> AsyncIterator[list[DueJob]]:
    """固定本轮截止时间，跨过仍需静候或处于维护的账户，逐页推进后面的任务。"""
    cursor = None
    while True:
        async with SESSION_LOCAL() as db:
            jobs = await due_jobs(db, now, limit=_DUE_PAGE_SIZE, cursor=cursor)
        if not jobs:
            return
        yield jobs
        if len(jobs) < _DUE_PAGE_SIZE:
            return
        cursor = jobs[-1].next_run_at, jobs[-1].id


async def _bulk_cas_advance(due_jobs: list[DueJob], now: datetime) -> list[DueJob]:
    async with SESSION_LOCAL() as db:
        # 与编辑共用调度锁，再锁账户；旧快照不能在编辑撤销意图后重新交接。
        users = {job.user_id for job in due_jobs}
        await lock_domains(db, users, "automation")
        active_users = await lock_active_user_ids(db, users)
        fired = await advance_due_jobs(db, due_jobs, now, active_users)
        ordered = sorted(fired, key=lambda row: (row.user_id, row.id))
        await enqueue_standard_turns(db, [job for job in ordered if job.kind == STANDARD_CRON_KIND])
        await enqueue_scheduled_contacts(
            db,
            [
                ScheduledContact(job.user_id, job.id, job.prompt, job.expires_at, job.requires_desktop)
                for job in ordered
                if job.kind != STANDARD_CRON_KIND
            ],
        )
        await delete_consumed_one_shots(db, fired)
        await db.commit()
    return fired


async def _advance_due_jobs(due_jobs: list[DueJob], now: datetime) -> None:
    """调度游标和工作意图一并提交，陪伴意图提交后可立即认领。"""
    expired_ids = {job.id for job in due_jobs if job.expires_at is not None and job.expires_at <= now}
    if expired_ids:
        async with SESSION_LOCAL() as db:
            await delete_expired_jobs(db, expired_ids, now)
            await db.commit()

    deliverable = [job for job in due_jobs if job.id not in expired_ids]
    if not deliverable:
        return
    fired = await _bulk_cas_advance(deliverable, now)
    for user_id in {job.user_id for job in fired if job.kind != STANDARD_CRON_KIND}:
        _SCANS.submit("companion_waits", ScheduledWork("claim", partial(claim_companion_intent, user_id), user_id))


async def _discover_companion_waits() -> list[ScheduledWork]:
    async with SESSION_LOCAL() as db:
        users = await due_companion_users(db, utc_now())
    users.update(MANAGER.local_user_ids())
    return [ScheduledWork("claim", partial(claim_companion_intent, user_id), user_id) for user_id in users]


async def _consider_contact(user_id: int) -> None:
    """开放一次低频判断机会，是否联系由主动回合决定。"""
    now = time.monotonic()
    rec = get_user_proactive_record(user_id)
    if rec.busy_count or (rec.last_outreach_ts > 0 and now - rec.last_outreach_ts < _CONTACT_REVIEW_INTERVAL_SECONDS):
        return
    async with user_request_scope(user_id) as acquired:
        if not acquired:
            return
        async with SESSION_LOCAL() as db:
            if (
                await get_disturbance_tier(user_id, db=db, for_message=True) == "still"
                or await has_due_companion_intent(db, user_id)
                or user_id not in await onboarded_user_ids(db, (user_id,))
                or (await read_rhythm(db, user_id)).state == "asleep"
            ):
                return
            checked_since = utc_now() - timedelta(seconds=_CONTACT_REVIEW_INTERVAL_SECONDS)
            if await has_recent_contact_review(db, user_id, checked_since):
                note_outreach_throttle(user_id)
                return
            language = resolve_language(await get_user_setting(db, user_id, "language"))
            has_topics = await has_unshared_topics(db, MemoryScope(user_id, COMPANION_PRESET_ID), utc_now())
            if not has_topics and not await load_recent_companion_exchange(db, user_id, current_interaction=False):
                note_outreach_throttle(user_id)
                return
            prompt = json.dumps(
                {
                    "kind": "contact_opportunity",
                    "has_unshared_topics": has_topics,
                    "intent": resolve_prompt_text(CHECK_IN_INTENT_TEXTS, language),
                },
                ensure_ascii=False,
            )
            await enqueue_companion_intent(db, user_id, prompt, source_kind="checkin")
            await db.commit()
        note_outreach_throttle(user_id)


async def _discover_contact_reviews() -> list[ScheduledWork]:
    async with SESSION_LOCAL() as db:
        users = await onboarded_user_ids(db, (await db.scalars(complete_user_ids(active_account_ids()))).all())
    return [
        ScheduledWork("consider", partial(_consider_contact, user_id), user_id)
        for user_id in users
        if not is_user_in_maintenance(user_id)
    ]


async def _discover_gc() -> list[ScheduledWork]:
    return [ScheduledWork("outbox", run_outbox_gc)]


async def run_tick() -> None:
    """登记周期扫描并派发到期 job；扫描在后台执行，不阻塞 tick。"""
    _SCANS.scan("companion_waits", interval=0, discover=_discover_companion_waits)
    _SCANS.scan("contact_reviews", interval=60, discover=_discover_contact_reviews)
    _SCANS.scan("life_state", interval=60, discover=_discover_life_work)
    _SCANS.scan(
        "nightly_activity", interval=SETTINGS.nightly_scan_interval_seconds, discover=_discover_nightly_activity
    )
    _SCANS.scan("topic_discovery", interval=0, discover=_discover_topic_batches)
    _SCANS.scan("memory_review", interval=600, discover=_discover_memory_reviews)
    _SCANS.scan("outbox_gc", interval=900, discover=_discover_gc)

    now = utc_now()
    async for jobs in _due_job_pages(now):
        async with AsyncExitStack() as stack:
            leases = {
                uid: await stack.enter_async_context(user_request_scope(uid)) for uid in {job.user_id for job in jobs}
            }
            await _advance_due_jobs([job for job in jobs if leases[job.user_id]], now)


async def _discover_life_work() -> list[ScheduledWork]:
    now = utc_now()
    async with SESSION_LOCAL() as db:
        completed = set(await db.scalars(complete_user_ids(active_account_ids())))
        onboarded = await onboarded_user_ids(db, completed)
        users = await due_review_user_ids(db, onboarded, now)
        presentation_users = await pending_presentation_users(db)
        preparation_users = await due_preparation_users(db, onboarded, now)
    work = [
        ScheduledWork("review", partial(consider_life, user_id), user_id)
        for user_id in sorted(users)
        if not is_user_in_maintenance(user_id)
    ]
    work.extend(
        ScheduledWork("present", partial(evaluate_life_presentation, user_id), user_id)
        for user_id in sorted((presentation_users | set(MANAGER.local_user_ids())) & completed)
        if not is_user_in_maintenance(user_id)
    )
    work.extend(
        ScheduledWork("stage_preparation", partial(queue_stage_preparation, user_id), user_id)
        for user_id in sorted(preparation_users)
        if not is_user_in_maintenance(user_id)
    )
    work.extend(
        ScheduledWork("routine", partial(ensure_personal_routine, user_id), user_id)
        for user_id in sorted(onboarded)
        if not is_user_in_maintenance(user_id)
    )
    return work


async def _discover_rhythm_work() -> list[ScheduledWork]:
    async with SESSION_LOCAL() as db:
        candidates = await due_rhythm_users(db, utc_now(), MANAGER.local_user_ids())
    return [
        ScheduledWork("rhythm", partial(update_account_rhythm, user_id), user_id)
        for user_id in sorted(candidates)
        if not is_user_in_maintenance(user_id)
    ]


def run_rhythm_tick() -> None:
    _RHYTHM_SCANS.scan("companion_rhythm", interval=5, discover=_discover_rhythm_work)


async def _run_memory_review(scope: MemoryScope) -> None:
    """没有可用 LLM 配置时跳过，不记录审阅成功或失败。"""
    async with SESSION_LOCAL() as db:
        if not await user_is_active(db, scope.user_id):
            return
        llm_config = await resolve_user_llm_config(db, scope.user_id, AiTaskKey.memory_review)
    if not llm_config.is_configured:
        logger.info("memory_review: skipped, missing llm config", extra={"user_id": scope.user_id})
        return
    await review_memories(scope, llm_config=llm_config)


async def _discover_memory_reviews() -> list[ScheduledWork]:
    """按域发现待审材料；在途域不重复提交，不阻塞其他用户的后续扫描。"""
    async with SESSION_LOCAL() as db:
        scopes = await list_memory_review_scopes(db)
    return [
        ScheduledWork(scope.system_preset_id, partial(_run_memory_review, scope), scope.user_id)
        for scope in scopes
        if not is_user_in_maintenance(scope.user_id)
    ]


async def _close_nightly_logs(log_ids: list[int]) -> None:
    async with SESSION_LOCAL() as db:
        await close_expired_logs(db, log_ids)
        await db.commit()


async def _discover_topic_batches() -> list[ScheduledWork]:
    async with SESSION_LOCAL() as db:
        batches = await collecting_batches(db)
    return [
        ScheduledWork(
            local_day.isoformat(),
            partial(collect_topics, MemoryScope(user_id, COMPANION_PRESET_ID), local_day),
            user_id,
        )
        for user_id, local_day in batches
    ]


async def _discover_nightly_activity() -> list[ScheduledWork]:
    now = utc_now()
    async with SESSION_LOCAL() as db:
        active = active_account_ids()
        eligible_users = complete_user_ids(active).union_all(companion_conversation_users(active, COMPANION_PRESET_ID))
        rows = await timezone_settings(db, eligible_users)
        zones = {user_id: zone for user_id, name in rows if (zone := parse_timezone(name)) is not None}
        if not zones:
            return []
        latest = {user_id: now.astimezone(zone).date() - timedelta(days=1) for user_id, zone in zones.items()}
        logs = await nightly_logs(db, zones.keys(), since=min(latest.values()))
    work = []
    for user_id, zone in zones.items():
        if is_user_in_maintenance(user_id):
            continue
        target = latest[user_id]
        user_logs = logs.get(user_id, [])
        expired = [
            log.id for log in user_logs if log.target_date < target and log.status in NIGHTLY_UNFINISHED_STATUSES
        ]
        if expired:
            work.append(ScheduledWork("close", partial(_close_nightly_logs, expired), user_id))
        current = next((log for log in user_logs if log.target_date == target), None)
        if current is not None and current.is_completed:
            continue
        resuming = current is not None and current.status in NIGHTLY_UNFINISHED_STATUSES
        if not in_nightly_window(now, zone) and not resuming:
            continue
        work.append(
            ScheduledWork(
                "pipeline",
                partial(_run_nightly_activity, MemoryScope(user_id, COMPANION_PRESET_ID), target),
                user_id,
            )
        )
    return work


async def _run_nightly_activity(scope: MemoryScope, target: date) -> None:
    async with SESSION_LOCAL() as db:
        if not await user_is_active(db, scope.user_id):
            return
        zone = parse_timezone(await get_user_setting(db, scope.user_id, "timezone"))
    if zone is None:
        return
    # 扫描与实际启动之间可能跨过窗口或本地午夜。
    now = utc_now()
    if target != now.astimezone(zone).date() - timedelta(days=1):
        return
    await run_nightly_pipeline(scope, target)
