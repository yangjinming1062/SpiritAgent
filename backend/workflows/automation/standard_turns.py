"""普通 Cron 的持久触发与任务回合。"""

from dataclasses import replace
from datetime import UTC
from functools import partial

from features.accounts.queries import user_is_active
from features.automation.cron_jobs import StandardTurnInput, read_standard_turn, resolve_job_conversation
from features.automation.scheduling import DueJob
from features.conversation.request_contracts import ChatMessageRequest, ChatRequest
from features.jobs.execution import Work, WorkResult, WorkTrigger, begin_effects, enqueue_work
from infrastructure.database import SESSION_LOCAL
from infrastructure.domain_locks import lock_domain
from infrastructure.logger import get_logger
from infrastructure.text import utc_now
from pydantic import TypeAdapter, ValidationError
from runtime.events.emit import emit_ws_event
from sqlalchemy.ext.asyncio import AsyncSession

from workflows.chat.chat_emitter import HeadlessEmitter
from workflows.chat.orchestrator import run_chat_turn
from workflows.chat.outcome import TaskOutcome, assess_task_outcome

logger = get_logger(__name__)

STANDARD_CRON_WORK_KIND = "standard_cron"
_TURN_INPUT = TypeAdapter(StandardTurnInput)
_FAILURE_TEXT = "任务执行失败，请查看任务会话。"
_UNCERTAIN_TEXT = "任务结果待核对，请先查看任务会话中的输出和工具回执。"
_INCOMPLETE_OUTCOME_MESSAGES = {
    TaskOutcome.PARTIAL: "任务部分完成。",
    TaskOutcome.BLOCKED: "任务未完成。",
    TaskOutcome.UNKNOWN: _UNCERTAIN_TEXT,
}


async def enqueue_standard_turns(db: AsyncSession, jobs: list[DueJob]) -> None:
    """随游标推进或一次性任务删除持久化当前触发。"""
    triggers = [
        WorkTrigger(
            job.user_id,
            job.id,
            job.next_run_at.astimezone(UTC).isoformat(),
            _TURN_INPUT.dump_python(
                StandardTurnInput(job.name, job.prompt, job.conversation_id, job.expires_at), mode="json"
            )
            if job.one_shot
            else None,
        )
        for job in jobs
    ]
    enqueued = await enqueue_work(db, STANDARD_CRON_WORK_KIND, *triggers)
    for trigger in triggers:
        if (trigger.user_id, trigger.subject_id, trigger.key) not in enqueued:
            logger.info(
                "standard cron trigger already recorded or coalesced",
                extra={"user_id": trigger.user_id, "cron_job_id": trigger.subject_id, "scheduled_for": trigger.key},
            )


async def _run_turn(work: Work, conversation_id: int, prompt: str) -> tuple[WorkResult, str]:
    emitter = HeadlessEmitter()
    try:
        request = ChatRequest(session_id=str(conversation_id), message=ChatMessageRequest(content=prompt))
        await run_chat_turn(request, work.user_id, emitter, headless=True)
        if emitter.error is not None:
            if emitter.tools_may_have_effects:
                return WorkResult("uncertain", error="turn_error_after_tool_start"), _UNCERTAIN_TEXT
            return WorkResult("failed", error="turn_error"), _FAILURE_TEXT
        if not emitter.completed:
            return WorkResult("uncertain", error="terminal_frame_missing"), _UNCERTAIN_TEXT
        outcome = await assess_task_outcome(prompt, emitter)
    except Exception:
        logger.exception(
            "standard cron execution outcome uncertain",
            extra={"work_id": work.id, "user_id": work.user_id, "cron_job_id": work.subject_id},
        )
        return WorkResult("uncertain", error="turn_exception"), _UNCERTAIN_TEXT
    incomplete = _INCOMPLETE_OUTCOME_MESSAGES.get(outcome) if outcome is not None else None
    preview = f"{incomplete} {emitter.final_text}".strip() if incomplete else emitter.final_text
    if outcome is TaskOutcome.UNKNOWN:
        return WorkResult("uncertain", error=outcome.value), preview
    if outcome in (TaskOutcome.PARTIAL, TaskOutcome.BLOCKED):
        return WorkResult("failed", error=outcome.value), preview
    return WorkResult("succeeded"), preview


def _emit_notification(
    db: AsyncSession, *, user_id: int, succeeded: bool, name: str, preview: str, conversation_id: int
) -> None:
    preview = preview.strip()
    if len(preview) > 240:
        preview = preview[:237].rstrip() + "..."
    emit_ws_event(
        db,
        user_id=user_id,
        event_type="system.notification",
        payload={
            "kind": "success" if succeeded else "error",
            "title": name,
            "message": preview or ("任务已完成" if succeeded else _FAILURE_TEXT),
            "session_id": str(conversation_id),
        },
    )


async def execute_standard_turn(work: Work) -> WorkResult:
    """按执行权重新确认资格，先登记不可重放边界，再进入任务会话。"""
    try:
        frozen = _TURN_INPUT.validate_python(work.payload) if work.payload is not None else None
    except ValidationError:
        return WorkResult("failed", error="invalid_cron_snapshot")

    async with SESSION_LOCAL() as db:
        await lock_domain(db, work.user_id, "automation")
        if not await user_is_active(db, work.user_id, share_lock=True):
            return WorkResult("cancelled", error="account_inactive")
        inputs = frozen if frozen is not None else await read_standard_turn(db, work.user_id, work.subject_id)
        if inputs is None:
            return WorkResult("cancelled", error="cron_unavailable")
        if inputs.expires_at is not None and inputs.expires_at <= utc_now():
            return WorkResult("cancelled", error="cron_expired")
        prompt = inputs.prompt.strip()
        if not prompt:
            return WorkResult("failed", error="cron_empty_prompt")
        name = inputs.name.strip() or "定时任务"
        conversation_id = await resolve_job_conversation(
            db, work.user_id, None if frozen is not None else work.subject_id, inputs.conversation_id, name
        )
        if not await begin_effects(work, db=db):
            return WorkResult("retry", error="claim_lost")
        await db.commit()

    result, preview = await _run_turn(work, conversation_id, prompt)
    return replace(
        result,
        on_settled=partial(
            _emit_notification,
            user_id=work.user_id,
            succeeded=result.state == "succeeded",
            name=name,
            preview=preview,
            conversation_id=conversation_id,
        ),
    )
