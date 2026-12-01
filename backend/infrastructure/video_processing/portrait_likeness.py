"""对单一可定位面部做原头像与身体参考的一对一对照。特征仅在本次检查内使用。"""

from functools import lru_cache
from io import BytesIO
from pathlib import Path
from threading import Lock
from typing import Literal

import cv2
import numpy as np
from PIL import Image, ImageOps

from infrastructure.logger import get_logger

from .face_detail import review_model_path
from .image import visible_rgb

_DETECTOR = "face_detection_yunet_2023mar.onnx"
_RECOGNIZER = "face_recognition_sface_2021dec_int8.onnx"
_MIN_COSINE_MATCH = 0.363  # OpenCV SFace 的余弦匹配下限，仅作反证。
# 高匹配与小幅分差均交给视觉复核；此处只判断是否有明确的次要参考竞争。
_STRONG_COSINE_MATCH = 0.80
_PREFERENCE_MARGIN = 0.08
_LOCK = Lock()  # OpenCV DNN 的输入画幅和推理缓冲区由模型实例持有。
logger = get_logger(__name__)

type PortraitAlignment = Literal["no_conflict", "secondary", "weak"]


@lru_cache(maxsize=1)
def _models(
    detector: Path, recognizer: Path, _revisions: tuple[int, int]
) -> tuple[cv2.FaceDetectorYN, cv2.FaceRecognizerSF]:
    return cv2.FaceDetectorYN.create(str(detector), "", (320, 320), 0.85), cv2.FaceRecognizerSF.create(
        str(recognizer), ""
    )


def _features(data: bytes, detector: cv2.FaceDetectorYN, recognizer: cv2.FaceRecognizerSF) -> np.ndarray | None:
    with Image.open(BytesIO(data)) as image:
        ImageOps.exif_transpose(image, in_place=True)
        with visible_rgb(image) as rgb:
            original = cv2.cvtColor(np.asarray(rgb), cv2.COLOR_RGB2BGR)
            rgb.thumbnail((768, 768), Image.Resampling.LANCZOS)
            preview = cv2.cvtColor(np.asarray(rgb), cv2.COLOR_RGB2BGR)
    detector.setInputSize((preview.shape[1], preview.shape[0]))
    _, faces = detector.detect(preview)
    if faces is None or len(faces) != 1:
        return None
    face = faces[0].copy()
    face[:14:2] *= original.shape[1] / preview.shape[1]
    face[1:14:2] *= original.shape[0] / preview.shape[0]
    if np.linalg.norm(face[4:6] - face[6:8]) < 12:
        return None
    aligned = recognizer.alignCrop(original, face)
    pair = np.stack([recognizer.feature(view).flatten() for view in (aligned, cv2.flip(aligned, 1))])
    norms = np.linalg.norm(pair, axis=1, keepdims=True)
    return pair / norms if np.all(norms > 0) else None


def _matches_secondary(portrait_score: float, secondary_score: float, source_scores: np.ndarray) -> bool:
    strongest_portrait_score = max(portrait_score, float(source_scores.max()))
    if strongest_portrait_score >= _STRONG_COSINE_MATCH:
        return False
    above_candidate = portrait_score + _PREFERENCE_MARGIN
    if secondary_score < max(_MIN_COSINE_MATCH, above_candidate):
        return False
    return strongest_portrait_score < _MIN_COSINE_MATCH or float(source_scores.min()) >= above_candidate


def portrait_alignment(
    portrait: bytes, body_refs: tuple[bytes, ...], frames: tuple[bytes, ...]
) -> PortraitAlignment | None:
    detector, recognizer = review_model_path(_DETECTOR), review_model_path(_RECOGNIZER)
    if not detector.is_file() or not recognizer.is_file():
        return None
    try:
        with _LOCK:
            models = _models(detector, recognizer, (detector.stat().st_mtime_ns, recognizer.stat().st_mtime_ns))
            anchor = _features(portrait, *models)
            if anchor is None:
                return None
            others = [v for ref in dict.fromkeys(body_refs) if (v := _features(ref, *models)) is not None]
            measured = [v for frame in dict.fromkeys(frames) if (v := _features(frame, *models)) is not None]
        if not measured:
            return None
        alternatives = [(other, np.sum(anchor * other, axis=1)) for other in others]
        results: list[PortraitAlignment] = []
        for face in measured:
            direct = float(np.max(np.sum(anchor * face, axis=1)))
            if any(
                _matches_secondary(direct, float(np.min(np.sum(other * face, axis=1))), baseline)
                for other, baseline in alternatives
            ):
                results.append("secondary")
            elif direct < _MIN_COSINE_MATCH:
                results.append("weak")
            else:
                results.append("no_conflict")
        if "secondary" in results:
            return "secondary" if len(frames) == 1 or results.count("secondary") > 1 else "weak"
        # 局部遮挡可能令单帧分数偏低；有其它匹配帧时，由视频复核核对整个片段。
        return "weak" if all(value == "weak" for value in results) else "no_conflict"
    except (OSError, ValueError, cv2.error):
        logger.warning("Aligned portrait comparison unavailable", exc_info=True)
        return None
