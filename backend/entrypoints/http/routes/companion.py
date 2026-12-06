import asyncio
import base64
from typing import Annotated

from fastapi import Body, HTTPException, Request, Response, status
from features.appearance.avatar_service import (
    ALLOWED_AVATAR_UPLOAD_MIME_TYPES,
    AvatarConflictError,
    AvatarGenerationError,
    AvatarNotFoundError,
    AvatarSourceUnreadableError,
    FullbodyGenerationError,
    ImageSealedError,
    PersonaIncompleteError,
    get_avatar_job_lock,
    latest_fullbody_candidate,
    prepare_avatar_prompt,
    prepare_fullbody_prompt,
)
from features.appearance.background_tasks import schedule_appearance_tasks
from features.appearance.identity import VisualIdentityNotReadyError
from features.appearance.outfit_service import (
    OutfitDraftUnavailableError,
    OutfitError,
    OutfitNotFoundError,
    OutfitStateError,
    list_outfits,
    prepare_outfit_prompt,
    prepare_outfit_regenerate_prompt,
)
from features.appearance.schemas import (
    AvatarAssetResponse,
    AvatarFromImageRequest,
    AvatarGenerateRequest,
    AvatarHistoryResponse,
    AvatarPromptRequest,
    CurrentOutfitRequest,
    FullbodyAdoptRequest,
    FullbodyCandidateResponse,
    FullbodyConfirmRequest,
    FullbodyPromptRequest,
    FullbodyReferenceGenerateRequest,
    ImagePromptResponse,
    OutfitAdoptRequest,
    OutfitCreateRequest,
    OutfitImageImportRequest,
    OutfitListResponse,
    OutfitPromptRequest,
    OutfitRegenerateRequest,
    OutfitResponse,
    PreparationRetryRequest,
)
from features.appearance.views import (
    accept_fullbody_candidate_view,
    adopt_avatar_seed_view,
    adopt_fullbody_seed_view,
    adopt_outfit_draft_image_view,
    adopt_outfit_regenerate_image_view,
    confirm_fullbody_seed_view,
    confirm_outfit_view,
    create_outfit_draft_view,
    finalize_avatar_view,
    generate_avatar_view,
    generate_fullbody_reference_view,
    get_active_avatar_view,
    list_avatar_history_view,
    regenerate_avatar_from_image_view,
    regenerate_avatar_view,
    regenerate_outfit_draft_view,
    retry_appearance_preparation_view,
    retry_outfit_description_view,
    select_avatar_view,
)
from features.companion.persona_service import PersonaConflictError, PersonaValidationError, confirm_portrait
from features.companion.schemas import (
    CompanionOperationResponse,
    PersonaResponse,
    PersonaUpdate,
    PortraitConfirmRequest,
)
from features.companion.views import get_persona_view, update_persona_view
from features.life.episode_media import EPISODE_MEDIA_DIRECTORY, episode_media_file_is_visible
from features.visuals.queries import read_current_outfit_reference
from features.visuals.wardrobe import select_current_outfit
from infrastructure.ai.error_classifier import LLMRuntimeError
from infrastructure.ai.llm_client import MissingLlmConfigError
from infrastructure.ai.prompt_engineer import VisualReasoningError
from infrastructure.api_ids import ResourceId, parse_resource_id
from infrastructure.assets.asset_store import (
    ImagePixelLimitError,
    UnsupportedImageFormatError,
    resolve_companion_asset_path,
    validate_image_bytes,
    verify_signed_asset_request,
)
from infrastructure.assets.http_range import serve_ranged_file
from infrastructure.config import SETTINGS
from infrastructure.database import SESSION_LOCAL, DbSession
from infrastructure.http_contracts import operation_policy
from infrastructure.library_visibility import released_work_file
from infrastructure.logger import get_logger
from infrastructure.request_errors import RequestError
from pydantic import ValidationError
from workflows.companion_reactions import GestureReactionResponse, TapReactionRequest, decide_desktop_tap
from workflows.outfit_removal import delete_outfit_with_visuals

from entrypoints.http.auth import CurrentUser, OptionalSession
from entrypoints.http.rate_limit import limit_account_operation
from entrypoints.http.routes._http_errors import missing_config_error
from entrypoints.http.routing import get_router

router = get_router()
logger = get_logger(__name__)


@router.post("/tap", response_model=GestureReactionResponse, openapi_extra=operation_policy(wait_for_model=True))
async def react_to_tap(user: CurrentUser, body: TapReactionRequest) -> GestureReactionResponse:
    try:
        return await decide_desktop_tap(user.id, body)
    except LLMRuntimeError as exc:
        logger.info("desktop gesture decision failed", extra={"user_id": user.id, "reason": exc.classified.reason})
        raise RequestError(status_code=503, message="互动暂未生成") from exc


@router.post(
    "/avatar/{avatar_id}/preparation/retry",
    response_model=AvatarAssetResponse,
    openapi_extra=operation_policy(identities=("desktop", "remote")),
)
async def retry_appearance_preparation(
    avatar_id: ResourceId, body: PreparationRetryRequest, user: CurrentUser, db: DbSession
) -> AvatarAssetResponse:
    try:
        result = await retry_appearance_preparation_view(db, user.id, avatar_id, body.expected_revision)
    except AvatarConflictError as exc:
        raise RequestError(status_code=409, message=str(exc)) from exc
    schedule_appearance_tasks(user.id)
    return result


@router.get(
    "/persona", response_model=PersonaResponse, openapi_extra=operation_policy(identities=("desktop", "remote"))
)
async def get_persona(user: CurrentUser, db: DbSession) -> PersonaResponse:
    return await get_persona_view(db, user.id)


@router.put(
    "/persona", response_model=PersonaResponse, openapi_extra=operation_policy(identities=("desktop", "remote"))
)
async def put_persona(body: PersonaUpdate, user: CurrentUser, db: DbSession) -> PersonaResponse:
    data = body.definition_json
    try:
        result = await update_persona_view(db, user.id, data, expected_fields=body.expected_fields)
    except PersonaConflictError as exc:
        raise RequestError(status_code=409, message=str(exc)) from exc
    except PersonaValidationError as exc:
        raise RequestError(status_code=422, message="Persona validation error", details={"reason": str(exc)})
    return result


@router.post(
    "/portrait/confirm", response_model=CompanionOperationResponse, openapi_extra=operation_policy(wait_for_model=True)
)
async def post_portrait_confirm(
    body: PortraitConfirmRequest, user: CurrentUser, db: DbSession
) -> CompanionOperationResponse:
    try:
        async with get_avatar_job_lock(user.id):
            asset = await finalize_avatar_view(db, user.id, expected_avatar_id=body.expected_avatar_id)
            if asset is None:
                raise RequestError(status_code=404, message="请先生成或上传头像")
            await confirm_portrait(db, user.id)
    except AvatarConflictError as exc:
        raise RequestError(status_code=409, message=str(exc))
    except AvatarSourceUnreadableError as exc:
        raise RequestError(
            status_code=409, message="头像文件已过期或缺失，请重新生成头像", details={"reason": str(exc)}
        )
    return CompanionOperationResponse(ok=True)


@router.get(
    "/avatar", response_model=AvatarAssetResponse, openapi_extra=operation_policy(identities=("desktop", "remote"))
)
async def get_avatar(user: CurrentUser, db: DbSession) -> AvatarAssetResponse:
    asset = await get_active_avatar_view(db, user.id)
    if asset is None:
        raise HTTPException(status_code=404, detail="No avatar found")
    return asset


@router.post(
    "/avatar",
    response_model=AvatarAssetResponse,
    status_code=status.HTTP_201_CREATED,
    openapi_extra=operation_policy(upload="image", wait_for_model=True),
)
async def post_avatar(
    request: Request,
    user: CurrentUser,
    body: Annotated[AvatarGenerateRequest | AvatarFromImageRequest, Body(discriminator="source")],
) -> AvatarAssetResponse:
    limit_account_operation(request, user.id, SETTINGS.companion_avatar_generate_rate_limit_per_minute)
    try:
        if isinstance(body, AvatarFromImageRequest):
            raw, content_type = await _decode_upload_image(body.image, body.content_type)
            presentation, presentation_type = await _decode_optional_image(
                body.presentation_image, body.presentation_content_type
            )
            asset = await regenerate_avatar_from_image_view(
                user_id=user.id,
                data=raw,
                content_type=content_type,
                description=body.description,
                presentation_data=presentation,
                presentation_content_type=presentation_type,
            )
        elif body.mode is not None:
            asset = await regenerate_avatar_view(user.id, body.feedback, body.mode)
        else:
            asset = await generate_avatar_view(user_id=user.id, feedback=body.feedback)
    except ImageSealedError as exc:
        raise RequestError(status_code=409, message="形象已确认锁定，无法重新生成", details={"reason": str(exc)})
    except PersonaIncompleteError as exc:
        raise RequestError(status_code=409, message=str(exc), details={"reason": "persona is incomplete"})
    except AvatarGenerationError as exc:
        logger.warning("post_avatar generation failed", extra={"user_id": user.id, "error": exc.internal})
        raise RequestError(status_code=502, message="伙伴形象生成失败，请稍后重试", details={"reason": str(exc)})
    except MissingLlmConfigError as exc:
        logger.warning("post_avatar missing config", extra={"user_id": user.id, "error": str(exc)})
        raise missing_config_error() from exc
    return asset


async def _decode_upload_image(image_b64: str, content_type: str | None) -> tuple[bytes, str]:
    """声明或实际格式不支持抛 415；base64 损坏或图片无法完整解码抛 400。返回按实际字节识别的 MIME，声明类型只做快速拒绝。"""
    normalized = (content_type or "image/png").split(";")[0].strip().lower()
    if normalized not in ALLOWED_AVATAR_UPLOAD_MIME_TYPES:
        raise RequestError(status_code=415, message="仅支持 PNG / JPEG / WebP / GIF 图片")
    try:
        raw = base64.b64decode(image_b64, validate=True)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid base64 image data")
    try:
        return await asyncio.to_thread(validate_image_bytes, raw)
    except UnsupportedImageFormatError:
        raise RequestError(status_code=415, message="仅支持 PNG / JPEG / WebP / GIF 图片")
    except ImagePixelLimitError:
        raise RequestError(status_code=400, message="图片尺寸过大，无法安全解码，请缩小后重新上传")
    except Exception:
        # Pillow 各格式插件对损坏数据抛出的异常类型不统一，一律按图片无法读取处理。
        raise RequestError(status_code=400, message="图片无法读取，请换一张有效的 PNG / JPEG / WebP / GIF 图片")


async def _decode_optional_image(image_b64: str | None, content_type: str | None) -> tuple[bytes | None, str | None]:
    return await _decode_upload_image(image_b64, content_type) if image_b64 else (None, None)


@router.post("/avatar/prompt", response_model=ImagePromptResponse, openapi_extra=operation_policy(wait_for_model=True))
async def post_avatar_prompt(request: Request, body: AvatarPromptRequest, user: CurrentUser) -> ImagePromptResponse:
    limit_account_operation(request, user.id, SETTINGS.companion_avatar_generate_rate_limit_per_minute)
    try:
        return await prepare_avatar_prompt(user.id, feedback=body.feedback, has_reference=body.has_reference)
    except AvatarGenerationError as exc:
        raise _avatar_request_error(exc)
    except MissingLlmConfigError as exc:
        raise missing_config_error("描述生成服务", action="仍可直接上传准备好的图片") from exc
    except (LLMRuntimeError, RuntimeError, ValidationError):
        logger.warning("avatar prompt failed", extra={"user_id": user.id}, exc_info=True)
        raise RequestError(status_code=502, message="提示词暂时无法生成，请稍后重试；仍可直接上传准备好的图片")


@router.post(
    "/avatar/adopt",
    response_model=AvatarAssetResponse,
    status_code=status.HTTP_201_CREATED,
    openapi_extra=operation_policy(upload="image", wait_for_model=True),
)
async def post_avatar_adopt(request: Request, body: FullbodyAdoptRequest, user: CurrentUser) -> AvatarAssetResponse:
    limit_account_operation(request, user.id, SETTINGS.companion_avatar_generate_rate_limit_per_minute)
    raw, content_type = await _decode_upload_image(body.image, body.content_type)
    try:
        asset = await adopt_avatar_seed_view(user_id=user.id, data=raw, content_type=content_type)
    except AvatarGenerationError as exc:
        raise _avatar_request_error(exc)
    return asset


@router.get("/avatar/history", response_model=AvatarHistoryResponse)
async def get_avatar_history(user: CurrentUser, db: DbSession) -> AvatarHistoryResponse:
    history = await list_avatar_history_view(db, user.id)
    return AvatarHistoryResponse(history=history)


@router.put("/avatar/{avatar_id}/select", response_model=AvatarAssetResponse)
async def put_avatar_select(avatar_id: ResourceId, user: CurrentUser, db: DbSession) -> AvatarAssetResponse:
    try:
        async with get_avatar_job_lock(user.id):
            asset = await select_avatar_view(db, user.id, avatar_id)
    except AvatarNotFoundError as exc:
        raise RequestError(status_code=404, message="找不到对应的形象", details={"reason": str(exc)})
    except ImageSealedError as exc:
        raise RequestError(status_code=409, message="形象已确认锁定，无法重新生成", details={"reason": str(exc)})
    return asset


@router.post(
    "/avatar/{avatar_id}/fullbody/reference",
    response_model=AvatarAssetResponse | FullbodyCandidateResponse,
    openapi_extra=operation_policy(upload="image", wait_for_model=True),
)
async def post_fullbody_reference(
    request: Request, avatar_id: ResourceId, body: FullbodyReferenceGenerateRequest, user: CurrentUser
) -> AvatarAssetResponse | FullbodyCandidateResponse:
    limit_account_operation(request, user.id, SETTINGS.companion_avatar_generate_rate_limit_per_minute)
    raw, content_type = await _decode_optional_image(body.image, body.content_type)
    try:
        asset = await generate_fullbody_reference_view(
            user.id,
            avatar_id=avatar_id,
            feedback=body.feedback,
            reference_image=raw,
            reference_content_type=content_type,
            mode=body.mode,
            candidate_id=body.candidate_id,
        )
    except (AvatarNotFoundError, AvatarSourceUnreadableError, VisualReasoningError) as exc:
        raise _avatar_request_error(exc) from exc
    except FullbodyGenerationError as exc:
        # 供应商链失败包装层：str 已透传公开文案（如编辑能力缺失指引），502 语义是可重试失败。
        logger.warning("fullbody reference generation failed", extra={"user_id": user.id, "error": exc.internal})
        raise RequestError(status_code=502, message=str(exc))
    except AvatarGenerationError as exc:
        # edit 守卫（反馈缺失、参考图同给等）是确定性的请求错误，公开文案直达用户。
        logger.warning("fullbody reference guard rejected", extra={"user_id": user.id, "error": exc.internal})
        raise RequestError(status_code=400, message=str(exc))
    except MissingLlmConfigError as exc:
        raise missing_config_error() from exc
    return asset


@router.get("/avatar/{avatar_id}/fullbody/candidate", response_model=FullbodyCandidateResponse | None)
async def get_fullbody_candidate(avatar_id: ResourceId, user: CurrentUser) -> FullbodyCandidateResponse | None:
    return await latest_fullbody_candidate(user.id, avatar_id)


@router.post(
    "/avatar/{avatar_id}/fullbody/candidate/{candidate_id}/accept",
    response_model=AvatarAssetResponse,
    openapi_extra=operation_policy(wait_for_model=True),
)
async def post_fullbody_candidate_accept(
    avatar_id: ResourceId, candidate_id: ResourceId, user: CurrentUser
) -> AvatarAssetResponse:
    try:
        asset = await accept_fullbody_candidate_view(user.id, avatar_id, candidate_id)
        schedule_appearance_tasks(user.id)
    except (AvatarGenerationError, VisualReasoningError) as exc:
        raise _avatar_request_error(exc) from exc
    return asset


@router.post(
    "/avatar/{avatar_id}/fullbody/confirm",
    response_model=AvatarAssetResponse,
    openapi_extra=operation_policy(wait_for_model=True),
)
async def post_fullbody_confirm(
    request: Request, avatar_id: ResourceId, body: FullbodyConfirmRequest, user: CurrentUser
) -> AvatarAssetResponse:
    limit_account_operation(request, user.id, SETTINGS.companion_avatar_generate_rate_limit_per_minute)
    try:
        asset = await confirm_fullbody_seed_view(user.id, avatar_id=avatar_id, expected_url=body.expected_url)
    except AvatarGenerationError as exc:
        raise _avatar_request_error(exc)
    schedule_appearance_tasks(user.id)
    return asset


def _avatar_request_error(exc: AvatarGenerationError | VisualReasoningError) -> RequestError:
    """自备图提示词/采纳端点共用的错误映射：语义与对应生成端点一致。"""
    if isinstance(exc, VisualIdentityNotReadyError):
        return RequestError(status_code=409, message=str(exc))
    if isinstance(exc, VisualReasoningError):
        return RequestError(status_code=502, message=str(exc))
    if isinstance(exc, AvatarNotFoundError):
        return RequestError(status_code=404, message="找不到对应的形象", details={"reason": str(exc)})
    if isinstance(exc, ImageSealedError):
        return RequestError(status_code=409, message="形象已确认锁定，无法重新生成", details={"reason": str(exc)})
    if isinstance(exc, AvatarSourceUnreadableError):
        # 与 AI 生成端点一致：种子/头像文件不可读是需用户先修复源资产的状态冲突，不是普通请求错误。
        return RequestError(status_code=409, message=str(exc))
    return RequestError(status_code=400, message=str(exc))


@router.post(
    "/avatar/{avatar_id}/fullbody/reference/prompt",
    response_model=ImagePromptResponse,
    openapi_extra=operation_policy(upload="image", wait_for_model=True),
)
async def post_fullbody_prompt(
    request: Request,
    avatar_id: ResourceId,
    user: CurrentUser,
    body: FullbodyPromptRequest = Body(default_factory=FullbodyPromptRequest),
) -> ImagePromptResponse:
    """自备图提示词：按种子参考图锚定组装，种子缺失与 AI 路径同样失败，不做生图。"""
    limit_account_operation(request, user.id, SETTINGS.companion_avatar_generate_rate_limit_per_minute)
    raw, content_type = await _decode_optional_image(body.image, body.content_type)
    try:
        return await prepare_fullbody_prompt(
            user_id=user.id,
            avatar_id=avatar_id,
            feedback=body.feedback,
            reference_image=raw,
            reference_content_type=content_type,
        )
    except (AvatarGenerationError, VisualReasoningError) as exc:
        raise _avatar_request_error(exc)
    except MissingLlmConfigError as exc:
        logger.warning("fullbody prompt missing config", extra={"user_id": user.id, "error": str(exc)})
        raise missing_config_error() from exc


@router.post(
    "/avatar/{avatar_id}/fullbody/reference/adopt",
    response_model=AvatarAssetResponse | FullbodyCandidateResponse,
    status_code=status.HTTP_201_CREATED,
    openapi_extra=operation_policy(upload="image", wait_for_model=True),
)
async def post_fullbody_adopt(
    request: Request, avatar_id: ResourceId, body: FullbodyAdoptRequest, user: CurrentUser
) -> AvatarAssetResponse | FullbodyCandidateResponse:
    """自备图采纳：用户外部生成的图像按对应种子生成成功的语义落库。"""
    limit_account_operation(request, user.id, SETTINGS.companion_avatar_generate_rate_limit_per_minute)
    raw, content_type = await _decode_upload_image(body.image, body.content_type)
    try:
        asset = await adopt_fullbody_seed_view(
            user_id=user.id, avatar_id=avatar_id, data=raw, content_type=content_type
        )
    except (AvatarGenerationError, VisualReasoningError) as exc:
        raise _avatar_request_error(exc)
    if isinstance(asset, AvatarAssetResponse) and asset.is_fullbody_confirmed:
        schedule_appearance_tasks(user.id)
    return asset


def _outfit_request_error(exc: OutfitError | VisualReasoningError) -> RequestError:
    if isinstance(exc, VisualReasoningError):
        return RequestError(status_code=502, message=str(exc), code="generation_failed")
    if isinstance(exc, OutfitNotFoundError):
        return RequestError(status_code=404, message="找不到对应的外观", details={"reason": str(exc)})
    if isinstance(exc, OutfitDraftUnavailableError):
        return RequestError(status_code=409, message=str(exc), code="draft_unavailable")
    if isinstance(exc, OutfitStateError):
        return RequestError(status_code=409, message=str(exc), code="invalid_state")
    return RequestError(status_code=400, message=str(exc), code="invalid_request")


@router.get(
    "/outfits", response_model=OutfitListResponse, openapi_extra=operation_policy(identities=("desktop", "remote"))
)
async def get_outfits(user: CurrentUser, db: DbSession) -> OutfitListResponse:
    current = await read_current_outfit_reference(db, user.id)
    return OutfitListResponse(
        outfits=await list_outfits(db, user.id), current_outfit_id=current.material_id if current else None
    )


@router.put(
    "/outfits/current",
    response_model=OutfitListResponse,
    openapi_extra=operation_policy(identities=("desktop", "remote")),
)
async def put_current_outfit(user: CurrentUser, body: CurrentOutfitRequest, db: DbSession) -> OutfitListResponse:
    await select_current_outfit(user.id, body.outfit_id)
    return await get_outfits(user, db)


@router.post(
    "/outfits",
    response_model=OutfitResponse,
    status_code=status.HTTP_201_CREATED,
    openapi_extra=operation_policy(identities=("desktop", "remote"), upload="image", wait_for_model=True),
)
async def post_outfit(
    body: Annotated[OutfitCreateRequest | OutfitAdoptRequest, Body(discriminator="source")],
    user: CurrentUser,
    db: DbSession,
) -> OutfitResponse:
    try:
        if isinstance(body, OutfitAdoptRequest):
            raw, _ = await _decode_upload_image(body.image, body.content_type)
            return await adopt_outfit_draft_image_view(db, user.id, description=body.description, data=raw)
        raw, content_type = await _decode_optional_image(body.image, body.content_type)
        outfit = await create_outfit_draft_view(
            db, user.id, description=body.description, image=raw, content_type=content_type
        )
    except (OutfitError, VisualReasoningError) as exc:
        raise _outfit_request_error(exc)
    except AvatarGenerationError as exc:
        logger.warning("outfit draft generation failed", extra={"user_id": user.id, "error": exc.internal})
        raise RequestError(status_code=502, message=str(exc), code="generation_failed") from exc
    return outfit


@router.post(
    "/outfits/prompt",
    response_model=ImagePromptResponse,
    openapi_extra=operation_policy(identities=("desktop", "remote"), upload="image", wait_for_model=True),
)
async def post_outfit_prompt(body: OutfitPromptRequest, user: CurrentUser, db: DbSession) -> ImagePromptResponse:
    if body.outfit_id is not None:
        try:
            return await prepare_outfit_regenerate_prompt(db, user.id, body.outfit_id, feedback=body.feedback)
        except (OutfitError, VisualReasoningError) as exc:
            raise _outfit_request_error(exc) from exc
        except AvatarGenerationError as exc:
            raise RequestError(status_code=502, message=str(exc), code="generation_failed") from exc
    raw, content_type = await _decode_optional_image(body.image, body.content_type)
    try:
        return await prepare_outfit_prompt(
            db, user.id, description=body.description, image=raw, content_type=content_type
        )
    except (OutfitError, VisualReasoningError) as exc:
        raise _outfit_request_error(exc)
    except AvatarGenerationError as exc:
        logger.warning("outfit prompt failed", extra={"user_id": user.id, "error": exc.internal})
        raise RequestError(status_code=502, message=str(exc), code="generation_failed")


@router.post(
    "/outfits/{outfit_id}/image",
    response_model=OutfitResponse,
    openapi_extra=operation_policy(identities=("desktop", "remote"), upload="image", wait_for_model=True),
)
async def post_outfit_regenerate(
    outfit_id: ResourceId,
    body: Annotated[OutfitRegenerateRequest | OutfitImageImportRequest, Body(discriminator="source")],
    user: CurrentUser,
    db: DbSession,
) -> OutfitResponse:
    try:
        if isinstance(body, OutfitImageImportRequest):
            data, _ = await _decode_upload_image(body.image, body.content_type)
            return await adopt_outfit_regenerate_image_view(db, user.id, outfit_id, data=data)
        outfit = await regenerate_outfit_draft_view(db, user.id, outfit_id, feedback=body.feedback, mode=body.mode)
    except (OutfitError, VisualReasoningError) as exc:
        raise _outfit_request_error(exc)
    except AvatarGenerationError as exc:
        # AvatarGenerationError 的 str 按契约是公开文案（含编辑能力缺失等可行动指引），透传不替换。
        logger.warning(
            "outfit draft regenerate failed", extra={"user_id": user.id, "outfit_id": outfit_id, "error": exc.internal}
        )
        raise RequestError(status_code=502, message=str(exc), code="generation_failed")
    return outfit


@router.post(
    "/outfits/{outfit_id}/confirm",
    response_model=OutfitResponse,
    openapi_extra=operation_policy(identities=("desktop", "remote"), wait_for_model=True),
)
async def post_outfit_confirm(outfit_id: ResourceId, user: CurrentUser, db: DbSession) -> OutfitResponse:
    """确认入柜，将静态造型发布为持久参考图。"""
    try:
        outfit = await confirm_outfit_view(db, user.id, outfit_id)
    except OutfitError as exc:
        raise _outfit_request_error(exc)
    return outfit


@router.post(
    "/outfits/{outfit_id}/description/retry",
    response_model=OutfitResponse,
    openapi_extra=operation_policy(identities=("desktop", "remote"), wait_for_model=True),
)
async def post_retry_outfit_description(outfit_id: ResourceId, user: CurrentUser, db: DbSession) -> OutfitResponse:
    try:
        outfit = await retry_outfit_description_view(db, user.id, outfit_id)
    except OutfitError as exc:
        raise _outfit_request_error(exc) from exc
    return outfit


@router.delete(
    "/outfits/{outfit_id}",
    response_model=CompanionOperationResponse,
    openapi_extra=operation_policy(identities=("desktop", "remote")),
)
async def delete_outfit_route(outfit_id: ResourceId, user: CurrentUser, db: DbSession) -> CompanionOperationResponse:
    try:
        await delete_outfit_with_visuals(db, user.id, outfit_id)
    except OutfitError as exc:
        raise _outfit_request_error(exc)
    return CompanionOperationResponse(ok=True)


# 文件端点按会话或签名放行，不依赖 CurrentUser。
@router.get(
    "/asset/{user_id}/{asset_path:path}", openapi_extra=operation_policy(identities=("desktop", "remote", "public"))
)
async def serve_companion_asset(
    request: Request,
    user_id: ResourceId,
    asset_path: str,
    session: OptionalSession,
    expires: int | None = None,
    sig: str | None = None,
    episode_media: bool = False,
) -> Response:
    is_authed = session is not None and (session[0].id == user_id)
    is_signed = verify_signed_asset_request(user_id, asset_path, expires, sig)
    if not is_authed and not is_signed:
        raise HTTPException(status_code=403, detail="Invalid or expired signature")
    directory = asset_path.partition("/")[0].casefold()
    check_episode = episode_media or directory == EPISODE_MEDIA_DIRECTORY
    if directory == "private-work" and not is_signed:
        parts = asset_path.split("/", 2)
        try:
            work_id = parse_resource_id(parts[1])
        except (ValueError, IndexError) as exc:
            raise HTTPException(status_code=404, detail="Asset not found") from exc
        async with SESSION_LOCAL() as db:
            if not await released_work_file(db, user_id, work_id, f"companion-assets/{user_id}/{asset_path}"):
                raise HTTPException(status_code=404, detail="Asset not found")
    if check_episode:
        async with SESSION_LOCAL() as db:
            if not await episode_media_file_is_visible(db, user_id, f"companion-assets/{user_id}/{asset_path}"):
                raise HTTPException(status_code=404, detail="Asset not found")
    result = resolve_companion_asset_path(user_id, asset_path)
    if result is None:
        raise HTTPException(status_code=404, detail="Asset not found")
    path, content_type = result
    response = await serve_ranged_file(request, path, content_type)
    if check_episode:
        response.headers["Cache-Control"] = "private, no-store"
    return response
