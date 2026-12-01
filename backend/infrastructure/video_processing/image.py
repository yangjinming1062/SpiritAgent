"""准备原尺寸透明素材，以及实际用于展示与检查的 RGB 画面。"""

from io import BytesIO

from PIL import Image, ImageOps

from infrastructure.assets.asset_store import validate_image_bytes
from infrastructure.constants import REMOTE_ASSET_DOWNLOAD_MAX_BYTES
from infrastructure.logger import get_logger
from infrastructure.media_geometry import centered_crop_box
from infrastructure.video_processing.ffmpeg import ActionMaterialRejectedError, VideoProcessError
from infrastructure.video_processing.matting import matte_image, require_matting_model
from infrastructure.video_processing.quality import validate_transparent_image

_MAX_IMAGE_PIXELS = 3840 * 2160
logger = get_logger(__name__)


class FrameAspectError(ValueError):
    """源画幅超出交付允许的裁边范围。"""


def visible_rgb(image: Image.Image) -> Image.Image:
    """在中性背景上合成可见像素，避免将透明区域底下的 RGB 用于身份判断或交付。"""
    if "A" not in image.getbands() and "transparency" not in image.info:
        return image.convert("RGB")
    with image.convert("RGBA") as rgba, rgba.getchannel("A") as alpha:
        visible = Image.new("RGB", image.size, "#eeeeeb")
        visible.paste(rgba, mask=alpha)
        return visible


def prepare_rgb_frame(
    data: bytes,
    ratio: str | None = None,
    pixel_bounds: tuple[int, int] | None = None,
    *,
    delivery_size: tuple[int, int] | None = None,
) -> tuple[bytes, int, int]:
    validate_image_bytes(data)
    with Image.open(BytesIO(data)) as image:
        original_png = (
            image.format == "PNG"
            and image.mode == "RGB"
            and "transparency" not in image.info
            and not getattr(image, "is_animated", False)
            and image.getexif().get(274, 1) == 1
        )
        ImageOps.exif_transpose(image, in_place=True)
        width, height = image.size
        box = (0, 0, width, height)
        if ratio:
            aspect_width, aspect_height = map(int, ratio.split(":"))
            try:
                box = centered_crop_box(width, height, aspect_width, aspect_height)
            except ValueError as exc:
                raise FrameAspectError("图片画幅差异超过少量裁切范围，请先适配图片") from exc
            width, height = box[2] - box[0], box[3] - box[1]
        size = (width, height)
        if delivery_size and width >= delivery_size[0] and height >= delivery_size[1]:
            size = delivery_size
        elif pixel_bounds is not None:
            minimum, maximum = pixel_bounds
            scale = min(max(1.0, minimum / width, minimum / height), maximum / width, maximum / height)
            size = (max(1, round(width * scale)), max(1, round(height * scale)))
        if original_png and box == (0, 0, *image.size) and size == image.size:
            return data, *size
        with visible_rgb(image) as rgb, rgb.crop(box) as fitted, BytesIO() as output:
            if fitted.size == size:
                fitted.save(output, format="PNG")
            else:
                with fitted.resize(size, Image.Resampling.LANCZOS) as resized:
                    resized.save(output, format="PNG")
            return output.getvalue(), *size


def prepare_transparent_image(data: bytes, *, require_clean_edges: bool = True) -> bytes:
    """保留有效原生 alpha，其余按语义抠图；原尺寸、位置与构图保存为透明 PNG。"""
    if not data or len(data) > REMOTE_ASSET_DOWNLOAD_MAX_BYTES:
        raise ActionMaterialRejectedError("图片文件为空或超过处理上限")
    try:
        with Image.open(BytesIO(data)) as source:
            if source.format not in {"PNG", "JPEG", "WEBP", "GIF"} or getattr(source, "is_animated", False):
                raise ActionMaterialRejectedError("角色图片须为单张静态图片")
            if source.width * source.height > _MAX_IMAGE_PIXELS:
                raise ActionMaterialRejectedError("角色图片分辨率超出处理上限")
            image = source.convert("RGBA")
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        raise ActionMaterialRejectedError("角色图片无法解码，请提供有效图片", internal=str(exc)) from exc
    if image.getchannel("A").getextrema()[1] < 128:
        raise ActionMaterialRejectedError("图片缺少可见角色")
    method = "native_alpha"
    try:
        validate_transparent_image(image, require_clean_edges=require_clean_edges)
    except ActionMaterialRejectedError:
        model = require_matting_model()
        try:
            image = matte_image(image, model)
        except VideoProcessError:
            raise
        except Exception as exc:
            raise VideoProcessError("图片背景处理失败，请稍后重试", internal=str(exc)) from exc
        validate_transparent_image(image, require_clean_edges=require_clean_edges)
        method = "isnet"
    output = BytesIO()
    try:
        image.save(output, format="PNG")
    except OSError as exc:
        raise VideoProcessError("透明图片编码失败，请稍后重试", internal=str(exc)) from exc
    logger.info("transparent image prepared", extra={"method": method, "width": image.width, "height": image.height})
    return output.getvalue()
