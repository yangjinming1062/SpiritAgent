import asyncio
import base64
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from infrastructure.ai.error_classifier import (
    ClassifiedError,
    FailoverReason,
    LlmCallBlockedError,
    classify_api_error,
    is_content_policy_error_message,
)
from infrastructure.ai.llm_client import MissingLlmConfigError, resolve_provider_chain
from infrastructure.ai.llm_fallback import execute_with_fallback
from infrastructure.ai.media_guidance import CHARACTER_ACTIVITY_POSE
from infrastructure.ai.models import ModelModality
from infrastructure.ai.prompt_engineer import chat
from infrastructure.ai.providers._size_aspect import SIZE_TO_ASPECT
from infrastructure.ai.providers.base import (
    ImageGenProvider,
    ImageGenRequest,
    ImageGenResult,
    ProviderConfig,
    ServiceType,
)
from infrastructure.ai.providers.registry import providers_supporting, resolve
from infrastructure.ai.selection import GenerationOrigin
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.assets import asset_store
from infrastructure.assets.asset_store import save_companion_asset_async, sniff_media_ext
from infrastructure.assets.media_download import download_media_result
from infrastructure.constants import REMOTE_ASSET_DOWNLOAD_MAX_BYTES
from infrastructure.database import SESSION_LOCAL
from infrastructure.logger import get_logger
from infrastructure.text import parse_llm_json
from infrastructure.video_processing.ffmpeg import VideoProcessError
from infrastructure.video_processing.matting import require_matting_model
from sqlalchemy.ext.asyncio import AsyncSession

from features.media.prompts import IMAGE_OPAQUE_BACKGROUND, IMAGE_TRANSPARENT_BACKGROUND, MODERATION_SANITIZATION_PROMPT
from features.media.review_contracts import ReviewPendingError

logger = get_logger(__name__)


class ImageGenerationError(Exception):
    """生图执行失败；str(exc) 可给工具 JSON / 调用方展示。"""

    def __init__(
        self,
        message: str,
        *,
        internal: str | None = None,
        result_unknown: bool = False,
        can_fallback: bool = False,
        size_mismatch: bool = False,
    ) -> None:
        super().__init__(message)
        self.internal = internal or message
        self.result_unknown = result_unknown
        self.can_fallback = can_fallback
        self.size_mismatch = size_mismatch
        self.classified: ClassifiedError | None = None


async def _sanitize_prompt_for_moderation(
    user_id: int, prompt: str, task: AiTaskKey, before_submit: Callable[[], Awaitable[None]] | None
) -> str:
    """合规改写被审核拒绝的提示词，失败时返回原文；沿发起流水线的任务链。"""
    try:
        raw = await chat(user_id, MODERATION_SANITIZATION_PROMPT, prompt, task=task, before_submit=before_submit)
        payload = parse_llm_json(raw)
        sanitized = payload.get("prompt") if isinstance(payload, dict) and set(payload) == {"prompt"} else None
        if isinstance(sanitized, str) and sanitized.strip():
            return sanitized.strip()
        if payload == {"prompt": None}:
            logger.info("prompt sanitization declined by model; keeping original prompt", extra={"user_id": user_id})
        else:
            logger.warning(
                "prompt sanitization output invalid; keeping original prompt",
                extra={"user_id": user_id, "output_chars": len(raw)},
            )
        return prompt
    except LlmCallBlockedError:
        raise
    except Exception:
        # 失败回退到原文属设计意图：内容审核改写是可选优化；保留 exc_info 供排查 LLM/网络层问题。
        logger.warning(
            "prompt sanitization LLM call failed; falling back to original prompt",
            extra={"user_id": user_id},
            exc_info=True,
        )
        return prompt


async def generate_with_moderation_retry[T](
    user_id: int,
    prompt: str,
    generate: Callable[[str], Awaitable[T]],
    *,
    task: AiTaskKey,
    before_submit: Callable[[], Awaitable[None]] | None = None,
) -> T:
    """命中内容审核时用合规改写后的提示词重试一次；结果未知或改写无变化时保留原错误。"""
    try:
        return await generate(prompt)
    except ImageGenerationError as exc:
        if exc.result_unknown or not is_content_policy_error_message(exc.internal):
            raise
        logger.info("image generation blocked by moderation, sanitizing prompt", extra={"user_id": user_id})
        sanitized = await _sanitize_prompt_for_moderation(user_id, prompt, task, before_submit)
        if sanitized == prompt:
            raise
        first_internal = exc.internal
    try:
        return await generate(sanitized)
    except ImageGenerationError as exc:
        if not is_content_policy_error_message(exc.internal):
            raise
        raise ImageGenerationError(
            "生成请求被内容审核拦截，请调整描述后重试", internal=f"original: {first_internal}; retry: {exc.internal}"
        ) from exc


class ImageReviewUnavailableError(ImageGenerationError, ReviewPendingError):
    """已保存候选尚未完成画面核查；仅重试分析，不重新提交生图。"""


class ImageResultDownloadError(ImageGenerationError):
    """已取得供应商图片地址，继续原下载；不再提交生成。"""


@dataclass(frozen=True)
class ResolvedImageGenChain:
    """保留配置顺序的可用模型及能力诊断。"""

    providers: list[ProviderConfig]
    error: str | None


async def resolve_image_gen_chain(
    db: AsyncSession,
    user_id: int,
    *,
    task: AiTaskKey,
    has_reference: bool,
    image_edit: bool = False,
    multiple_references: bool = False,
    prompt_chars: int = 0,
    environment_reference: bool = False,
) -> ResolvedImageGenChain:
    """按参考图/图像编辑能力过滤 image_gen 链；给出 ``prompt_chars`` 时跳过提示词放不下的供应商。"""
    full = await resolve_provider_chain(db, user_id, "image_gen", task=task)

    def _fits(cfg: ProviderConfig) -> bool:
        limit = resolve(ServiceType.image_gen, cfg.provider_name).max_prompt_chars
        return limit is None or prompt_chars <= limit

    def _capable(name: str) -> bool:
        cls = resolve(ServiceType.image_gen, name)
        if not has_reference:
            return True
        if environment_reference and not cls.supports_environment_reference_image:
            return False
        if image_edit and not cls.supports_image_edit:
            return False
        if not image_edit and not cls.supports_reference_image:
            return False
        return not multiple_references or cls.supports_multiple_reference_images

    capable = [
        c
        for c in full
        if _fits(c) and _capable(c.provider_name) and (not has_reference or ModelModality.image in c.input_modalities)
    ]
    if not full or (capable == full and not has_reference):
        return ResolvedImageGenChain(full, None)
    if not any(_fits(c) for c in full):
        limit = max(resolve(ServiceType.image_gen, c.provider_name).max_prompt_chars or 0 for c in full)
        return ResolvedImageGenChain(
            [],
            f"提示词共 {prompt_chars} 字符，超过当前图片生成供应商的上限（{limit} 字符），请缩短描述或启用其他供应商",
        )
    if not capable:
        # 可选供应商按能力声明列出，随注册与能力位变化，不手写名单。
        names = " / ".join(name for name in providers_supporting(ServiceType.image_gen) if _capable(name))
        action = (
            "环境参考图"
            if environment_reference
            else "分别输入两张参考图"
            if multiple_references
            else "图像编辑"
            if image_edit
            else "以图生图"
        )
        hint = f"请启用 {names} 其中之一" if names else "请配置具备该能力的供应商"
        return ResolvedImageGenChain(capable, f"当前图片生成供应商均不支持{action}，{hint}")
    return ResolvedImageGenChain(capable, None)


async def image_generation_block_reason(
    db: AsyncSession, user_id: int, *, task: AiTaskKey, has_reference: bool, image_edit: bool = False
) -> str | None:
    """新制作的工具目录与受理共用任务供应链，已保存结果可独立读取或续审。"""
    try:
        chain = await resolve_image_gen_chain(
            db,
            user_id,
            task=task,
            has_reference=has_reference,
            image_edit=image_edit,
            environment_reference=task == AiTaskKey.scene,
        )
    except MissingLlmConfigError as exc:
        return str(exc)
    return None if chain.providers else chain.error or "尚未配置可用的图片生成模型"


async def _persist_user_asset_async(data: bytes, user_id: int, directory: str) -> str:
    ext = sniff_media_ext(data)
    if ext not in ("png", "jpg", "webp", "gif"):
        raise ImageGenerationError("图片生成服务返回了无效的图片数据，请重试")
    return await save_companion_asset_async(data, user_id=user_id, label="chat_image", ext=ext, directory=directory)


@dataclass(frozen=True)
class GeneratedImages:
    urls: list[str]
    origin: GenerationOrigin


async def generate_images(
    prompt: str,
    *,
    user_id: int,
    task: AiTaskKey,
    size: str = "1024x1024",
    n: int = 1,
    reference_image: str | None = None,
    secondary_reference_image: str | None = None,
    environment_reference_image: str | None = None,
    composition_reference_image: str | None = None,
    persist_user_assets: bool = False,
    storage_directory: str | None = None,
    image_edit: bool = False,
    provider_config: ProviderConfig | None = None,
    noise_seeds: tuple[int, ...] = (),
    recompose_pose: bool = False,
    composition_goal: str | None = None,
    pose_goal: str | None = None,
    independent_layout: bool = False,
    background: str | None = None,
    prefer_transparent_background: bool = False,
    aspect_ratio: str | None = None,
    resolution: str | None = None,
    exact_size: bool = False,
) -> GeneratedImages:
    """按供应商能力生成图片；透明优先请求的实际 alpha 由消费方校验和处理。"""
    persist_directory = ""
    if persist_user_assets:
        if not storage_directory:
            raise ValueError("persisted image requires a storage directory")
        persist_directory = storage_directory
    if composition_reference_image and environment_reference_image:
        raise ImageGenerationError("同一次图片生成只接受一张构图参考图")
    context_image = composition_reference_image or environment_reference_image
    if image_edit and context_image:
        raise ImageGenerationError("图像编辑的环境须来自底图", internal="image_edit with environment reference")
    try:
        if (secondary_reference_image or context_image) and not reference_image:
            raise ImageGenerationError("第二参考图需要同时提供身份参考图")

        def _provider_prompt(provider_name: str) -> str:
            shot = (
                f"{prompt}\n{CHARACTER_ACTIVITY_POSE}"
                if pose_goal and not image_edit and provider_name != "local"
                else prompt
            )
            if not prefer_transparent_background:
                return shot
            native_alpha = resolve(ServiceType.image_gen, provider_name).supports_transparent_background
            return shot + "\n" + (IMAGE_TRANSPARENT_BACKGROUND if native_alpha else IMAGE_OPAQUE_BACKGROUND)

        if provider_config is not None:
            provider_cls = resolve(ServiceType.image_gen, provider_config.provider_name)
            if background == "transparent" and not provider_cls.supports_transparent_background:
                raise ImageGenerationError(
                    "当前图片生成供应商不支持原生透明背景",
                    internal=f"{provider_config.provider_name} does not support transparent output",
                )
            # 冻结链在调用前才补全提示词（如背景说明），按实际发送的长度核对该家上限，超出时可换下一家。
            limit = provider_cls.max_prompt_chars
            prompt_chars = len(_provider_prompt(provider_config.provider_name))
            if limit is not None and prompt_chars > limit:
                raise ImageGenerationError(
                    "提示词超过当前图片生成供应商的长度上限",
                    internal=f"{provider_config.provider_name} prompt {prompt_chars} chars > {limit}",
                    can_fallback=True,
                )
            chain, err = [provider_config], None
        else:
            async with SESSION_LOCAL() as db:
                resolved = await resolve_image_gen_chain(
                    db,
                    user_id,
                    task=task,
                    has_reference=bool(reference_image),
                    image_edit=image_edit,
                    multiple_references=bool(secondary_reference_image or context_image),
                    environment_reference=bool(context_image),
                    prompt_chars=len(prompt),
                )
                chain, err = resolved.providers, resolved.error
            if not err and chain and (prefer_transparent_background or pose_goal):
                chain = [
                    config
                    for config in chain
                    if (limit := resolve(ServiceType.image_gen, config.provider_name).max_prompt_chars) is None
                    or len(_provider_prompt(config.provider_name)) <= limit
                ]
                if not chain:
                    err = "提示词超过当前图片生成供应商的长度上限，请缩短描述或启用其他供应商"
        if err:
            logger.warning("image generation chain error", extra={"error": err, "user_id": user_id})
            raise ImageGenerationError(err, internal=err)
        active_provider: str | None = None
        request_aspect = aspect_ratio
        if request_aspect is None and not exact_size:
            request_aspect = size if ":" in size else SIZE_TO_ASPECT.get(size)

        async def _generate_call(p: ImageGenProvider) -> tuple[ImageGenResult, GenerationOrigin, str]:
            nonlocal active_provider
            active_provider = p.config.provider_name
            request_background = background
            if prefer_transparent_background:
                try:
                    await asyncio.to_thread(require_matting_model)
                except VideoProcessError as exc:
                    raise ImageGenerationError(str(exc), internal=exc.internal) from exc
                request_background = "transparent" if p.supports_transparent_background else None
            result = await p.generate(
                ImageGenRequest(
                    prompt=_provider_prompt(p.config.provider_name),
                    noise_seeds=noise_seeds,
                    recompose_pose=recompose_pose,
                    composition_goal=composition_goal,
                    pose_goal=pose_goal,
                    independent_layout=independent_layout,
                    size=size,
                    aspect_ratio=request_aspect,
                    resolution=resolution,
                    exact_size=exact_size,
                    n=n,
                    reference_image=reference_image,
                    secondary_reference_image=secondary_reference_image,
                    environment_reference_image=environment_reference_image,
                    composition_reference_image=composition_reference_image,
                    image_edit=image_edit,
                    response_format="b64" if persist_user_assets else "url",
                    background="transparent" if request_background == "transparent" else None,
                )
            )
            if not any(asset.url or asset.b64 for asset in result.images):
                error = ImageGenerationError("图片生成服务返回空结果", can_fallback=True)
                error.classified = ClassifiedError(FailoverReason.empty_result, None, str(error))
                raise error
            return result, GenerationOrigin.from_config(p.config), p.config.base_url

        result, origin, service_base_url = await execute_with_fallback(
            chain, ImageGenProvider, _generate_call, user_id=user_id
        )
    except (ImageGenerationError, LlmCallBlockedError):
        raise
    except MissingLlmConfigError as e:
        logger.warning("image generation missing config", extra={"error": str(e), "user_id": user_id})
        raise ImageGenerationError("图片生成服务未配置", internal=str(e)) from e
    except Exception as e:
        logger.exception("image generation failed", extra={"user_id": user_id})
        classified = classify_api_error(e)
        unknown = classified.reason == FailoverReason.result_unknown
        if unknown:
            message = "图片生成结果未知，请核对供应商任务后再决定是否重做"
        elif classified.reason == FailoverReason.content_policy_blocked:
            message = "图片生成未通过服务审核，请调整要求后重试"
        else:
            message = "图片生成失败，请稍后重试"
        error = ImageGenerationError(
            message, internal=str(e), result_unknown=unknown, can_fallback=classified.should_fallback
        )
        error.classified = classified
        raise error from e

    urls: list[str] = []
    try:
        for asset in result.images:
            if asset.url:
                if persist_user_assets:
                    # 已知成品只重试下载；转存位于生成回退之外，失败不再提交供应商。
                    data = await download_media_result(
                        asset.url, max_bytes=REMOTE_ASSET_DOWNLOAD_MAX_BYTES, service_base_url=service_base_url
                    )
                    urls.append(await _persist_user_asset_async(data, user_id, persist_directory))
                else:
                    urls.append(asset.url)
            elif asset.b64 is not None:
                if not asset.b64:
                    logger.warning("image asset has empty b64; skipping", extra={"mime": asset.mime})
                    continue
                if persist_user_assets:
                    data = await asyncio.to_thread(base64.b64decode, asset.b64)
                    urls.append(await _persist_user_asset_async(data, user_id, persist_directory))
                else:
                    urls.append(f"data:{asset.mime or 'image/jpeg'};base64,{asset.b64}")
    except BaseException as exc:
        if persist_user_assets:
            for url in urls:
                await asyncio.to_thread(asset_store.unlink_companion_asset, url)
        if not isinstance(exc, Exception) or isinstance(exc, ImageGenerationError):
            raise
        logger.warning("generated image storage failed", extra={"user_id": user_id}, exc_info=True)
        raise ImageGenerationError("生成图片无法保存，请稍后重试", internal=str(exc)) from exc
    logger.info(
        "Generated images",
        extra={
            "image_count": len(urls),
            "prompt_chars": len(prompt),
            "provider": active_provider,
            "model": origin.model,
            "reference_count": sum(
                bool(ref) for ref in (reference_image, secondary_reference_image, environment_reference_image)
            ),
            "image_edit": image_edit,
            "user_id": user_id,
        },
    )
    return GeneratedImages(urls=urls, origin=origin)
