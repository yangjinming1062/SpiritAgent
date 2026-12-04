"""影像库的资产成品、制作工作项与呈现播放事实。

三类资产（actor 透明主体动画 / scene 环境媒体 / cinematic 完整场景影像）共用
成品身份与不可变版本；差别在冻结输入判别联合与主体元数据列（仅 actor 有锚点）。
"""

from datetime import datetime
from typing import Any

from infrastructure.job_models import JobRecord
from infrastructure.library_visibility import LibraryMaterial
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
    and_,
    literal_column,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column, relationship
from sqlalchemy.sql.elements import ColumnElement


class VisualItem(LibraryMaterial, ModelBase, TimestampMixin):
    """稳定的影像身份和查询摘要；文件及冻结输入归不可变版本。"""

    __tablename__ = "visual_items"
    __table_args__ = (
        UniqueConstraint("user_id", "id", name="uq_visual_items_user_id"),
        ForeignKeyConstraint(
            ["id", "current_version_id"],
            ["visual_versions.visual_id", "visual_versions.id"],
            name="fk_visual_item_current_version",
            ondelete="SET NULL (current_version_id)",
            deferrable=True,
            initially="DEFERRED",
            use_alter=True,
        ),
        Index(
            "uq_visual_items_image_content",
            "user_id",
            "content_hash",
            "library_work_id",
            unique=True,
            postgresql_nulls_not_distinct=True,
            postgresql_where=text("media_kind = 'image' AND status <> 'removed' AND image_deduplicated"),
        ),
        Index("ix_visual_items_catalog", "user_id", "status", "media_kind", "asset_kind", "id"),
        CheckConstraint("asset_kind <> 'actor' OR media_kind = 'video'", name="ck_visual_items_actor_video"),
    )

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    media_kind: Mapped[str] = mapped_column(String(8))
    # actor=透明主体动画；scene=环境媒体；cinematic=完整场景影像。
    asset_kind: Mapped[str] = mapped_column(String(16))
    title: Mapped[str] = mapped_column(String(160), default="", server_default="")
    custom_title: Mapped[str | None] = mapped_column(String(160))
    status: Mapped[str] = mapped_column(String(24), default="ready", server_default="ready")
    description: Mapped[str] = mapped_column(Text, default="", server_default="")
    content_hash: Mapped[str] = mapped_column(String(64))
    # 版本回退可能与另一作品的当前图片同内容；保留两份作品身份。
    image_deduplicated: Mapped[bool] = mapped_column(Boolean, default=True, server_default=text("true"))
    opening_only: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    # actor 继承动作定义的播放方式；scene/cinematic 图片恒为持续画面。
    clip_kind: Mapped[str | None] = mapped_column(String(8), nullable=True)
    allowed_triggers: Mapped[list[str]] = mapped_column(JSONB, default=list, server_default="[]")
    outfit_id: Mapped[int | None] = mapped_column(ForeignKey("companion_outfits.id", ondelete="SET NULL"), index=True)
    # scene 与 cinematic 的环境来源；actor 不绑定环境。
    scene_id: Mapped[int | None] = mapped_column(ForeignKey("companion_scenes.id", ondelete="SET NULL"), index=True)
    action_id: Mapped[int | None] = mapped_column(ForeignKey("action_definitions.id", ondelete="SET NULL"), index=True)
    current_version_id: Mapped[int | None] = mapped_column(BigInteger)
    last_version_number: Mapped[int] = mapped_column(Integer, nullable=False, server_default="1")
    current_version: Mapped["VisualVersion | None"] = relationship(
        foreign_keys=[current_version_id],
        primaryjoin="VisualItem.current_version_id == VisualVersion.id",
        lazy="joined",
        post_update=True,
    )

    @property
    def version(self) -> int:
        return self.current_version.number if self.current_version is not None else 0

    @property
    def media_path(self) -> str:
        if self.current_version is None:
            raise ValueError("影像尚未发布版本")
        return self.current_version.media_path

    @property
    def poster_path(self) -> str | None:
        if self.current_version is None:
            raise ValueError("影像尚未发布版本")
        return self.current_version.poster_path

    @property
    def width(self) -> int:
        if self.current_version is None:
            raise ValueError("影像尚未发布版本")
        return self.current_version.width

    @property
    def height(self) -> int:
        if self.current_version is None:
            raise ValueError("影像尚未发布版本")
        return self.current_version.height

    @property
    def duration_ms(self) -> int | None:
        if self.current_version is None:
            raise ValueError("影像尚未发布版本")
        return self.current_version.duration_ms

    @property
    def outfit_description(self) -> str:
        if self.current_version is None:
            raise ValueError("影像尚未发布版本")
        return self.current_version.outfit_description

    @property
    def snapshot_json(self) -> dict[str, Any]:
        if self.current_version is None:
            raise ValueError("影像尚未发布版本")
        return self.current_version.snapshot_json

    @property
    def body_json(self) -> dict[str, Any] | None:
        return self.current_version.body_json if self.current_version is not None else None

    @property
    def input_image_id(self) -> int | None:
        if self.current_version is None:
            raise ValueError("影像尚未发布版本")
        return self.current_version.input_image_id

    @property
    def input_image_version_id(self) -> int | None:
        return self.current_version.input_image_version_id if self.current_version is not None else None

    @property
    def input_image_path(self) -> str | None:
        if self.current_version is None:
            raise ValueError("影像尚未发布版本")
        return self.current_version.input_image_path

    @property
    def input_image_hash(self) -> str | None:
        if self.current_version is None:
            raise ValueError("影像尚未发布版本")
        return self.current_version.input_image_hash


class VisualVersion(LibraryMaterial, ModelBase):
    """已发布版本只追加；当前呈现和播放账本直接保留版本引用。"""

    __tablename__ = "visual_versions"
    __table_args__ = (
        UniqueConstraint("visual_id", "number", name="uq_visual_versions_number"),
        UniqueConstraint("visual_id", "id", name="uq_visual_versions_item_id"),
        ForeignKeyConstraint(
            ["input_image_id", "input_image_version_id"],
            ["visual_versions.visual_id", "visual_versions.id"],
            name="fk_visual_version_input_pair",
            match="FULL",
            ondelete="SET NULL",
            deferrable=True,
            initially="DEFERRED",
        ),
        UniqueConstraint("user_id", "id", name="uq_visual_versions_user_id"),
        CheckConstraint("number > 0 AND width > 0 AND height > 0", name="visual_version_dimensions"),
        CheckConstraint("media_kind IN ('image', 'video')", name="ck_visual_versions_media_kind"),
    )

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    visual_id: Mapped[int] = mapped_column(ForeignKey("visual_items.id", ondelete="CASCADE"), index=True)
    visual: Mapped[VisualItem] = relationship(
        foreign_keys=[visual_id], primaryjoin="VisualVersion.visual_id == VisualItem.id"
    )
    number: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    media_kind: Mapped[str] = mapped_column(String(8))
    title: Mapped[str] = mapped_column(String(160), default="", server_default="")
    description: Mapped[str] = mapped_column(Text, default="", server_default="")
    content_hash: Mapped[str] = mapped_column(String(64))
    outfit_id: Mapped[int | None] = mapped_column(ForeignKey("companion_outfits.id", ondelete="SET NULL"))
    scene_id: Mapped[int | None] = mapped_column(ForeignKey("companion_scenes.id", ondelete="SET NULL"))
    action_id: Mapped[int | None] = mapped_column(ForeignKey("action_definitions.id", ondelete="SET NULL"))
    media_path: Mapped[str] = mapped_column(Text)
    poster_path: Mapped[str | None] = mapped_column(Text, nullable=True)
    width: Mapped[int] = mapped_column(Integer)
    height: Mapped[int] = mapped_column(Integer)
    duration_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    outfit_description: Mapped[str] = mapped_column(Text, default="", server_default="")
    snapshot_json: Mapped[dict[str, Any]] = mapped_column(JSONB)
    # actor 专属主体元数据：透明遮罩/首末帧/锚点与命中区域；发布时由应用层保证仅 actor 有值。
    body_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True), nullable=True)
    input_image_id: Mapped[int | None] = mapped_column(
        ForeignKey("visual_items.id", ondelete="NO ACTION", deferrable=True, initially="DEFERRED")
    )
    input_image_version_id: Mapped[int | None] = mapped_column(BigInteger)
    input_image_path: Mapped[str | None] = mapped_column(Text, nullable=True)
    input_image_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    removed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text("now()"))


# 固定的 JSON 路径让预编译舞台查询也能使用表达式索引。
_STAGE_IDENTITY_HASH = VisualVersion.snapshot_json.op("#>>", return_type=Text)(
    literal_column("'{source,identity_hash}'::text[]")
)
_STAGE_OUTFIT_HASH = VisualVersion.snapshot_json.op("#>>", return_type=Text)(
    literal_column("'{source,outfit,content_hash}'::text[]")
)
Index(
    "ix_visual_versions_stage_character",
    VisualVersion.user_id,
    _STAGE_IDENTITY_HASH,
    _STAGE_OUTFIT_HASH,
    VisualVersion.id,
    postgresql_where=and_(_STAGE_IDENTITY_HASH.is_not(None), _STAGE_OUTFIT_HASH.is_not(None)),
)


def stage_version_conditions(
    user_id: int, identity_hash: str, outfit_id: int | None, outfit_hash: str
) -> tuple[ColumnElement[bool], ...]:
    return (
        VisualVersion.user_id == user_id,
        identity_hash == _STAGE_IDENTITY_HASH,
        VisualVersion.snapshot_json["source"]["outfit"]["material_id"].astext == str(outfit_id),
        outfit_hash == _STAGE_OUTFIT_HASH,
    )


class VisualVersionAsset(ModelBase):
    __tablename__ = "visual_version_assets"
    __table_args__ = (UniqueConstraint("version_id", "role", "asset_id", name="uq_visual_version_asset_role"),)

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    version_id: Mapped[int] = mapped_column(ForeignKey("visual_versions.id", ondelete="CASCADE"), index=True)
    asset_id: Mapped[int] = mapped_column(ForeignKey("assets.id", ondelete="RESTRICT"), index=True)
    role: Mapped[str] = mapped_column(String(32))


class VisualJob(JobRecord):
    """制作工作项：新建或重做一份影像，与当前成品分离。"""

    __tablename__ = "visual_jobs"
    __table_args__ = (
        ForeignKeyConstraint(
            ["result_visual_id", "result_version_id"],
            ["visual_versions.visual_id", "visual_versions.id"],
            name="fk_visual_job_result_pair",
            match="FULL",
            ondelete="SET NULL",
            deferrable=True,
            initially="DEFERRED",
        ),
        ForeignKeyConstraint(
            ["result_image_id", "result_image_version_id"],
            ["visual_versions.visual_id", "visual_versions.id"],
            name="fk_visual_job_image_pair",
            match="FULL",
            ondelete="SET NULL",
            deferrable=True,
            initially="DEFERRED",
        ),
    )
    __mapper_args__ = {"polymorphic_identity": "visual.generate"}

    id: Mapped[int] = mapped_column(BigInteger, ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True)
    owner_id: Mapped[int] = mapped_column(BigInteger)
    # 本次制作的目标资产类型；snapshot_json.source.kind 必须一致。
    asset_kind: Mapped[str] = mapped_column(String(16))
    outfit_id: Mapped[int | None] = mapped_column(ForeignKey("companion_outfits.id", ondelete="SET NULL"))
    scene_id: Mapped[int | None] = mapped_column(ForeignKey("companion_scenes.id", ondelete="SET NULL"))
    action_id: Mapped[int | None] = mapped_column(ForeignKey("action_definitions.id", ondelete="SET NULL"))

    # 重做或图片升级的目标；空表示新建。
    target_visual_id: Mapped[int | None] = mapped_column(
        ForeignKey("visual_items.id", ondelete="SET NULL"), nullable=True, index=True
    )
    request_source: Mapped[str | None] = mapped_column(String(24))
    purpose: Mapped[str] = mapped_column(String(16), default="create", server_default=text("'create'"))
    target_kind: Mapped[str] = mapped_column(String(8), default="video", server_default=text("'video'"))
    expected_version: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # 冻结输入：判别联合快照（actor/scene/cinematic + 目标画幅）。
    snapshot_json: Mapped[dict[str, Any]] = mapped_column(JSONB)
    feedback: Mapped[str] = mapped_column(Text, default="", server_default=text("''"))
    video_feedback: Mapped[str] = mapped_column(Text, default="", server_default=text("''"))
    # 可核验候选；未消费的供应商结果不得恢复为活动提交。
    repair_count: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))
    repair_limit: Mapped[int] = mapped_column(Integer, default=1, server_default=text("1"))
    result_visual_id: Mapped[int | None] = mapped_column(
        ForeignKey("visual_items.id", ondelete="NO ACTION", deferrable=True, initially="DEFERRED"), nullable=True
    )
    # 视频任务的合格起始图可在制作记录中单独查看。
    result_image_id: Mapped[int | None] = mapped_column(
        ForeignKey("visual_items.id", ondelete="NO ACTION", deferrable=True, initially="DEFERRED"), nullable=True
    )
    result_version_id: Mapped[int | None] = mapped_column(BigInteger)
    result_image_version_id: Mapped[int | None] = mapped_column(BigInteger)


class VisualImportJob(JobRecord):
    """原件分析与素材整理任务；结果独立于可清理的通用检查点长期保存。"""

    __tablename__ = "visual_import_jobs"
    __table_args__ = (
        UniqueConstraint("owner_id", "visual_id", name="uq_visual_import_jobs_visual"),
        UniqueConstraint("owner_id", "original_hash", name="uq_visual_import_jobs_hash"),
    )
    __mapper_args__ = {"polymorphic_identity": "visual.import"}

    id: Mapped[int] = mapped_column(BigInteger, ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True)
    owner_id: Mapped[int] = mapped_column(BigInteger)
    visual_id: Mapped[int] = mapped_column(ForeignKey("visual_items.id", ondelete="CASCADE"), index=True)
    expected_version: Mapped[int] = mapped_column(Integer)
    original_hash: Mapped[str] = mapped_column(String(64))
    context_json: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict, server_default="{}")
    result_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True), nullable=True)
    selections_json: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, default=list, server_default="[]")


class VisualPresentation(ModelBase, TimestampMixin):
    """每账户一份呈现状态：舞台组合、生活意图、当前影像与播放代次。"""

    __tablename__ = "visual_presentations"
    __table_args__ = (
        ForeignKeyConstraint(
            ["current_visual_id", "current_version_id"],
            ["visual_versions.visual_id", "visual_versions.id"],
            name="fk_presentation_current_pair",
            match="FULL",
            ondelete="SET NULL",
            deferrable=True,
            initially="DEFERRED",
        ),
        ForeignKeyConstraint(
            ["loop_visual_id", "loop_version_id"],
            ["visual_versions.visual_id", "visual_versions.id"],
            name="fk_presentation_loop_pair",
            match="FULL",
            ondelete="SET NULL",
            deferrable=True,
            initially="DEFERRED",
        ),
        ForeignKeyConstraint(
            ["user_id", "default_visual_id"],
            ["visual_items.user_id", "visual_items.id"],
            name="fk_presentation_default_visual_owner",
            ondelete="NO ACTION",
            deferrable=True,
            initially="DEFERRED",
        ),
    )

    id = None
    pending_static_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True))
    current_static_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True))
    local_snapshot_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True))
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    current_outfit_id: Mapped[int | None] = mapped_column(ForeignKey("companion_outfits.id", ondelete="SET NULL"))
    # 当前有效的基础画面组合（layered/cinematic），是呈现配置不是生活事实。
    composition_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True))
    # 生活情境投影：仅在有意义变化时由生活侧更新。
    intent_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True))
    outfit_decision_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True))
    current_version_id: Mapped[int | None] = mapped_column(BigInteger)
    loop_version_id: Mapped[int | None] = mapped_column(BigInteger)
    current_visual_id: Mapped[int | None] = mapped_column(
        ForeignKey("visual_items.id", ondelete="NO ACTION", deferrable=True, initially="DEFERRED"), nullable=True
    )
    # 短动作播放期间保留的有效持续影像。
    loop_visual_id: Mapped[int | None] = mapped_column(
        ForeignKey("visual_items.id", ondelete="NO ACTION", deferrable=True, initially="DEFERRED"), nullable=True
    )
    # 用户指定的默认壁纸成品；只保存稳定成品 ID，读取时跟随当前版本。
    default_visual_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True, index=True)
    # 本机呈现上下文的目标画幅（像素），组合制作以此冻结目标。
    target_width: Mapped[int | None] = mapped_column(Integer, nullable=True)
    target_height: Mapped[int | None] = mapped_column(Integer, nullable=True)
    presentation_epoch: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))
    state_revision: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))
    # 待执行演出指令；换号、模式切换和过期后重新校验。
    pending_command_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True), nullable=True)
    current_snapshot_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True), nullable=True)
    loop_snapshot_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True), nullable=True)


class VisualPlayback(ModelBase, TimestampMixin):
    """播放账本：指令受理、桌面认领与实际回执。"""

    __tablename__ = "visual_playbacks"
    __table_args__ = (
        UniqueConstraint("user_id", "play_id", name="uq_visual_playbacks_user_play"),
        ForeignKeyConstraint(
            ["visual_id", "version_id"],
            ["visual_versions.visual_id", "visual_versions.id"],
            name="fk_playback_version_pair",
            deferrable=True,
            initially="DEFERRED",
        ),
    )

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    visual_id: Mapped[int] = mapped_column(ForeignKey("visual_items.id", ondelete="CASCADE"), index=True)
    version_id: Mapped[int] = mapped_column(BigInteger, index=True)
    visual_version: Mapped[int] = mapped_column(Integer)
    play_id: Mapped[str] = mapped_column(String(36))
    presentation_epoch: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))
    state_revision: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))
    source: Mapped[str] = mapped_column(String(24))
    # temporary 只显示本次桌面点播。
    selection: Mapped[str] = mapped_column(String(16), default="base", server_default=text("'base'"))
    # 生活驱动播放在选择时的生活修订与活动类别；用于核对持续画面是否仍与当前生活相符。
    life_revision: Mapped[int | None] = mapped_column(Integer, nullable=True)
    life_activity_type: Mapped[str | None] = mapped_column(String(24), nullable=True)
    status: Mapped[str] = mapped_column(String(24), default="queued", server_default=text("'queued'"))
    client_id: Mapped[str | None] = mapped_column(String(80), nullable=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 实际回执类型：完整图片、视频或窗口静态投影；静态投影不冒充动作执行。
    receipt_kind: Mapped[str | None] = mapped_column(String(24), nullable=True)
    snapshot_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True), nullable=True)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
