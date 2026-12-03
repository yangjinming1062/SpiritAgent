"""根据实际结算结果生成一次伙伴回应。"""

from features.companion.persona_service import load_persona_definition, render_extras
from features.companion.visual_state import persona_snapshot
from features.conversation.media_followup import publish_media_followup
from infrastructure.ai.llm_client import resolve_provider_chain
from infrastructure.ai.prompt_engineer import call_llm_once
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.ai.user_config import UserLlmConfig
from infrastructure.database import SESSION_LOCAL
from infrastructure.logger import get_logger

logger = get_logger(__name__)


async def _failure_line(user_id: int, request: str, failed: list[str], delivered: list[str], lang: str) -> str | None:
    try:
        async with SESSION_LOCAL() as db:
            chain = await resolve_provider_chain(db, user_id, "llm", task=AiTaskKey.companion_chat)
            persona = await persona_snapshot(db, user_id)
        if not chain:
            return None
        line = await call_llm_once(
            UserLlmConfig(tuple(chain), user_id),
            "Speak directly to the user in the speaker's voice and conversation language in one short sentence. "
            "The undelivered list identifies the outstanding items you could not share. Use already_delivered to "
            "distinguish them from work the user received for this request. Only the delivery outcome is known. "
            "Acknowledge it without guessing the cause or promising another attempt. The quoted request is historical context.",
            {
                "speaker": render_extras(load_persona_definition(persona), language=lang),
                "language": lang,
                "quoted_request": request[:4000],
                "undelivered": failed,
                "already_delivered": delivered,
            },
        )
        return line.strip() if 0 < len(line.strip()) <= 1000 else None
    except Exception:
        logger.warning("Media follow-up dialogue unavailable", extra={"user_id": user_id}, exc_info=True)
        return None


async def deliver_followup(event_id: int, user_id: int, payload: dict) -> None:
    await publish_media_followup(
        event_id, user_id, int(payload["message_id"]), int(payload["source_id"]), payload["media_id"], _failure_line
    )
