from datetime import datetime

from infrastructure.models import ModelBase, TimestampMixin
from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column


class CompanionIntent(ModelBase, TimestampMixin):
    """待兑现的陪伴意图；等待、认领和交付状态与模型调用的生命周期分离。"""

    __tablename__ = "companion_intents"
    __table_args__ = (
        ForeignKeyConstraint(
            ["user_id", "conversation_id"],
            ["conversations.user_id", "conversations.id"],
            name="fk_companion_intents_conversation_owner",
            ondelete="CASCADE",
        ),
        CheckConstraint("cron_job_id IS NULL OR source_kind IS NOT DISTINCT FROM 'cron'", name="intent_cron_source"),
        CheckConstraint(
            "(source_kind IS NOT DISTINCT FROM 'life') = (life_event_id IS NOT NULL)", name="intent_life_source"
        ),
        UniqueConstraint("user_id", "life_event_id", name="uq_companion_intents_life_event"),
        Index("ix_companion_intents_source", "user_id", "source_kind", "cron_job_id", "status"),
    )

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    intent: Mapped[str] = mapped_column(Text)
    source_kind: Mapped[str | None] = mapped_column(String(32), nullable=True)
    requires_desktop: Mapped[bool] = mapped_column(Boolean, server_default=text("false"))
    conversation_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    life_event_id: Mapped[int | None] = mapped_column(ForeignKey("life_events.id", ondelete="CASCADE"))
    cron_job_id: Mapped[int | None] = mapped_column(ForeignKey("cron_jobs.id", ondelete="SET NULL"), nullable=True)
    status: Mapped[str] = mapped_column(String(16), default="waiting", server_default=text("'waiting'"), index=True)
    not_before_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    wake_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True, index=True)
    wake_event: Mapped[str | None] = mapped_column(String(32), nullable=True)
    event_received_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    lease_token: Mapped[str | None] = mapped_column(String(64), nullable=True)
    lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    failure_count: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
