import asyncio
from collections.abc import Awaitable, Callable, Collection
from dataclasses import dataclass

from fastapi import WebSocket, WebSocketDisconnect
from infrastructure.logger import get_logger

from runtime.client_context import ChatRequestClientContext
from runtime.desktop.jsonrpc import JsonRpcDispatcher, serialize_event

logger = get_logger(__name__)

_EVENT_AUDIENCE: Callable[[str], str] | None = None
_REMOTE_EVENT_TYPES: tuple[str, ...] = ()


def configure_event_audience(audience: Callable[[str], str], *, event_types: Collection[str]) -> None:
    global _EVENT_AUDIENCE, _REMOTE_EVENT_TYPES
    _EVENT_AUDIENCE = audience
    _REMOTE_EVENT_TYPES = tuple(event_type for event_type in event_types if audience(event_type) == "all")


def remote_event_types() -> tuple[str, ...]:
    return _REMOTE_EVENT_TYPES


def remote_event_allowed(event_type: str) -> bool:
    return _EVENT_AUDIENCE is not None and _EVENT_AUDIENCE(event_type) == "all"


# 事件回路钩子由 event_store 启动时装配（set_event_loop_hooks），传输层不反向依赖事件存储：注册唤醒认领，writer 送达确认批量落库。
NotifyHook = Callable[[], None]
DeliverAckHook = Callable[[Collection[int]], Awaitable[None]]
_notify_hook: NotifyHook | None = None
_deliver_ack_hook: DeliverAckHook | None = None


@dataclass(frozen=True)
class StreamBinding:
    user_id: int
    origin_kind: str
    origin_id: str
    dispatcher: JsonRpcDispatcher


def set_event_loop_hooks(*, notify: NotifyHook, deliver_ack: DeliverAckHook) -> None:
    global _notify_hook, _deliver_ack_hook
    _notify_hook = notify
    _deliver_ack_hook = deliver_ack


async def close_socket(websocket: WebSocket, code: int, *, reason: str = "", timeout: float = 5) -> None:
    try:
        async with asyncio.timeout(timeout):
            await websocket.close(code=code, reason=reason)
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        logger.warning("gateway close failed", extra={"code": code, "error_type": type(exc).__name__})


class ConnectionManager:
    def __init__(self) -> None:
        self.active_connections: dict[int, WebSocket] = {}
        self._dispatchers: dict[int, JsonRpcDispatcher] = {}
        self._remote_dispatchers: dict[int, dict[str, JsonRpcDispatcher]] = {}
        self._streams: dict[str, StreamBinding] = {}
        self._desktop_contexts: dict[int, ChatRequestClientContext | None] = {}

    async def connect(self, websocket: WebSocket, user_id: int) -> None:
        prior = self.active_connections.get(user_id)
        await websocket.accept()
        self.active_connections[user_id] = websocket
        logger.info("User connected", extra={"user_id": user_id})
        if prior is not None:
            await close_socket(prior, 1000)

    def disconnect(self, websocket: WebSocket, user_id: int) -> None:
        if self.active_connections.get(user_id) is websocket:
            del self.active_connections[user_id]
            logger.info("User socket disconnected", extra={"user_id": user_id})

    def register_dispatcher(
        self,
        user_id: int,
        dispatcher: JsonRpcDispatcher,
        *,
        login_record_id: int,
        client_context: ChatRequestClientContext | None = None,
    ) -> None:
        self._dispatchers[user_id] = dispatcher
        self._desktop_contexts[user_id] = client_context
        self._streams[dispatcher.stream_id] = StreamBinding(user_id, "desktop", str(login_record_id), dispatcher)
        dispatcher.start_writer()
        logger.info("User dispatcher registered", extra={"user_id": user_id})
        if _notify_hook is not None:
            _notify_hook()

    async def aunregister_dispatcher(self, user_id: int) -> None:
        dispatcher = self._dispatchers.pop(user_id, None)
        self._desktop_contexts.pop(user_id, None)
        if dispatcher is not None:
            self._streams.pop(dispatcher.stream_id, None)
            await self._stop_dispatcher(user_id, dispatcher)
        logger.info("User dispatcher async unregistered", extra={"user_id": user_id})

    async def _stop_dispatcher(self, user_id: int, dispatcher: JsonRpcDispatcher) -> None:
        await dispatcher.stop_writer()
        delivered = dispatcher.drain_delivered_ids()
        if delivered and _deliver_ack_hook is not None:
            try:
                await _deliver_ack_hook(delivered)
            except Exception:
                # 事件回路已接管确认重试，不阻断连接资源释放。
                logger.warning("mark delivered outbox events failed", extra={"user_id": user_id}, exc_info=True)

    def get_dispatcher(self, user_id: int) -> JsonRpcDispatcher | None:
        return self._dispatchers.get(user_id)

    def desktop_client_context(self, user_id: int) -> ChatRequestClientContext | None:
        return self._desktop_contexts.get(user_id)

    def is_connected(self, user_id: int) -> bool:
        return user_id in self.active_connections

    def is_available(self, user_id: int) -> bool:
        return user_id in self.active_connections or user_id in self._dispatchers

    def local_user_ids(self) -> list[int]:
        return list(self._dispatchers)

    def register_remote(
        self, user_id: int, connection_id: str, dispatcher: JsonRpcDispatcher, *, device_id: int
    ) -> None:
        self._remote_dispatchers.setdefault(user_id, {})[connection_id] = dispatcher
        self._streams[dispatcher.stream_id] = StreamBinding(user_id, "remote", str(device_id), dispatcher)
        dispatcher.start_writer()
        if _notify_hook is not None:
            _notify_hook()

    async def unregister_remote(self, user_id: int, connection_id: str) -> None:
        peers = self._remote_dispatchers.get(user_id, {})
        dispatcher = peers.pop(connection_id, None)
        if not peers:
            self._remote_dispatchers.pop(user_id, None)
        if dispatcher is not None:
            self._streams.pop(dispatcher.stream_id, None)
            await self._stop_dispatcher(user_id, dispatcher)

    def authenticated_dispatcher(
        self, user_id: int, stream_id: str, origin_kind: str, origin_id: str
    ) -> JsonRpcDispatcher | None:
        binding = self._streams.get(stream_id)
        if binding is None or (
            binding.user_id != user_id or binding.origin_kind != origin_kind or binding.origin_id != origin_id
        ):
            return None
        return binding.dispatcher

    def event_user_ids(self) -> list[int]:
        return list(self._dispatchers.keys() | self._remote_dispatchers.keys())

    def has_connected_remote(self, user_id: int) -> bool:
        return any(peer.has_sender for peer in self._remote_dispatchers.get(user_id, {}).values())

    def event_dispatchers(self, user_id: int, event_type: str | None = None) -> list[JsonRpcDispatcher]:
        peers = []
        if (desktop := self.get_dispatcher(user_id)) is not None:
            peers.append(desktop)
        if event_type is None or remote_event_allowed(event_type):
            peers.extend(self._remote_dispatchers.get(user_id, {}).values())
        return peers

    async def publish_event(
        self,
        user_id: int,
        event_type: str,
        payload: object = None,
        *,
        session_id: str | None = None,
        event_id: int | None = None,
    ) -> bool:
        peers = self.event_dispatchers(user_id, event_type)
        if not peers:
            return False
        if event_type == "companion.message" and isinstance(payload, dict) and payload.get("notify_desktop"):
            desktop = self.get_dispatcher(user_id)
            if desktop is None or not desktop.has_sender or payload.get("timestamp", 0) < desktop.connected_at_ms:
                payload = {**payload, "notify_desktop": False}
        try:
            serialized = serialize_event(event_type, payload)
        except Exception:
            if event_id is not None:
                raise
            for peer in peers:
                peer.require_snapshot()
            logger.warning(
                "shared event validation failed", extra={"user_id": user_id, "event_type": event_type}, exc_info=True
            )
            return False
        rejected = [peer for peer in peers if not peer.enqueue_serialized(event_type, serialized, session_id, event_id)]
        accepted = len(rejected) < len(peers)
        if accepted and event_id is not None:
            # 其他连接送达后 outbox 可结算，拒收的连接须独立恢复。
            for peer in rejected:
                peer.require_snapshot()
        return accepted


class UserEventPublisher:
    """业务事件扇出与连接级 RPC/ACK 分离，设备指令仍只走桌面 dispatcher。"""

    def __init__(self, user_id: int) -> None:
        self.user_id = user_id

    async def push_event(self, event_type: str, payload: object = None, session_id: str | None = None) -> None:
        await MANAGER.publish_event(self.user_id, event_type, payload, session_id=session_id)


MANAGER = ConnectionManager()
