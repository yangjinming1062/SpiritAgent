"""单轮模型调用：供应商回退、末次尝试恢复与已确认上下文交接。"""

from typing import Any, Literal

from features.conversation.audio_input import prepare_audio_input
from features.media.turn_state import MediaTurnState
from infrastructure.ai.error_classifier import is_native_audio_rejection
from infrastructure.ai.llm_client import resolve_provider_chain
from infrastructure.ai.llm_fallback import execute_media_with_fallback
from infrastructure.ai.providers.base import ChatProvider
from infrastructure.ai.responses import request_input_modalities
from infrastructure.ai.selection import GenerationOrigin
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.ai.usage import LlmUsageAccumulator, collect_llm_usage
from infrastructure.database import SESSION_LOCAL
from infrastructure.logger import get_logger
from runtime.tools.registry import schema_name

from workflows.chat.chat_emitter import Emitter
from workflows.chat.message_sanitization import reply_repair_history
from workflows.chat.streaming import generate_provider_response
from workflows.chat.system_prompt import build_companion_outfit_prompt
from workflows.chat.turn_errors import CompanionReplyFormatError, FinalReplyStreamError, IncompleteResponseError
from workflows.chat.turn_inputs import InferenceSettings, TurnInputs
from workflows.chat.types import LLMTurnResult, ReplyBubbleSink
from workflows.companion_actions import ActionViewSnapshot

logger = get_logger(__name__)


async def generate_turn_response(
    emitter: Emitter,
    *,
    user_id: int,
    session_id: str,
    task: AiTaskKey,
    context: dict[str, Any],
    inputs: TurnInputs,
    inference: InferenceSettings,
    media_turn: MediaTurnState,
    action_view: ActionViewSnapshot | None,
    schemas: list[dict],
    request: str,
    delivery: Literal["stream", "buffered", "complete", "reply_stream"],
    reply_bubble_sink: ReplyBubbleSink | None = None,
    allow_silence: bool,
    allow_deferral: bool = False,
    pace_bubbles: bool,
    visible_reply: bool,
    final_reply_only: bool,
    transcripts: dict[str, str | Exception],
    usage: LlmUsageAccumulator,
) -> LLMTurnResult:
    """每步刷新模型链；先尝试后续槽位，链尾仅恢复一次，已交付正文禁止回退。"""
    text_delivered = False
    reply_only = final_reply_only
    tool_names = {schema_name(schema) for schema in schemas}

    def set_text_delivered() -> None:
        nonlocal text_delivered
        text_delivered = True

    async def call(provider: ChatProvider, native_audio: bool, has_next_attempt: bool) -> LLMTurnResult:
        nonlocal reply_only
        input_length = len(context["input"])

        async def prepare_input(native: bool) -> list[dict[str, Any]]:
            return await prepare_audio_input(
                user_id, session_id, context["input"], native=native, transcripts=transcripts
            )

        call_context = {**context, "input": await prepare_input(native_audio)}
        recovery_used = False
        reasoning_effort = inference.reasoning_effort
        reply_format_error: CompanionReplyFormatError | None = None
        while True:
            try:
                instructions = [context["instructions"]]
                if action_view is not None:
                    instructions.append(
                        action_view.to_prompt_block(
                            language=inputs.language, available_tools=frozenset() if reply_only else tool_names
                        )
                    )
                if media_turn.structured_reply and reply_format_error is None:
                    async with SESSION_LOCAL() as db:
                        instructions.append(await build_companion_outfit_prompt(db, user_id, language=inputs.language))
                call_context["instructions"] = "\n\n".join(instructions)
                with collect_llm_usage(usage):
                    result = await generate_provider_response(
                        emitter,
                        call_context,
                        schemas,
                        provider,
                        delivery=delivery,
                        on_text_delivered=set_text_delivered,
                        reply_bubble_sink=reply_bubble_sink,
                        reasoning_effort=reasoning_effort,
                        temperature=inference.temperature,
                        turn_request=request,
                        user_local_tz=inputs.user_local_tz,
                        lang=inputs.language,
                        speech_config=inputs.speech_config if media_turn.structured_reply else None,
                        reply_preference=inputs.response_preference if media_turn.structured_reply else None,
                        reply_persona=inputs.reply_persona,
                        voice_id=inputs.speech_voice,
                        allow_silence=allow_silence,
                        allow_deferral=allow_deferral,
                        reply_format_error=reply_format_error,
                        media_turn=media_turn,
                        pace_bubbles=pace_bubbles,
                        visible_reply=visible_reply,
                        final_reply_only=reply_only,
                        allow_voice_fallback=recovery_used,
                    )
                context["input"].extend(call_context["input"][input_length:])
                result.generation_origin = GenerationOrigin.from_config(provider.config)
                return result
            except IncompleteResponseError as exc:
                reply_only = reply_only or exc.final_reply
                if has_next_attempt or recovery_used or not exc.retryable:
                    raise
                recovery_used = True
                if task == AiTaskKey.proactive and exc.reason == "max_output_tokens":
                    reasoning_effort = "none"
                logger.warning(
                    "Retrying incomplete response at the final chain attempt",
                    extra={"provider": provider.provider_name, "model": provider.config.model, "error": str(exc)},
                )
            except CompanionReplyFormatError as exc:
                reply_only = True
                if has_next_attempt or recovery_used:
                    raise
                recovery_used = True
                reply_format_error = exc
                logger.warning(
                    "Editing companion reply at the final chain attempt",
                    extra={"provider": provider.provider_name, "model": provider.config.model},
                )
            except FinalReplyStreamError:
                reply_only = True
                raise
            except Exception as exc:
                if (
                    not native_audio
                    or text_delivered
                    or reply_format_error is not None
                    or not is_native_audio_rejection(exc)
                ):
                    raise
                call_context["input"] = await prepare_input(False)
                native_audio = False

    async with SESSION_LOCAL() as db:
        chain = await resolve_provider_chain(db, user_id, "llm", task=task)
    return await execute_media_with_fallback(
        chain,
        request_input_modalities(reply_repair_history(context["input"]) if reply_only else context["input"]),
        call,
        user_id=user_id,
        stream_started=lambda: text_delivered,
    )
