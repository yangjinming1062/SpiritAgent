"""逐帧透明化主体视频，并交付可独立播放的 WebM 与同步遮罩。"""

import base64
import json
import zlib
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from PIL import Image

from infrastructure.video_processing.desktop import extract_desktop_first_frame
from infrastructure.video_processing.ffmpeg import (
    ActionMaterialRejectedError,
    VideoProcessError,
    alpha_input_args,
    ffmpeg_stdin,
    probe_video,
    raw_video_frames,
)
from infrastructure.video_processing.matting import (
    ForegroundMatte,
    keep_screen_foreground,
    refine_foreground_edges,
    require_matting_model,
)

_FRAME_RATE = 24
_MAX_EDGE = 2048
_VIDEO_MATTING_MAX_PIXELS = 450_000


@dataclass(frozen=True)
class ActorClipMedia:
    video_path: Path
    poster_path: Path
    width: int
    height: int
    duration_ms: int
    first_frame_path: Path
    last_frame_path: Path
    mask_path: Path
    foot_anchor: tuple[int, int]
    body_bounds: tuple[int, int, int, int]
    hit_bounds: tuple[int, int, int, int]


def _bounds(alpha: np.ndarray) -> tuple[int, int, int, int]:
    visible = alpha > 8
    rows = np.flatnonzero(visible.any(axis=1))
    if not rows.size:
        raise VideoProcessError("透明主体视频缺少可见主体")
    cols = np.flatnonzero(visible.any(axis=0))
    return int(cols[0]), int(rows[0]), int(cols[-1]) + 1, int(rows[-1]) + 1


def _validate_alpha(alpha: np.ndarray) -> float:
    coverage = float((alpha > 128).mean())
    if not 0.02 <= coverage <= 0.9 or float((alpha <= 8).mean()) < 0.10:
        raise ActionMaterialRejectedError("透明主体视频的主体或透明背景不完整，请重新生成")
    return coverage


def _verify_alpha(video: Path, width: int, height: int, expected_frames: int) -> None:
    probe = probe_video(video)
    if not probe.has_alpha:
        raise VideoProcessError("透明主体视频缺少透明通道")
    # 透明辅助层可能只在部分帧损坏，以小画幅解码完整时间轴。
    size = min(width, 64), min(height, 64)
    count = 0
    with raw_video_frames(video, size, pixel_format="rgba", input_args=tuple(alpha_input_args(probe))) as frames:
        for count, pixels in enumerate(frames, start=1):
            try:
                _validate_alpha(np.frombuffer(pixels, dtype=np.uint8)[3::4])
            except ActionMaterialRejectedError as exc:
                raise VideoProcessError(f"透明主体视频第 {count} 帧主体或透明背景不完整，请重新生成") from exc
    if count != expected_frames:
        raise VideoProcessError("透明主体视频时间轴无法完整解码")


def prepare_actor_clip(
    src: Path,
    *,
    dst: Path,
    poster_dst: Path,
    mask_dst: Path,
    first_frame_dst: Path,
    last_frame_dst: Path,
    preserve_alpha: bool = False,
) -> ActorClipMedia:
    """固定到 24 fps，逐帧解码、合成并直接送入编码器。"""

    probe = probe_video(src)
    if preserve_alpha and not probe.has_alpha:
        raise VideoProcessError("上传主体视频缺少实际透明通道")
    if probe.width * probe.height > 3840 * 2160 or probe.fps > 120 or probe.duration_seconds > 60:
        raise VideoProcessError("透明主体视频尺寸、帧率或时长超出处理上限")
    matte = None if preserve_alpha else ForegroundMatte(require_matting_model())
    with Image.open(BytesIO(extract_desktop_first_frame(src))) as first:
        scale = min(1.0, _MAX_EDGE / max(first.size))
        width, height = (max(2, round(value * scale / 2) * 2) for value in first.size)
    for path in (dst, poster_dst, mask_dst, first_frame_dst, last_frame_dst):
        path.parent.mkdir(parents=True, exist_ok=True)
    count = 0
    union: tuple[int, int, int, int] | None = None
    first_bounds: tuple[int, int, int, int] | None = None
    before = middle = 0.0
    foot = (0, 0)
    size = width, height
    decoder_args = tuple(alpha_input_args(probe)) if preserve_alpha else ()
    encoder_args = [
        "-f",
        "rawvideo",
        "-pixel_format",
        "rgba",
        "-video_size",
        f"{width}x{height}",
        "-framerate",
        str(_FRAME_RATE),
        "-i",
        "pipe:0",
        "-an",
        "-c:v",
        "libvpx-vp9",
        "-pix_fmt",
        "yuva420p",
        "-auto-alt-ref",
        "0",
        "-lag-in-frames",
        "0",
        "-deadline",
        "good",
        "-cpu-used",
        "4",
        "-b:v",
        "0",
        "-crf",
        "16",
        str(dst),
    ]
    with TemporaryDirectory(prefix="actor-", dir=mask_dst.parent) as temporary:
        staged_mask = Path(temporary) / "mask.json"
        with (
            staged_mask.open("w", encoding="utf-8") as mask,
            raw_video_frames(
                src,
                size,
                pixel_format="rgba" if preserve_alpha else "rgb24",
                input_args=decoder_args,
                frame_rate=_FRAME_RATE,
            ) as frames,
            ffmpeg_stdin(encoder_args, failure_message="透明主体视频编码失败") as encoder,
        ):
            header = json.dumps({"kind": "frames", "width": width, "height": height, "fps": _FRAME_RATE})
            mask.write(header[:-1] + ', "frames": [')
            for index, pixels in enumerate(frames):
                count = index + 1
                if count > 60 * _FRAME_RATE:
                    raise VideoProcessError("透明主体视频帧数超出处理范围")
                if matte is None:
                    rgba = Image.frombuffer("RGBA", size, pixels)
                else:
                    rgb = Image.frombytes("RGB", size, pixels)
                    try:
                        segmented = keep_screen_foreground(rgb, matte.apply(rgb))
                        rgba = refine_foreground_edges(rgb, segmented, max_pixels=_VIDEO_MATTING_MAX_PIXELS)
                    except ActionMaterialRejectedError as exc:
                        raise ActionMaterialRejectedError(f"第 {count} 帧：{exc}", internal=exc.internal) from exc
                with rgba.getchannel("A") as channel:
                    alpha = np.asarray(channel)
                    coverage = _validate_alpha(alpha)
                    if matte is not None and index >= 2 and middle < 0.65 * min(before, coverage):
                        raise ActionMaterialRejectedError(f"第 {index} 帧的主体透明面积突变，请重新生成")
                    before, middle = middle, coverage
                    bounds = _bounds(alpha)
                    if index == 0:
                        first_bounds = bounds
                        bottom = bounds[3] - 1
                        columns = np.flatnonzero(alpha[bottom] > 8)
                        foot = (int((columns[0] + columns[-1]) // 2), bottom)
                        rgba.save(first_frame_dst, format="PNG")
                        rgba.save(poster_dst, format="WEBP", lossless=True)
                    with (
                        channel.resize((max(2, width // 4), max(2, height // 4)), Image.Resampling.BILINEAR) as small,
                        BytesIO() as output,
                    ):
                        small.save(output, format="PNG", optimize=True)
                        png = base64.b64encode(zlib.compress(output.getvalue())).decode("ascii")
                union = (
                    bounds
                    if union is None
                    else (
                        min(union[0], bounds[0]),
                        min(union[1], bounds[1]),
                        max(union[2], bounds[2]),
                        max(union[3], bounds[3]),
                    )
                )
                if index:
                    mask.write(", ")
                json.dump({"t": index / _FRAME_RATE, "png": png}, mask)
                encoder.write(pixels if matte is None else rgba.tobytes())
            if count < 2 or first_bounds is None or union is None:
                raise VideoProcessError("透明主体视频帧数超出处理范围")
            rgba.save(last_frame_dst, format="PNG")
            mask.write("]}")
        _verify_alpha(dst, width, height, count)
        staged_mask.replace(mask_dst)
    return ActorClipMedia(
        video_path=dst,
        poster_path=poster_dst,
        width=width,
        height=height,
        duration_ms=round(count / _FRAME_RATE * 1000),
        first_frame_path=first_frame_dst,
        last_frame_path=last_frame_dst,
        mask_path=mask_dst,
        foot_anchor=foot,
        body_bounds=first_bounds,
        hit_bounds=union,
    )
