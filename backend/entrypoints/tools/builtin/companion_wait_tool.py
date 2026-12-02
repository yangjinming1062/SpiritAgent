import json
from typing import Literal

from features.companion.intent_contracts import CompanionWaitRequest, CompanionWakeEvent
from features.companion.intents import cancel_companion_wait, list_companion_intents, set_companion_wait
from infrastructure.api_ids import ResourceId
from infrastructure.database import SESSION_LOCAL
from infrastructure.text import tool_error
from runtime.tools.prompts import COMPANION_WAIT_DESC, COMPANION_WAIT_PARAM_DESCS
from runtime.tools.registry import ToolsRegistry

COMPANION_WAIT_SCHEMA: dict[str, object] = {
    "name": "companion_wait",
    "description": COMPANION_WAIT_DESC,
    "parameters": {
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["schedule", "list", "cancel"],
                "description": COMPANION_WAIT_PARAM_DESCS["action"],
            },
            "cursor": {"type": "string", "description": "Use next_cursor from the previous list page."},
            "intent_id": {
                "type": "string",
                "pattern": "^[1-9][0-9]*$",
                "description": COMPANION_WAIT_PARAM_DESCS["intent_id"],
            },
            "intent": {"type": "string", "description": COMPANION_WAIT_PARAM_DESCS["intent"]},
            "requires_desktop": {"type": "boolean", "description": COMPANION_WAIT_PARAM_DESCS["requires_desktop"]},
            "after_seconds": {
                "type": "integer",
                "minimum": 1,
                "description": COMPANION_WAIT_PARAM_DESCS["after_seconds"],
            },
            "wake_on": {
                "type": "string",
                "enum": ["desktop_available", "context_changed"],
                "description": COMPANION_WAIT_PARAM_DESCS["wake_on"],
            },
            "expires_seconds": {
                "type": "integer",
                "minimum": 1,
                "description": COMPANION_WAIT_PARAM_DESCS["expires_seconds"],
            },
        },
        "required": ["action"],
    },
}


async def companion_wait(
    action: Literal["schedule", "list", "cancel"],
    user_id: ResourceId,
    parent_session_id: str,
    intent: str | None = None,
    intent_id: ResourceId | None = None,
    after_seconds: int | None = None,
    wake_on: CompanionWakeEvent | None = None,
    expires_seconds: int | None = None,
    cursor: str | None = None,
    requires_desktop: bool | None = None,
    **kwargs: object,
) -> str:
    try:
        if action == "list":
            async with SESSION_LOCAL() as db:
                page = await list_companion_intents(db, user_id, cursor=cursor)
            return page.model_dump_json()
        if action == "cancel":
            if intent_id is None:
                raise ValueError("intent_id is required for cancellation")
            if not await cancel_companion_wait(user_id, intent_id):
                raise ValueError(f"No active follow-up with intent_id {intent_id}; use list to see the saved ones")
            return json.dumps({"cancelled": True})
        if action != "schedule":
            raise ValueError("action must be schedule, list or cancel")
        if expires_seconds is None:
            raise ValueError("Provide expires_seconds for schedule")
        request = CompanionWaitRequest(
            intent=intent or "",
            after_seconds=after_seconds,
            wake_on=wake_on,
            expires_seconds=expires_seconds,
            requires_desktop=requires_desktop,
        )
        result = await set_companion_wait(user_id, request, intent_id, conversation_id=int(parent_session_id))
        return json.dumps({"intent_id": str(result), "scheduled": True})
    except ValueError as exc:
        return tool_error(str(exc))


def register(registry: ToolsRegistry) -> None:
    registry.register(COMPANION_WAIT_SCHEMA, companion_wait)
