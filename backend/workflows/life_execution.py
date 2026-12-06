"""一次推进一个持久生活步骤；业务模块拥有实际制作与采纳。"""

import asyncio
from datetime import UTC, datetime

from features.accounts.queries import user_is_active
from features.action_library.queries import action_detail
from features.appearance.outfit_jobs import create_outfit_job, run_outfit_job
from features.appearance.outfit_service import OutfitImageUnavailableError
from features.automation.cron_jobs import create_job_in_session
from features.companion.queries import complete_user_ids
from features.configuration.settings.values import get_user_setting
from features.jobs.execution import Work, WorkResult
from features.jobs.worker import run_work
from features.life.actions import (
    DesignAction,
    OutfitAction,
    OutreachAction,
    ReadingAction,
    ReadingResult,
    SceneAction,
    VisualAction,
)
from features.life.execution import (
    LIFE_STEP_WORK,
    checkpoint,
    claim_step,
    defer_step,
    finish_step,
    mark_step_submitted,
    read_action_step,
    reconcile_submission,
)
from features.life.queries import get_pursuit_view
from features.life.reading import reading_excerpt
from features.life.schemas import LifeStepRequest, LifeStepView
from features.life.use_cases import read_step, require_step_submission, update_business_steps_in_session
from features.scenes.service import SceneBusyError, SceneUnavailableError
from features.scenes.snapshots import schedule_scene_snapshot
from features.visuals.repository import VisualCapabilityError
from infrastructure.async_io import KeyedLocks
from infrastructure.database import SESSION_LOCAL
from infrastructure.library_visibility import library_work
from infrastructure.logger import get_logger
from infrastructure.text import utc_now
from infrastructure.timezone import parse_timezone
from runtime.memory_scope import MemoryScope

from workflows.life_capabilities import action_block_reason
from workflows.life_reading import read_content
from workflows.nightly.window import in_nightly_window
from workflows.visuals_companion import design_action_reference, generate_visual_reference

logger = get_logger(__name__)
_LOCKS = KeyedLocks[int]()
_CONCURRENCY = asyncio.Semaphore(4)
_RECONCILE_DELAY_SECONDS = 60
_CONDITION_DELAY_SECONDS = 15 * 60
_BUSY_DELAY_SECONDS = 5


async def _execute(user_id: int, step: LifeStepView) -> None:
    action = step.action
    request = LifeStepRequest(
        idempotency_key=step.idempotency_key,
        kind=step.kind,
        description=step.description,
        narrative=step.narrative,
        pursuit_id=step.pursuit_id,
    )
    if isinstance(action, VisualAction):
        await generate_visual_reference(
            user_id, request_id=step.idempotency_key, life_step=request, **action.model_dump(exclude={"capability"})
        )
    elif isinstance(action, SceneAction):
        await schedule_scene_snapshot(user_id, origin="llm", notes=action.notes, life_step=request)
    elif isinstance(action, OutfitAction):
        job = await create_outfit_job(user_id, action.description, request)
        await run_outfit_job(user_id, job.id)
    elif isinstance(action, DesignAction):
        await design_action_reference(user_id, life_step=request, **action.model_dump(exclude={"capability"}))
    elif isinstance(action, ReadingAction):
        await mark_step_submitted(user_id, step.id)
        reading = await read_content(user_id, step)
        await _finish_reading(user_id, step.id, reading)
    elif isinstance(action, OutreachAction):
        await _schedule_outreach(user_id, step, request, action)
    else:
        raise ValueError("不支持的生活能力")


async def _schedule_outreach(
    user_id: int, step: LifeStepView, request: LifeStepRequest, action: OutreachAction
) -> None:
    now = utc_now()
    run_at = max(action.scheduled_at, now).astimezone(UTC)
    if run_at >= action.expires_at:
        raise ValueError("联系安排已过期")
    async with SESSION_LOCAL() as db:
        await require_step_submission(db, user_id, request)
        job = await create_job_in_session(
            db,
            MemoryScope(user_id, "companion"),
            action.prompt,
            f"{run_at.minute} {run_at.hour} {run_at.day} {run_at.month} *",
            action.name,
            one_shot=True,
            kind="special",
            expires_at=action.expires_at,
            next_run_at=run_at,
        )
        await update_business_steps_in_session(
            db,
            user_id,
            kind=step.kind,
            business_ref={"step_id": step.id},
            state="completed",
            result_ref={"cron_job_id": job["id"]},
        )
        await db.commit()


async def _finish_reading(user_id: int, step_id: int, reading: ReadingResult) -> None:
    await finish_step(
        user_id,
        step_id,
        state="completed",
        result={"reading_step_id": step_id, **reading_excerpt(reading)},
        reading=reading,
    )


async def _reconcile(user_id: int, step: LifeStepView) -> None:
    if step.kind == "outfit.create" and step.business_ref.get("job_id"):
        await run_outfit_job(user_id, int(step.business_ref["job_id"]))
    elif step.kind == "action.design" and step.business_ref.get("action_id"):
        async with SESSION_LOCAL() as db:
            action = await action_detail(db, user_id, int(step.business_ref["action_id"]))
        if action is None:
            await finish_step(user_id, step.id, state="failed", error="原动作已删除")
        elif action.status in {"approved", "rejected", "deferred", "failed"}:
            await finish_step(
                user_id,
                step.id,
                state="completed" if action.status == "approved" else "failed",
                result={"action_id": action.id} if action.status == "approved" else {},
                error=None if action.status == "approved" else action.review_reason,
            )
    elif step.business_ref.get("job_id"):
        # 媒体模块恢复原任务，并在其采纳事务内结算；此处不发起第二次制作。
        return
    elif step.kind == "content.read":
        if step.state == "running":
            await _finish_reading(user_id, step.id, await read_content(user_id, step))
    elif step.state == "running":
        await finish_step(user_id, step.id, state="unknown", error="执行中断且尚无业务受理记录，须核对原结果")


async def _advance_life_step(user_id: int, step: LifeStepView) -> None:
    step = await reconcile_submission(user_id, step.id)
    if step is None or step.state in {"completed", "failed", "cancelled"}:
        return
    if step.state in {"running", "unknown"}:
        try:
            with library_work(step.library_work_id):
                await _reconcile(user_id, step)
        except Exception as exc:
            if step.kind == "content.read":
                pending = (await checkpoint(user_id, step.id)).get("external_pending")
                await finish_step(user_id, step.id, state="unknown" if pending else "failed", error=str(exc))
            raise
        return
    if problem := await action_block_reason(user_id, step):
        disposition, reason = problem
        if step.source == "nightly":
            await finish_step(user_id, step.id, state="cancelled", error=reason)
        else:
            await defer_step(user_id, step.id, reason, disposition=disposition)
        return
    async with SESSION_LOCAL() as db:
        timezone = parse_timezone(await get_user_setting(db, user_id, "timezone"))
    if timezone is None:
        await defer_step(user_id, step.id, "尚未设置时区", disposition="unavailable")
        return
    if step.source == "nightly":
        saved = await checkpoint(user_id, step.id)
        deadline = saved.get("expires_at")
        if not in_nightly_window(utc_now(), timezone) or (deadline and datetime.fromisoformat(deadline) <= utc_now()):
            await finish_step(user_id, step.id, state="cancelled", error="原夜间窗口已结束，未提交的步骤不补跑")
            return
    claimed = await claim_step(user_id, step.id)
    if claimed is None:
        return
    try:
        with library_work(claimed.library_work_id):
            await _execute(user_id, claimed)
    except (OutfitImageUnavailableError, SceneUnavailableError, VisualCapabilityError) as exc:
        if claimed.source == "nightly":
            await finish_step(user_id, claimed.id, state="cancelled", error=str(exc))
        else:
            await defer_step(user_id, claimed.id, str(exc), disposition="unavailable", unsubmitted=True)
    except SceneBusyError as exc:
        await defer_step(
            user_id,
            step.id,
            str(exc),
            disposition="waiting",
            unsubmitted=True,
        )
    except asyncio.CancelledError:
        if step.kind != "content.read":
            await finish_step(user_id, step.id, state="unknown", error="执行中断，保留原任务待核对")
        raise
    except Exception as exc:
        logger.warning("life action failed", extra={"user_id": user_id, "step_id": step.id}, exc_info=True)
        latest = await read_step(user_id, step.id)
        if latest is not None and latest.state == "running" and not latest.business_ref:
            known = isinstance(exc, ValueError)
            if step.kind == "content.read":
                known = not (await checkpoint(user_id, step.id)).get("external_pending")
            await finish_step(
                user_id,
                step.id,
                state="failed" if known else "unknown",
                error=str(exc),
            )


def _step_result(step: LifeStepView | None) -> WorkResult:
    if step is None or step.state == "cancelled":
        return WorkResult("cancelled")
    if step.state == "completed":
        return WorkResult("succeeded")
    if step.state == "failed":
        return WorkResult("failed", error=step.error)
    if step.state == "unknown":
        # 有些领域可在原有执行身份下核对未知结果。
        if step.business_ref and (step.kind == "action.design" or step.failure_code == "result_download_failed"):
            return WorkResult("retry", retry_after=_CONDITION_DELAY_SECONDS)
        return WorkResult("uncertain", error=step.error or step.wait_reason)
    if step.state == "planned" and step.not_before is not None:
        remaining = (step.not_before - utc_now()).total_seconds()
        if remaining > 0:
            return WorkResult("retry", retry_after=remaining)
    delay = (
        _CONDITION_DELAY_SECONDS
        if step.state == "running" and step.disposition != "executing"
        else _RECONCILE_DELAY_SECONDS
    )
    return WorkResult("retry", retry_after=delay)


async def execute_life_work(work: Work) -> WorkResult:
    if _LOCKS.locked(work.user_id):
        return WorkResult("retry", retry_after=_BUSY_DELAY_SECONDS)
    async with _LOCKS[work.user_id], _CONCURRENCY:
        step = await read_action_step(work.user_id, work.subject_id)
        if step is None or step.state in {"completed", "failed", "cancelled"}:
            return _step_result(step)
        async with SESSION_LOCAL() as db:
            if not await user_is_active(db, work.user_id) or not await db.scalar(complete_user_ids((work.user_id,))):
                return WorkResult("retry", retry_after=_CONDITION_DELAY_SECONDS)
            if step.state == "planned" and step.pursuit_id is not None:
                pursuit = await get_pursuit_view(db, work.user_id, step.pursuit_id)
                if pursuit is None or pursuit.status != "active":
                    return WorkResult("retry", retry_after=_RECONCILE_DELAY_SECONDS)
        if step.state == "planned" and step.not_before is not None and step.not_before > utc_now():
            return _step_result(step)
        await _advance_life_step(work.user_id, step)
        return _step_result(await read_step(work.user_id, step.id))


async def run_life_execution(user_id: int, *, step_id: int) -> None:
    await run_work(LIFE_STEP_WORK, user_id, step_id, str(step_id), execute_life_work)
