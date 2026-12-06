import json
import logging
import re
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import UTC, datetime

from infrastructure.config import SETTINGS

# stdlib LogRecord 属性集合（导入时取，防未来 Python 字段泄漏到 JSON）；`color_message` 来自 uvicorn，`message`/`asctime` 由 Formatter 填充会与 extra= 冲突。
_RESERVED_LOGRECORD_KEYS: frozenset[str] = frozenset(
    set(logging.LogRecord("", 0, "", 0, "", (), None).__dict__) | {"message", "asctime", "color_message"}
)

# HTTP 入口与长生命周期 task tick 显式 set_request_id()；_RequestContextFilter 透传到每条 LogRecord。
_user_id_var: ContextVar[int | None] = ContextVar("logger_user_id", default=None)
_request_id_var: ContextVar[str | None] = ContextVar("logger_request_id", default=None)


def set_request_user_id(user_id: int | None) -> None:
    _user_id_var.set(user_id)


def set_request_id(request_id: str | None) -> None:
    _request_id_var.set(request_id)


@contextmanager
def request_log_context(request_id: str) -> Iterator[None]:
    request_token = _request_id_var.set(request_id)
    user_token = _user_id_var.set(None)
    try:
        yield
    finally:
        _user_id_var.reset(user_token)
        _request_id_var.reset(request_token)


def current_request_id() -> str | None:
    """对外 reader；优先于直接碰 `_request_id_var`。"""
    return _request_id_var.get()


def _extras(record: logging.LogRecord) -> dict[str, object]:
    return {k: v for k, v in record.__dict__.items() if k not in _RESERVED_LOGRECORD_KEYS and not k.startswith("_")}


class _RequestContextFilter(logging.Filter):
    """把 ContextVar 注入到每条 LogRecord；caller 显式 extra= 优先。"""

    def filter(self, record: logging.LogRecord) -> bool:
        uid = _user_id_var.get()
        if uid is not None and "user_id" not in record.__dict__:
            record.user_id = uid
        rid = _request_id_var.get()
        if rid is not None and "request_id" not in record.__dict__:
            record.request_id = rid
        return True


class _DropHealthAccessFilter(logging.Filter):
    """丢弃根路径 `/health` 的 access 日志；Docker HEALTHCHECK 每 10s 探一次会刷屏。"""

    def filter(self, record: logging.LogRecord) -> bool:
        # uvicorn access 形如 `client - "METHOD /path HTTP/1.1" status`。
        return " /health HTTP/" not in record.getMessage()


class _RedactUvicornQueryFilter(logging.Filter):
    """HTTP access 与 WS 握手日志只保留路径，查询串可能含凭据与资产签名。"""

    def filter(self, record: logging.LogRecord) -> bool:
        if record.name == "uvicorn" or record.name.startswith("uvicorn."):
            record.msg = re.sub(r"\?[^\s\"']*", "?[redacted]", record.getMessage())
            record.args = ()
        return True


class _JsonFormatter(logging.Formatter):
    """JSON 行输出；不做脱敏——信任上游已脱敏的字符串。"""

    def format(self, record: logging.LogRecord) -> str:
        msg = super().format(record)
        return json.dumps(
            {
                "ts": datetime.fromtimestamp(record.created, tz=UTC).isoformat(timespec="milliseconds"),
                "level": record.levelname,
                "logger": record.name,
                "msg": msg,
                **_extras(record),
            },
            ensure_ascii=False,
            default=str,
        )


class _TextFormatter(logging.Formatter):
    """人类可读 fallback（LOG_FORMAT=text），extras 追加在尾部。"""

    DEFAULT_FMT = "%(asctime)s.%(msecs)03d %(levelname)-5s [%(name)s] %(message)s"

    def __init__(self) -> None:
        super().__init__(fmt=self.DEFAULT_FMT, datefmt="%Y-%m-%dT%H:%M:%S")

    def format(self, record: logging.LogRecord) -> str:
        msg = super().format(record)
        extras = _extras(record)
        if extras:
            msg += f" {extras}"
        return msg


_FORMATTERS: dict[str, type[logging.Formatter]] = {"json": _JsonFormatter, "text": _TextFormatter}


def setup_logging() -> None:
    """lifespan 入口调一次接管 root logger；不用 dictConfig（会重新实例化 handler、丢弃已挂 formatter/filter）。"""
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(_FORMATTERS[SETTINGS.log_format]())
    handler.addFilter(_RedactUvicornQueryFilter())
    handler.addFilter(_RequestContextFilter())

    root_logger = logging.getLogger()
    root_logger.setLevel(SETTINGS.log_level)
    root_logger.handlers.clear()
    root_logger.addHandler(handler)

    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        uv_logger = logging.getLogger(name)
        uv_logger.handlers.clear()
        uv_logger.filters.clear()
        uv_logger.propagate = True
    logging.getLogger("uvicorn.access").addFilter(_DropHealthAccessFilter())


def get_logger(name: str) -> logging.Logger:
    return logging.getLogger(name)
