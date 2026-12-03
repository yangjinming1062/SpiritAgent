from runtime.events.emit import emit_ws_event
from runtime.events.models import WSEvent

CHAT_MEDIA_FOLLOWUP = "chat.media.followup"
COMPANION_TURN_EVENT = "companion.turn.request"
COMPANION_MESSAGE_TURN_EVENT = "companion.message.request"
COMPANION_TURN_EVENTS = (COMPANION_TURN_EVENT, COMPANION_MESSAGE_TURN_EVENT)

__all__ = [
    "CHAT_MEDIA_FOLLOWUP",
    "COMPANION_TURN_EVENT",
    "COMPANION_MESSAGE_TURN_EVENT",
    "COMPANION_TURN_EVENTS",
    "WSEvent",
    "emit_ws_event",
]
