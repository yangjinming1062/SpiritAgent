"""固定 FFmpeg 工具和参数，元信息探测有独立时间预算。"""

import json
import math
import re
import shutil
import subprocess
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from heapq import nlargest
from pathlib import Path
from tempfile import TemporaryFile
from threading import Event, Timer
from typing import BinaryIO, Literal

# 有透明通道的常见像素格式（ffprobe pix_fmt）
_ALPHA_PIX_FMTS: frozenset[str] = frozenset(
    {
        "yuva420p",
        "yuva422p",
        "yuva444p",
        "yuva444p10le",
        "yuva444p12le",
        "yuva444p16le",
        "gbrap",
        "gbrap10le",
        "gbrap12le",
        "gbrap16le",
        "yuva420p10le",
        "bgra",
        "rgba",
        "argb",
        "abgr",
    }
)

FFPROBE_TIMEOUT_SECONDS = 600.0


class VideoProcessError(RuntimeError):
    """视频处理失败；str(exc) 为可展示的公开文案，internal 保留原始输出并作为备注随回溯进入日志。"""

    def __init__(self, message: str, *, internal: str | None = None) -> None:
        super().__init__(message)
        self.internal = internal
        if internal:
            self.add_note(internal)


class ActionMaterialRejectedError(VideoProcessError):
    """素材违反确定性机械门禁；重新处理同一素材无法恢复。"""


class VideoToolUnavailableError(VideoProcessError):
    """媒体工具缺失、无法启动或元信息探测超时；不能据此判定视频成品本身有问题。"""


@dataclass(frozen=True)
class VideoProbe:
    width: int
    height: int
    fps: float
    duration_seconds: float
    codec_name: str
    pix_fmt: str
    # 容器的 alpha 声明；交付另验解码像素。
    alpha_mode: int = 0
    profile: str = ""
    format_name: str = ""
    audio_codecs: tuple[str, ...] = ()

    @property
    def has_alpha(self) -> bool:
        return self.alpha_mode == 1 or self.pix_fmt in _ALPHA_PIX_FMTS


def _binary(name: str) -> str:
    resolved = shutil.which(name)
    if resolved is None:
        raise VideoToolUnavailableError(f"{name} 不可用，无法处理视频", internal=f"{name} not found on PATH")
    return resolved


def _run(
    args: list[str], *, timeout: float | None = None, input_bytes: bytes | None = None
) -> subprocess.CompletedProcess[bytes]:
    try:
        return subprocess.run(  # 参数列表固定构造，不经 shell。
            args, input=input_bytes, capture_output=True, timeout=timeout, check=False
        )
    except subprocess.TimeoutExpired as exc:
        raise VideoToolUnavailableError("媒体信息读取超时", internal=str(exc)) from exc
    except OSError as exc:
        raise VideoToolUnavailableError("视频处理进程启动失败", internal=str(exc)) from exc


def probe_video(path: Path) -> VideoProbe:
    """ffprobe 读取容器元信息；文件不可解码或缺少视频流时失败。"""
    args = [
        _binary("ffprobe"),
        "-v",
        "error",
        "-show_entries",
        "stream=codec_type,width,height,avg_frame_rate,codec_name,pix_fmt,profile:stream_tags=alpha_mode:format=duration,format_name",
        "-of",
        "json",
        str(path),
    ]
    proc = _run(args, timeout=FFPROBE_TIMEOUT_SECONDS)
    if proc.returncode != 0:
        raise VideoProcessError("视频元信息读取失败", internal=proc.stderr.decode("utf-8", "replace")[:2000])
    try:
        payload = json.loads(proc.stdout)
        streams = payload["streams"]
        stream = next((item for item in streams if item.get("codec_type") == "video"), None)
        if stream is None:
            raise VideoProcessError("视频文件中没有视频流")
        width, height = int(stream["width"]), int(stream["height"])
        num, _, den = stream["avg_frame_rate"].partition("/")
        fps = float(num) / float(den or 1)
        duration = float(payload["format"]["duration"])
    except (ValueError, TypeError, KeyError, AttributeError, ZeroDivisionError, OverflowError) as exc:
        raise VideoProcessError("视频元信息无效") from exc
    if width <= 0 or height <= 0:
        raise VideoProcessError("视频分辨率无效")
    if not (0 < fps < math.inf and 0 < duration < math.inf):
        raise VideoProcessError("视频帧率或时长无效")
    return VideoProbe(
        width=width,
        height=height,
        fps=fps,
        duration_seconds=duration,
        codec_name=str(stream.get("codec_name") or ""),
        pix_fmt=str(stream.get("pix_fmt") or ""),
        alpha_mode=_alpha_mode(stream),
        profile=str(stream.get("profile") or ""),
        format_name=str(payload.get("format", {}).get("format_name") or ""),
        audio_codecs=tuple(
            str(item.get("codec_name"))
            for item in streams
            if item.get("codec_type") == "audio" and item.get("codec_name")
        ),
    )


def alpha_input_args(probe: VideoProbe) -> list[str]:
    """VP9 alpha 必须显式使用 libvpx 解码；原生 FFmpeg VP9 解码器会丢弃辅助 alpha。"""
    if probe.codec_name == "vp9" and probe.has_alpha:
        return ["-c:v", "libvpx-vp9"]
    if probe.codec_name == "vp8" and probe.has_alpha:
        return ["-c:v", "libvpx"]
    return []


def _alpha_mode(stream: dict) -> int:
    """WebM 容器的 alpha 声明（ALPHA_MODE=1）；VP9 透明片段以容器标签为准，
    ffprobe 的 pix_fmt 不反映 VP9 alpha 辅助层。"""
    tags = stream.get("tags") or {}
    for key, value in tags.items():
        if key.lower() == "alpha_mode":
            try:
                return int(value)
            except (TypeError, ValueError):
                return 0
    return 0


def ffmpeg_stdout(
    args: list[str], *, failure_message: str, input_bytes: bytes | None = None, timeout: float | None = None
) -> bytes:
    proc = _run([_binary("ffmpeg"), "-nostdin", "-v", "error", *args], input_bytes=input_bytes, timeout=timeout)
    if proc.returncode:
        raise VideoProcessError(failure_message, internal=proc.stderr.decode("utf-8", "replace")[:2000])
    return proc.stdout


@contextmanager
def raw_video_frames(
    path: Path,
    size: tuple[int, int],
    *,
    pixel_format: Literal["rgb24", "rgba", "gray"] = "rgb24",
    origin: tuple[int, int] | None = None,
    frame_indices: tuple[int, ...] = (),
    display_box: tuple[int, int, int, int] | None = None,
    input_args: tuple[str, ...] = (),
    frame_rate: int | None = None,
    timeout: float | None = None,
) -> Iterator[Iterator[bytes]]:
    """按解码顺序流式读取，不在内存累积整段视频像素。"""
    width, height = size
    crop = f"crop={width}:{height}:{origin[0]}:{origin[1]}:exact=1," if origin else ""
    filters = f"{crop}scale={width}:{height},setsar=1"
    if frame_indices:
        selector = "+".join(f"eq(n\\,{index})" for index in frame_indices)
        filters = f"select={selector},{filters}"
    if frame_rate is not None:
        filters += f",fps={frame_rate}"
    if display_box is not None:
        left, top, right, bottom = display_box
        width, height = right - left, bottom - top
        filters += f",format={pixel_format},crop={width}:{height}:{left}:{top}:exact=1"
    byte_count = width * height * {"rgb24": 3, "rgba": 4, "gray": 1}[pixel_format]
    with TemporaryFile() as errors:
        try:
            process = subprocess.Popen(
                [
                    _binary("ffmpeg"),
                    "-v",
                    "error",
                    "-nostdin",
                    "-xerror",
                    *input_args,
                    "-i",
                    str(path),
                    "-map",
                    "0:v:0",
                    "-an",
                    "-vf",
                    filters,
                    *(["-frames:v", str(len(frame_indices))] if frame_indices else []),
                    "-fps_mode",
                    "passthrough",
                    "-pix_fmt",
                    pixel_format,
                    "-f",
                    "rawvideo",
                    "-",
                ],
                stdout=subprocess.PIPE,
                stderr=errors,
            )
        except OSError as exc:
            raise VideoToolUnavailableError("视频解码进程启动失败", internal=str(exc)) from exc
        with process, process.stdout as output:
            expired = Event()

            def stop_decoder() -> None:
                expired.set()
                process.kill()

            def frames() -> Iterator[bytes]:
                while pixels := output.read(byte_count):
                    if len(pixels) != byte_count:
                        break
                    yield pixels
                status = process.wait()
                if expired.is_set():
                    raise VideoToolUnavailableError("视频解码超时")
                if status or pixels:
                    errors.seek(0)
                    raise VideoProcessError("视频帧无法完整解码", internal=errors.read(2000).decode("utf-8", "replace"))

            deadline = Timer(timeout, stop_decoder) if timeout is not None else None
            if deadline is not None:
                deadline.start()
            try:
                yield frames()
            finally:
                if deadline is not None:
                    deadline.cancel()
                    deadline.join()
                if process.poll() is None:
                    process.kill()


@contextmanager
def ffmpeg_stdin(args: list[str], *, failure_message: str) -> Iterator[BinaryIO]:
    with TemporaryFile() as errors:
        try:
            process = subprocess.Popen(
                [_binary("ffmpeg"), "-v", "error", "-nostdin", "-y", *args], stdin=subprocess.PIPE, stderr=errors
            )
        except OSError as exc:
            raise VideoToolUnavailableError("视频编码进程启动失败", internal=str(exc)) from exc
        with process:
            stream = process.stdin
            try:
                try:
                    yield stream
                    stream.close()
                except BrokenPipeError:
                    process.wait()
                else:
                    if not process.wait():
                        return
                errors.seek(0)
                raise VideoProcessError(failure_message, internal=errors.read(2000).decode("utf-8", "replace"))
            finally:
                if process.poll() is None:
                    process.kill()
                with suppress(BrokenPipeError):
                    stream.close()


def video_timeline(path: Path, *, scene_changes: bool = False) -> tuple[tuple[float, ...], tuple[float, ...]]:
    """按实际解码顺序读取微秒时间，检查转场时在同一遍解码中取得最强两处。"""
    analysis = (
        "scale=96:64,select='gte(scene,0)'" if scene_changes else "metadata=mode=add:key=lavfi.scene_score:value=0"
    )
    metadata = ffmpeg_stdout(
        [
            "-copyts",
            "-xerror",
            "-i",
            str(path),
            "-map",
            "0:v:0",
            "-vf",
            f"settb=1/1000000,{analysis},metadata=mode=print:key=lavfi.scene_score:file=-",
            "-fps_mode",
            "passthrough",
            "-f",
            "null",
            "-",
        ],
        failure_message="视频帧时间读取失败",
    )
    times: list[float] = []
    changes: list[tuple[float, float]] = []
    end = 0
    for match in re.finditer(rb"frame:(\d+)\s+pts:(-?\d+)\s+pts_time:\S+\s+lavfi\.scene_score=(\S+)\s*", metadata):
        if match.start() != end or int(match[1]) != len(times):
            raise VideoProcessError("视频帧时间读取不完整")
        end = match.end()
        time = int(match[2]) / 1_000_000
        if times and time < times[-1]:
            raise VideoProcessError("视频帧时间顺序无效")
        times.append(time)
        if scene_changes and (score := float(match[3])) > 0.25:
            changes.append((time, score))
    if end != len(metadata) or not times:
        raise VideoProcessError("视频缺少有效帧时间")
    return tuple(times), tuple(t for t, _ in nlargest(2, changes, key=lambda item: item[1]))


def run_ffmpeg(args: list[str], *, label: str, timeout: float | None = None) -> None:
    ffmpeg_stdout(["-y", *args], failure_message=f"视频{label}失败", timeout=timeout)
