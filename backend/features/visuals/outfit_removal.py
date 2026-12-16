"""删除造型时收敛关联的成品、工作项和舞台。"""

from dataclasses import dataclass, field

from infrastructure.models import id_in, id_value_pairs
from runtime.events.emit import emit_ws_event
from sqlalchemy import Text, func, or_, select, tuple_
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncSession

from features.assets.lifecycle import enqueue_asset_cleanup
from features.jobs.execution import cancel_job_work
from features.jobs.service import RETAINED_JOB_ASSET_ROLE, replace_job_assets

from .generation import cancel_stored_video_attempt, cancel_visual_job
from .import_jobs import ImportContext, sync_import_assets
from .import_operations import ImportOperation, import_operations
from .life import settle_visual_steps
from .models import VisualImportJob, VisualItem, VisualJob, VisualPresentation, VisualVersion
from .repository import (
    cancel_pending_command,
    discard_job_draft,
    notify_visuals_updated,
    require_presentation_row,
    retire_visual_versions,
    stage_composition,
    touch_presentation,
    visual_progress,
    visual_snapshot,
)
from .schemas import (
    ImportAnalysisResult,
    StagePresentation,
    VisualJobProgress,
)
from .wardrobe import change_outfit, outfit_reference
from .work import VISUAL_WORK_KIND

_REMOVED = "关联造型已删除"
_ACTIVE = ("queued", "running", "paused", "unknown")


@dataclass
class OutfitVisualRemoval:
    jobs: list[tuple[int, VisualJobProgress | None]] = field(default_factory=list)
    imports: list[int] = field(default_factory=list)


def _remove_stage_outfit(state: VisualPresentation, outfit_id: int) -> bool:
    changed = False
    for column in ("current_static_json", "pending_static_json"):
        if (raw := getattr(state, column)) is not None:
            static = StagePresentation.model_validate(raw)
            if static.outfit is not None and static.outfit.material_id == outfit_id:
                setattr(state, column, None)
                changed = True
    if (
        (stage := stage_composition(state))
        and stage.outfit_material is not None
        and stage.outfit_material.material_id == outfit_id
    ):
        state.composition_json = stage.model_copy(
            update={"outfit_material": None, "actor": None, "media": None}
        ).model_dump(mode="json")
        changed = True
    return changed


async def _cancel_jobs(
    db: AsyncSession, user_id: int, outfit_id: int, pairs: set[tuple[int, int]]
) -> list[tuple[int, VisualJobProgress | None]]:
    source = VisualJob.snapshot_json["source"]
    dependencies = [
        VisualJob.outfit_id == outfit_id,
        source["outfit"]["material_id"].astext == str(outfit_id),
    ]
    if pairs:
        keys = id_value_pairs(pairs)
        dependencies += [
            tuple_(VisualJob.target_visual_id, VisualJob.expected_version).in_(select(keys.c.id, keys.c.value)),
            tuple_(source["opening_frame"]["visual_id"].astext, source["opening_frame"]["version"].astext).in_(
                select(keys.c.id.cast(Text), keys.c.value.cast(Text))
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
    await cancel_job_work(db, kind=VISUAL_WORK_KIND, user_id=user_id, job_ids=[job_id for job_id, _ in cancelled])
    return cancelled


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


async def _repair_imports(db: AsyncSession, user_id: int, outfit_id: int, removed_visuals: set[int]) -> list[int]:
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
    if removed_visuals:
        dependencies.append(id_in(VisualImportJob.visual_id, removed_visuals))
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
        if item.status == "removed" or item.current_version is None:
            paths = await replace_job_assets(db, user_id, job.id, (), RETAINED_JOB_ASSET_ROLE)
            await enqueue_asset_cleanup(db, user_id, paths, expedite=True)
            interrupted.append(job.id)
            await db.delete(job)
            continue
        context = ImportContext.model_validate(job.context_json)
        result = ImportAnalysisResult.model_validate(job.result_json) if job.result_json else None
        operations = import_operations(job.selections_json)
        if not _unlink_import_outfit(context, result, operations, outfit_id):
            continue
        interrupted.append(job.id)
        original = visual_snapshot(item).source.original_path
        if not original:
            continue
        if result is None:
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
    rows = (
        await db.execute(
            select(VisualItem, VisualVersion)
            .join(VisualVersion, VisualVersion.id == VisualItem.current_version_id)
            .where(
                VisualItem.user_id == user_id,
                or_(VisualVersion.outfit_id == outfit_id, source["outfit"]["material_id"].astext == str(outfit_id)),
            )
            .order_by(VisualItem.id)
            .with_for_update(of=VisualItem)
            .execution_options(discover_private_works=True, populate_existing=True)
        )
    ).all()
    versions = [version for _, version in rows]
    pairs = {(version.visual_id, version.number) for version in versions}
    jobs = await _cancel_jobs(db, user_id, outfit_id, pairs)
    removed_visuals = {item.id for item, _ in rows}
    revision = state.state_revision
    removed_wallpaper = state.default_visual_id in removed_visuals
    if removed_wallpaper:
        state.default_visual_id = None
    for item, _ in rows:
        item.current_version = None
        item.status = "removed"
    stage_changed = await retire_visual_versions(db, state, versions, reason=_REMOVED)
    imports = await _repair_imports(db, user_id, outfit_id, removed_visuals)
    if state.current_outfit_id == outfit_id:
        original = await outfit_reference(db, user_id, state.routine_return_outfit_id)
        await change_outfit(db, state, original.material_id if original else None, excluded_outfit_id=outfit_id)
    stage_outfit_removed = _remove_stage_outfit(state, outfit_id)
    if stage_changed or stage_outfit_removed or removed_wallpaper:
        if stage_outfit_removed:
            await cancel_pending_command(db, state, reason=_REMOVED)
        if state.state_revision == revision and state.pending_command_json is None:
            await touch_presentation(db, user_id)
        if state.pending_static_json is not None:
            state.pending_static_json = {**state.pending_static_json, "state_revision": state.state_revision}
        emit_ws_event(db, user_id=user_id, event_type="companion.life.presentation_requested", payload={"force": True})
    if (versions or jobs or imports) and state.state_revision == revision:
        await notify_visuals_updated(db, user_id)
    await db.flush()
    return OutfitVisualRemoval(jobs=jobs, imports=imports)


async def stop_outfit_visual_jobs(user_id: int, removal: OutfitVisualRemoval) -> None:
    for job_id, progress in removal.jobs:
        await cancel_visual_job(user_id, job_id)
        if progress is not None:
            await cancel_stored_video_attempt(user_id, job_id, progress)
