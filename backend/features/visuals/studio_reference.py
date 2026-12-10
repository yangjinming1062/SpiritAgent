"""创作页参考素材的校验、账户归属及制作时的冻结引用。"""

import asyncio
import math
import re
from datetime import timedelta
from io import BytesIO
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory

from infrastructure.ai.llm_client import build_provider, resolve_provider_chain
from infrastructure.ai.providers.base import ProviderConfig, ProviderError, VideoGenProvider, VideoReferenceMetadata
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.assets.asset_store import (
    build_data_uri,
    client_asset_url,
    compute_file_sha256,
    resolve_asset_reference,
    save_companion_asset_async,
    sniff_media_ext,
    unlink_companion_asset,
    validate_image_bytes,
)
from infrastructure.async_io import run_blocking
from infrastructure.constants import VISUAL_REFERENCE_VIDEO_MAX_BYTES
from infrastructure.database import SESSION_LOCAL
from infrastructure.text import utc_now
from infrastructure.video_processing.desktop import extract_desktop_first_frame, sample_desktop_video_frames
from infrastructure.video_processing.ffmpeg import VideoProcessError, probe_video
from PIL import Image

from features.assets.lifecycle import enqueue_asset_cleanup

from .import_media import image_frame
from .repository import VisualCapabilityError, VisualStateError
from .schemas import (
    VISUAL_REFERENCE_ID_PATTERN,
    VisualMediaKind,
    VisualReferenceUpload,
    VisualStudioReference,
)

_DIRECTORY = "visuals/references"
_MAX_IMAGE_BYTES = 20 * 1024 * 1024
_IMAGE_REFERENCE_MAX_EDGE = 1280  # RGBA PNG 转 Base64 后仍可满足图片模型的 10 MB 上限。
_VIDEO_EXTENSIONS = {"mp4", "mov"}


class VisualReferenceMissing(VisualStateError):
    """参考原件不存在或已无法用原身份读取。"""


def studio_reference_id(reference: VisualStudioReference | None) -> str | None:
    return PurePosixPath(reference.path).name if reference is not None else None


async def ready_reference_video_providers(configs: list[ProviderConfig]) -> list[VideoGenProvider]:
    providers = [build_provider(config, VideoGenProvider) for config in configs]
    candidates = [
        provider
        for provider in providers
        if provider.supports_reference_image_count(1) and provider.supports_reference_video_count(1)
    ]
    ready = await asyncio.gather(*(provider.reference_video_ready() for provider in candidates))
    return [provider for provider, available in zip(candidates, ready, strict=True) if available]


async def reference_video_providers(user_id: int) -> list[VideoGenProvider]:
    async with SESSION_LOCAL() as db:
        configs = await resolve_provider_chain(db, user_id, "video_gen", task=AiTaskKey.visuals)
    return await ready_reference_video_providers(configs)


def _video_metadata(file: Path) -> VideoReferenceMetadata:
    probe = probe_video(file)
    if not math.isfinite(probe.duration_seconds) or not 2 <= probe.duration_seconds <= 15:
        raise VisualStateError("参考视频时长须为 2 到 15 秒")
    if not math.isfinite(probe.fps) or not 0 < probe.fps <= 120 or max(probe.width, probe.height) > 5760:
        raise VisualStateError("参考视频的分辨率或帧率超出处理范围")
    if "mov" not in probe.format_name.split(","):
        raise VisualStateError("参考视频须为 MP4 或 MOV")
    with Image.open(BytesIO(extract_desktop_first_frame(file))) as frame:
        display_width, display_height = frame.size
    return VideoReferenceMetadata(
        size_bytes=file.stat().st_size,
        extension=file.suffix.removeprefix("."),
        video_codec=probe.codec_name,
        audio_codecs=probe.audio_codecs,
        duration_seconds=probe.duration_seconds,
        width=probe.width,
        height=probe.height,
        display_width=display_width,
        display_height=display_height,
        fps=probe.fps,
    )


def _inspect_uploaded_video(data: bytes, extension: str) -> VideoReferenceMetadata:
    with TemporaryDirectory() as temporary:
        file = Path(temporary) / f"reference.{extension}"
        file.write_bytes(data)
        return _video_metadata(file)


def reference_video_issue(provider: VideoGenProvider, video: VideoReferenceMetadata) -> str | None:
    if not provider.supports_reference_image_count(1) or not provider.supports_reference_video_count(1):
        return "当前模型无法同时使用参考画面和参考视频"
    try:
        provider.validate_reference_video(video)
    except ProviderError as exc:
        return str(exc)
    return None


async def upload_studio_reference(user_id: int, data: bytes, kind: VisualMediaKind) -> VisualReferenceUpload:
    if kind == "image":
        if not data or len(data) > _MAX_IMAGE_BYTES:
            raise VisualStateError("参考图片须小于或等于 20 MB")
        try:
            data, _ = await run_blocking(validate_image_bytes, data, max_edge=_IMAGE_REFERENCE_MAX_EDGE)
        except (OSError, ValueError) as exc:
            raise VisualStateError("参考图片须为可读取的 PNG、JPEG、WebP 或 GIF") from exc
        extension = "png"
    else:
        if not data or len(data) > VISUAL_REFERENCE_VIDEO_MAX_BYTES:
            raise VisualStateError("参考视频须小于或等于 40 MB")
        extension = sniff_media_ext(data)
        if extension not in _VIDEO_EXTENSIONS:
            raise VisualStateError("参考视频须为 MP4 或 MOV")
        providers = await reference_video_providers(user_id)
        if not providers:
            raise VisualCapabilityError("当前没有可用的参考视频制作模型，请改用参考图或文字描述")
        try:
            video = await run_blocking(_inspect_uploaded_video, data, extension)
        except (OSError, ValueError, VideoProcessError) as exc:
            raise VisualStateError("无法读取参考视频") from exc
        issues = [reference_video_issue(provider, video) for provider in providers]
        if all(issues):
            raise VisualCapabilityError(f"参考视频不符合当前模型的规格。{issues[0]}")

    path = await save_companion_asset_async(data, user_id=user_id, label="ref", ext=extension, directory=_DIRECTORY)
    try:
        async with SESSION_LOCAL() as db:
            await enqueue_asset_cleanup(db, user_id, [path], not_before=utc_now() + timedelta(days=1))
            await db.commit()
    except (Exception, asyncio.CancelledError):
        await run_blocking(unlink_companion_asset, path)
        raise
    return VisualReferenceUpload(id=PurePosixPath(path).name, media_kind=kind, preview_url=client_asset_url(path))


def load_studio_reference(user_id: int, reference_id: str, *, allow_video: bool) -> VisualStudioReference:
    # 句柄只能定位本账户的创作参考目录，不能充当路径或外部 URL。
    if re.fullmatch(VISUAL_REFERENCE_ID_PATTERN, reference_id) is None:
        raise VisualReferenceMissing("参考素材已失效，请重新选择")
    path = f"companion-assets/{user_id}/{_DIRECTORY}/{reference_id}"
    resolved = resolve_asset_reference(path)
    if resolved is None:
        raise VisualReferenceMissing("参考素材已失效，请重新选择")
    file, mime = resolved
    if mime.startswith("video/") and not allow_video:
        raise VisualStateError("制作图片时请选择参考图")
    try:
        video = _video_metadata(file) if mime.startswith("video/") else None
        return VisualStudioReference(path=path, content_hash=compute_file_sha256(file), video=video)
    except (OSError, ValueError, VideoProcessError, VisualStateError) as exc:
        raise VisualReferenceMissing("无法读取参考素材，请重新选择") from exc


def studio_reference_file(reference: VisualStudioReference) -> Path:
    resolved = resolve_asset_reference(reference.path)
    try:
        if resolved and compute_file_sha256(resolved[0]) == reference.content_hash:
            return resolved[0]
    except OSError as exc:
        raise VisualReferenceMissing("参考素材无法读取，请重新选择") from exc
    raise VisualReferenceMissing("参考素材已失效，请重新选择")


def studio_planning_images(reference: VisualStudioReference) -> tuple[str, ...]:
    """图像用于整理要求；视频本身仍交给实际的参考视频模型。"""
    try:
        file = studio_reference_file(reference)
        if reference.video is None:
            return (build_data_uri(image_frame(file.read_bytes()), "image/png"),)
        samples = sample_desktop_video_frames(file, sample_count=3, max_edge=768)
        return tuple(build_data_uri(frame, "image/webp") for frame in samples.frames)
    except (OSError, ValueError, VideoProcessError) as exc:
        raise VisualReferenceMissing("无法读取参考素材，请重新选择") from exc
