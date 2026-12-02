from typing import Literal

from infrastructure.database import SESSION_LOCAL
from sqlalchemy.ext.asyncio import AsyncSession

from features.configuration.settings.values import get_user_setting

type ContactTier = Literal["normal", "autonomous"]

TIER_SETTING_KEY = "companion.disturbance_tier"
PREFERENCE_SETTING_KEY = "companion.disturbance_preference"


async def get_disturbance_tier(
    user_id: int, *, db: AsyncSession | None = None, for_message: bool = False
) -> ContactTier | Literal["still"]:
    """留言服从账户偏好；现场表达另受全屏和本机临时安静限制。"""
    if db is None:
        async with SESSION_LOCAL() as session:
            return await get_disturbance_tier(user_id, db=session, for_message=for_message)
    value = await get_user_setting(db, user_id, PREFERENCE_SETTING_KEY if for_message else TIER_SETTING_KEY)
    return value if value in ("autonomous", "still") else "normal"
