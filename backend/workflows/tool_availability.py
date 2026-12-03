"""按当前任务的供应链与冻结的呈现视图确定可用工具。"""

from features.media.image_generation import image_generation_block_reason
from infrastructure.ai.tasks import AI_TASK_BY_ID, AiTaskKey
from runtime.tools.presentation import VISUAL_TOOL_NAMES
from sqlalchemy.ext.asyncio import AsyncSession

from workflows.companion_actions import ActionViewSnapshot, build_action_view


async def unavailable_image_tool_names(
    db: AsyncSession, user_id: int, task: AiTaskKey, excluded: frozenset[str]
) -> set[str]:
    unavailable: set[str] = set()
    for names, image_task, has_reference in (
        ({"image_generate", "image_regenerate"}, task, False),
        ({"outfit_create"}, AiTaskKey.outfit, True),
        ({"scene_create"}, AiTaskKey.scene, False),
    ):
        if names <= excluded:
            continue
        if "image_gen" not in AI_TASK_BY_ID[image_task].services or await image_generation_block_reason(
            db, user_id, task=image_task, has_reference=has_reference
        ):
            unavailable.update(names)
    return unavailable


async def unavailable_action_tool_names(
    user_id: int, *, action_view: ActionViewSnapshot | None = None
) -> frozenset[str]:
    view = action_view if action_view is not None else await build_action_view(user_id)
    return VISUAL_TOOL_NAMES - view.available_tool_names
