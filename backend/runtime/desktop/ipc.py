import asyncio
import json
from typing import Any

from infrastructure.async_io import wait_for_task
from infrastructure.config import SETTINGS
from infrastructure.logger import get_logger

from runtime.desktop.connection import MANAGER

logger = get_logger(__name__)

_PENDING: dict[int, dict[str, asyncio.Future[str]]] = {}


def _device_failure_result(message: str) -> str:
    """与客户端回传的失败同一信封，循环守卫按失败计数。"""
    return json.dumps({"ok": False, "error": message}, ensure_ascii=False)


_DESKTOP_GONE_ERROR = _device_failure_result(
    "Desktop disconnected before the tool call completed, so the outcome is unknown: the tool may or may "
    "not have run. Do not rerun it automatically; check its effects or ask the user first."
)


async def dispatch_device_call(user_id: int, call_id: str, payload: dict[str, Any]) -> str | None:
    """向用户桌面派发 tool.call 并等待 tool.result；桌面无 dispatcher 或入队失败时返回 None。等待对象先于派发登记（毫秒级工具结果可能早于入队返回），之后直接持对象等待。"""
    dispatcher = MANAGER.get_dispatcher(user_id)
    if dispatcher is None or not MANAGER.is_connected(user_id):
        return None
    calls = _PENDING.setdefault(user_id, {})
    if call_id in calls:
        return _device_failure_result("This tool call is already pending. Check its result before attempting it again.")
    calls[call_id] = fut = asyncio.get_running_loop().create_future()
    try:
        if not dispatcher.enqueue_event("tool.call", payload):
            return None
        timeout = SETTINGS.ipc_future_timeout_seconds
        try:
            return await asyncio.wait_for(fut, timeout=timeout)
        except TimeoutError:
            if dispatcher.cancel_unsent_tool(call_id):
                return _device_failure_result(
                    f"Tool call {call_id} timed out in the queue and was withdrawn before delivery."
                )
            # 超时不代表未执行，工具可能仍在本机运行：按结果未知告知模型，由其核对实际效果或询问用户，不能直接重做。
            return _device_failure_result(
                f"Tool execution timeout for call {call_id} (no response within {timeout}s), so the outcome is "
                "unknown: the tool may or may not have run, or may still be running. Do not rerun it "
                "automatically; check its effects or ask the user first."
            )
    except asyncio.CancelledError:
        # 回合被中断（停止对话等）时请桌面取消这次调用；取消只是请求，不撤销已发生的本机副作用。
        fut.cancel()
        await wait_for_task(asyncio.create_task(_send_tool_cancel(user_id, call_id)))
        raise
    finally:
        # 覆盖成功 / 未入队 / 超时 / 外部取消：不清理会在 _PENDING 里留下永久句柄。
        if calls.get(call_id) is fut:
            del calls[call_id]
        if not calls and _PENDING.get(user_id) is calls:
            del _PENDING[user_id]


async def _send_tool_cancel(user_id: int, call_id: str) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + min(5.0, SETTINGS.desktop_disconnect_grace_seconds)
    try:
        async with asyncio.timeout_at(deadline):
            while (current := MANAGER.get_dispatcher(user_id)) is not None:
                if current.enqueue_event("tool.cancel", {"call_id": call_id}):
                    return
                await asyncio.sleep(0.25)
    except TimeoutError:
        pass
    logger.warning("tool cancellation could not be queued", extra={"user_id": user_id, "call_id": call_id})


def resolve_future(user_id: int, call_id: str, result: str) -> bool:
    calls = _PENDING.get(user_id)
    fut = calls.get(call_id) if calls is not None else None
    if fut is None or fut.done():
        return False
    fut.set_result(result)
    return True


def pending_call_ids(user_id: int) -> list[str]:
    return [call_id for call_id, future in _PENDING.get(user_id, {}).items() if not future.done()]


def discard_user(user_id: int) -> None:
    """桌面离线时用结果未知收尾，让回合继续完成。"""
    for fut in _PENDING.pop(user_id, {}).values():
        if not fut.done():
            fut.set_result(_DESKTOP_GONE_ERROR)
