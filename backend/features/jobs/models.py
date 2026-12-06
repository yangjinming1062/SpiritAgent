"""任务执行、受理身份和资产引用。"""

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
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column


class DurableWorkItem(ModelBase, TimestampMixin):
    __tablename__ = "durable_work_items"
    __table_args__ = (
        UniqueConstraint("kind", "user_id", "subject_id", "key", name="uq_durable_work_identity"),
        CheckConstraint(
            "state IN ('pending','leased','retry','held','succeeded','failed','cancelled','uncertain')",
            name="work_state",
        ),
        CheckConstraint(
            "(state = 'leased' AND lease_token IS NOT NULL AND lease_until IS NOT NULL)"
            " OR (state <> 'leased' AND lease_token IS NULL AND lease_until IS NULL)",
            name="work_lease",
        ),
        Index(
            "uq_durable_work_pending",
            "kind",
            "user_id",
            "subject_id",
            unique=True,
            postgresql_where=text("state = 'pending'"),
        ),
        Index(
            "uq_durable_work_active",
            "kind",
            "user_id",
            "subject_id",
            unique=True,
            postgresql_where=text("state IN ('leased', 'retry')"),
        ),
        Index(
            "ix_durable_work_ready", "kind", "not_before", "id", postgresql_where=text("state IN ('pending', 'retry')")
        ),
        Index("ix_durable_work_lease", "lease_until", postgresql_where=text("state = 'leased'")),
        Index("ix_durable_work_items_user_id", "user_id"),
    )

    kind: Mapped[str] = mapped_column(String(48))
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    subject_id: Mapped[int] = mapped_column(BigInteger)
    key: Mapped[str] = mapped_column(String(80))
    payload: Mapped[dict | None] = mapped_column(JSONB(none_as_null=True))
    state: Mapped[str] = mapped_column(String(16), server_default="pending")
    not_before: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    lease_token: Mapped[str | None] = mapped_column(String(32))
    lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    attempt: Mapped[int] = mapped_column(Integer, server_default="0")
    effects_started: Mapped[bool] = mapped_column(Boolean, server_default=text("false"))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    error: Mapped[str | None] = mapped_column(String(512))


class JobRequest(ModelBase, TimestampMixin):
    __tablename__ = "job_requests"
    __table_args__ = (
        UniqueConstraint("user_id", "request_id", name="uq_job_requests_user_request"),
        ForeignKeyConstraint(
            ["user_id", "job_id"], ["jobs.user_id", "jobs.id"], ondelete="CASCADE", name="fk_job_requests_owned_job"
        ),
    )

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    job_id: Mapped[int] = mapped_column(BigInteger, index=True)
    request_id: Mapped[str] = mapped_column(String(256))
    fingerprint: Mapped[str] = mapped_column(String(64))


class JobAsset(ModelBase):
    __tablename__ = "job_assets"
    __table_args__ = (
        UniqueConstraint("job_id", "asset_id", "role", name="uq_job_assets_role"),
        ForeignKeyConstraint(
            ["user_id", "job_id"], ["jobs.user_id", "jobs.id"], ondelete="CASCADE", name="fk_job_assets_owned_job"
        ),
        ForeignKeyConstraint(
            ["user_id", "asset_id"],
            ["assets.user_id", "assets.id"],
            ondelete="RESTRICT",
            name="fk_job_assets_owned_asset",
        ),
    )

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    job_id: Mapped[int] = mapped_column(BigInteger, index=True)
    asset_id: Mapped[int] = mapped_column(BigInteger, index=True)
    role: Mapped[str] = mapped_column(String(32))
