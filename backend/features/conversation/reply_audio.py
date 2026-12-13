import asyncio
from collections.abc import Awaitable, Callable
from typing import Any

from infrastructure.ai.tasks import AiTaskKey
from infrastructure.assets import asset_store
from infrastructure.assets.asset_store import client_asset_url, dated_asset_directory, save_companion_asset_async
from infrastructure.assets.paths import parse_companion_asset_path
from infrastructure.assets.write_protection import asset_write_context, user_asset_lock
from infrastructure.async_io import KeyedLocks, cancel_and_wait, run_blocking, wait_for_task
from infrastructure.database import SESSION_LOCAL
from infrastructure.logger import get_logger
from infrastructure.text import utc_now
from infrastructure.video_processing.audio import audio_bytes_info, verified_voice_duration
from runtime.events.emit import emit_ws_event
from sqlalchemy import select

from features.assets.service import registered_asset_hash
from features.configuration.settings.timezone import resolve_user_timezone
from features.conversation.asset_bindings import bind_message_audio
from features.conversation.models import Conversation, Message
from features.conversation.replies import CompanionReply, LinkBubble, MediaBubble, ReplyAudio, VoiceBubble
from features.media.speech import synthesize_speech

logger = get_logger(__name__)
_locks = KeyedLocks[tuple[int, int]]()
_tasks: dict[tuple[int, int], set[asyncio.Task[CompanionReply]]] = {}


def client_reply_bubbles(reply: CompanionReply) -> list[dict]:
    result: list[dict] = []
    for bubble in reply.bubbles:
        if isinstance(bubble, LinkBubble):
            result.append(bubble.model_dump(mode="json"))
            continue
        if isinstance(bubble, MediaBubble):
            result.append(
                {
                    "type": bubble.type,
                    "media_id": bubble.media_id,
                    "job_id": str(bubble.job_id) if bubble.job_id else None,
                    "media_revision": bubble.media_revision,
                    "status": bubble.status,
                    "url": client_asset_url(bubble.url) if bubble.url else None,
                    "error": bubble.error,
                    "error_code": bubble.error_code,
                    "video_queue": None,
                    "followup": bubble.followup_source_id is not None,
                }
            )
            continue
        item: dict = {"type": bubble.type, "text": bubble.text}
        if bubble.type == "voice":
            item["audio"] = (
                {"url": client_asset_url(bubble.audio.url), "duration": bubble.audio.duration} if bubble.audio else None
            )
        result.append(item)
    return result


async def _synthesize_bubble(user_id: int, bubble: VoiceBubble, directory: str) -> ReplyAudio:
    audio = await synthesize_speech(
        user_id,
        bubble.text,
        bubble.voice_id,
        bubble.language,
        bubble.speech,
        preserve_performance=True,
        task=AiTaskKey.companion_voice,
    )
    duration, ext = await asyncio.to_thread(audio_bytes_info, audio.audio)
    path = await save_companion_asset_async(
        audio.audio, user_id=user_id, label="chat-voice", ext=ext, directory=directory
    )
    try:
        decoded = await run_blocking(_verified_audio_duration, user_id, path, duration, None)
        if decoded is None:
            raise ValueError("生成的语音不完整")
        return ReplyAudio(url=path, duration=decoded)
    except BaseException:
        await run_blocking(asset_store.unlink_companion_asset, path)
        raise


def _verified_audio_duration(user_id: int, path: str, duration: float, expected_hash: str | None) -> float | None:
    location = parse_companion_asset_path(path)
    if location is None or location[0] != user_id:
        return None
    resolved = asset_store.resolve_companion_asset_path(*location)
    if resolved is None or not resolved[1].startswith("audio/"):
        return None
    file, _ = resolved
    try:
        if expected_hash and asset_store.compute_file_sha256(file) != expected_hash:
            return None
        return verified_voice_duration(file, duration, duration_from_metadata=expected_hash is None)
    except (FileNotFoundError, PermissionError):
        return None


def _start_bubble_tasks(
    user_id: int, reply: CompanionReply, directory: str, *, name: str, bubble_index: int | None = None
) -> dict[int, asyncio.Task[ReplyAudio]]:
    pending: dict[int, asyncio.Task[ReplyAudio]] = {}
    # 子任务可先于有序交付或主动消息的采纳结束，文件由负责交接的父任务共同保护。
    with asset_write_context():
        for index, bubble in enumerate(reply.bubbles):
            if isinstance(bubble, VoiceBubble) and not bubble.audio and (bubble_index is None or index == bubble_index):
                pending[index] = asyncio.create_task(
                    _synthesize_bubble(user_id, bubble, directory), name=f"{name}:{index}"
                )
    return pending


async def prepare_reply_audio(user_id: int, reply: CompanionReply) -> None:
    """为尚未接受的主动答复准备音频；调用方负责清理未提交的全部资产。"""
    async with SESSION_LOCAL() as db:
        timezone = await resolve_user_timezone(db, user_id) or "UTC"
    if reply.audio_directory is None:
        reply.audio_directory = dated_asset_directory(utc_now(), timezone=timezone)
    pending = _start_bubble_tasks(user_id, reply, reply.audio_directory, name=f"reply-audio-prepare:{user_id}")
    consumed: set[int] = set()
    try:
        for index, bubble in enumerate(reply.bubbles):
            if index not in pending:
                continue
            try:
                bubble.audio = await asyncio.shield(pending[index])
                consumed.add(index)
            except Exception:
                logger.warning("Proactive voice synthesis failed", extra={"bubble_index": index}, exc_info=True)
    finally:
        await _discard_unconsumed(pending, consumed)


async def discard_reply_audio(reply: CompanionReply) -> None:
    for bubble in reply.bubbles:
        if isinstance(bubble, VoiceBubble) and bubble.audio:
            await asyncio.to_thread(asset_store.unlink_companion_asset, bubble.audio.url)
            bubble.audio = None


async def _discard_unconsumed(pending: dict[int, asyncio.Task[ReplyAudio]], consumed: set[int]) -> None:
    """回收合成成功但未进入提交阶段的音频。"""
    cancelled = False
    try:
        await cancel_and_wait(pending.values())
    except asyncio.CancelledError:
        cancelled = True
    for index, task in pending.items():
        if index not in consumed and not task.cancelled() and task.exception() is None:
            result = task.result()
            try:
                await run_blocking(asset_store.unlink_companion_asset, result.url)
            except asyncio.CancelledError:
                cancelled = True
    if cancelled:
        raise asyncio.CancelledError


async def _synthesize_reply_audio(
    user_id: int,
    message_id: int,
    *,
    bubble_index: int | None = None,
    on_bubble_ready: Callable[[int, dict[str, Any]], Awaitable[None]] | None = None,
) -> CompanionReply:
    """同一消息的合成请求串行。内部并发请求语音，按气泡顺序核对最新状态，提交后交付。"""
    key = (user_id, message_id)
    lock = _locks[key]
    await lock.acquire()
    try:
        async with user_asset_lock(user_id), SESSION_LOCAL() as db:
            row = await db.scalar(
                select(Message)
                .join(Conversation)
                .where(Message.id == message_id, Conversation.user_id == user_id, Message.call_record_id.is_(None))
                .with_for_update(of=Message)
            )
            if row is None or not row.reply_json:
                raise LookupError("Reply not found")
            original_content = row.content
            session_id = str(row.conversation_id)
            reply = CompanionReply.from_saved_snapshot(row.reply_json, row.content or "")
            if reply.audio_directory is None:
                reply.audio_directory = dated_asset_directory(
                    row.created_at, timezone=await resolve_user_timezone(db, user_id) or "UTC"
                )
                row.reply_json = reply.model_dump(mode="json")
            directory = reply.audio_directory
            if bubble_index is not None:
                if not 0 <= bubble_index < len(reply.bubbles) or not isinstance(
                    target := reply.bubbles[bubble_index], VoiceBubble
                ):
                    raise LookupError("Voice bubble not found")
                if audio := target.audio:
                    digest = await registered_asset_hash(db, user_id, audio.url)
                    decoded = (
                        await run_blocking(_verified_audio_duration, user_id, audio.url, audio.duration, digest)
                        if digest is not None
                        else None
                    )
                    if decoded is None:
                        target.audio = None
            await db.commit()
        pending = _start_bubble_tasks(
            user_id, reply, directory, name=f"reply-audio:{user_id}:{message_id}", bubble_index=bubble_index
        )
        consumed: set[int] = set()
        try:
            for index, bubble in enumerate(reply.bubbles):
                if bubble_index is not None and index != bubble_index:
                    continue
                if index in pending:
                    path: str | None = None
                    committing = False
                    try:
                        bubble.audio = await asyncio.shield(pending[index])
                        path = bubble.audio.url
                        # 取到结果才算消费：取消丢弃的结果由排空清理回收。
                        consumed.add(index)
                        async with user_asset_lock(user_id), SESSION_LOCAL() as db:
                            current = await db.scalar(
                                select(Message)
                                .where(
                                    Message.id == message_id, Message.conversation.has(Conversation.user_id == user_id)
                                )
                                .with_for_update()
                            )
                            if current is None or current.content != original_content or current.reply_json is None:
                                raise LookupError("Reply changed during synthesis")
                            latest = CompanionReply.from_saved_snapshot(current.reply_json, current.content or "")
                            if index >= len(latest.bubbles) or latest.bubbles[index].model_dump(
                                exclude={"audio"}
                            ) != bubble.model_dump(exclude={"audio"}):
                                raise LookupError("Voice bubble changed during synthesis")
                            previous = latest.bubbles[index].audio
                            latest.bubbles[index] = bubble
                            reply = latest
                            current.reply_json = reply.model_dump(mode="json")
                            await bind_message_audio(db, current, path, previous.url if previous else None)
                            emit_ws_event(
                                db,
                                user_id=user_id,
                                event_type="message.voice",
                                payload={
                                    "session_id": session_id,
                                    "message_id": message_id,
                                    "bubble_index": index,
                                    "bubble": client_reply_bubbles(reply)[index],
                                },
                            )
                            committing = True
                            await wait_for_task(asyncio.create_task(db.commit()))
                    except LookupError:
                        raise
                    except Exception:
                        logger.warning(
                            "Voice bubble synthesis or commit failed",
                            extra={"message_id": message_id, "bubble_index": index},
                            exc_info=True,
                        )
                        # 回执可能丢失。只交付已确认的同一条音频，文件由持久引用决定是否回收。
                        saved = None
                        if committing:
                            async with SESSION_LOCAL() as check:
                                saved = await check.scalar(
                                    select(Message.reply_json["bubbles"][index]["audio"]["url"].astext).where(
                                        Message.id == message_id,
                                        Message.user_id == user_id,
                                        Message.content == original_content,
                                    )
                                )
                        if not saved or saved != path:
                            bubble.audio = None
                    finally:
                        if path and not committing:
                            await run_blocking(asset_store.unlink_companion_asset, path)
                if on_bubble_ready is not None:
                    await on_bubble_ready(index, client_reply_bubbles(reply)[index])
            return reply
        finally:
            await _discard_unconsumed(pending, consumed)
    finally:
        lock.release()


async def synthesize_reply_audio(
    user_id: int,
    message_id: int,
    *,
    bubble_index: int | None = None,
    on_bubble_ready: Callable[[int, dict[str, Any]], Awaitable[None]] | None = None,
) -> CompanionReply:
    """每次合成有独立、按消息归属的任务；删除消息只取消对应音频。"""
    key = (user_id, message_id)
    task = asyncio.create_task(
        _synthesize_reply_audio(user_id, message_id, bubble_index=bubble_index, on_bubble_ready=on_bubble_ready),
        name=f"reply-audio:{user_id}:{message_id}",
    )
    owned = _tasks.setdefault(key, set())
    owned.add(task)
    try:
        return await task
    finally:
        owned.discard(task)
        if not owned:
            _tasks.pop(key, None)


async def cancel_reply_audio(user_id: int, message_ids: set[int]) -> None:
    tasks = {task for message_id in message_ids for task in _tasks.get((user_id, message_id), ())}
    await cancel_and_wait(tasks)
