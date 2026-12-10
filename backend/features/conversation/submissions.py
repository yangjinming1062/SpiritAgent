"""用户消息提交的持久幂等账本，连接恢复不重新执行已受理操作。"""

from collections.abc import Sequence
from contextlib import nullcontext
from copy import deepcopy
from dataclasses import dataclass, field

from infrastructure.assets.write_protection import user_asset_lock
from infrastructure.database import SESSION_LOCAL
from infrastructure.logger import get_logger
from sqlalchemy import BigInteger, case, delete, literal, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer
from sqlalchemy.orm.attributes import set_committed_value

from features.conversation.asset_bindings import commit_conversation, flush_conversation
from features.conversation.edit import replace_user_message
from features.conversation.formatting import message_text
from features.conversation.history import build_session_messages
from features.conversation.models import Message
from features.conversation.quotes import require_quote_targets
from features.conversation.reply_audio import cancel_reply_audio
from features.conversation.request_contracts import ChatMessageRequest
from features.conversation.submission_models import PromptSubmission, SubmissionMessage
from features.conversation.turn_store import build_persisted_content
from features.media.video_jobs import cleanup_user_media

logger = get_logger(__name__)


class SubmissionConflictError(ValueError):
    pass


async def submission_user_messages(
    db: AsyncSession, user_id: int, conversation_id: int, source_message_id: int
) -> dict[int, str]:
    """原受理记录拥有完整输入批次，后来重试和换回答的账本只关联末条。"""
    original = (
        select(SubmissionMessage.submission_id)
        .where(SubmissionMessage.user_id == user_id, SubmissionMessage.message_id == source_message_id)
        .order_by(SubmissionMessage.submission_id)
        .limit(1)
        .correlate(None)
        .scalar_subquery()
    )
    rows = await db.scalars(
        select(Message)
        .join(SubmissionMessage, SubmissionMessage.message_id == Message.id)
        .join(PromptSubmission, PromptSubmission.id == SubmissionMessage.submission_id)
        .where(
            PromptSubmission.user_id == user_id,
            PromptSubmission.conversation_id == conversation_id,
            PromptSubmission.id == original,
            Message.user_id == user_id,
            Message.conversation_id == conversation_id,
            Message.role == "user",
        )
        .order_by(SubmissionMessage.position)
    )
    return {row.id: message_text(row) for row in rows}


@dataclass(frozen=True)
class SubmissionReceipt:
    request_id: str
    status: str
    error: str | None
    message_ids: list[int] = field(default_factory=list)
    messages: list[dict] = field(default_factory=list)
    replace_reply_message_id: int | None = None
    result_message_id: int | None = None

    def to_result(self) -> dict[str, object]:
        return {
            "queued": self.status in ("accepted", "running"),
            "request_id": self.request_id,
            "status": self.status,
            "error": self.error,
            "message_ids": self.message_ids,
            "messages": self.messages,
            "replace_reply_message_id": self.replace_reply_message_id,
            "result_message_id": self.result_message_id,
        }


def _receipt(row: PromptSubmission, conversation_id: int, fingerprint: str | None) -> SubmissionReceipt:
    if row.conversation_id != conversation_id or (fingerprint is not None and row.fingerprint != fingerprint):
        raise SubmissionConflictError("提交标识已用于另一条消息")
    return SubmissionReceipt(
        row.request_id,
        row.status,
        row.error,
        deepcopy(row.message_ids),
        replace_reply_message_id=row.replace_reply_message_id,
        result_message_id=row.result_message_id,
    )


async def find_submission(
    user_id: int, conversation_id: int, request_id: str, fingerprint: str | None, *, is_realtime_call: bool = False
) -> SubmissionReceipt | None:
    async with SESSION_LOCAL() as db:
        row = await db.scalar(
            select(PromptSubmission).where(
                PromptSubmission.user_id == user_id, PromptSubmission.request_id == request_id
            )
        )
        if row is None:
            return None
        if row.is_realtime_call != is_realtime_call:
            if fingerprint is not None:
                raise SubmissionConflictError("提交标识已用于另一条消息")
            return None
        if fingerprint is None and row.conversation_id != conversation_id:
            return None
        receipt = _receipt(row, conversation_id, fingerprint)
        delivered_ids = [*receipt.message_ids]
        if receipt.result_message_id is not None and receipt.result_message_id not in delivered_ids:
            delivered_ids.append(receipt.result_message_id)
        messages = await build_session_messages(conversation_id, db, only_ids=delivered_ids) if delivered_ids else []
        return SubmissionReceipt(
            receipt.request_id,
            receipt.status,
            receipt.error,
            receipt.message_ids,
            messages,
            receipt.replace_reply_message_id,
            receipt.result_message_id,
        )


async def get_submission(user_id: int, conversation_id: int, request_id: str) -> SubmissionReceipt | None:
    return await find_submission(user_id, conversation_id, request_id, None)


async def reserve_submission(
    user_id: int,
    conversation_id: int,
    request_id: str,
    fingerprint: str,
    origin_kind: str,
    origin_id: str,
    replace_reply_message_id: int | None = None,
    *,
    is_realtime_call: bool = False,
) -> tuple[SubmissionReceipt, bool]:
    async with SESSION_LOCAL() as db:
        inserted_id = await db.scalar(
            insert(PromptSubmission)
            .values(
                user_id=user_id,
                conversation_id=conversation_id,
                request_id=request_id,
                fingerprint=fingerprint,
                origin_kind=origin_kind,
                origin_id=origin_id,
                is_realtime_call=is_realtime_call,
                replace_reply_message_id=replace_reply_message_id,
            )
            .on_conflict_do_nothing(constraint="uq_prompt_submissions_user_request")
            .returning(PromptSubmission.id)
        )
        await commit_conversation(db)
        if inserted_id is not None:
            return SubmissionReceipt(
                request_id, "accepted", None, replace_reply_message_id=replace_reply_message_id
            ), True
    existing = await find_submission(
        user_id, conversation_id, request_id, fingerprint, is_realtime_call=is_realtime_call
    )
    if existing is None:
        raise RuntimeError("The conflicting submission disappeared")
    return existing, False


async def _load_locked_input_ids(db: AsyncSession, submission: PromptSubmission) -> None:
    # 等待受理行锁之后重新取关联；锁语句里的标量子查询可能来自等待前的 MVCC 快照。
    identifiers = list(
        await db.scalars(
            select(SubmissionMessage.message_id)
            .where(SubmissionMessage.user_id == submission.user_id, SubmissionMessage.submission_id == submission.id)
            .order_by(SubmissionMessage.position)
        )
    )
    set_committed_value(submission, "message_ids", identifiers)


async def replace_submission_messages(db: AsyncSession, submission: PromptSubmission, message_ids: list[int]) -> None:
    ids = list(dict.fromkeys(message_ids))
    if list(submission.message_ids) == ids:
        return
    if submission.message_ids:
        await db.execute(
            delete(SubmissionMessage).where(
                SubmissionMessage.submission_id == submission.id, SubmissionMessage.user_id == submission.user_id
            )
        )
    if ids:
        positions = case(*[(Message.id == identifier, position) for position, identifier in enumerate(ids)])
        source = select(Message.user_id, literal(submission.id, BigInteger()), Message.id, positions).where(
            Message.user_id == submission.user_id,
            Message.conversation_id == submission.conversation_id,
            Message.role == "user",
            Message.id.in_(ids),
        )
        inserted = set(
            await db.scalars(
                insert(SubmissionMessage)
                .from_select(["user_id", "submission_id", "message_id", "position"], source, include_defaults=False)
                .returning(SubmissionMessage.message_id)
            )
        )
        if inserted != set(ids):
            raise SubmissionConflictError("提交消息不存在或不属于当前会话")
    set_committed_value(submission, "message_ids", ids)


async def persist_submission_inputs(
    user_id: int,
    conversation_id: int,
    request_id: str,
    messages: Sequence[ChatMessageRequest],
    *,
    persisted_message_id: int | None = None,
    edit_message_id: int | None = None,
    call_record_id: int | None = None,
) -> tuple[list[int], list[dict] | None]:
    """整批输入及受理关联共用短事务；重复调用复用已受理的完整消息序列。"""
    if not messages or ((persisted_message_id is not None or edit_message_id is not None) and len(messages) != 1):
        raise SubmissionConflictError("提交必须包含完整输入，重试和编辑只接受一条消息")
    contents = [build_persisted_content(message.content, message.attachments) for message in messages]
    asset_lock = user_asset_lock(user_id) if edit_message_id is not None else nullcontext()
    removed: set[int] = set()
    edited = None
    async with asset_lock, SESSION_LOCAL() as db:
        submission = await db.scalar(
            select(PromptSubmission)
            .options(defer(PromptSubmission.message_ids, raiseload=True))
            .where(PromptSubmission.user_id == user_id, PromptSubmission.request_id == request_id)
            .with_for_update()
        )
        if submission is None or submission.conversation_id != conversation_id:
            raise SubmissionConflictError("提交记录不存在或不属于当前会话")
        await _load_locked_input_ids(db, submission)
        if submission.message_ids:
            identifiers = list(submission.message_ids)
            if persisted_message_id is not None and identifiers != [persisted_message_id]:
                raise SubmissionConflictError("这个提交已经绑定了其他输入消息")
            existing = {
                row.id: row
                for row in await db.scalars(
                    select(Message).where(
                        Message.id.in_(identifiers),
                        Message.user_id == user_id,
                        Message.conversation_id == conversation_id,
                        Message.role == "user",
                    )
                )
            }
            if existing.keys() != set(identifiers):
                raise SubmissionConflictError("提交的原输入消息已不存在")
            if (
                persisted_message_id is None
                and edit_message_id is None
                and (
                    len(identifiers) != len(contents)
                    or any(
                        (existing[identifier].content, existing[identifier].content_type) != content
                        or existing[identifier].reply_to_json
                        != (msg.reply_to.model_dump(mode="json") if msg.reply_to else None)
                        for identifier, content, msg in zip(identifiers, contents, messages, strict=False)
                    )
                )
            ):
                raise SubmissionConflictError("这个提交已经用于不同的输入内容")
            await db.commit()
            return identifiers, None
        if submission.status != "accepted":
            raise SubmissionConflictError("提交已结束，不能重新创建输入消息")
        if edit_message_id is not None:
            replacement, removed = await replace_user_message(
                db, user_id, str(conversation_id), edit_message_id, messages[0].content
            )
            await flush_conversation(db)
            identifiers = [replacement.id]
        elif persisted_message_id is None:
            await require_quote_targets(db, conversation_id, (msg.reply_to for msg in messages if msg.reply_to))
            rows = [
                Message(
                    user_id=user_id,
                    conversation_id=conversation_id,
                    role="user",
                    content=content,
                    content_type=content_type,
                    call_record_id=call_record_id,
                    reply_to_json=msg.reply_to.model_dump(mode="json") if msg.reply_to else None,
                )
                for msg, (content, content_type) in zip(messages, contents, strict=True)
            ]
            db.add_all(rows)
            await flush_conversation(db)
            identifiers = [row.id for row in rows]
        else:
            identifiers = [persisted_message_id]
        await replace_submission_messages(db, submission, identifiers)
        if edit_message_id is not None:
            edited = await build_session_messages(conversation_id, db)
        await commit_conversation(db)
    if edit_message_id is not None:
        await cancel_reply_audio(user_id, removed)
        try:
            await cleanup_user_media(user_id)
        except Exception:
            logger.warning("Edited conversation media cleanup deferred", extra={"user_id": user_id}, exc_info=True)
    return identifiers, edited


async def record_submission_state(
    user_id: int, request_id: str, status: str, *, message_ids: list[int] | None = None, error: str | None = None
) -> tuple[str, str | None]:
    values: dict[str, object] = {"status": status, "error": error}
    async with SESSION_LOCAL() as db:
        row = await db.scalar(
            select(PromptSubmission)
            .options(defer(PromptSubmission.message_ids, raiseload=True))
            .where(PromptSubmission.user_id == user_id, PromptSubmission.request_id == request_id)
            .with_for_update()
        )
        if row is None:
            return status, error
        if row.status in ("silent", "deferred"):
            return row.status, row.error
        if row.result_message_id is not None:
            values.update(status="completed", error=None)
        if message_ids is not None:
            await _load_locked_input_ids(db, row)
            await replace_submission_messages(db, row, message_ids)
        for key, value in values.items():
            setattr(row, key, value)
        await commit_conversation(db)
        return row.status, row.error


async def settle_no_reply_in_session(
    db: AsyncSession, user_id: int, conversation_id: int, request_id: str, status: str
) -> None:
    row = await db.scalar(
        select(PromptSubmission)
        .options(defer(PromptSubmission.message_ids, raiseload=True))
        .where(
            PromptSubmission.user_id == user_id,
            PromptSubmission.conversation_id == conversation_id,
            PromptSubmission.request_id == request_id,
        )
        .with_for_update()
    )
    if row is None or row.status != "running" or row.result_message_id is not None:
        raise LookupError("Companion decision no longer belongs to an active submission")
    row.status = status
    row.error = None


async def recover_interrupted_submissions() -> None:
    async with SESSION_LOCAL() as db:
        rows = list(
            await db.scalars(
                select(PromptSubmission).where(PromptSubmission.status.in_(("accepted", "running"))).with_for_update()
            )
        )
        for row in rows:
            if row.result_message_id is not None:
                row.status, row.error = "completed", None
                continue
            row.status = "interrupted"
            row.error = "服务已重启，上一条任务已中断。请核对已执行的操作后再继续。"
            db.add(
                Message(
                    user_id=row.user_id,
                    conversation_id=row.conversation_id,
                    role="system",
                    subtype="status_interrupted",
                    content=row.error,
                )
            )
        await commit_conversation(db)
