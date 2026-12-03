from dataclasses import dataclass
from typing import Any

from infrastructure.ai.selection import GenerationOrigin

from features.conversation.quote_contracts import QuoteTarget
from features.conversation.replies import CompanionReply


@dataclass(frozen=True)
class CompressionInfo:
    summary: str
    # 检查点正文（标题行 + 摘要）：压缩当轮的上下文占位与持久化行逐字相同，后续回合读到的即当轮所见。
    checkpoint_text: str
    replaced_count: int
    prompt_tokens: int
    completion_tokens: int
    through_message_id: int
    prune_before_message_id: int | None
    contains_call_content: bool = False


@dataclass(frozen=True, slots=True)
class ToolResultData:
    call_id: str
    content: str | list[dict[str, Any]]
    selected_quote: QuoteTarget | None = None

    @classmethod
    def from_result(cls, result: dict[str, Any]) -> "ToolResultData":
        quote = result.get("selected_quote")
        return cls(result["tool_call_id"], '{"selected":true}' if quote else result["content"], quote)


@dataclass(frozen=True, slots=True)
class AssistantTurnData:
    content: str
    tool_calls: list[dict[str, Any]]
    reasoning: str | None
    prompt_tokens: int
    completion_tokens: int
    duration_ms: int
    reply: CompanionReply | None
    generation_origin: GenerationOrigin | None = None
    reply_to: QuoteTarget | None = None
