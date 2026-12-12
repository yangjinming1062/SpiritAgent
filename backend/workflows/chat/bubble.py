"""流式助手正文只在 Markdown 围栏外按分隔线拆泡。"""

import re
from dataclasses import dataclass

_SEPARATORS = ("\n\n---\n\n", "\n---\n")
_SEPARATOR = re.compile("|".join(_SEPARATORS))
_PREFIXES = sorted({sep[:i] for sep in _SEPARATORS for i in range(1, len(sep))}, key=len, reverse=True)
_LEADING = ("---\r\n\r\n", "---\n\n", "---\r\n", "---\n")
_FENCE = re.compile(r"^ {0,3}(\x60{3,}|~{3,})(.*)$")


@dataclass(frozen=True, slots=True)
class BubbleEvent:
    is_break: bool
    text: str = ""


class BubbleSplitter:
    def __init__(self) -> None:
        self._buf = ""
        self._at_start = True
        self._marker = ""
        self._line: list[str] | None = []

    def _consume(self, text: str) -> None:
        """只暂存有可能是围栏的未结束行。"""
        for i, piece in enumerate(text.split("\n")):
            if i:
                if self._line and (match := _FENCE.fullmatch("".join(self._line).removesuffix("\r"))):
                    run, rest = match.groups()
                    if not self._marker:
                        if run[0] != "\x60" or "\x60" not in rest:
                            self._marker = run
                    elif run.startswith(self._marker) and not rest.strip():
                        self._marker = ""
                self._line = []
            if self._line is not None and piece:
                if not self._line and piece[0] not in " \x60~":
                    self._line = None
                else:
                    self._line.append(piece)

    def feed(self, text: str) -> list[BubbleEvent]:
        return self._drain(self._buf + text, final=False) if text else []

    def flush(self) -> list[BubbleEvent]:
        return self._drain(self._buf, final=True)

    def _drain(self, text: str, *, final: bool) -> list[BubbleEvent]:
        self._buf = ""
        if self._at_start:
            if not final and any(sep.startswith(text) for sep in _LEADING):
                self._buf = text
                return []
            self._at_start = False
            if final and text.strip() == "---":
                return []
            text = text.removeprefix(next((sep for sep in _LEADING if text.startswith(sep)), ""))

        start = scanned = 0
        events = []
        for match in _SEPARATOR.finditer(text):
            # 短分隔符可能只是长分隔符的中间部分。
            if not final and match.end() == len(text) and match.start() > start and text.endswith("\n\n---\n"):
                break
            self._consume(text[scanned : match.start() + 1])
            scanned = match.start() + 1
            if self._marker:
                continue
            if match.start() > start:
                events.append(BubbleEvent(False, text[start : match.start()]))
            events.append(BubbleEvent(True))
            scanned = start = match.end()

        tail = text[start:]
        prefix = next((p for p in _PREFIXES if tail.endswith(p)), "")
        end = len(text) - len(prefix)
        self._consume(text[scanned:end])
        if final:
            self._consume(prefix)
            if "-" not in prefix or self._marker:
                end = len(text)
        else:
            self._buf = prefix
        if end > start:
            events.append(BubbleEvent(False, text[start:end]))
        return events
