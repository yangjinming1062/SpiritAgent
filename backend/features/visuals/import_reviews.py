"""导入续审不整理、入库或应用关联；各素材槽位独立恢复。"""

from copy import deepcopy

from infrastructure.assets.asset_store import client_asset_url
from infrastructure.database import SESSION_LOCAL
from infrastructure.request_errors import RequestError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from features.appearance.identity import visual_identity_is_current
from features.media.chain import MediaCandidate
from features.media.character_images import ImageChainState
from features.media.manual_reviews import (
    ManualAction,
    approve_candidate,
    approve_image_chain,
    manual_candidate_id,
    manual_candidate_views,
    regenerate_image_chain,
)
from features.media.review_contracts import optional_quality_choice
from features.media.review_views import (
    MediaJobView,
    MediaManualRequest,
    MediaSlotView,
)

from .import_jobs import ImportContext, ImportWork, pause_for_import_input, sync_import_assets
from .import_operations import ImportOperation, import_operations, import_result_view
from .import_publication import update_pending_import_review
from .models import VisualImportJob
from .repository import notify_visuals_updated, visual_item, visual_snapshot
from .schemas import ImportAnalysisResult


async def import_review_view(user_id: int, job_id: int) -> MediaJobView:
    async with SESSION_LOCAL() as db:
        job = await db.scalar(
            select(VisualImportJob).where(VisualImportJob.id == job_id, VisualImportJob.user_id == user_id)
        )
        if job is None:
            raise RequestError(status_code=404, message="找不到导入任务")
        context = ImportContext.model_validate(job.context_json)
        report = context.presentation_review
        item = await visual_item(db, user_id, job.visual_id)
        result = ImportAnalysisResult.model_validate(job.result_json) if job.result_json else None
        if result is not None:
            result = import_result_view(result, context.image_chains, import_operations(job.selections_json), job.state)
        path = context.actor_asset.media_path if context.actor_asset else item.media_path
        slots = []
        # 原始上传已经是用户选定的影像，只有处理后的主体媒体需要人工采用。
        if context.actor_asset is not None:
            slots.append(
                MediaSlotView(
                    slot=0,
                    media_id=f"{job.id}:presentation",
                    label="Prepared media" if context.language == "en" else "处理后的影像",
                    status=job.stage,
                    review=report,
                    basis_id=report.evidence.basis_id if report and report.evidence else None,
                    can_review=job.stage == "review_pending" and context.has_optional_actor_candidate,
                    candidates=await manual_candidate_views(
                        [MediaCandidate(path=path, attempt=0, review=report)], media_type=item.media_kind
                    )
                    if result and context.has_optional_actor_candidate
                    else [],
                )
            )
        for index, component in enumerate(result.components if result else (), 1):
            chain = context.image_chains.get(component.observation.key)
            candidate = next(iter(chain.optional_candidates()), None) if chain else None
            report = candidate.review if candidate else context.manual_reviews.get(component.observation.key)
            evidence = report.evidence if report else candidate.evidence if candidate else None
            slots.append(
                MediaSlotView(
                    slot=index,
                    media_id=component.observation.key,
                    label=component.observation.name,
                    status=component.operation_state,
                    review=report,
                    basis_id=evidence.basis_id if evidence else None,
                    preview_url=client_asset_url(candidate.path) if candidate else None,
                    can_review=job.stage == "review_pending" and optional_quality_choice(report),
                    candidates=await manual_candidate_views(
                        chain.candidates
                        if chain
                        else [MediaCandidate(path=component.preview_path, attempt=0, review=report)]
                        if component.preview_path
                        else []
                    ),
                    can_regenerate=job.stage == "review_pending"
                    and (bool(chain and chain.optional_candidates()) or optional_quality_choice(report))
                    and component.operation_state in {"paused", "failed"}
                    and component.observation.kind != "action",
                )
            )
        return MediaJobView(
            id=job.id,
            kind=job.kind,
            state=job.state,
            stage=job.stage,
            revision=job.revision,
            slots=slots,
            required_slots=len(slots),
            ready_slots=sum(slot.review is not None and slot.review.verdict == "pass" for slot in slots),
            complete=job.state == "succeeded",
        )


async def manually_review_import(
    db: AsyncSession, user_id: int, job_id: int, request: MediaManualRequest
) -> ManualAction:
    job = await db.get(VisualImportJob, job_id)
    if job.stage != "review_pending":
        raise RequestError(status_code=409, message="此次整理没有可选媒体候选")
    original_context = deepcopy(job.context_json)
    context = ImportContext.model_validate(job.context_json)
    result = ImportAnalysisResult.model_validate(job.result_json) if job.result_json else None
    item = await visual_item(db, user_id, job.visual_id)
    snapshot = visual_snapshot(item)
    presentation_slot = context.actor_asset is not None
    component_slot_start = 1
    if (
        result is None
        or request.slot < 0
        or request.slot > len(result.components)
        or (request.slot == 0 and not presentation_slot)
    ):
        if not presentation_slot and request.slot == 0:
            raise RequestError(status_code=409, message="上传原件已经收藏，不需要采用候选")
        raise RequestError(status_code=409, message="原分析条目已变化，请刷新")
    if context.identity and not await visual_identity_is_current(db, user_id, context.identity):
        raise RequestError(status_code=409, message="原任务身份已失效，请另建分析或制作请求")
    if presentation_slot and request.slot == 0:
        if request.action != "approve":
            raise RequestError(status_code=409, message="导入原件已经收藏，请通过原分析入口重新分析")
        selected = MediaCandidate(
            path=context.actor_asset.media_path if context.actor_asset else item.media_path,
            attempt=0,
            review=context.presentation_review,
        )
        if manual_candidate_id(selected) != request.candidate_id:
            raise RequestError(status_code=409, message="所选候选已变化，请刷新")
        await approve_candidate(
            user_id,
            selected,
            ("goal", "quality") if result.understanding.asset_kind == "scene" else ("identity", "goal", "quality"),
            request,
            db=db,
        )
        context.presentation_review = selected.review
        work = ImportWork(
            id=job_id,
            user_id=user_id,
            visual_id=item.id,
            expected_version=job.expected_version,
            context=context,
            result=result,
            snapshot=snapshot,
            media_kind=item.media_kind,
            media_path=snapshot.source.original_path or item.media_path,
            duration_ms=item.duration_ms,
        )
        update_pending_import_review(work)
        job.context_json, job.result_json = context.model_dump(mode="json"), result.model_dump(mode="json")
        await sync_import_assets(db, user_id, job_id, context, result, work.media_path)
        if context.pending_application is None:
            job.state, job.stage, job.error = "queued", "organize", None
        else:
            pause_for_import_input(job, work)
        await notify_visuals_updated(db, user_id)
        return ManualAction(
            restart_job_id=job_id if not context.pending_application else None,
            audit_context={"context_json": original_context},
            result_snapshot={"context_json": context.model_dump(mode="json")},
        )
    component = result.components[request.slot - component_slot_start]
    if component.settled or component.observation.kind == "action":
        raise RequestError(status_code=409, message="这条素材已经完成或不属于图片候选")
    key = component.observation.key
    chain = context.image_chains.get(key)
    component_review = context.manual_reviews.get(key)
    if not ((chain and chain.optional_candidates()) or optional_quality_choice(component_review)):
        raise RequestError(status_code=409, message="该素材没有可选候选")
    if request.action == "approve":
        if chain:
            selected = await approve_image_chain(
                user_id,
                chain,
                request.model_copy(update={"slot": 0}),
                db=db,
                required=("goal", "quality")
                if component.observation.kind == "scene"
                else ("identity", "goal", "quality"),
            )
        else:
            selected = MediaCandidate(
                path=component.preview_path or "", attempt=0, review=context.manual_reviews.get(key)
            )
            if manual_candidate_id(selected) != request.candidate_id:
                raise RequestError(status_code=409, message="所选候选已变化，请刷新")
            await approve_candidate(
                user_id,
                selected,
                ("goal", "quality") if component.observation.kind == "scene" else ("identity", "goal", "quality"),
                request,
                db=db,
            )
        component.preview_path, component.candidate_verdict = selected.path, "pass"
        context.manual_reviews[key] = selected.review
        component.reason = "用户人工放行"
    else:
        context.image_chains[key] = (
            await regenerate_image_chain(user_id, chain) if chain and chain.inputs else ImageChainState()
        )
        context.manual_reviews.pop(key, None)
        component.preview_path, component.candidate_verdict, component.creation_method = None, None, "generated"
    operations = import_operations(job.selections_json)
    previous = next((entry for entry in operations if entry.key == key), None)
    operation = (
        previous.model_copy(update={"state": "queued", "command": "retry"})
        if previous and request.action == "approve"
        else ImportOperation(key=key, command="retry", notes=component.notes)
    )
    job.selections_json = [entry.model_dump(mode="json") for entry in operations if entry.key != key] + [
        operation.model_dump(mode="json")
    ]
    component.revision += 1
    context.pending_application, context.presentation_review = None, None
    job.context_json, job.result_json = context.model_dump(mode="json"), result.model_dump(mode="json")
    await sync_import_assets(db, user_id, job_id, context, result, snapshot.source.original_path or item.media_path)
    job.state, job.stage, job.error = "queued", "organize", None
    await notify_visuals_updated(db, user_id)
    return ManualAction(
        restart_job_id=job_id,
        audit_context={"context_json": original_context},
        result_snapshot={"context_json": context.model_dump(mode="json")},
    )
