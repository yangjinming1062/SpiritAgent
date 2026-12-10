import functools
import hashlib
import os
import re
import stat
from collections.abc import AsyncIterator
from contextlib import ExitStack
from pathlib import Path
from typing import BinaryIO

from fastapi import HTTPException, Request, Response
from starlette.responses import StreamingResponse
from starlette.types import Receive, Scope, Send

from infrastructure.async_io import run_blocking

_RANGE_PATTERN = re.compile(r"^bytes=(\d*)-(\d*)$")
_CHUNK_SIZE = 256 * 1024  # 256 KB


def _file_identity(info: os.stat_result) -> tuple[int, int, int, int, int]:
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


@functools.lru_cache(maxsize=1000)
def _cached_sha256(path: Path, identity: tuple[int, int, int, int, int]) -> str | None:
    with path.open("rb") as stream:
        if _file_identity(os.fstat(stream.fileno())) == identity:
            return hashlib.file_digest(stream, "sha256").hexdigest()
    return None


def _open_file(path: Path, files: ExitStack) -> tuple[BinaryIO, int, str]:
    stream = files.enter_context(path.open("rb"))
    info = os.fstat(stream.fileno())
    if not stat.S_ISREG(info.st_mode):
        raise FileNotFoundError(path)
    try:
        digest = _cached_sha256(path, _file_identity(info))
    except (FileNotFoundError, NotADirectoryError, IsADirectoryError):
        digest = None
    # 若路径在打开后被原子替换，仍按已打开的文件提供元数据和内容。
    return stream, info.st_size, digest or hashlib.file_digest(stream, "sha256").hexdigest()


def _parse_range_header(range_header: str, file_size: int) -> tuple[int, int] | None:
    """解析 Range 头（bytes=0-499 / 500- / -500），返回闭区间 (start, end)，非法或不可满足时返回 None。"""
    if file_size <= 0:
        return None
    match = _RANGE_PATTERN.match(range_header.strip())
    if not match:
        return None

    raw_start, raw_end = match.groups()
    try:
        if not raw_start:
            suffix = int(raw_end or 0)
            return (max(0, file_size - suffix), file_size - 1) if suffix else None
        start = int(raw_start)
        end = min(int(raw_end), file_size - 1) if raw_end else file_size - 1
        if start <= end:
            return start, end
    except ValueError:
        # Python rejects excessively long decimal strings before ``int`` can produce a value.
        return None

    return None


async def _iter_file(stream: BinaryIO, start: int, length: int) -> AsyncIterator[bytes]:
    await run_blocking(stream.seek, start)
    while length > 0:
        chunk = await run_blocking(stream.read, min(_CHUNK_SIZE, length))
        if not chunk:
            raise OSError("Asset was truncated during transfer")
        length -= len(chunk)
        yield chunk


class _RangedFileResponse(Response):
    def __init__(self, request: Request, file_path: Path, media_type: str) -> None:
        super().__init__(media_type=media_type, headers={"Cache-Control": "private, max-age=31536000, immutable"})
        self._request = request
        self._file_path = file_path

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        with ExitStack() as files:
            try:
                stream, file_size, sha256 = await run_blocking(_open_file, self._file_path, files)
            except (FileNotFoundError, NotADirectoryError, IsADirectoryError):
                raise HTTPException(status_code=404, detail="File not found") from None
            response = _file_response(
                self._request, stream, file_size, sha256, self.media_type, self.headers["Cache-Control"]
            )
            await response(scope, receive, send)


def _file_response(
    request: Request, stream: BinaryIO, file_size: int, sha256: str, media_type: str | None, cache_control: str
) -> Response:
    etag = f'"{sha256}"'

    base_headers = {
        "Accept-Ranges": "bytes",
        "ETag": etag,
        "Cache-Control": cache_control,
        "X-Content-Sha256": sha256,
    }

    if_none_match = request.headers.get("if-none-match")
    if if_none_match and if_none_match.strip() in (etag, sha256, "*"):
        return Response(status_code=304, headers=base_headers)

    range_header = request.headers.get("range")
    if_range = request.headers.get("if-range")
    if range_header and ("," in range_header or (if_range and if_range.strip() != etag)):
        # 多段请求和失效的续传条件都按整份文件交付。
        range_header = None

    if not range_header:
        headers = {**base_headers, "Content-Length": str(file_size)}
        return StreamingResponse(
            _iter_file(stream, 0, file_size), status_code=200, media_type=media_type, headers=headers
        )

    range_bounds = _parse_range_header(range_header, file_size)
    if range_bounds is None:
        return Response(status_code=416, headers={**base_headers, "Content-Range": f"bytes */{file_size}"})

    start, end = range_bounds
    chunk_length = end - start + 1
    ranged_headers = {
        **base_headers,
        "Content-Range": f"bytes {start}-{end}/{file_size}",
        "Content-Length": str(chunk_length),
    }

    return StreamingResponse(
        _iter_file(stream, start, chunk_length), status_code=206, media_type=media_type, headers=ranged_headers
    )


async def serve_ranged_file(request: Request, file_path: Path, media_type: str) -> Response:
    """响应持有文件直到传输结束，Range、ETag 和字节使用同一份不可变文件。"""
    return _RangedFileResponse(request, file_path, media_type)
