"""采纳原件分析结果并在同一事务结算分析任务。"""

from typing import Literal

from infrastructure.database import SESSION_LOCAL
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from features.media.review_contracts import review_dimension_passes, review_passes, visual_reference_basis

from .import_jobs import (
    ImportCatalogCandidate,
    ImportContext,
    ImportWork,
    PendingImportApplication,
    import_job_view,
    pause_for_import_input,
    sync_import_assets,
)
from .import_operations import import_operations
from .models import VisualImportJob
from .publication import publish_import_revision
from .repository import VisualStateError, notify_visuals_updated, require_presentation_row, visual_import_source
from .schemas import (
    ActorClipSource,
    AnalyzingVisualSource,
    CinematicSource,
    ImportAnalysisResult,
    ImportAnalysisView,
    ImportPlaybackBlock,
    SceneMediaSource,
    VisualAsset,
)


def import_playback_blocks(
    work: ImportWork, selected: list[ImportCatalogCandidate], verdict: str, reason: str
) -> list[ImportPlaybackBlock]:
    if work.result is None:
        raise VisualStateError("上传分析结果缺失")
    understanding = work.result.understanding
    final_review = work.context.presentation_review
    blocks: list[ImportPlaybackBlock] = []
    if not work.result.materials_complete:
        blocks.append(ImportPlaybackBlock(code="materials_incomplete", reason="素材整理尚未完成"))
    if work.context.animated_image:
        blocks.append(ImportPlaybackBlock(code="animated", reason="动图原件可预览，暂不支持自动播放"))
    scenes = {entry.material_id for entry in selected if entry.scene is not None}
    outfits = {entry.material_id for entry in selected if entry.outfit is not None}
    actions = {entry.material_id: entry.action for entry in selected if entry.action is not None}
    if understanding.asset_kind in {"scene", "cinematic"} and len(scenes) != 1:
        blocks.append(ImportPlaybackBlock(code="scene", reason="需要确认与整段影像相符的环境"))
    if understanding.asset_kind == "scene":
        if not review_dimension_passes(final_review, "goal") and understanding.identity_match != "absent":
            blocks.append(ImportPlaybackBlock(code="identity", reason=understanding.identity_reason))
    else:
        if work.context.identity is None or not review_dimension_passes(final_review, "identity"):
            blocks.append(
                ImportPlaybackBlock(
                    code="identity",
                    reason=final_review.identity.reason
                    if final_review and final_review.identity
                    else understanding.identity_reason,
                )
            )
        if len(outfits) != 1:
            blocks.append(ImportPlaybackBlock(code="outfit", reason="需要确认与影像相符的着装"))
        if len(actions) != 1:
            blocks.append(ImportPlaybackBlock(code="action", reason="需要确认整段影像的动作或持续姿态"))
    semantics = understanding.media_semantics
    if (understanding.asset_kind != "scene" or work.media_kind == "video") and (
        semantics is None or not semantics.auto_selectable
    ):
        blocks.append(ImportPlaybackBlock(code="semantics", reason="影像的整体含义或适用情境尚不明确"))
    if work.media_kind == "video":
        action = next(iter(actions.values())) if len(actions) == 1 else None
        if (understanding.asset_kind == "scene" and understanding.clip_kind != "loop") or (
            understanding.asset_kind != "scene" and (action is None or understanding.clip_kind != action.clip_kind)
        ):
            blocks.append(ImportPlaybackBlock(code="timing", reason="视频时序尚不符合对应动作的播放方式"))
    if verdict != "pass" and not any(entry.code == "materials_incomplete" for entry in blocks):
        blocks.append(ImportPlaybackBlock(code="review", reason=reason))
    return blocks


def update_pending_import_review(work: ImportWork) -> None:
    report, pending = work.context.presentation_review, work.context.pending_application
    if report is None or pending is None or work.result is None:
        return
    selected = [
        candidate
        for candidate in work.context.selected_materials
        if any(
            entry.material_id == candidate.material_id
            and entry.observation.kind == candidate.kind
            and entry.status in {"created", "reused"}
            for entry in work.result.components
        )
    ]
    reason = "；".join(getattr(report, name).reason for name in report.required if getattr(report, name)) or (
        "用户人工放行" if report.human_approval else "检查尚未完成"
    )
    work.result.presentation_verdict = report.verdict
    work.result.blocking_reasons = import_playback_blocks(work, selected, report.verdict, reason)
    source = pending.snapshot.source
    report.reference_basis = visual_reference_basis(source.model_dump(mode="json"))
    pending.snapshot.review_result = report
    source.presentation_approved = report.verdict == "pass" and not work.result.blocking_reasons


async def _publish_pending_import(
    db: AsyncSession,
    job: VisualImportJob,
    context: ImportContext,
    pending: PendingImportApplication,
) -> None:
    """采纳整理结果并交接引用，已升级的图片继续作为制作素材。"""
    user_id, visual_id = job.user_id, job.visual_id
    entry = await visual_import_source(db, job)
    source = pending.snapshot.source
    if source.original_path != entry.original_path or source.original_content_hash != job.original_hash:
        raise VisualStateError("上传原件已变化，请重新分析")
    if job.source_snapshot_json is not None:
        if pending.asset.media_kind != "image":
            raise VisualStateError("上传原图已变化，请重新分析")
        job.source_snapshot_json = pending.snapshot.model_dump(mode="json")
    else:
        await publish_import_revision(
            db,
            user_id,
            visual_id,
            pending.expected_version,
            asset=pending.asset,
            snapshot=pending.snapshot,
        )
    job.state, job.stage, job.error = "succeeded", "complete", None
    context = context.model_copy(
        update={"pending_application": None, "selected_materials": [], "actor_asset": None, "presentation_review": None}
    )
    job.context_json = context.model_dump(mode="json")
    result = ImportAnalysisResult.model_validate(job.result_json) if job.result_json else None
    await sync_import_assets(db, user_id, job.id, context, result, entry.original_path)


async def complete_import_analysis(
    work: ImportWork, selected: list[ImportCatalogCandidate], verdict: Literal["pass", "review", "fail"], reason: str
) -> bool:
    if (
        work.result is None
        or work.snapshot.source.original_path is None
        or work.snapshot.source.original_content_hash is None
    ):
        raise VisualStateError("上传分析结果缺失")
    understanding = work.result.understanding
    outfits = {entry.material_id: entry.outfit for entry in selected if entry.outfit is not None}
    scenes = {entry.material_id: entry.scene for entry in selected if entry.scene is not None}
    outfit = next(iter(outfits.values())) if len(outfits) == 1 else None
    scene = next(iter(scenes.values())) if len(scenes) == 1 else None
    actions = [entry.action for entry in selected if entry.action is not None]
    action = actions[0] if len({entry.action_id for entry in actions}) == 1 else None
    work.result.presentation_verdict = verdict
    work.result.blocking_reasons = import_playback_blocks(work, selected, verdict, reason)
    required = ("goal", "quality") if understanding.asset_kind == "scene" else ("identity", "goal", "quality")
    media_passed = review_passes(work.context.presentation_review, required)
    original = work.snapshot.source
    metadata = original.model_dump(
        include={
            "original_filename",
            "original_path",
            "original_content_hash",
            "original_width",
            "original_height",
            "original_duration_ms",
        }
    )
    common = {
        **metadata,
        "analysis_job_id": work.id,
        "presentation_approved": media_passed and not work.result.blocking_reasons,
        "identity_reason": understanding.identity_reason,
    }
    identity_reference_role = getattr(original, "identity_reference_role", "fullbody")
    if understanding.asset_kind == "scene" and scene is not None:
        source = SceneMediaSource(scene=scene, **common)
    elif (
        understanding.asset_kind == "actor"
        and work.context.identity is not None
        and work.context.identity_path
        and work.context.identity_hash
        and work.context.portrait_path
        and work.context.portrait_hash
        and outfit is not None
        and action is not None
    ):
        source = ActorClipSource(
            identity=work.context.identity,
            identity_path=work.context.identity_path,
            identity_hash=work.context.identity_hash,
            portrait_path=work.context.portrait_path,
            portrait_hash=work.context.portrait_hash,
            identity_reference_role=identity_reference_role,
            outfit=outfit,
            action=action,
            media_semantics=understanding.media_semantics,
            **common,
        )
    elif (
        understanding.asset_kind == "cinematic"
        and work.context.identity is not None
        and work.context.identity_path
        and work.context.identity_hash
        and work.context.portrait_path
        and work.context.portrait_hash
        and outfit is not None
        and scene is not None
        and action is not None
    ):
        source = CinematicSource(
            identity=work.context.identity,
            identity_path=work.context.identity_path,
            identity_hash=work.context.identity_hash,
            portrait_path=work.context.portrait_path,
            portrait_hash=work.context.portrait_hash,
            identity_reference_role=identity_reference_role,
            outfit=outfit,
            scene=scene,
            action=action,
            media_semantics=understanding.media_semantics,
            **common,
        )
    else:
        # 保留分析态，允许用户继续补充关联；仍然是同一份影像成品。
        source = AnalyzingVisualSource(
            **common,
            asset_kind=understanding.asset_kind,
            identity=work.context.identity,
            identity_path=work.context.identity_path,
            identity_hash=work.context.identity_hash,
            portrait_path=work.context.portrait_path,
            portrait_hash=work.context.portrait_hash,
            identity_reference_role=identity_reference_role,
            outfit=outfit,
            scene=scene,
            action=action,
            media_semantics=understanding.media_semantics,
            clip_kind=understanding.clip_kind,
        )
    async with SESSION_LOCAL() as db:
        await require_presentation_row(db, work.user_id, lock=True)
        job = await db.scalar(
            select(VisualImportJob)
            .where(VisualImportJob.id == work.id, VisualImportJob.user_id == work.user_id)
            .with_for_update()
        )
        if job is None or job.state != "running" or job.context_json.get("execution_key") != work.context.execution_key:
            raise VisualStateError("分析任务已取消或更新")
        if any(entry.state in {"queued", "running"} for entry in import_operations(job.selections_json)):
            return False
        item = await visual_import_source(db, job, lock=True)
        source.analysis_revision = job.revision
        if work.context.animated_image:
            source.original_duration_ms = work.duration_ms
        if work.context.presentation_review is not None:
            work.context.presentation_review.reference_basis = visual_reference_basis(source.model_dump(mode="json"))
        snapshot = work.snapshot.model_copy(
            update={"source": source, "review_reason": reason, "review_result": work.context.presentation_review}
        )
        asset = VisualAsset(
            media_kind=item.media_kind,
            media_path=item.media_path,
            poster_path=item.poster_path or "",
            width=item.width,
            height=item.height,
            duration_ms=item.duration_ms,
            catalog_title=understanding.title,
            visual_description=understanding.description,
        )
        if work.context.animated_image:
            asset.duration_ms = work.duration_ms
        if understanding.asset_kind == "actor":
            if work.context.actor_asset is None:
                raise VisualStateError("透明主体视频尚未完成文件和合成数据检查")
            asset = work.context.actor_asset.model_copy(
                update={
                    "catalog_title": understanding.title,
                    "visual_description": understanding.description,
                }
            )
        pending = PendingImportApplication(
            asset=asset,
            snapshot=snapshot,
            expected_version=work.expected_version,
        )
        work.context.pending_application = pending
        job.context_json = work.context.model_dump(mode="json")
        job.result_json = work.result.model_dump(mode="json")
        await sync_import_assets(db, work.user_id, job.id, work.context, work.result, work.media_path)
        # 用户上传原件通过基础校验后即可收藏。呈现审核可以取消自动演出资格，
        # 但不能把原件变成候选；素材歧义以及生成或处理后的候选仍走各自确认流程。
        if (
            work.context.actor_asset is not None
            and not media_passed
            and not work.context.has_optional_actor_candidate
            and work.result.materials_complete
            and source.kind != "analysis"
        ):
            work.context.pending_application = None
            job.context_json = work.context.model_dump(mode="json")
            job.state, job.stage, job.error = "failed", "failed", reason
            await notify_visuals_updated(db, work.user_id)
            await db.commit()
            return True
        auto_publish = (
            work.result.materials_complete
            and source.kind != "analysis"
            and (work.context.actor_asset is None or media_passed)
        )
        if auto_publish:
            await _publish_pending_import(db, job, work.context, pending)
        else:
            pause_for_import_input(job, work)
        await notify_visuals_updated(db, work.user_id)
        await db.commit()
        return True


async def apply_import_result(user_id: int, visual_id: int, expected_revision: int | None) -> ImportAnalysisView:
    async with SESSION_LOCAL() as db:
        await require_presentation_row(db, user_id, lock=True)
        job = await db.scalar(
            select(VisualImportJob)
            .where(VisualImportJob.user_id == user_id, VisualImportJob.visual_id == visual_id)
            .with_for_update()
        )
        if job is None or expected_revision is None or job.revision != expected_revision:
            raise VisualStateError("分析结果已更新，请刷新后重试")
        context = ImportContext.model_validate(job.context_json)
        pending = context.pending_application
        if pending is None or job.stage != "confirmation":
            raise VisualStateError("分析结果尚不能应用")
        if job.selections_json:
            raise VisualStateError("素材操作尚未完成")
        if context.actor_asset is not None and not review_passes(
            context.presentation_review, ("identity", "goal", "quality")
        ):
            raise VisualStateError("处理后的主体媒体尚未通过检查")
        await _publish_pending_import(db, job, context, pending)
        await notify_visuals_updated(db, user_id)
        await db.commit()
        return import_job_view(job)
