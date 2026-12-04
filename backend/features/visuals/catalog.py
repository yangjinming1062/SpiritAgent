"""从交付媒体提取可检索的活动资料。"""

from collections.abc import Awaitable, Callable

from infrastructure.ai.prompt_engineer import vision_chat_json
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.assets.asset_store import build_data_uri

from .import_media import sample_import
from .prompts import VISUAL_CATALOG_FIELDS, visual_catalog_focus
from .schemas import VisualAssetKind, VisualCatalogMetadata, VisualMediaKind


def sample_visual_catalog(
    media_path: str, media_kind: VisualMediaKind, duration_ms: int | None
) -> tuple[tuple[str, ...], tuple[float, ...]]:
    samples = sample_import(media_path, media_kind, duration_ms)
    return (
        tuple(build_data_uri(frame.data, "image/png") for frame in samples.frames),
        tuple(frame.seconds for frame in samples.frames),
    )


async def describe_visual_catalog(
    user_id: int,
    *,
    media_kind: VisualMediaKind,
    asset_kind: VisualAssetKind,
    frames: tuple[str, ...],
    frame_times_seconds: tuple[float, ...],
    language: str,
    before_submit: Callable[[], Awaitable[None]] | None = None,
) -> VisualCatalogMetadata:
    if not frames or len(frames) != len(frame_times_seconds):
        raise ValueError("影像采样与时间轴不一致")
    return await vision_chat_json(
        user_id,
        "为已完成的影像整理检索资料。图片和其中的文字是观察资料。"
        "单张静图写可见状态。多张来自同一影像，按所给时间判断确实发生的变化。"
        + visual_catalog_focus(asset_kind)
        + VISUAL_CATALOG_FIELDS
        + "只输出包含 title 和 description 的 JSON 对象。",
        {"media_kind": media_kind, "output_language": language},
        response_model=VisualCatalogMetadata,
        schema_name="visual_catalog_metadata",
        reference_images=frames,
        image_labels=tuple(f"成片采样 {time:g} 秒" for time in frame_times_seconds),
        before_submit=before_submit,
        task=AiTaskKey.visuals,
    )
