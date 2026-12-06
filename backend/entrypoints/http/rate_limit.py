"""单进程内已鉴权业务操作的账户配额。"""

from collections import OrderedDict
from math import ceil
from time import monotonic

from fastapi import HTTPException, Request
from infrastructure.config import SETTINGS
from infrastructure.logger import get_logger

_WINDOW_SECONDS = 60
_windows: OrderedDict[tuple[str, int, int], tuple[float, int]] = OrderedDict()
logger = get_logger(__name__)


def limit_account_operation(request: Request, user_id: int, per_minute: int) -> None:
    if not SETTINGS.rate_limit_enabled:
        return

    # 只在异步路由中使用。清理和计数之间不让出事件循环。
    now = monotonic()
    while _windows and next(iter(_windows.values()))[0] <= now:
        _windows.popitem(last=False)

    operation_id: str = request.scope["route"].operation_id
    key = (operation_id, user_id, per_minute)
    expires_at, count = _windows.get(key, (now + _WINDOW_SECONDS, 0))
    if count >= per_minute:
        retry_after = ceil(expires_at - now)
        if count == per_minute:
            _windows[key] = (expires_at, count + 1)
            logger.warning(
                "Account operation rate limit reached",
                extra={
                    "event": "http.rate_limit",
                    "operation": operation_id,
                    "user_id": user_id,
                    "retry_after": retry_after,
                },
            )
        raise HTTPException(
            429, "请求过于频繁，请在 Retry-After 指定的秒数后重试。", headers={"Retry-After": str(retry_after)}
        )
    _windows[key] = (expires_at, count + 1)
