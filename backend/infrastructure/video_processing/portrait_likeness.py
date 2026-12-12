"""对单一可定位面部做原头像与身体参考的一对一对照。特征仅在本次检查内使用。"""

import math
from dataclasses import dataclass
from functools import lru_cache
from io import BytesIO
from pathlib import Path
from threading import Lock
from typing import Literal

import cv2
import numpy as np
from PIL import Image, ImageOps

from infrastructure.logger import get_logger

from .face_detail import upper_body_region
from .face_timeline import FaceBox
from .image import visible_rgb
from .inference import review_model_path

_DETECTOR = "face_detection_yunet_2023mar.onnx"
_RECOGNIZER = "face_recognition_sface_2021dec_int8.onnx"
_MIN_COSINE_MATCH = 0.363  # OpenCV SFace 的余弦匹配下限，身份评审只据此作反证。
_MIN_EYE_DISTANCE_PX = 12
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


def _single_face(detector: cv2.FaceDetectorYN, preview: np.ndarray) -> np.ndarray | None:
    detector.setInputSize((preview.shape[1], preview.shape[0]))
    _, faces = detector.detect(preview)
    return faces[0].copy() if faces is not None and len(faces) == 1 else None


def _located_face(
    data: bytes, detector: cv2.FaceDetectorYN, *, require_preview_detail: bool = False
) -> tuple[np.ndarray, np.ndarray] | None:
    with Image.open(BytesIO(data)) as image:
        ImageOps.exif_transpose(image, in_place=True)
        with visible_rgb(image) as rgb:
            original = cv2.cvtColor(np.asarray(rgb), cv2.COLOR_RGB2BGR)
            rgb.thumbnail((768, 768), Image.Resampling.LANCZOS)
            preview = cv2.cvtColor(np.asarray(rgb), cv2.COLOR_RGB2BGR)
    face = _single_face(detector, preview)
    if face is None:
        return None
    if require_preview_detail and np.linalg.norm(face[4:6] - face[6:8]) < _MIN_EYE_DISTANCE_PX:
        return None
    face[:14:2] *= original.shape[1] / preview.shape[1]
    face[1:14:2] *= original.shape[0] / preview.shape[0]
    if np.linalg.norm(face[4:6] - face[6:8]) < _MIN_EYE_DISTANCE_PX:
        return None
    return original, face


def _face_features(original: np.ndarray, face: np.ndarray, recognizer: cv2.FaceRecognizerSF) -> np.ndarray | None:
    aligned = recognizer.alignCrop(original, face)
    pair = np.stack([recognizer.feature(view).flatten() for view in (aligned, cv2.flip(aligned, 1))])
    norms = np.linalg.norm(pair, axis=1, keepdims=True)
    return pair / norms if np.all(norms > 0) else None


def _features(data: bytes, detector: cv2.FaceDetectorYN, recognizer: cv2.FaceRecognizerSF) -> np.ndarray | None:
    located = _located_face(data, detector)
    return _face_features(*located, recognizer) if located is not None else None


@dataclass(frozen=True)
class _FaceObservation:
    time: float
    landmarks: np.ndarray
    features: np.ndarray
    size: tuple[int, int]


def _consistent_faces(observations: list[_FaceObservation]) -> list[_FaceObservation]:
    if len(observations) < 3:
        return []
    features = np.stack([observation.features for observation in observations])
    matches = np.einsum("ips,jps->ijp", features, features).max(axis=2) >= _MIN_COSINE_MATCH
    supported = np.flatnonzero(matches.sum(axis=1) >= 3)
    # 与头像相似的旁人仍可能形成另一组互不相符的检测。
    if len(supported) < 3 or not matches[np.ix_(supported, supported)].all():
        return []
    return [observations[index] for index in supported]


def face_orientation_samples(
    portrait: bytes, frames: tuple[tuple[float, bytes], ...]
) -> tuple[list[dict[str, float]], dict[float, FaceBox]]:
    """仅测量能与参考头像对应的画格，并提供这些时刻的头肩区域。"""
    detector, recognizer = review_model_path(_DETECTOR), review_model_path(_RECOGNIZER)
    if not detector.is_file() or not recognizer.is_file():
        return [], {}
    observations = []
    try:
        with _LOCK:
            models = _models(detector, recognizer, (detector.stat().st_mtime_ns, recognizer.stat().st_mtime_ns))
            anchor = _features(portrait, *models)
            if anchor is None:
                return [], {}
            face_detector, face_recognizer = models
            for time, data in frames:
                located = _located_face(data, face_detector, require_preview_detail=True)
                if located is None:
                    continue
                original, face = located
                features = _face_features(original, face, face_recognizer)
                if features is None or float(np.max(np.sum(anchor * features, axis=1))) < _MIN_COSINE_MATCH:
                    continue
                observations.append(_FaceObservation(time, face, features, (original.shape[1], original.shape[0])))
    except (OSError, ValueError, cv2.error):
        logger.warning("Face orientation samples unavailable", exc_info=True)
        return [], {}

    samples = []
    regions = {}
    initial = None
    for observation in _consistent_faces(observations):
        face, time = observation.landmarks, observation.time
        first_eye, second_eye, nose = face[4:10].reshape(3, 2)
        left, right = sorted((first_eye, second_eye), key=lambda point: point[0])
        eye_line = right - left
        width_squared = float(eye_line @ eye_line)
        mid = (left + right) / 2
        if initial is None:
            initial = (mid, math.sqrt(width_squared))
        origin, eye_width = initial
        dx, dy = (mid - origin) / eye_width
        samples.append(
            {
                "seconds": round(time, 2),
                "eye_line_angle_deg": round(math.degrees(math.atan2(eye_line[1], eye_line[0])), 1),
                "eye_midpoint_dx": round(float(dx), 2),
                "eye_midpoint_dy": round(float(dy), 2),
                "nose_lateral_offset": round(float((nose - mid) @ eye_line) / width_squared, 2),
            }
        )
        x, y, width, height = face[:4].tolist()
        regions[time] = upper_body_region(x, y, width, height, observation.size)
    return samples, regions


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
