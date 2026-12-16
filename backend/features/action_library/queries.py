"""动作素材的公开只读查询。"""

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime

from infrastructure.search import any_term_match, term_match
from sqlalchemy import ColumnElement, Select, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer

from .models import ActionDefinition
from .schemas import ActionAssetStatus, ActionAssetView, ActionLibraryGroup, ActionListResponse
from .views import definition_view, normalize_action_name


def _filters(
    query: str | None,
    clip_kind: str | None,
    status: str | None,
    keywords: list[str] | None = None,
) -> list[ColumnElement[bool]]:
    conditions: list[ColumnElement[bool]] = []
    words = [(word, normalize_action_name(word)) for word in (keywords or [])[:8]]
    normalized = [name for _, name in words if name]
    if normalized:
        conditions.append(
            or_(
                *(ActionDefinition.normalized_name.contains(name, autoescape=True) for name in normalized),
                any_term_match([word for word, name in words if name], ActionDefinition.motion_description),
            )
        )
    needle = normalize_action_name(query or "")
    if needle:
        conditions.append(
            or_(
                ActionDefinition.normalized_name.contains(needle, autoescape=True),
                term_match(ActionDefinition.motion_description, (query or "").strip()),
            )
        )
    if clip_kind:
        conditions.append(ActionDefinition.clip_kind == clip_kind)
    if status:
        conditions.append(ActionDefinition.status == status)
    return conditions


def _definitions(user_id: int) -> Select:
    return (
        select(ActionDefinition)
        .options(defer(ActionDefinition.review_source_json, raiseload=True))
        .where(ActionDefinition.user_id == user_id)
    )


async def action_detail(db: AsyncSession, user_id: int, action_id: int) -> ActionAssetView | None:
    row = await db.scalar(_definitions(user_id).where(ActionDefinition.id == action_id))
    return definition_view(row) if row else None


async def actions_by_preset_key(
    db: AsyncSession, user_id: int, preset_keys: Sequence[str]
) -> dict[str, ActionAssetView]:
    rows = await db.scalars(_definitions(user_id).where(ActionDefinition.preset_key.in_(preset_keys)))
    return {row.preset_key: definition_view(row) for row in rows if row.preset_key is not None}


async def action_by_preset_key(db: AsyncSession, user_id: int, preset_key: str) -> ActionAssetView | None:
    return (await actions_by_preset_key(db, user_id, (preset_key,))).get(preset_key)


async def action_preset_keys(db: AsyncSession, user_id: int, action_ids: list[int] | None = None) -> dict[int, str]:
    """批量取动作的内置稳定键；跨业务只读投影，不加载定义正文。"""

    if action_ids == []:
        return {}
    conditions = [ActionDefinition.user_id == user_id, ActionDefinition.preset_key.is_not(None)]
    if action_ids is not None:
        conditions.append(ActionDefinition.id.in_(action_ids))
    rows = await db.execute(select(ActionDefinition.id, ActionDefinition.preset_key).where(*conditions))
    return {action_id: preset_key for action_id, preset_key in rows.all() if preset_key is not None}


async def count_library_actions(db: AsyncSession, user_id: int) -> int:
    return int(
        await db.scalar(
            select(func.count())
            .select_from(ActionDefinition)
            .where(ActionDefinition.user_id == user_id, ActionDefinition.status == "approved")
        )
        or 0
    )


async def list_actions(
    db: AsyncSession,
    user_id: int,
    *,
    query: str | None = None,
    keywords: list[str] | None = None,
    clip_kind: str | None = None,
    status: ActionAssetStatus | None = None,
    group: ActionLibraryGroup = "in_library",
    cursor: int | None = None,
    limit: int = 20,
) -> ActionListResponse:
    """按名称或动作内容分页检索；名称只用于检索，不作身份判别。"""

    conditions = _filters(query, clip_kind, status, keywords)
    conditions.append(
        ActionDefinition.status == "approved" if group == "in_library" else ActionDefinition.status != "approved"
    )
    if cursor is not None:
        conditions.append(ActionDefinition.id < cursor)
    limit = max(1, min(100, limit))
    rows = list(
        await db.scalars(_definitions(user_id).where(*conditions).order_by(ActionDefinition.id.desc()).limit(limit + 1))
    )
    return ActionListResponse(
        actions=[definition_view(row) for row in rows[:limit]],
        has_more=len(rows) > limit,
        next_cursor=str(rows[limit - 1].id) if len(rows) > limit else None,
        limit=limit,
    )


@dataclass(frozen=True, slots=True)
class ActionPlanningMaterial:
    id: int
    name: str
    description: str
    updated_at: datetime
    clip_kind: str
    duration_seconds: int
    allowed_triggers: list[str]
    semantic_tags: list[str]

    def prompt_data(self) -> dict[str, str]:
        return {"id": str(self.id), "name": self.name, "description": self.description}


async def approved_action_planning_materials(db: AsyncSession, user_id: int) -> list[ActionPlanningMaterial]:
    rows = await db.execute(
        select(
            ActionDefinition.id,
            ActionDefinition.name,
            ActionDefinition.motion_description,
            ActionDefinition.updated_at,
            ActionDefinition.clip_kind,
            ActionDefinition.duration_seconds,
            ActionDefinition.allowed_triggers_json,
            ActionDefinition.semantic_tags_json,
        )
        .where(ActionDefinition.user_id == user_id, ActionDefinition.status == "approved")
        .order_by(ActionDefinition.id.desc())
    )
    return [ActionPlanningMaterial(*row) for row in rows]


async def action_planning_materials(db: AsyncSession, user_id: int) -> list[dict[str, str]]:
    return [row.prompt_data() for row in await approved_action_planning_materials(db, user_id)]
