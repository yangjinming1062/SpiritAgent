"""从原视频的密集采样给出运动测量，完整画面继续用于判断动作和场地。"""

import hashlib
from functools import lru_cache
from itertools import combinations
from pathlib import Path
from typing import TYPE_CHECKING

import cv2
import numpy as np
from PIL import Image, ImageFilter, ImageOps

from infrastructure.logger import get_logger

from .desktop import DesktopVideoFrames, closest_frame, sample_size, sample_times
from .face_detail import subject_horizontal_span
from .face_timeline import FaceBox
from .ffmpeg import VideoProcessError, raw_video_frames
from .inference import cpu_session, review_model_path

if TYPE_CHECKING:
    from onnxruntime import InferenceSession

logger = get_logger(__name__)
_POSE_MODEL = "movenet-singlepose-lightning.onnx"
_POSE_SHA256 = "1ad4f8d6c2f776a9967db3993c9ca740bc350104f9d37c151dc183fc29a464ad"


def loop_motion_window(frames: tuple[bytes, ...], region: FaceBox) -> tuple[FaceBox, int, int] | None:
    """在同一头肩区域定位值得放大对照的两个段内时刻。亮度变化仅用于选图。"""
    left, top, right, bottom = region
    width, height = right - left, bottom - top
    if len(frames) < 4 or min(width, height) < 3:
        return None
    # 先在缩略图上找变化集中处，送检时仍从冻结全帧裁切，保持位置和比例不变。
    side = 120
    edge = side // 3
    previews = []
    for data in frames:
        frame = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_GRAYSCALE)
        if frame is None or frame.shape[0] < bottom or frame.shape[1] < right:
            return None
        previews.append(cv2.resize(frame[top:bottom, left:right], (side, side), interpolation=cv2.INTER_AREA))
    changes = np.std(previews, axis=0, dtype=np.float32)
    local = cv2.blur(changes, (edge, edge), anchor=(0, 0))
    _, peak, _, (x, y) = cv2.minMaxLoc(local[: side - edge + 1, : side - edge + 1])
    if peak < 1:
        return None
    tiles = [image[y : y + edge, x : x + edge] for image in previews]
    first, second = max(
        combinations(range(1, len(tiles) - 1), 2),
        key=lambda pair: cv2.norm(tiles[pair[0]], tiles[pair[1]], cv2.NORM_L1),
    )
    if np.array_equal(tiles[first], tiles[second]):
        return None
    x0, y0 = left + round(x * width / side), top + round(y * height / side)
    return (x0, y0, x0 + round(width / 3), y0 + round(height / 3)), first, second


@lru_cache(maxsize=1)
def _pose_session(path: Path, modified_ns: int) -> "InferenceSession | None":
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != _POSE_SHA256:
            logger.warning("Unexpected motion measurement weights")
            return None
    return cpu_session(path, threads=2)


def _ankle_height(frame: Image.Image, session: "InferenceSession") -> float | None:
    image = np.asarray(ImageOps.pad(frame, (192, 192)), dtype=np.int32)
    points = session.run(None, {"input": image[None]})[0][0, 0]
    shoulders = points[5, :2] - points[6, :2]
    # 大幅倾斜时，画面纵轴的踝高差不足以核对换脚。
    frontal = abs(shoulders[1]) >= 0.08 and abs(shoulders[0]) <= 0.4 * abs(shoulders[1])
    confident = frontal and points[[5, 6, 11, 12, 13, 14, 15, 16], 2].min() >= 0.30
    torso = np.linalg.norm(points[[5, 6], :2].mean(axis=0) - points[[11, 12], :2].mean(axis=0))
    return float((points[15, 0] - points[16, 0]) / torso) if confident and torso >= 0.08 else None


def _ankle_sequence(heights: list[float | None], times: tuple[float, ...]) -> dict | None:
    reliable_fraction = sum(value is not None for value in heights) / len(times)
    if reliable_fraction < 0.75:
        return None
    # 踝部高度差按躯干长度归一化，超过 6.5% 且连续两帧一致才记入轨迹。
    changes = []
    last_side = observed_side = None
    for index, height in enumerate(heights):
        if height is None or abs(height) <= 0.065:
            observed_side = None
            continue
        side = "right" if height > 0 else "left"
        if side == observed_side and side != last_side:
            changes.append([round(times[index - 1], 2), side])
            last_side = side
        observed_side = side
    return {"time_and_higher_ankle": changes, "reliable_fraction": round(reliable_fraction, 2)}


def video_motion_profile(src: Path, duration_seconds: float, *, character: bool, samples: DesktopVideoFrames) -> dict:
    source = samples.source_times
    targets = sample_times(source, max(2, 1 + round(min(48, duration_seconds * 5))))
    indices = tuple(sorted({closest_frame(source, target) for target in targets}))
    times = tuple(source[i] - source[0] for i in indices)
    if len(times) < 2:
        return {"duration_seconds": duration_seconds, "sample_count": len(times)}
    span = subject_horizontal_span(samples.frames) if character else (0.0, 1.0)
    center = sum(span) / 2
    session = None
    if span != (0.0, 1.0) and max(np.diff(times)) <= 0.35:
        path = review_model_path(_POSE_MODEL)
        try:
            if path.is_file():
                session = _pose_session(path, path.stat().st_mtime_ns)
        except Exception:
            logger.warning("Video joint model unavailable", exc_info=True)
    heights = []
    width, height = sample_size(samples.display_size, 320)
    x1 = int(max(0, center - 0.15) * width)
    x2 = max(x1 + 1, round(min(1, center + 0.15) * width))
    edge = max(1, round(width * 0.14))
    regions = {
        "upper": (slice(0, max(1, round(height * 0.40))), slice(x1, x2)),
        "middle": (slice(int(height * 0.35), max(1, round(height * 0.85))), slice(x1, x2)),
        "lower": (slice(int(height * 0.65), None), slice(x1, x2)),
    }
    # 只保留相邻两帧。逐帧统计像素数，分窗汇总后再计算百分比。
    counts: dict[str, list[int]] = {name: [] for name in (*regions, "sides")}
    sizes = {"sides": height * edge * 2}
    previous = None
    with raw_video_frames(src, (width, height), frame_indices=indices) as decoded:
        for data in decoded:
            with Image.frombytes("RGB", (width, height), data) as frame:
                if session is not None:
                    try:
                        heights.append(_ankle_height(frame, session))
                    except Exception:
                        logger.warning("Video joint measurements unavailable", exc_info=True)
                        session = None
                pixels = np.asarray(frame.convert("L").filter(ImageFilter.GaussianBlur(1)), dtype=np.int16)
            if previous is not None:
                changed = np.abs(pixels - previous) > 12
                for name, area in regions.items():
                    region = changed[area]
                    sizes[name] = region.size
                    counts[name].append(np.count_nonzero(region))
                counts["sides"].append(np.count_nonzero(changed[:, :edge]) + np.count_nonzero(changed[:, -edge:]))
            previous = pixels
    if len(counts["sides"]) != len(times) - 1:
        raise VideoProcessError("运动采样帧无法完整解码")
    bins = np.array_split(np.arange(len(times) - 1), min(8, len(times) - 1))
    result = {
        "duration_seconds": round(duration_seconds, 2),
        "sample_count": len(times),
        "window_end_seconds": [round(times[window[-1] + 1], 2) for window in bins],
        "region_center_x_fraction": round(center, 2),
        "changed_pixel_percent": {
            name: [round(sum(values[i] for i in window) / (sizes[name] * len(window)) * 100, 1) for window in bins]
            for name, values in counts.items()
        },
    }
    if session is not None and (ankles := _ankle_sequence(heights, times)):
        result["ankles"] = ankles
    return result


def repeated_steps_after_limit(profile: dict, requested: int) -> str | None:
    alternations = (profile.get("ankles") or {}).get("time_and_higher_ankle", [])
    # 起步与收势各可出现一次额外姿态。只有反复左右换边且延续到后半段才形成矛盾。
    if (
        len(alternations) < requested + 3
        or not profile.get("duration_seconds")
        or alternations[-1][0] < profile["duration_seconds"] * 0.60
    ):
        return None
    times = "、".join(f"{t:g}" for t, _ in alternations)
    return f"原片在 {times} 秒先后出现交替的左右踝高低关系，后半段仍在换脚，超出限定的 {requested} 步及收势。"
