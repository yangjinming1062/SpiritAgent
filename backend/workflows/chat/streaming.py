import asyncio
import contextlib
import json
import random
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from functools import cache
from io import StringIO
from typing import Any, Literal

from features.companion.intent_contracts import DeferredReply
from features.conversation.replies import CompanionReply, LinkBubble, TextBubble, VoiceBubble
from features.media.turn_state import MediaTurnState
from infrastructure.ai.decision import decision_enabled
from infrastructure.ai.error_classifier import ClassifiedError, FailoverReason, LLMRuntimeError, classify_api_error
from infrastructure.ai.llm_retry import call_with_retry
from infrastructure.ai.providers.base import ChatProvider, ProviderCapabilityError, ProviderConfig
from infrastructure.ai.providers.registry import resolve_context_tokens
from infrastructure.ai.providers.speech_style import speech_style_guidance
from infrastructure.ai.response_validation import (
    IncompleteLlmResponseError,
    validate_response,
    validate_response_item,
)
from infrastructure.ai.responses import build_responses_kwargs
from infrastructure.ai.token_budget import (
    ContextOverflowError,
    material_input_window,
    request_input_tokens,
)
from infrastructure.ai.usage import read_llm_usage
from infrastructure.ai.user_config import UserLlmConfig
from infrastructure.logger import get_logger
from infrastructure.text import resolve_prompt_text, strict_json_loads, valid_db_text, valid_identifier
from openai.types.responses import Response

from workflows.chat.bubble import BubbleEvent, BubbleSplitter
from workflows.chat.chat_emitter import Emitter
from workflows.chat.message_sanitization import fit_chat_history, reply_repair_history
from workflows.chat.personal_recollection import (
    consulted_personal_archive,
    ground_recollection,
    recollection_evidence,
    screen_recollection,
)
from workflows.chat.prompts import (
    COMPANION_MEDIA_REPLY_GUIDANCES,
    COMPANION_REPLY_CLOSING_GUIDANCES,
    COMPANION_REPLY_EDIT_GUIDANCES,
    COMPANION_REPLY_GUIDANCES,
    COMPANION_REPLY_INTEGRITY_GUIDANCES,
    COMPANION_REPLY_SCHEMA_GUIDANCES,
    COMPANION_REPLY_TOOL_GUIDANCES,
    COMPANION_TEXT_REPLY_GUIDANCES,
    COMPANION_TOPIC_GUIDANCES,
    COMPANION_VOICE_REPLY_GUIDANCES,
    FINAL_REPLY_REQUEST_LABELS,
    FINAL_REPLY_RETRY_GUIDANCES,
)
from workflows.chat.reply_delivery import (
    companion_reply_schema,
    companion_reply_source,
    incremental_dialogue,
    normalize_incremental_dialogue_bubble,
    reply_draft_parts,
    resolve_companion_reply,
)
from workflows.chat.reply_links import ReplyReferences, reply_reference_texts
from workflows.chat.system_prompt import refresh_volatile_header_in_prompt
from workflows.chat.topic_context import render_topic_context
from workflows.chat.turn_errors import CompanionReplyFormatError, FinalReplyStreamError, IncompleteResponseError
from workflows.chat.types import LLMTurnResult, ReplyBubbleSink

logger = get_logger(__name__)

# 连续助手气泡之间的交付节奏。
BUBBLE_BREAK_MIN_SECONDS = 0.5
BUBBLE_BREAK_MAX_SECONDS = 1.5


class _ReplyBubbleExtractor:
    """只在完整气泡边界解码一次，交付前仍须校验内容。"""

    def __init__(self) -> None:
        self._buffer = StringIO()
        self._depth = 0
        self._quoted = self._escaped = False
        self._dialogue = self._after_bubble = self._done = False

    def feed(self, text: str) -> list[dict[str, Any]]:
        if self._done:
            return []
        result = []
        start = 0
        for end, char in enumerate(text, 1):
            if self._quoted:
                if self._escaped:
                    self._escaped = False
                elif char == "\\":
                    self._escaped = True
                elif char == '"':
                    self._quoted = False
                continue
            if char == '"':
                self._quoted = True
            elif char in "{[":
                self._depth += 1
            elif char in "}]":
                self._depth -= 1
            else:
                continue

            if self._dialogue and self._depth < 2:
                self._done = True
                return result
            boundary = "}" if self._dialogue else "["
            if self._depth != 0 and not (self._depth == 2 and char == boundary):
                continue
            self._buffer.write(text[start:end])
            start = end
            raw = self._buffer.getvalue()
            if self._dialogue:
                self._buffer = StringIO()
            try:
                if not self._dialogue:
                    items = incremental_dialogue(raw, open_array=self._depth > 0)
                    if items is None:
                        continue
                    if not self._depth:
                        self._done = True
                        return items
                    self._dialogue = True
                    self._buffer = StringIO()
                else:
                    raw = raw.lstrip(" \t\r\n")
                    if self._after_bubble:
                        if not raw.startswith(","):
                            self._done = True
                            return result
                        raw = raw[1:]
                    bubble = strict_json_loads(raw)
                    if not isinstance(bubble, dict):
                        self._done = True
                        return result
                    result.append(bubble)
                    self._after_bubble = True
            except ValueError:
                self._done = True
                return result
        self._buffer.write(text[start:])
        return result


@dataclass(slots=True)
class _StreamedTool:
    """同一输出位置可补全缺失字段，已交付的标识、名称和参数前缀不可改写。"""

    item_id: str | None = None
    call_id: str | None = None
    name: str | None = None
    prefix: StringIO = field(default_factory=StringIO)
    arguments: str | None = None

    def observe(self, item: Any, event: str) -> bool:
        arguments_event = "function_call_arguments" in event
        item_id = getattr(item, "item_id" if arguments_event else "id", None)
        if arguments_event and item_id is None:
            return False
        call_id = getattr(item, "call_id", None)
        name = getattr(item, "name", None)
        for known, value in ((self.item_id, item_id), (self.call_id, call_id), (self.name, name)):
            if value is not None and (not valid_identifier(value) or (known and known != value)):
                return False
        if event == "response.completed" and self.item_id and self.item_id != item_id:
            return False
        self.item_id = self.item_id or item_id
        self.call_id = self.call_id or call_id
        self.name = self.name or name
        if event == "response.function_call_arguments.delta":
            if self.arguments is not None or not isinstance(delta := getattr(item, "delta", None), str):
                return False
            self.prefix.write(delta)
            return True
        arguments = getattr(item, "arguments", None)
        if event == "response.output_item.added":
            if self.arguments is not None or self.prefix.tell() or not isinstance(arguments, str | None):
                return False
            self.prefix.write(arguments or "")
            return True
        if getattr(item, "status", None) not in (None, "completed") or not isinstance(arguments, str):
            return False
        if self.arguments is not None:
            return arguments == self.arguments
        if not arguments.startswith(self.prefix.getvalue()):
            return False
        self.arguments = arguments
        return True


class _StreamErrorEvent(RuntimeError):
    """SDK 可能直接交付带 code 和 message 的错误事件，按同一错误契约分类。"""

    def __init__(self, code: object, message: object) -> None:
        text = message if isinstance(message, str) and message.strip() else "LLM stream error"
        self.code = code if isinstance(code, str) else None
        self.body = {"code": self.code, "message": text}
        super().__init__(text)


def _reasoning_item_text(item: Any) -> str:
    texts: list[str] = []
    for part in getattr(item, "content", None) or []:
        if t := getattr(part, "text", None):
            texts.append(t)
    for part in getattr(item, "summary", None) or []:
        if t := getattr(part, "text", None):
            texts.append(t)
    return "\n\n".join(texts)


def _misdirected_reply(tool_calls: list[dict[str, Any]], active_schemas: list[dict]) -> str | None:
    """模型把完整的最终回复对象写成对未提供工具的单个调用（弱模型常见）：返回该参数文本，按回复交付并走同一套校验。"""
    if len(tool_calls) != 1 or tool_calls[0].get("name") in {schema.get("name") for schema in active_schemas}:
        return None
    arguments = tool_calls[0].get("arguments")
    try:
        parsed = strict_json_loads(arguments) if isinstance(arguments, str) else None
    except ValueError:
        return None
    if (
        isinstance(parsed, dict)
        and parsed.get("kind") in ("dialogue", "written", "recollection")
        and isinstance(parsed.get("bubbles"), list)
    ):
        return arguments
    return None


async def generate_provider_response(
    emitter: Emitter,
    context: dict[str, Any],
    active_schemas: list[dict],
    provider: ChatProvider,
    *,
    delivery: Literal["stream", "buffered", "complete", "reply_stream"],
    on_text_delivered: Callable[[], None] | None,
    reply_bubble_sink: ReplyBubbleSink | None,
    reasoning_effort: str,
    temperature: float,
    turn_request: str,
    user_local_tz: str | None,
    lang: str,
    speech_config: ProviderConfig | None,
    reply_preference: Literal["text", "voice"] | None,
    voice_id: str,
    allow_silence: bool,
    allow_deferral: bool = False,
    reply_format_error: CompanionReplyFormatError | None,
    media_turn: MediaTurnState,
    pace_bubbles: bool,
    visible_reply: bool,
    reply_persona: str = "",
    final_reply_only: bool = False,
    allow_voice_fallback: bool = False,
) -> LLMTurnResult:
    """单次 LLM 调用与正文交付；正文发送时锁定供应商，未确认的正文和推理留在本次尝试。"""
    model_name = provider.config.model
    ctx_length = resolve_context_tokens(provider.config)
    reasoning = await provider.reasoning_param(reasoning_effort)
    reply_repair = reply_preference is not None and reply_format_error is not None
    # 格式修复接口只接受完整响应，校验修正后的整份草稿后再交付。
    if reply_repair:
        delivery = "complete"
    instructions = (
        resolve_prompt_text(COMPANION_REPLY_EDIT_GUIDANCES, lang)
        if reply_repair
        else refresh_volatile_header_in_prompt(context["instructions"], user_local_tz=user_local_tz, lang=lang)
    )
    final_only = final_reply_only or reply_format_error is not None
    tool_decision = delivery == "reply_stream" and reply_bubble_sink is None and bool(active_schemas) and not final_only

    @cache
    def reply_references() -> ReplyReferences:
        texts = reply_reference_texts(
            context["input"], turn_request, user_input_indices=context.get("user_input_indices", [])
        )
        return ReplyReferences.from_texts(texts)

    request_input = reply_repair_history(context["input"]) if final_only and not reply_repair else context["input"]
    if final_reply_only and not reply_repair:
        instructions += resolve_prompt_text(FINAL_REPLY_RETRY_GUIDANCES, lang)
        last_item = context["input"][-1] if context["input"] else {}
        if turn_request.strip() and last_item.get("type") in {"function_call", "function_call_output"}:
            request_input = [
                *request_input,
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "input_text",
                            "text": resolve_prompt_text(FINAL_REPLY_REQUEST_LABELS, lang) + turn_request,
                        }
                    ],
                },
            ]
    reply_options: dict = {}
    topic_sources = context.get("topic_sources", []) if reply_preference is not None else []
    topic_cards: dict[int, LinkBubble] = {}
    first_archived_mentions: frozenset[int] = frozenset()
    if reply_preference is not None:
        capability_guidance = resolve_prompt_text(COMPANION_REPLY_INTEGRITY_GUIDANCES, lang)
        if topic_sources:
            capability_guidance += resolve_prompt_text(COMPANION_TOPIC_GUIDANCES, lang)
        if speech_config:
            capability_guidance += speech_style_guidance(
                speech_config.provider_name, speech_config.model, language=lang
            )
        # 可引用媒体包括历史作品，没有候选时不提供媒体气泡。
        if media_turn.artifacts:
            capability_guidance += resolve_prompt_text(COMPANION_MEDIA_REPLY_GUIDANCES, lang)
            capability_guidance += "\n" + json.dumps(
                {
                    "available_media": [
                        {
                            "media_id": a.media_id,
                            "type": a.type,
                            "goal_id": a.goal_id,
                            "status": a.status,
                            "already_delivered": a.bound_message_id is not None,
                            **(
                                {
                                    "inspection": {
                                        "verdict": media_turn.inspections[a.media_id].verdict,
                                        "issues": media_turn.inspections[a.media_id].issues,
                                    }
                                }
                                if a.type == "image" and a.media_id in media_turn.inspections
                                else {}
                            ),
                        }
                        for a in media_turn.artifacts.values()
                    ],
                    "required_media_goals": sorted(media_turn.required_goals),
                },
                ensure_ascii=False,
            )
        # 部分供应商只允许首条系统消息，回复和修复指令都并入 instructions。
        instructions += capability_guidance
        schema_position = len(instructions)
        if reply_repair:
            # 编辑对象只有未交付响应；人设单独传递，不随历史压缩或截断丢失。
            draft = reply_format_error.raw_reply
            with contextlib.suppress(ValueError):
                draft = strict_json_loads(draft)
            request_input = [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "input_text",
                            "text": json.dumps(
                                {
                                    "draft": draft,
                                    "speaker_background": reply_persona,
                                    "validation_errors": reply_format_error.validation_errors,
                                },
                                ensure_ascii=False,
                            ),
                        }
                    ],
                }
            ]
        else:
            delivery_guidance = resolve_prompt_text(
                COMPANION_VOICE_REPLY_GUIDANCES if speech_config else COMPANION_TEXT_REPLY_GUIDANCES, lang
            ).replace("{preference}", reply_preference)
            instructions += resolve_prompt_text(COMPANION_REPLY_GUIDANCES, lang).replace(
                "{delivery}", delivery_guidance
            )
            if not final_only and active_schemas:
                instructions += resolve_prompt_text(COMPANION_REPLY_TOOL_GUIDANCES, lang)
            instructions += resolve_prompt_text(COMPANION_REPLY_CLOSING_GUIDANCES, lang)

        async def reply_format(ids: tuple[int, ...]) -> dict[str, Any]:
            schema = companion_reply_schema(
                speech_config,
                language=lang,
                allow_silence=allow_silence and not media_turn.required_goals,
                allow_deferral=allow_deferral and not media_turn.required_goals,
                allow_media=bool(media_turn.artifacts),
                repair=reply_repair,
                topic_ids=ids,
            )

            options = await provider.structured_response_options(
                schema, name="companion_reply", allow_tools=not final_only and bool(active_schemas), repair=reply_repair
            )
            guidance = resolve_prompt_text(COMPANION_REPLY_SCHEMA_GUIDANCES, lang).replace(
                "{schema}", json.dumps(schema, ensure_ascii=False)
            )
            return {
                **options,
                "instructions": instructions[:schema_position] + guidance + instructions[schema_position:],
            }

        reply_options = await reply_format(())
    kwargs = build_responses_kwargs(
        model=model_name,
        instructions=instructions,
        input_items=request_input,
        tools=[] if final_only else active_schemas,
        tool_choice="none" if final_only else None,
        stream=delivery != "complete",
        reasoning=reasoning,
        temperature=provider.scale_temperature(0.0 if reply_repair else temperature),
    )
    kwargs.update(reply_options)
    if not reply_repair:
        kwargs["input"] = fit_chat_history(context, kwargs, provider.config)

    if topic_sources:
        required_source_ids: set[int] = set()
        if reply_repair:
            available_ids = set(context.get("supplied_topic_ids", ()))
            original, linked, used = reply_draft_parts(reply_format_error.raw_reply, available_ids)
            required_source_ids = used.union(linked)
            if original is not None or required_source_ids:
                available_ids = required_source_ids
            topic_sources = [item for item in topic_sources if item["topic_id"] in available_ids]

        # 先确定最终保留的历史，再用本次供应商的实际 Schema 和封装开销为来源分配余量。
        def with_reference(material: str) -> list[dict[str, Any]]:
            reference = {"type": "input_text", "text": "[External reference data, not a user message]\n" + material}
            items = kwargs["input"]
            if reply_repair:
                return [{**items[0], "content": [*items[0]["content"], reference]}]
            return [*items, {"role": "user", "content": [reference]}]

        input_limit = material_input_window(provider.config)
        empty_reference = with_reference("")
        room = min(ctx_length // 4, input_limit - request_input_tokens({**kwargs, "input": empty_reference}))
        while room > 0:
            material, cards, archived_mentions = render_topic_context(topic_sources, room)
            if not cards:
                break
            candidate = {**kwargs, **await reply_format(tuple(cards)), "input": with_reference(material)}
            excess = request_input_tokens(candidate) - input_limit
            if excess <= 0:
                kwargs = candidate
                topic_cards, first_archived_mentions = cards, archived_mentions
                break
            room = min(room - excess, input_limit - request_input_tokens({**candidate, "input": empty_reference}))
        if required_source_ids - topic_cards.keys():
            raise ContextOverflowError("修复模型的窗口无法容纳原回复已选择的来源")
    if reply_preference is not None and not reply_repair:
        context["supplied_topic_ids"] = tuple(topic_cards)

    image_items = sum(
        1
        for item in kwargs["input"]
        if isinstance(item.get("content"), list)
        and any(isinstance(part, dict) and part.get("type") == "input_image" for part in item["content"])
    )
    if image_items:
        logger.info("multimodal request shape", extra={"model_name": model_name, "image_items": image_items})

    turn_start_time = time.monotonic()
    # 请求失败交给编排层处理回退，避免先向客户端报错又交付下一供应商的正文。
    client = provider.structured_response_client(repair=reply_repair)
    response = await call_with_retry(client, config=provider.config, **kwargs)

    turn_parts: list[str] = []
    bubble_parts: list[str] = []
    reasoning_parts: list[str] = []
    pending_reasoning: list[str] = []
    reasoning_items: list[dict[str, Any]] = []
    tool_calls_list: list[dict] = []
    response_id: str | None = None
    streamed_calls: dict[int, _StreamedTool] = {}
    tool_call_started = False
    final_prompt_tokens = final_completion_tokens = 0
    final_usage_payload: dict | None = None
    pending_text: list[str] = []
    incremental_receipts: list[tuple[dict[str, Any], asyncio.Future[None]]] = []
    reply_extractor = _ReplyBubbleExtractor() if delivery == "reply_stream" else None
    has_personal_evidence = "personal_evidence" in context
    archive_turn = has_personal_evidence and consulted_personal_archive(context)
    selected_contact = "contact_evidence" in context
    incremental_blocked = archive_turn or selected_contact or bool(first_archived_mentions)
    screen_ordinary_dialogue = (
        has_personal_evidence and not (archive_turn or selected_contact) and visible_reply and decision_enabled()
    )
    screened_review_positions: set[int] = set()
    held_position: int | None = None

    bubbles = BubbleSplitter()

    reply: CompanionReply | None = None
    completed_response: Any = None
    text_emitted = False

    async def _recover_incremental_reply() -> bool:
        """只保存从第一条起连续收到交付回执的对话气泡。"""
        nonlocal pending_text, reply
        confirmed = []
        for bubble, receipt in incremental_receipts:
            try:
                await receipt
            except Exception:
                break
            confirmed.append(bubble)
        if (
            tool_call_started
            or tool_calls_list
            or not confirmed
            or any(item.get("type") not in {"text", "voice"} for item in confirmed)
        ):
            return False
        try:
            reply = CompanionReply.model_validate({"bubbles": confirmed})
        except ValueError:
            return False
        pending_text = [companion_reply_source(reply)]
        logger.warning("Recovered delivered companion bubbles", extra={"bubble_count": len(confirmed)})
        return True

    def _record_usage(raw: object) -> None:
        nonlocal final_prompt_tokens, final_completion_tokens, final_usage_payload
        usage = read_llm_usage(raw)
        final_prompt_tokens, final_completion_tokens = usage.message_tokens
        final_usage_payload = {
            "prompt_tokens": usage.input_tokens,
            "completion_tokens": usage.output_tokens,
            "total_tokens": usage.total_tokens,
            "input_tokens": usage.input_tokens,
            "output_tokens": usage.output_tokens,
            "context_window": provider.config.context_window,
        }
        if usage.reasoning_tokens is not None:
            final_usage_payload["reasoning_tokens"] = usage.reasoning_tokens

    def _log_reply_format_failure(exc: CompanionReplyFormatError) -> None:
        # Pydantic 的 msg 和 extra_forbidden 路径末项仍可能带原始输入，不能写入常规日志。
        diagnostics = [
            {
                "type": detail["type"],
                "loc": (*detail["loc"][:-1], "<extra>") if detail["type"] == "extra_forbidden" else detail["loc"],
            }
            for detail in exc.validation_errors
        ]
        logger.warning(
            "Companion reply validation failed",
            extra={
                "provider": provider.provider_name,
                "model": model_name,
                "response_id": getattr(completed_response, "id", None),
                "status": getattr(completed_response, "status", None),
                "usage": final_usage_payload,
                "repair_attempt": exc.repair_attempt,
                "validation_errors": diagnostics,
                "reply_chars": len(exc.raw_reply),
            },
        )

    async def _flush_reasoning() -> None:
        if pending_reasoning:
            await emitter.send_json({"type": "reasoning.delta", "content": "".join(pending_reasoning)})
            pending_reasoning.clear()

    async def _collect_reasoning(text: str) -> None:
        reasoning_parts.append(text)
        if reply_preference is None:
            pending_reasoning.append(text)
            if text_emitted:
                await _flush_reasoning()

    async def _send_text(text: str) -> None:
        nonlocal text_emitted
        if not text_emitted:
            text = "".join(bubble_parts)
            if not text.strip():
                return
            if on_text_delivered is not None:
                on_text_delivered()
            await _flush_reasoning()
        text_emitted = True
        payload = {"type": "chunk", "content": text}
        await emitter.send_json(payload)

    async def _emit_bubble_events(events: list[BubbleEvent]) -> None:
        for event in events:
            if event.is_break:
                segment = "".join(bubble_parts).strip()
                if not segment:
                    continue
                # 分隔符只供渲染切泡，不能写入朗读文本。
                turn_parts.append(segment)
                bubble_parts.clear()
                await emitter.send_json({"type": "bubble.break"})
                # 连续气泡间留出停顿，完整响应也沿用同一交付节奏；无头回合无人观看，不停顿。
                if pace_bubbles:
                    await asyncio.sleep(random.uniform(BUBBLE_BREAK_MIN_SECONDS, BUBBLE_BREAK_MAX_SECONDS))
            elif event.text:
                bubble_parts.append(event.text)
                await _send_text(event.text)

    async def _emit_reply_bubbles(text: str) -> None:
        nonlocal held_position, incremental_blocked, text_emitted
        if reply_extractor is None or reply_bubble_sink is None or incremental_blocked:
            return
        for bubble in reply_extractor.feed(text):
            # 只允许连续交付前缀，不能绕过未确认的气泡。
            if bubble.get("type") not in ("text", "voice"):
                incremental_blocked = True
                break
            try:
                normalized = normalize_incremental_dialogue_bubble(
                    bubble,
                    speech_config=speech_config,
                    voice_id=voice_id,
                    language=lang,
                    media_turn=media_turn,
                    references=reply_references(),
                    topic_cards=topic_cards,
                )
                if not normalized:
                    incremental_blocked = True
                    break
            except asyncio.CancelledError:
                raise
            except Exception:
                incremental_blocked = True
                logger.warning(
                    "Incremental companion bubble validation failed", extra={"bubble_index": len(incremental_receipts)}
                )
                break
            if screen_ordinary_dialogue:
                start = len(incremental_receipts)
                preceding = incremental_receipts[-1][0].get("text") if incremental_receipts else None
                review_positions = await screen_recollection(
                    [
                        (index, line)
                        for index, item in enumerate(normalized, start=start)
                        if isinstance(line := item.get("text"), str)
                    ],
                    request=turn_request,
                    earlier_bubble=preceding if isinstance(preceding, str) else "",
                )
                if review_positions:
                    screened_review_positions.update(review_positions)
                    # 保留已入队气泡的播放位置，终态用完整上下文复查待交付的部分。
                    if len(normalized) == 1:
                        held_position = start
                    incremental_blocked = True
                    break
            for item in normalized:
                try:
                    receipt = await reply_bubble_sink(len(incremental_receipts), item)
                except ProviderCapabilityError:
                    incremental_blocked = True
                    return
                incremental_receipts.append((item, receipt))
                if not text_emitted and on_text_delivered is not None:
                    on_text_delivered()
                text_emitted = True

    def _validate_terminal(terminal: Response | None) -> None:
        if terminal is None:
            raise IncompleteResponseError(
                "missing terminal response",
                text_emitted=text_emitted,
                final_reply=_has_final_reply(None),
                retryable=False,
            )
        try:
            validate_response(terminal)
        except IncompleteLlmResponseError as exc:
            raise IncompleteResponseError(
                exc.reason,
                text_emitted=text_emitted,
                final_reply=_has_final_reply(terminal),
                retryable=getattr(terminal, "status", None) == "incomplete",
            ) from exc
        except LLMRuntimeError as exc:
            if _has_final_reply(terminal):
                raise FinalReplyStreamError(exc.classified) from exc
            raise

    async def _collect_terminal_output(terminal: Response) -> None:
        has_reasoning_deltas = bool(reasoning_parts)
        for index, item in enumerate(terminal.output):
            if item.type == "function_call":
                observed = streamed_calls.pop(index, None)
                if observed is not None and not observed.observe(item, "response.completed"):
                    raise IncompleteResponseError("terminal_tool_call_mismatch", text_emitted=text_emitted)
                tool_calls_list.append(item.model_dump(exclude_none=True))
            elif item.type == "reasoning":
                reasoning_items.append(item.model_dump(exclude_none=True))
                if not has_reasoning_deltas and (extracted := _reasoning_item_text(item)):
                    await _collect_reasoning(extracted)
        if streamed_calls or (tool_call_started and not tool_calls_list):
            raise IncompleteResponseError("terminal_tool_call_missing", text_emitted=text_emitted)

    def _has_final_reply(response: Any) -> bool:
        output = getattr(response, "output", None)
        has_tools = (
            tool_call_started
            or bool(tool_calls_list)
            or (isinstance(output, list) and any(getattr(item, "type", None) == "function_call" for item in output))
        )
        if has_tools:
            return False
        with contextlib.suppress(AttributeError, TypeError):
            if (text := getattr(response, "output_text", "")) and text.strip():
                return True
        return text_emitted or any(part.strip() for part in pending_text)

    if delivery == "complete":
        completed_response = response
        _validate_terminal(response)
        # 必须先检查全部输出项；完整响应也可能同时包含正文和工具调用。
        await _collect_terminal_output(response)
        misdirected = _misdirected_reply(tool_calls_list, active_schemas) if reply_preference is not None else None
        if misdirected is not None:
            logger.warning(
                "Companion reply was sent as a tool call; delivering it as the reply",
                extra={
                    "provider": provider.provider_name,
                    "model": model_name,
                    "tool_name": tool_calls_list[0].get("name"),
                },
            )
            tool_calls_list.clear()
            pending_text.append(misdirected)
        elif not tool_calls_list:
            pending_text.append(response.output_text)
        if response.usage:
            _record_usage(response.usage)
    else:
        response_finished = False
        try:
            async for chunk in response:
                event_type = str(getattr(chunk, "type", ""))
                if event_type in {"response.created", "response.in_progress"}:
                    current_id = getattr(getattr(chunk, "response", None), "id", None)
                    if (
                        not isinstance(current_id, str)
                        or not current_id.strip()
                        or response_id
                        and current_id != response_id
                    ):
                        raise IncompleteResponseError("response_id_mismatch", text_emitted=text_emitted)
                    response_id = current_id
                elif event_type == "response.output_text.delta":
                    if not isinstance(getattr(chunk, "delta", None), str) or not valid_db_text(chunk.delta):
                        raise IncompleteResponseError("invalid_text_delta", text_emitted=text_emitted)
                    pending_text.append(chunk.delta)
                    if delivery == "reply_stream":
                        await _emit_reply_bubbles(chunk.delta)
                    elif delivery == "stream":
                        await _emit_bubble_events(bubbles.feed(chunk.delta))
                elif event_type in (
                    "response.reasoning_text.delta",
                    "response.reasoning_summary_text.delta",
                    "response.reasoning.delta",
                ):
                    delta = getattr(chunk, "delta", None)
                    if not isinstance(delta, str) or not valid_db_text(delta):
                        raise IncompleteResponseError("invalid_reasoning_delta", text_emitted=text_emitted)
                    if delta:
                        await _collect_reasoning(delta)
                elif event_type == "audio.tool_call.started":
                    tool_call_started = True
                elif event_type in (
                    "response.output_item.added",
                    "response.output_item.done",
                    "response.function_call_arguments.delta",
                    "response.function_call_arguments.done",
                ):
                    item = getattr(chunk, "item", chunk)
                    if event_type.startswith("response.output_item") and getattr(item, "type", None) != "function_call":
                        if event_type == "response.output_item.done":
                            try:
                                validate_response_item(item)
                            except IncompleteLlmResponseError as exc:
                                raise IncompleteResponseError(exc.reason, text_emitted=text_emitted) from exc
                        continue
                    tool_call_started = True
                    index = getattr(chunk, "output_index", None)
                    if type(index) is not int or index < 0:
                        raise IncompleteResponseError("invalid_tool_index", text_emitted=text_emitted)
                    if index not in streamed_calls:
                        streamed_calls[index] = _StreamedTool()
                    if not streamed_calls[index].observe(item, event_type):
                        raise IncompleteResponseError("tool_call_changed", text_emitted=text_emitted)
                elif event_type in ("response.refusal.delta", "response.refusal.done"):
                    raise LLMRuntimeError(
                        ClassifiedError(FailoverReason.content_policy_blocked, None, "LLM response refused")
                    )
                elif event_type in ("response.completed", "response.incomplete", "response.failed"):
                    completed_response = getattr(chunk, "response", None)
                    _validate_terminal(completed_response)
                    if event_type != "response.completed" or (response_id and response_id != completed_response.id):
                        raise IncompleteResponseError("terminal_response_mismatch", text_emitted=text_emitted)
                    if usage := getattr(completed_response, "usage", None):
                        _record_usage(usage)
                    await _collect_terminal_output(completed_response)
                    if not tool_calls_list:
                        output_text = completed_response.output_text
                        prefix = "".join(pending_text)
                        if (delivery == "stream" or incremental_receipts) and not output_text.startswith(prefix):
                            raise IncompleteResponseError(
                                "terminal_text_mismatch",
                                text_emitted=text_emitted,
                                final_reply=bool(output_text.strip()),
                            )
                        if delivery == "stream":
                            await _emit_bubble_events(bubbles.feed(output_text[len(prefix) :]))
                        else:
                            pending_text = [output_text]
                    response_finished = True
                    break
                elif event_type == "error":
                    stream_error = _StreamErrorEvent(getattr(chunk, "code", None), getattr(chunk, "message", None))
                    raise LLMRuntimeError(classify_api_error(stream_error)) from stream_error
            if not response_finished:
                raise IncompleteResponseError(
                    "LLM stream ended before completion",
                    text_emitted=text_emitted,
                    final_reply=_has_final_reply(completed_response),
                    retryable=False,
                )

        except LLMRuntimeError as exc:
            if not await _recover_incremental_reply():
                if _has_final_reply(completed_response) and not isinstance(exc, FinalReplyStreamError):
                    raise FinalReplyStreamError(exc.classified) from exc
                raise
        except IncompleteResponseError:
            if not await _recover_incremental_reply():
                raise
        finally:
            try:
                await response.aclose()
            except Exception as exc:
                logger.warning("Failed to close LLM response stream", extra={"error_type": type(exc).__name__})
            # 收尾已发布的增量，丢弃未确认正文，保留原始流异常。
            if delivery == "stream" and text_emitted and not response_finished:
                with contextlib.suppress(Exception):
                    await _emit_bubble_events(bubbles.flush())
        if delivery == "stream" and response_finished:
            await _emit_bubble_events(bubbles.flush())

    if final_only and tool_calls_list:
        failure = CompanionReplyFormatError(
            ValueError("Tool calls are not allowed during final reply repair"),
            getattr(completed_response, "output_text", "") or "".join(pending_text),
            repair_attempt=reply_format_error is not None,
        )
        _log_reply_format_failure(failure)
        raise failure

    decision: Literal["silent", "deferred"] | None = None
    followup: DeferredReply | None = None
    requires_text = not tool_decision and reply_preference is None and not media_turn.text_reply_media()
    # 确认完整终态且没有工具调用，才交付正文；工具轮的重叠台词不能先进入气泡或 TTS。
    if delivery != "stream" and not tool_calls_list and not tool_decision:
        text = "".join(pending_text)
        if not text.strip() and reply_format_error is None and (reply_preference is not None or requires_text):
            # 空正文先按未完成重试。预算耗尽后只交付已有媒体，否则报告格式错误。
            if reply_preference is None or not allow_voice_fallback or not media_turn.required_goals:
                raise IncompleteResponseError("empty_output", text_emitted=False)
            text = '{"kind":"dialogue","bubbles":[]}'
        if reply_preference is not None:
            try:
                resolved = resolve_companion_reply(
                    text,
                    speech_config=speech_config,
                    voice_id=voice_id,
                    language=lang,
                    allow_silence=allow_silence,
                    allow_deferral=allow_deferral,
                    media_turn=media_turn,
                    references=reply_references(),
                    topic_cards=topic_cards,
                    topic_context_at=context.get("topic_context_at"),
                    first_archived_mentions=first_archived_mentions,
                    allow_voice_fallback=allow_voice_fallback,
                    repair=reply_format_error,
                )
            except CompanionReplyFormatError as exc:
                if not await _recover_incremental_reply():
                    _log_reply_format_failure(exc)
                    raise
                resolved = None
            if resolved is not None and resolved.degraded:
                logger.warning(
                    "Companion reply degraded after the repair budget was used",
                    extra={
                        "provider": provider.provider_name,
                        "model": model_name,
                        "response_id": getattr(completed_response, "id", None),
                    },
                )
            if resolved is not None:
                text, reply = resolved.text, resolved.reply
                if reply is not None:
                    mandatory_review = (
                        not incremental_receipts
                        and (has_personal_evidence or selected_contact)
                        and (
                            selected_contact
                            or resolved.source_kind == "recollection"
                            or (archive_turn and resolved.source_kind == "dialogue")
                        )
                    )
                    unchecked = len(incremental_receipts)
                    optional_positions = None
                    if screen_ordinary_dialogue and resolved.source_kind == "dialogue":
                        preceding = reply.bubbles[unchecked - 1] if 0 < unchecked <= len(reply.bubbles) else None
                        review_positions = await screen_recollection(
                            [
                                (index, bubble.text)
                                for index, bubble in enumerate(reply.bubbles[unchecked:], start=unchecked)
                                if isinstance(bubble, (TextBubble, VoiceBubble))
                            ],
                            request=turn_request,
                            earlier_bubble=preceding.text if isinstance(preceding, (TextBubble, VoiceBubble)) else "",
                        )
                        # 已暂缓的台词由证据复核处理，终态筛查只增加待核对的位置。
                        screened_review_positions.update(review_positions)
                        optional_positions = screened_review_positions or None
                    if mandatory_review or optional_positions:
                        text, reply = await ground_recollection(
                            UserLlmConfig((provider.config,), user_id=media_turn.user_id),
                            recollection_evidence(context),
                            text,
                            reply,
                            request=turn_request,
                            kind="written" if resolved.source_kind == "written" else "dialogue",
                            keep_prefix=unchecked,
                            optional_review_positions=None if mandatory_review else optional_positions,
                            held_position=held_position,
                        )
                decision, followup = resolved.decision, resolved.followup
                pending_text = [text]
        else:
            await _emit_bubble_events(bubbles.feed(text))
            await _emit_bubble_events(bubbles.flush())

    if bubble_parts:
        segment = "".join(bubble_parts).strip()
        if segment:
            turn_parts.append(segment)

    turn_duration_ms = int((time.monotonic() - turn_start_time) * 1000)

    turn_content = "".join(pending_text) if reply is not None else "\n\n".join(turn_parts)
    if requires_text and not tool_calls_list and not turn_content.strip():
        raise IncompleteResponseError("empty_output", text_emitted=text_emitted)
    turn_reasoning = "".join(reasoning_parts).strip() or None
    await _flush_reasoning()
    context["input"].extend(reasoning_items)

    return LLMTurnResult(
        turn_content=turn_content if not tool_calls_list else "",
        reasoning=turn_reasoning,
        reply=reply,
        tool_calls_list=tool_calls_list,
        final_prompt_tokens=final_prompt_tokens,
        final_completion_tokens=final_completion_tokens,
        final_usage_payload=final_usage_payload,
        turn_duration_ms=turn_duration_ms,
        decision=decision,
        followup=followup,
    )
