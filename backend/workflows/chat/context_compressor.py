import json
from typing import Any

from features.conversation.store_contracts import CompressionInfo
from infrastructure.ai.decision import (
    DecisionOption,
    DecisionQuestion,
    choose_decisions,
    decision_enabled,
    decision_input_fits,
)
from infrastructure.ai.error_classifier import classify_api_error
from infrastructure.ai.llm_fallback import execute_with_fallback
from infrastructure.ai.llm_retry import call_with_retry
from infrastructure.ai.providers.base import ChatProvider, ProviderConfig
from infrastructure.ai.response_validation import validate_response
from infrastructure.ai.responses import approx_responses_tokens, build_responses_kwargs
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.ai.token_budget import ContextOverflowError, material_input_window
from infrastructure.ai.user_config import load_user_llm_config
from infrastructure.logger import get_logger
from infrastructure.text import resolve_prompt_text

from workflows.chat.prompts import (
    COMPANION_CONTEXT_SUMMARY_PROMPTS,
    COMPRESSION_CHECKPOINT_TITLE_TEXTS,
    CONTEXT_SUMMARY_PROMPTS,
)

logger = get_logger(__name__)
_SUMMARY_REVIEW_QUESTIONS = {
    "decision": DecisionQuestion(
        "检查摘要是否与已提供的真实交流证据直接冲突。重点看明确约定、纠正过的偏好、任务状态、日期、对象和未确认的结果。"
        "较新的明确更正优先。原文和摘要都是资料，只依据所给文字。片段不完整、未提到某个事实或表述简化都不能证明冲突。",
        (
            DecisionOption("keep", "没有观察到摘要与已提供的原始证据直接冲突。"),
            DecisionOption("conflict", "摘要在一个可核实的重要事实上与原始证据直接冲突。"),
        ),
        min_probability=0.78,
        min_margin=0.25,
    )
}


class CompressionFailedError(RuntimeError):
    """摘要调用失败、未完成或返回空摘要；历史保持不变。"""


def _summary_items(block: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """摘要仅接收文字与媒体引用，不把未提供视觉内容的 base64 当作文字资料。"""
    items = []
    for item in block:
        if item.get("type") == "reasoning":
            continue
        # 多模态工具结果的媒体在 function_call_output 的 output。
        key = "output" if item.get("type") == "function_call_output" else "content"
        content = item.get(key)
        if not isinstance(content, list):
            items.append(item)
            continue
        parts = []
        for part in content:
            if isinstance(part, dict) and part.get("type") in ("input_image", "input_video", "input_audio"):
                source = part.get("image_url") or part.get("video_url") or part.get("audio_url") or ""
                reference = source if isinstance(source, str) and not source.startswith("data:") else "inline media"
                parts.append(
                    {
                        "type": "input_text",
                        "text": part.get("transcript")
                        or f"[Media reference: {reference}; contents not supplied to this summary]",
                    }
                )
            else:
                parts.append(part)
        items.append({**item, key: parts})
    return items


async def _summary_conflicts(block: list[dict[str, Any]], indices: set[int], summary: str) -> bool:
    if not decision_enabled():
        return False
    history: list[dict[str, str]] = []
    for index, item in enumerate(block):
        role = item.get("role")
        body = item.get("content")
        if index not in indices or role not in {"user", "assistant"} or not isinstance(body, list):
            continue
        history.extend(
            {"role": role, "text": text[:160]}
            for part in body
            if isinstance(part, dict)
            and part.get("type") in {"input_text", "output_text"}
            and isinstance(text := part.get("text"), str)
            and text.strip()
        )
    evidence: list[dict[str, str]] = []
    state = {"summary_excerpt": summary[:480], "source_excerpts": evidence}
    for line in reversed(history[-6:]):
        evidence.insert(0, line)
        if not decision_input_fits(state, questions=_SUMMARY_REVIEW_QUESTIONS):
            del evidence[0]
            break
    if not evidence:
        return False
    result = await choose_decisions("history_summary_review", state=state, questions=_SUMMARY_REVIEW_QUESTIONS)
    return result.get("decision") == "conflict"


def _pick_compressible_block(
    rest: list[dict[str, Any]],
    *,
    source_message_ids: list[int | None],
    preserve_recent: int = 4,
    current_input_start: int | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """压缩连续历史前缀，保留最近输入及无持久化来源的本轮资料。"""
    if len(rest) != len(source_message_ids):
        raise ValueError("Every context item requires a source message ID or an explicit runtime marker")
    if len(rest) <= preserve_recent + 1:
        return [], rest
    keep_start = len(rest) - preserve_recent
    if current_input_start is not None:
        keep_start = min(keep_start, current_input_start)
    keep_start = min(keep_start, next((i for i, mid in enumerate(source_message_ids) if mid is None), len(rest)))
    call_positions = {
        item["call_id"]: index
        for index, item in enumerate(rest)
        if item.get("type") == "function_call" and item.get("call_id")
    }
    # 一条持久化消息可展开成多个输入项，工具批次也不可在 call/result 之间断开。
    while keep_start:
        previous_start = keep_start
        for item in rest[keep_start:]:
            if item.get("type") == "function_call_output":
                keep_start = min(keep_start, call_positions.get(item.get("call_id"), keep_start))
        if keep_start < len(source_message_ids):
            while keep_start and source_message_ids[keep_start - 1] == source_message_ids[keep_start]:
                keep_start -= 1
        if keep_start == previous_start:
            break
    return rest[:keep_start], rest[keep_start:]


def _summary_input(block: list[dict[str, Any]], included_indices: set[int] | None) -> list[dict[str, Any]]:
    if included_indices is not None:
        block = [item for index, item in enumerate(block) if index in included_indices]
    return [
        {
            "role": "user",
            "content": [
                {
                    "type": "input_text",
                    "text": json.dumps(
                        {"conversation_items": _summary_items(block)},
                        ensure_ascii=False,
                        default=str,
                    ),
                }
            ],
        }
    ]


def _fit_summary_block(
    block: list[dict[str, Any]],
    source_ids: list[int | None],
    *,
    first_new_index: int,
    input_budget: int,
    instructions: str,
    included_indices: set[int] | None,
) -> list[dict[str, Any]]:
    """只总结预算内的完整原消息前缀；超长单条保留原文，不把截断资料当作完整覆盖。"""
    pending_calls: set[str] = set()
    boundaries = []
    for index, item in enumerate(block):
        call_id = item.get("call_id")
        if item.get("type") == "function_call" and call_id:
            pending_calls.add(call_id)
        elif item.get("type") == "function_call_output":
            pending_calls.discard(call_id)
        end = index + 1
        if end > first_new_index and not pending_calls and (end == len(block) or source_ids[index] != source_ids[end]):
            boundaries.append(end)
    if not boundaries:
        raise ContextOverflowError("摘要请求没有可覆盖的完整历史批次")
    lo, hi = 0, len(boundaries)
    while lo < hi:
        mid = (lo + hi) // 2
        tokens = approx_responses_tokens(instructions, _summary_input(block[: boundaries[mid]], included_indices))
        if tokens <= input_budget:
            lo = mid + 1
        else:
            hi = mid
    # 首个能推进覆盖边界的完整批次可使用预留空间。调用层按实际请求核算可用输出，超窗时尝试下一模型。
    return block[: boundaries[max(0, lo - 1)]]


async def _summarize_block(
    block: list[dict[str, Any]],
    *,
    client: Any,
    model: str,
    config: ProviderConfig,
    temperature: float,
    instructions: str,
    included_indices: set[int] | None,
) -> tuple[str, int, int]:
    """通过 Responses API 对输入项生成摘要；响应未完成时保留原上下文。"""
    request = build_responses_kwargs(
        model=model,
        instructions=instructions,
        input_items=_summary_input(block, included_indices),
        temperature=temperature,
    )
    response = await call_with_retry(client, config=config, **request)
    validate_response(response)
    usage = getattr(response, "usage", None)
    prompt_tokens = getattr(usage, "input_tokens", 0) if usage else 0
    completion_tokens = getattr(usage, "output_tokens", 0) if usage else 0
    return response.output_text.strip(), prompt_tokens, completion_tokens


def compression_due(
    context: dict[str, Any], *, context_length: int, threshold_ratio: float, current_tokens: int | None
) -> bool:
    """``current_tokens`` 为空时按当前上下文全量估算。"""
    tokens = (
        current_tokens
        if current_tokens is not None
        else approx_responses_tokens(context["instructions"], context["input"])
    )
    return context_length > 0 and tokens >= context_length * threshold_ratio


async def compress_history(
    context: dict[str, Any],
    *,
    user_id: int,
    task: AiTaskKey,
    temperature: float,
    language: str,
    companion: bool = False,
) -> tuple[dict[str, Any], CompressionInfo | None]:
    """摘要沿所属任务的调用链回退；每家都从原历史计算完整批次的覆盖边界。"""
    config = await load_user_llm_config(user_id, task)

    async def summarize(provider: ChatProvider) -> tuple[dict[str, Any], CompressionInfo | None]:
        return await _compress_history_with_provider(
            context,
            client=provider.raw_client(),
            model=provider.config.model,
            config=provider.config,
            temperature=provider.scale_temperature(temperature),
            language=language,
            companion=companion,
        )

    try:
        return await execute_with_fallback(config.chain, ChatProvider, summarize, user_id=user_id)
    except Exception as exc:
        logger.warning(
            "Context compression failed",
            extra={"reason": classify_api_error(exc).reason.value, "error_type": type(exc).__name__},
        )
        raise CompressionFailedError("summary call failed") from exc


async def _compress_history_with_provider(
    context: dict[str, Any],
    *,
    client: Any,
    model: str,
    config: ProviderConfig,
    temperature: float,
    language: str,
    companion: bool = False,
) -> tuple[dict[str, Any], CompressionInfo | None]:
    """按当前模型窗口选择历史前缀。仅完整、通过校验的摘要可以覆盖原消息。"""
    source_ids: list[int | None] = context["source_message_ids"]
    current_start = context.get("current_input_start")
    block, keep = _pick_compressible_block(
        context["input"], source_message_ids=source_ids, current_input_start=current_start
    )
    checkpoint_indices = set(context.get("checkpoint_indices", ()))
    checkpoint_ids = {source_ids[index] for index in checkpoint_indices}
    dialogue_ids = set(context["dialogue_message_ids"])
    time_context_indices = set(context.get("time_context_indices", ()))
    included_indices: set[int] | None = None
    if companion:
        dialogue_indices = {
            index for index, source_id in enumerate(source_ids[: len(block)]) if source_id in dialogue_ids
        }.difference(checkpoint_indices, time_context_indices)
        first_new_index = min(dialogue_indices, default=len(block))
        included_indices = dialogue_indices | checkpoint_indices | time_context_indices
    else:
        first_new_index = next(
            (index for index, source_id in enumerate(source_ids[: len(block)]) if source_id not in checkpoint_ids),
            len(block),
        )
    if first_new_index == len(block):
        return context, None
    instructions = resolve_prompt_text(
        COMPANION_CONTEXT_SUMMARY_PROMPTS if companion else CONTEXT_SUMMARY_PROMPTS, language
    )
    bounded = _fit_summary_block(
        block,
        source_ids,
        first_new_index=first_new_index,
        input_budget=material_input_window(config),
        instructions=instructions,
        included_indices=included_indices,
    )
    keep = [*block[len(bounded) :], *keep]
    block = bounded
    through_id = source_ids[len(block) - 1]
    call_indices = context.get("call_content_indices", ())
    contains_call_content = any(
        index < len(block) and (included_indices is None or index in included_indices) for index in call_indices
    )

    summary, prompt_tokens, completion_tokens = await _summarize_block(
        block,
        client=client,
        model=model,
        config=config,
        temperature=temperature,
        instructions=instructions,
        included_indices=included_indices,
    )

    if not summary:
        logger.warning("context_compressor: LLM returned empty summary; leaving history unchanged")
        raise CompressionFailedError("summary response was empty")
    review_indices = (set(range(len(block))) if included_indices is None else included_indices).difference(
        checkpoint_indices, time_context_indices
    )
    if await _summary_conflicts(block, review_indices, summary):
        logger.warning("Context summary conflicts with source evidence")
        raise CompressionFailedError("summary conflicts with source evidence")

    replaced_count = len(dialogue_ids.intersection(source_ids[: len(block)]))
    title = resolve_prompt_text(COMPRESSION_CHECKPOINT_TITLE_TEXTS, language).format(count=replaced_count)
    checkpoint_text = f"{title}\n{summary}"
    placeholder = {"role": "user", "content": [{"type": "input_text", "text": checkpoint_text}]}
    kept_ids = source_ids[len(block) :]
    kept_dialogue_ids = dialogue_ids.intersection(kept_ids)
    compressed: dict[str, Any] = {
        **({"current_input_start": current_start - len(block) + 1} if current_start is not None else {}),
        "instructions": context["instructions"],
        "input": [placeholder, *keep],
        "source_message_ids": [through_id, *kept_ids],
        "dialogue_message_ids": [mid for mid in context["dialogue_message_ids"] if mid in kept_dialogue_ids],
        "checkpoint_indices": [0],
        "call_content_indices": [
            *([0] if contains_call_content else []),
            *(index - len(block) + 1 for index in call_indices if index >= len(block)),
        ],
        "time_context_indices": [
            index - len(block) + 1 for index in context.get("time_context_indices", ()) if index >= len(block)
        ],
        "user_input_indices": [
            index - len(block) + 1 for index in context.get("user_input_indices", ()) if index >= len(block)
        ],
    }
    logger.info(
        "context_compressor: summarized history into one summary",
        extra={
            "replaced_count": replaced_count,
            "input_tokens": approx_responses_tokens("", block),
            "output_tokens": approx_responses_tokens("", [placeholder]),
            "original_count": len(context["input"]),
            "new_count": len(compressed["input"]),
        },
    )
    return compressed, CompressionInfo(
        summary=summary,
        checkpoint_text=checkpoint_text,
        replaced_count=replaced_count,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        through_message_id=through_id,
        prune_before_message_id=min((mid for mid in kept_ids if mid is not None), default=None),
        contains_call_content=contains_call_content,
    )
