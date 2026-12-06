import re
import traceback
import uuid
from time import perf_counter

from fastapi import Request
from fastapi.responses import JSONResponse
from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from infrastructure.api_errors import ApiErrorResponse, api_error
from infrastructure.logger import get_logger, request_log_context, set_request_id

REQUEST_ID_HEADER = "X-Request-ID"
_MAX_INBOUND_ID_LEN = 64
# 拒绝控制字符 / 空格 / 非 ASCII，防 CRLF 头注入与日志 flood；字符集 [A-Za-z0-9._-]+ 同时覆盖 ULID / W3C trace-id / uuid hex / dotted form。
_VALID_INBOUND_CHARS = re.compile(r"[A-Za-z0-9._-]+")

logger = get_logger(__name__)


def normalize_inbound(value: str | None) -> str | None:
    """校验客户端 X-Request-ID；不合法返 None 让 caller 自行 mint。"""
    if value is None:
        return None
    if not value or len(value) > _MAX_INBOUND_ID_LEN:
        return None
    if not _VALID_INBOUND_CHARS.fullmatch(value):
        return None
    return value


def new_request_id() -> str:
    """项目通用 hex ID 生成器（call_id / jti / 工具 request_id / 文件名种子都走这里）。"""
    return uuid.uuid4().hex


def adopt_inbound(header_value: str | None) -> str:
    """单一 verb 覆盖 HTTP middleware 与 WS upgrade 入口：normalize → mint → 绑 ContextVar。"""
    rid = normalize_inbound(header_value) or new_request_id()
    set_request_id(rid)
    return rid


def begin_local_scope() -> str:
    """长生命周期 task tick 入口 mint 新 ID，使该 tick 所有日志共享同一 request_id。"""
    rid = new_request_id()
    set_request_id(rid)
    return rid


async def correlated_exception_response(request: Request, exc: Exception) -> JSONResponse:
    """兜底处理在请求中间件退出后执行，从 scope 恢复诊断上下文。"""
    rid = getattr(request.state, "request_id", None) or new_request_id()
    cause = exc.__cause__ or exc
    frames = traceback.extract_tb(cause.__traceback__, limit=-1)
    source = f"{frames[-1].filename}:{frames[-1].lineno}" if frames else None
    route = request.scope.get("route")
    started_at = getattr(request.state, "request_started_at", None)
    with request_log_context(rid):
        logger.error(
            "HTTP request failed",
            extra={
                "event": "http.unhandled_error",
                "method": request.method,
                "operation": getattr(route, "operation_id", None),
                "route": getattr(route, "path", None),
                "user_id": getattr(request.state, "user_id", None),
                "elapsed_ms": round((perf_counter() - started_at) * 1000, 1) if started_at is not None else None,
                "error_type": type(exc).__name__,
                "cause_type": type(cause).__name__,
                "cause_source": source,
            },
        )
        error = api_error(500, "服务暂时无法处理请求，请稍后重试。若问题持续，请提供请求 ID。")
    return JSONResponse(
        status_code=500,
        content=ApiErrorResponse(error=error).model_dump(mode="json"),
        headers={REQUEST_ID_HEADER: rid, "Cache-Control": "no-store"},
    )


class CorrelationIdMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        rid = normalize_inbound(Headers(scope=scope).get(REQUEST_ID_HEADER)) or new_request_id()
        state = scope.setdefault("state", {})
        state["request_id"] = rid
        state["request_started_at"] = perf_counter()

        async def correlated_send(message: Message) -> None:
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message)[REQUEST_ID_HEADER] = rid
            await send(message)

        with request_log_context(rid):
            await self.app(scope, receive, correlated_send)
