import asyncio
import io
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from infrastructure.ai.error_classifier import LLMRuntimeError
from infrastructure.ai.providers._size_aspect import SIZE_TO_ASPECT
from infrastructure.ai.selection import GenerationOrigin
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.assets.asset_store import (
    build_data_uri,
    normalize_asset_reference,
    outfit_asset_directory,
    read_asset_data_uri,
    resolve_asset_reference,
    save_companion_asset_async,
    unlink_companion_asset,
)
from infrastructure.async_io import KeyedLocks, run_blocking
from infrastructure.database import SESSION_LOCAL
from infrastructure.logger import get_logger
from infrastructure.request_errors import RequestError
from infrastructure.temp_files import delete_temp_file, save_file
from infrastructure.text import utc_now
from infrastructure.video_processing.ffmpeg import ActionMaterialRejectedError, VideoProcessError
from infrastructure.video_processing.image import prepare_transparent_image
from infrastructure.video_processing.matting import require_matting_model
from infrastructure.video_processing.quality import validate_transparent_image
from PIL import Image
from pydantic import ValidationError
from runtime.events.emit import emit_ws_event
from runtime.paid_work import GenerationWorkPaused, require_new_generation_call
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer

from features.appearance.asset_bindings import commit_appearance, flush_appearance
from features.appearance.fullbody_reference_prompt import build_fullbody_reference_prompt
from features.appearance.identity import (
    IDENTITY_NOT_CONFIRMED,
    VisualIdentityNotReadyError,
    emit_preparation_updated,
    get_visual_identity_asset,
    initialize_visual_identity,
    load_identity_reference,
    visual_identity_is_current,
)
from features.appearance.image_jobs import AppearanceImageRevision, complete_appearance_image, generate_appearance_image
from features.appearance.models import AvatarAsset, CompanionOutfit, FullbodyCandidate, FullbodyReviewJob, OutfitSource
from features.appearance.prompt_assembly import (
    build_avatar_reference_prompt,
    build_image_edit_prompt,
    describe_character_form,
    enhance_avatar_prompt,
)
from features.appearance.prompts import EDIT_PRESERVE_AVATAR, EDIT_PRESERVE_FULLBODY
from features.appearance.queries import initial_outfit_snapshot
from features.appearance.response_builders import avatar_response, re_sign_bare_path
from features.appearance.schemas import (
    AvatarAssetResponse,
    FullbodyCandidateResponse,
    ImagePromptReference,
    ImagePromptResponse,
    ImageReviseMode,
)
from features.assets.lifecycle import cleanup_user_assets, enqueue_asset_cleanup
from features.companion.persona_service import load_persona_definition
from features.companion.query_contracts import PersonaSnapshot
from features.companion.visual_state import ensure_persona_snapshot, lock_persona_snapshot, reset_portrait_confirmation
from features.jobs.service import bind_job_assets
from features.media.chain import MediaCandidate
from features.media.character_images import image_asset_bytes
from features.media.identity_contracts import VisualIdentitySnapshot
from features.media.identity_review import IdentityReview, review_portrait_identity
from features.media.image_generation import ImageGenerationError
from features.media.manual_reviews import manual_candidate_views
from features.media.review_contracts import (
    ReviewDecision,
    ReviewEvidence,
    VisualReview,
    candidate_review_key,
    review_basis,
)
from features.media.review_evidence import review_media_intact
from features.media.review_views import (
    MediaJobView,
    single_slot_review_view,
)

logger = get_logger(__name__)

_DEFAULT_STYLE: str = "portrait"
_AVATAR_SIZE: str = "1024x1024"
# 全身种子竖版画幅（PIPELINE「头像与全身」）：9:16，作为参考立绘与视频链身份的输入；外观、冻结参考校准与动作姿态图沿用同一画幅。
FULLBODY_SIZE: str = "1024x1792"
FULLBODY_ASPECT: str = SIZE_TO_ASPECT[FULLBODY_SIZE]
_UPLOAD_EXTS: dict[str, str] = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif"}
ALLOWED_AVATAR_UPLOAD_MIME_TYPES: frozenset[str] = frozenset(_UPLOAD_EXTS)

# 按用户加锁，避免 REST 头像路由与 WS RPC 并发再生成/选择时抢同一行
_AVATAR_JOB_LOCKS = KeyedLocks[int]()


class AvatarGenerationError(RuntimeError):
    """形象生成失败；str(exc) 恒为可展示的公开文案，上游原始错误只放在 internal 供日志与流程判断。"""

    def __init__(self, public: str, internal: str = "") -> None:
        super().__init__(public)
        self.internal = internal or public


class AvatarNotFoundError(AvatarGenerationError):
    """目标头像行不存在或不属于调用者。"""


class FullbodyGenerationError(AvatarGenerationError):
    """全身图生成失败。"""


class PersonaIncompleteError(AvatarGenerationError):
    """引导未完成，形象生成前置条件不满足。"""


class AvatarConflictError(ValueError):
    """激活头像与预期不符，需重新加载预览后再确认。"""


def fullbody_candidate_response(candidate: FullbodyCandidate) -> FullbodyCandidateResponse:
    return FullbodyCandidateResponse(
        id=candidate.id,
        review_job_id=(candidate.review_json or {}).get("job_id"),
        avatar_id=candidate.avatar_id,
        image_url=re_sign_bare_path(candidate.image_url) or candidate.image_url,
        status=candidate.status,
        error=candidate.error,
    )


async def latest_fullbody_candidate(user_id: int, avatar_id: int) -> FullbodyCandidateResponse | None:
    async with SESSION_LOCAL() as db:
        row = await db.scalar(
            select(FullbodyCandidate)
            .where(FullbodyCandidate.user_id == user_id, FullbodyCandidate.avatar_id == avatar_id)
            .order_by(FullbodyCandidate.id.desc())
            .limit(1)
        )
        if row is None or row.status in ("accepted", "rejected"):
            return None
        avatar = await load_identity_reference(db, user_id)
        if (
            avatar is None
            or avatar.identity.avatar_id != avatar_id
            or row.base_fullbody_url != avatar.seed_fullbody_url
            or row.base_revision != avatar.identity.revision
        ):
            return None
        return fullbody_candidate_response(row)


async def _review_fullbody_candidate(user_id: int, candidate_id: int, path: str) -> FullbodyCandidateResponse:
    """对照确认头像，允许用户调整身体。"""
    async with SESSION_LOCAL() as db:
        candidate = await db.get(FullbodyCandidate, candidate_id, with_for_update=True)
        if (
            candidate is None
            or candidate.user_id != user_id
            or candidate.image_url != path
            or candidate.status not in ("pending", "failed")
        ):
            raise AvatarGenerationError("候选图已更新，请刷新后重试")
        avatar = await load_identity_reference(db, user_id, lock=True)
        if avatar is None:
            raise AvatarNotFoundError("确认形象不存在")
        identity = avatar.identity
        if (
            identity.avatar_id != candidate.avatar_id
            or identity.revision != candidate.base_revision
            or avatar.seed_fullbody_url != candidate.base_fullbody_url
        ):
            raise AvatarGenerationError("确认形象或候选图已更新，请刷新后重试")
        portrait_path = avatar.asset_url
        review_job = await db.scalar(
            select(FullbodyReviewJob)
            .where(FullbodyReviewJob.candidate_id == candidate_id, FullbodyReviewJob.user_id == user_id)
            .with_for_update()
        )
        if review_job is None:
            review_job = FullbodyReviewJob(
                user_id=user_id,
                candidate_id=candidate_id,
                state="running",
                checkpoint={"portrait_path": portrait_path, "candidate_path": path},
            )
            db.add(review_job)
            await db.flush()
        review_job.state, review_job.stage = "running", "reviewing"
        report_data = (candidate.review_json or {}).get("report")
        saved_report = IdentityReview.model_validate(report_data) if report_data else None
        portrait_path = review_job.checkpoint["portrait_path"]
        review_job_id = review_job.id
        await bind_job_assets(db, user_id, review_job_id, {portrait_path, path}, "review")
        await db.commit()

    async def save_evidence(evidence: ReviewEvidence) -> None:
        async with SESSION_LOCAL() as db:
            candidate = await db.get(FullbodyCandidate, candidate_id, with_for_update=True)
            job = await db.get(FullbodyReviewJob, review_job_id, with_for_update=True)
            candidate.review_json = {
                **(candidate.review_json or {}),
                "job_id": review_job_id,
                "report": IdentityReview(
                    verdict="review", reason="检查尚未完成", evidence=evidence, status="unavailable"
                ).model_dump(mode="json"),
            }
            job.updated_at = utc_now()
            await bind_job_assets(db, user_id, job.id, {entry.path for entry in evidence.images}, "review")
            await commit_appearance(db, user_id)

    identity_verdict: IdentityReview | None = None
    error: str | None = None
    try:
        reference, candidate = "", ""
        if saved_report is None or saved_report.evidence is None:
            reference, candidate = await asyncio.gather(
                asyncio.to_thread(read_asset_data_uri, portrait_path), asyncio.to_thread(read_asset_data_uri, path)
            )
            if not reference or not candidate:
                raise AvatarSourceUnreadableError("确认头像或候选图片无法读取")

        async def before_review() -> None:
            require_new_generation_call(user_id)

        identity_verdict = await review_portrait_identity(
            user_id,
            reference,
            candidate,
            task=AiTaskKey.appearance,
            before_submit=before_review,
            evidence=saved_report.evidence if saved_report else None,
            save_evidence=save_evidence,
        )
        if identity_verdict.verdict != "pass" or identity_verdict.status != "complete":
            error = identity_verdict.reason
    except GenerationWorkPaused:
        error = "制作已暂停，恢复后可重试图片复核"
    except Exception:
        logger.warning("fullbody candidate review failed", extra={"candidate_id": candidate_id}, exc_info=True)
        error = "图片检查暂未完成，可以查看候选后采用或重新生成"
    async with SESSION_LOCAL() as db:
        row = await db.scalar(
            select(FullbodyCandidate)
            .where(FullbodyCandidate.id == candidate_id, FullbodyCandidate.user_id == user_id)
            .with_for_update()
        )
        if row is None or row.status not in ("pending", "failed") or row.image_url != path:
            raise AvatarGenerationError("全身候选图已变化，请刷新")
        current_identity = await visual_identity_is_current(db, user_id, identity, fullbody_path=row.base_fullbody_url)
        row.status = (
            "pending"
            if identity_verdict is None or identity_verdict.verdict == "review"
            else "ready"
            if current_identity and not error
            else "failed"
        )
        job = await db.get(FullbodyReviewJob, review_job_id, with_for_update=True)
        job.state, job.stage = "paused", "review_pending" if row.status == "pending" else "confirmation"
        row.review_json = {
            **(row.review_json or {}),
            "job_id": review_job_id,
            **({"report": identity_verdict.model_dump(mode="json")} if identity_verdict else {}),
        }
        emit_ws_event(db, user_id=user_id, event_type="media.review.updated", payload={"job_id": str(review_job_id)})
        row.error = error if current_identity else "原任务身份已失效，候选和检查依据已保留，不能按当前身份采纳"
        await commit_appearance(db, user_id)
        return fullbody_candidate_response(row)


@asynccontextmanager
async def _portrait_handoff(
    db: AsyncSession, user_id: int, path: str, generation_job_id: int | None
) -> AsyncIterator[None]:
    """提交前只撤销未被检查点持有的新图。提交回执丢失时按持久引用或草稿有效期清理。"""
    try:
        yield
        await complete_appearance_image(db, user_id, generation_job_id)
    except BaseException:
        if generation_job_id is None or path.startswith("temp-media/"):
            delete_portrait_file(path)
        raise
    await commit_appearance(db, user_id)


async def _save_fullbody_candidate(
    user_id: int,
    avatar_id: int,
    image_url: str,
    identity: VisualIdentitySnapshot,
    base_fullbody_url: str,
    origin: GenerationOrigin | None = None,
    generation_job_id: int | None = None,
) -> FullbodyCandidateResponse:
    async with SESSION_LOCAL() as db:
        async with _portrait_handoff(db, user_id, image_url, generation_job_id):
            if identity.avatar_id != avatar_id or not await visual_identity_is_current(
                db, user_id, identity, fullbody_path=base_fullbody_url
            ):
                raise AvatarGenerationError("确认形象已更新，请重新生成全身图")
            replaced_paths = (
                await db.scalars(
                    update(FullbodyCandidate)
                    .where(
                        FullbodyCandidate.user_id == user_id,
                        FullbodyCandidate.avatar_id == avatar_id,
                        FullbodyCandidate.status.in_(("pending", "ready", "failed")),
                    )
                    .values(status="rejected")
                    .returning(FullbodyCandidate.image_url)
                )
            ).all()
            row = FullbodyCandidate(
                user_id=user_id,
                avatar_id=avatar_id,
                base_fullbody_url=base_fullbody_url,
                base_revision=identity.revision,
                image_url=image_url,
                generation_origin_json=origin.model_dump(mode="json") if origin else None,
                status="pending",
            )
            db.add(row)
            await enqueue_asset_cleanup(db, user_id, replaced_paths)
        candidate_id = row.id
    for path in replaced_paths:
        if path.startswith("temp-media/"):
            delete_portrait_file(path)
    await cleanup_user_assets(user_id)
    return await _review_fullbody_candidate(user_id, candidate_id, image_url)


async def accept_fullbody_candidate(user_id: int, avatar_id: int, candidate_id: int) -> AvatarAssetResponse:
    async with get_avatar_job_lock(user_id):
        async with SESSION_LOCAL() as db:
            image_path = await db.scalar(
                select(FullbodyCandidate.image_url).where(
                    FullbodyCandidate.id == candidate_id,
                    FullbodyCandidate.user_id == user_id,
                    FullbodyCandidate.avatar_id == avatar_id,
                )
            )
        if image_path is None:
            raise AvatarNotFoundError("全身候选图不存在")
        image = await asyncio.to_thread(read_portrait_bytes, image_path)
        if image is None:
            raise AvatarSourceUnreadableError("全身候选图已无法读取，请重新生成")
        try:
            await asyncio.to_thread(validate_transparent_portrait, image[0], require_clean_edges=False)
        except VideoProcessError as exc:
            raise AvatarGenerationError(str(exc), internal=exc.internal or str(exc)) from exc
        async with SESSION_LOCAL() as db:
            row = await db.scalar(
                select(FullbodyCandidate)
                .where(
                    FullbodyCandidate.id == candidate_id,
                    FullbodyCandidate.user_id == user_id,
                    FullbodyCandidate.avatar_id == avatar_id,
                )
                .with_for_update()
            )
            avatar = await get_visual_identity_asset(db, user_id, lock=True)
            if row is None or avatar is None or avatar.id != avatar_id or not avatar.is_fullbody_confirmed:
                raise AvatarNotFoundError("全身候选图或当前角色不存在")
            if row.status != "ready":
                raise AvatarGenerationError("请先完成候选图的图片复核")
            report_data = (row.review_json or {}).get("report")
            report = IdentityReview.model_validate(report_data) if report_data else None
            manual = (
                VisualReview.model_validate(row.review_json["manual_review"])
                if row.review_json.get("manual_review")
                else None
            )
            accepted = (
                manual.verdict == "pass"
                if manual
                else report is not None and report.status == "complete" and report.verdict == "pass"
            )
            evidence = manual.evidence if manual else report.evidence if report else None
            if (
                not accepted
                or evidence is None
                or not await asyncio.to_thread(review_media_intact, evidence, row.image_url)
            ):
                raise AvatarGenerationError("候选检查尚未完成或证据已变化，不能采纳")
            if avatar.identity_revision != row.base_revision or avatar.seed_fullbody_url != row.base_fullbody_url:
                raise AvatarGenerationError("确认形象已更新，请重新生成全身图")
            if row.image_url != image_path:
                raise AvatarGenerationError("全身候选图已变化，请刷新")
            avatar.seed_fullbody_url = row.image_url
            avatar.fullbody_generation_origin_json = row.generation_origin_json
            avatar.fullbody_review_json = row.review_json
            accepted_review = await db.scalar(
                select(FullbodyReviewJob)
                .where(FullbodyReviewJob.user_id == user_id, FullbodyReviewJob.candidate_id == row.id)
                .with_for_update()
            )
            if accepted_review:
                accepted_review.finish(accepted=True)
            row.status = "accepted"
            await initialize_visual_identity(db, avatar)
            await commit_appearance(db, user_id)
            return avatar_response(avatar)


class AvatarSourceUnreadableError(AvatarGenerationError):
    """头像文件已无法从磁盘读取，需用户重新生成后再重试。"""


class ImageSealedError(AvatarGenerationError):
    """形象已确认锁定：头像重生关闭，全身种子仍可在保持身份的前提下重绘。"""


def _raise_if_sealed(persona: PersonaSnapshot, active_asset: AvatarAsset | None) -> None:
    if (
        persona.is_complete
        and persona.is_portrait_confirmed
        and active_asset is not None
        and active_asset.is_fullbody_confirmed
    ):
        raise ImageSealedError("形象已确认锁定，无法重新生成")


async def raise_if_image_sealed(db: AsyncSession, user_id: int, persona: PersonaSnapshot) -> None:
    if not (persona.is_complete and persona.is_portrait_confirmed):
        return
    _raise_if_sealed(persona, await get_visual_identity_asset(db, user_id))


def get_avatar_job_lock(user_id: int) -> asyncio.Lock:
    return _AVATAR_JOB_LOCKS[user_id]


async def persist_portrait_bytes(user_id: int, data: bytes, content_type: str, *, directory: str = "") -> str:
    ext = _UPLOAD_EXTS.get(content_type.split(";", maxsplit=1)[0].strip().lower(), "jpg")
    return await save_companion_asset_async(data, user_id=user_id, label="portrait", ext=ext, directory=directory)


async def persist_portrait_or_draft(data: bytes, user_id: int, content_type: str, *, persist: bool) -> str:
    if persist:
        return await persist_portrait_bytes(user_id, data, content_type)
    src_content_type = content_type.split(";", maxsplit=1)[0].strip().lower()
    final_ext = _UPLOAD_EXTS.get(src_content_type, "jpg")
    file_id: str | None = None

    def save_draft() -> str:
        nonlocal file_id
        file_id = save_file(data, src_content_type, final_ext, user_id=user_id)
        return f"temp-media/{file_id}"

    try:
        return await run_blocking(save_draft)
    except asyncio.CancelledError:
        if file_id is not None:
            delete_portrait_file(f"temp-media/{file_id}")
        raise


def validate_transparent_portrait(data: bytes, *, require_clean_edges: bool = True) -> None:
    """验收已准备的透明 PNG，不修改图片。"""
    try:
        with Image.open(io.BytesIO(data)) as image:
            if image.format != "PNG" or getattr(image, "is_animated", False):
                raise ActionMaterialRejectedError("全身图片须为静态透明 PNG，请重新生成或上传")
            image.load()
            validate_transparent_image(image.convert("RGBA"), require_clean_edges=require_clean_edges)
    except (OSError, ValueError) as exc:
        raise ActionMaterialRejectedError("全身图片无法读取，请重新生成或上传", internal=str(exc)) from exc


async def _generate_portrait(
    prompt: str,
    user_id: int,
    *,
    task: AiTaskKey,
    persist: bool,
    request_context: str,
    reference_image: str | None = None,
    secondary_reference_image: str | None = None,
    size: str = _AVATAR_SIZE,
    image_edit: bool = False,
    prefer_transparent_background: bool = False,
    revision: AppearanceImageRevision | None = None,
) -> tuple[str, GenerationOrigin, int]:
    try:
        result = await generate_appearance_image(
            user_id,
            prompt,
            request_context=request_context,
            size=size,
            reference_image=reference_image,
            secondary_reference_image=secondary_reference_image,
            image_edit=image_edit,
            prefer_transparent_background=prefer_transparent_background,
            revision=revision,
            task=task,
        )
        path = result.path
        if not persist:
            data, content_type = await image_asset_bytes(path)
            path = await persist_portrait_or_draft(data, user_id, content_type, persist=False)
        return path, result.origin, result.job_id
    except ImageGenerationError as exc:
        logger.warning("portrait image generation failed", extra={"user_id": user_id, "error": exc.internal})
        raise AvatarGenerationError(str(exc), internal=exc.internal) from exc


async def _write_avatar_step(
    user_id: int,
    *,
    asset_url: str,
    avatar_prompt: str,
    style: str,
    persist: bool,
    feedback: str | None = None,
    reference_image: str | None = None,
    secondary_reference_image: str | None = None,
    origin: GenerationOrigin | None = None,
    generation_job_id: int | None = None,
) -> AvatarAssetResponse:
    """历史头像保留原图，新头像必须重新确认。"""
    prompt_payload: dict[str, str] = {"avatar_prompt": avatar_prompt, "style": style}
    if feedback is not None:
        prompt_payload["feedback"] = feedback
    if reference_image is not None:
        # 审计行只留 data URI 前缀标记，不落 base64 大字段
        prompt_payload["reference_image"] = reference_image.split(",", 1)[0]
    if secondary_reference_image is not None:
        prompt_payload["secondary_reference_image"] = secondary_reference_image.split(",", 1)[0]
    async with SESSION_LOCAL() as db:
        async with _portrait_handoff(db, user_id, asset_url, generation_job_id):
            previous_url = await db.scalar(
                update(AvatarAsset)
                .where(AvatarAsset.user_id == user_id, AvatarAsset.active)
                .values(active=False)
                .returning(AvatarAsset.asset_url)
                .execution_options(synchronize_session=False)
            )
            asset = AvatarAsset(
                user_id=user_id,
                prompt_json=prompt_payload,
                asset_url=asset_url,
                generation_origin_json=origin.model_dump(mode="json") if origin else None,
                active=True,
            )
            await reset_portrait_confirmation(db, user_id)
            db.add(asset)
            await enqueue_asset_cleanup(db, user_id, [previous_url] if previous_url else [])
        # 响应出口在会话外读取制作任务，新建行需先取回关系，否则脱离会话后无法补查。
        await db.refresh(asset)

    if persist and previous_url is not None and previous_url.startswith("temp-media/"):
        delete_portrait_file(previous_url)
    await cleanup_user_assets(user_id)
    return avatar_response(asset)


async def _generate_avatar_step(
    user_id: int,
    *,
    avatar_prompt: str,
    persist: bool,
    feedback: str | None = None,
    request_context: str | None = None,
    reference_image: str | None = None,
    secondary_reference_image: str | None = None,
    image_edit: bool = False,
    revision: AppearanceImageRevision | None = None,
) -> AvatarAssetResponse:
    """先在会话外完成立绘生成，再用一次短写会话提交新的 active AvatarAsset 行。"""
    asset_url, origin, generation_job_id = await _generate_portrait(
        avatar_prompt,
        user_id,
        persist=persist,
        request_context=request_context if request_context is not None else feedback or "",
        reference_image=reference_image,
        secondary_reference_image=secondary_reference_image,
        image_edit=image_edit,
        task=AiTaskKey.appearance,
        revision=revision,
    )
    return await _write_avatar_step(
        user_id,
        asset_url=asset_url,
        origin=origin,
        generation_job_id=generation_job_id,
        avatar_prompt=avatar_prompt,
        style=_DEFAULT_STYLE,
        persist=persist,
        feedback=feedback,
        reference_image=reference_image,
        secondary_reference_image=secondary_reference_image,
    )


def read_portrait_bytes(path: str | None) -> tuple[bytes, str] | None:
    """读取立绘裸路径的字节与类型；文件缺失、过期或不可读时返回 None。"""
    resolved = resolve_asset_reference(path)
    if resolved is None:
        return None
    try:
        return resolved[0].read_bytes(), resolved[1]
    except OSError:
        return None


def delete_portrait_file(path: str | None) -> None:
    """尽力删除立绘文件：temp-media 草稿或 companion-assets 用户资产。"""
    if path and path.startswith("companion-assets/"):
        unlink_companion_asset(path)
        return
    if path and path.startswith("temp-media/"):
        try:
            delete_temp_file(path.removeprefix("temp-media/"))
        except OSError:
            logger.warning("portrait draft cleanup failed", exc_info=True)


async def _require_complete_persona(db: AsyncSession, user_id: int) -> PersonaSnapshot:
    persona = await ensure_persona_snapshot(db, user_id)
    if not persona.is_complete:
        raise PersonaIncompleteError("请先完成引导再生成形象", internal="persona is incomplete")
    return persona


async def _verified_persona(user_id: int) -> tuple[PersonaSnapshot, AvatarAsset | None]:
    async with SESSION_LOCAL() as db:
        persona = await _require_complete_persona(db, user_id)
        current = await get_visual_identity_asset(db, user_id)
        _raise_if_sealed(persona, current)
    return persona, current


def _generation_origin(asset: AvatarAsset | None) -> GenerationOrigin | None:
    return (
        GenerationOrigin.model_validate(asset.generation_origin_json)
        if asset is not None and asset.generation_origin_json
        else None
    )


async def _avatar_description(
    user_id: int, persona: PersonaSnapshot, feedback: str | None, *, has_reference: bool = False
) -> str:
    try:
        return await enhance_avatar_prompt(user_id, persona, feedback=feedback, has_reference=has_reference)
    except (ValidationError, RuntimeError, LLMRuntimeError) as exc:
        raise AvatarGenerationError("形象描述生成失败，请稍后重试", internal=str(exc)) from exc


async def generate_avatar(user_id: int, *, feedback: str | None = None) -> AvatarAssetResponse:
    async with get_avatar_job_lock(user_id):
        persona, _ = await _verified_persona(user_id)
        return await _generate_avatar(user_id, feedback=feedback, persona=persona)


async def _generate_avatar(
    user_id: int,
    *,
    persona: PersonaSnapshot,
    feedback: str | None = None,
    revision: AppearanceImageRevision | None = None,
) -> AvatarAssetResponse:
    return await _generate_avatar_step(
        user_id,
        revision=revision,
        avatar_prompt=await _avatar_description(user_id, persona, feedback),
        request_context=json.dumps(
            [persona.definition_json, persona.personality_tags_json, feedback], ensure_ascii=False, sort_keys=True
        ),
        persist=persona.is_portrait_confirmed,
        feedback=feedback,
    )


async def get_active_avatar_view(db: AsyncSession, user_id: int) -> AvatarAssetResponse | None:
    asset = await get_visual_identity_asset(db, user_id)
    return avatar_response(asset) if asset is not None else None


async def select_avatar(db: AsyncSession, user_id: int, avatar_id: int) -> AvatarAssetResponse:
    """调用方持有头像锁。换用其他头像时撤销确认。"""
    persona = await ensure_persona_snapshot(db, user_id)
    await raise_if_image_sealed(db, user_id, persona)
    asset = await db.scalar(select(AvatarAsset).where(AvatarAsset.id == avatar_id, AvatarAsset.user_id == user_id))
    if asset is None:
        raise AvatarNotFoundError("找不到对应的形象", internal=f"avatar {avatar_id} not found")
    if not asset.active:
        await reset_portrait_confirmation(db, user_id)
    await db.execute(update(AvatarAsset).where(AvatarAsset.user_id == user_id, AvatarAsset.active).values(active=False))
    asset.active = True
    await commit_appearance(db, user_id)
    return avatar_response(asset)


async def list_avatar_history(db: AsyncSession, user_id: int, limit: int = 20) -> list[AvatarAssetResponse]:
    assets = (
        await db.scalars(
            select(AvatarAsset)
            .where(AvatarAsset.user_id == user_id)
            .order_by(AvatarAsset.created_at.desc())
            .limit(limit)
        )
    ).all()
    survivors: list[AvatarAssetResponse] = []
    for asset in assets:
        if _is_orphan_temp_media_asset(asset):
            await db.delete(asset)
            continue
        survivors.append(avatar_response(asset))
    if len(survivors) != len(assets):
        await commit_appearance(db, user_id)
    return survivors


def _is_orphan_temp_media_asset(asset: AvatarAsset) -> bool:
    """仅当所有非空图片均是过期草稿才清理。"""
    paths = [path for path in (asset.asset_url, asset.seed_fullbody_url) if path]
    return bool(paths) and all(
        path.startswith("temp-media/") and resolve_asset_reference(path) is None for path in paths
    )


async def regenerate_avatar(mode: ImageReviseMode, user_id: int, feedback: str | None = None) -> AvatarAssetResponse:
    async with get_avatar_job_lock(user_id):
        persona, current = await _verified_persona(user_id)
        revision = AppearanceImageRevision(mode, _generation_origin(current))
        if mode == "regenerate":
            return await _generate_avatar(user_id, feedback=feedback, revision=revision, persona=persona)
        effective_feedback = (feedback or "").strip()
        if not effective_feedback:
            raise AvatarGenerationError("请先描述要微调的内容")
        # 编辑底图即当前激活头像，成功后照常写入新 AvatarAsset 行。
        if current is None:
            raise AvatarNotFoundError("找不到当前头像，请重新生成")
        edit_uri = await asyncio.to_thread(read_asset_data_uri, current.asset_url)
        if not edit_uri:
            raise AvatarSourceUnreadableError("当前头像文件缺失或无法读取，请重新生成")
        return await _generate_avatar_step(
            user_id,
            avatar_prompt=build_image_edit_prompt(effective_feedback, preserve=EDIT_PRESERVE_AVATAR),
            persist=persona.is_portrait_confirmed,
            feedback=effective_feedback,
            reference_image=edit_uri,
            image_edit=True,
            revision=revision,
        )


async def regenerate_avatar_from_image(
    user_id: int,
    *,
    data: bytes = b"",
    content_type: str = "image/png",
    description: str | None = None,
    presentation_data: bytes | None = None,
    presentation_content_type: str | None = None,
) -> AvatarAssetResponse:
    """以用户图锚定身份重绘头像，第二张图仅参考光线、色调与构图。"""
    async with get_avatar_job_lock(user_id):
        persona, current = await _verified_persona(user_id)
        base_description = await _avatar_description(user_id, persona, description, has_reference=True)
        avatar_prompt = build_avatar_reference_prompt(
            personality="",
            description=base_description,
            feedback=description,
            has_presentation_reference=presentation_data is not None,
        )
        secondary_uri = (
            await asyncio.to_thread(build_data_uri, presentation_data, presentation_content_type or "image/png")
            if presentation_data is not None
            else None
        )
        return await _generate_avatar_step(
            user_id,
            avatar_prompt=avatar_prompt,
            request_context=json.dumps(
                [persona.definition_json, persona.personality_tags_json, description],
                ensure_ascii=False,
                sort_keys=True,
            ),
            revision=AppearanceImageRevision("regenerate", _generation_origin(current)),
            persist=persona.is_portrait_confirmed,
            feedback=description,
            reference_image=await asyncio.to_thread(build_data_uri, data, content_type),
            secondary_reference_image=secondary_uri,
        )


async def finalize_avatar(db: AsyncSession, user_id: int, *, expected_avatar_id: int) -> bool:
    """只转正确认时仍激活的预览头像。全身图单独确认。"""
    asset = await get_visual_identity_asset(db, user_id)
    if asset is None:
        return False
    if asset.id != expected_avatar_id:
        raise AvatarConflictError("当前头像已更新，请重新加载预览后确认")

    if asset.asset_url.startswith("temp-media/"):
        draft = await asyncio.to_thread(read_portrait_bytes, asset.asset_url)
        if draft is None:
            raise AvatarSourceUnreadableError("头像草稿已过期或无法读取，请重新生成")
        new_path = await persist_portrait_bytes(user_id, *draft)
        asset.asset_url = new_path
        await commit_appearance(db, user_id)
    elif await asyncio.to_thread(resolve_asset_reference, asset.asset_url) is None:
        raise AvatarSourceUnreadableError("头像文件缺失或无法读取，请重新生成")
    return True


async def _fetch_fullbody_target(db: AsyncSession, user_id: int, avatar_id: int) -> tuple[AvatarAsset, PersonaSnapshot]:
    asset = await db.scalar(select(AvatarAsset).where(AvatarAsset.id == avatar_id, AvatarAsset.user_id == user_id))
    if asset is None:
        raise AvatarNotFoundError("找不到对应的形象", internal=f"avatar {avatar_id} not found")
    return asset, await ensure_persona_snapshot(db, user_id)


def _resolve_fullbody_identity(asset: AvatarAsset) -> VisualIdentitySnapshot | None:
    if not asset.active:
        raise AvatarNotFoundError("请先选择当前角色的头像")
    if not asset.is_fullbody_confirmed:
        return None
    if not asset.asset_url or not asset.seed_fullbody_url:
        raise VisualIdentityNotReadyError(IDENTITY_NOT_CONFIRMED)
    return VisualIdentitySnapshot(avatar_id=asset.id, revision=asset.identity_revision)


async def _load_fullbody_target(
    user_id: int, avatar_id: int
) -> tuple[AvatarAsset, PersonaSnapshot, VisualIdentitySnapshot | None]:
    async with SESSION_LOCAL() as db:
        asset, persona = await _fetch_fullbody_target(db, user_id, avatar_id)
        identity = _resolve_fullbody_identity(asset)
    return asset, persona, identity


async def _prepare_fullbody_reference(
    user_id: int,
    asset: AvatarAsset,
    persona: PersonaSnapshot,
    identity: VisualIdentitySnapshot | None,
    *,
    feedback: str | None,
    secondary_reference: str | None = None,
    canvas_aspect: str | None = None,
    require_transparent_background: bool = False,
) -> tuple[str, str]:
    reference = await asyncio.to_thread(read_asset_data_uri, asset.seed_fullbody_url if identity else asset.asset_url)
    if not reference:
        raise AvatarSourceUnreadableError("头像缺失或无法读取，请重新生成头像")
    definition = load_persona_definition(persona)
    species = str(definition.get("biological_type") or "").strip()
    outfit_description = ""
    if identity is not None:
        async with SESSION_LOCAL() as db:
            outfit_description = (
                await db.scalar(
                    select(CompanionOutfit.description).where(
                        CompanionOutfit.user_id == user_id,
                        CompanionOutfit.is_initial.is_(True),
                        CompanionOutfit.status == "ready",
                    )
                )
                or ""
            )
    personality = str(definition.get("personality") or "").strip()
    direction = await describe_character_form(
        user_id,
        species=species,
        personality=personality,
        feedback=feedback or "",
        outfit_description=outfit_description,
        reference_images=(reference, secondary_reference) if secondary_reference else (reference,),
        allow_body_change=True,
    )
    prompt = build_fullbody_reference_prompt(
        body_direction=direction,
        species=species,
        gender=definition.get("gender", ""),
        personality=personality,
        feedback=feedback,
        has_user_reference=bool(secondary_reference),
        outfit_description=outfit_description,
        canvas_aspect=canvas_aspect,
        require_transparent_background=require_transparent_background,
    )
    return reference, prompt


async def _install_fullbody_seed(
    user_id: int,
    *,
    avatar_id: int,
    url: str,
    prompt: str | None,
    origin: GenerationOrigin | None = None,
    generation_job_id: int | None = None,
) -> AvatarAssetResponse:
    """仅首次安装，调用方持有头像锁。"""
    async with SESSION_LOCAL() as session, _portrait_handoff(session, user_id, url, generation_job_id):
        target = await get_visual_identity_asset(session, user_id, lock=True)
        if target is None or target.id != avatar_id:
            raise AvatarNotFoundError("当前角色已切换，请重新打开全身参考图")
        if target.is_fullbody_confirmed:
            raise AvatarGenerationError("角色资料正在准备或已更新，请重新加载全身形象")
        previous_url = target.seed_fullbody_url
        payload = dict(target.prompt_json or {})
        if prompt is None:
            payload.pop("fullbody_reference_prompt", None)
        else:
            payload["fullbody_reference_prompt"] = prompt
        target.prompt_json = payload
        target.seed_fullbody_url = url
        target.fullbody_generation_origin_json = origin.model_dump(mode="json") if origin else None
        await enqueue_asset_cleanup(session, user_id, [previous_url] if previous_url else [])
    if previous_url and previous_url != url and previous_url.startswith("temp-media/"):
        delete_portrait_file(previous_url)
    await cleanup_user_assets(user_id)
    return avatar_response(target)


async def generate_fullbody_reference(
    user_id: int,
    *,
    avatar_id: int,
    mode: ImageReviseMode,
    feedback: str | None = None,
    reference_image: bytes | None = None,
    reference_content_type: str | None = None,
    candidate_id: int | None = None,
) -> AvatarAssetResponse | FullbodyCandidateResponse:
    """生成或编辑当前全身种子；已确认身份时产物进入候选，等待采纳。"""
    async with get_avatar_job_lock(user_id):
        asset, persona, identity = await _load_fullbody_target(user_id, avatar_id)
        try:
            await asyncio.to_thread(require_matting_model)
        except VideoProcessError as exc:
            raise FullbodyGenerationError(str(exc), internal=exc.internal or str(exc)) from exc
        effective_feedback = (feedback or "").strip()
        secondary_reference = None
        base_fullbody_url = asset.seed_fullbody_url
        origin_json = asset.fullbody_generation_origin_json
        edit_path = asset.seed_fullbody_url
        if candidate_id is not None:
            if identity is None:
                raise AvatarGenerationError("首次全身形象尚无候选图可调整")
            async with SESSION_LOCAL() as candidate_db:
                candidate = await candidate_db.scalar(
                    select(FullbodyCandidate).where(
                        FullbodyCandidate.id == candidate_id,
                        FullbodyCandidate.user_id == user_id,
                        FullbodyCandidate.avatar_id == avatar_id,
                    )
                )
            if (
                candidate is None
                or candidate.status not in ("ready", "failed")
                or candidate.base_revision != identity.revision
                or candidate.base_fullbody_url != base_fullbody_url
            ):
                raise AvatarGenerationError("全身候选图已变化，请刷新后重试")
            edit_path = candidate.image_url
            origin_json = candidate.generation_origin_json
        revision = AppearanceImageRevision(mode, GenerationOrigin.model_validate(origin_json) if origin_json else None)
        if mode == "edit":
            if reference_image:
                raise AvatarGenerationError("参考图只用于重新生成，微调请先移除参考图")
            if not effective_feedback:
                raise AvatarGenerationError("请先描述要微调的内容")
            reference_uri = await asyncio.to_thread(read_asset_data_uri, edit_path)
            if not reference_uri:
                raise AvatarSourceUnreadableError("上一版全身参考缺失或无法读取，请先重新生成")
            prompt = build_image_edit_prompt(effective_feedback, preserve=EDIT_PRESERVE_FULLBODY)
        else:
            if reference_image:
                secondary_reference = await asyncio.to_thread(
                    build_data_uri, reference_image, reference_content_type or "image/png"
                )
            reference_uri, prompt = await _prepare_fullbody_reference(
                user_id, asset, persona, identity, feedback=effective_feedback, secondary_reference=secondary_reference
            )
        try:
            generated_url, origin, generation_job_id = await _generate_portrait(
                prompt,
                user_id,
                persist=asset.is_fullbody_confirmed,
                request_context=json.dumps(
                    [avatar_id, asset.identity_revision, base_fullbody_url, mode, effective_feedback, candidate_id]
                ),
                reference_image=reference_uri,
                secondary_reference_image=secondary_reference,
                size=FULLBODY_SIZE,
                image_edit=mode == "edit",
                prefer_transparent_background=True,
                task=AiTaskKey.appearance,
                revision=revision,
            )
        except AvatarGenerationError as exc:
            raise FullbodyGenerationError(str(exc), internal=exc.internal) from exc

        if identity is not None:
            return await _save_fullbody_candidate(
                user_id, avatar_id, generated_url, identity, base_fullbody_url, origin, generation_job_id
            )
        return await _install_fullbody_seed(
            user_id,
            avatar_id=avatar_id,
            url=generated_url,
            prompt=prompt,
            origin=origin,
            generation_job_id=generation_job_id,
        )


async def confirm_fullbody_seed(user_id: int, *, avatar_id: int, expected_url: str) -> AvatarAssetResponse:
    """保存用户确认的原图并登记后台准备；确认后可继续引导。"""
    async with get_avatar_job_lock(user_id):
        async with SESSION_LOCAL() as db:
            asset, persona = await _fetch_fullbody_target(db, user_id, avatar_id)
            if not asset.active or not persona.is_portrait_confirmed:
                raise AvatarGenerationError("请先确认当前头像")
            if asset.is_fullbody_confirmed:
                return avatar_response(asset)
            original_avatar_url = asset.asset_url
            original_seed_url = asset.seed_fullbody_url
        if (
            original_avatar_url.startswith("temp-media/")
            or await asyncio.to_thread(resolve_asset_reference, original_avatar_url) is None
        ):
            raise AvatarSourceUnreadableError("头像文件缺失或尚未确认，请重新确认头像")
        if not original_seed_url or normalize_asset_reference(expected_url) != original_seed_url:
            raise AvatarSourceUnreadableError("全身形象已变更，请重新加载后确认")
        seed = await asyncio.to_thread(read_portrait_bytes, original_seed_url)
        if seed is None:
            raise AvatarSourceUnreadableError("全身形象缺失或已过期，请重新生成")
        seed_path: str | None = None
        if original_seed_url.startswith("temp-media/"):
            seed_path = await persist_portrait_bytes(user_id, seed[0], seed[1])
        async with SESSION_LOCAL() as db:
            asset = await get_visual_identity_asset(db, user_id, lock=True)
            persona = await lock_persona_snapshot(db, user_id)
            if (
                asset is None
                or asset.id != avatar_id
                or not persona.is_portrait_confirmed
                or asset.is_fullbody_confirmed
                or asset.asset_url != original_avatar_url
                or asset.seed_fullbody_url != original_seed_url
            ):
                raise AvatarGenerationError("形象已变更，请重新加载后确认")
            asset.seed_fullbody_url = seed_path or original_seed_url
            await initialize_visual_identity(db, asset)
            await commit_appearance(db, user_id)
        return avatar_response(asset)


async def prepare_initial_fullbody(user_id: int, *, preparation_id: str) -> bool:
    """确认原图保持不变；透明结果只写入默认造型。"""
    async with SESSION_LOCAL() as db:
        asset = await get_visual_identity_asset(db, user_id)
        if asset is None or asset.preparation_job is None or asset.preparation_job.preparation_id != preparation_id:
            return False
        job = asset.preparation_job
        if asset.identity_revision != job.identity_revision or asset.seed_fullbody_url != job.body_source_path:
            return False
        initial_outfit = await initial_outfit_snapshot(db, user_id)
        if initial_outfit is not None and initial_outfit.fullbody_url:
            return True
        source_path, avatar_id, revision = job.body_source_path, asset.id, asset.identity_revision
    seed = await run_blocking(read_portrait_bytes, source_path)
    if seed is None:
        raise AvatarSourceUnreadableError("全身形象原图缺失，请重新提供全身图片")
    try:
        prepared = await run_blocking(prepare_transparent_image, seed[0], require_clean_edges=False)
    except VideoProcessError as exc:
        raise AvatarGenerationError(str(exc), internal=exc.internal or str(exc)) from exc
    async with get_avatar_job_lock(user_id), SESSION_LOCAL() as db:
        asset = await get_visual_identity_asset(db, user_id, lock=True)
        if (
            asset is None
            or asset.id != avatar_id
            or asset.identity_revision != revision
            or asset.preparation_job is None
            or asset.preparation_job.preparation_id != preparation_id
        ):
            return False
        outfit = await db.scalar(
            select(CompanionOutfit).where(CompanionOutfit.user_id == user_id, CompanionOutfit.is_initial.is_(True))
        )
        if outfit is not None and outfit.fullbody_url:
            return True
        if outfit is None:
            outfit = CompanionOutfit(
                user_id=user_id,
                name="默认外观",
                fullbody_url="",
                status="ready",
                is_initial=True,
                source_json=OutfitSource(identity_reference_path=source_path, identity_revision=revision).dump(),
            )
            db.add(outfit)
            await flush_appearance(db, user_id)
        outfit_path = await persist_portrait_bytes(
            user_id, prepared, "image/png", directory=outfit_asset_directory(outfit.id)
        )
        outfit.fullbody_url = outfit_path
        outfit.description_status = "pending"
        emit_ws_event(db, user_id=user_id, event_type="companion.outfit.updated", payload={"outfit_id": outfit.id})
        await commit_appearance(db, user_id)
    await cleanup_user_assets(user_id)
    return True


async def prepare_fullbody_prompt(
    user_id: int,
    *,
    avatar_id: int,
    feedback: str | None = None,
    reference_image: bytes | None = None,
    reference_content_type: str | None = None,
) -> ImagePromptResponse:
    """自备图与 AI 使用相同的视觉判断和全身模板。"""
    asset, persona, identity = await _load_fullbody_target(user_id, avatar_id)
    secondary = (
        await asyncio.to_thread(build_data_uri, reference_image, reference_content_type or "image/png")
        if reference_image
        else None
    )
    _, prompt = await _prepare_fullbody_reference(
        user_id,
        asset,
        persona,
        identity,
        feedback=feedback,
        secondary_reference=secondary,
        canvas_aspect=FULLBODY_ASPECT,
        require_transparent_background=True,
    )
    references = [
        ImagePromptReference(
            role="fullbody" if identity else "avatar",
            url=re_sign_bare_path(asset.seed_fullbody_url if identity else asset.asset_url),
        )
    ]
    if secondary:
        references.append(ImagePromptReference(role="appearance", url=None))
    return ImagePromptResponse(prompt=prompt, references=references)


async def adopt_fullbody_seed(
    user_id: int, *, avatar_id: int, data: bytes, content_type: str
) -> AvatarAssetResponse | FullbodyCandidateResponse:
    """安装用户确认的全身图；未确认身份时保留草稿，已确认时不改变既有外观。"""
    if not data:
        raise ValueError("image data is required")
    async with get_avatar_job_lock(user_id):
        async with SESSION_LOCAL() as db:
            asset, _ = await _fetch_fullbody_target(db, user_id, avatar_id)
            identity = _resolve_fullbody_identity(asset)
        if identity is None:
            url = await persist_portrait_or_draft(data, user_id, content_type, persist=asset.is_fullbody_confirmed)
            return await _install_fullbody_seed(user_id, avatar_id=avatar_id, url=url, prompt=None)
        try:
            data = await asyncio.to_thread(prepare_transparent_image, data, require_clean_edges=False)
        except VideoProcessError as exc:
            raise AvatarGenerationError(str(exc), internal=exc.internal or str(exc)) from exc
        url = await persist_portrait_or_draft(data, user_id, "image/png", persist=asset.is_fullbody_confirmed)
        return await _save_fullbody_candidate(user_id, avatar_id, url, identity, asset.seed_fullbody_url)


async def adopt_avatar_seed(user_id: int, *, data: bytes, content_type: str) -> AvatarAssetResponse:
    async with get_avatar_job_lock(user_id):
        if not data:
            raise ValueError("image data is required")
        persona, _ = await _verified_persona(user_id)
        persist = persona.is_portrait_confirmed
        return await _write_avatar_step(
            user_id,
            asset_url=await persist_portrait_or_draft(data, user_id, content_type, persist=persist),
            avatar_prompt="用户上传头像",
            style="custom",
            persist=persist,
        )


async def prepare_avatar_prompt(
    user_id: int, *, feedback: str | None = None, has_reference: bool = False
) -> ImagePromptResponse:
    persona, _ = await _verified_persona(user_id)
    prompt = await enhance_avatar_prompt(user_id, persona, feedback=feedback, has_reference=has_reference)
    references: list[ImagePromptReference] = []
    if has_reference:
        prompt = build_avatar_reference_prompt(personality="", description=prompt, feedback=feedback)
        references.append(ImagePromptReference(role="appearance", url=None))
    return ImagePromptResponse(prompt=prompt, references=references)


async def retry_initial_preparation(
    db: AsyncSession, user_id: int, avatar_id: int, expected_revision: int
) -> AvatarAssetResponse:
    asset = await get_visual_identity_asset(db, user_id, lock=True)
    if (
        asset is None
        or asset.id != avatar_id
        or asset.identity_revision != expected_revision
        or asset.preparation_job is None
    ):
        raise AvatarConflictError("确认形象已更新，请刷新后重试")
    if asset.preparation_job.state in ("failed", "paused", "unknown"):
        asset.preparation_job.state, asset.preparation_job.error = "queued", None
        emit_preparation_updated(db, user_id, avatar_id)
        await commit_appearance(db, user_id)
    return avatar_response(asset)


async def fullbody_review_view(user_id: int, job_id: int) -> MediaJobView:
    async with SESSION_LOCAL() as db:
        pair = (
            await db.execute(
                select(FullbodyReviewJob, FullbodyCandidate)
                .outerjoin(FullbodyCandidate, FullbodyCandidate.id == FullbodyReviewJob.candidate_id)
                .where(FullbodyReviewJob.id == job_id, FullbodyReviewJob.user_id == user_id)
            )
        ).one_or_none()
        if pair is None:
            raise RequestError(status_code=404, message="找不到全身检查任务")
        job, candidate = pair
        report_data = candidate.review_json if candidate else {}
        report = IdentityReview.model_validate(report_data["report"]) if report_data.get("report") else None
        candidate_key = candidate_review_key(job.source_key)
        review = (
            VisualReview(
                required=("identity",),
                identity=ReviewDecision(verdict=report.verdict, reason=report.reason),
                status=report.status,
                evidence=report.evidence,
            )
            if report
            else None
        )
        if report_data.get("manual_review"):
            review = VisualReview.model_validate(report_data["manual_review"])
        basis = review_basis(review, None, candidate_key)
        return single_slot_review_view(
            job,
            media_id=str(job.candidate_id),
            review=review,
            basis_id=basis,
            candidate_key=candidate_key,
            preview_url=re_sign_bare_path(
                candidate.image_url if candidate else (job.checkpoint or {}).get("candidate_path")
            ),
            can_review=job.stage == "review_pending"
            and candidate is not None
            and (report is None or report.verdict == "review" and report.status != "blocked"),
            candidates=await manual_candidate_views(
                [MediaCandidate(path=candidate.image_url, attempt=0, review=review)], identity_design=True
            )
            if candidate
            else [],
            error=candidate.error if candidate else None,
        )


async def recover_fullbody_reviews() -> None:
    async with SESSION_LOCAL.begin() as db:
        review, image = FullbodyReviewJob, FullbodyCandidate
        rows = await db.execute(
            select(review, image)
            .outerjoin(image, image.id == review.candidate_id)
            .options(defer(review.checkpoint), defer(image.generation_origin_json))
            .where(review.state == "running")
        )
        now = utc_now()
        for job, candidate in rows:
            job.updated_at = now
            if candidate is None or candidate.status in ("accepted", "rejected"):
                job.finish(accepted=candidate is not None and candidate.status == "accepted")
            elif candidate.status == "ready":
                job.state, job.stage = "paused", "confirmation"
            else:
                job.state, job.stage = "paused", "review_pending"
                job.error = "图片检查已中断，候选和原依据已保留"
                # 报告和证据绑定由候选持有。中断只补任务号，不改动文件引用。
                candidate.review_json = {**candidate.review_json, "job_id": job.id}
                candidate.status, candidate.error, candidate.updated_at = "pending", job.error, now
