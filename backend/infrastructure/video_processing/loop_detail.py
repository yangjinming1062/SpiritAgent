"""用固定机位循环的原图补回纹理，运动、遮挡及新增细节仍取自实际视频。"""

from collections import deque
from collections.abc import Iterator
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageOps

from infrastructure.media_geometry import centered_crop_box

from .ffmpeg import (
    ActionMaterialRejectedError,
    VideoProcessError,
    ffmpeg_stdin,
    probe_video,
    raw_video_frames,
    video_timeline,
)
from .image import visible_rgb

_FPS = 24
_MAX_EDGE = 2048
_MAX_LUMA_CHANGE = 16


@dataclass(frozen=True, slots=True)
class LoopOpening:
    image: bytes
    frame_count: int


def _grid(width: int, height: int) -> np.ndarray:
    y, x = np.indices((height, width), dtype=np.float32)
    return np.dstack((x, y))


def _sample(image: np.ndarray, coordinates: np.ndarray) -> np.ndarray:
    return cv2.remap(image, coordinates, None, cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)


def _ramp(value: np.ndarray) -> np.ndarray:
    x = np.clip(value, 0, 1)
    return x * x * (3 - 2 * x)


def _ease(fraction: float) -> float:
    x = min(fraction, 1.0)
    return x * x * (3 - 2 * x)


def _luma(image: np.ndarray) -> np.ndarray:
    return cv2.cvtColor(image, cv2.COLOR_RGB2GRAY)


def _tracked_frames(
    frames: Iterator[bytes], first: np.ndarray, last: np.ndarray, count: int
) -> Iterator[tuple[np.ndarray, float, np.ndarray]]:
    # 每帧独立对齐两个端点，避免累积跟踪误差。五帧滤波只平滑位移，不平均眼睑、发丝等画面。
    matcher = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
    matcher.setFinestScale(1)
    start, end = _luma(first), _luma(last)
    window: deque[tuple[np.ndarray, float, np.ndarray]] = deque(maxlen=5)
    for index in range(count + 2):
        if index < count:
            data = next(frames, None)
            if data is None:
                raise VideoProcessError("循环视频缺少画格")
            image = np.frombuffer(data, np.uint8).reshape(first.shape)
            gray = _luma(image)
            # 头尾吻合仍可能在段内切到别的景别。只允许固定机位的局部变化。
            if cv2.mean(cv2.absdiff(gray, start))[0] > _MAX_LUMA_CHANGE:
                raise ActionMaterialRejectedError("循环中途画面变化过大，请保持开场的取景与光线，连续拍摄局部动作")
            t = _ease(index / (count - 1))
            field = cv2.addWeighted(matcher.calc(gray, start, None), 1 - t, matcher.calc(gray, end, None), t, 0)
            entry = (image, t, cv2.GaussianBlur(field, (0, 0), 2.2))
            if not index:
                window.extend((entry, entry))
            window.append(entry)
        else:
            window.append(window[-1])
        if len(window) == 5:
            a, b, c, d, e = (row[2] for row in window)
            yield window[2][0], window[2][1], (a + 4 * b + 6 * c + 4 * d + e) / 16
    if next(frames, None) is not None:
        raise VideoProcessError("循环视频时间轴与解码画格不匹配")


def _restore(
    image: np.ndarray,
    boundary: np.ndarray,
    detail: np.ndarray,
    field: np.ndarray,
    native_grid: np.ndarray,
    delivery_grid: np.ndarray,
    sampled_box: tuple[int, int, int, int],
    distance: int,
) -> np.ndarray:
    left, top, right, bottom = sampled_box
    width, height = right - left, bottom - top
    size = width, height
    # 抑制静态区域的亚像素抖动。接缝两侧的短窗收敛到同一份原图。
    magnitude = cv2.magnitude(*cv2.split(field))
    motion = cv2.GaussianBlur(_ramp((magnitude - 0.12) / 0.62), (0, 0), 3)
    field *= motion[:, :, None] * _ease(distance / 4)
    changes = image.astype(np.float32) - _sample(boundary, native_grid + field)
    error = cv2.GaussianBlur(np.abs(changes).mean(axis=2), (0, 0), 1.6)
    # 残差来自当帧的受光和实际动作。原图无法解释的遮挡、新表面及快速运动退回当帧像素。
    # 睫毛等高对比边缘只需偏移一小部分像素就会产生很强的残差。先用局部纹理能量校正误差。
    luma = _luma(boundary).astype(np.float32)
    texture = np.sqrt(cv2.GaussianBlur((luma - cv2.GaussianBlur(luma, (0, 0), 2.6)) ** 2, (0, 0), 3))
    visibility = _ease(distance / 5)
    gain = np.maximum(0.38 * motion, 0.7 * _ramp((error - 3) / 14))
    gain *= visibility * (1 - 0.86 * _ramp((texture - 3) / 7))
    offset = cv2.resize(field, size, interpolation=cv2.INTER_CUBIC)
    offset[:, :, 0] *= width / image.shape[1]
    offset[:, :, 1] *= height / image.shape[0]
    # 采样网格裁掉的窄边使用开场原件，延续邻近位移，避免再次放大整幅图。
    if width != detail.shape[1] or height != detail.shape[0]:
        offset = cv2.copyMakeBorder(
            offset, top, detail.shape[0] - bottom, left, detail.shape[1] - right, cv2.BORDER_REPLICATE
        )
    result = _sample(detail, delivery_grid + offset).astype(np.float32)
    sampled = result[top:bottom, left:right]
    residual = cv2.GaussianBlur(changes, (0, 0), 2.8)
    sampled += cv2.resize(residual * gain[:, :, None], size, interpolation=cv2.INTER_CUBIC)
    # 运动边界两侧可能属于不同表面（例如笔尖和纸）。在邻域内整体保留原表演，避免拖弯静物。
    variation = cv2.magnitude(*cv2.split(field - cv2.GaussianBlur(field, (0, 0), 4)))
    risk = np.maximum(_ramp((variation - 0.85) / 1.05), _ramp((magnitude - 12) / 9))
    risk = np.maximum(risk, _ramp((error - 23 - 0.68 * texture) / 15))
    if risk.max() > 0.02:
        region = cv2.dilate(risk, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (19, 19)))
        weight = cv2.resize(cv2.GaussianBlur(region, (0, 0), 4.5), size)
        actual = cv2.resize(image, size, interpolation=cv2.INTER_CUBIC).astype(np.float32)
        actual += 0.52 * (actual - cv2.GaussianBlur(actual, (0, 0), 1.55))
        sampled += (actual - sampled) * weight[:, :, None] * visibility
    return np.clip(np.rint(result), 0, 255).astype(np.uint8)


def restore_steady_loop(
    src: Path, dst: Path, opening: LoopOpening, *, target: tuple[int, int] | None = None
) -> tuple[int, int]:
    """仅处理已用同图首末帧约束的本地原生画幅视频。返回静音成片尺寸。"""
    probe = probe_video(src)
    native = probe.width, probe.height
    if min(native) < 32 or max(native) > _MAX_EDGE or probe.duration_seconds > 16 or abs(probe.fps - _FPS) > 0.01:
        raise VideoProcessError("本地循环视频尺寸、时长或帧率异常")
    times, _ = video_timeline(src)
    count = len(times)
    if (
        count != opening.frame_count
        or not 5 <= count <= _FPS * 16
        or not np.allclose(np.diff(times), 1 / _FPS, atol=0.001)
    ):
        raise ActionMaterialRejectedError("本地循环视频帧数或时间轴与提交时的要求不符")
    long_edge = min(2 * max(native), _MAX_EDGE)
    try:
        with Image.open(BytesIO(opening.image)) as reference:
            ImageOps.exif_transpose(reference, in_place=True)
            # 交付以开场图为准。ImageScale 居中取景只决定采样范围，不改变成片构图。
            width, height = (2 * round(axis * long_edge / (2 * max(reference.size))) for axis in reference.size)
            sampled_box = centered_crop_box(width, height, *native)
            with visible_rgb(reference) as rgb:
                detail = np.asarray(rgb.resize((width, height), Image.Resampling.LANCZOS))
        left, top, right, bottom = centered_crop_box(width, height, *(target or (width, height)), alignment=2)
    except (OSError, ValueError) as exc:
        raise VideoProcessError("循环开场图无法读取或与视频画幅不匹配") from exc
    size = right - left, bottom - top
    with raw_video_frames(src, native, frame_indices=(0, count - 1), timeout=600) as decoded:
        edges = [np.frombuffer(pixels, np.uint8).reshape(probe.height, probe.width, 3) for pixels in decoded]
    if len(edges) != 2:
        raise VideoProcessError("循环视频首末帧无法解码")
    first, last = edges
    x, y, r, b = sampled_box
    preview = _luma(cv2.resize(detail[y:b, x:r], native, interpolation=cv2.INTER_AREA))
    # 参考图错配或镜头切换时不能把原来的纹理强加到视频上。
    if any(cv2.mean(cv2.absdiff(_luma(edge), preview))[0] > _MAX_LUMA_CHANGE for edge in edges):
        raise ActionMaterialRejectedError("循环视频首尾与起始画面不符，请保持开场机位、光线与姿态")
    detail = cv2.addWeighted(detail, 1.24, cv2.GaussianBlur(detail, (0, 0), 1.0), -0.24, 0)
    args = [
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{size[0]}x{size[1]}",
        "-r",
        str(_FPS),
        "-i",
        "pipe:0",
        "-an",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "13",
        "-preset",
        "fast",
        "-movflags",
        "+faststart",
        str(dst),
    ]
    native_grid, delivery_grid = _grid(*native), _grid(width, height)
    with (
        raw_video_frames(src, native, timeout=600) as decoded,
        ffmpeg_stdin(args, failure_message="循环视频编码失败") as encoder,
    ):
        for index, (image, t, field) in enumerate(_tracked_frames(decoded, first, last, count)):
            if index == count - 1:
                # 闭合点与下一轮首帧相同，只显示一次。
                continue
            boundary = cv2.addWeighted(first, 1 - t, last, t, 0)
            result = _restore(
                image, boundary, detail, field, native_grid, delivery_grid, sampled_box, min(index, count - 1 - index)
            )
            encoder.write(result[top:bottom, left:right].tobytes())
    return size
