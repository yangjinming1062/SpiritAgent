import asyncio
from collections import OrderedDict, deque
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from infrastructure.api_errors import api_error
from infrastructure.async_io import cancel_and_wait, cancel_tasks
from infrastructure.constants import (
    JSON_RPC_VERSION,
    JSONRPC_INTERNAL_ERROR,
    JSONRPC_INVALID_PARAMS,
    JSONRPC_INVALID_REQUEST,
    JSONRPC_METHOD_NOT_FOUND,
    JSONRPC_PARSE_ERROR,
)
from infrastructure.logger import get_logger
from infrastructure.text import strict_json_loads, utc_now
from pydantic import JsonValue

from runtime.desktop.buffer import BufferedFrame, ReplayBuffer
from runtime.task_supervisor import TASK_SUPERVISOR

logger = get_logger(__name__)

OUTBOX_QUEUE_MAX = 1024
_TOOL_CANCEL_QUEUE_RESERVE = 32
_EVENT_SERIALIZER: Callable[[str, Any], dict[str, JsonValue]] | None = None


def configure_event_serializer(serializer: Callable[[str, Any], dict[str, JsonValue]]) -> None:
    global _EVENT_SERIALIZER
    _EVENT_SERIALIZER = serializer


def serialize_event(event_type: str, payload: Any) -> Any:
    return _EVENT_SERIALIZER(event_type, payload) if _EVENT_SERIALIZER is not None else payload


class JsonRpcError(Exception):
    def __init__(self, code: int, message: str, *, details: JsonValue = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details


# Handler 返回 JSON-RPC result。raise JsonRpcError 会以结构化错误回复；其他异常统一变 -32603。
Handler = Callable[[dict[str, Any]], Awaitable[Any]]

Sender = Callable[[dict[str, Any]], Awaitable[bool]]
Disconnect = Callable[[], Awaitable[None]]

_HOLD_TIMEOUT_SECONDS = 10.0


@dataclass(frozen=True, slots=True)
class GatewayResumeReply:
    last_seq: int | None
    build_result: Callable[[bool, int], dict[str, Any]]


class JsonRpcDispatcher:
    def __init__(self, send: Sender, disconnect: Disconnect | None = None) -> None:
        self.stream_id = uuid4().hex
        self._sender: Sender | None = send
        self._disconnect = disconnect
        self.connected_at_ms = int(utc_now().timestamp() * 1000)
        self.replay_buffer = ReplayBuffer()
        self._handlers: dict[str, Handler] = {}
        self._concurrent_methods: set[str] = set()
        self._request_lock = asyncio.Lock()
        self._send_lock = asyncio.Lock()
        self._hold_events = False
        self._hold_timeout_task: asyncio.Task[None] | None = None
        self._outbox = deque[BufferedFrame]()
        self._unsent_tools: dict[str, BufferedFrame] = {}
        self._writer_ready = asyncio.Event()
        self._writer_task: asyncio.Task[None] | None = None
        self._closed = False
        self._snapshot_generation = 0
        self._pending_event_ids: set[int] = set()
        self._settled_event_ids: OrderedDict[int, None] = OrderedDict()
        self._delivered_ids: set[int] = set()

    def set_sender(self, send: Sender | None, disconnect: Disconnect | None = None) -> None:
        if send is not None:
            self.connected_at_ms = int(utc_now().timestamp() * 1000)
        self._sender = send
        self._disconnect = disconnect
        self._writer_ready.set()

    @property
    def has_sender(self) -> bool:
        return self._sender is not None

    async def _disconnect_sender(self, sender: Sender) -> None:
        if self._sender is sender:
            disconnect = self._disconnect
            self.set_sender(None)
            if disconnect is not None:
                try:
                    await disconnect()
                except Exception:
                    logger.warning("gateway socket close failed", extra={"stream_id": self.stream_id}, exc_info=True)

    async def _send(self, frame: dict[str, Any]) -> bool:
        sender = self._sender
        if sender is None:
            return False
        try:
            if await sender(frame):
                return True
        except Exception:
            logger.warning("gateway socket write failed", extra={"stream_id": self.stream_id}, exc_info=True)
        await self._disconnect_sender(sender)
        return False

    def start_writer(self) -> None:
        if self._writer_task is None or self._writer_task.done():
            self._writer_task = asyncio.create_task(self._writer_loop())
            TASK_SUPERVISOR.register(self._writer_task, owner="gateway.writer")

    async def stop_writer(self) -> None:
        self._closed = True
        self.set_sender(None)
        try:
            await cancel_and_wait((self._writer_task, self._hold_timeout_task))
        finally:
            self._writer_task = self._hold_timeout_task = None
            self._outbox.clear()
            self._unsent_tools.clear()
            self._pending_event_ids.clear()

    def drain_delivered_ids(self) -> set[int]:
        ids, self._delivered_ids = self._delivered_ids, set()
        return ids

    async def _writer_loop(self) -> None:
        while True:
            await self._writer_ready.wait()
            self._writer_ready.clear()
            async with self._send_lock:
                if self._hold_events or (sender := self._sender) is None:
                    continue
                if self._snapshot_generation:
                    await self._disconnect_sender(sender)
                elif self._outbox and await self._send_next() and self._outbox:
                    self._writer_ready.set()

    def _cancel_hold_timeout(self) -> None:
        task = self._hold_timeout_task
        self._hold_timeout_task = None
        # 超时任务自身触发 flush 时不能自我取消，否则 flush 在首个挂起点中断、hold 永不释放
        cancel_tasks((task,))

    def enable_hold(self) -> None:
        """连接恢复前暂存事件，gateway.resume 重放或冲刷后恢复交付。"""
        self._hold_events = True
        self._cancel_hold_timeout()

        async def _timeout_flush() -> None:
            await asyncio.sleep(_HOLD_TIMEOUT_SECONDS)
            if self._hold_events:
                logger.warning("Event hold timed out without mount request; forcing flush_unsent")
                await self.flush_unsent()

        self._hold_timeout_task = asyncio.create_task(_timeout_flush())
        TASK_SUPERVISOR.register(self._hold_timeout_task, owner="gateway.resume")

    def register(self, method: str, handler: Handler, *, concurrent: bool = False) -> None:
        """仅不依赖普通请求执行顺序的处理器可并发运行。"""
        self._handlers[method] = handler
        if concurrent:
            self._concurrent_methods.add(method)
        else:
            self._concurrent_methods.discard(method)

    async def handle_raw(self, data: str) -> None:
        """解析原始 WS 帧并派发：JSON 非法返回 -32700，非对象返回 -32600；错误回复 id 按 JSON-RPC 2.0 §5.1 为 null。"""
        try:
            msg = strict_json_loads(data)
        except ValueError:
            await self._reply_error(None, JSONRPC_PARSE_ERROR, "Parse error: malformed JSON")
            return
        if not isinstance(msg, dict):
            await self._reply_error(None, JSONRPC_INVALID_REQUEST, "Request must be a JSON object")
            return
        await self.handle(msg)

    async def handle(self, msg: dict) -> None:
        method = msg.get("method")
        if isinstance(method, str) and method in self._concurrent_methods:
            await self._handle(msg)
        else:
            async with self._request_lock:
                await self._handle(msg)

    async def _handle(self, msg: dict) -> None:
        msg_id = msg.get("id")
        method = msg.get("method")
        params = msg.get("params", {})
        if msg.get("jsonrpc") != JSON_RPC_VERSION:
            await self._reply_error(None, JSONRPC_INVALID_REQUEST, "jsonrpc must be 2.0")
            return
        if "id" in msg and msg_id is not None and (type(msg_id) not in (str, int)):
            await self._reply_error(None, JSONRPC_INVALID_REQUEST, "id must be a string, integer or null")
            return
        if not isinstance(method, str) or not method:
            await self._reply_error(msg_id, JSONRPC_INVALID_REQUEST, "method must be a non-empty string")
            return
        is_notification = "id" not in msg
        if not isinstance(params, dict):
            if is_notification:
                logger.warning("jsonrpc notification params must be an object", extra={"method": method})
            else:
                await self._reply_error(msg_id, JSONRPC_INVALID_PARAMS, "params must be an object")
            return

        handler = self._handlers.get(method)
        if handler is None:
            if is_notification:
                logger.warning("jsonrpc notification for unknown method", extra={"method": method})
                return
            await self._reply_error(msg_id, JSONRPC_METHOD_NOT_FOUND, f"Method not found: {method}")
            return

        try:
            result = await handler(params)
        except JsonRpcError as e:
            if is_notification:
                logger.warning("jsonrpc notification rejected", extra={"method": method, "code": e.code})
                return
            await self._reply_error(msg_id, e.code, e.message, details=e.details)
            return
        except Exception as e:
            # 不外泄内部细节：完整异常记在服务端日志，向 renderer 发清洗后的标签（PROTOCOL「错误信封」）
            logger.exception("jsonrpc method failed", extra={"method": method})
            if is_notification:
                return
            label = f"{type(e).__name__}: {e}"
            await self._reply_error(msg_id, JSONRPC_INTERNAL_ERROR, label)
            return

        if is_notification:
            return
        await self._reply_result(msg_id, result)

    def enqueue_event(
        self, event_type: str, payload: Any = None, session_id: str | None = None, event_id: int | None = None
    ) -> bool:
        return self.enqueue_serialized(event_type, serialize_event(event_type, payload), session_id, event_id)

    def cancel_unsent_tool(self, call_id: str) -> bool:
        entry = self._unsent_tools.pop(call_id, None)
        if entry is None:
            return False
        # 原位替换以保持序号连续。尝试发送后必须另发取消指令。
        entry.frame["params"] = {
            "type": "tool.cancel",
            "stream_id": self.stream_id,
            "seq": entry.seq,
            "payload": {"call_id": call_id},
        }
        return True

    def require_snapshot(self) -> None:
        self._snapshot_generation += 1
        self._writer_ready.set()

    def enqueue_serialized(self, event_type: str, payload: Any, session_id: str | None, event_id: int | None) -> bool:
        if self._closed:
            return False
        if event_id is not None:
            if event_id in self._settled_event_ids:
                self._delivered_ids.add(event_id)
                return True
            if event_id in self._pending_event_ids:
                return True
        if event_type == "tool.cancel" and self.cancel_unsent_tool(payload["call_id"]):
            return True
        if session_id is None and isinstance(payload, dict) and isinstance(payload.get("session_id"), str):
            session_id = payload["session_id"]
        params: dict[str, Any] = {"type": event_type, "stream_id": self.stream_id}
        if session_id is not None:
            params["session_id"] = session_id
        if payload is not None:
            params["payload"] = payload
        queue_limit = OUTBOX_QUEUE_MAX + (_TOOL_CANCEL_QUEUE_RESERVE if event_type == "tool.cancel" else 0)
        if len(self._outbox) >= queue_limit:
            logger.warning("outbox writer queue full", extra={"event_type": event_type, "event_id": event_id})
            if event_id is None and event_type not in ("tool.call", "tool.cancel"):
                self.require_snapshot()
            return False
        entry = self.replay_buffer.append({"jsonrpc": JSON_RPC_VERSION, "method": "event", "params": params}, event_id)
        self._outbox.append(entry)
        if event_type == "tool.call":
            self._unsent_tools[payload["call_id"]] = entry
        if event_id is not None:
            self._pending_event_ids.add(event_id)
        self._writer_ready.set()
        return True

    async def _send_next(self) -> bool:
        if self._sender is None:
            return False
        entry = self._outbox[0]
        params = entry.frame["params"]
        if params["type"] == "tool.call":
            self._unsent_tools.pop(params["payload"]["call_id"], None)
        if not await self._send(entry.frame) or self._closed:
            return False
        self._outbox.popleft()
        self.replay_buffer.record_sent(entry)
        if (event_id := entry.event_id) is not None:
            self._pending_event_ids.remove(event_id)
            self._delivered_ids.add(event_id)
            self._settled_event_ids[event_id] = None
            if len(self._settled_event_ids) > OUTBOX_QUEUE_MAX * 2:
                self._settled_event_ids.popitem(last=False)
        return True

    async def _flush_locked(self, replay: Iterable[BufferedFrame]) -> bool:
        sender = self._sender
        if sender is None:
            return False
        for entry in replay:
            if not await self._send(entry.frame) or self._sender is not sender:
                return False
        # 恢复只冲刷已入队的帧，新到帧由 writer 继续交付，避免慢连接一直无法挂载。
        for _ in range(len(self._outbox)):
            if not await self._send_next() or self._sender is not sender:
                return False
        return True

    async def flush_unsent(self) -> bool:
        """冲刷待处理帧，保留网关快照要求。"""
        async with self._send_lock:
            if not await self._flush_locked(self.replay_buffer.recent_cancels()):
                return False
            self._finish_hold()
            return True

    def _finish_hold(self) -> None:
        self._cancel_hold_timeout()
        self._hold_events = False
        self._writer_ready.set()

    async def ack(self, seq: int) -> int | None:
        async with self._send_lock:
            return self.replay_buffer.ack(seq) if seq <= self.replay_buffer.sent_seq else None

    async def _reply_result(self, msg_id: Any, result: Any) -> None:
        async with self._send_lock:
            if not isinstance(result, GatewayResumeReply):
                await self._send({"jsonrpc": JSON_RPC_VERSION, "id": msg_id, "result": result})
                return
            sender = self._sender
            replay = (
                self.replay_buffer.replay_since(result.last_seq)
                if not self._snapshot_generation and result.last_seq is not None
                else None
            )
            frames = replay if replay is not None else self.replay_buffer.recent_cancels()
            if not await self._flush_locked(frames):
                return
            generation = self._snapshot_generation
            payload = result.build_result(replay is not None and not generation, self.replay_buffer.sent_seq)
            if not await self._send({"jsonrpc": JSON_RPC_VERSION, "id": msg_id, "result": payload}):
                return
            if self._sender is not sender:
                return
            # 写结果时发生的丢帧可能晚于客户端取快照，须保留恢复标记。
            if self._snapshot_generation == generation:
                self._snapshot_generation = 0
            self._finish_hold()

    async def _reply_error(self, msg_id: Any, code: int, message: str, *, details: JsonValue = None) -> None:
        public = api_error(
            400 if code != JSONRPC_INTERNAL_ERROR else 500, message, code=f"rpc_{abs(code)}", details=details
        )
        error = {"code": code, "message": public.message, "data": public.model_dump(mode="json")}
        async with self._send_lock:
            await self._send({"jsonrpc": JSON_RPC_VERSION, "id": msg_id, "error": error})
