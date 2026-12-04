"""移除造型关联的影像版本，保留历史交付所引用的版本身份。"""

from dataclasses import dataclass, field

from infrastructure.text import utc_now
from runtime.events.emit import emit_ws_event
from sqlalchemy import delete, func, or_, select, tuple_, update
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncSession

from features.assets.lifecycle import enqueue_asset_cleanup
from features.assets.service import referenced_asset_paths
from features.jobs.service import RETAINED_JOB_ASSET_ROLE, replace_job_assets
from features.life.queries import referenced_visual_versions

from .generation import cancel_stored_video_attempt, cancel_visual_job
from .import_jobs import ImportContext, sync_import_assets
from .import_operations import ImportOperation, import_operations
from .life import settle_visual_steps
from .models import (
    VisualImportJob,
    VisualItem,
    VisualJob,
    VisualPlayback,
    VisualPresentation,
    VisualVersion,
    VisualVersionAsset,
)
from .publication import visual_version_summary
from .repository import (
    cancel_pending_command,
    discard_job_draft,
    emit_playback_receipt,
    notify_visuals_updated,
    require_presentation_row,
    stage_composition,
    touch_presentation,
    visual_progress,
    visual_snapshot,
)
from .schemas import (
    ActorClipRef,
    ImportAnalysisResult,
    PresentedVisual,
    StageComposition,
    StageCompositionLayout,
    StagePresentation,
    VisualJobProgress,
    VisualPlayCommand,
)
from .wardrobe import change_outfit

_REMOVED = "关联造型已删除"
_ACTIVE = ("queued", "running", "paused", "unknown")


@dataclass
class OutfitVisualRemoval:
    jobs: list[tuple[int, VisualJobProgress | None]] = field(default_factory=list)
    imports: list[int] = field(default_factory=list)


def _remove_stage_versions(
    state: VisualPresentation, outfit_id: int, pairs: set[tuple[int, int]], version_ids: set[int]
) -> bool:
    changed = False
    if state.current_version_id in version_ids:
        state.current_visual_id = state.current_version_id = state.current_snapshot_json = None
        changed = True
    if state.loop_version_id in version_ids:
        state.loop_visual_id = state.loop_version_id = state.loop_snapshot_json = None
        changed = True
    local = state.local_snapshot_json
    if local and "scene" not in local:
        visual = PresentedVisual.model_validate(local)
        if (visual.id, visual.version) in pairs:
            state.local_snapshot_json = None
            changed = True
    for column in ("current_static_json", "pending_static_json"):
        if (raw := getattr(state, column)) is not None:
            static = StagePresentation.model_validate(raw)
            if static.outfit is not None and static.outfit.material_id == outfit_id:
                setattr(state, column, None)
                changed = True
    composition = stage_composition(state)
    if composition is None:
        return changed

    def removed(ref: ActorClipRef | None) -> bool:
        return ref is not None and (ref.visual_id, ref.version) in pairs

    if removed(composition.cinematic):
        stage = StageComposition(
            mode="layered",
            layout=StageCompositionLayout(),
            selection_source="base",
            scene_material=composition.scene_material,
            outfit_material=composition.outfit_material,
            identity_path=composition.identity_path,
            identity_hash=composition.identity_hash,
        )
        changed = True
    elif removed(composition.actor):
        stage = composition.model_copy(update={"actor": None, "media": None})
        changed = True
    else:
        stage = composition
    if stage.outfit_material is not None and stage.outfit_material.material_id == outfit_id:
        stage = stage.model_copy(update={"outfit_material": None, "actor": None, "media": None})
        changed = True
    if stage != composition:
        state.composition_json = stage.model_dump(mode="json")
    return changed


async def _cancel_jobs(
    db: AsyncSession, user_id: int, outfit_id: int, pairs: set[tuple[int, int]], version_ids: set[int]
) -> list[tuple[int, VisualJobProgress | None]]:
    source = VisualJob.snapshot_json["source"]
    dependencies = [
        VisualJob.outfit_id == outfit_id,
        source["outfit"]["material_id"].astext == str(outfit_id),
    ]
    if pairs:
        dependencies += [
            tuple_(VisualJob.target_visual_id, VisualJob.expected_version).in_(pairs),
            VisualJob.result_image_version_id.in_(version_ids),
            VisualJob.result_version_id.in_(version_ids),
            tuple_(source["opening_frame"]["visual_id"].astext, source["opening_frame"]["version"].astext).in_(
                {(str(visual_id), str(version)) for visual_id, version in pairs}
            ),
        ]
    jobs = await db.scalars(
        select(VisualJob)
        .where(VisualJob.user_id == user_id, VisualJob.state.in_(_ACTIVE), or_(*dependencies))
        .order_by(VisualJob.id)
        .with_for_update(of=VisualJob)
        .execution_options(discover_private_works=True)
    )
    cancelled = []
    for job in jobs:
        cancelled.append((job.id, visual_progress(job)))
        job.state, job.stage, job.error = "cancelled", "cancelled", _REMOVED
        job.cancel_requested = True
        job.not_before = None
        await discard_job_draft(db, user_id, job)
        await settle_visual_steps(db, user_id, job)
    return cancelled


async def _remove_versions(
    db: AsyncSession, user_id: int, state: VisualPresentation, versions: list[VisualVersion]
) -> set[str]:
    version_ids = {version.id for version in versions}
    item_ids = {version.visual_id for version in versions}
    items = await db.scalars(
        select(VisualItem)
        .where(VisualItem.user_id == user_id, VisualItem.id.in_(item_ids))
        .order_by(VisualItem.id)
        .with_for_update(of=VisualItem)
        .execution_options(discover_private_works=True, populate_existing=True)
    )
    bindings = VisualVersionAsset
    released = (
        delete(bindings)
        .where(
            bindings.user_id == user_id,
            bindings.version_id.in_(version_ids),
            or_(
                bindings.role.not_in(("media", "poster", "mask", "first_frame", "last_frame")),
                bindings.version_id.not_in(referenced_visual_versions(user_id)),
            ),
        )
        .returning(bindings.asset_id)
        .cte("released_outfit_visual_assets")
    )
    paths = await referenced_asset_paths(db, user_id, select(released.c.asset_id))
    for item in items:
        fallback = None
        if item.current_version_id in version_ids:
            fallback = await db.scalar(
                select(VisualVersion)
                .where(
                    VisualVersion.user_id == user_id,
                    VisualVersion.visual_id == item.id,
                    VisualVersion.removed_at.is_(None),
                    VisualVersion.id.not_in(version_ids),
                )
                .order_by(VisualVersion.number.desc())
                .limit(1)
                .execution_options(discover_private_works=True)
            )
            item.current_version = fallback
            if fallback is None:
                item.status = "removed"
            else:
                for key, value in visual_version_summary(
                    visual_snapshot(fallback), fallback.media_kind, fallback.description
                ).items():
                    setattr(item, key, value)
                item.title = item.custom_title or fallback.title or item.title
                item.media_kind = fallback.media_kind
                item.content_hash = fallback.content_hash
                item.image_deduplicated = fallback.media_kind != "image" or not await db.scalar(
                    select(
                        select(VisualItem.id)
                        .where(
                            VisualItem.user_id == user_id,
                            VisualItem.id != item.id,
                            VisualItem.status != "removed",
                            VisualItem.media_kind == "image",
                            VisualItem.content_hash == fallback.content_hash,
                            VisualItem.library_work_id.is_not_distinct_from(item.library_work_id),
                            VisualItem.image_deduplicated.is_(True),
                        )
                        .exists()
                    ).execution_options(discover_private_works=True)
                )
                item.outfit_id, item.scene_id, item.action_id = (
                    fallback.outfit_id,
                    fallback.scene_id,
                    fallback.action_id,
                )
            if state.default_visual_id == item.id:
                state.default_visual_id = None
            await db.flush()
    details = VisualJob.__table__
    for visual_column, version_column in (
        (details.c.result_visual_id, details.c.result_version_id),
        (details.c.result_image_id, details.c.result_image_version_id),
    ):
        await db.execute(
            update(details)
            .where(details.c.owner_id == user_id, version_column.in_(version_ids))
            .values({visual_column: None, version_column: None})
        )
    now = utc_now()
    for version in versions:
        version.removed_at = now
    await db.flush()
    return paths


def _unlink_import_outfit(
    context: ImportContext, result: ImportAnalysisResult | None, operations: list[ImportOperation], outfit_id: int
) -> bool:
    """撤销已删除的选择，并保留同一原件其它条目的整理结果。"""
    pending = context.pending_application
    pending_outfit = getattr(pending.snapshot.source, "outfit", None) if pending else None
    requested = {op.key for op in operations if op.material_id == outfit_id}
    affected = [
        component
        for component in (result.components if result else [])
        if component.observation.kind == "outfit"
        and (component.material_id == outfit_id or component.observation.key in requested)
    ]
    selected = [m for m in context.selected_materials if (m.kind, m.material_id) != ("outfit", outfit_id)]
    if (
        not affected
        and selected == context.selected_materials
        and not (pending_outfit and pending_outfit.material_id == outfit_id)
    ):
        return False
    context.execution_key = ""
    context.pending_application = None
    context.presentation_review = None
    context.selected_materials = selected
    for material in context.created_materials:
        if (material.kind, material.material_id) == ("outfit", outfit_id):
            material.state = "released"
    for component in affected:
        if component.material_id in (None, outfit_id):
            component.material_id, component.created, component.extraction_key = None, False, ""
            component.status, component.reason = "ambiguous", _REMOVED
            component.failure_code, component.failure_summary = None, ""
        component.revision += 1
        component.matches = [match for match in component.matches if match.material_id != outfit_id]
    keys = {component.observation.key for component in affected}
    operations[:] = [
        op for op in operations if op.key not in keys or (op.material_id is not None and op.material_id != outfit_id)
    ]
    for op in operations:
        if op.state == "running":
            op.state = "queued"
    if result is not None:
        result.presentation_verdict, result.blocking_reasons = None, []
    return True


async def _import_target(
    db: AsyncSession, item: VisualItem, job: VisualImportJob, *, replace_version: bool
) -> VisualVersion | None:
    current = item.current_version
    if item.status == "removed" or current is None:
        return None
    if visual_snapshot(current).source.image_upgrade is None:
        return current
    # 视频保留在库中，分析始终以同一作品的上传原图为目标。
    query = select(VisualVersion).where(
        VisualVersion.visual_id == item.id,
        VisualVersion.media_kind == "image",
        VisualVersion.removed_at.is_(None),
        VisualVersion.snapshot_json["source"]["original_path"].astext.is_not(None),
    )
    if not replace_version:
        query = query.where(VisualVersion.number == job.expected_version)
    return await db.scalar(
        query.order_by(VisualVersion.number.desc()).limit(1).execution_options(discover_private_works=True)
    )


async def _repair_imports(
    db: AsyncSession, user_id: int, outfit_id: int, pairs: set[tuple[int, int]], paths: set[str]
) -> list[int]:
    identifier = str(outfit_id)
    selected = func.jsonb_array_elements(VisualImportJob.context_json["selected_materials"], type_=JSONB).column_valued(
        "material"
    )
    component = func.jsonb_array_elements(VisualImportJob.result_json["components"], type_=JSONB).column_valued(
        "component"
    )
    operation = func.jsonb_array_elements(VisualImportJob.selections_json, type_=JSONB).column_valued("operation")
    dependencies = [
        VisualImportJob.context_json["pending_application"]["snapshot"]["source"]["outfit"]["material_id"].astext
        == identifier,
        select(1).where(selected["kind"].astext == "outfit", selected["material_id"].astext == identifier).exists(),
        select(1)
        .where(component["observation"]["kind"].astext == "outfit", component["material_id"].astext == identifier)
        .exists(),
        select(1).where(operation["material_id"].astext == identifier).exists(),
    ]
    if pairs:
        dependencies.append(tuple_(VisualImportJob.visual_id, VisualImportJob.expected_version).in_(pairs))
    rows = await db.execute(
        select(VisualImportJob, VisualItem)
        .join(VisualItem, VisualItem.id == VisualImportJob.visual_id)
        .where(VisualImportJob.user_id == user_id, or_(*dependencies))
        .order_by(VisualImportJob.id)
        .with_for_update(of=VisualImportJob)
        .execution_options(discover_private_works=True)
    )
    interrupted = []
    for job, item in rows.unique():
        context = ImportContext.model_validate(job.context_json)
        result = ImportAnalysisResult.model_validate(job.result_json) if job.result_json else None
        operations = import_operations(job.selections_json)
        replaced = (job.visual_id, job.expected_version) in pairs
        if not replaced and not _unlink_import_outfit(context, result, operations, outfit_id):
            continue
        interrupted.append(job.id)
        target = await _import_target(db, item, job, replace_version=replaced)
        original = visual_snapshot(target).source.original_path if target else None
        if not original:
            paths.update(await replace_job_assets(db, user_id, job.id, set(), RETAINED_JOB_ASSET_ROLE))
            await db.delete(job)
            continue
        job.expected_version = target.number
        if replaced or result is None:
            context = ImportContext(user_notes=context.user_notes, correction_notes=context.correction_notes)
            result, operations = None, []
        if result is None:
            job.state, job.stage = "cancelled", "cancelled"
        else:
            job.state = "paused"
            job.stage = "organize" if operations or result.materials_complete else "confirmation"
        job.error, job.cancel_requested, job.not_before = _REMOVED, result is None, None
        job.context_json = context.model_dump(mode="json", exclude_defaults=True)
        job.result_json = result.model_dump(mode="json") if result else None
        job.selections_json = [op.model_dump(mode="json") for op in operations]
        await sync_import_assets(db, user_id, job.id, context, result, original)
    return interrupted


async def remove_outfit_visual_versions(db: AsyncSession, user_id: int, outfit_id: int) -> OutfitVisualRemoval:
    """和造型删除共同提交，终止制作后再由调用方取消进程任务。"""
    state = await require_presentation_row(db, user_id, lock=True)
    source = VisualVersion.snapshot_json["source"]
    versions = list(
        await db.scalars(
            select(VisualVersion)
            .where(
                VisualVersion.user_id == user_id,
                VisualVersion.removed_at.is_(None),
                or_(VisualVersion.outfit_id == outfit_id, source["outfit"]["material_id"].astext == str(outfit_id)),
            )
            .execution_options(discover_private_works=True)
        )
    )
    version_ids = {version.id for version in versions}
    pairs = {(version.visual_id, version.number) for version in versions}
    jobs = await _cancel_jobs(db, user_id, outfit_id, pairs, version_ids)
    default_visual_id, revision = state.default_visual_id, state.state_revision
    paths = await _remove_versions(db, user_id, state, versions) if versions else set()
    imports = await _repair_imports(db, user_id, outfit_id, pairs, paths)
    if state.current_outfit_id == outfit_id:
        await change_outfit(db, state, None, excluded_outfit_id=outfit_id)
    stage_changed = _remove_stage_versions(state, outfit_id, pairs, version_ids)
    pending = VisualPlayCommand.model_validate(state.pending_command_json) if state.pending_command_json else None
    if (
        stage_changed
        or default_visual_id != state.default_visual_id
        or (pending is not None and (pending.visual_id, pending.visual_version) in pairs)
    ):
        await cancel_pending_command(db, state, reason=_REMOVED)
        if state.state_revision == revision:
            await touch_presentation(db, user_id)
        if state.pending_static_json is not None:
            state.pending_static_json = {**state.pending_static_json, "state_revision": state.state_revision}
        emit_ws_event(db, user_id=user_id, event_type="companion.life.presentation_requested", payload={"force": True})
    if versions:
        interrupted = await db.execute(
            update(VisualPlayback)
            .where(
                VisualPlayback.user_id == user_id,
                VisualPlayback.version_id.in_(version_ids),
                VisualPlayback.status.in_(("queued", "claimed", "started")),
            )
            .values(status="failed", error=_REMOVED, updated_at=utc_now())
            .returning(VisualPlayback.play_id, VisualPlayback.receipt_kind)
        )
        for play_id, receipt_kind in interrupted:
            emit_playback_receipt(db, user_id, play_id, "failed", receipt_kind)
    if paths:
        await enqueue_asset_cleanup(db, user_id, paths, expedite=True)
    if (versions or jobs or imports) and state.state_revision == revision:
        await notify_visuals_updated(db, user_id)
    await db.flush()
    return OutfitVisualRemoval(jobs=jobs, imports=imports)


async def stop_outfit_visual_jobs(user_id: int, removal: OutfitVisualRemoval) -> None:
    for job_id, progress in removal.jobs:
        cancel_visual_job(job_id)
        if progress is not None:
            await cancel_stored_video_attempt(user_id, job_id, progress)
