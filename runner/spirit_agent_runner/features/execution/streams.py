"""Bounded process output and portable waits for Runner-owned child processes."""

import os
import select
import subprocess
import threading
import time
from collections import deque
from collections.abc import Iterator
from typing import IO

from spirit_agent_runner.contracts.interrupt import is_interrupted

if os.name == "nt":
    import ctypes
    import msvcrt
    from ctypes import wintypes

    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel32.PeekNamedPipe.argtypes = [
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.c_void_p,
        ctypes.POINTER(wintypes.DWORD),
        ctypes.c_void_p,
    ]
    _kernel32.PeekNamedPipe.restype = wintypes.BOOL


class OutputTail[T: (str, bytes)]:
    """Retain a suffix and defer joining until it is read."""

    def __init__(self, limit: int) -> None:
        self._limit = limit
        self._chunks: deque[T] = deque()
        self._size = 0
        self.total = 0

    def append(self, chunk: T) -> None:
        if not chunk or not self._limit:
            return
        self.total += len(chunk)
        if len(chunk) >= self._limit:
            self._chunks.clear()
            self._size = 0
            chunk = chunk[-self._limit :]
        self._chunks.append(chunk)
        self._size += len(chunk)
        while self._size - len(self._chunks[0]) >= self._limit:
            self._size -= len(self._chunks.popleft())

    def suffix(self, limit: int | None = None) -> list[T]:
        remaining = self._limit if limit is None else min(limit, self._limit)
        result: list[T] = []
        for chunk in reversed(self._chunks):
            if remaining <= 0:
                break
            result.append(chunk[-remaining:])
            remaining -= len(chunk)
        result.reverse()
        return result


def pipe_chunks(pipe: IO[bytes] | IO[str], stop_event: threading.Event) -> Iterator[bytes]:
    """Drain ready output and bound the final read when descendants hold the pipe open."""
    with pipe:
        fd = pipe.fileno()
        if os.name == "nt":
            handle = msvcrt.get_osfhandle(fd)
            available = wintypes.DWORD()
        else:
            poller = select.poll()
            poller.register(fd, select.POLLIN)
        drain_deadline = None
        while True:
            if stop_event.is_set():
                now = time.monotonic()
                if drain_deadline is None:
                    drain_deadline = now + 0.2
                elif now >= drain_deadline:
                    return
            if os.name == "nt":
                if not _kernel32.PeekNamedPipe(handle, None, 0, None, ctypes.byref(available), None):
                    return
                size = min(4096, available.value)
                if not size:
                    if stop_event.wait(0.025):
                        return
                    continue
            elif not poller.poll(25):
                if stop_event.is_set():
                    return
                continue
            else:
                size = 4096
            if not (chunk := os.read(fd, size)):
                return
            yield chunk


def wait_for_exit(proc: subprocess.Popen, timeout: int) -> str | None:
    """Wake immediately on child exit, with bounded waits for caller cancellation."""
    exited = threading.Event()
    errors: list[OSError] = []

    def reap() -> None:
        try:
            proc.wait()
        except OSError as error:
            errors.append(error)
        finally:
            exited.set()

    threading.Thread(target=reap, daemon=True, name="child-exit-waiter").start()
    deadline = time.monotonic() + timeout
    while not exited.is_set():
        if is_interrupted():
            return "interrupted"
        if (remaining := deadline - time.monotonic()) <= 0:
            return "timeout"
        exited.wait(min(remaining, 0.05))
    if errors:
        raise errors[0]
    return None
