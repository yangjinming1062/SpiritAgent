import asyncio
import contextlib
import json
from collections.abc import Awaitable, Callable, Collection
from dataclasses import dataclass, field
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect
from features.accounts.deps import active_remote_session_ids, is_remote_session_active
from features.accounts.gateway import GatewayIdentity
from features.accounts.session_operations import is_login_active
from features.companion.proactive_runtime import observe_companion_presence
from features.conversation.session_operations import ensure_main_conversation
from infrastructure.api_ids import ResourceId
from infrastructure.async_io import KeyedLocks, cancel_and_wait, cancel_tasks, wait_for_task
from infrastructure.config import SETTINGS
from infrastructure.constants import JSONRPC_INVALID_PARAMS
from infrastructure.correlation import REQUEST_ID_HEADER, adopt_inbound
from infrastructure.logger import get_logger
from pydantic import ValidationError
from runtime.chat_accounts import (
    acquire_account_runtime,
    drain_account_turns,
    release_account_runtime,
    release_unused_account_runtime,
)
from runtime.conversation import ToolsSyncResult
from runtime.desktop.connection import MANAGER
from runtime.desktop.ipc import discard_user, pending_call_ids, resolve_future
from runtime.desktop.jsonrpc import GatewayResumeReply, JsonRpcDispatcher, JsonRpcError
from runtime.task_supervisor import TASK_SUPERVISOR
from runtime.tools.registry import REGISTRY
from runtime.user_maintenance import is_user_in_maintenance
from workflows.companion.operations import (
    companion_signal,
    forget_companion_state,
    interrupt_unavailable_companion_turns,
)

from entrypoints.desktop.contracts import RPC_CONTRACTS, GatewayResumeResult

logger = get_logger(__name__)


@dataclass
class UserGatewaySession:
    user_id: int
    login_record_id: int
    dispatcher: JsonRpcDispatcher
    device_id: int | None = None
    connection_id: str = "desktop"
    websocket: WebSocket | None = None
    background_tasks: set[asyncio.Task] = field(default_factory=set)
    grace_timer_task: asyncio.Task | None = None

    async def authorized(self) -> bool:
        if is_user_in_maintenance(self.user_id):
            return False
        if self.device_id is not None:
            return await is_remote_session_active(self.user_id, self.device_id)
        return await is_login_active(self.user_id, self.login_record_id)

    def track(self, task: asyncio.Task) -> None:
        self.background_tasks.add(task)
        TASK_SUPERVISOR.register(
            task,
            owner="channels.remote" if self.device_id is not None else "channels.desktop",
            user_id=self.user_id,
            on_error=lambda done: logger.warning(
                "gateway background task failed", extra={"user_id": self.user_id}, exc_info=done.exception()
            ),
        )

        task.add_done_callback(self.background_tasks.discard)


_USER_SESSIONS: dict[int, UserGatewaySession] = {}
_REMOTE_SESSIONS: dict[int, dict[str, UserGatewaySession]] = {}
_GRACE_TIMER_TASKS: set[asyncio.Task] = set()
_USER_LOCKS = KeyedLocks[int]()
_MAX_IN_FLIGHT_REQUESTS = 32


def _user_lock(user_id: ResourceId) -> asyncio.Lock:
    return _USER_LOCKS[user_id]


async def drain() -> None:
    tasks: list[asyncio.Task | None] = list(_GRACE_TIMER_TASKS)
    for session in [
        *_USER_SESSIONS.values(),
        *(peer for peers in _REMOTE_SESSIONS.values() for peer in peers.values()),
    ]:
        tasks.extend(session.background_tasks)
    await cancel_and_wait(tasks)
    await drain_account_turns()
    for user_id in list(_USER_SESSIONS):
        await terminate_user_gateway(user_id)
    for user_id in list(_REMOTE_SESSIONS):
        await terminate_remote_sessions(user_id)


async def _terminate_user_gateway_locked(user_id: ResourceId, login_record_ids: Collection[int] | None = None) -> None:
    session = _USER_SESSIONS.get(user_id)
    if session is None or (login_record_ids is not None and session.login_record_id not in login_record_ids):
        release_unused_account_runtime(user_id)
        return
    _USER_SESSIONS.pop(user_id, None)
    session.dispatcher.set_sender(None)
    if (websocket := MANAGER.active_connections.get(user_id)) is not None:
        MANAGER.disconnect(websocket, user_id)
        with contextlib.suppress(Exception):
            async with asyncio.timeout(5):
                await websocket.close(code=1012 if is_user_in_maintenance(user_id) else 1008)
    await cancel_and_wait([session.grace_timer_task, *session.background_tasks])
    await MANAGER.aunregister_dispatcher(user_id)
    REGISTRY.clear_runner_tools(user_id)
    discard_user(user_id)
    forget_companion_state(user_id)
    release_account_runtime(user_id, "desktop")
    await observe_companion_presence(user_id, False, presentation_mode=None)
    await interrupt_unavailable_companion_turns(user_id)


async def terminate_user_gateway(
    user_id: ResourceId, *, login_record_ids: Collection[int] | None = None, revoked_only: bool = False
) -> None:
    async with _user_lock(user_id):
        if revoked_only:
            session = _USER_SESSIONS.get(user_id)
            if session is None or await is_login_active(user_id, session.login_record_id):
                return
        # 撤权已提交，取消请求不能在移除会话索引后中断资源释放。
        await wait_for_task(asyncio.create_task(_terminate_user_gateway_locked(user_id, login_record_ids)))


async def _terminate_remote_sessions_locked(user_id: ResourceId, sessions: list[UserGatewaySession]) -> None:
    for session in sessions:
        connection_id = session.connection_id
        _REMOTE_SESSIONS[user_id].pop(connection_id, None)
        session.dispatcher.set_sender(None)
        if session.websocket is not None:
            with contextlib.suppress(Exception):
                async with asyncio.timeout(5):
                    await session.websocket.close(code=1012 if is_user_in_maintenance(user_id) else 1008)
        await cancel_and_wait([session.grace_timer_task, *session.background_tasks])
        try:
            await MANAGER.unregister_remote(user_id, connection_id)
        finally:
            release_account_runtime(user_id, connection_id)
    if not _REMOTE_SESSIONS.get(user_id):
        _REMOTE_SESSIONS.pop(user_id, None)
        await interrupt_unavailable_companion_turns(user_id)
    release_unused_account_runtime(user_id)


async def terminate_remote_sessions(
    user_id: ResourceId, device_ids: Collection[int] | None = None, *, revoked_only: bool = False
) -> None:
    async with _user_lock(user_id):
        sessions = [
            session
            for session in _REMOTE_SESSIONS.get(user_id, {}).values()
            if device_ids is None or session.device_id in device_ids
        ]
        if revoked_only:
            active_ids = await active_remote_session_ids(
                user_id, {session.device_id for session in sessions if session.device_id is not None}
            )
            sessions = [session for session in sessions if session.device_id not in active_ids]
            if not sessions:
                return
        await wait_for_task(asyncio.create_task(_terminate_remote_sessions_locked(user_id, sessions)))


async def _expire_disconnected_gateway(user_id: ResourceId) -> None:
    try:
        await asyncio.sleep(SETTINGS.desktop_disconnect_grace_seconds)
        async with _user_lock(user_id):
            if not MANAGER.is_connected(user_id):
                await _terminate_user_gateway_locked(user_id)
    except asyncio.CancelledError:
        pass


async def _expire_disconnected_remote(user_id: ResourceId, connection_id: str, session: UserGatewaySession) -> None:
    try:
        await asyncio.sleep(SETTINGS.desktop_disconnect_grace_seconds)
        async with _user_lock(user_id):
            if _REMOTE_SESSIONS.get(user_id, {}).get(connection_id) is not session or session.websocket is not None:
                return
            _REMOTE_SESSIONS[user_id].pop(connection_id, None)
            if not _REMOTE_SESSIONS[user_id]:
                _REMOTE_SESSIONS.pop(user_id)
            await cancel_and_wait(list(session.background_tasks))
            await MANAGER.unregister_remote(user_id, connection_id)
            release_account_runtime(user_id, connection_id)
    except asyncio.CancelledError:
        pass


def _ws_transport(
    websocket: WebSocket,
) -> tuple[Callable[[dict[str, Any]], Awaitable[bool]], Callable[[], Awaitable[None]]]:
    async def send(data: dict[str, Any]) -> bool:
        async with asyncio.timeout(15):
            await websocket.send_json(data)
        return True

    async def disconnect() -> None:
        with contextlib.suppress(WebSocketDisconnect, RuntimeError, TimeoutError):
            async with asyncio.timeout(1):
                await websocket.close(code=1013, reason="Gateway transport needs recovery")

    return send, disconnect


async def _read_socket(websocket: WebSocket, session: UserGatewaySession) -> None:
    requests: set[asyncio.Task[None]] = set()
    try:
        while True:
            data = await websocket.receive_text()
            async with _user_lock(session.user_id):
                current = (
                    _REMOTE_SESSIONS.get(session.user_id, {}).get(session.connection_id) is session
                    and session.websocket is websocket
                    if session.device_id is not None
                    else _USER_SESSIONS.get(session.user_id) is session
                    and MANAGER.active_connections.get(session.user_id) is websocket
                )
                if not current:
                    return
                valid = await session.authorized()
                if valid:
                    if len(requests) >= _MAX_IN_FLIGHT_REQUESTS:
                        await websocket.close(code=1013, reason="Too many pending requests")
                        return
                    dispatch_task = asyncio.create_task(session.dispatcher.handle_raw(data))
                    requests.add(dispatch_task)
                    dispatch_task.add_done_callback(requests.discard)
                    session.track(dispatch_task)
            if not valid:
                if session.device_id is not None:
                    await terminate_remote_sessions(session.user_id, {session.device_id})
                else:
                    await terminate_user_gateway(session.user_id, login_record_ids={session.login_record_id})
                return
    finally:
        # 请求归当前连接；已受理的聊天回合归账户，不随断连取消。
        await cancel_and_wait(list(requests))


async def handle_chat_websocket(websocket: WebSocket, ticket: GatewayIdentity) -> None:
    adopt_inbound(websocket.headers.get(REQUEST_ID_HEADER))
    if ticket.login_record_id is None:
        await websocket.close(code=1008)
        return
    user_id = ticket.user_id
    async with _user_lock(user_id):
        if is_user_in_maintenance(user_id) or not await is_login_active(user_id, ticket.login_record_id):
            await websocket.close(code=1012 if is_user_in_maintenance(user_id) else 1008)
            return
        session = _USER_SESSIONS.get(user_id)
        if session is not None and session.login_record_id != ticket.login_record_id:
            await _terminate_user_gateway_locked(user_id)
            session = None
        elif session is not None and session.websocket is not None:
            await cancel_and_wait(list(session.background_tasks))
            # 新连接接管时，旧连接的 finally 可能不再负责清理。
            await observe_companion_presence(user_id, False, presentation_mode=None)
        try:
            await MANAGER.connect(websocket, user_id)
            await ensure_main_conversation(user_id)
            if session is None:
                acquire_account_runtime(user_id, "desktop")
                session = UserGatewaySession(
                    user_id=user_id,
                    login_record_id=ticket.login_record_id,
                    dispatcher=JsonRpcDispatcher(*_ws_transport(websocket)),
                    websocket=websocket,
                )
                _USER_SESSIONS[user_id] = session
                _register_session_handlers(session)
            else:
                if session.grace_timer_task is not None:
                    cancel_tasks((session.grace_timer_task,))
                    session.grace_timer_task = None
                session.dispatcher.set_sender(*_ws_transport(websocket))
                session.websocket = websocket
            session.dispatcher.enable_hold()
            MANAGER.register_dispatcher(
                user_id,
                session.dispatcher,
                login_record_id=ticket.login_record_id,
                client_context=ticket.client_context,
            )
        except BaseException:
            logger.exception("desktop websocket initialization failed", extra={"user_id": user_id})
            await _terminate_user_gateway_locked(user_id)
            MANAGER.disconnect(websocket, user_id)
            with contextlib.suppress(Exception):
                await websocket.close(code=1011)
            raise
    try:
        await _read_socket(websocket, session)
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        async with _user_lock(user_id):
            if MANAGER.active_connections.get(user_id) is websocket:
                MANAGER.disconnect(websocket, user_id)
                session.dispatcher.set_sender(None)
                session.websocket = None
                task = asyncio.create_task(_expire_disconnected_gateway(user_id))
                _GRACE_TIMER_TASKS.add(task)
                TASK_SUPERVISOR.register(task, owner="channels.desktop.grace", user_id=user_id)
                task.add_done_callback(_GRACE_TIMER_TASKS.discard)
                session.grace_timer_task = task
                await observe_companion_presence(user_id, False, presentation_mode=None)
                await interrupt_unavailable_companion_turns(user_id)


async def handle_remote_websocket(websocket: WebSocket, identity: GatewayIdentity) -> None:
    adopt_inbound(websocket.headers.get(REQUEST_ID_HEADER))
    if identity.device_id is None:
        await websocket.close(code=1008)
        return
    user_id = identity.user_id
    session: UserGatewaySession | None = None
    async with _user_lock(user_id):
        if is_user_in_maintenance(user_id) or not await is_remote_session_active(user_id, identity.device_id):
            await websocket.close(code=1012 if is_user_in_maintenance(user_id) else 1008)
            return
        await websocket.accept()
        try:
            await ensure_main_conversation(user_id)
            if identity.stream_id is not None:
                candidate = _REMOTE_SESSIONS.get(user_id, {}).get(identity.stream_id)
                if candidate is not None and candidate.device_id == identity.device_id and candidate.websocket is None:
                    session = candidate
            if session is None:
                dispatcher = JsonRpcDispatcher(*_ws_transport(websocket))
                connection_id = dispatcher.stream_id
                acquire_account_runtime(user_id, connection_id)
                session = UserGatewaySession(
                    user_id=user_id,
                    login_record_id=0,
                    device_id=identity.device_id,
                    dispatcher=dispatcher,
                    connection_id=connection_id,
                    websocket=websocket,
                )
                _REMOTE_SESSIONS.setdefault(user_id, {})[connection_id] = session
                _register_session_handlers(session)
            else:
                if session.grace_timer_task is not None:
                    cancel_tasks((session.grace_timer_task,))
                    session.grace_timer_task = None
                session.dispatcher.set_sender(*_ws_transport(websocket))
                session.websocket = websocket
            session.dispatcher.enable_hold()
            MANAGER.register_remote(user_id, session.connection_id, session.dispatcher, device_id=identity.device_id)
        except BaseException:
            if session is not None:
                _REMOTE_SESSIONS.get(user_id, {}).pop(session.connection_id, None)
                await MANAGER.unregister_remote(user_id, session.connection_id)
                release_account_runtime(user_id, session.connection_id)
            release_unused_account_runtime(user_id)
            with contextlib.suppress(Exception):
                await websocket.close(code=1011)
            raise
    try:
        await _read_socket(websocket, session)
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        async with _user_lock(user_id):
            if (
                _REMOTE_SESSIONS.get(user_id, {}).get(session.connection_id) is session
                and session.websocket is websocket
            ):
                session.websocket = None
                session.dispatcher.set_sender(None)
                task = asyncio.create_task(_expire_disconnected_remote(user_id, session.connection_id, session))
                _GRACE_TIMER_TASKS.add(task)
                TASK_SUPERVISOR.register(task, owner="channels.remote.grace", user_id=user_id)
                task.add_done_callback(_GRACE_TIMER_TASKS.discard)
                session.grace_timer_task = task
                await interrupt_unavailable_companion_turns(user_id)


def _register_session_handlers(session: UserGatewaySession) -> None:
    dispatcher = session.dispatcher
    user_id = session.user_id

    def register(method: str, handler: Callable[[dict], Awaitable[Any]]) -> None:
        contract = RPC_CONTRACTS[method]
        if session.device_id is not None and not contract.remote:
            return

        async def validated(params: dict[str, Any]) -> Any:
            try:
                request = contract.request.model_validate(params)
            except ValidationError as exc:
                raise JsonRpcError(
                    JSONRPC_INVALID_PARAMS,
                    "Invalid request parameters",
                    details={"validation": exc.errors(include_input=False, include_url=False, include_context=False)},
                ) from exc
            return await handler(request.model_dump(exclude_unset=True))

        dispatcher.register(method, validated, concurrent=contract.concurrent)

    async def gateway_resume(params: dict) -> GatewayResumeReply:
        def build_result(replayed: bool, current_seq: int) -> dict[str, Any]:
            return GatewayResumeResult(
                stream_id=dispatcher.stream_id,
                current_seq=current_seq,
                recovery="replayed" if replayed else "snapshot_required",
                pending_calls=pending_call_ids(user_id) if session.device_id is None else [],
            ).model_dump()

        last_seq = params.get("last_seq") if params.get("stream_id") == dispatcher.stream_id else None
        return GatewayResumeReply(last_seq, build_result)

    register("gateway.resume", gateway_resume)

    async def gateway_ack(params: dict) -> dict:
        seq = params["seq"]
        pruned = await dispatcher.ack(seq)
        if pruned is None:
            raise JsonRpcError(JSONRPC_INVALID_PARAMS, "Acknowledgement exceeds the last sent stream sequence")
        return {"acked": seq, "pruned": pruned}

    register("gateway.ack", gateway_ack)

    async def gateway_ping(_params: dict) -> dict:
        return {}

    register("gateway.ping", gateway_ping)

    async def tool_result_handler(params: dict) -> dict:
        call_id = params["call_id"]
        result = params["result"]
        if not isinstance(result, str):
            result = json.dumps(result, ensure_ascii=False)
        accepted = resolve_future(user_id, call_id, result)
        return {"status": "accepted" if accepted else "no_longer_pending"}

    register("tool.result", tool_result_handler)

    async def tools_sync(params: dict) -> dict:
        tools = params["tools"]
        accepted: list[dict[str, Any]] = []
        for tool in tools:
            # 与服务端工具同名的本机工具永远派发不到（服务端优先），一并下发还会让模型看到重名工具。
            if REGISTRY.get_location(user_id, tool["name"]) in ("backend", "memory"):
                logger.warning(
                    "runner tool shadows a backend tool; skipped", extra={"user_id": user_id, "tool_name": tool["name"]}
                )
                continue
            accepted.append(tool)
        REGISTRY.update_runner_tools(user_id, accepted)
        return ToolsSyncResult(count=len(accepted)).model_dump()

    register("tools.sync", tools_sync)

    async def device_presence(params: dict) -> dict:
        return await companion_signal(user_id, params)

    register("companion.signal", device_presence)
