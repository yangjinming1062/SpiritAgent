"""默认桌面壁纸与已采用造型的约束。"""

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import VisualItem, VisualPresentation
from .repository import stage_composition, visual_snapshot
from .schemas import CinematicSource, ComboMaterialRef, StagePresentation


def confirmed_stage_reference(state: VisualPresentation) -> tuple[ComboMaterialRef | None, str | None]:
    if state.current_static_json:
        static = StagePresentation.model_validate(state.current_static_json)
        if static.outfit is not None and static.identity_hash is not None:
            return static.outfit, static.identity_hash
    composition = stage_composition(state)
    return (composition.outfit_material, composition.identity_hash) if composition is not None else (None, None)


async def clear_incompatible_wallpaper(
    db: AsyncSession,
    state: VisualPresentation,
    *,
    outfit: ComboMaterialRef | None,
    identity_hash: str | None,
) -> None:
    """在确认采用造型的事务中取消失配的人物壁纸。"""

    if state.default_visual_id is None:
        return
    wallpaper = await db.scalar(
        select(VisualItem).where(VisualItem.id == state.default_visual_id, VisualItem.user_id == state.user_id)
    )
    if wallpaper is None or wallpaper.current_version is None:
        return
    source = visual_snapshot(wallpaper).source
    if isinstance(source, CinematicSource) and (
        outfit is None
        or source.identity_hash != identity_hash
        or source.outfit.material_id != outfit.material_id
        or source.outfit.content_hash != outfit.content_hash
    ):
        state.default_visual_id = None
