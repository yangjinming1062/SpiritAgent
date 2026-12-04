"""动作素材公共契约：设计入参、对外视图与冻结评审依据。"""

from datetime import datetime
from typing import Annotated, Any, Literal

from infrastructure.api_ids import ResourceId
from pydantic import BaseModel, ConfigDict, Field, model_validator

from features.media.described import DescribedDetail
from features.media.identity_contracts import VisualIdentitySnapshot
from features.media.visual_semantics import ActionMotionIntensity, ActionPerformanceRole, SemanticTags

ABSOLUTE_MAX_DURATION_SECONDS = 15

ActionClipKind = Literal["once", "loop"]
ActionTrigger = Literal["chat", "manual", "periodic"]
ActionCondition = Annotated[str, Field(max_length=120)]
ActionAssetStatus = Literal["pending", "reviewing", "approved", "deferred", "rejected", "failed"]
ActionLibraryGroup = Literal["in_library", "not_in_library"]
ActionAssetSource = Literal["user_requested", "autonomous", "preset"]


class ActionAssetDesign(BaseModel):
    """新建或编辑动作素材的语义定义。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=64)
    motion_description: str = Field(min_length=10, max_length=600)
    use_when: list[ActionCondition] = Field(default_factory=list, max_length=8)
    avoid_when: list[ActionCondition] = Field(default_factory=list, max_length=8)
    allowed_triggers: list[ActionTrigger] = Field(default_factory=list, max_length=8)
    clip_kind: ActionClipKind = "once"
    duration_seconds: int = Field(default=4, ge=1, le=ABSOLUTE_MAX_DURATION_SECONDS, strict=True)
    semantic_tags: SemanticTags = Field(default_factory=list)
    # 表现角色默认按播放方式派生：loop 是可持续状态，once 是一次反应；显式提交优先。
    performance_role: ActionPerformanceRole | None = Field(
        default=None, description="通常省略，由 clip_kind 派生。once 只对应 reaction；loop 对应 idle 或 sustained。"
    )
    motion_intensity: ActionMotionIntensity = "normal"
    motion_intensity_explicit: bool = Field(default=False, strict=True, description="用户明确要求此幅度时为 true")
    interruptible: bool = True
    reason: str = Field(default="", max_length=400)

    @model_validator(mode="after")
    def derive_performance_role(self) -> "ActionAssetDesign":
        if self.performance_role is None:
            explicit = "performance_role" in self.model_fields_set
            self.performance_role = "sustained" if self.clip_kind == "loop" else "reaction"
            if not explicit:
                self.model_fields_set.discard("performance_role")
        if (self.performance_role == "reaction") != (self.clip_kind == "once"):
            raise ValueError("短动作须使用反应角色，循环动作须使用待机或持续角色")
        return self

    @property
    def triggers(self) -> list[ActionTrigger]:
        return self.allowed_triggers or ["chat", "manual"]


class ActionAssetView(BaseModel):
    """动作素材对外视图；名称不承担跨来源唯一身份。"""

    model_config = ConfigDict(extra="forbid")

    id: ResourceId
    name: str
    motion_description: str
    use_when: list[str] = Field(default_factory=list)
    avoid_when: list[str] = Field(default_factory=list)
    allowed_triggers: list[ActionTrigger] = Field(default_factory=list)
    clip_kind: ActionClipKind
    duration_seconds: int
    semantic_tags: SemanticTags = Field(default_factory=list)
    performance_role: ActionPerformanceRole
    motion_intensity: ActionMotionIntensity
    motion_intensity_explicit: bool
    interruptible: bool
    reason: str = ""
    source: ActionAssetSource
    preset_key: str | None = None
    status: ActionAssetStatus
    review_reason: str = ""
    created_at: datetime
    updated_at: datetime


class ActionAssetUpdate(ActionAssetDesign):
    expected_updated_at: datetime


class ActionReviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_updated_at: datetime


class ActionReviewSource(BaseModel):
    """冻结评审依据：角色身体能力与动作含义；环境与道具在组合制作时判断。"""

    model_config = ConfigDict(extra="forbid")

    identity_path: str = Field(min_length=1)
    identity_hash: str = Field(pattern=r"^[0-9a-f]{64}$")
    portrait_path: str = Field(min_length=1)
    portrait_hash: str = Field(pattern=r"^[0-9a-f]{64}$")
    identity: VisualIdentitySnapshot
    persona: dict[str, str] = Field(default_factory=dict)


class ActionListResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    actions: list[ActionAssetView]
    has_more: bool
    next_cursor: str | None = None
    limit: int


class ActionInterpretRequest(BaseModel):
    """用户用一句日常描述表达新建或修改动作的意图。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    description: str = Field(min_length=1, max_length=1000)
    # 带 action_id 表示修改已有动作；缺省为新建。
    action_id: ResourceId | None = None


class ActionInterpretation(BaseModel):
    """整理结果：draft 对客户端不透明，原样回传即可，服务端负责校验。"""

    model_config = ConfigDict(extra="forbid")

    draft: dict[str, Any]
    # 仅修改时有值，用于乐观锁。
    expected_updated_at: datetime | None = None
    summary: str
    details: list[DescribedDetail] = Field(default_factory=list)


class ActionCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    request_id: str = Field(min_length=1, max_length=128)
    design: dict[str, Any]


class ActionUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    design: dict[str, Any]
    expected_updated_at: datetime
