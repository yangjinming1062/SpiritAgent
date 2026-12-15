"""从冻结检查结果选择影像下一次制作的修正范围。"""

from typing import Literal

from features.media.chain import MediaChainState
from features.media.character_images import ImageChainState
from features.media.review_contracts import VisualReview

from .creation import VisualCreationError, begin_opening_repair, can_edit_opening, can_repair_portrait
from .models import VisualJob
from .quality import quality_failure_message
from .repository import visual_snapshot
from .schemas import (
    VISUAL_CORRECTION_LIMIT,
    VisualJobProgress,
    VisualMotionDurationReplan,
    VisualMotionOpeningReplan,
    VisualSource,
)


def record_visual_image_correction(
    progress: VisualJobProgress, saved_chain: str | None, current: ImageChainState
) -> None:
    index = current.active_index
    if current.phase != "submitting" or index is None or index == 0:
        return
    if saved_chain and ImageChainState.model_validate_json(saved_chain).active_index == index:
        return
    if current.is_correction_attempt(index) or any(
        item.attempt < index
        and item.review
        and item.review.status == "complete"
        and item.review.model_verdict != "pass"
        for item in current.candidates
    ):
        reserve_visual_correction(progress)


def reserve_visual_correction(progress: VisualJobProgress) -> None:
    if progress.correction_rounds >= VISUAL_CORRECTION_LIMIT:
        raise VisualCreationError("本次制作已用完当前条件下的修正次数", "quality_failed")
    progress.correction_rounds += 1
    progress.recovery = "correcting"


def _failed_review(chain_json: str | None, *, image: bool) -> tuple[str | None, VisualReview | None]:
    if not chain_json:
        return None, None
    chain_type = ImageChainState if image else MediaChainState
    chain = chain_type.model_validate_json(chain_json)
    for candidate in reversed(chain.candidates):
        review = candidate.review
        if not candidate.excluded and review and review.status == "complete" and review.model_verdict != "pass":
            return candidate.path, review
    return None, None


def _correction_instruction(review: VisualReview | None, fallback: str) -> str:
    if review is None:
        return fallback[:1600]
    model_review = review.model_copy(update={"human_approval": None}) if review.human_approval else review
    observations = quality_failure_message(model_review) or fallback
    instructions = [
        review.opening.correction_instruction if review.opening and review.opening.verdict != "pass" else "",
        review.correction_instruction,
    ]
    explicit = list(dict.fromkeys(part for text in instructions if (part := text.strip(" 。"))))
    available = 1600 - sum(len(part) + 1 for part in explicit)
    parts = [observations[:available].strip(" 。"), *explicit]
    return "。".join(dict.fromkeys(filter(None, parts)))


def video_correction_instruction(review: VisualReview | None, fallback: str) -> str:
    notes = _correction_instruction(review, fallback)
    if review and review.identity and review.identity.verdict != "pass":
        notes = ("运动中连续保留首帧的面容与固有辨识特征，让镜头下主要特征清楚可见。保持原定活动和用户要求。" + notes)[
            :1600
        ]
    return notes


def _video_review(progress: VisualJobProgress) -> VisualReview | None:
    if progress.candidate and progress.candidate.media_kind == "video" and progress.review_result:
        return progress.review_result
    return _failed_review(progress.video_chain_json, image=False)[1]


def needs_opening_correction(
    job: VisualJob, progress: VisualJobProgress, source: VisualSource, video_review: VisualReview | None = None
) -> bool:
    if (
        source.kind == "analysis"
        or source.image_upgrade
        or progress.fixed_redo_opening
        or (source.kind != "scene" and source.opening_frame)
        or isinstance(progress.motion_replan, VisualMotionDurationReplan)
    ):
        return False
    if (
        job.target_kind == "image"
        or not progress.pose_path
        or progress.failure_reason in {"image_unsuitable", "reference_unsuitable"}
    ):
        return True
    review = video_review or _video_review(progress)
    return bool(source.kind in {"actor", "cinematic"} and review and review.needs_new_portrait_candidate)


def plan_visual_correction(job: VisualJob, progress: VisualJobProgress) -> Literal["opening", "video"] | None:
    """保留原活动与参考，按已知失败修正首帧或视频。调用方原子提交新代次。"""
    if progress.correction_rounds >= VISUAL_CORRECTION_LIMIT:
        return None
    source = visual_snapshot(job).source
    if source.kind == "analysis":
        return None
    reason = progress.failure_reason
    alignment = reason == "reference_unsuitable"
    motion_replan = progress.motion_replan
    video_review = _video_review(progress)
    weak_video_identity = video_review is not None and video_review.needs_new_portrait_candidate
    if needs_opening_correction(job, progress, source, video_review):
        if source.kind == "scene" and source.day_phase is None:
            return None
        if isinstance(motion_replan, VisualMotionOpeningReplan):
            notes, edit_path, portrait_edit = motion_replan.reason, progress.pose_path, False
        else:
            chain_json = progress.reference_alignment_chain_json if alignment else progress.image_chain_json
            path, image_review = _failed_review(chain_json, image=True)
            if not alignment and progress.opening_review and progress.opening_review.report.model_verdict != "pass":
                path, image_review = progress.pose_path, progress.opening_review.report
            review = video_review if weak_video_identity else image_review
            notes = _correction_instruction(review, progress.repair_reason or job.error or "")
            if weak_video_identity:
                notes = (
                    "让首帧中主体的固有辨识特征在目标景别下清晰可见。保留原定活动、服装、环境和用户要求。" + notes
                )[:1600]
            portrait_edit = source.kind == "cinematic" and can_repair_portrait(image_review)
            edit_path = (
                path
                if not alignment and not weak_video_identity and (can_edit_opening(image_review) or portrait_edit)
                else None
            )
        if source.kind == "scene":
            progress.correction_rounds += 1
            progress.pose_path, progress.image_chain_json = "", None
            progress.image_confirmed = False
            progress.clear_motion()
            progress.failure_reason = ""
        else:
            begin_opening_repair(
                job,
                progress,
                reason=notes or "根据原有活动条件和冻结参考重新准备画面",
                reference_path=edit_path,
                repair_portrait=bool(edit_path) and portrait_edit,
                new_budget=True,
            )
        if alignment:
            progress.reference_alignment_chain_json = None
            progress.reference_alignment_source_hash = None
            progress.aligned_outfit_path = None
            progress.aligned_outfit_hash = None
        progress.correction_instruction = notes if alignment or source.kind == "scene" or weak_video_identity else ""
        progress.motion_replan = None
        progress.preferred_opening = None
        progress.pending_video_correction = False
        progress.source_path = None
        progress.candidate = None
        progress.review_result = progress.identity_evidence = progress.video_evidence = None
        progress.rejected_video_sources = []
        return "opening"
    if job.target_kind != "video" or not progress.pose_path or not progress.image_confirmed:
        return None
    fallback = job.error or ""
    if video_review is None and progress.rejected_video_sources:
        fallback = progress.rejected_video_sources[-1].reason
    reserve_visual_correction(progress)
    notes = video_correction_instruction(video_review, fallback)
    if isinstance(motion_replan, VisualMotionDurationReplan) and motion_replan.reason not in notes:
        notes = f"{motion_replan.reason.rstrip('。')}。{notes}".rstrip("。")[:1600]
    progress.correction_instruction = notes
    progress.motion_observation_hash = None
    return "video"
