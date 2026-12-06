import errno
import hashlib
import logging
import os
import shutil
import signal
import sys
import tarfile
import tempfile
import threading
import time
from collections.abc import Callable
from pathlib import Path, PurePosixPath
from typing import BinaryIO

from spirit_agent_runner.contracts.config import cfg_get, load_config
from spirit_agent_runner.contracts.interrupt import is_interrupted
from spirit_agent_runner.infrastructure.constants import get_spiritagent_home
from spirit_agent_runner.infrastructure.file_io import replace_credential_contents

# 同步锁在 POSIX 使用 flock，在 Windows 使用 msvcrt。
if sys.platform == "win32":
    import msvcrt
else:
    import fcntl

logger = logging.getLogger(__name__)

_SYNC_INTERVAL_SECONDS = 5.0

type BulkUploadFn = Callable[[dict[str, Path]], dict[str, str]]
type BulkDownloadFn = Callable[[Path, list[str]], None]
type DeleteFn = Callable[[list[str]], None]
type CacheSnapshotFn = Callable[[], dict[str, bytes] | None]


type FileVersion = tuple[int, int, int, int, int]


def _file_version(host_path: Path) -> FileVersion | None:
    try:
        st = host_path.stat()
        return st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size
    except OSError:
        return None


# 只有这些缓存目录允许从远端接收新文件；凭据按配置的单个文件同步。
CACHE_DIRS = ("cache/documents", "cache/images", "cache/audio", "cache/screenshots")


def is_cache_file(name: str) -> bool:
    path = PurePosixPath(name)
    return ".." not in path.parts and any(PurePosixPath(directory) in path.parents for directory in CACHE_DIRS)


def _credential_files(home: Path) -> dict[str, Path]:
    entries = cfg_get(load_config(), "terminal", "credential_files")
    files: dict[str, Path] = {}
    for entry in entries if isinstance(entries, list) else ():
        if not isinstance(entry, str) or not entry.strip():
            continue
        path = Path(entry.strip())
        relative = Path(os.path.normpath(path))
        if relative.anchor or ".." in relative.parts:
            logger.warning("credential_files: expected a relative path inside SpiritAgent home: %r", entry)
            continue
        try:
            host = (home / path).resolve()
        except (OSError, ValueError) as error:
            logger.warning("credential_files: invalid path %r: %s", entry, error)
            continue
        if not host.is_relative_to(home):
            logger.warning("credential_files: path leaves SpiritAgent home: %r", entry)
        elif host.is_file():
            files[relative.as_posix()] = host
    return files


def _sync_files(home: Path) -> dict[str, Path]:
    files = _credential_files(home)
    for directory in CACHE_DIRS:
        root = home / directory
        if root.resolve() == root:
            files.update(
                (item.relative_to(home).as_posix(), item)
                for item in root.rglob("*")
                if item.is_file() and item.resolve() == item
            )
    return files


def _sha256_file(path: Path) -> str:
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


_SYNC_BACK_MAX_RETRIES = 3
_SYNC_BACK_BACKOFF = (2, 4, 8)
# A peer can hold the lock through both a remote manifest read and an archive download.
_SYNC_BACK_LOCK_TIMEOUT = 300.0
_WINDOWS_LOCK_VIOLATION = 33
SYNC_BACK_MAX_BYTES = 2 * 1024 * 1024 * 1024


class SyncArchiveTooLargeError(RuntimeError):
    pass


class SyncBackLockUnavailable(TimeoutError):
    pass


def _acquire_sync_back_lock(lock_file: BinaryIO) -> None:
    deadline = time.monotonic() + _SYNC_BACK_LOCK_TIMEOUT
    windows = sys.platform == "win32"
    while True:
        try:
            if windows:
                msvcrt.locking(lock_file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except OSError as error:
            if windows:
                # LK_NBLCK reports a lock violation as EACCES when no native error is exposed.
                native_error = getattr(error, "winerror", None)
                contended = (
                    error.errno == errno.EACCES if native_error is None else (native_error == _WINDOWS_LOCK_VIOLATION)
                )
            else:
                contended = isinstance(error, BlockingIOError)
            if not contended:
                raise
            if is_interrupted():
                raise SyncBackLockUnavailable("SSH file sync lock is still held during cancellation") from error
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise SyncBackLockUnavailable("Timed out waiting for another SSH file sync to finish") from error
            time.sleep(min(0.2, remaining))


class FileSyncManager:
    """双向同步管理器：上传依赖目录到远端 / 下载远端变更回本地，通过文件锁串行化避免冲突。"""

    def __init__(
        self,
        bulk_upload_fn: BulkUploadFn,
        bulk_download_fn: BulkDownloadFn,
        delete_fn: DeleteFn,
        cache_snapshot_fn: CacheSnapshotFn,
    ) -> None:
        self._home = get_spiritagent_home().resolve()
        self._upload_lock = threading.Lock()
        self._bulk_upload_fn = bulk_upload_fn
        self._bulk_download_fn = bulk_download_fn
        self._delete_fn = delete_fn
        self._cache_snapshot_fn = cache_snapshot_fn
        self._initial_cache: dict[str, bytes] | None = None
        self._synced_files: dict[str, FileVersion] = {}
        self._pushed_hashes: dict[str, str] = {}
        self._last_sync_time: float = 0.0

    def start(self) -> None:
        self.sync(force=True)
        # 首次上传之后、执行第一条命令之前，记录这台主机已有的缓存。
        self._initial_cache = self._cache_snapshot_fn()

    def sync(self, *, force: bool = False) -> None:
        with self._upload_lock:
            self._sync_upload(force)

    def _sync_upload(self, force: bool) -> None:
        if not force and time.monotonic() - self._last_sync_time < _SYNC_INTERVAL_SECONDS:
            return
        files = _sync_files(self._home)
        current_versions = {
            name: version
            for name, path in files.items()
            if (version := _file_version(path) or self._synced_files.get(name)) is not None
        }
        to_upload = {
            name: files[name]
            for name, version in current_versions.items()
            if self._synced_files.get(name) != version
            or (force and _sha256_file(files[name]) != self._pushed_hashes.get(name))
        }
        to_delete = sorted(self._synced_files.keys() - files.keys())
        if not to_upload and not to_delete:
            self._last_sync_time = time.monotonic()
            return
        # Commit each completed transfer independently so a failed delete does not repeat an upload.
        if to_upload:
            uploaded_hashes = self._bulk_upload_fn(to_upload)
            if uploaded_hashes.keys() != to_upload.keys():
                raise RuntimeError("SSH upload did not include all requested files")
            for name in to_upload:
                self._synced_files[name] = current_versions[name]
                self._pushed_hashes[name] = uploaded_hashes[name]
                if self._initial_cache is not None:
                    self._initial_cache.pop(name, None)
        if to_delete:
            self._delete_fn(to_delete)
            for name in to_delete:
                self._synced_files.pop(name, None)
                self._pushed_hashes.pop(name, None)
                if self._initial_cache is not None:
                    self._initial_cache.pop(name, None)
        self._last_sync_time = time.monotonic()

    def sync_back(self) -> None:
        for attempt in range(_SYNC_BACK_MAX_RETRIES):
            try:
                self._sync_back_once(self._home / ".sync.lock")
                return
            except (SyncArchiveTooLargeError, SyncBackLockUnavailable):
                raise
            except Exception:
                if attempt == _SYNC_BACK_MAX_RETRIES - 1:
                    raise
                else:
                    logger.warning("sync_back: attempt %d failed, retrying...", attempt + 1)
                    time.sleep(_SYNC_BACK_BACKOFF[attempt])

    def _sync_back_once(self, lock_path: Path) -> None:
        on_main = threading.current_thread() is threading.main_thread()
        deferred = []
        original = signal.getsignal(signal.SIGINT) if on_main else None
        if on_main:
            signal.signal(signal.SIGINT, lambda s, f: deferred.append((s, f)))
        try:
            self._sync_back_locked(lock_path)
        finally:
            if on_main and original is not None:
                signal.signal(signal.SIGINT, original)
                if deferred:
                    if os.name == "posix":
                        os.kill(os.getpid(), signal.SIGINT)
                    else:
                        # Windows kill(SIGINT) 实为 TerminateProcess，须直接抛中断。
                        raise KeyboardInterrupt

    def _sync_back_locked(self, lock_path: Path) -> None:
        # Windows msvcrt.locking 须已有字节；0 字节会 Errno 22。写 1 字节占位，已有占位勿再写。
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        with open(lock_path, "a+b") as f:
            if sys.platform == "win32" and f.tell() == 0:
                f.write(b"\x00")
                f.flush()
            f.seek(0)
            _acquire_sync_back_lock(f)
            try:
                self._sync_back_impl()
            finally:
                try:
                    if sys.platform == "win32":
                        msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
                    else:
                        fcntl.flock(f, fcntl.LOCK_UN)
                except OSError as e:
                    logger.debug("file_sync: unlock failed for %s: %s", lock_path, e)

    def _sync_back_impl(self) -> None:
        credentials = {
            name: path for name, path in _credential_files(self._home).items() if name in self._pushed_hashes
        }
        names = set(credentials)
        current = self._cache_snapshot_fn() if self._initial_cache is not None else None
        if self._initial_cache is not None and current is not None:
            names.update(name for name, digest in current.items() if self._initial_cache.get(name) != digest)
        else:
            # 无法比较会话前后状态时，只取已经从本机上传的文件。
            names.update(name for name in self._pushed_hashes if is_cache_file(name))
        if not names:
            return
        with tempfile.TemporaryDirectory(prefix="spiritagent-sync-back-") as tmp:
            archive = Path(tmp) / "remote.tar"
            self._bulk_download_fn(archive, sorted(names))
            if archive.stat().st_size > SYNC_BACK_MAX_BYTES:
                raise SyncArchiveTooLargeError(f"Remote sync archive exceeds the {SYNC_BACK_MAX_BYTES}-byte limit")
            staging = Path(tmp) / "files"
            with tarfile.open(archive) as tar:
                members = (
                    member
                    for member in tar
                    if (member.isfile() or member.islnk()) and PurePosixPath(member.name).as_posix() in names
                )
                tar.extractall(staging, members=members, filter="data")
            applied = 0
            for staged in staging.rglob("*"):
                if not staged.is_file():
                    continue
                relative = staged.relative_to(staging)
                name = relative.as_posix()
                if name not in names:
                    continue
                host = credentials.get(name)
                if host is None:
                    host = self._home / relative
                    if host.resolve() != host:
                        continue
                pushed = self._pushed_hashes.get(name)
                if pushed is None and host.exists():
                    # 两端独立新建的同名文件没有共同基线。
                    continue
                if pushed is not None:
                    if _sha256_file(staged) == pushed:
                        continue
                    if host.is_file() and _sha256_file(host) != pushed:
                        logger.warning("sync_back: conflict on %s — applying remote version (last-write-wins).", name)
                host.parent.mkdir(parents=True, exist_ok=True)
                if name in credentials:
                    replace_credential_contents(staged, host)
                else:
                    with tempfile.NamedTemporaryFile(dir=host.parent, delete=False) as pending:
                        path = Path(pending.name)
                    try:
                        shutil.copy2(staged, path)
                        os.replace(path, host)
                    finally:
                        path.unlink(missing_ok=True)
                applied += 1
            if applied:
                logger.info("sync_back: applied %d changed file(s)", applied)
