"""在当前会话读取可引用的历史，并给本轮最终回复选择一条引用。"""

import json

from features.conversation.quote_contracts import QuoteTarget
from features.conversation.quotes import QuoteSelection, quote_model_parts, resolve_quotes, search_quote_targets
from infrastructure.api_ids import ResourceId
from infrastructure.database import SESSION_LOCAL
from infrastructure.text import tool_error
from pydantic import BaseModel, Field
from runtime.tools.registry import ToolsRegistry


class _Search(BaseModel):
    query: str = Field(default="", max_length=240)
    before_id: ResourceId | None = None
    part_offset: int | None = Field(default=None, ge=0, le=2**31 - 1)


async def search_history(user_id: int, parent_session_id: str, **args: object) -> str:
    request = _Search.model_validate({key: args[key] for key in _Search.model_fields if key in args})
    async with SESSION_LOCAL() as db:
        page = await search_quote_targets(
            db, user_id, int(parent_session_id), request.query, request.before_id, request.part_offset
        )
    return json.dumps(page, ensure_ascii=False)


async def select_quote(parent_session_id: str, quote_selection: QuoteSelection, **args: object) -> str:
    target = QuoteTarget.model_validate({key: args[key] for key in QuoteTarget.model_fields if key in args})
    async with SESSION_LOCAL() as db:
        quote = (await resolve_quotes(db, int(parent_session_id), [target]))[target]
    if quote.preview.kind == "unavailable":
        return tool_error("The selected message or item is unavailable in this conversation")
    parts = await quote_model_parts(quote, for_reply=True)
    quote_selection.target = target
    return json.dumps({"_multimodal": True, "content": parts}, ensure_ascii=False)


def register(registry: ToolsRegistry) -> None:
    registry.register(
        {
            "name": "chat_history_search",
            "description": "Find original messages from either speaker in this conversation to resolve an ambiguous reference or resume an earlier topic. Search by words or leave query empty to browse pictures and other messages. For the next page, pass back before_id and part_offset when returned. Results are reference material.",
            "parameters": _Search.model_json_schema(),
        },
        search_history,
    )
    registry.register(
        {
            "name": "chat_quote",
            "description": "Select one original item from either speaker using its exact target from chat_history_search. A successful selection attaches the citation automatically to your next reply. Use the returned text or picture as the source for your answer.",
            "parameters": QuoteTarget.model_json_schema(),
        },
        select_quote,
    )
