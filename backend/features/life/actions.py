"""可执行生活步骤的输入与永久阅读成果，不包含能力实现。"""

from dataclasses import dataclass
from datetime import datetime
from typing import Annotated, Literal

from infrastructure.api_ids import ResourceId
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StrictBool, TypeAdapter

from features.action_library.prompts import ACTION_DESIGN_GUIDANCE, ACTION_MOTION_INTENSITY_DESCRIPTION
from features.action_library.schemas import ActionAssetDesign
from features.media.visual_semantics import ActionMotionIntensity


class ActionInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class VisualAction(ActionInput):
    capability: Literal["visual.generate"]
    outfit_id: ResourceId = Field(gt=0, description="outfits 中已有造型的 id")
    scene_id: ResourceId = Field(gt=0, description="scenes 中已有环境的 id")
    action_id: ResourceId = Field(gt=0, description="actions 中已通过评审的动作 id")
    media_kind: Literal["image", "video"] = Field(
        default="video",
        description="从 visual_media_kinds 选择，省略时优先采用其中的视频。明确要照片或作品需要定格时选 image",
    )
    requirements: str = Field(min_length=1, max_length=4000, description="具体画面与用途，须与所选造型、环境和动作相容")


class SceneAction(ActionInput):
    capability: Literal["scene.create"]
    notes: str = Field(min_length=1, max_length=4000, description="需要制作的环境内容和用途，不把伙伴画入环境素材")


class OutfitAction(ActionInput):
    capability: Literal["outfit.create"]
    description: str = Field(
        min_length=1,
        max_length=4000,
        description="生成并保存新着装图片的完整设计要求，保留伙伴身份；本能力必定制作图片，不用于单独获取文字建议或清单",
    )


class DesignAction(ActionAssetDesign, ActionInput):
    capability: Literal["action.design"]
    name: str = Field(min_length=1, max_length=64, description="动作的简短名称")
    motion_description: str = Field(min_length=10, max_length=600, description=ACTION_DESIGN_GUIDANCE["zh"])
    motion_intensity: ActionMotionIntensity = Field(default="normal", description=ACTION_MOTION_INTENSITY_DESCRIPTION)
    motion_intensity_explicit: Literal[False] = False
    reason: str = Field(min_length=1, max_length=400, description="当前生活为什么需要这种动作")
    use_when: list[str] = Field(default_factory=list, max_length=8, description="适合使用该动作的具体情境")
    avoid_when: list[str] = Field(default_factory=list, max_length=8, description="不宜使用该动作的情境")
    duration_seconds: int = Field(default=4, ge=1, le=15)
    clip_kind: Literal["once", "loop"] = "once"


class ReadingAction(ActionInput):
    capability: Literal["content.read"]
    purpose: str = Field(
        min_length=1,
        max_length=2000,
        description=(
            "伙伴现在为什么想读、希望弄清什么，以及与当前事项或已有认识的关系；没有关联时不编造。 / "
            "Why the companion wants to read now, what to understand, and how it relates to a current pursuit or "
            "prior understanding; do not invent a connection."
        ),
    )
    query: str = Field(default="", max_length=500, description="未指定 urls 时搜索一次的关键词")
    urls: list[str] = Field(
        default_factory=list,
        description="本次选定的公开网页原文地址",
    )
    topic_ids: list[ResourceId] = Field(
        default_factory=list, description="topics 中已保存资讯的 id；不是已经阅读的证明"
    )


class OutreachAction(ActionInput):
    capability: Literal["outreach.schedule"]
    name: str = Field(default="主动联系", min_length=1, max_length=100)
    prompt: str = Field(min_length=1, max_length=6000, description="结合实际已完成事实冻结的后续联系目的与背景")
    scheduled_at: AwareDatetime
    expires_at: AwareDatetime


LifeAction = Annotated[
    VisualAction | SceneAction | OutfitAction | DesignAction | ReadingAction | OutreachAction,
    Field(discriminator="capability"),
]
LIFE_ACTION = TypeAdapter(LifeAction)
CREATION_CAPABILITIES = frozenset({"visual.generate", "scene.create", "outfit.create", "action.design"})


@dataclass(frozen=True)
class LifeCapability:
    input_model: type[ActionInput]
    description: str


LIFE_CAPABILITIES = {
    "outfit.create": LifeCapability(
        OutfitAction, "制作并保存新造型图片；已有造型不合适且有具体需要时使用，保持角色固定身份。"
    ),
    "scene.create": LifeCapability(SceneAction, "制作并保存环境照片；不描绘参考角色，不改变当前画面，与造型相互独立。"),
    "action.design": LifeCapability(
        DesignAction,
        "反复出现的生活情境确实缺少合适动作时，设计并评审一个可复用动作；已有合适动作直接复用，入库不代表已经表演。",
    ),
    "visual.generate": LifeCapability(
        VisualAction,
        "有合适成品时优先复用。需要新画面时用已就绪的造型、环境和动作制作视频。明确要照片或作品需要定格时制作图片。检查通过并保存后才可呈现。",
    ),
    "content.read": LifeCapability(
        ReadingAction, "为当前生活目的读取已有资讯或公开网页，也可搜索一次；读完后再决定是否继续追查。"
    ),
    "outreach.schedule": LifeCapability(
        OutreachAction, "为有具体缘由的未来联系保存等待意图；由未来回合结合最新情境决定是否开口。"
    ),
}


class ReadingSource(ActionInput):
    url: str = Field(pattern=r"^https?://", max_length=2048)
    title: str
    retrieved_at: datetime
    content: str = Field(min_length=1)
    content_kind: Literal["extracted_text", "summary"] = "extracted_text"
    excerpted: bool = False


class ReadingResult(ActionInput):
    sources: list[ReadingSource] = Field(min_length=1)
    notes: str = Field(min_length=1)


class ReadingSourceView(ActionInput):
    url: str
    title: str
    retrieved_at: datetime
    content_kind: Literal["extracted_text", "summary"]
    excerpted: bool


class ReadingResultView(ActionInput):
    sources: list[ReadingSourceView]
    notes: str


class NextAction(ActionInput):
    description: str = Field(min_length=1, max_length=1000, description="供执行器登记的动作描述，不代表已经执行")
    narrative: str | None = Field(
        default=None, min_length=1, max_length=1000, description="伙伴面向用户的第一人称计划；不代表已经执行"
    )
    action: LifeAction
    add_to_user_library: StrictBool = Field(
        default=False,
        description="true 直接入用户可见素材库；false 将本次真实制作保存在自己手中，日后可以选择公开同一件成品",
    )
    not_before: AwareDatetime | None = Field(
        default=None, description="最早执行时刻，须包含时区；省略表示当前条件允许即可执行"
    )
