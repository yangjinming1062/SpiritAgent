import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any
from urllib.parse import urldefrag
from uuid import UUID


@dataclass
class _Download:
    filename: str
    state: str = "inProgress"


class DownloadTracker:
    """按触发页面跟踪本次下载，有明确链接地址时同时核对 URL。"""

    def __init__(self, stopped: Callable[[], bool]) -> None:
        self._stopped = stopped
        self._changed = threading.Condition()
        self._contains_frame: Callable[[str], bool] | None = None
        self._urls: set[str] = set()
        self._seen_guids: set[str] = set()
        self._downloads: dict[str, _Download] = {}
        self._last_begin = 0.0

    @contextmanager
    def track(self, contains_frame: Callable[[str], bool], url: str | None) -> Iterator[None]:
        with self._changed:
            if self._contains_frame is not None:
                raise RuntimeError("A browser download is already being tracked")
            self._contains_frame = contains_frame
            if url:
                self._urls.add(urldefrag(url).url)
        try:
            yield
        finally:
            with self._changed:
                self._contains_frame = None
                self._urls.clear()
                self._seen_guids.clear()
                self._downloads.clear()

    def _matches_frame(self, frame_id: object) -> bool:
        return self._contains_frame is not None and isinstance(frame_id, str) and self._contains_frame(frame_id)

    def redirect(self, params: dict[str, Any]) -> None:
        original = params.get("redirectResponse", {}).get("url")
        target = params.get("request", {}).get("url")
        if not (isinstance(original, str) and isinstance(target, str)):
            return
        with self._changed:
            if urldefrag(original).url in self._urls and self._matches_frame(params.get("frameId")):
                self._urls.add(urldefrag(target).url)

    def begin(self, params: dict[str, Any]) -> None:
        guid = params.get("guid")
        if not isinstance(guid, str):
            return
        try:
            if str(UUID(guid)) != guid:
                return
        except ValueError:
            return
        with self._changed:
            if not self._matches_frame(params.get("frameId")):
                return
            self._seen_guids.add(guid)
            if self._urls and urldefrag(str(params.get("url", ""))).url not in self._urls:
                return
            self._downloads[guid] = _Download(str(params.get("suggestedFilename") or "downloaded_file"))
            self._last_begin = time.monotonic()
            self._changed.notify_all()

    def progress(self, params: dict[str, Any]) -> None:
        state = params.get("state")
        if state not in {"completed", "canceled"}:
            return
        with self._changed:
            if (download := self._downloads.get(params.get("guid"))) is not None:
                download.state = state
                self._changed.notify_all()

    def _unconfirmed(self, error: str) -> dict[str, Any]:
        return {"ok": False, "error": error, "outcome_unknown": True, "guids": tuple(sorted(self._seen_guids))}

    def wait(self, timeout: float, cancel_token: threading.Event | None = None) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        with self._changed:
            while True:
                now = time.monotonic()
                remaining = deadline - now
                can_wait = remaining > 0
                if self._stopped() or (cancel_token is not None and cancel_token.is_set()):
                    return self._unconfirmed("Download wait was cancelled; the download may still complete")
                if len(self._downloads) > 1:
                    return self._unconfirmed("Several downloads matched this action; check the browser before retrying")
                if self._downloads and (not can_wait or now - self._last_begin >= 0.1):
                    guid, download = next(iter(self._downloads.items()))
                    if download.state == "completed":
                        return {"ok": True, "filename": download.filename, "guid": guid}
                    if download.state == "canceled":
                        return {"ok": False, "error": "The browser cancelled the download"}
                if not can_wait:
                    if not self._downloads and self._seen_guids:
                        return self._unconfirmed(
                            f"No download matched the requested URL or its redirects within {timeout}s"
                        )
                    return self._unconfirmed(f"No matching download completed within {timeout}s; it may still complete")
                self._changed.wait(min(0.1, remaining))
