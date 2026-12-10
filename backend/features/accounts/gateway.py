"""一次性网关准入票据；登录身份在签发和握手时分别核对。"""

import hashlib
import secrets
import time
from collections import OrderedDict
from dataclasses import dataclass

from pydantic import BaseModel, ConfigDict, Field
from runtime.client_context import ChatRequestClientContext

TICKET_TTL_SECONDS = 60
TICKET_BYTES = 32
TICKET_LENGTH = (TICKET_BYTES * 8 + 5) // 6


@dataclass(frozen=True, slots=True)
class GatewayIdentity:
    user_id: int
    login_record_id: int | None = None
    device_id: int | None = None
    client_context: ChatRequestClientContext | None = None
    stream_id: str | None = None


class GatewayTicketRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    stream_id: str | None = Field(default=None, min_length=1, max_length=128)


class GatewayTicketResponse(BaseModel):
    ticket: str
    expires_in: int


_tickets: OrderedDict[str, tuple[GatewayIdentity, float]] = OrderedDict()


def issue_gateway_ticket(identity: GatewayIdentity) -> GatewayTicketResponse:
    if (identity.login_record_id is None) == (identity.device_id is None):
        raise ValueError("Gateway identity must belong to one login or remote device")
    now = time.monotonic()
    while _tickets and next(iter(_tickets.values()))[1] <= now:
        _tickets.popitem(last=False)
    ticket = secrets.token_urlsafe(TICKET_BYTES)
    key = hashlib.sha256(ticket.encode()).hexdigest()
    _tickets[key] = (identity, now + TICKET_TTL_SECONDS)
    return GatewayTicketResponse(ticket=ticket, expires_in=TICKET_TTL_SECONDS)


def consume_gateway_ticket(ticket: str) -> GatewayIdentity | None:
    if len(ticket) != TICKET_LENGTH or not ticket.isascii():
        return None
    key = hashlib.sha256(ticket.encode()).hexdigest()
    pending = _tickets.pop(key, None)
    if pending is None or pending[1] <= time.monotonic():
        return None
    return pending[0]
