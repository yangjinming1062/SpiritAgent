from datetime import datetime
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from infrastructure.ai.selection import GenerationOrigin
from infrastructure.job_models import JobRecord
from infrastructure.library_visibility import LibraryMaterial
from infrastructure.models import ModelBase, TimestampMixin
from infrastructure.text import utc_now
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column, relationship

from features.media.review_contracts import VisualReview

if TYPE_CHECKING:
    from features.accounts.models import User

PREPARATION_RESUMABLE_STATES = ("queued", "running", "paused", "unknown")


class OutfitSource(BaseModel):
    """着装设计来源、已接受反馈与生成时的身份快照。"""

    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)

    description: str = ""
    generation_origin: GenerationOrigin | None = None
    reference_image_path: str | None = None
    reference_description: str | None = None
    feedback_history: list[str] = Field(default_factory=list)
    # 视觉身份版本用于追溯；全身来源用于下游选择身份与造型参考的职责。
    identity_revision: int | None = None
    identity_reference_path: str = Field(min_length=1)
    review_result: VisualReview | None = None

    @field_validator("reference_image_path", "reference_description")
    @classmethod
    def _optional_text(cls, value: str | None) -> str | None:
        return value or None

    def dump(self) -> dict[str, Any]:
        return self.model_dump(mode="json", exclude_none=True)


class OutfitCreationJob(JobRecord):
    __tablename__ = "outfit_creation_jobs"
    __mapper_args__ = {"polymorphic_identity": "outfit.create"}
    id: Mapped[int] = mapped_column(BigInteger, ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True)
    owner_id: Mapped[int] = mapped_column(BigInteger)
    request_source: Mapped[str] = mapped_column(String(16), default="autonomous", server_default=text("'autonomous'"))
    description: Mapped[str] = mapped_column(Text)
    result_outfit_id: Mapped[int | None] = mapped_column(ForeignKey("companion_outfits.id", ondelete="SET NULL"))


class CompanionOutfit(LibraryMaterial, ModelBase, TimestampMixin):
    """衣柜造型素材及其着装参考；ready 表示静态造型图就绪。"""

    __tablename__ = "companion_outfits"
    __table_args__ = (UniqueConstraint("user_id", "source_key", name="uq_companion_outfits_source"),)

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    # 外观素材的业务来源键：素材包导入按它去重，撤销导入按它校验归属。
    source_key: Mapped[str] = mapped_column(String(36), default=lambda: uuid4().hex)
    name: Mapped[str] = mapped_column(String(64), default="新外观")
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    description_status: Mapped[str] = mapped_column(String(16), default="pending", server_default=text("'pending'"))
    description_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    # 全身立绘裸路径（草稿和确认后均为 companion-assets/{user_id}/），读取时重签名
    fullbody_url: Mapped[str] = mapped_column(String(2048), default="")
    asset_id: Mapped[int | None] = mapped_column(ForeignKey("assets.id", ondelete="RESTRICT"))
    # draft → ready
    status: Mapped[str] = mapped_column(String(16), default="draft", server_default=text("'draft'"), index=True)
    # 生成来源与身份快照，结构见 OutfitSource
    source_json: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict, server_default=text("'{}'"))
    is_initial: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("FALSE"))


class AvatarAsset(ModelBase, TimestampMixin):
    """头像与全身参考保存裸路径；引导草稿可指向 temp-media/。"""

    __tablename__ = "avatar_assets"
    __table_args__ = (Index("uq_avatar_assets_one_active", "user_id", unique=True, postgresql_where=text("active")),)

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    prompt_json: Mapped[dict[str, Any]] = mapped_column(JSONB)
    asset_url: Mapped[str] = mapped_column(String(2048))
    portrait_asset_id: Mapped[int | None] = mapped_column(ForeignKey("assets.id", ondelete="RESTRICT"))
    fullbody_asset_id: Mapped[int | None] = mapped_column(ForeignKey("assets.id", ondelete="RESTRICT"))
    generation_origin_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB, nullable=True)
    fullbody_generation_origin_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB, nullable=True)
    # 日常出镜的全身参考；锁定身份后仍可重绘。
    fullbody_review_json: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict, server_default=text("'{}'"))
    seed_fullbody_url: Mapped[str] = mapped_column(String(2048), default="", server_default=text("''"))
    active: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("FALSE"), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    identity_revision: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))

    @property
    def is_fullbody_confirmed(self) -> bool:
        """身份锁定由身份版本表达：确认全身必然初始化视觉身份。"""
        return self.identity_revision >= 1

    preparation_job_id: Mapped[int | None] = mapped_column(
        ForeignKey("appearance_preparation_jobs.id", ondelete="SET NULL", use_alter=True)
    )
    preparation_job: Mapped["AppearancePreparationJob | None"] = relationship(
        foreign_keys=[preparation_job_id], lazy="joined", post_update=True
    )

    user: Mapped["User"] = relationship(back_populates="avatar_assets")


class FullbodyCandidate(ModelBase, TimestampMixin):
    """已确认角色的待采纳全身图；采纳前不改变当前身份。"""

    __tablename__ = "companion_fullbody_candidates"

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    avatar_id: Mapped[int] = mapped_column(ForeignKey("avatar_assets.id", ondelete="CASCADE"), index=True)
    review_json: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict, server_default=text("'{}'"))
    base_fullbody_url: Mapped[str] = mapped_column(String(2048))
    base_revision: Mapped[int] = mapped_column(Integer)
    image_url: Mapped[str] = mapped_column(String(2048))
    asset_id: Mapped[int | None] = mapped_column(ForeignKey("assets.id", ondelete="RESTRICT"))
    base_asset_id: Mapped[int | None] = mapped_column(ForeignKey("assets.id", ondelete="RESTRICT"))
    generation_origin_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB, nullable=True)
    status: Mapped[str] = mapped_column(String(16), default="pending", server_default=text("'pending'"), index=True)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)


class FullbodyReviewJob(JobRecord):
    __tablename__ = "fullbody_review_jobs"
    __mapper_args__ = {"polymorphic_identity": "appearance.fullbody_review"}
    id: Mapped[int] = mapped_column(BigInteger, ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True)
    owner_id: Mapped[int] = mapped_column(BigInteger)
    candidate_id: Mapped[int | None] = mapped_column(
        ForeignKey("companion_fullbody_candidates.id", ondelete="SET NULL"), unique=True
    )

    def finish(self, *, accepted: bool) -> None:
        state, stage = ("succeeded", "complete") if accepted else ("cancelled", "cancelled")
        if (self.state, self.stage) != (state, stage) or self.finished_at is None:
            self.updated_at = utc_now()
            if self.state != state or self.finished_at is None:
                self.finished_at = self.updated_at
            self.state, self.stage = state, stage


class AppearanceImageJob(JobRecord):
    __tablename__ = "appearance_image_jobs"
    __mapper_args__ = {"polymorphic_identity": "appearance.image"}
    id: Mapped[int] = mapped_column(BigInteger, ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True)
    owner_id: Mapped[int] = mapped_column(BigInteger)
    request_hash: Mapped[str] = mapped_column(String(64), index=True)


class AppearanceAsset(ModelBase):
    __tablename__ = "appearance_assets"
    __table_args__ = (
        CheckConstraint(
            "num_nonnulls(avatar_id, outfit_id, candidate_id, preparation_job_id, observation_job_id) = 1",
            name="appearance_asset_owner",
        ),
        UniqueConstraint("avatar_id", "asset_id", name="uq_avatar_asset_binding"),
        UniqueConstraint("outfit_id", "asset_id", name="uq_outfit_asset_binding"),
        UniqueConstraint("candidate_id", "asset_id", name="uq_candidate_asset_binding"),
    )
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    avatar_id: Mapped[int | None] = mapped_column(ForeignKey("avatar_assets.id", ondelete="CASCADE"), index=True)
    outfit_id: Mapped[int | None] = mapped_column(ForeignKey("companion_outfits.id", ondelete="CASCADE"), index=True)
    candidate_id: Mapped[int | None] = mapped_column(
        ForeignKey("companion_fullbody_candidates.id", ondelete="CASCADE"), index=True
    )
    preparation_job_id: Mapped[int | None] = mapped_column(
        ForeignKey("appearance_preparation_jobs.id", ondelete="CASCADE"), index=True
    )
    observation_job_id: Mapped[int | None] = mapped_column(
        ForeignKey("visual_observation_jobs.id", ondelete="CASCADE"), index=True
    )
    asset_id: Mapped[int] = mapped_column(ForeignKey("assets.id", ondelete="RESTRICT"), index=True)


class AppearancePreparationJob(JobRecord):
    __tablename__ = "appearance_preparation_jobs"
    __mapper_args__ = {"polymorphic_identity": "appearance.prepare"}
    id: Mapped[int] = mapped_column(ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True)
    owner_id: Mapped[int] = mapped_column(BigInteger)
    avatar_id: Mapped[int | None] = mapped_column(ForeignKey("avatar_assets.id", ondelete="SET NULL"), index=True)
    preparation_id: Mapped[str] = mapped_column(String(36))
    identity_revision: Mapped[int] = mapped_column(Integer)
    portrait_source_path: Mapped[str] = mapped_column(String(2048))
    body_source_path: Mapped[str] = mapped_column(String(2048))


class VisualObservationJob(JobRecord):
    __tablename__ = "visual_observation_jobs"
    __table_args__ = (UniqueConstraint("avatar_id", "identity_revision", name="uq_visual_observation_identity"),)
    __mapper_args__ = {"polymorphic_identity": "visual.observe"}
    id: Mapped[int] = mapped_column(ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True)
    owner_id: Mapped[int] = mapped_column(BigInteger)
    avatar_id: Mapped[int | None] = mapped_column(ForeignKey("avatar_assets.id", ondelete="SET NULL"), index=True)
    identity_revision: Mapped[int] = mapped_column(Integer)
    portrait_source_path: Mapped[str] = mapped_column(String(2048))
    body_source_path: Mapped[str] = mapped_column(String(2048))
    result_json: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict, server_default=text("'{}'"))
    attempts: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))
