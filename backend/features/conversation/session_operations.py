"""会话入口使用的查询与修改用例；ORM 行不离开所属模块。"""

import asyncio
from copy import deepcopy
from typing import Any

from infrastructure.assets.write_protection import user_asset_lock
from infrastructure.async_io import run_blocking, wait_for_task
from infrastructure.attachments import gc_session as attachments_gc_session
from infrastructure.constants import SESSION_HISTORY_TRUNCATE_THRESHOLD
from infrastructure.database import SESSION_LOCAL
from infrastructure.logger import get_logger
from runtime.conversation import LastSubmissionSnapshot
from runtime.events.emit import emit_ws_event
from sqlalchemy import delete, exists, select
from sqlalchemy.ext.asyncio import AsyncSession

from features.conversation.asset_bindings import commit_conversation
from features.conversation.asset_releases import collect_message_asset_releases
from features.conversation.attachments import copy_forked_media_attachments, detached_attachments, remove_attachments
from features.conversation.fork import fork_conversation_from_message
from features.conversation.formatting import message_text
from features.conversation.history import build_session_messages, visible_in_history
from features.conversation.http_contracts import SessionUndoResult
from features.conversation.main_conversation import get_or_create_main_conversation
from features.conversation.models import Conversation, Message, parse_session_id
from features.conversation.replacement import ReplyReplacement, reply_replacement_target
from features.conversation.reply_audio import cancel_reply_audio
from features.conversation.retry import ReplyRetryNotAllowedError, get_reply_retry_message
from features.conversation.snapshots import ConversationSnapshot
from features.conversation.submission_models import PromptSubmission
from features.conversation.turn_access import conversation_snapshot
from features.conversation.undo import resolve_undo_target
from features.media.video_jobs import cleanup_user_media

logger = get_logger(__name__)


class ConversationNotFoundError(LookupError):
    pass


class ForkAttachmentError(RuntimeError):
    pass


async def _owned(db: AsyncSession, user_id: int, session_id: str) -> Conversation:
    conv = await Conversation.by_session_id(db, session_id, user_id=user_id)
    if conv is None:
        raise ConversationNotFoundError(f"session not found: {session_id!r}")
    return conv


async def get_conversation(user_id: int, session_id: str) -> ConversationSnapshot:
    async with SESSION_LOCAL() as db:
        return conversation_snapshot(await _owned(db, user_id, session_id))


async def ensure_main_conversation(user_id: int) -> ConversationSnapshot:
    async with SESSION_LOCAL() as db:
        return conversation_snapshot(await get_or_create_main_conversation(db, user_id))


async def create_conversation(user_id: int, preset_id: str) -> ConversationSnapshot:
    async with SESSION_LOCAL() as db:
        conv = Conversation(user_id=user_id, system_preset_id=preset_id)
        db.add(conv)
        await db.commit()
        return conversation_snapshot(conv)


async def fork_conversation(user_id: int, session_id: str, source_message_id: int) -> tuple[ConversationSnapshot, int]:
    async with user_asset_lock(user_id), SESSION_LOCAL() as db:
        conv, count = await fork_conversation_from_message(db, user_id, session_id, source_message_id)
        conv_id = conv.id
        try:
            await copy_forked_media_attachments(db, session_id, str(conv_id))
            await commit_conversation(db)
        except (Exception, asyncio.CancelledError) as exc:
            saved = await wait_for_task(asyncio.create_task(_resolve_fork(db, user_id, conv_id)))
            if isinstance(exc, asyncio.CancelledError):
                raise
            if saved is None:
                logger.exception("session.fork failed", extra={"new_session_id": conv_id})
                raise ForkAttachmentError("会话派生未完成，请稍后重试") from exc
            logger.warning("Fork commit verified after lost receipt", extra={"new_session_id": conv_id}, exc_info=True)
            conv = saved
        return conversation_snapshot(conv), count


async def _resolve_fork(db: AsyncSession, user_id: int, conv_id: int) -> Conversation | None:
    await db.rollback()
    # COMMIT 回执丢失时以新事务为准。只有确认副本不存在才可清理文件或建议重试。
    saved = await Conversation.by_session_id(db, str(conv_id), user_id)
    if saved is None:
        await run_blocking(attachments_gc_session, str(conv_id))
    return saved


async def history_snapshot(conversation_id: int) -> tuple[list[dict[str, Any]], bool, str | None, int]:
    async with SESSION_LOCAL() as db:
        messages = await build_session_messages(conversation_id, db, latest=SESSION_HISTORY_TRUNCATE_THRESHOLD + 1)
        truncated = len(messages) > SESSION_HISTORY_TRUNCATE_THRESHOLD
        if truncated:
            messages.pop(0)
        total = await db.scalar(select(Conversation.visible_message_count).where(Conversation.id == conversation_id))
        return messages, truncated, str(messages[0]["id"]) if truncated else None, total or 0


async def session_message(db: AsyncSession, user_id: int, session_id: int, message_id: int) -> dict[str, Any] | None:
    if not await db.scalar(
        select(Conversation.id).where(Conversation.id == session_id, Conversation.user_id == user_id)
    ):
        return None
    rows = await build_session_messages(session_id, db, only_ids=[message_id])
    return rows[0] if rows else None


async def history_page(
    user_id: int, session_id: str, before_id: int | None, limit: int, *, around_id: int | None = None
) -> dict[str, Any]:
    async with SESSION_LOCAL() as db:
        conv_id = parse_session_id(session_id)
        anchor = around_id if around_id is not None else before_id
        owned = select(Conversation.id).where(Conversation.id == conv_id, Conversation.user_id == user_id)
        if anchor is not None:
            target = select(Message.id).where(Message.id == anchor, Message.conversation_id == conv_id)
            if around_id is not None:
                target = target.where(visible_in_history())
                end = (
                    select(Message.id)
                    .where(Message.conversation_id == conv_id, Message.id > around_id, visible_in_history())
                    .order_by(Message.id)
                    .offset(limit // 2)
                    .limit(1)
                )
                owned = owned.add_columns(end.scalar_subquery().label("page_end"))
            owned = owned.add_columns(exists(target).label("valid_cursor"))
        row = (await db.execute(owned)).one_or_none()
        if row is None:
            raise ConversationNotFoundError("会话不存在")
        if around_id is not None and before_id is not None:
            raise ValueError("Choose one history anchor")
        if anchor is not None and not row.valid_cursor:
            raise ValueError("原消息已不可用" if around_id is not None else "History cursor is unavailable")
        rows = await build_session_messages(
            row.id, db, before_id=row.page_end if around_id is not None else before_id, latest=limit + 1
        )
    has_more = len(rows) > limit
    messages = rows[-limit:]
    return {
        "messages": messages,
        "next_cursor": messages[0]["id"] if has_more and messages else None,
        "has_more": has_more,
    }


async def last_submission(user_id: int, conversation_id: int) -> LastSubmissionSnapshot | None:
    async with SESSION_LOCAL() as db:
        row = await db.scalar(
            select(PromptSubmission)
            .where(
                PromptSubmission.user_id == user_id,
                PromptSubmission.conversation_id == conversation_id,
                PromptSubmission.is_realtime_call.is_(False),
            )
            .order_by(PromptSubmission.id.desc())
            .limit(1)
        )
        if row is None:
            return None
        ids = deepcopy(row.message_ids)
        retry_id = None
        if row.status == "failed" and ids and row.replace_reply_message_id is None:
            try:
                await get_reply_retry_message(db, user_id, str(conversation_id), ids[-1])
                retry_id = ids[-1]
            except ReplyRetryNotAllowedError:
                pass
        return LastSubmissionSnapshot(
            row.request_id, row.status, row.error, ids, retry_id, row.replace_reply_message_id, row.result_message_id
        )


async def retry_message_text(user_id: int, session_id: str, message_id: int) -> str:
    async with SESSION_LOCAL() as db:
        return message_text(await get_reply_retry_message(db, user_id, session_id, message_id))


async def replacement_reply_input(user_id: int, session_id: str, message_id: int) -> ReplyReplacement:
    async with SESSION_LOCAL() as db:
        return await reply_replacement_target(db, user_id, session_id, message_id)


async def _delete_history(db: AsyncSession, conv: Conversation, from_id: int | None = None) -> int:
    async with user_asset_lock(conv.user_id):
        removed = await collect_message_asset_releases(db, conv.user_id, [conv.id], from_message_id=from_id)
        files = await detached_attachments(db, conv.id, from_id or 0)
        query = delete(Message).where(Message.conversation_id == conv.id)
        if from_id is not None:
            query = query.where(Message.id >= from_id)
        else:
            emit_ws_event(
                db, user_id=conv.user_id, event_type="session.list_changed", payload={"session_id": str(conv.id)}
            )
        result = await db.execute(query)
        conv.history_revision += 1
        await db.commit()
    # 删除失败时保留原文与文件。提交前不得单独改写历史或回收附件。
    await remove_attachments(files)
    await cancel_reply_audio(conv.user_id, removed)
    await cleanup_user_media(conv.user_id)
    return int(result.rowcount)


async def clear_history(user_id: int, session_id: str) -> dict[str, Any]:
    async with SESSION_LOCAL() as db:
        conv = await _owned(db, user_id, session_id)
        count = await _delete_history(db, conv)
        return {
            "session_id": str(conv.id),
            "cleared_count": count,
            "messages": await build_session_messages(conv.id, db),
        }


async def undo_history(user_id: int, session_id: str, message_id: int) -> SessionUndoResult:
    async with SESSION_LOCAL() as db:
        conv, anchor = await resolve_undo_target(db, user_id, session_id, message_id)
        count = await _delete_history(db, conv, message_id)
        return SessionUndoResult(
            session_id=str(conv.id),
            deleted_count=count,
            anchor=anchor,
            messages=await build_session_messages(conv.id, db),
        )


async def all_messages(conversation_id: int) -> list[dict[str, Any]]:
    async with SESSION_LOCAL() as db:
        return await build_session_messages(conversation_id, db)
