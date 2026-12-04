from typing import Literal

from infrastructure.api_ids import ResourceId
from pydantic import BaseModel, ConfigDict, Field, model_validator

SucceededStatus = Literal["succeeded"]


ImageReviseMode = Literal["edit", "regenerate"]


class AvatarAssetResponse(BaseModel):
    id: ResourceId
    asset_url: str
    seed_fullbody_url: str = ""
    is_fullbody_confirmed: bool = False
    identity_revision: int = 0
    preparation_status: Literal["queued", "running", "paused", "unknown", "succeeded", "failed", "cancelled"] | None = (
        None
    )
    preparation_error: str | None = None
    prompt: str = ""
    status: SucceededStatus = "succeeded"


class FullbodyCandidateResponse(BaseModel):
    review_job_id: ResourceId | None = None
    id: ResourceId
    avatar_id: ResourceId
    image_url: str
    status: Literal["pending", "ready", "failed", "accepted", "rejected"]
    error: str | None = None


class FullbodyReferenceGenerateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    feedback: str | None = Field(default=None, max_length=500)
    image: str | None = Field(default=None, max_length=8 * 1024 * 1024)
    content_type: str | None = Field(default=None, max_length=64)
    mode: ImageReviseMode
    candidate_id: ResourceId | None = Field(default=None)


class FullbodyConfirmRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_url: str = Field(min_length=1, max_length=2048)


class FullbodyPromptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    feedback: str | None = Field(default=None, max_length=500)
    image: str | None = Field(default=None, min_length=1, max_length=8 * 1024 * 1024)
    content_type: str | None = Field(default=None, max_length=64)


class FullbodyAdoptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    image: str = Field(min_length=1, max_length=8 * 1024 * 1024)
    content_type: str | None = Field(default=None, max_length=64)


class ImagePromptReference(BaseModel):
    role: Literal["appearance", "avatar", "fullbody"]
    # 由请求方提供的本地参考无需回传字节或写入正式素材。
    url: str | None


class ImagePromptResponse(BaseModel):
    prompt: str
    references: list[ImagePromptReference]


class ImageAdoptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    image: str = Field(min_length=1, max_length=8 * 1024 * 1024)


class AvatarGenerateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source: Literal["generate"]
    mode: ImageReviseMode | None = None

    feedback: str | None = Field(default=None, max_length=500)


class AvatarPromptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    feedback: str | None = Field(default=None, max_length=500)
    has_reference: bool = False


class AvatarFromImageRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source: Literal["reference"]

    # 与上传同为 8 MiB：图同时是供应商 seed（经签名 URL）和重新渲染的真相源。
    image: str = Field(min_length=1, max_length=8 * 1024 * 1024)
    content_type: str | None = Field(default=None, max_length=64)
    description: str | None = Field(default=None, max_length=500)
    # 身份锚之外的呈现参考图（光线、色调与构图，可选）。
    presentation_image: str | None = Field(default=None, max_length=8 * 1024 * 1024)
    presentation_content_type: str | None = Field(default=None, max_length=64)


class AvatarHistoryResponse(BaseModel):
    history: list[AvatarAssetResponse]


class OutfitCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source: Literal["generate"]

    description: str | None = Field(default=None, max_length=500)
    # 服装参考图（可选）：整合为着装描述后进入提示词，不直传生图
    image: str | None = Field(default=None, max_length=8 * 1024 * 1024)
    content_type: str | None = Field(default=None, max_length=64)


class OutfitRegenerateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source: Literal["generate"]

    feedback: str | None = Field(default=None, max_length=500)
    mode: ImageReviseMode


class OutfitPromptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    outfit_id: ResourceId | None = Field(default=None)
    feedback: str | None = Field(default=None, max_length=500)

    description: str | None = Field(default=None, max_length=500)
    # 服装参考图（可选）：整合为着装设计稿后进入提示词，不直传生图
    image: str | None = Field(default=None, max_length=8 * 1024 * 1024)
    content_type: str | None = Field(default=None, max_length=64)

    @model_validator(mode="after")
    def valid_prompt_context(self) -> "OutfitPromptRequest":
        if self.outfit_id is not None:
            if any(value is not None for value in (self.description, self.image, self.content_type)):
                raise ValueError("重做提示词只接受外观 ID 与修改要求")
        elif self.feedback is not None:
            raise ValueError("修改要求须指定外观 ID")
        return self


class OutfitAdoptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source: Literal["analysis"]

    description: str | None = Field(default=None, max_length=500)
    image: str = Field(min_length=1, max_length=8 * 1024 * 1024)
    content_type: str | None = Field(default=None, max_length=64)


class OutfitResponse(BaseModel):
    description_status: Literal["pending", "processing", "ready", "failed"] = "pending"
    description_error: str | None = None
    id: ResourceId
    name: str
    description: str | None = None
    fullbody_url: str = ""
    # draft → ready
    status: str = "draft"


class OutfitListResponse(BaseModel):
    outfits: list[OutfitResponse]
    current_outfit_id: ResourceId | None


class CurrentOutfitRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    outfit_id: ResourceId


class OutfitImageImportRequest(ImageAdoptRequest):
    source: Literal["analysis"]
    content_type: str | None = Field(default=None, max_length=64)


class PreparationRetryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_revision: int = Field(ge=1)
