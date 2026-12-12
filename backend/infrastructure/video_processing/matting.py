"""角色图片与视频帧透明化：细化 alpha 与前景颜色。"""

import math
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING

import cv2
import numpy as np
from PIL import Image

from infrastructure.config import SETTINGS
from infrastructure.video_processing.ffmpeg import (
    ActionMaterialRejectedError,
    VideoProcessError,
    VideoToolUnavailableError,
)

from .inference import cpu_session

if TYPE_CHECKING:
    from scipy.sparse import csr_matrix

_IMAGE_MATTING_MAX_PIXELS = 1_000_000


def require_matting_model() -> Path:
    path = Path(SETTINGS.data_dir) / "models" / f"{SETTINGS.matting_model}.onnx"
    if not path.is_file():
        raise VideoToolUnavailableError("抠像模型未就绪，请配置后再生成图片或动作", internal=f"missing {path}")
    return path


class ForegroundMatte:
    """ISNet 只确定前景，不以颜色距离删除皮肤、衣物或毛发。"""

    def __init__(self, model_path: Path) -> None:
        self.session = cpu_session(model_path, threads=4)
        self.input_name = self.session.get_inputs()[0].name

    def _probabilities(self, rgb: Image.Image) -> Image.Image:
        with rgb.resize((1024, 1024), Image.Resampling.BILINEAR) as resized:
            tensor = np.ascontiguousarray(np.asarray(resized).transpose(2, 0, 1), dtype=np.float32)
        tensor /= 255.0
        tensor -= 0.5
        mask = np.squeeze(self.session.run(None, {self.input_name: tensor[None]})[0]).astype(np.float32, copy=False)
        if mask.ndim != 2 or not mask.size or not np.isfinite(mask).all():
            raise VideoProcessError("抠像模型返回无效遮罩")
        # 固定概率标尺，避免逐帧拉伸放大边缘闪烁。
        return Image.fromarray(np.clip(mask, 0, 1)).resize(rgb.size, Image.Resampling.BILINEAR)

    def apply(self, image: Image.Image) -> Image.Image:
        rgb = image if image.mode == "RGB" else image.convert("RGB")
        mask = self._probabilities(rgb)
        background = _uniform_background(rgb)
        result = Image.new("RGBA", rgb.size)
        # 缩放后再分块，避免跨块插值接缝和多份原尺寸浮点画布。
        stride = max(1, 262144 // rgb.width)
        for y in range(0, rgb.height, stride):
            box = (0, y, rgb.width, min(y + stride, rgb.height))
            alpha = np.asarray(mask.crop(box)) - 0.02
            alpha /= 0.96
            tile = rgb.crop(box)
            if background is not None:
                tile = _remove_background_color(tile, alpha, background)
            tile.putalpha(_byte_image(alpha))
            result.paste(tile, box)
        return result


def _uniform_background(image: Image.Image) -> np.ndarray | None:
    w, h = image.size
    dx, dy = min(w, 3), min(h, 3)
    edges = ((0, 0, w, dy), (0, h - dy, w, h), (0, 0, dx, h), (w - dx, 0, w, h))
    border = np.concatenate([np.asarray(image.crop(box)).reshape(-1, 3) for box in edges]).astype(np.float32)
    border /= 255.0
    background = np.median(border, axis=0)
    return background if float(np.quantile(np.abs(border - background), 0.9)) < 0.035 else None


def _byte_image(values: np.ndarray) -> Image.Image:
    """就地量化不再使用的浮点像素。"""
    np.clip(values, 0, 1, out=values)
    values *= 255
    np.rint(values, out=values)
    return Image.fromarray(values.astype(np.uint8))


def _remove_background_color(tile: Image.Image, alpha: np.ndarray, background: np.ndarray) -> Image.Image:
    edge = (alpha > 0.08) & (alpha < 0.98)
    if not edge.any():
        return tile
    # 只校正半透明边缘。其余像素按完全不透明计算，保留原 RGB。
    weight = np.where(edge, alpha, np.float32(1))
    spill = 1 - weight
    channels = []
    for channel, color in zip(tile.split(), background, strict=True):
        foreground = np.asarray(channel, dtype=np.float32)
        foreground /= 255.0
        foreground -= spill * color
        foreground /= weight
        channels.append(_byte_image(foreground))
    return Image.merge("RGB", channels)


def keep_screen_foreground(image: Image.Image, segmented: Image.Image) -> Image.Image:
    """在中性幕布前，把分割漏掉的有色轮廓交给边缘估计。"""
    size = tuple(max(2, round(edge * min(1, 256 / max(image.size)))) for edge in image.size)
    rgb = np.asarray(image.resize(size, Image.Resampling.BILINEAR), dtype=np.int16)
    strip = max(1, min(size) // 20)
    alpha = segmented.getchannel("A")
    probe = alpha.resize(size, Image.Resampling.BILINEAR)
    background = np.asarray(probe) <= 32
    perimeter = np.ones(background.shape, dtype=bool)
    perimeter[strip:-strip, strip:-strip] = False
    # 近景可与画框相交。幕布测试只从画面边缘可见的背景取样。
    border = rgb[background & perimeter]
    if len(border) < 64:
        return segmented
    low, high = np.quantile(border.mean(axis=1), (0.05, 0.95))
    if high - low > 90 or np.quantile(np.ptp(border, axis=1), 0.9) > 28:
        raise ActionMaterialRejectedError("主体视频出现了复杂布景，无法可靠分离人物，请重新生成")
    screen_color = np.median(border, axis=0)
    chroma = np.ptp(rgb - screen_color, axis=2)
    cutoff = max(16.0, float(np.quantile(np.ptp(border - screen_color, axis=1), 0.95)) + 8)
    near_subject = cv2.dilate(np.asarray(probe), np.ones((21, 21), np.uint8))
    uncertain = (chroma > cutoff) & (near_subject > 64)
    # 只扩展三分图的未知区域，因为颜色差异无法直接给出袖纱、发丝等半透明像素的 alpha。
    support = Image.fromarray(uncertain.astype(np.uint8) * 40).resize(image.size, Image.Resampling.BILINEAR)
    result = segmented.copy()
    result.putalpha(Image.fromarray(np.maximum(np.asarray(alpha), np.asarray(support))))
    return result


def _edge_preconditioner(matrix: "csr_matrix") -> Callable[[np.ndarray], np.ndarray]:
    from pymatting import ichol

    # 按未知像素预留稀疏分解空间。高填充矩阵超额时仍可使用库的完整容量。
    try:
        return ichol(matrix, max_nnz=64 * matrix.shape[0])
    except ValueError as exc:
        if "max_nnz" not in str(exc):
            raise
    return ichol(matrix)


def refine_foreground_edges(
    image: Image.Image, segmented: Image.Image, *, max_pixels: int = _IMAGE_MATTING_MAX_PIXELS
) -> Image.Image:
    """分割只提供已知区域；边缘另估计覆盖率与未混入背景的前景颜色。"""
    # 首次导入会编译数值内核，只在媒体处理线程中加载，避免阻塞服务启动。
    from pymatting import estimate_alpha_cf, estimate_foreground_ml

    mask = segmented.getchannel("A")
    bounds = mask.point(lambda value: 255 if value > 5 else 0).getbbox()
    if bounds is None:
        raise VideoProcessError("图片抠像未找到可见前景")
    padding = max(3, math.ceil(max(image.size) / 200)) + 3
    left, top, right, bottom = bounds
    bounds = (
        max(0, left - padding),
        max(0, top - padding),
        min(image.width, right + padding),
        min(image.height, bottom + padding),
    )
    source = image.crop(bounds)
    if source.mode != "RGB":
        source = source.convert("RGB")
    region_mask = mask.crop(bounds)
    scale = min(1.0, math.sqrt(max_pixels / (source.width * source.height)))
    size = (int(source.width * scale), int(source.height * scale))
    if min(size) < 3:
        raise VideoProcessError("角色图片过于细长或尺寸过小，无法可靠处理透明边缘")
    work = source.resize(size, Image.Resampling.LANCZOS) if size != source.size else source
    work_mask = region_mask.resize(size, Image.Resampling.BILINEAR)
    radius = max(1, round(max(size) / 200))
    kernel_size = 2 * radius + 1
    # 只收缩确定前景，保留肢体之间的细窄背景。
    pixels = np.asarray(work_mask)
    foreground = cv2.erode(pixels, np.ones((kernel_size, kernel_size), np.uint8)) >= 250
    background = pixels <= 5
    if not foreground.any() or not background.any():
        raise VideoProcessError("主体透明边缘缺少可靠前景或背景，请更换清晰完整的素材")
    trimap = np.full((size[1], size[0]), 0.5, dtype=np.float64)
    trimap[foreground], trimap[background] = 1.0, 0.0
    try:
        alpha = estimate_alpha_cf(
            np.asarray(work, dtype=np.float64) / 255,
            trimap,
            preconditioner=_edge_preconditioner,
            cg_kwargs={"maxiter": 2000},
        )
        if alpha.shape != trimap.shape or not np.isfinite(alpha).all():
            raise ValueError("invalid image alpha")
        alpha = np.asarray(
            Image.fromarray(alpha.astype(np.float32)).resize(source.size, Image.Resampling.BILINEAR)
        ).clip(0, 1)
        original = np.asarray(source, dtype=np.float32) / 255
        colors = estimate_foreground_ml(original, alpha)
        if colors.shape != original.shape or not np.isfinite(colors).all():
            raise ValueError("invalid image foreground")
    except (ValueError, RuntimeError, np.linalg.LinAlgError) as exc:
        raise VideoProcessError("主体透明边缘处理失败，请重试处理原素材", internal=str(exc)) from exc
    # 不对确定的不透明主体做颜色重建，避免改变白色衣物、道具及实体细节。
    np.copyto(colors, original, where=(alpha >= 1 - 1e-6)[..., None])
    colors[alpha == 0] = 0
    region = _byte_image(colors)
    region.putalpha(_byte_image(alpha))
    result = segmented.copy()
    result.paste(region, bounds[:2])
    return result


def matte_image(image: Image.Image, model_path: Path) -> Image.Image:
    """静态图片以 ISNet 建立三分图，再求解 alpha 与前景颜色；保留原画布。"""
    return refine_foreground_edges(image, ForegroundMatte(model_path).apply(image))
