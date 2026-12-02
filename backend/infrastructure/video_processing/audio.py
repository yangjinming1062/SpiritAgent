import io
import json
import math
import tempfile
from pathlib import Path

from mutagen import File as AudioFile
from mutagen import MutagenError
from mutagen.mp3 import MP3, BitrateMode

from infrastructure.constants import STT_MAX_AUDIO_BYTES
from infrastructure.video_processing.ffmpeg import (
    FFPROBE_TIMEOUT_SECONDS,
    VideoProcessError,
    _binary,
    _run,
    ffmpeg_stdout,
)


def _audio_info(data: bytes) -> tuple[float, str] | None:
    """解析音频时长与主 MIME，不可解析或非有效时长返回 None。"""
    try:
        audio = AudioFile(io.BytesIO(data))
        length = float(audio.info.length)
        mime = audio.mime[0]
        if not math.isfinite(length) or length <= 0:
            return None
    except Exception:
        return None
    return length, mime


def audio_bytes_info(data: bytes) -> tuple[float, str]:
    """读取合成音频的容器时长与文件扩展名。"""
    info = _audio_info(data)
    if info is None:
        raise ValueError("生成的语音无效")
    duration, mime = info
    extension = {
        "audio/mp3": "mp3",
        "audio/mpeg": "mp3",
        "audio/wav": "wav",
        "audio/ogg": "ogg",
        "audio/flac": "flac",
    }.get(mime)
    if extension is None:
        raise ValueError("生成的语音格式不受支持")
    return duration, extension


def _mp3_size_estimate(path: Path) -> float | None:
    """无时长表的 MP3 由 Mutagen 按文件大小和首帧码率估时。"""
    with path.open("rb") as stream:
        try:
            info = MP3(stream).info
        except MutagenError:
            return None
        size = stream.seek(0, io.SEEK_END)
    if info.bitrate_mode != BitrateMode.UNKNOWN or info.bitrate <= 0:
        return None
    estimate = 8 * (size - info.frame_offset) / info.bitrate
    return estimate if math.isclose(estimate, info.length) else None


def verified_voice_duration(path: Path, expected_duration: float, *, duration_from_metadata: bool) -> float | None:
    """按解码样本数核对时长，音频帧边界处的截断可以正常解码到 EOF。"""
    result = _run(
        [
            _binary("ffmpeg"),
            "-v",
            "error",
            "-nostdin",
            "-xerror",
            "-abort_on",
            "empty_output",
            "-progress",
            "pipe:1",
            "-format_whitelist",
            "wav,mp3,ogg,flac,mov,aac",
            "-i",
            str(path),
            "-map",
            "0:a:0",
            "-af",
            "asetpts=N/SR/TB",
            "-f",
            "null",
            "-",
        ],
        timeout=30,
    )
    if result.returncode:
        return None
    progress = dict(line.split(b"=", 1) for line in result.stdout.splitlines() if b"=" in line)
    elapsed = progress.get(b"out_time_us", b"")
    if not elapsed.isdigit() or int(elapsed) <= 0:
        return None
    duration = int(elapsed) / 1_000_000
    # 容器时长可能包含编码器首尾填充，尤其是低采样率的 MP3。
    matches_decoded = abs(duration - expected_duration) <= 0.25
    if path.suffix.lower() == ".mp3" and (duration_from_metadata or not matches_decoded):
        estimate = _mp3_size_estimate(path)
        if estimate is not None:
            # 历史快照保存的是估时；截断后的实际时长可能恰好接近原估值。
            return duration if math.isclose(estimate, expected_duration) else None
    return duration if matches_decoded else None


def probe_audio(path: Path) -> float:
    proc = _run(
        [
            _binary("ffprobe"),
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type:format=duration",
            "-of",
            "json",
            str(path),
        ],
        timeout=FFPROBE_TIMEOUT_SECONDS,
    )
    if proc.returncode:
        raise VideoProcessError("无法读取音频", internal="audio probe failed")
    try:
        data = json.loads(proc.stdout)
        streams = data.get("streams", [])
        duration = float(data.get("format", {}).get("duration", 0))
        if (
            not math.isfinite(duration)
            or duration <= 0
            or not any(stream.get("codec_type") == "audio" for stream in streams)
            or any(stream.get("codec_type") == "video" for stream in streams)
        ):
            raise ValueError("invalid audio")
    except (ValueError, TypeError, AttributeError) as exc:
        raise VideoProcessError("文件不是有效的纯音频", internal="invalid audio stream or duration") from exc
    return duration


def audio_wav_bytes(path: Path) -> tuple[bytes, float]:
    """探测纯音频并转为 16kHz 单声道 WAV，返回字节与探测时长。"""
    duration = probe_audio(path)
    if duration * 16000 * 2 + 128 > STT_MAX_AUDIO_BYTES:
        raise VideoProcessError("音频转换后超过输入体积上限", internal="converted audio exceeds byte limit")
    data = ffmpeg_stdout(
        ["-i", str(path), "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"],
        failure_message="音频解码失败",
    )
    if len(data) > STT_MAX_AUDIO_BYTES:
        raise VideoProcessError("音频转换后超过输入体积上限", internal="converted audio exceeds byte limit")
    return data, duration


def voice_sample_wav_bytes(data: bytes, *, max_duration: float, max_bytes: int) -> tuple[bytes, float]:
    """完整解码纯音频，写可回填长度的 WAV，保留可校验的真实时长。"""
    with tempfile.TemporaryDirectory(prefix="spirit-voice-") as temporary:
        source = Path(temporary) / "sample"
        source.write_bytes(data)
        probe = _run(
            [_binary("ffprobe"), "-v", "error", "-show_entries", "stream=codec_type", "-of", "json", str(source)],
            timeout=FFPROBE_TIMEOUT_SECONDS,
        )
        try:
            streams = json.loads(probe.stdout).get("streams", [])
            if (
                probe.returncode
                or not any(stream.get("codec_type") == "audio" for stream in streams)
                or any(stream.get("codec_type") == "video" for stream in streams)
            ):
                raise ValueError("invalid audio streams")
        except (ValueError, TypeError, AttributeError) as exc:
            raise VideoProcessError("文件不是有效的纯音频") from exc
        destination = Path(temporary) / "normalized.wav"
        result = _run(
            [
                _binary("ffmpeg"),
                "-v",
                "error",
                "-nostdin",
                "-i",
                str(source),
                "-t",
                str(max_duration + 1),
                "-map",
                "0:a:0",
                "-ac",
                "1",
                "-ar",
                "24000",
                "-c:a",
                "pcm_s16le",
                str(destination),
            ]
        )
        if result.returncode:
            raise VideoProcessError("音频无法解码，请重新录制或上传")
        normalized = destination.read_bytes()
        # 该 WAV 由本函数以固定参数写出，时长是字节的确定函数，直接解析。
        info = _audio_info(normalized)
        if info is None:
            raise VideoProcessError("文件不是有效的纯音频", internal="invalid wav length")
        duration, _ = info
        if duration > max_duration:
            raise VideoProcessError(f"声音样本最长为 {max_duration:g} 秒，请截取后重新上传")
    if not normalized or len(normalized) > max_bytes:
        raise VideoProcessError("转换后的声音样本过大，请缩短后重试")
    return normalized, duration
