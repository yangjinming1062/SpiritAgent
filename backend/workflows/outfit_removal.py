"""衣柜删除和影像库移除在同一事务提交。"""

from features.appearance.outfit_service import delete_outfit
from features.visuals.outfit_removal import remove_outfit_visual_versions, stop_outfit_visual_jobs
from infrastructure.async_io import cancel_and_wait
from sqlalchemy.ext.asyncio import AsyncSession

from .visual_imports import running_import_tasks


async def delete_outfit_with_visuals(db: AsyncSession, user_id: int, outfit_id: int) -> None:
    removal = await remove_outfit_visual_versions(db, user_id, outfit_id)
    # 事务仍锁着导入任务，提交后相同任务编号可能已经开始了新一轮。
    interrupted = running_import_tasks(user_id, removal.imports)
    await delete_outfit(db, user_id, outfit_id)
    await cancel_and_wait(interrupted)
    await stop_outfit_visual_jobs(user_id, removal)
