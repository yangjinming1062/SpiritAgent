"""伙伴影像工具：查询成品、查看制作状态、提交组合制作与请求呈现。"""

import json
from typing import Any

from features.visuals.queries import list_jobs, list_visuals, visual_detail, visual_job_detail
from features.visuals.repository import VisualNotFoundError
from features.visuals.schemas import VisualMediaKind
from infrastructure.api_ids import ResourceId
from runtime.tools.registry import ToolsRegistry
from workflows.visuals_companion import generate_visual_reference, play_visual_reference

_MAX_RESULTS = 20

VISUAL_SEARCH_TOOL_DESCRIPTION = (
    "按成品画面中的活动查找图片或视频，例如用“喝水”查找实际喝水的画面。"
    "可按所用造型、环境或动作素材的名称缩小范围。返回 visual_id、成品说明和素材信息；"
    "根据 description 核对画面。点播时会检查作品的当前版本是否适用当前造型和呈现方式。"
    "尚未完成的制作进度通过 visual_inspect 查询。"
)
VISUAL_INSPECT_TOOL_DESCRIPTION = (
    "查看已生成图片或视频的详情，或查询制作进度。传 visual_id 返回画面内容、所用穿着、环境与活动、尺寸、时长及相关制作记录；"
    "可以按 job_id 查看指定制作，未指定时按页浏览。"
)
VISUAL_GENERATE_TOOL_DESCRIPTION = (
    "提交一次制作：指定一套造型、一个环境和一段动作，由你决定具体组合并生成图片或视频。"
    "通常省略 media_kind，优先制作有自然动作的视频，条件仅支持图片时制作照片。"
    "需要连续动作时指定 video，明确要照片或作品需要定格时指定 image。"
    "没有已生成的图片或视频也能开始第一次制作；制作为付费操作，受理后异步执行，用 visual_inspect 查看状态。"
)
VISUAL_PLAY_TOOL_DESCRIPTION = (
    "按 visual_id 请求呈现作品的当前版本。图片保持显示，视频按预设方式循环或播放一次。"
    "返回 queued 表示已安排播放，尚不能确认已经显示；桌面离线时不会播放。"
)


async def visual_search_tool(
    user_id: ResourceId,
    query: str = "",
    media_kind: str | None = None,
    limit: int = 10,
    cursor: ResourceId | None = None,
    source: str = "",
    **_: Any,
) -> str:
    if media_kind not in (None, "image", "video"):
        return json.dumps({"error": "媒体类型须为 image 或 video"}, ensure_ascii=False)
    if not isinstance(query, str) or not isinstance(source, str) or max(len(query), len(source)) > 200:
        return json.dumps({"error": "活动与素材搜索词最多 200 字符"}, ensure_ascii=False)
    result = await list_visuals(
        user_id,
        query=query,
        source=source,
        media_kind=media_kind,
        cursor=cursor,
        limit=max(1, min(limit, _MAX_RESULTS)),
        activity_search=True,
    )
    return result.model_dump_json()


async def visual_inspect_tool(
    user_id: ResourceId,
    visual_id: ResourceId | None = None,
    job_id: ResourceId | None = None,
    cursor: ResourceId | None = None,
    **_: Any,
) -> str:
    try:
        if visual_id is not None:
            return (await visual_detail(user_id, visual_id)).model_dump_json()
        if job_id is not None:
            return (await visual_job_detail(user_id, job_id)).model_dump_json()
    except VisualNotFoundError as exc:
        return json.dumps({"error": str(exc)}, ensure_ascii=False)
    result = await list_jobs(user_id, cursor=cursor, limit=_MAX_RESULTS)
    return result.model_dump_json()


async def visual_generate_tool(
    outfit_id: ResourceId,
    scene_id: ResourceId,
    action_id: ResourceId,
    user_id: ResourceId,
    tool_call_id: str,
    parent_session_id: str,
    narrative: str,
    media_kind: VisualMediaKind | None = None,
    requirements: str = "",
    feedback: str = "",
    video_feedback: str = "",
    **_: Any,
) -> str:
    result = await generate_visual_reference(
        user_id,
        narrative=narrative,
        outfit_id=outfit_id,
        scene_id=scene_id,
        action_id=action_id,
        media_kind=media_kind,
        requirements=requirements,
        feedback=feedback,
        video_feedback=video_feedback,
        request_id=f"tool:{parent_session_id}:{tool_call_id}",
    )
    return json.dumps(
        {
            key: str(value) if key in {"job_id", "visual_id"} and value is not None else value
            for key, value in result.items()
        },
        ensure_ascii=False,
    )


async def visual_play_tool(visual_id: ResourceId, user_id: ResourceId, proactive_turn: bool = False, **_: Any) -> str:
    result = await play_visual_reference(user_id, visual_id, proactive_turn=proactive_turn)
    return json.dumps(
        {
            key: str(value) if key in {"job_id", "visual_id"} and value is not None else value
            for key, value in result.items()
        },
        ensure_ascii=False,
    )


def register(registry: ToolsRegistry) -> None:
    cursor = {"type": "string", "pattern": "^[1-9][0-9]*$", "description": "续读时使用上页的 next_cursor。"}
    definitions = [
        (
            "visual_search",
            visual_search_tool,
            {
                "query": {
                    "type": "string",
                    "maxLength": 200,
                    "description": "填写活动短语，例如喝水。需要加时段或地点时用空格分开，各词均须命中成品标题或描述。",
                },
                "source": {
                    "type": "string",
                    "maxLength": 200,
                    "description": "按成品关联的造型、环境或动作素材名称筛选。",
                },
                "cursor": cursor,
                "media_kind": {
                    "type": "string",
                    "enum": ["image", "video"],
                    "description": "只看图片或视频；省略返回全部。",
                },
                "limit": {"type": "integer", "minimum": 1, "maximum": _MAX_RESULTS, "default": 10},
            },
            [],
        ),
        (
            "visual_inspect",
            visual_inspect_tool,
            {
                "cursor": cursor,
                "visual_id": {
                    "type": "string",
                    "pattern": "^[1-9][0-9]*$",
                    "description": "已生成图片或视频的 visual_id。",
                },
                "job_id": {
                    "type": "string",
                    "pattern": "^[1-9][0-9]*$",
                    "description": "按制作任务 id 读取。",
                },
            },
            [],
        ),
        (
            "visual_generate",
            visual_generate_tool,
            {
                "outfit_id": {
                    "type": "string",
                    "pattern": "^[1-9][0-9]*$",
                    "description": "造型的 outfit_id；一套造型包含服装、发型、妆容与配饰。",
                },
                "scene_id": {"type": "string", "pattern": "^[1-9][0-9]*$", "description": "环境图片的 scene_id。"},
                "action_id": {"type": "string", "pattern": "^[1-9][0-9]*$", "description": "动作的 action_id。"},
                "narrative": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 1000,
                    "description": "伙伴在生活中对用户表达的第一人称创作计划和具体缘由，承接角色与当前交流，不预写成品完成。",
                },
                "media_kind": {
                    "type": "string",
                    "enum": ["image", "video"],
                    "description": "省略时按可用能力优先制作视频。指定 video 或 image 时只受理所选类型。",
                },
                "requirements": {
                    "type": "string",
                    "maxLength": 2000,
                    "description": "具体活动、必要画面内容和用途；省略时根据所选穿着、环境和活动安排细节。",
                },
                "feedback": {"type": "string", "maxLength": 2000, "description": "通用定制要求。"},
                "video_feedback": {"type": "string", "maxLength": 2000, "description": "视频定制要求。"},
            },
            ["outfit_id", "scene_id", "action_id", "narrative"],
        ),
        (
            "visual_play",
            visual_play_tool,
            {
                "visual_id": {
                    "type": "string",
                    "pattern": "^[1-9][0-9]*$",
                    "description": "要显示的图片或播放的视频的 visual_id。",
                }
            },
            ["visual_id"],
        ),
    ]
    descriptions = {
        "visual_search": VISUAL_SEARCH_TOOL_DESCRIPTION,
        "visual_inspect": VISUAL_INSPECT_TOOL_DESCRIPTION,
        "visual_generate": VISUAL_GENERATE_TOOL_DESCRIPTION,
        "visual_play": VISUAL_PLAY_TOOL_DESCRIPTION,
    }
    for name, handler, properties, required in definitions:
        registry.register(
            {
                "name": name,
                "description": descriptions[name],
                "parameters": {
                    "type": "object",
                    "properties": properties,
                    "required": required,
                    "additionalProperties": False,
                },
            },
            handler,
        )
