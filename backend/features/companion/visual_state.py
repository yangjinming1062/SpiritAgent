"""视觉业务读取伙伴资料及更新政策、确认的事务入口。"""

from infrastructure.database import get_or_create_user_row
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from features.life.queries import get_life_mood

from .definition import parse_persona_definition
from .models import Persona
from .query_contracts import PersonaSnapshot


async def _snapshot(db: AsyncSession, row: Persona) -> PersonaSnapshot:
    mood = await get_life_mood(db, row.user_id)
    return PersonaSnapshot.model_validate(
        {
            **{key: getattr(row, key) for key in PersonaSnapshot.model_fields if key != "current_mood"},
            "definition_json": parse_persona_definition(row.definition_json),
            "current_mood": mood,
        }
    )


async def persona_snapshot(db: AsyncSession, user_id: int, *, lock: bool = False) -> PersonaSnapshot | None:
    statement = select(Persona).where(Persona.user_id == user_id)
    if lock:
        statement = statement.with_for_update().execution_options(populate_existing=True)
    row = await db.scalar(statement)
    return await _snapshot(db, row) if row is not None else None


async def ensure_persona_snapshot(db: AsyncSession, user_id: int) -> PersonaSnapshot:
    return await _snapshot(db, await get_or_create_user_row(db, Persona, user_id))


async def lock_persona_snapshot(db: AsyncSession, user_id: int) -> PersonaSnapshot:
    persona = await persona_snapshot(db, user_id, lock=True)
    if persona is None:
        raise ValueError("Persona is no longer available")
    return persona


async def reset_portrait_confirmation(db: AsyncSession, user_id: int) -> None:
    await db.execute(
        update(Persona)
        .where(Persona.user_id == user_id)
        .values(is_portrait_confirmed=False, portrait_confirmed_at=None)
    )


async def change_outfit_policy(db: AsyncSession, user_id: int, policy: str) -> None:
    row = await get_or_create_user_row(db, Persona, user_id)
    row.outfit_policy = policy


async def read_scene_policy(db: AsyncSession, user_id: int) -> str | None:
    """环境读取只需要添置政策，不加载人设正文或生活状态。"""
    return await db.scalar(select(Persona.scene_policy).where(Persona.user_id == user_id))


async def change_scene_policy(db: AsyncSession, user_id: int, policy: str) -> bool:
    updated = await db.scalar(
        update(Persona)
        .where(Persona.user_id == user_id, Persona.is_complete.is_(True))
        .values(scene_policy=policy)
        .returning(Persona.user_id)
    )
    return updated is not None
