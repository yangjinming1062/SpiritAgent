"""聊天图片请求、实际验图与按版本修正。"""

import asyncio
import hashlib
import json
from dataclasses import asdict, dataclass, replace
from typing import Literal, get_args
from uuid import uuid4

from features.appearance.avatar_service import AvatarGenerationError
from features.appearance.visual_identity import (
    build_plain_image_prompt,
    build_self_image_inputs,
    load_self_visual_context,
)
from features.conversation.prompts import CHAT_IMAGE_CORRECTION_PREFIX
from features.media.image_generation import ImageGenerationError
from features.media.image_jobs import produce_image_batch
from features.media.review_views import IMAGE_JOB_MAX_SLOTS
from features.media.turn_state import ImagePlan, MediaArtifact, MediaInspection, MediaTurnState
from features.visuals.queries import actual_presentation_snapshot, current_outfit_reference
from infrastructure.ai.prompt_engineer import VisualReasoningError, vision_chat
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.assets import asset_store
from infrastructure.assets.asset_store import build_data_uri
from infrastructure.assets.paths import parse_companion_asset_path
from infrastructure.logger import get_logger
from infrastructure.text import parse_llm_json, tool_error
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from runtime.tools.prompts import MEDIA_INSPECTION_INSTRUCTIONS

logger = get_logger(__name__)

ImageAspectRatio = Literal["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"]
IMAGE_ASPECT_RATIOS: tuple[str, ...] = get_args(ImageAspectRatio)


class ImageRequest(BaseModel):
    """一次 image_generate 调用：同一描述的 n 张图片，字段说明在工具 schema。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    prompt: str = Field(min_length=1, max_length=16000)
    subject: Literal["self"] | None = None
    aspect_ratio: ImageAspectRatio = "1:1"
    n: int = Field(default=1, ge=1, le=IMAGE_JOB_MAX_SLOTS, strict=True)
    outfit_override: str | None = Field(default=None, max_length=8000)


class InspectionResult(BaseModel):
    model_config = ConfigDict(extra="forbid")

    verdict: Literal["pass", "revise", "stalled"]
    issues: list[str] = Field(max_length=8)


@dataclass(frozen=True)
class ImageSlotResult:
    status: Literal["pending", "ready", "failed", "result_unknown"]
    url: str | None = None
    identity_verdict: str | None = None
    error: str | None = None
    job_id: int | None = None
    media_id: str | None = None


async def _freeze_plan(request: ImageRequest, user_id: int) -> ImagePlan:
    if request.subject != "self":
        return ImagePlan(
            request=request.model_dump_json(),
            prompt=build_plain_image_prompt(request.prompt),
            goal=request.prompt,
            size=request.aspect_ratio,
        )
    presentation = await actual_presentation_snapshot(user_id)
    visual_plan = await load_self_visual_context(
        user_id, presentation, await current_outfit_reference(user_id), outfit_override=request.outfit_override
    )
    inputs = build_self_image_inputs(visual_plan, request.prompt)
    return ImagePlan(
        request=request.model_dump_json(),
        prompt=inputs.prompt,
        performance_context=visual_plan.context.performance_context,
        goal="\n".join(filter(None, (request.prompt, request.outfit_override))),
        size=request.aspect_ratio,
        subject="self",
        reference_image=inputs.reference_image,
        secondary_reference_image=inputs.secondary_reference_image,
        identity_json=inputs.identity.model_dump_json(),
        identity_reference_mode=inputs.identity_reference_mode,
    )


async def _generate_batch(
    plan: ImagePlan,
    user_id: int,
    directory: str,
    task: AiTaskKey,
    n: int,
    *,
    turn: MediaTurnState,
    media_ids: list[str],
    parent_media_id: str | None = None,
) -> list[ImageSlotResult]:
    key = hashlib.sha256((plan.request + str(n) + (parent_media_id or "")).encode()).hexdigest()
    result = await produce_image_batch(
        user_id,
        turn.session_id,
        turn.artifacts[media_ids[0]].source_user_message_id or turn.source_message_id,
        plan,
        media_ids,
        directory=directory,
        task=task,
        request_id=f"chat-image:{turn.request_scope}:{turn.artifacts[media_ids[0]].source_user_message_id or turn.source_message_id}:{key}",
        request_scope=turn.request_scope,
        goal_ids=[turn.artifacts[media_id].goal_id for media_id in media_ids],
        parent_media_id=parent_media_id,
        parent_image=turn.artifacts[parent_media_id].url if parent_media_id else None,
    )
    return [
        ImageSlotResult(
            status=slot.status,
            url=asset_store.normalize_asset_reference(slot.url) or None,
            identity_verdict=slot.review.identity.verdict if slot.review and slot.review.identity else None,
            error=slot.error,
            job_id=result.id,
            media_id=slot.media_id,
        )
        for slot in result.slots
    ]


def _artifact_failure(exc: BaseException) -> tuple[str, str]:
    """异常 → (状态, 文案)：初次合批与单张重做共用同一映射契约。"""
    if isinstance(exc, asyncio.CancelledError):
        return "result_unknown", "生成已取消，结果尚未核实；不要重复提交"
    if isinstance(exc, ImageGenerationError):
        return ("result_unknown" if exc.result_unknown else "failed"), str(exc)
    return "result_unknown", "生成结果尚未核实，请勿重复提交"


def _fail_all(artifacts: list[MediaArtifact], status: str, error: str) -> None:
    for artifact in artifacts:
        artifact.status, artifact.error = status, error


async def _produce(
    state: MediaTurnState, artifact: MediaArtifact, plan: ImagePlan, *, parent_media_id: str | None = None
) -> None:
    try:
        result = (
            await _generate_batch(
                plan,
                state.user_id,
                state.asset_directory,
                AiTaskKey(state.task),
                1,
                turn=state,
                media_ids=[artifact.media_id],
                parent_media_id=parent_media_id,
            )
        )[0]
        if result.media_id and result.media_id != artifact.media_id:
            state.artifacts.pop(artifact.media_id, None)
            artifact.media_id = result.media_id
            state.artifacts[artifact.media_id] = artifact
            state.current_versions[artifact.goal_id] = artifact.media_id
        artifact.url, artifact.identity_verdict, artifact.status, artifact.error, artifact.job_id = (
            result.url,
            result.identity_verdict,
            result.status,
            result.error,
            result.job_id,
        )
    except asyncio.CancelledError as exc:
        artifact.status, artifact.error = _artifact_failure(exc)
        raise
    except ImageGenerationError as exc:
        artifact.status, artifact.error = _artifact_failure(exc)
    except Exception as exc:
        artifact.status, artifact.error = _artifact_failure(exc)
        raise


def _delivery_hint(state: MediaTurnState) -> str:
    """图片就绪后的下一步：交付由最终回复完成，模型不必再调用工具。"""
    if state.structured_reply:
        return (
            "Put each ready image in its own final-reply bubble. A pending image with a task_id can have one "
            "reference for later delivery. Select one version per goal."
        )
    return "Ready images are attached to your reply automatically; describe the result briefly."


def _call_result(state: MediaTurnState, media_ids: list[str], *, reused: bool = False) -> str:
    """返回逐槽结果；已有任务的待完成图片可交付等待卡。"""
    media = [state.artifacts[media_id].tool_view() for media_id in media_ids]
    ready = any(item["status"] == "ready" for item in media)
    payload: dict[str, object] = {
        "success": ready or any(item["status"] == "pending" and "task_id" in item for item in media),
        "accepted": True,
        "complete": bool(media) and all(item["status"] == "ready" for item in media),
        "requested_count": len(media),
        "ready_count": sum(item["status"] == "ready" for item in media),
        "media": media,
    }
    if reused:
        payload["reused"] = True
    if ready:
        payload["next"] = _delivery_hint(state)
    elif any(item["status"] == "pending" for item in media):
        payload["next"] = (
            "The accepted images are still being prepared. The original request will receive the available results."
        )
    else:
        payload["error"] = next((item["error"] for item in media if item.get("error")), "图片生成失败")
    return json.dumps(payload, ensure_ascii=False)


def _validation_message(exc: ValidationError) -> str:
    return "图片请求参数无效：" + "；".join(
        f"{'.'.join(str(part) for part in error['loc'])}：{error['msg']}"
        for error in exc.errors(include_input=False, include_url=False, include_context=False)
    )


async def generate_chat_images(arguments: dict, state: MediaTurnState) -> str:
    """生成同一描述的 n 张图片，同回合重复请求复用已有任务及其槽位。"""
    try:
        request = ImageRequest.model_validate(arguments)
    except ValidationError as exc:
        return tool_error(_validation_message(exc))
    if request.outfit_override and request.subject != "self":
        return tool_error("outfit_override 仅用于 subject='self' 的本人出镜图片")
    key = f"{state.source_message_id}:{request.model_dump_json()}"
    async with state.lock:
        if (media_ids := state.image_requests.get(key)) is not None:
            return _call_result(state, media_ids, reused=True)
        artifacts: list[MediaArtifact] = []
        for _ in range(request.n):
            media_id = uuid4().hex
            artifact = MediaArtifact(
                media_id, "image", media_id, "pending", source_user_message_id=state.source_message_id
            )
            state.artifacts[media_id] = artifact
            state.current_versions[media_id] = media_id
            artifacts.append(artifact)
        media_ids = [artifact.media_id for artifact in artifacts]
        state.image_requests[key] = media_ids
    try:
        try:
            plan = await _freeze_plan(request, state.user_id)
        except (AvatarGenerationError, VisualReasoningError, ImageGenerationError) as exc:
            _fail_all(artifacts, "failed", str(exc))
            return _call_result(state, media_ids)
        for artifact in artifacts:
            artifact.image_plan = plan
        # 单次批量请求失败会使该次调用的全部图片失败。
        try:
            results = await _generate_batch(
                plan,
                state.user_id,
                state.asset_directory,
                AiTaskKey(state.task),
                len(artifacts),
                turn=state,
                media_ids=media_ids,
            )
        except asyncio.CancelledError as exc:
            _fail_all(artifacts, *_artifact_failure(exc))
            raise
        except ImageGenerationError as exc:
            _fail_all(artifacts, *_artifact_failure(exc))
            return _call_result(state, media_ids)
        except Exception as exc:
            _fail_all(artifacts, *_artifact_failure(exc))
            raise
        for index, (artifact, result) in enumerate(zip(artifacts, results, strict=True)):
            artifact.job_id = result.job_id
            if result.media_id and result.media_id != artifact.media_id:
                state.artifacts.pop(artifact.media_id, None)
                state.current_versions.pop(artifact.goal_id, None)
                artifact.media_id = artifact.goal_id = result.media_id
                state.artifacts[artifact.media_id] = artifact
                state.current_versions[artifact.goal_id] = artifact.media_id
                media_ids[index] = artifact.media_id
                state.image_requests[key] = media_ids
            if artifact.job_id is not None or result.status == "ready":
                state.required_goals.add(artifact.goal_id)
            if result.status != "ready" or result.url is None:
                artifact.status, artifact.error = result.status, result.error
                continue
            artifact.url, artifact.identity_verdict = result.url, result.identity_verdict
            artifact.status = "ready"
    finally:
        for artifact in artifacts:
            if artifact.status == "pending" and artifact.job_id is None:
                artifact.status, artifact.error = "failed", "生成已中断，此项未执行"
    return _call_result(state, media_ids)


def _inspection_result(inspection: MediaInspection, state: MediaTurnState) -> str:
    if inspection.verdict == "unavailable":
        next_step = (
            "The inspection has no usable visual findings. Share an already ready image and describe only "
            "details supported by the available evidence."
        )
    elif inspection.verdict == "stalled":
        next_step = "The revision made no verified progress. Choose the best already ready version."
    elif inspection.verdict == "pass":
        next_step = "This check found no concrete defects. The ready image can be delivered as is."
    else:
        blocker = state.image_regeneration_blocker(inspection.media_id, inspection.inspection_id)
        next_step = {
            None: (
                "Redraw this version with image_regenerate using this inspection_id and a specific correction, "
                "or deliver the ready image as is."
            ),
            "stale": (
                "This inspection describes an older version and does not authorize a redraw. "
                "Choose an already ready version to deliver."
            ),
            "not_ready": "This image is not available for redraw. Only already ready images can be delivered.",
            "inspection": "This inspection does not authorize a redraw. An already ready version can be delivered.",
        }[blocker]
    return json.dumps({**asdict(inspection), "next": next_step}, ensure_ascii=False)


async def _inspection_image(artifact: MediaArtifact, user_id: int) -> str:
    parsed = parse_companion_asset_path(artifact.url or "")
    local = asset_store.resolve_companion_asset_path(*parsed) if parsed and parsed[0] == user_id else None
    if local is None:
        raise ValueError("图片资产不可访问")
    data = await asyncio.to_thread(local[0].read_bytes)
    return await asyncio.to_thread(build_data_uri, data, local[1])


async def inspect_chat_image(media_id: str, state: MediaTurnState) -> str:
    async with state.lock:
        artifact = state.artifacts.get(media_id)
        if artifact is None or artifact.type != "image" or artifact.status != "ready" or not artifact.url:
            return tool_error("只能检查当前会话中已就绪的图片")
        prior = state.inspections.get(media_id)
        if prior is not None and prior.parent_media_id == artifact.parent_media_id:
            return _inspection_result(prior, state)
        plan = artifact.image_plan
        try:
            images = (await _inspection_image(artifact, state.user_id),)
            parent = artifact.parent_media_id
            prior_issues: tuple[str, ...] = ()
            if parent:
                images += (await _inspection_image(state.artifacts[parent], state.user_id),)
                if parent_review := state.inspections.get(parent):
                    prior_issues = parent_review.issues
            if parent and images[0] == images[1]:
                verdict, issues = "stalled", prior_issues or ("本版与上一版图片相同，未能确认改善",)
            else:
                raw = await vision_chat(
                    state.user_id,
                    MEDIA_INSPECTION_INSTRUCTIONS,
                    json.dumps(
                        {
                            "user_request": state.original_request,
                            "image_request": plan.request if plan else "",
                            **({"revision_goal": plan.goal} if parent and plan else {}),
                            "identity_verdict": artifact.identity_verdict,
                            "previous_issues": prior_issues,
                        },
                        ensure_ascii=False,
                    ),
                    reference_images=images,
                    task=AiTaskKey(state.task),
                )
                result = InspectionResult.model_validate(parse_llm_json(raw))
                issues = tuple(issue.strip()[:1000] for issue in result.issues if issue.strip())
                consistent = (result.verdict == "pass" and not issues) or (
                    result.verdict in {"revise", "stalled"} and bool(issues)
                )
                verdict = result.verdict if consistent else "unavailable"
                if not consistent:
                    issues = ("验图结论与问题列表不一致，未取得有效验图结果，不据此重新生成",)
        except Exception:
            logger.warning(
                "Image inspection unavailable", extra={"media_id": media_id, "user_id": state.user_id}, exc_info=True
            )
            verdict, issues = "unavailable", ("未取得有效验图结果，不据此重新生成",)
        inspection = MediaInspection(uuid4().hex, media_id, verdict, issues, artifact.parent_media_id)
        state.inspections[media_id] = inspection
        return _inspection_result(inspection, state)


async def regenerate_chat_image(media_id: str, inspection_id: str, correction: str, state: MediaTurnState) -> str:
    async with state.lock:
        inspection = state.inspections.get(media_id)
        if inspection is not None and inspection.inspection_id == inspection_id:
            for child in state.artifacts.values():
                if child.parent_media_id == media_id:
                    return _call_result(state, [child.media_id], reused=True)
        blocker = state.image_regeneration_blocker(media_id, inspection_id)
        if blocker is not None:
            return tool_error(
                {
                    "not_ready": "重做必须引用已成功生成的图片",
                    "inspection": "需要实际验图发现具体问题后才能重做",
                    "stale": "验图版本已过期，或图片不是本轮生成的产物",
                }[blocker]
            )
        artifact = state.artifacts[media_id]
        inspection = state.inspections[media_id]
        if not correction.strip():
            return tool_error("请说明针对验图问题的修改要求")
        original = artifact.image_plan
        assert original is not None  # image_regeneration_blocker 已验证当前版本的制作输入。
        adjustment = CHAT_IMAGE_CORRECTION_PREFIX + json.dumps(
            {"verified_issues": inspection.issues, "correction": correction[:8000]}, ensure_ascii=False
        )
        plan = replace(
            original,
            prompt=original.prompt + adjustment,
            goal=original.goal + adjustment,
            pose_goal=original.pose_goal + adjustment if original.pose_goal else None,
        )
        revised = MediaArtifact(
            uuid4().hex,
            "image",
            artifact.goal_id,
            "pending",
            parent_media_id=media_id,
            image_plan=plan,
            source_user_message_id=artifact.source_user_message_id,
        )
        state.artifacts[revised.media_id] = revised
        state.current_versions[artifact.goal_id] = revised.media_id
    await _produce(state, revised, plan, parent_media_id=media_id)
    return json.dumps(
        {
            "success": revised.status == "ready",
            "media": [artifact.tool_view(), revised.tool_view()],
            "select_one": True,
        },
        ensure_ascii=False,
    )
