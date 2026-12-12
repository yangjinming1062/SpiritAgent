"""会话音视频附件：落盘、配额、引用改写、派生复制与视频内联。"""

import asyncio
import base64
import json
import re
import secrets
import shutil
import threading
from collections.abc import Sequence
from io import StringIO
from pathlib import Path
from typing import BinaryIO
from urllib.parse import quote, urlsplit

from infrastructure.async_io import cancel_and_wait, run_blocking
from infrastructure.attachments import session_dir
from infrastructure.config import SETTINGS
from infrastructure.constants import VIDEO_INLINE_MAX_PER_REQUEST
from infrastructure.logger import get_logger
from infrastructure.text import safe_json_loads
from sqlalchemy import ColumnElement, select
from sqlalchemy.ext.asyncio import AsyncSession

from features.conversation.asset_bindings import commit_conversation
from features.conversation.models import Message

logger = get_logger(__name__)

# 附件 URL 前缀；与 entrypoints/http/routes/media.py 保持一致（docs/PROTOCOL.md 契约）。
VIDEO_URL_PREFIX = "/api/media/videos"
AUDIO_URL_PREFIX = "/api/media/audios"

_FILE_NAME_RE = re.compile(r"[A-Za-z0-9_-]{10,64}(\.[a-z0-9]+)")


VIDEO_MIME_BY_EXT = {".mp4": "video/mp4", ".mov": "video/quicktime"}
AUDIO_MIME_BY_EXT = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".flac": "audio/flac",
    ".webm": "audio/webm",
}

# 被清理/降级时的占位文本；渲染层照常显示，LLM 侧同样是合法 input_text。
VIDEO_PRUNED_TEXT = "[视频已清理]"
VIDEO_DEGRADED_TEXT = "[video]"
AUDIO_PRUNED_TEXT = "[音频已清理]"


def _file_id(name: str, allowed: dict[str, str]) -> str | None:
    match = _FILE_NAME_RE.fullmatch(name)
    return name if match and match[1] in allowed else None


def attachment_video_url(session_id: str, file_id: str) -> str:
    """附件的对外 URL：公网模式拼 ``public_base_url`` 绝对地址（供应商可拉取），本地模式返回相对路径。"""
    path = f"{VIDEO_URL_PREFIX}/{session_id}/{quote(file_id, safe='')}"
    base = SETTINGS.public_base_url.strip().rstrip("/")
    return f"{base}{path}" if base else path


def video_file_id_from_url(video_url: str, session_id: str) -> str | None:
    """解析本服务的相对或公网附件 URL；跨会话、第三方或形态非法时返回 None。"""
    relative_prefix = f"{VIDEO_URL_PREFIX}/{session_id}/"
    if video_url.startswith(relative_prefix):
        tail = video_url[len(relative_prefix) :]
    else:
        base = SETTINGS.public_base_url.strip().rstrip("/")
        absolute_prefix = f"{base}{relative_prefix}" if base else ""
        if not absolute_prefix or not video_url.startswith(absolute_prefix):
            return None
        tail = video_url[len(absolute_prefix) :]
    return _file_id(tail, VIDEO_MIME_BY_EXT)


def attachment_audio_url(session_id: str, file_id: str) -> str:
    return f"{AUDIO_URL_PREFIX}/{session_id}/{quote(file_id, safe='')}"


def audio_file_id_from_url(url: str, session_id: str) -> str | None:
    prefix = f"{AUDIO_URL_PREFIX}/{session_id}/"
    tail = url.removeprefix(prefix) if url.startswith(prefix) else ""
    return _file_id(tail, AUDIO_MIME_BY_EXT)


def resolve_audio_file(session_id: str, file_id: str) -> Path | None:
    return _media_file_path(session_id, file_id) if _file_id(file_id, AUDIO_MIME_BY_EXT) else None


def _stored_media_file_id(media_url: str, session_id: str) -> str | None:
    """已入库地址可能来自旧公网域名，按会话路径清理。提交与供应商直通仍须校验来源。"""
    try:
        path = urlsplit(media_url).path
    except ValueError:
        return None
    for prefix, allowed in ((VIDEO_URL_PREFIX, VIDEO_MIME_BY_EXT), (AUDIO_URL_PREFIX, AUDIO_MIME_BY_EXT)):
        marker = f"{prefix}/{session_id}/"
        start = path.find(marker)
        if start >= 0:
            tail = path[start + len(marker) :]
            return _file_id(tail, allowed)
    return None


def _media_file_path(session_id: str, file_id: str) -> Path | None:
    if not _FILE_NAME_RE.fullmatch(file_id):
        return None
    try:
        target = session_dir(session_id) / file_id
    except ValueError:
        return None
    return target if not target.is_symlink() and target.is_file() else None


def resolve_video_file(session_id: str, file_id: str) -> Path | None:
    return _media_file_path(session_id, file_id) if _file_id(file_id, VIDEO_MIME_BY_EXT) else None


def save_attachment(session_id: str, source: BinaryIO, ext: str, expected_size: int) -> Path:
    if ext not in AUDIO_MIME_BY_EXT and ext not in VIDEO_MIME_BY_EXT:
        raise ValueError("unsupported attachment format")
    target_dir = session_dir(session_id)
    target_dir.mkdir(parents=True, exist_ok=True)
    target = target_dir / f"{secrets.token_urlsafe(16)}{ext}"
    source.seek(0)
    stream = target.open("xb")
    try:
        with stream:
            remaining = expected_size
            while chunk := source.read(256 * 1024):
                remaining -= len(chunk)
                if remaining < 0:
                    raise ValueError("attachment exceeds declared size")
                stream.write(chunk)
            if remaining or expected_size <= 0:
                raise ValueError("incomplete attachment")
    except BaseException:
        target.unlink(missing_ok=True)
        raise
    return target


def _part_file_id(part: object, session_id: str) -> str | None:
    if not isinstance(part, dict) or part.get("type") not in {"input_video", "input_audio"}:
        return None
    return _stored_media_file_id(str(part.get("video_url") or part.get("audio_url") or ""), session_id)


def _media_messages(conversation_id: int) -> list[ColumnElement[bool]]:
    return [
        Message.conversation_id == conversation_id,
        Message.role == "user",
        Message.content_type == "multimodal_v1",
        Message.content.like('%"input_video"%') | Message.content.like('%"input_audio"%'),
    ]


def _load_parts(content: str | None) -> list | None:
    parts = safe_json_loads(content or "[]", default=[])
    return parts if isinstance(parts, list) else None


def _referenced_file_ids(parts: list, session_id: str) -> set[str]:
    return {file_id for part in parts if (file_id := _part_file_id(part, session_id))}


def _parse_message_parts(messages: Sequence[Message]) -> list[tuple[Message, list]]:
    return [(message, parts) for message in messages if (parts := _load_parts(message.content)) is not None]


def _collect_message_parts(messages: Sequence[Message], session_id: str) -> tuple[list[tuple[Message, list]], set[str]]:
    parsed = _parse_message_parts(messages)
    file_ids: set[str] = set()
    for _message, parts in parsed:
        file_ids |= _referenced_file_ids(parts, session_id)
    return parsed, file_ids


def _rewrite_rows(
    parsed: Sequence[tuple[Message, list]], discarded: set[str], session_id: str, *, copy_to: str | None = None
) -> int:
    """只重写本会话的媒体，已清理的录音保留转写文本。"""
    rewritten = 0
    for message, parts in parsed:
        changed = False
        for index, part in enumerate(parts):
            file_id = _part_file_id(part, session_id)
            if file_id is None:
                continue
            if file_id in discarded:
                fallback = AUDIO_PRUNED_TEXT if part["type"] == "input_audio" else VIDEO_PRUNED_TEXT
                parts[index] = {"type": "input_text", "text": part.get("transcript") or fallback}
            elif copy_to is None:
                continue
            elif part["type"] == "input_audio":
                part["audio_url"] = attachment_audio_url(copy_to, file_id)
            else:
                part["video_url"] = attachment_video_url(copy_to, file_id)
            changed = True
        if changed:
            message.content = json.dumps(parts, ensure_ascii=False)
            rewritten += 1
    return rewritten


def _unlink_files(paths: list[Path], *, strict: bool = False) -> None:
    for path in paths:
        try:
            path.unlink()
        except FileNotFoundError:
            continue
        except OSError:
            if strict:
                raise
            logger.warning("attachment cleanup failed", exc_info=True)


async def enforce_session_quota(db: AsyncSession, session_id: str, incoming: Path) -> None:
    """新上传校验成功后才淘汰旧文件，提交引用改写后再删除。"""
    root = session_dir(session_id)

    def _overflow_victims() -> list[Path]:
        entries: list[tuple[float, int, Path]] = []
        total = incoming.stat().st_size
        for p in root.iterdir():
            try:
                if (
                    p == incoming
                    or not _file_id(p.name, VIDEO_MIME_BY_EXT)
                    and not _file_id(p.name, AUDIO_MIME_BY_EXT)
                    or p.is_symlink()
                ):
                    continue
                stat = p.stat()
            except FileNotFoundError:
                continue
            entries.append((stat.st_mtime, stat.st_size, p))
            total += stat.st_size
        if total <= SETTINGS.attachment_session_quota_bytes:
            return []
        victims: list[Path] = []
        for _mtime, size, p in sorted(entries):  # 最旧在前
            if total <= SETTINGS.attachment_session_quota_bytes:
                break
            total -= size
            victims.append(p)
        return victims

    victims = await asyncio.to_thread(_overflow_victims)
    if not victims:
        return
    file_ids = {p.name for p in victims}
    # populate_existing 固化列级查询恒取 DB 新值的改写基准。
    messages = (
        await db.scalars(
            select(Message).where(*_media_messages(int(session_id))).execution_options(populate_existing=True)
        )
    ).all()
    parsed = _parse_message_parts(messages)
    rewritten = _rewrite_rows(parsed, file_ids, session_id)
    if rewritten:
        await commit_conversation(db)
    await run_blocking(_unlink_files, victims, strict=True)
    logger.info(
        "session media quota eviction",
        extra={
            "session_id": session_id,
            "evicted": len(file_ids),
            "rewritten_rows": rewritten,
        },
    )


async def detached_attachments(db: AsyncSession, conversation_id: int, from_id: int = 0) -> list[Path]:
    """按时间倒序读取待删区间，再从候选中排除仍有引用的文件。"""
    session_id = str(conversation_id)
    query = select(Message.id, Message.content).where(*_media_messages(conversation_id)).order_by(Message.id.desc())
    rows = await db.stream(query.execution_options(yield_per=128))
    files: set[str] = set()
    try:
        async for message_id, content in rows:
            if message_id < from_id and not files:
                break
            references = _referenced_file_ids(_load_parts(content) or [], session_id)
            if message_id >= from_id:
                files.update(references)
            else:
                files.difference_update(references)
    finally:
        await rows.close()
    root = session_dir(session_id)
    return [root / name for name in files]


async def remove_attachments(files: list[Path]) -> None:
    if files:
        await run_blocking(_unlink_files, files)


async def prune_media_before(db: AsyncSession, conversation_id: int, boundary: int) -> None:
    """摘要清理保留消息。先提交占位文本，再移除区间外不再引用的文件。"""
    session_id = str(conversation_id)
    conditions = _media_messages(conversation_id)
    messages = await db.scalars(
        select(Message).where(*conditions, Message.id < boundary).execution_options(populate_existing=True)
    )
    parsed, file_ids = _collect_message_parts(messages.all(), session_id)
    if not file_ids:
        return
    for content in await db.scalars(select(Message.content).where(*conditions, Message.id >= boundary)):
        file_ids -= _referenced_file_ids(_load_parts(content) or [], session_id)
        if not file_ids:
            return
    _rewrite_rows(parsed, file_ids, session_id)
    await commit_conversation(db)
    root = session_dir(session_id)
    await remove_attachments([root / name for name in file_ids])


def _copy_media_files(
    source_session_id: str, target_session_id: str, file_ids: set[str], stop: threading.Event
) -> set[str]:
    """沿用源文件 mtime，保留配额淘汰顺序。"""
    target_dir = session_dir(target_session_id)
    copied: set[str] = set()
    for file_id in file_ids:
        if stop.is_set():
            break
        source = _media_file_path(source_session_id, file_id)
        if source is None:
            continue
        target_dir.mkdir(parents=True, exist_ok=True)
        try:
            shutil.copy2(source, target_dir / file_id)
        except FileNotFoundError:
            if source.exists():
                raise
            continue
        copied.add(file_id)
    return copied


async def copy_forked_media_attachments(db: AsyncSession, source_session_id: str, target_session_id: str) -> int:
    """源文件已清理则改写为占位。调用方负责提交，失败时回收副本目录。"""
    messages = (await db.scalars(select(Message).where(*_media_messages(int(target_session_id))))).all()
    parsed, file_ids = _collect_message_parts(messages, source_session_id)
    if not file_ids:
        return 0
    stop = threading.Event()
    copy_task = asyncio.create_task(
        run_blocking(_copy_media_files, source_session_id, target_session_id, file_ids, stop)
    )
    try:
        copied = await asyncio.shield(copy_task)
    except asyncio.CancelledError:
        # 线程无法中断：通知它在文件之间停止并等其退出，调用方随后撤销派生会话时目录才不会被它重建。
        stop.set()
        await cancel_and_wait([copy_task])
        raise
    return _rewrite_rows(parsed, file_ids - copied, source_session_id, copy_to=target_session_id)


def _video_data_url(path: Path) -> str:
    with path.open("rb") as source, StringIO() as encoded:
        encoded.write(f"data:{VIDEO_MIME_BY_EXT[path.suffix]};base64,")
        # 每段取三个字节的整数倍，填充只出现在最后一段。
        while chunk := source.read(3 * 256 * 1024):
            encoded.write(base64.b64encode(chunk).decode("ascii"))
        return encoded.getvalue()


async def inline_video_parts(items: list, *, expected_session_id: str) -> list:
    """从最近消息起分配内联名额。已验证的公网地址直通，缺失或越界时降级。"""
    budget = VIDEO_INLINE_MAX_PER_REQUEST
    encoded: dict[str, str] = {}
    out = items.copy()
    for index in reversed(range(len(items))):
        item = items[index]
        if not isinstance(item, dict) or not isinstance(item.get("content"), list):
            continue
        parts = item["content"].copy()
        for pos, part in enumerate(parts):
            if not isinstance(part, dict) or part.get("type") != "input_video":
                continue
            url = str(part.get("video_url") or "")
            public = url.startswith(("http://", "https://"))
            file_id = video_file_id_from_url(url, expected_session_id)
            if file_id and (public or budget):
                path = resolve_video_file(expected_session_id, file_id)
                if public and path is not None:
                    continue
                if path is not None:
                    try:
                        if file_id not in encoded:
                            encoded[file_id] = await run_blocking(_video_data_url, path)
                        parts[pos] = {"type": "input_video", "video_url": encoded[file_id]}
                        budget -= 1
                        continue
                    except OSError as exc:
                        logger.warning("video attachment unavailable", extra={"error_type": type(exc).__name__})
            parts[pos] = {"type": "input_text", "text": VIDEO_DEGRADED_TEXT}
        out[index] = {**item, "content": parts}
    return out
