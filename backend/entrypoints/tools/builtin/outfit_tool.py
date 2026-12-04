"""陪伴衣柜工具，返回可用于比较的造型和真实制作状态。"""

import json
from typing import Any, Literal

from features.appearance.outfit_jobs import read_outfit_creation
from features.appearance.outfit_service import OutfitError
from features.media.turn_state import MediaTurnState
from features.visuals.repository import VisualError
from infrastructure.ai.prompt_engineer import VisualReasoningError
from infrastructure.api_ids import ResourceId
from infrastructure.text import tool_error
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from runtime.tools.registry import ToolsRegistry
from workflows.outfits_companion import (
    OutfitTurnState,
    create_chat_outfit,
    inspect_chat_outfit,
    list_chat_outfits,
    outfit_job_result,
    wear_chat_outfit,
)


class OutfitCreateInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)

    source: Literal["description", "current", "chat_image"] = Field(
        description="description 使用文字设计，current 保留当前画面，chat_image 保留聊天出镜图中的造型。"
    )
    description: str | None = Field(default=None, min_length=1, max_length=4000, description="完整的着装设计。")
    presentation_ref: str | None = Field(
        default=None, pattern=r"^[0-9a-f]{64}$", description="当前画面的引用，来自 outfit_list 返回的 presentation。"
    )
    media_id: str | None = Field(default=None, min_length=1, max_length=128, description="已交付出镜图片的 media_id。")

    @model_validator(mode="after")
    def check_source(self) -> "OutfitCreateInput":
        inputs = {"description": self.description, "current": self.presentation_ref, "chat_image": self.media_id}
        if not inputs[self.source] or sum(value is not None for value in inputs.values()) != 1:
            raise ValueError("请只提供所选来源对应的着装描述、当前画面引用或媒体编号")
        return self


class OutfitWearInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    outfit_id: ResourceId = Field(description="outfit_list 返回的已入柜造型 id。")
    expected_revision: int = Field(ge=0, strict=True, description="最近一次 outfit_list 返回的 wardrobe_revision。")


async def outfit_list_tool(
    user_id: ResourceId, outfit_turn: OutfitTurnState, query: str = "", cursor: ResourceId | None = None, **_: Any
) -> str:
    if not isinstance(query, str):
        return tool_error("query 须为文字")
    return json.dumps(await list_chat_outfits(user_id, outfit_turn, query=query, cursor=cursor), ensure_ascii=False)


async def outfit_wear_tool(user_id: ResourceId, outfit_id: ResourceId, expected_revision: int, **_: Any) -> str:
    try:
        args = OutfitWearInput(outfit_id=outfit_id, expected_revision=expected_revision)
        result = await wear_chat_outfit(user_id, args.outfit_id, expected_revision=args.expected_revision)
    except ValidationError:
        return tool_error("请使用 outfit_list 返回的造型 id 和当前修订")
    except VisualError as exc:
        return tool_error(str(exc))
    return json.dumps(result, ensure_ascii=False)


async def outfit_inspect_tool(
    user_id: ResourceId,
    outfit_turn: OutfitTurnState,
    media_turn: MediaTurnState,
    outfit_id: ResourceId | None = None,
    job_id: ResourceId | None = None,
    presentation_ref: str | None = None,
    media_id: str | None = None,
    **_: Any,
) -> str:
    if sum(value is not None for value in (outfit_id, job_id, presentation_ref, media_id)) != 1:
        return tool_error("请只指定一个造型、画面或制作任务")
    if (presentation_ref is not None and not isinstance(presentation_ref, str)) or (
        media_id is not None and not isinstance(media_id, str)
    ):
        return tool_error("请使用工具或对话提供的画面引用")
    if job_id is not None:
        job = await read_outfit_creation(user_id, job_id)
        return json.dumps(outfit_job_result(job), ensure_ascii=False) if job else tool_error("找不到造型制作任务")
    try:
        result = await inspect_chat_outfit(
            user_id, outfit_turn, media_turn, outfit_id=outfit_id, presentation_ref=presentation_ref, media_id=media_id
        )
    except (ValueError, OutfitError, VisualReasoningError) as exc:
        return tool_error(str(exc))
    return json.dumps(result, ensure_ascii=False)


async def outfit_create_tool(
    user_id: ResourceId,
    outfit_turn: OutfitTurnState,
    media_turn: MediaTurnState,
    source: str,
    description: str | None = None,
    presentation_ref: str | None = None,
    media_id: str | None = None,
    **_: Any,
) -> str:
    try:
        args = OutfitCreateInput(
            source=source, description=description, presentation_ref=presentation_ref, media_id=media_id
        )
    except ValidationError:
        return tool_error("请选择一个有效来源，并填写对应的着装描述、当前画面引用或媒体编号")
    try:
        result = await create_chat_outfit(
            user_id,
            outfit_turn,
            media_turn,
            description=args.description,
            presentation_ref=args.presentation_ref,
            media_id=args.media_id,
        )
    except (ValueError, OutfitError, VisualReasoningError) as exc:
        return tool_error(str(exc))
    return json.dumps(result, ensure_ascii=False)


def register(registry: ToolsRegistry) -> None:
    registry.register(
        {
            "name": "outfit_list",
            "description": (
                "浏览已入柜造型和当前穿着。保留或添置前浏览未筛选目录，按名称和成品描述判断是否有同款。"
                "关键词只筛选字面，未命中时浏览目录。已有造型的 id 可用于 visual_generate。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "留空浏览衣柜。可按名称或成品描述做字面筛选。"},
                    "cursor": {
                        "type": "string",
                        "pattern": "^[1-9][0-9]*$",
                        "description": "续读同一查询时使用上页的 next_cursor。",
                    },
                },
                "additionalProperties": False,
            },
        },
        outfit_list_tool,
    )
    registry.register(
        {
            "name": "outfit_wear",
            "description": (
                "换上衣柜里现有的一套造型。先查询衣柜，按当前活动、场合或用户明确提出的换装要求选取。"
                "只有返回 wearing 才确认已换上。"
            ),
            "parameters": OutfitWearInput.model_json_schema(),
        },
        outfit_wear_tool,
    )
    registry.register(
        {
            "name": "outfit_inspect",
            "description": "查看一个目标。造型或画面返回可见着装，用于辨认同款。任务返回制作状态和已入柜的造型 id。",
            "parameters": {
                "type": "object",
                "properties": {
                    "outfit_id": {"type": "string", "description": "outfit_list 返回的造型 id。"},
                    "job_id": {"type": "string", "description": "outfit_create 返回的制作任务 id。"},
                    "presentation_ref": {
                        "type": "string",
                        "description": "outfit_list 的 presentation 返回的画面引用。",
                    },
                    "media_id": {"type": "string", "description": "当前会话已交付的本人出镜图片的 media_id。"},
                },
                "additionalProperties": False,
            },
        },
        outfit_inspect_tool,
    )
    registry.register(
        {
            "name": "outfit_create",
            "description": (
                "制作一套衣柜造型，检查通过后入柜。先用 outfit_list 核对已有造型，合适时复用。"
                "返回 catalog_required 时只提供衣柜目录，核对 catalog 的造型并翻完页后再决定制作。"
                "可保留有明确来源的造型，或用具体设计新增。"
                "此操作可能付费，任务异步执行，用 outfit_inspect 核对进度。"
            ),
            "parameters": OutfitCreateInput.model_json_schema(),
        },
        outfit_create_tool,
    )
