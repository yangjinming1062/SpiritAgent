"""整景准备决定、在途工作与可复用库存。"""

from collections.abc import Collection
from dataclasses import dataclass
from datetime import datetime
from typing import Annotated, Any, Literal

from infrastructure.api_ids import ResourceId
from infrastructure.async_io import run_blocking
from infrastructure.models import ModelBase
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import BigInteger, DateTime, ForeignKey, String, func, or_, select, tuple_, update
from sqlalchemy.dialects.postgresql import JSONB, insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Mapped, mapped_column

from features.accounts.queries import user_is_active
from features.media.visual_semantics import ActivityType, DayPhase

from .eligibility import automatic_media_blocks, existing_asset
from .geometry import visual_aspect_matches
from .life import RESUME_WAITING
from .models import VisualItem, VisualJob, VisualPresentation, VisualVersion
from .repository import stage_composition
from .schemas import (
    ActorClipRef,
    ActorOpeningFrame,
    CinematicSource,
    SceneMediaRef,
    StagePresentation,
    VisualFrameRef,
    VisualMediaKind,
    VisualSnapshot,
)
from .stage_selection import cinematic_loop_allowed, phase_compatible
from .work import enqueue_visual_job


class VisualStagePreparation(ModelBase):
    __tablename__ = "visual_stage_preparations"

    id = None
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    revision: Mapped[int]
    input_revision: Mapped[int] = mapped_column(BigInteger)
    basis: Mapped[str] = mapped_column(String(64))
    decision_json: Mapped[dict[str, Any]] = mapped_column(JSONB)
    due_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)


class VisualStagePreparationInputs(ModelBase):
    __tablename__ = "visual_stage_preparation_inputs"

    id = None
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    revision: Mapped[int] = mapped_column(BigInteger)


class InventoryOpening(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["inventory"]
    visual_id: ResourceId
    version: int = Field(ge=1)


class PlannedOpening(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["planned"]
    item: str = Field(min_length=1, max_length=32)


class _PreparationMaterials(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    scene_id: ResourceId
    action_id: ResourceId


class PreparationBrief(_PreparationMaterials):
    outfit_id: ResourceId
    activity_type: ActivityType
    requirements: str = Field(min_length=1, max_length=220)


class PreparationRequest(_PreparationMaterials):
    key: str = Field(min_length=1, max_length=32, pattern=r"^[a-z0-9_-]+$")
    outfit_id: ResourceId | None = None
    media_kind: VisualMediaKind
    requirements: str = Field(min_length=1, max_length=2000)
    submit_at: AwareDatetime | None = None
    opening: Annotated[InventoryOpening | PlannedOpening, Field(discriminator="kind")] | None = None


class PreparationMoment(BaseModel):
    model_config = ConfigDict(extra="forbid")

    visual_id: ResourceId | None = None
    item: int | None = Field(default=None, ge=1, le=2, strict=True)
    duration_minutes: int = Field(ge=5, le=45, strict=True)


class ScheduledMoment(BaseModel):
    model_config = ConfigDict(extra="forbid")

    visual_id: ResourceId | None = None
    item: str | None = Field(default=None, min_length=1, max_length=32)
    activity_type: ActivityType
    starts_at: AwareDatetime
    ends_at: AwareDatetime
    version: int | None = None


class PreparationChoice(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    reason: str = Field(min_length=1, max_length=600)
    items: list[PreparationBrief] = Field(default_factory=list, max_length=2)
    moments: list[PreparationMoment] = Field(max_length=12)

    @model_validator(mode="after")
    def check_dependencies(self) -> "PreparationChoice":
        for moment in self.moments:
            if moment.item is not None and moment.item > len(self.items):
                raise ValueError("Use the position of a supplied item, starting at 1")
        return self


class PreparationItem(BaseModel):
    request: PreparationRequest
    snapshot: VisualSnapshot
    job_id: ResourceId | None = None
    skipped: bool = False
    reused_opening: InventoryOpening | None = None
    request_id: str | None = None

    @model_validator(mode="after")
    def restore_outfit(self) -> "PreparationItem":
        if self.request.outfit_id is None and isinstance(self.snapshot.source, CinematicSource):
            self.request.outfit_id = self.snapshot.source.outfit.material_id
        return self


class PreparationDecision(BaseModel):
    id: str
    reason: str
    moments: list[ScheduledMoment] = Field(default_factory=list)
    items: list[PreparationItem] = Field(default_factory=list)
    review_at: AwareDatetime | None = None
    planned: bool = True
    coverage: PreparationItem | None = None


@dataclass(frozen=True, slots=True)
class SavedPreparation:
    revision: int
    input_revision: int
    basis: str
    decision: PreparationDecision
    due_at: datetime | None


async def saved_preparation(db: AsyncSession, user_id: int) -> SavedPreparation | None:
    row = await db.get(VisualStagePreparation, user_id)
    if row is None:
        return None
    return SavedPreparation(
        row.revision, row.input_revision, row.basis, PreparationDecision.model_validate(row.decision_json), row.due_at
    )


@dataclass(frozen=True, slots=True)
class StageSchedule:
    # 先检查本次制作的版本，再试同一段为它选定的库存。
    versions: tuple[tuple[int, int], ...] = ()
    next_change_at: datetime | None = None


async def stage_schedule(db: AsyncSession, state: VisualPresentation, now: datetime) -> StageSchedule:
    """按当前时刻定位，不补播离线期间的片段。新作只认本任务仍在库的成品。"""
    raw = await db.scalar(
        select(VisualStagePreparation.decision_json["moments"]).where(VisualStagePreparation.user_id == state.user_id)
    )
    for value in raw or ():
        moment = ScheduledMoment.model_validate(value)
        if moment.starts_at > now:
            return StageSchedule(next_change_at=moment.starts_at)
        if moment.ends_at <= now:
            continue
        if state.manual_selection_at and moment.starts_at <= state.manual_selection_at:
            return StageSchedule(next_change_at=moment.ends_at)
        versions = []
        if moment.item is not None:
            saved = await saved_preparation(db, state.user_id)
            if saved and moment in saved.decision.moments:
                item = next((i for i in saved.decision.items if i.request.key == moment.item), None)
                if item and (reuse := item.reused_opening):
                    versions.append((reuse.visual_id, reuse.version))
                elif (
                    item
                    and item.job_id is not None
                    and (ref := await preparation_result(db, state.user_id, item.job_id))
                ):
                    versions.append((ref.visual_id, ref.version))
        if moment.visual_id is not None and moment.version is not None:
            versions.append((moment.visual_id, moment.version))
        return StageSchedule(tuple(dict.fromkeys(versions)), moment.ends_at)
    return StageSchedule()


async def preparation_input_revision(db: AsyncSession, user_id: int, *, lock: bool = False) -> int:
    query = select(VisualStagePreparationInputs.revision).where(VisualStagePreparationInputs.user_id == user_id)
    if lock:
        await db.execute(
            insert(VisualStagePreparationInputs)
            .values(user_id=user_id, revision=0)
            .on_conflict_do_nothing(index_elements=["user_id"])
        )
        query = query.with_for_update()
    return (await db.scalar(query)) or 0


async def lock_current_preparation(db: AsyncSession, user_id: int, expected: SavedPreparation) -> bool:
    """决定与输入修订按同一账户输入锁串行写入。"""
    if await preparation_input_revision(db, user_id, lock=True) != expected.input_revision:
        return False
    revision = await db.scalar(select(VisualStagePreparation.revision).where(VisualStagePreparation.user_id == user_id))
    return revision == expected.revision


async def save_preparation(
    db: AsyncSession, user_id: int, value: SavedPreparation, *, expected_revision: int | None
) -> bool:
    if await preparation_input_revision(db, user_id, lock=True) != value.input_revision:
        return False
    fields = {
        "revision": value.revision,
        "input_revision": value.input_revision,
        "basis": value.basis,
        "decision_json": value.decision.model_dump(mode="json"),
        "due_at": value.due_at,
    }
    if expected_revision is None:
        query = (
            insert(VisualStagePreparation)
            .values(user_id=user_id, **fields)
            .on_conflict_do_nothing(index_elements=["user_id"])
        )
    else:
        query = (
            update(VisualStagePreparation)
            .where(VisualStagePreparation.user_id == user_id, VisualStagePreparation.revision == expected_revision)
            .values(**fields)
        )
    return (await db.scalar(query.returning(VisualStagePreparation.user_id))) is not None


async def due_preparation_users(db: AsyncSession, users: Collection[int], now: datetime) -> set[int]:
    if not users:
        return set()
    deferred = (
        select(VisualStagePreparation.user_id)
        .outerjoin(VisualStagePreparationInputs, VisualStagePreparationInputs.user_id == VisualStagePreparation.user_id)
        .where(
            VisualStagePreparation.input_revision == func.coalesce(VisualStagePreparationInputs.revision, 0),
            or_(VisualStagePreparation.due_at.is_(None), VisualStagePreparation.due_at > now),
        )
    )
    return set(users) - set(await db.scalars(deferred))


async def active_preparation_job(db: AsyncSession, user_id: int, *, exclude_job_id: int | None = None) -> bool:
    query = select(VisualJob.id).where(
        VisualJob.user_id == user_id,
        VisualJob.request_source == "stage_preparation",
        VisualJob.state.in_(("queued", "running")),
    )
    if exclude_job_id is not None:
        query = query.where(VisualJob.id != exclude_job_id)
    return await db.scalar(query.limit(1)) is not None


async def queue_waiting_preparation(db: AsyncSession, user_id: int) -> int | None:
    job = await db.scalar(
        select(VisualJob)
        .where(
            VisualJob.user_id == user_id,
            VisualJob.request_source == "stage_preparation",
            VisualJob.state == "paused",
            VisualJob.stage == RESUME_WAITING,
            VisualJob.checkpoint["paused_by_user"].as_boolean().is_not(True),
        )
        .order_by(VisualJob.id)
        .limit(1)
        .with_for_update()
    )
    if job is None:
        return None
    await preparation_input_revision(db, user_id, lock=True)
    if await active_preparation_job(db, user_id) or not await user_is_active(db, user_id, share_lock=True):
        return None
    job.state = "queued"
    await enqueue_visual_job(db, job, wake=True)
    return job.id


async def preparation_base_scene(db: AsyncSession, user_id: int) -> SceneMediaRef | None:
    state = await db.get(VisualPresentation, user_id)
    if state is None:
        return None
    raw = state.pending_static_json or state.current_static_json
    static = StagePresentation.model_validate(raw) if raw else None
    composition = stage_composition(state)
    return (static.scene if static else None) or (composition.scene_material if composition else None)


async def preparation_blocked(db: AsyncSession, user_id: int, snapshot: VisualSnapshot) -> bool:
    """同一组素材若还在制作、由用户暂停或结果未明，改写要求也不能再提交。"""
    source = snapshot.source
    if not isinstance(source, CinematicSource):
        return True
    frozen = VisualJob.snapshot_json["source"]
    return (
        await db.scalar(
            select(VisualJob.id)
            .where(
                VisualJob.user_id == user_id,
                VisualJob.asset_kind == "cinematic",
                VisualJob.target_kind == "video",
                VisualJob.outfit_id == source.outfit.material_id,
                VisualJob.scene_id == source.scene.scene_id,
                VisualJob.action_id == source.action.action_id,
                frozen["identity_hash"].astext == source.identity_hash,
                frozen["outfit"]["content_hash"].astext == source.outfit.content_hash,
                frozen["scene"]["content_hash"].astext == source.scene.content_hash,
                or_(
                    VisualJob.state.in_(("queued", "running", "unknown")),
                    (VisualJob.state == "paused")
                    & (
                        (frozen["requirements"].astext == source.requirements)
                        | VisualJob.checkpoint["recovery"].astext.is_distinct_from("waiting_conditions")
                        | VisualJob.checkpoint["paused_by_user"].as_boolean().is_(True)
                        | VisualJob.checkpoint["submission_unknown"].as_boolean().is_(True)
                    ),
                ),
            )
            .limit(1)
        )
        is not None
    )


async def preparation_result(db: AsyncSession, user_id: int, job_id: int) -> ActorClipRef | None:
    row = (
        await db.execute(
            select(VisualVersion.visual_id, VisualVersion.number)
            .select_from(VisualJob)
            .join(VisualVersion, VisualJob.result_version_id == VisualVersion.id)
            .join(VisualItem, VisualItem.current_version_id == VisualVersion.id)
            .where(
                VisualJob.user_id == user_id,
                VisualJob.id == job_id,
                VisualJob.state == "succeeded",
                VisualVersion.user_id == user_id,
                VisualItem.user_id == user_id,
                VisualItem.status == "ready",
            )
        )
    ).one_or_none()
    return ActorClipRef(visual_id=row.visual_id, version=row.number) if row else None


@dataclass(frozen=True, slots=True)
class PreparationJob:
    id: int
    state: str
    result_visual_id: int | None
    requirements: str | None


async def preparation_job(db: AsyncSession, user_id: int, job_id: int) -> PreparationJob | None:
    """归档后仍可核对受理状态及成品，制作要求随冻结快照回收。"""
    row = (
        await db.execute(
            select(
                VisualJob.id,
                VisualJob.state,
                VisualJob.result_visual_id,
                VisualJob.snapshot_json["source"]["requirements"].astext,
            ).where(VisualJob.user_id == user_id, VisualJob.id == job_id)
        )
    ).one_or_none()
    return PreparationJob(*row) if row is not None else None


@dataclass(frozen=True, slots=True)
class PreparationStock:
    visual_id: int
    version: int
    kind: VisualMediaKind
    description: str
    source: CinematicSource
    file: VisualFrameRef

    def routine_loop(self, *, asleep_at: DayPhase | None = None) -> bool:
        actual, action = self.source.media_semantics, self.source.action
        if self.kind != "video" or action.clip_kind != "loop" or actual is None:
            return False
        if ("sleeping" in actual.semantic_tags) != (asleep_at is not None):
            return False
        if asleep_at and (
            actual.activity_type != "resting" or not phase_compatible(actual.day_phase, asleep_at, asleep=True)
        ):
            return False
        return cinematic_loop_allowed(actual, action.performance_role, action.allowed_triggers, set())

    def first_frame(self) -> ActorOpeningFrame | None:
        frame = self.source.delivery_first_frame
        if (
            frame is None
            or self.kind != "video"
            or self.source.action.clip_kind != "loop"
            or self.source.media_semantics is None
            or "sleeping" not in self.source.media_semantics.semantic_tags
            or not existing_asset(frame.path)
        ):
            return None
        return ActorOpeningFrame(visual_id=self.visual_id, version=self.version, **frame.model_dump())


async def preparation_stock(
    db: AsyncSession,
    user_id: int,
    *,
    outfits: Collection[tuple[int, str]],
    identity_id: int,
    identity_revision: int,
    target: tuple[int, int] | None,
    versions: Collection[tuple[int, int]] | None = None,
    sleeping_only: bool = False,
) -> list[PreparationStock]:
    source = VisualVersion.snapshot_json["source"]
    conditions = [
        VisualItem.user_id == user_id,
        VisualItem.asset_kind == "cinematic",
        VisualItem.status == "ready",
        source["kind"].astext == "cinematic",
        tuple_(VisualVersion.outfit_id, source["outfit"]["path"].astext).in_(outfits),
        source["identity"]["avatar_id"].astext == str(identity_id),
        source["identity"]["revision"].astext == str(identity_revision),
    ]
    if sleeping_only:
        conditions.append(source["media_semantics"]["semantic_tags"].contains(["sleeping"]))
    if versions is not None:
        conditions.append(tuple_(VisualItem.id, VisualVersion.number).in_(versions))
    rows = await db.stream(
        select(VisualItem.id, VisualVersion)
        .join(VisualVersion, VisualItem.current_version_id == VisualVersion.id)
        .where(*conditions)
        .order_by(VisualVersion.id.desc()),
        execution_options={"yield_per": 32},
    )
    stock: list[PreparationStock] = []
    seen: set[tuple[str, int | None, str, str]] = set()
    try:
        async for identifier, version in rows:
            media_kind = version.media_kind
            if media_kind not in {"image", "video"} or (
                target and not visual_aspect_matches(version.width, version.height, *target)
            ):
                continue
            snapshot = VisualSnapshot.model_validate(version.snapshot_json)
            frozen = snapshot.source
            if not isinstance(frozen, CinematicSource) or frozen.scene.scene_id is None:
                continue
            key = (
                version.content_hash,
                frozen.outfit.material_id,
                frozen.outfit.content_hash,
                frozen.scene.content_hash,
            )
            if key in seen:
                continue
            clip = frozen.action.clip_kind if media_kind == "video" else "loop"
            if await run_blocking(
                automatic_media_blocks,
                media_kind=media_kind,
                asset_kind="cinematic",
                media_path=version.media_path,
                clip_kind=clip,
                body=None,
                review_result=snapshot.review_result,
                reference_source=version.snapshot_json["source"],
                media_content_hash=version.content_hash,
            ):
                continue
            seen.add(key)
            stock.append(
                PreparationStock(
                    identifier,
                    version.number,
                    media_kind,
                    version.description,
                    frozen,
                    VisualFrameRef(path=version.media_path, content_hash=version.content_hash),
                )
            )
    finally:
        await rows.close()
    return stock


async def recent_preparation_work(
    db: AsyncSession, user_id: int, *, outfit_ids: Collection[int]
) -> list[dict[str, Any]]:
    source = VisualJob.snapshot_json["source"]
    rows = await db.execute(
        select(
            VisualJob.target_kind,
            VisualJob.state,
            VisualJob.checkpoint["recovery"].astext.label("recovery"),
            VisualJob.checkpoint["paused_by_user"].as_boolean().label("paused_by_user"),
            VisualJob.outfit_id,
            VisualJob.scene_id,
            VisualJob.action_id,
            source["requirements"].astext.label("requirements"),
        )
        .where(
            VisualJob.user_id == user_id,
            VisualJob.asset_kind == "cinematic",
            VisualJob.outfit_id.in_(outfit_ids),
            VisualJob.target_kind == "video",
            VisualJob.state.in_(("queued", "running", "paused", "unknown")),
        )
        .order_by(VisualJob.state.in_(("queued", "running")).desc(), VisualJob.id.desc())
        .limit(16)
    )
    return [
        {
            "media_kind": row.target_kind,
            "state": "paused_by_user"
            if row.paused_by_user
            else (row.recovery or row.state)
            if row.state == "paused"
            else row.state,
            "outfit_id": str(row.outfit_id) if row.outfit_id is not None else None,
            "scene_id": str(row.scene_id) if row.scene_id is not None else None,
            "action_id": str(row.action_id) if row.action_id is not None else None,
            "requirements": (row.requirements or "")[:160] if row.state in {"queued", "running"} else None,
        }
        for row in rows
    ]
