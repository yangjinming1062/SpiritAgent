"""原位升级使用的固定首帧与原图呈现条件。"""

import hashlib
from io import BytesIO

from infrastructure.assets.asset_store import build_data_uri, resolve_asset_reference
from PIL import Image

from .import_media import image_frame
from .repository import VisualStateError
from .schemas import MediaSemantics, VisualUpgradeImageRef


def read_upgrade_image(image: VisualUpgradeImageRef) -> bytes:
    resolved = resolve_asset_reference(image.path)
    if resolved is None:
        raise VisualStateError("原图文件无法读取")
    try:
        data = resolved[0].read_bytes()
        if hashlib.sha256(data).hexdigest() != image.content_hash:
            raise VisualStateError("原图文件已变化，请刷新后重试")
        with Image.open(BytesIO(data)) as picture:
            if getattr(picture, "n_frames", 1) != 1:
                raise VisualStateError("多帧动图已经有连续画面，只能升级静态图片")
            picture.load()
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        raise VisualStateError("无法解码这张原图") from exc
    return data


def upgrade_reference_uri(image: VisualUpgradeImageRef) -> str:
    return build_data_uri(image_frame(read_upgrade_image(image)), "image/png")


def upgrade_motion_context(image: VisualUpgradeImageRef | None) -> dict[str, object]:
    if image is None:
        return {}
    return {"fixed_image": True, "image_usage": image.usage.model_dump() if image.usage else None}


def preserves_image_usage(original: MediaSemantics, actual: MediaSemantics) -> bool:
    transitions = {"sleeping", "waking"}
    return (
        actual.activity_type == original.activity_type
        and (not original.auto_selectable or actual.auto_selectable)
        and transitions.intersection(actual.semantic_tags) == transitions.intersection(original.semantic_tags)
        and actual.day_phase in (None, original.day_phase)
        and set(actual.scene_tags).issubset(original.scene_tags)
        and set(actual.avoid_activity_types).issubset(original.avoid_activity_types)
        and set(actual.avoid_scene_tags).issubset(original.avoid_scene_tags)
    )
