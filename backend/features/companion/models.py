from datetime import datetime
from typing import TYPE_CHECKING, Any

from infrastructure.models import ModelBase, TimestampMixin
from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column, relationship

if TYPE_CHECKING:
    from features.accounts.models import User


class Persona(ModelBase, TimestampMixin):
    """伙伴人设主表：definition_json 存原始字段定义，运行期按 session language 实时渲染。"""

    __tablename__ = "personas"
    id = None

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    definition_json: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict)
    personality_tags_json: Mapped[list[Any]] = mapped_column(JSONB, default=list, server_default=text("'[]'"))
    is_complete: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("FALSE"), index=True)
    is_portrait_confirmed: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=text("FALSE"), index=True
    )
    portrait_confirmed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    user: Mapped["User"] = relationship(back_populates="persona")


class CompanionRhythm(ModelBase):
    """伙伴的本地作息、当晚决定与真实交流的接续位置。"""

    __tablename__ = "companion_rhythms"
    id = None

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    schedule_json: Mapped[dict | None] = mapped_column(JSONB)
    schedule_basis: Mapped[str | None] = mapped_column(String(64))
    retry_schedule_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    adjustment_json: Mapped[dict | None] = mapped_column(JSONB)
    contact_json: Mapped[dict | None] = mapped_column(JSONB)
    next_check_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    projection_key: Mapped[str | None] = mapped_column(String(240))
    revision: Mapped[int] = mapped_column(Integer, server_default=text("0"))
