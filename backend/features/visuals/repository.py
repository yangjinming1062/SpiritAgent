"""影像库的行锁、状态读写、播放账本与成品发布；生成流程由应用层管理。"""

from datetime import timedelta
from uuid import uuid4

from infrastructure.assets.asset_store import resolve_asset_reference
from infrastructure.assets.references import asset_paths
from infrastructure.database import get_or_create_user_row
from infrastructure.text import ensure_utc, utc_now
from pydantic import ValidationError
from runtime.events.emit import emit_ws_event
from runtime.presentation import visual_surface_accepts
from sqlalchemy import literal, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value

from features.assets.lifecycle import enqueue_asset_cleanup
from features.companion.proactive_runtime import PresentationSnapshot, get_presentation_snapshot
from features.media.review_evidence import asset_file_hash

from .asset_references import live_asset_paths
from .client_assets import client_play_command
from .models import VisualImportJob, VisualItem, VisualJob, VisualPlayback, VisualPresentation, VisualVersion
from .schemas import (
    ActionClipKind,
    ActorClipBody,
    ComboMaterialRef,
    PlaybackSource,
    PlaybackStatus,
    PresentedScene,
    PresentedVisual,
    StageComposition,
    StagePresentation,
    VisualCatalogMetadata,
    VisualJobProgress,
    VisualMediaKind,
    VisualPlayCommand,
    VisualSnapshot,
    source_clip_kind,
)


class VisualError(RuntimeError):
    """可展示的影像库错误。"""


# 待播指令的有效期；过期后认领与回执都作废，不再补播。
DEFERRED_PLAY_INTENT_TTL_SECONDS = 15 * 60


class VisualNotFoundError(VisualError):
    pass


class VisualStateError(VisualError):
    pass


class VisualCapabilityError(VisualStateError):
    """当前配置的模型不能完成所选媒体制作。"""


def visual_progress(job: VisualJob) -> VisualJobProgress | None:
    if not job.checkpoint:
        return None
    try:
        return VisualJobProgress.model_validate(job.checkpoint)
    except ValidationError as exc:
        raise VisualStateError("制作进度无法读取，请取消该工作项后重新制作") from exc


def visual_snapshot(row: VisualItem | VisualJob | VisualVersion | PresentedVisual) -> VisualSnapshot:
    return VisualSnapshot.model_validate(row.snapshot_json)


def presentation_outfit(state: VisualPresentation) -> ComboMaterialRef | None:
    if state.current_static_json:
        return StagePresentation.model_validate(state.current_static_json).outfit
    item = presented_item(state)
    source = visual_snapshot(item).source if item is not None else None
    composition = stage_composition(state)
    if item is not None and visual_is_short_action(item) and composition is not None:
        return composition.outfit_material
    if source is not None and source.kind in ("actor", "cinematic"):
        return source.outfit
    if source is not None and source.kind == "analysis" and source.outfit is not None:
        return source.outfit
    return composition.outfit_material if composition else None


def visual_clip_kind(
    item: VisualItem | PresentedVisual, snapshot: VisualSnapshot | None = None
) -> ActionClipKind | None:
    source = (snapshot or visual_snapshot(item)).source
    if item.media_kind == "image":
        return None
    if isinstance(item, PresentedVisual) and item.playback_clip_kind:
        return item.playback_clip_kind
    if source.kind == "analysis":
        return source.clip_kind
    return source_clip_kind(source)


def visual_plays_as_loop(item: VisualItem | PresentedVisual, snapshot: VisualSnapshot | None = None) -> bool:
    """图片是持续画面，视频按冻结播放方式决定循环。"""

    if item.media_kind == "image":
        return True
    return visual_clip_kind(item, snapshot or visual_snapshot(item)) != "once"


def visual_is_short_action(item: VisualItem | PresentedVisual, snapshot: VisualSnapshot | None = None) -> bool:
    if item.media_kind != "video":
        return False
    return visual_clip_kind(item, snapshot or visual_snapshot(item)) == "once"


def visual_playable(item: VisualItem | PresentedVisual) -> bool:
    return resolve_asset_reference(item.media_path) is not None


def presented_item(state: VisualPresentation, *, loop: bool = False) -> PresentedVisual | None:
    saved = state.loop_snapshot_json if loop else state.current_snapshot_json
    if not saved:
        return None
    frozen = PresentedVisual.model_validate(saved)
    if frozen.user_id != state.user_id:
        raise VisualStateError("呈现快照不属于当前账户")
    return frozen


def local_presented_frame(
    row: VisualPresentation | None, presence: PresentationSnapshot | None
) -> PresentedScene | PresentedVisual | None:
    if row is None or not row.local_snapshot_json:
        return None
    raw = row.local_snapshot_json
    frame = PresentedScene.model_validate(raw) if "scene" in raw else PresentedVisual.model_validate(raw)
    if presence and frame.presentation_epoch == presence.revision and frame.target_surface == presence.surface:
        return frame
    return None


def presented_frame(
    row: VisualPresentation | None, presence: PresentationSnapshot | None
) -> PresentedScene | PresentedVisual | None:
    if row is None or presence is None:
        return None
    local = local_presented_frame(row, presence)
    if local is not None:
        return local
    formal = presented_item(row)
    if (
        formal is not None
        and formal.presentation_epoch == presence.revision
        and visual_surface_accepts(presence.surface, formal.asset_kind)
        and formal.target_surface == presence.surface
    ):
        return formal
    return None


def displayed_rest_transition(item: PresentedVisual, snapshot: VisualSnapshot | None = None) -> bool:
    if item.asset_kind != "cinematic" or item.receipt_kind != "video":
        return False
    source = (snapshot or visual_snapshot(item)).source
    semantics = getattr(source, "media_semantics", None)
    return bool(semantics and {"sleeping", "waking"}.intersection(semantics.semantic_tags))


def stage_composition(state: VisualPresentation) -> StageComposition | None:
    return StageComposition.model_validate(state.composition_json) if state.composition_json else None


def version_view(item: VisualItem, version: VisualVersion) -> PresentedVisual:
    title = item.title if version.id == item.current_version_id else item.custom_title or version.title or item.title
    return PresentedVisual(
        id=item.id,
        user_id=item.user_id,
        media_kind=version.media_kind,
        asset_kind=VisualSnapshot.model_validate(version.snapshot_json).kind,
        title=title,
        status=item.status,
        media_path=version.media_path,
        poster_path=version.poster_path,
        width=version.width,
        height=version.height,
        duration_ms=version.duration_ms,
        content_hash=version.content_hash,
        description=version.description,
        outfit_description=version.outfit_description,
        snapshot_json=version.snapshot_json,
        version=version.number,
        outfit_id=version.outfit_id,
        scene_id=version.scene_id,
        action_id=version.action_id,
        input_image_version_id=version.input_image_version_id,
        input_image_path=version.input_image_path,
        input_image_hash=version.input_image_hash,
        created_at=version.created_at,
        updated_at=version.created_at,
        body_json=version.body_json,
    )


async def presented_version(db: AsyncSession, user_id: int, version_id: int) -> PresentedVisual | None:
    row = (
        await db.execute(
            select(VisualItem, VisualVersion)
            .join(VisualVersion, VisualVersion.visual_id == VisualItem.id)
            .where(
                VisualVersion.id == version_id,
                VisualVersion.removed_at.is_(None),
                VisualItem.user_id == user_id,
                VisualItem.status != "removed",
            )
        )
    ).one_or_none()
    return version_view(*row) if row is not None else None


async def visual_item(db: AsyncSession, user_id: int, visual_id: int, *, lock: bool = False) -> VisualItem:
    query = select(VisualItem).where(
        VisualItem.id == visual_id, VisualItem.user_id == user_id, VisualItem.status != "removed"
    )
    if lock:
        query = query.with_for_update(of=VisualItem)
    item = await db.scalar(query.execution_options(populate_existing=True))
    if item is None:
        raise VisualNotFoundError("找不到对应的成品")
    return item


async def write_visual_catalog(
    db: AsyncSession,
    user_id: int,
    visual_id: int,
    expected_version_id: int,
    expected_content_hash: str,
    catalog: VisualCatalogMetadata,
) -> bool:
    """补全同一版本的目录资料，刷新已呈现副本中的文案。"""
    state = await require_presentation_row(db, user_id, lock=True)
    try:
        item = await visual_item(db, user_id, visual_id, lock=True)
    except VisualNotFoundError:
        return False
    version = item.current_version
    if (
        version is None
        or version.id != expected_version_id
        or version.content_hash != expected_content_hash
        or (version.title and version.description)
    ):
        return False
    version.title = catalog.title
    version.description = item.description = catalog.description
    item.title = item.custom_title or catalog.title
    for field in ("current_snapshot_json", "loop_snapshot_json", "local_snapshot_json"):
        if (
            (snapshot := getattr(state, field))
            and str(snapshot.get("id")) == str(item.id)
            and snapshot.get("version") == version.number
            and snapshot.get("content_hash") == expected_content_hash
        ):
            setattr(state, field, {**snapshot, "title": item.title, "description": catalog.description})
    await notify_visuals_updated(db, user_id)
    return True


async def resolve_upgrade_playback(
    db: AsyncSession, current: VisualItem, item: VisualItem | PresentedVisual, version_id: int
) -> tuple[VisualItem | PresentedVisual, int]:
    """新的播放读取当前成片，已冻结的回执仍按实际播出的版本记账。"""
    original = visual_snapshot(current).source.image_upgrade
    if original is None or current.current_version_id is None:
        return item, version_id
    if version_id != current.current_version_id and not (
        (item.media_kind == "image" and item.content_hash == original.content_hash)
        or item.input_image_version_id == original.version_id
    ):
        return item, version_id
    if visual_playable(current):
        return current, current.current_version_id
    fallback = await presented_version(db, item.user_id, original.version_id)
    if (
        fallback
        and fallback.id == item.id
        and fallback.media_kind == "image"
        and asset_file_hash(fallback.media_path) == original.content_hash
        and visual_snapshot(fallback).source.presentation_approved
    ):
        return fallback, original.version_id
    return current, current.current_version_id


async def visual_import_entry(
    db: AsyncSession, job: VisualImportJob, *, lock: bool = False
) -> VisualItem | PresentedVisual:
    item = await visual_item(db, job.user_id, job.visual_id, lock=lock)
    if visual_snapshot(item).source.image_upgrade is None:
        return item
    original = await db.scalar(
        select(VisualVersion).where(
            VisualVersion.user_id == job.user_id,
            VisualVersion.visual_id == item.id,
            VisualVersion.number == job.expected_version,
            VisualVersion.media_kind == "image",
            VisualVersion.removed_at.is_(None),
        )
    )
    if original is None:
        raise VisualStateError("上传原图的整理版本已不可用")
    return version_view(item, original)


async def visual_job_row(db: AsyncSession, user_id: int, job_id: int, *, lock: bool = False) -> VisualJob:
    query = select(VisualJob).where(VisualJob.id == job_id, VisualJob.user_id == user_id)
    if lock:
        query = query.with_for_update()
    job = await db.scalar(query.execution_options(populate_existing=True))
    if job is None:
        raise VisualNotFoundError("找不到对应的制作工作项")
    return job


async def publication_rows(db: AsyncSession, user_id: int, job_id: int) -> tuple[VisualJob, VisualPresentation]:
    state = await require_presentation_row(db, user_id, lock=True)
    return await visual_job_row(db, user_id, job_id, lock=True), state


async def require_presentation_row(db: AsyncSession, user_id: int, *, lock: bool = False) -> VisualPresentation:
    return await get_or_create_user_row(db, VisualPresentation, user_id, lock=lock)


async def playback_row(db: AsyncSession, user_id: int, play_id: str) -> VisualPlayback:
    play = await db.scalar(
        select(VisualPlayback)
        .where(VisualPlayback.user_id == user_id, VisualPlayback.play_id == play_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if play is None:
        raise VisualNotFoundError("找不到对应的播放")
    return play


def clear_presented_pointers(state: VisualPresentation) -> None:
    """清空当前与循环的已呈现指针；呈现修订由调用方推进。"""
    state.current_visual_id = state.current_version_id = None
    state.loop_visual_id = state.loop_version_id = None
    state.current_snapshot_json = state.loop_snapshot_json = None


async def touch_presentation(db: AsyncSession, user_id: int) -> VisualPresentation:
    """呈现状态变化统一走这里：递增修订并广播，待播指令据此重新校验。"""

    state = await require_presentation_row(db, user_id)
    state.state_revision += 1
    emit_ws_event(db, user_id=user_id, event_type="companion.visual.updated", payload={"version": state.state_revision})
    return state


async def notify_visuals_updated(db: AsyncSession, user_id: int) -> None:
    """库与工作项变化只通知刷新，不推进呈现修订，避免打断在途播放校验。"""

    state = await require_presentation_row(db, user_id)
    emit_ws_event(db, user_id=user_id, event_type="companion.visual.updated", payload={"version": state.state_revision})


async def dispatch_play_command(
    db: AsyncSession,
    user_id: int,
    item: VisualItem | PresentedVisual,
    *,
    source: PlaybackSource,
    version_id: int | None = None,
    snapshot: VisualSnapshot | None = None,
    selection: str = "base",
    play_once: bool = False,
    life_revision: int | None = None,
    life_activity_type: str | None = None,
) -> tuple[VisualPlayback, VisualPlayCommand]:
    """登记待执行指令；实际呈现指针只在已认领的开播回执中推进。"""

    snapshot = snapshot or visual_snapshot(item)
    presentation = get_presentation_snapshot(user_id)
    if presentation is None or not visual_surface_accepts(presentation.surface, item.asset_kind):
        raise VisualStateError("请在对应的呈现界面播放此影像")
    state = await require_presentation_row(db, user_id)
    desktop = presentation.surface == "desktop"
    if (play_once and (desktop or item.media_kind == "video")) or (
        source in ("manual", "autonomous") and desktop and state.default_visual_id is not None
    ):
        selection = "temporary"
    revision = state.state_revision + 1
    now = utc_now()
    media_kind: VisualMediaKind = "image" if item.media_kind == "image" else "video"
    play_id = uuid4().hex
    expires_at = now + timedelta(seconds=DEFERRED_PLAY_INTENT_TTL_SECONDS)
    clip_kind = visual_clip_kind(item, snapshot)
    if media_kind == "video":
        if selection == "temporary":
            clip_kind = "once"
        elif source == "restore" and snapshot.source.image_upgrade:
            clip_kind = "loop"
    payload = item.model_dump(include=set(PresentedVisual.model_fields)) if isinstance(item, PresentedVisual) else item
    frozen = PresentedVisual.model_validate(payload).model_copy(
        update={"play_id": play_id, "target_surface": presentation.surface, "playback_clip_kind": clip_kind}
    )
    previous = presented_item(state, loop=True)
    natural = (
        previous is not None
        and previous.media_kind == "video"
        and item.media_kind == "video"
        and item.input_image_hash is not None
        and previous.input_image_hash == item.input_image_hash
    )
    composition = stage_composition(state)
    command = VisualPlayCommand(
        play_id=play_id,
        target_surface=presentation.surface,
        asset_kind=item.asset_kind,
        visual_id=item.id,
        visual_version=item.version,
        media_kind=media_kind,
        media_path=item.media_path,
        poster_path=item.poster_path,
        input_image_hash=item.input_image_hash,
        transition="natural" if natural else "fade",
        clip_kind=clip_kind,
        loop=selection != "temporary" and (media_kind == "image" or clip_kind != "once"),
        presentation_epoch=presentation.revision,
        state_revision=revision,
        source=source,
        origin="user" if source in ("manual", "autonomous") else source,
        expires_at=expires_at,
        composition=composition,
        outfit=snapshot.source.outfit if snapshot.source.kind != "scene" else None,
        scene=snapshot.source.scene if snapshot.source.kind != "actor" else None,
        body=_clip_body(item),
        day_phase=snapshot.source.day_phase if snapshot.source.kind == "scene" else None,
    )
    pending = command.model_dump(mode="json")
    changed = (
        update(VisualPresentation.__table__)
        .where(
            VisualPresentation.user_id == user_id,
            VisualPresentation.state_revision == state.state_revision,
            VisualPresentation.presentation_epoch == state.presentation_epoch,
        )
        .values(
            state_revision=revision,
            presentation_epoch=presentation.revision,
            pending_command_json=pending,
            pending_static_json=None,
            updated_at=now,
        )
        .returning(VisualPresentation.user_id)
        .cte("queued_presentation")
    )
    table = VisualPlayback.__table__
    values = {
        "user_id": user_id,
        "visual_id": item.id,
        "visual_version": item.version,
        "version_id": version_id if version_id is not None else item.current_version_id,
        "play_id": play_id,
        "presentation_epoch": presentation.revision,
        "state_revision": revision,
        "source": source,
        "selection": selection,
        "life_revision": life_revision,
        "life_activity_type": life_activity_type,
        "status": "queued",
        "expires_at": expires_at,
        "snapshot_json": frozen.model_dump(mode="json"),
    }
    play = await db.scalar(
        insert(VisualPlayback)
        .from_select(
            list(values),
            select(*(literal(value, type_=table.c[key].type) for key, value in values.items())).select_from(changed),
            include_defaults=False,
        )
        .returning(VisualPlayback)
    )
    if play is None:
        raise VisualStateError("呈现状态已变化，请重新播放")
    await cancel_pending_command(db, state, reason="已由新的播放指令接替")
    for key, value in {
        "state_revision": revision,
        "presentation_epoch": presentation.revision,
        "pending_command_json": pending,
        "updated_at": now,
    }.items():
        set_committed_value(state, key, value)
    emit_ws_event(db, user_id=user_id, event_type="companion.visual.updated", payload={"version": revision})
    emit_ws_event(
        db,
        user_id=user_id,
        event_type="companion.visual.play",
        payload=client_play_command(command).model_dump(mode="json"),
    )
    return play, command


def _clip_body(item: VisualItem | PresentedVisual) -> ActorClipBody | None:
    body_json = item.body_json
    return ActorClipBody.model_validate(body_json) if body_json else None


def emit_playback_receipt(
    db: AsyncSession, user_id: int, play_id: str, status: PlaybackStatus, receipt_kind: str | None
) -> None:
    emit_ws_event(
        db,
        user_id=user_id,
        event_type="companion.visual.playback",
        payload={"play_id": play_id, "status": status, "receipt_kind": receipt_kind},
    )


def clear_pending_command(state: VisualPresentation, play_id: str) -> None:
    if not state.pending_command_json:
        return
    pending = VisualPlayCommand.model_validate(state.pending_command_json)
    if pending.play_id == play_id:
        state.pending_command_json = None


async def cancel_pending_command(
    db: AsyncSession, state: VisualPresentation, *, reason: str = "已按最新活动更新画面"
) -> None:
    if not state.pending_command_json:
        return
    command = VisualPlayCommand.model_validate(state.pending_command_json)
    canceled = await db.scalar(
        update(VisualPlayback)
        .where(
            VisualPlayback.user_id == state.user_id,
            VisualPlayback.play_id == command.play_id,
            VisualPlayback.status.in_(("queued", "claimed")),
        )
        .values(status="expired", error=reason, updated_at=utc_now())
        .returning(VisualPlayback.play_id)
    )
    if canceled is not None:
        emit_playback_receipt(db, state.user_id, canceled, "expired", None)
    state.pending_command_json = None


def active_pending_command(state: VisualPresentation) -> VisualPlayCommand | None:
    if state.pending_command_json:
        pending = VisualPlayCommand.model_validate(state.pending_command_json)
        if ensure_utc(pending.expires_at) > utc_now():
            return pending
    return None


async def discard_job_draft(db: AsyncSession, user_id: int, job: VisualJob) -> None:
    """放弃制作草稿：回收不再被成品与其它工作项引用的文件。"""

    paths = asset_paths(job.checkpoint, user_id)
    job.checkpoint = None
    await db.flush()
    dropped = paths - await live_asset_paths(db, user_id)
    if dropped:
        await enqueue_asset_cleanup(db, user_id, dropped)
