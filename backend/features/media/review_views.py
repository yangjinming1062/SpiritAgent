"""媒体检查查询的公开契约。"""

from typing import Literal, Protocol

from infrastructure.ai.tasks import AiTaskKey
from infrastructure.api_ids import ResourceId
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .review_contracts import HumanReviewApproval, ReviewDecision, ReviewDimension, ReviewVerdict, VisualReview

IMAGE_JOB_MAX_SLOTS = 16


class ImageJobParams(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request: str
    request_scope: str
    goal: str
    pose_goal: str | None = None
    performance_context: str = ""
    prompt: str
    size: str
    subject: Literal["self"] | None = None
    reference_image: str | None
    secondary_reference_image: str | None
    identity_json: str | None
    identity_reference_mode: Literal["primary", "portrait_and_outfit"]
    task: AiTaskKey
    directory: str
    media_ids: list[str] = Field(min_length=1, max_length=IMAGE_JOB_MAX_SLOTS)
    goal_ids: list[str] = Field(min_length=1, max_length=IMAGE_JOB_MAX_SLOTS)
    parent_media_id: str | None = None
    edit_reference: str | None = None

    @model_validator(mode="after")
    def valid_slots(self) -> "ImageJobParams":
        if len(self.media_ids) != len(self.goal_ids) or len(set(self.media_ids)) != len(self.media_ids):
            raise ValueError("图片任务槽位与原目标必须一一对应")
        if self.parent_media_id is not None and len(self.media_ids) != 1:
            raise ValueError("重做必须绑定单个原目标")
        return self

    @property
    def identity_required(self) -> bool:
        return self.subject == "self" or self.identity_json is not None

    @property
    def required_dimensions(self) -> tuple[str, ...]:
        return ("identity", "goal", "quality") if self.identity_required else ("goal", "quality")


class MediaContinueRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["save_outfit"]
    expected_revision: int = Field(ge=0)


class MediaManualRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: str = Field(min_length=1, max_length=128)
    slot: int = Field(default=0, ge=0)
    expected_revision: int = Field(ge=0)
    action: Literal["approve", "regenerate"]
    candidate_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class MediaReviewView(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    verdict: ReviewVerdict
    required: tuple[ReviewDimension, ...]
    identity: ReviewDecision | None
    goal: ReviewDecision | None
    quality: ReviewDecision | None
    opening: ReviewDecision | None
    motion: ReviewDecision | None
    face: ReviewDecision | None
    human_approval: HumanReviewApproval | None


class MediaCandidateView(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    preview_url: str
    media_type: Literal["image", "video"]
    review: MediaReviewView | None = None
    can_approve: bool = False


class MediaSlotView(BaseModel):
    model_config = ConfigDict(extra="forbid")
    slot: int
    media_id: str
    label: str = ""
    status: str
    media_revision: int = 0
    url: str | None = None
    preview_url: str | None = None
    review: MediaReviewView | None = None
    basis_id: str | None = None
    candidate_basis_id: str | None = None
    can_review: bool = False
    error: str | None = None
    candidates: list[MediaCandidateView] = Field(default_factory=list)
    can_regenerate: bool = False
    delivered: bool = False


class MediaJobView(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: ResourceId
    kind: str
    state: str
    stage: str
    revision: int
    slots: list[MediaSlotView]
    required_slots: int
    ready_slots: int
    complete: bool
    continuation_actions: list[Literal["save_outfit"]] = Field(default_factory=list)
    image_request: ImageJobParams | None = None
    user_id: ResourceId | None = None
    session_id: str | None = None
    source_message_id: ResourceId | None = None
    bindings: dict[str, str] = Field(default_factory=dict)


class ReviewJob(Protocol):
    """单槽检查视图需要的任务字段；目标、候选与证据由调用方读取。"""

    id: int
    kind: str
    state: str
    stage: str
    revision: int


def single_slot_review_view(
    job: ReviewJob,
    *,
    media_id: str,
    review: VisualReview | None,
    basis_id: str | None,
    candidate_key: str | None,
    preview_url: str | None,
    can_review: bool,
    candidates: list[MediaCandidateView],
    error: str | None = None,
    can_regenerate: bool = False,
) -> MediaJobView:
    """单候选检查视图：图片、视频与候选采纳共用同一槽位投影。"""
    return MediaJobView(
        id=job.id,
        kind=job.kind,
        state=job.state,
        stage=job.stage,
        revision=job.revision,
        required_slots=1,
        ready_slots=int(review is not None and review.verdict == "pass"),
        complete=job.state == "succeeded",
        slots=[
            MediaSlotView(
                slot=0,
                media_id=media_id,
                status=job.stage,
                review=review,
                basis_id=basis_id,
                candidate_basis_id=candidate_key,
                preview_url=preview_url,
                can_review=can_review,
                error=error,
                candidates=candidates,
                can_regenerate=can_regenerate,
            )
        ],
    )
