import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime
from uuid import UUID

from infrastructure.async_io import KeyedLocks
from infrastructure.database import SESSION_LOCAL
from pydantic import BaseModel, ConfigDict
from runtime.desktop.connection import MANAGER
from runtime.presentation import PresentationMode, VisualSurface
from sqlalchemy import Sequence, exists, select
from sqlalchemy.ext.asyncio import AsyncSession

from features.companion.disturbance import get_disturbance_tier
from features.companion.intent_models import CompanionIntent

PRESENCE_TTL_SECONDS: int = 90
_USER_PROACTIVE_STATE: dict[int, "UserProactiveRecord"] = {}
_PRESENCE_LOCKS = KeyedLocks[int]()
_PRESENTATION_EPOCH = Sequence("visual_presentation_epoch")


@dataclass
class UserProactiveRecord:
    last_outreach_ts: float = 0.0
    recent_gestures: dict[UUID, datetime] = field(default_factory=dict)
    reaction_pending: bool = False
    contact_revision: int = 0
    busy_count: int = 0
    available: bool = False
    observed_at: float = 0.0
    presentation_mode: PresentationMode | None = None
    visual_surface: VisualSurface = "none"
    # 当前呈现代次对应的实际宿主；暂时不可用不参与代次比较。
    epoch_surface: tuple[PresentationMode, VisualSurface] | None = None
    presentation_revision: int = 0


class PresentationSnapshot(BaseModel):
    model_config = ConfigDict(frozen=True)

    mode: PresentationMode
    revision: int
    surface: VisualSurface = "none"


def get_presentation_snapshot(user_id: int) -> PresentationSnapshot | None:
    rec = get_user_proactive_record(user_id)
    if rec.presentation_mode is None or time.monotonic() - rec.observed_at > PRESENCE_TTL_SECONDS:
        return None
    return PresentationSnapshot(
        mode=rec.presentation_mode, revision=rec.presentation_revision, surface=rec.visual_surface
    )


def get_user_proactive_record(user_id: int) -> UserProactiveRecord:
    return _USER_PROACTIVE_STATE.setdefault(user_id, UserProactiveRecord())


def clear_user_proactive_state(user_id: int) -> None:
    _USER_PROACTIVE_STATE.pop(user_id, None)


@contextmanager
def user_turn_activity(user_id: int, *, enabled: bool) -> Iterator[None]:
    rec = get_user_proactive_record(user_id)
    if enabled:
        rec.contact_revision += 1
        rec.busy_count += 1
    try:
        yield
    finally:
        if enabled:
            rec.busy_count -= 1


def note_outreach_throttle(user_id: int) -> None:
    get_user_proactive_record(user_id).last_outreach_ts = time.monotonic()


async def has_recent_contact_review(db: AsyncSession, user_id: int, since: datetime) -> bool:
    return bool(
        await db.scalar(
            select(
                exists().where(
                    CompanionIntent.user_id == user_id,
                    CompanionIntent.source_kind == "checkin",
                    CompanionIntent.created_at >= since,
                )
            )
        )
    )


async def observe_companion_presence(
    user_id: int,
    available: bool,
    *,
    presentation_mode: PresentationMode | None,
    visual_surface: VisualSurface | None = None,
) -> bool:
    surface: VisualSurface = visual_surface or (
        ("desktop" if presentation_mode == "desktop" else "sprite") if available and presentation_mode else "none"
    )
    async with _PRESENCE_LOCKS[user_id]:
        rec = get_user_proactive_record(user_id)
        now = time.monotonic()
        expired = now - rec.observed_at > PRESENCE_TTL_SECONDS
        became_available = available and (not rec.available or expired)
        # 只有实际宿主或模式变化、或在场过期才推进代次；切屏、全屏、锁屏造成的暂时不可用不算。
        if (
            surface != "none"
            and presentation_mode is not None
            and (rec.epoch_surface != (presentation_mode, surface) or expired)
        ):
            # 持久序列区分后端重启、账号运行时回收前后的同一宿主。
            async with SESSION_LOCAL() as db:
                rec.presentation_revision = (await db.execute(select(_PRESENTATION_EPOCH.next_value()))).scalar_one()
            rec.epoch_surface = (presentation_mode, surface)
        rec.available = available
        rec.observed_at = now
        rec.presentation_mode = presentation_mode
        rec.visual_surface = surface
        return became_available


def desktop_contact_available(user_id: int) -> bool:
    rec = get_user_proactive_record(user_id)
    return (
        MANAGER.is_connected(user_id) and rec.available and time.monotonic() - rec.observed_at <= PRESENCE_TTL_SECONDS
    )


async def desktop_message_alert(db: AsyncSession, user_id: int) -> bool:
    return desktop_contact_available(user_id) and await get_disturbance_tier(user_id, db=db) != "still"
