import asyncio
import contextlib
import hashlib
import json
from collections.abc import Awaitable, Callable
from typing import Any, Protocol
from uuid import UUID

from features.companion.proactive_runtime import user_turn_activity
from features.conversation.ai_routing import conversation_ai_task
from features.conversation.edit import EditNotAllowedError
from features.conversation.http_contracts import PromptSubmitRequest
from features.conversation.memory_scope import conversation_memory_scope
from features.conversation.quotes import QuoteUnavailableError
from features.conversation.replacement import ReplyReplacementNotAllowedError
from features.conversation.request_contracts import ChatMessageRequest, ChatRequest
from features.conversation.retry import ReplyRetryNotAllowedError
from features.conversation.session_operations import edit_message_input, replacement_reply_input, retry_message_text
from features.conversation.submissions import (
    SubmissionConflictError,
    find_submission,
    persist_submission_inputs,
    record_submission_state,
    reserve_submission,
)
from infrastructure.ai.usage import CacheUsageSummary
from infrastructure.api_ids import parse_resource_id
from infrastructure.async_io import wait_for_task
from infrastructure.config import SETTINGS
from infrastructure.logger import get_logger
from infrastructure.request_errors import RequestError
from runtime.business_actor import BusinessActor
from runtime.conversation import ActiveTurnSnapshot, RuntimeSession
from runtime.desktop.connection import UserEventPublisher
from runtime.events.contracts import COMPANION_TURN_EVENTS
from runtime.events.loop import interrupt_user_event_tasks

from workflows.chat.emitter import ChatEventEmitter, EventPublisher
from workflows.chat.inputs import (
    _reject_read_only_session,
    _require_owned_conv,
    _validate_attachments,
    conversation_history_lock,
)
from workflows.chat.orchestrator import run_chat_turn
from workflows.chat.persistence import _persist_assistant_no_tool_turn
from workflows.chat.types import LLMTurnResult, TerminalReplyDelivery
from workflows.companion_rhythm import close_rhythm_contact


class PublishHistoryChange(Protocol):
    def __call__(self, event_type: str, payload: object, session_id: str) -> Awaitable[None]: ...


logger = get_logger(__name__)


def create_submission_handler(
    actor: BusinessActor,
    require_runtime: Callable[[dict[str, Any]], Awaitable[RuntimeSession]],
    publish_history_change: PublishHistoryChange,
    *,
    publisher: EventPublisher | None = None,
    reply_delivery: TerminalReplyDelivery | None = None,
    call_record_id: int | None = None,
    call_owner: object | None = None,
) -> Callable[[str, PromptSubmitRequest], Awaitable[dict]]:
    user_id = actor.user_id
    publisher = publisher or UserEventPublisher(user_id)
    _require_runtime = require_runtime

    async def _submit_prompt(
        params: dict,
        body: PromptSubmitRequest,
        runtime: RuntimeSession,
        admission: contextlib.ExitStack,
        fingerprint: str,
        contact_id: str | None,
    ) -> dict:
        response_preference = body.response_preference

        edit_message_id = body.edit_message_id
        retry_message_id = body.retry_message_id
        replace_reply_message_id = body.replace_reply_message_id
        precursor_messages: list[ChatMessageRequest] = []
        replacement = None
        batch = body.batch
        if replace_reply_message_id is not None:
            try:
                replacement = await replacement_reply_input(user_id, runtime.session_id, replace_reply_message_id)
            except ReplyReplacementNotAllowedError as exc:
                raise RequestError(422, str(exc)) from exc
            text = replacement.text
            attachments = []
        elif retry_message_id is not None:
            text = await retry_message_text(user_id, runtime.session_id, retry_message_id)
            attachments = []
        elif batch is not None:
            validated_batch = []
            for item in batch:
                att = _validate_attachments(item.attachments, runtime.session_id)
                validated_batch.append({"text": item.text, "attachments": att, "reply_to": item.reply_to})
            # 整批合为一个回合，附件上限按全批合计。
            if sum(len(item["attachments"] or ()) for item in validated_batch) > SETTINGS.max_attachments_per_turn:
                raise RequestError(422, f"too many attachments (max {SETTINGS.max_attachments_per_turn})")

            last_item = validated_batch[-1]
            text = last_item["text"]
            attachments = last_item["attachments"]
            precursor_messages = [
                ChatMessageRequest(content=item["text"], attachments=item["attachments"], reply_to=item["reply_to"])
                for item in validated_batch[:-1]
            ]
        else:
            text = body.text or ""
            attachments = _validate_attachments(body.attachments, runtime.session_id)

        req = ChatRequest(
            session_id=runtime.session_id,
            message=ChatMessageRequest(
                content=text, attachments=attachments, reply_to=batch[-1].reply_to if batch else body.reply_to
            ),
            response_preference=response_preference,
        )

        snapshot = ActiveTurnSnapshot(
            request_id=params["request_id"],
            replace_reply_message_id=replace_reply_message_id,
            is_realtime_call=call_record_id is not None,
        )

        emitter = ChatEventEmitter(
            publisher=publisher,
            session_id=runtime.session_id,
            active_turn=snapshot,
            snapshot_lock=runtime.snapshot_lock,
        )

        persisted_message_id: int | None = replacement.source_message_id if replacement else retry_message_id
        edited_messages: list[dict] | None = None
        if edit_message_id is not None:
            try:
                persisted_message_id, edited_messages = await edit_message_input(
                    user_id, runtime.session_id, runtime.conversation_id, edit_message_id, text
                )
            except EditNotAllowedError as exc:
                raise RequestError(422, str(exc)) from exc
        input_ids = await persist_submission_inputs(
            user_id,
            runtime.conversation_id,
            params["request_id"],
            [*precursor_messages, req.message],
            persisted_message_id=persisted_message_id,
            call_record_id=call_record_id,
        )
        persisted_message_id = input_ids[-1]
        if edited_messages is not None:
            await publish_history_change(
                "message.edited",
                {"session_id": runtime.session_id, "messages": edited_messages},
                session_id=runtime.session_id,
            )
        snapshot.message_ids = input_ids
        if replacement is None:
            await emitter.send_json({"type": "message.persisted", "role": "user", "message_ids": snapshot.message_ids})
        # 输入持久化后刷新列表，不等待回复生成。
        await publisher.push_event("session.list_changed", {"session_id": runtime.session_id})
        client_context = actor.client_context
        runtime.active_turn = snapshot
        runtime.cancel_requested = False
        started = False

        async def settle_turn(status: str, error: str | None) -> None:
            async with runtime.snapshot_lock:
                snapshot.running = False
                try:
                    async with asyncio.timeout(30):
                        status, error = await record_submission_state(
                            user_id, params["request_id"], status, message_ids=snapshot.message_ids, error=error
                        )
                        replacement_result: dict[str, object] = {}
                        if replace_reply_message_id is not None:
                            replacement_result["replace_reply_message_id"] = replace_reply_message_id
                            receipt = await find_submission(
                                user_id, runtime.conversation_id, params["request_id"], fingerprint
                            )
                            if receipt is not None and receipt.result_message_id is not None:
                                replacement_result.update(
                                    result_message_id=receipt.result_message_id, messages=receipt.messages
                                )
                        await publisher.push_event("session.list_changed", {"session_id": runtime.session_id})
                        await publisher.push_event(
                            "session.state",
                            {
                                "running": False,
                                "request_id": params["request_id"],
                                "status": status,
                                "error": error,
                                **replacement_result,
                            },
                            session_id=runtime.session_id,
                        )
                finally:
                    if runtime.active_turn is snapshot:
                        runtime.active_turn = None
                    if contact_id is not None:
                        await close_rhythm_contact(user_id, contact_id)

        async def persist_partial_reply() -> None:
            if reply_delivery is None:
                return
            await reply_delivery.stop_partial_delivery()
            request_id = params["request_id"]
            partial = reply_delivery.partial_reply(request_id)
            if partial is None:
                return
            partial_reply, partial_content = partial
            conv = await _require_owned_conv(user_id, runtime.session_id)
            partial_result = LLMTurnResult(
                turn_content=partial_content,
                tool_calls_list=[],
                final_prompt_tokens=0,
                final_completion_tokens=0,
                final_usage_payload=None,
                turn_duration_ms=0,
                reply=partial_reply,
            )
            persist_task = asyncio.create_task(
                _persist_assistant_no_tool_turn(
                    conv,
                    user_id,
                    partial_result,
                    task=conversation_ai_task(conv),
                    emitter=emitter,
                    effective_settings=runtime.settings,
                    user_text=req.message.content,
                    first_user_msg_content=req.message.content,
                    memory_scope=conversation_memory_scope(conv, user_id),
                    media=None,
                    turn_reasoning=None,
                    cache_usage=CacheUsageSummary(0, 0, None, None, None),
                    persist=True,
                    track_task=actor.account.track,
                    submission_request_id=request_id,
                    on_reply_persisted=lambda: reply_delivery.clear_partial_reply(request_id),
                    call_record_id=call_record_id,
                ),
                name="chat.persist-interrupted-reply",
            )
            await wait_for_task(persist_task)
            await publisher.push_event("session.list_changed", {"session_id": runtime.session_id})

        async def run_turn() -> None:
            nonlocal started
            started = True
            status = "interrupted"
            error: str | None = None
            try:
                await record_submission_state(user_id, params["request_id"], "running")
                await run_chat_turn(
                    req,
                    user_id,
                    emitter,
                    session_client_context=client_context,
                    track_task=actor.account.track,
                    session_settings=runtime.settings,
                    persisted_message_id=persisted_message_id,
                    final_reply_only=retry_message_id is not None or replacement is not None,
                    replace_reply_message_id=replace_reply_message_id,
                    submission_request_id=params["request_id"],
                    rhythm_contact_id=contact_id,
                    reply_delivery=reply_delivery,
                    call_record_id=call_record_id,
                    call_owner=call_owner,
                )
                status = "failed" if emitter.failed else "completed"
                error = emitter.error
                if emitter.failed:
                    await persist_partial_reply()
            except asyncio.CancelledError:
                try:
                    await persist_partial_reply()
                except Exception:
                    logger.exception("Interrupted incremental reply persistence failed", extra={"user_id": user_id})
                if runtime.cancel_requested:
                    status = "cancelled"
                else:
                    error = "任务已中断，请核对已执行的操作后再继续。"
                raise
            except Exception:
                try:
                    await persist_partial_reply()
                except Exception:
                    logger.exception(
                        "Failed incremental reply persistence during turn error", extra={"user_id": user_id}
                    )
                status = "failed"
                error = "本次回复未能完成，请稍后重试。"
                logger.exception("chat turn failed", extra={"user_id": user_id})
                await emitter.send_json(
                    {
                        "type": "error",
                        "message": error,
                        **({"retry_message_id": persisted_message_id} if replacement is None else {}),
                    }
                )
            finally:
                await settle_turn(status, error)

        runtime.chat_task = asyncio.create_task(run_turn())
        turn_activity = admission.pop_all()

        def finished(done: asyncio.Task) -> None:
            if not started and done.cancelled():
                runtime.settlement_task = asyncio.create_task(
                    settle_turn(
                        "cancelled" if runtime.cancel_requested else "interrupted",
                        None if runtime.cancel_requested else "任务已中断，请核对已执行的操作后再继续。",
                    )
                )
                actor.account.track(runtime.settlement_task)
                runtime.settlement_task.add_done_callback(lambda _done: turn_activity.close())
            else:
                turn_activity.close()

        runtime.chat_task.add_done_callback(finished)
        actor.account.track(runtime.chat_task)
        return {
            "queued": True,
            "request_id": params["request_id"],
            "status": "accepted",
            "message_ids": snapshot.message_ids,
            "messages": snapshot.messages,
            "replace_reply_message_id": replace_reply_message_id,
        }

    async def admit_prompt(params: dict, body: PromptSubmitRequest) -> dict:
        runtime = await _require_runtime(params)
        _reject_read_only_session(runtime)
        request_id = params["request_id"]
        fingerprint = hashlib.sha256(
            json.dumps(
                {key: value for key, value in params.items() if key != "request_id"},
                sort_keys=True,
                separators=(",", ":"),
            ).encode()
        ).hexdigest()
        try:
            existing = await find_submission(
                user_id, runtime.conversation_id, request_id, fingerprint, is_realtime_call=call_record_id is not None
            )
            if existing is not None:
                return existing.to_result()
            if body.retry_message_id is not None:
                # 过期重试不能打断原延后意图。取得会话锁后再核对期间可能变化的原消息。
                await retry_message_text(user_id, runtime.session_id, body.retry_message_id)
            with contextlib.ExitStack() as admission:
                admission.enter_context(user_turn_activity(user_id, enabled=True))
                await interrupt_user_event_tasks(user_id, *COMPANION_TURN_EVENTS)
                async with conversation_history_lock(runtime.session_id, call_owner=call_owner):
                    if runtime.busy:
                        raise RequestError(409, "当前会话有正在生成的回复，请稍后再试", code="turn_busy")
                    conv = await _require_owned_conv(user_id, runtime.session_id)
                    replace_reply_message_id = body.replace_reply_message_id
                    receipt, created = await reserve_submission(
                        user_id,
                        runtime.conversation_id,
                        request_id,
                        fingerprint,
                        actor.origin_kind,
                        actor.origin_id,
                        replace_reply_message_id=replace_reply_message_id,
                        is_realtime_call=call_record_id is not None,
                    )
                    if not created:
                        return receipt.to_result()
                    contact_id = (
                        f"message:{request_id}"
                        if conv.kind == "special"
                        and call_record_id is None
                        and body.retry_message_id is None
                        and body.edit_message_id is None
                        and replace_reply_message_id is None
                        else None
                    )
                    try:
                        return await _submit_prompt(params, body, runtime, admission, fingerprint, contact_id)
                    except BaseException:
                        if not runtime.busy:
                            runtime.active_turn = None
                        if contact_id is not None:
                            await close_rhythm_contact(user_id, contact_id)
                        await record_submission_state(
                            user_id, request_id, "failed", error="消息未被受理，请修改后重新发送。"
                        )
                        raise
        except QuoteUnavailableError as exc:
            raise RequestError(422, str(exc), code="quote_unavailable") from exc
        except (SubmissionConflictError, ReplyRetryNotAllowedError) as exc:
            raise RequestError(422, str(exc)) from exc

    async def prompt_submit(session_id: str, body: PromptSubmitRequest) -> dict:
        try:
            session_id = str(parse_resource_id(session_id))
        except (TypeError, ValueError) as exc:
            raise RequestError(404, "会话不存在") from exc
        try:
            request_id = str(UUID(body.request_id))
        except (TypeError, ValueError) as exc:
            raise RequestError(422, "request_id must be a UUID") from exc
        params = {**body.model_dump(exclude_unset=True), "session_id": session_id, "request_id": request_id}
        admission = asyncio.create_task(admit_prompt(params, body))
        actor.account.track_admission(admission, session_id, request_id)
        return await asyncio.shield(admission)

    return prompt_submit
