"""更新器日志与错误输出脱敏；私钥、令牌与凭据不落盘。"""

import re
from codecs import getincrementaldecoder

_BEGIN_KEY = r"-----BEGIN [A-Z ]*PRIVATE KEY-----"
_END_KEY = r"-----END [A-Z ]*PRIVATE KEY-----"
_KEY_MARKERS = re.compile(f"(?P<begin>{_BEGIN_KEY})|{_END_KEY}", re.IGNORECASE)
_PARTIAL_MARKER = re.compile(r"(-----BEGIN |-----END )[A-Z ]*-{0,4}\Z", re.IGNORECASE)
_CREDENTIAL_PATTERNS = (
    r"(?:Bearer\s+|Token\s+|token[=:]\s*)[A-Za-z0-9._~+/=-]{8,}",
    r"(?:password|passwd|secret|api[_-]?key|auth[_-]?token)\s*[=:]\s*\S+",
)
_COMPILED = tuple(re.compile(pattern, re.IGNORECASE) for pattern in _CREDENTIAL_PATTERNS)


def _redact_keys(text: str, depth: int) -> tuple[str, int]:
    visible: list[str] = []
    start = 0
    for marker in _KEY_MARKERS.finditer(text):
        if marker.lastgroup == "begin":
            if depth == 0:
                visible.extend((text[start : marker.start()], "[REDACTED]"))
            depth += 1
        elif depth:
            depth -= 1
            if depth == 0:
                start = marker.end()
    if depth == 0:
        visible.append(text[start:])
    return "".join(visible), depth


def _redact_credentials(text: str) -> str:
    for pattern in _COMPILED:
        text = pattern.sub("[REDACTED]", text)
    return text


def redact_text(text: str) -> str:
    visible, _ = _redact_keys(text, 0)
    return _redact_credentials(visible)


class OmittedLogLine:
    """丢弃正文，按顺序合并跨块 PEM 标记；并行构建的私钥输出可能交错。"""

    def __init__(self) -> None:
        self._closed = 0
        self._opened = 0
        self._tail = ""
        self._decoder = getincrementaldecoder("utf-8")("replace")

    def depth_after(self, prior: int) -> int:
        return max(0, prior - self._closed) + self._opened

    def consume(self, chunk: bytes) -> None:
        text = self._tail + self._decoder.decode(chunk)
        end = 0
        for marker in _KEY_MARKERS.finditer(text):
            if marker.lastgroup == "begin":
                self._opened += 1
            elif self._opened:
                self._opened -= 1
            else:
                self._closed += 1
            end = marker.end()
        if partial := _PARTIAL_MARKER.search(text, end):
            # 类型名长度不定；只需保留起始标记和可能跨块的 PRIVATE KEY-----。
            self._tail = partial[1] + text[max(partial.end(1), len(text) - len("PRIVATE KEY----")) :]
        else:
            self._tail = text[max(end, len(text) - len("-----BEGIN")) :]


class LogRedactor:
    def __init__(self) -> None:
        self._depth = 0

    def line(self, text: str | OmittedLogLine, *, limit: int = 2000) -> str | None:
        """流式命令逐行到达，已开始的私钥块须跨行遮蔽到结束标记。"""
        if isinstance(text, OmittedLogLine):
            self._depth = text.depth_after(self._depth)
            return "…[单行输出过长，已省略]"
        previous = self._depth
        visible, self._depth = _redact_keys(text, previous)
        if previous and not visible.strip():
            return None
        line = _redact_credentials(visible).replace("\x00", "\\0").replace("\r", "\\r")
        return line if len(line) <= limit else line[:limit] + f"…[已截断 {len(line) - limit} 字符]"
