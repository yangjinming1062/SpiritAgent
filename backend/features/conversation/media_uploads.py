"""媒体请求用例；业务校验与资产处理由所属模块执行。"""

from pathlib import Path

from infrastructure.async_io import KeyedLocks, run_blocking
from infrastructure.config import SETTINGS
from infrastructure.constants import STT_MAX_AUDIO_BYTES
from infrastructure.request_errors import RequestError
from infrastructure.uploads import UploadSource
from infrastructure.video_processing.audio import probe_audio
from infrastructure.video_processing.ffmpeg import VideoProcessError, VideoToolUnavailableError, probe_video
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from features.conversation.attachments import (
    AUDIO_MIME_BY_EXT,
    VIDEO_MIME_BY_EXT,
    attachment_audio_url,
    attachment_video_url,
    enforce_session_quota,
    resolve_audio_file,
    resolve_video_file,
    save_attachment,
)
from features.conversation.models import Conversation, parse_session_id
from features.conversation.speech_contracts import ChatAudioUploadResponse, ChatVideoUploadResponse
from features.media.http_contracts import MediaFile

_upload_locks = KeyedLocks[str]()


async def serve_session_video(session_id: str, file_id: str) -> MediaFile:
    """提供会话视频附件。公开（不鉴权）：file_id 为不可猜测 token，且公网模式下供应商需直接拉取。"""
    path = resolve_video_file(session_id, file_id)
    if path is None:
        raise RequestError(status_code=404, message="Video not found", code="not_found")
    return MediaFile(path=path, media_type=VIDEO_MIME_BY_EXT[path.suffix])


async def serve_session_audio(session_id: str, file_id: str, db: AsyncSession, user_id: int) -> MediaFile:
    if await Conversation.by_session_id(db, session_id, user_id=user_id) is None:
        raise RequestError(status_code=404, message="Audio not found")
    path = resolve_audio_file(session_id, file_id)
    if path is None:
        raise RequestError(status_code=404, message="Audio not found")
    await db.commit()
    return MediaFile(path=path, media_type=AUDIO_MIME_BY_EXT[path.suffix])


async def _upload(
    db: AsyncSession, user_id: int, file: UploadSource, session_id: str, *, audio: bool
) -> tuple[Path, float]:
    conversation_id = parse_session_id(session_id.strip())
    if conversation_id is None:
        raise RequestError(422, "Invalid session_id", code=None if audio else "invalid_session_id")
    session_id = str(conversation_id)
    owner = select(Conversation.id).where(Conversation.id == conversation_id, Conversation.user_id == user_id)
    if await db.scalar(owner) is None:
        raise RequestError(404, "Session not found", code="not_found")
    await db.commit()

    ext = Path(file.filename or "").suffix.lower()
    size = file.size
    if audio:
        if not size or size < 0:
            raise RequestError(422, "Empty audio")
        if size > min(STT_MAX_AUDIO_BYTES, SETTINGS.attachment_session_quota_bytes):
            raise RequestError(413, "Audio exceeds upload or session byte limit")
        if ext not in AUDIO_MIME_BY_EXT:
            raise RequestError(415, "Unsupported audio format")
    else:
        if ext not in VIDEO_MIME_BY_EXT:
            formats = ", ".join(sorted(VIDEO_MIME_BY_EXT))
            raise RequestError(415, f"Unsupported video format (allowed: {formats})", code="unsupported_video_format")
        if size is None or size <= 0:
            raise RequestError(422, "Video size unavailable")
        maximum = SETTINGS.video_attachment_max_bytes
        if size > maximum:
            hint = (
                ""
                if maximum == SETTINGS.attachment_session_quota_bytes
                else "；配置 server.public_base_url 后可经公网 URL 发送更大文件"
            )
            raise RequestError(413, f"视频最多 {maximum} 字节，请压缩后上传{hint}。", code="payload_too_large")
    saved: Path | None = None

    def save() -> tuple[Path, float]:
        nonlocal saved
        saved = save_attachment(session_id, file.file, ext, size)
        duration = probe_audio(saved) if audio else probe_video(saved).duration_seconds
        return saved, duration

    async with _upload_locks[session_id]:
        try:
            try:
                path, duration = await run_blocking(save)
            except VideoToolUnavailableError as exc:
                raise RequestError(503, str(exc)) from exc
            except (ValueError, VideoProcessError) as exc:
                message = "无法读取音频，请重新录制或上传有效音频" if audio else "无法读取视频，请上传完整的视频文件"
                raise RequestError(422, message) from exc
            if await db.scalar(owner.with_for_update()) is None:
                raise RequestError(404, "Session not found", code="not_found")
            await enforce_session_quota(db, session_id, path)
            await db.commit()
            return path, duration
        except BaseException:
            if saved is not None:
                saved.unlink(missing_ok=True)
            raise


async def upload_chat_audio(
    db: AsyncSession, user_id: int, file: UploadSource, session_id: str
) -> ChatAudioUploadResponse:
    path, duration = await _upload(db, user_id, file, session_id, audio=True)
    return ChatAudioUploadResponse(
        url=attachment_audio_url(session_id.strip(), path.name),
        mime_type=AUDIO_MIME_BY_EXT[path.suffix],
        duration=duration,
    )


async def upload_chat_video(
    db: AsyncSession, user_id: int, file: UploadSource | None = None, session_id: str = ""
) -> ChatVideoUploadResponse:
    if file is None:
        raise RequestError(422, "Missing video file", code="missing_video_file")
    path, _ = await _upload(db, user_id, file, session_id, audio=False)
    return ChatVideoUploadResponse(url=attachment_video_url(session_id.strip(), path.name))
