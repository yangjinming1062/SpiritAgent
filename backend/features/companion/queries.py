"""伙伴资料的公开只读状态。"""

from collections.abc import Collection

from sqlalchemy import Select, select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import Persona


async def portrait_is_confirmed(db: AsyncSession, user_id: int) -> bool | None:
    return await db.scalar(select(Persona.is_portrait_confirmed).where(Persona.user_id == user_id))


def complete_user_ids(user_ids: Select[tuple[int]] | Collection[int]) -> Select[tuple[int]]:
    return select(Persona.user_id).where(Persona.user_id.in_(user_ids), Persona.is_complete.is_(True))


async def default_scene_user_ids(db: AsyncSession) -> tuple[int, ...]:
    return tuple(
        await db.scalars(
            select(Persona.user_id).where(
                Persona.is_complete.is_(True), Persona.definition_json["environment_skipped"].astext == "true"
            )
        )
    )


async def read_companion_name(db: AsyncSession, user_id: int) -> str | None:
    value = await db.scalar(select(Persona.definition_json["name"]).where(Persona.user_id == user_id))
    return value.strip() or None if isinstance(value, str) else None
