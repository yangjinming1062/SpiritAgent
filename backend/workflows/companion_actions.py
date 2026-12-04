"""伙伴呈现视图：把实际呈现快照与可播影像投影为本轮工具资格和提示词资料。

伙伴的当前可见形象以影像库的实际呈现快照为准：窗口读取静态造型与环境资料，桌面读取成品
画面描述。可播影像不冒充已制作完成的呈现事实。
"""

import json
from collections.abc import Set
from dataclasses import dataclass, field

from features.visuals.queries import actual_presentation_snapshot, visual_play_catalog
from features.visuals.schemas import ActualPresentationDetails, VisualPlayOption
from infrastructure.text import resolve_language
from runtime.tools.presentation import VISUAL_TOOL_NAMES

from workflows.companion_action_prompts import ACTION_VIEW_TEXTS

_PLAY_TOOL = "visual_play"
_PLAYABLE_PREVIEW_LIMIT = 20


@dataclass(frozen=True)
class ActionViewSnapshot:
    """本轮冻结的呈现与可播影像快照；执行时再校验目标仍有效。"""

    presentation: ActualPresentationDetails
    items: tuple[VisualPlayOption, ...] = ()
    available_tool_names: frozenset[str] = field(default_factory=frozenset)

    def to_prompt_block(self, *, language: str, available_tools: Set[str]) -> str:
        texts = ACTION_VIEW_TEXTS[resolve_language(language)]
        lines: list[str] = []
        if self.presentation.ready and self.presentation.visual_description:
            lines.append(texts["presenting_image"])
        elif self.presentation.displayed_outfit and (
            not self.presentation.ready or self.presentation.asset_kind is None
        ):
            lines.append(texts["presenting_static"])
        elif not self.presentation.ready:
            lines.append(texts["not_presenting"])
        else:
            lines.append(texts["presenting_unknown"])
        if self.items:
            options = [
                {
                    "visual_id": str(item.visual_id),
                    "title": item.name[:160],
                    "description": item.description[:120],
                    "media_kind": item.media_kind,
                    "clip_kind": item.clip_kind,
                }
                for item in self.items[:_PLAYABLE_PREVIEW_LIMIT]
            ]
            lines.append(texts["playable"])
            lines.append(json.dumps(options, ensure_ascii=False))
            if _PLAY_TOOL in available_tools:
                lines.append(texts["play_hint"])
            if len(self.items) > _PLAYABLE_PREVIEW_LIMIT:
                lines.append(texts["partial_catalog"])
                if "visual_search" in available_tools:
                    lines.append(texts["search_more"])
        else:
            lines.append(texts["no_playable"])
            if "visual_generate" in available_tools:
                lines.append(texts["generate_hint"])
        return "\n".join(lines)


async def build_action_view(user_id: int, *, trigger: str = "chat") -> ActionViewSnapshot:
    """读取实际呈现快照与可播影像；空库也可用制作工具开始第一次组合。"""

    presentation_snapshot = await actual_presentation_snapshot(user_id)
    items = tuple(await visual_play_catalog(user_id, trigger=trigger))
    names = VISUAL_TOOL_NAMES if items else VISUAL_TOOL_NAMES - {_PLAY_TOOL}
    return ActionViewSnapshot(presentation=presentation_snapshot, items=items, available_tool_names=names)
