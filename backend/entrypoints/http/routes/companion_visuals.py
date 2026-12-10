"""影像库：成品浏览、预览、重做与制作工作项的 REST 端点。"""

from typing import Annotated, Literal

from fastapi import Body, Path, Query, Request
from features.visuals import queries as _visual_queries
from features.visuals import use_cases as _visuals
from features.visuals.imports import import_visual
from features.visuals.repository import VisualError
from features.visuals.schemas import (
    ActionMediaListResponse,
    ImportAnalysisRequest,
    ImportAnalysisView,
    LocalVisualReceipt,
    StageReceipt,
    VisualClaimRequest,
    VisualClaimResponse,
    VisualCreateRequest,
    VisualCreationOptions,
    VisualDetailView,
    VisualImageUpgradeRequest,
    VisualInterpretation,
    VisualInterpretRequest,
    VisualJobCommandRequest,
    VisualJobListResponse,
    VisualJobView,
    VisualListResponse,
    VisualMediaKind,
    VisualPlanDraft,
    VisualPlayCommand,
    VisualPreferencesRequest,
    VisualPresentationMarkers,
    VisualPresentationResponse,
    VisualReceiptRequest,
    VisualReceiptResponse,
    VisualReferenceUpload,
    VisualRegenerateRequest,
)
from features.visuals.service import VisualRequestConflictError
from features.visuals.service import delete_visual as delete_visual_item
from features.visuals.static_presentation import record_static_receipt
from features.visuals.studio_reference import VisualReferenceMissing, reference_video_providers, upload_studio_reference
from infrastructure.api_ids import ResourceId
from infrastructure.config import SETTINGS
from infrastructure.constants import POSTGRES_INT8_MAX
from infrastructure.http_contracts import operation_policy
from infrastructure.request_errors import RequestError
from workflows.visual_imports import control_import_analysis, schedule_import_analysis
from workflows.visuals_companion import VisualDraftError, create_visual_from_draft, interpret_visual_reference

from entrypoints.http.auth import CurrentUser
from entrypoints.http.rate_limit import limit_account_operation
from entrypoints.http.routing import get_router

router = get_router(prefix="/api/companion/visuals", tag="companion-visuals", remote=True)


@router.get("", response_model=VisualListResponse)
async def list_visuals(
    user: CurrentUser,
    query: Annotated[str | None, Query(max_length=200)] = None,
    media_kind: Annotated[Literal["image", "video"] | None, Query()] = None,
    source: Annotated[str | None, Query(max_length=200)] = None,
    section: Annotated[Literal["complete", "sprite"] | None, Query()] = None,
    cursor: Annotated[ResourceId | None, Query()] = None,
    include_total: bool = False,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> VisualListResponse:
    return await _visual_queries.list_visuals(
        user_id=user.id,
        query=query,
        media_kind=media_kind,
        source=source,
        section=section,
        cursor=cursor,
        include_total=include_total,
        limit=limit,
    )


@router.get("/jobs", response_model=VisualJobListResponse)
async def list_visual_jobs(
    user: CurrentUser,
    section: Annotated[Literal["complete", "sprite"] | None, Query()] = None,
    cursor: Annotated[ResourceId | None, Query()] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> VisualJobListResponse:
    return await _visual_queries.list_jobs(
        user_id=user.id, section=section, cursor=cursor, limit=limit, include_system_history=False
    )


@router.get("/jobs/{job_id}", response_model=VisualJobView)
async def get_visual_job(
    job_id: Annotated[ResourceId, Path(gt=0, le=POSTGRES_INT8_MAX)], user: CurrentUser
) -> VisualJobView:
    return await _visual_queries.visual_job_detail(user_id=user.id, job_id=job_id)


@router.get("/by-action/{action_id}", response_model=ActionMediaListResponse)
async def list_action_media(
    action_id: Annotated[ResourceId, Path(gt=0, le=POSTGRES_INT8_MAX)],
    user: CurrentUser,
    cursor: Annotated[ResourceId | None, Query()] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 30,
) -> ActionMediaListResponse:
    """动作详情的媒体实现清单：该动作已制作的可播成品。"""

    return await _visual_queries.action_media_implementations(
        user_id=user.id, action_id=action_id, cursor=cursor, limit=limit
    )


@router.get("/presentation", response_model=VisualPresentationResponse)
async def get_presentation(user: CurrentUser) -> VisualPresentationResponse:
    return await _visuals.presentation_state(user_id=user.id)


@router.get("/presentation/markers", response_model=VisualPresentationMarkers)
async def get_presentation_markers(user: CurrentUser) -> VisualPresentationMarkers:
    return await _visual_queries.presentation_markers(user_id=user.id)


@router.post(
    "/presentation/local-receipt",
    response_model=VisualReceiptResponse,
    openapi_extra=operation_policy(identities=("desktop",)),
)
async def local_receipt(user: CurrentUser, body: LocalVisualReceipt) -> VisualReceiptResponse:
    return await _visuals.local_receipt(user.id, body)


@router.post(
    "/presentation/static-receipt",
    response_model=VisualReceiptResponse,
    openapi_extra=operation_policy(identities=("desktop",)),
)
async def static_receipt(user: CurrentUser, body: StageReceipt) -> VisualReceiptResponse:
    await record_static_receipt(user.id, body)
    return VisualReceiptResponse(ok=True)


@router.put("/presentation", response_model=VisualPresentationResponse)
async def put_presentation(user: CurrentUser, body: VisualPreferencesRequest) -> VisualPresentationResponse:
    return await _visuals.update_preferences(user_id=user.id, body=body)


@router.post(
    "/{visual_id}/play", response_model=VisualPlayCommand, openapi_extra=operation_policy(identities=("desktop",))
)
async def play_visual(
    visual_id: ResourceId,
    user: CurrentUser,
    version: Annotated[int, Query(gt=0, le=2**31 - 1)],
    origin: Annotated[Literal["user", "life"], Query()] = "user",
    life_revision: Annotated[int | None, Query(ge=0)] = None,
    play_once: Annotated[bool, Query()] = False,
) -> VisualPlayCommand:
    """客户端导演请求播放已有成品；受理即派发待播指令，实际呈现以回执为准。

    `origin` 区分选择来源：user=用户/伙伴点播，life=生活导演按当前舞台意图选择。
    life 请求必须携带选择时的 `life_revision`，受理时核对意图仍有效；播放账本
    与持续画面来源以 origin 为准。
    """

    return await _visuals.play_visual(
        user_id=user.id,
        visual_id=visual_id,
        version=version,
        origin=origin,
        life_revision=life_revision,
        play_once=play_once,
    )


@router.post(
    "/presentation/restore",
    response_model=VisualPlayCommand | None,
    openapi_extra=operation_policy(identities=("desktop",)),
)
async def restore_presentation(user: CurrentUser) -> VisualPlayCommand | None:
    return await _visuals.restore_presentation(user_id=user.id)


@router.post("/interpret", response_model=VisualInterpretation, openapi_extra=operation_policy(wait_for_model=True))
async def interpret_visual(user: CurrentUser, body: VisualInterpretRequest) -> VisualInterpretation:
    """按描述与参考素材整理制作计划。"""

    try:
        return await interpret_visual_reference(
            user.id, body.description, body.intent, body.scene_id, body.day_phase, reference_id=body.reference_id
        )
    except VisualReferenceMissing as exc:
        raise RequestError(status_code=409, code="reference_missing", message=str(exc)) from exc
    except (ValueError, VisualError) as exc:
        raise RequestError(status_code=409, message=str(exc)) from exc


@router.get("/creation-options", response_model=VisualCreationOptions)
async def visual_creation_options(user: CurrentUser) -> VisualCreationOptions:
    return VisualCreationOptions(reference_video=bool(await reference_video_providers(user.id)))


@router.post("/references", response_model=VisualReferenceUpload, openapi_extra=operation_policy(upload="video"))
async def upload_visual_reference(
    request: Request,
    user: CurrentUser,
    data: Annotated[bytes, Body(media_type="application/octet-stream")],
    media_kind: VisualMediaKind,
) -> VisualReferenceUpload:
    limit_account_operation(request, user.id, SETTINGS.media_video_rate_limit_per_minute)
    try:
        return await upload_studio_reference(user.id, data, media_kind)
    except VisualError as exc:
        raise RequestError(status_code=400, message=str(exc)) from exc


@router.post("", response_model=VisualJobView, status_code=202)
async def create_visual(user: CurrentUser, body: VisualCreateRequest) -> VisualJobView:
    """统一创建入口：重放请求优先找回原任务，未受理的新请求复核素材后按类型分派。"""

    try:
        draft = VisualPlanDraft.model_validate(body.draft)
        return await create_visual_from_draft(user.id, body.request_id, draft)
    except VisualDraftError as exc:
        raise RequestError(status_code=409, code=exc.code, message=str(exc)) from exc
    except VisualReferenceMissing as exc:
        raise RequestError(status_code=409, code="reference_missing", message=str(exc)) from exc
    except VisualRequestConflictError as exc:
        raise RequestError(status_code=409, code="request_conflict", message=str(exc)) from exc
    except (ValueError, VisualError) as exc:
        raise RequestError(status_code=409, code="create_failed", message=str(exc)) from exc


@router.post("/imports", response_model=VisualDetailView, openapi_extra=operation_policy(upload="video"))
async def upload_visual(
    user: CurrentUser,
    data: Annotated[bytes, Body(media_type="application/octet-stream")],
    filename: Annotated[str, Query(min_length=1, max_length=255)],
    title: Annotated[str, Query(max_length=160)] = "",
    description: Annotated[str, Query(max_length=1500)] = "",
) -> VisualDetailView:
    try:
        name = filename.replace("\\", "/").rsplit("/", 1)[-1].strip() or "影像"
        detail = await import_visual(user.id, data, filename=name, title=title.strip(), description=description.strip())
        if detail.analysis is not None and detail.analysis.state == "queued":
            schedule_import_analysis(user.id, detail.analysis.id)
        return detail
    except VisualError as exc:
        raise RequestError(status_code=400, message=str(exc)) from exc


@router.post("/{visual_id}/analysis", response_model=ImportAnalysisView, status_code=202)
async def analyze_visual(visual_id: ResourceId, user: CurrentUser, body: ImportAnalysisRequest) -> ImportAnalysisView:
    try:
        return await control_import_analysis(user.id, visual_id, body)
    except (ValueError, VisualError) as exc:
        raise RequestError(status_code=409, message=str(exc)) from exc


@router.get("/{visual_id}", response_model=VisualDetailView)
async def get_visual(
    visual_id: Annotated[ResourceId, Path(gt=0, le=POSTGRES_INT8_MAX)], user: CurrentUser
) -> VisualDetailView:
    return await _visual_queries.visual_detail(user_id=user.id, visual_id=visual_id)


@router.delete("/{visual_id}", status_code=204)
async def delete_visual(visual_id: Annotated[ResourceId, Path(gt=0, le=POSTGRES_INT8_MAX)], user: CurrentUser) -> None:
    try:
        await delete_visual_item(user_id=user.id, visual_id=visual_id)
    except VisualError as exc:
        raise RequestError(status_code=409, message=str(exc)) from exc


@router.post("/{visual_id}/regenerate", response_model=VisualJobView, status_code=202)
async def regenerate_visual(
    visual_id: Annotated[ResourceId, Path(gt=0, le=POSTGRES_INT8_MAX)], user: CurrentUser, body: VisualRegenerateRequest
) -> VisualJobView:
    return await _visuals.regenerate(user_id=user.id, visual_id=visual_id, body=body)


@router.post("/{visual_id}/upgrade-to-video", response_model=VisualJobView, status_code=202)
async def upgrade_visual_to_video(
    visual_id: ResourceId, user: CurrentUser, body: VisualImageUpgradeRequest
) -> VisualJobView:
    try:
        return await _visuals.upgrade_image_to_video(user.id, visual_id, body)
    except VisualRequestConflictError as exc:
        raise RequestError(status_code=409, code="request_conflict", message=str(exc)) from exc


@router.post("/jobs/{job_id}/commands", response_model=VisualJobView, status_code=202)
async def command_visual_job(
    job_id: Annotated[ResourceId, Path(gt=0, le=POSTGRES_INT8_MAX)], user: CurrentUser, body: VisualJobCommandRequest
) -> VisualJobView:
    return await _visuals.job_command(user_id=user.id, job_id=job_id, body=body)


@router.post(
    "/plays/{play_id}/claim",
    response_model=VisualClaimResponse,
    openapi_extra=operation_policy(identities=("desktop",)),
)
async def claim_play(
    play_id: Annotated[str, Path(min_length=8, max_length=36)], user: CurrentUser, body: VisualClaimRequest
) -> VisualClaimResponse:
    return await _visuals.claim_play(user_id=user.id, play_id=play_id, body=body)


@router.post(
    "/plays/{play_id}/receipt",
    response_model=VisualReceiptResponse,
    openapi_extra=operation_policy(identities=("desktop",)),
)
async def receipt_play(
    play_id: Annotated[str, Path(min_length=8, max_length=36)], user: CurrentUser, body: VisualReceiptRequest
) -> VisualReceiptResponse:
    return await _visuals.receipt_play(user_id=user.id, play_id=play_id, body=body)
