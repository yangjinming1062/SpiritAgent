"""从视频原始抽样中定位单一清晰面部，供身份复核查看局部细节。"""

from collections.abc import Generator
from contextlib import closing
from functools import lru_cache
from io import BytesIO
from itertools import pairwise
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps

from infrastructure.logger import get_logger
from infrastructure.video_processing.face_timeline import FaceBox, FaceTransition, face_timeline_evidence
from infrastructure.video_processing.ffmpeg import VideoProcessError, raw_video_frames
from infrastructure.video_processing.image import visible_rgb

from .inference import cpu_session, review_model_path

if TYPE_CHECKING:
    from onnxruntime import InferenceSession

logger = get_logger(__name__)
_MODEL = "face-detector-rfb-640.onnx"


@lru_cache(maxsize=1)
def _session(path: Path, _modified_ns: int) -> "InferenceSession":
    return cpu_session(path, threads=2, quiet=True)


def _face_box(
    image: Image.Image, session: "InferenceSession", *, strict_single: bool = False
) -> tuple[int, int, int, int] | None:
    with visible_rgb(image) as visible, visible.resize((640, 480), Image.Resampling.BILINEAR) as resized:
        rgb = np.ascontiguousarray(np.asarray(resized).transpose(2, 0, 1), dtype=np.float32)
        rgb -= 127
        rgb /= 128

    def detect(pixels: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        scores, bounds = session.run(["scores", "boxes"], {"input": pixels[None]})
        confident = scores[0, :, 1] >= 0.9
        return scores[0, confident, 1], np.clip(bounds[0, confident], 0, 1)

    candidates, boxes = detect(rgb)
    if strict_single and not len(boxes):
        # 同一真实帧的另一方向可识别侧脸。原方向检出多脸时仍保留歧义。
        candidates, boxes = detect(rgb[:, :, ::-1])
        boxes[:, [0, 2]] = 1 - boxes[:, [2, 0]]
    if not len(boxes):
        return None
    best = boxes[int(candidates.argmax())]
    left, top, right, bottom = best
    width, height = right - left, bottom - top
    if width * image.width < 20 or height * image.height < 24:
        return None
    # 同一张脸的候选框重叠。画面出现另一张高置信度面部时保留全帧，由复核模型判断主体。
    if strict_single:
        overlap = np.maximum(0, np.minimum(boxes[:, 2:], best[2:]) - np.maximum(boxes[:, :2], best[:2])).prod(axis=1)
        union = (boxes[:, 2:] - boxes[:, :2]).prod(axis=1) + width * height - overlap
        if (overlap < 0.3 * union).any():
            return None
    centers = (boxes[:, :2] + boxes[:, 2:]) / 2
    if ((np.abs(centers - (best[:2] + best[2:]) / 2) > (width, height)).any(axis=1)).any():
        return None
    pad_x, pad_y = width * 0.45, height * 0.35
    return (
        max(0, round((left - pad_x) * image.width)),
        max(0, round((top - pad_y) * image.height)),
        min(image.width, round((right + pad_x) * image.width)),
        min(image.height, round((bottom + pad_y) * image.height)),
    )


def subject_horizontal_span(frames: tuple[bytes, ...]) -> tuple[float, float]:
    """为动作局部选择全段共用的横向取景，主体不明时保留全宽。"""
    path = review_model_path(_MODEL)
    if not path.is_file() or not frames:
        return 0.0, 1.0
    try:
        session = _session(path, path.stat().st_mtime_ns)
        centers = []
        for index in sorted({0, len(frames) // 2, len(frames) - 1}):
            with Image.open(BytesIO(frames[index])) as image:
                box = _face_box(image, session)
                if box is None:
                    return 0.0, 1.0
                centers.append((box[0] + box[2]) / (2 * image.width))
        left, right = min(centers), max(centers)
        width = min(1.0, right - left + 0.52)
        start = min(1.0 - width, max(0.0, (left + right - width) / 2))
        return start, start + width
    except Exception:
        logger.warning("Video subject layout unavailable", exc_info=True)
        return 0.0, 1.0


def upper_body_region(x: float, y: float, width: float, height: float, size: tuple[int, int]) -> FaceBox:
    image_width, image_height = size
    left = max(0, round(x - width * 0.45))
    top = max(0, round(y - height * 0.35))
    right = min(image_width, round(x + width * 1.45))
    bottom = min(image_height, round(y + height * 1.35))
    face_width, face_height = right - left, bottom - top
    half_width = max(image_width // 8, face_width * 3 // 2)
    center = (left + right) // 2
    return (
        max(0, center - half_width),
        max(0, top - face_height // 3),
        min(image_width, center + half_width),
        min(image_height, top + 3 * face_height),
    )


def native_face_crops(
    source: Path,
    size: tuple[int, int],
    boxes: dict[int, FaceBox],
    *,
    background: tuple[int, int, int] | None = None,
    decoder_args: tuple[str, ...] = (),
    preserve_alpha: bool = False,
) -> Generator[tuple[int, Image.Image]]:
    if not boxes:
        return
    # 一次按帧号解码，管道只传各局部的共同画区。
    lefts, tops, rights, bottoms = zip(*boxes.values(), strict=True)
    left, top, right, bottom = min(lefts), min(tops), max(rights), max(bottoms)
    if not (0 <= left < right <= size[0] and 0 <= top < bottom <= size[1]):
        raise VideoProcessError("视频面部局部坐标超出画面")
    with_alpha = preserve_alpha or background is not None
    mode = "RGBA" if with_alpha else "RGB"
    indices = tuple(sorted(boxes))
    with raw_video_frames(
        source,
        size,
        pixel_format="rgba" if with_alpha else "rgb24",
        frame_indices=indices,
        display_box=(left, top, right, bottom),
        input_args=decoder_args,
    ) as frames:
        for index, pixels in zip(indices, frames, strict=True):
            x1, y1, x2, y2 = boxes[index]
            with Image.frombytes(mode, (right - left, bottom - top), pixels) as region:
                patch = region.crop((x1 - left, y1 - top, x2 - left, y2 - top))
            if background is None:
                yield index, patch
                continue
            with patch, patch.getchannel("A") as mask:
                composite = Image.new("RGB", patch.size, background)
                composite.paste(patch, mask=mask)
            yield index, composite


def _encode_face(face: Image.Image) -> bytes:
    with face, BytesIO() as output:
        face.save(output, format="WEBP", lossless=True)
        return output.getvalue()


def review_face_details(
    frames: tuple[bytes, ...],
    times: tuple[float, ...],
    *,
    source: Path,
    frame_indices: tuple[int, ...],
    display_size: tuple[int, int],
    preserve_alpha: bool = False,
    background: tuple[int, int, int] | None = None,
    decoder_args: tuple[str, ...] = (),
    scan_timeline: bool = True,
    sample_brief_motion: bool = False,
) -> tuple[tuple[tuple[float, bytes], ...], bytes | None, tuple[float, ...]]:
    path = review_model_path(_MODEL)
    if not frames or not path.is_file():
        return (), None, ()
    crops: dict[int, bytes] = {}
    transitions: tuple[FaceTransition, ...] = ()
    transient_frames: tuple[int, ...] = ()
    try:
        session = _session(path, path.stat().st_mtime_ns)
        boxes: dict[int, FaceBox] = {}
        patches: dict[int, np.ndarray] = {}
        for index, data in zip(frame_indices, frames, strict=True):
            with Image.open(BytesIO(data)) as image:
                box = _face_box(image, session)
                if box is not None:
                    x, y, r, b = box
                    sx, sy = display_size[0] / image.width, display_size[1] / image.height
                    boxes[index] = (round(x * sx), round(y * sy), round(r * sx), round(b * sy))
                    if scan_timeline:
                        with image.crop(box) as face:
                            patches[index] = np.asarray(face.convert("L").resize((32, 32)), dtype=np.int16)
        if not boxes:
            return (), None, ()
        selected = set(boxes)
        if scan_timeline:
            extra = {}
            try:
                timeline = face_timeline_evidence(
                    source,
                    display_size,
                    times,
                    frame_indices,
                    boxes,
                    decoder_args,
                    sample_brief_motion=sample_brief_motion,
                )
                extra, transitions, transient_frames = timeline.boxes, timeline.transitions, timeline.transient_frames
            except (VideoProcessError, OSError, ValueError):
                logger.warning("Using sampled frames for an unavailable face timeline", exc_info=True)
            selected = {
                min(boxes, key=lambda i: abs(times[i] - target))
                for target in np.linspace(times[0], times[-1], 12 - len(extra) if extra else 9)
            }
            if extra:
                selected.update(extra)
                boxes = {**extra, **boxes}
            else:
                adjacent = [(i, j) for i, j in pairwise(frame_indices) if i in patches and j in patches]
                if adjacent:
                    change = max(adjacent, key=lambda pair: np.abs(patches[pair[0]] - patches[pair[1]]).mean())
                    selected.update(change)
        selected_boxes = {index: boxes[index] for index in selected}
        try:
            with closing(
                native_face_crops(
                    source,
                    display_size,
                    selected_boxes,
                    background=background,
                    decoder_args=decoder_args,
                    preserve_alpha=preserve_alpha,
                )
            ) as faces:
                for index, face in faces:
                    crops[index] = _encode_face(face)
        except (VideoProcessError, OSError, ValueError):
            logger.warning("Could not extract native face crops", exc_info=True)
            for index, data in zip(frame_indices, frames, strict=True):
                if index not in selected_boxes or index in crops:
                    continue
                with Image.open(BytesIO(data)) as image:
                    face = image.crop(
                        tuple(
                            round(coord * image.size[axis % 2] / display_size[axis % 2])
                            for axis, coord in enumerate(selected_boxes[index])
                        )
                    )
                crops[index] = _encode_face(face)
    except Exception:
        logger.warning("Video face detail unavailable", exc_info=True)
    details = tuple((times[index] - times[0], crops[index]) for index in sorted(crops))
    rows = [
        [
            (f"{label}  {times[index] - times[0]:.3f} s", crops[index])
            for label, index in zip("ABC", indices, strict=True)
        ]
        for indices in transitions
        if all(index in crops for index in indices)
    ]
    transient_times = tuple(times[index] - times[0] for index in transient_frames if index in crops)
    return details, _face_rows(rows, tile_size=(300, 320)) if rows else None, transient_times


def _face_rows(rows: list[list[tuple[str, bytes]]], *, tile_size: tuple[int, int] = (202, 229)) -> bytes:
    width, height = tile_size
    columns = max(len(row) for row in rows)
    with Image.new("RGB", (columns * width, len(rows) * (height + 24)), "#eeeeeb") as sheet:
        draw = ImageDraw.Draw(sheet)
        font = ImageFont.load_default(size=15)
        for row, samples in enumerate(rows):
            y = row * (height + 24)
            for column, (label, pixels) in enumerate(samples):
                x = column * width
                with Image.open(BytesIO(pixels)) as region:
                    # 定位框有外缘，保留面容和遮挡、按原宽高比显示。
                    dx, dy = round(region.width * 0.075), round(region.height * 0.045)
                    with (
                        region.crop((dx, dy, region.width - dx, region.height - dy)) as face,
                        ImageOps.contain(face, (width - 4, height), Image.Resampling.LANCZOS) as tile,
                    ):
                        at = (x + (width - tile.width) // 2, y + 22 + (height - tile.height) // 2)
                        sheet.paste(tile, at, tile.getchannel("A") if tile.mode == "RGBA" else None)
                draw.text((x + 7, y + 1), label, fill="#242526", font=font)
        with BytesIO() as output:
            sheet.save(output, format="WEBP", lossless=True)
            return output.getvalue()


def _single_face(data: bytes, session: "InferenceSession") -> bytes | None:
    with Image.open(BytesIO(data)) as image, BytesIO() as encoded:
        ImageOps.exif_transpose(image, in_place=True)
        box = _face_box(image, session, strict_single=True)
        if box is None:
            return None
        with image.crop(box) as face:
            face.save(encoded, format="WEBP", lossless=True)
        return encoded.getvalue()


def styling_reference_without_face_detail(data: bytes) -> bytes | None:
    """只柔化全身参考的五官，保留头部轮廓、头发、穿戴及原透明度。"""
    model = review_model_path(_MODEL)
    if not model.is_file():
        return None
    try:
        with Image.open(BytesIO(data)) as source:
            ImageOps.exif_transpose(source, in_place=True)
            box = _face_box(source, _session(model, model.stat().st_mtime_ns), strict_single=True)
            if box is None:
                return None
            with source.convert("RGBA") as result, result.crop(box) as patch:
                width, height = patch.size
                with Image.new("L", patch.size) as mask:
                    ImageDraw.Draw(mask).ellipse((width * 0.19, height * 0.2, width * 0.81, height * 0.84), fill=255)
                    with (
                        mask.filter(ImageFilter.GaussianBlur(max(1, width * 0.035))) as feather,
                        patch.convert("RGBa") as premultiplied,
                        premultiplied.filter(ImageFilter.GaussianBlur(width * 0.12)) as blurred,
                        blurred.convert("RGBA") as softened,
                        patch.getchannel("A") as alpha,
                    ):
                        softened.putalpha(alpha)
                        result.paste(softened, box, feather)
                with BytesIO() as output:
                    result.save(output, format="PNG")
                    return output.getvalue()
    except Exception:
        logger.warning("Using original styling reference for face conditioning", exc_info=True)
        return None


def portrait_comparison(portrait: bytes, candidate: bytes) -> bytes | None:
    """从两份原件裁出唯一可定位的脸，同尺度对照；多主体或无法定位时交回整图判断。"""
    model = review_model_path(_MODEL)
    if not model.is_file():
        return None
    try:
        session = _session(model, model.stat().st_mtime_ns)
        reference = _single_face(portrait, session)
        face = _single_face(candidate, session)
        if reference and face:
            return _face_rows([[("R", reference), ("C", face)]], tile_size=(320, 360))
    except Exception:
        logger.warning("Still face comparison unavailable", exc_info=True)
    return None


def face_sequence_sheet(
    details: tuple[tuple[float, bytes], ...], reference: bytes
) -> tuple[tuple[float, ...], bytes] | None:
    """同屏比较原参考与同一成片的连续局部；R 始终为原参考。"""
    model = review_model_path(_MODEL)
    if len(details) < 2 or details[0][0] >= details[-1][0] or not model.is_file():
        return None
    try:
        with Image.open(BytesIO(reference)) as image, BytesIO() as encoded:
            ImageOps.exif_transpose(image, in_place=True)
            box = _face_box(image, _session(model, model.stat().st_mtime_ns))
            if box is None:
                return None
            with image.crop(box) as face:
                face.save(encoded, format="WEBP", lossless=True)
            original = ("R", encoded.getvalue())
        # 同屏保留均匀抽样及全片扫描找到的短暂变化。
        times = tuple(time for time, _ in details)
        # 时间直接作为画格编号，避免将样本序号误读为闭眼或失焦的持续秒数。
        tiles = [(f"{time:.3f} s", pixels) for time, pixels in details]
        return times, _face_rows([[original, *tiles[i : i + 3]] for i in range(0, len(tiles), 3)])
    except Exception:
        logger.warning("Using individual face crops for video review", exc_info=True)
        return None


def compare_face_sequences(candidates: dict[str, list[tuple[float, bytes]]]) -> list[bytes]:
    """每版用一行展示同等数量的真实局部，按实际采样时间标注。"""
    if len(candidates) < 2:
        return []
    count = min(6, min(len(details) for details in candidates.values()))
    if count < 2:
        return []
    rows = []
    for key, details in candidates.items():
        # 各版实际片长与动作速度可以不同。按时间覆盖相同进度，显示原始时刻。
        times = [time for time, _ in details]
        indices = np.linspace(0, len(details) - 1, count).round().astype(int)
        rows.append([(f"{key}   {times[i]:.2f} s", details[i][1]) for i in indices])
    try:
        return [_face_rows(rows[i : i + 3]) for i in range(0, len(rows) - 1, 2)]
    except (OSError, ValueError):
        logger.warning("Using individual face crops for candidate comparison", exc_info=True)
        return []
