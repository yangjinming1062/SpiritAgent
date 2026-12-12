import contextlib
import re
import secrets
import shutil
import time
from collections.abc import AsyncIterator
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory

from pydantic import BaseModel, ConfigDict, Field

from infrastructure.async_io import run_blocking
from infrastructure.config import SETTINGS
from infrastructure.logger import get_logger
from infrastructure.text import strict_json_loads

logger = get_logger(__name__)

_WORK_DIR_PREFIX = "media-work-"
_FILE_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,128}")


def _storage_dir() -> Path:
    d = Path(SETTINGS.data_dir) / "temp-media"
    d.mkdir(parents=True, exist_ok=True)
    return d


@contextlib.asynccontextmanager
async def media_work_directory(user_id: int) -> AsyncIterator[Path]:
    """转码中间文件与正式资产分开，取消时等工作线程退出再移除。"""
    workspace = TemporaryDirectory(prefix=f"{_WORK_DIR_PREFIX}{user_id}-", dir=_storage_dir())
    try:
        yield Path(workspace.name)
    finally:
        await run_blocking(workspace.cleanup)


def purge_media_work(user_id: int | None = None) -> None:
    """在进程启动或账户任务收敛后清理中断留下的工作目录。"""
    owner = "*" if user_id is None else str(user_id)
    pattern = f"{_WORK_DIR_PREFIX}{owner}-*"
    for path in _storage_dir().glob(pattern):
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)


class _Metadata(BaseModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False, hide_input_in_errors=True)

    path: str
    user_id: int = Field(gt=0)
    created_at: float
    content_type: str = Field(min_length=1, pattern=r"^[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+$")
    size: int = Field(gt=0)

    def media(self, metadata: Path) -> Path | None:
        # 数据目录可以迁移，只采信与元数据同名的媒体文件。
        name = Path(self.path).name
        if not name.startswith(metadata.stem + ".") or not _valid_extension(name[len(metadata.stem) + 1 :]):
            return None
        return metadata.with_name(name)

    def expired(self, now: float) -> bool:
        return now - self.created_at > SETTINGS.temp_file_ttl_hours * 3600


def _valid_extension(ext: str) -> bool:
    return ext.isascii() and ext.isalnum() and ext.lower() != "json"


def _read_metadata(path: Path) -> _Metadata | None:
    if path.is_symlink():
        return None
    try:
        return _Metadata.model_validate(strict_json_loads(path.read_bytes()))
    except FileNotFoundError:
        return None
    except ValueError:
        logger.warning("invalid temporary media metadata", extra={"file_id": path.stem})
        return None


def save_file(data: bytes, content_type: str, ext: str, *, user_id: int) -> str:
    if not _valid_extension(ext):
        raise ValueError("Invalid temporary media extension")
    file_id = secrets.token_urlsafe(16)
    media = _storage_dir() / f"{file_id}.{ext}"
    meta = _Metadata(
        path=media.name, user_id=user_id, created_at=time.time(), content_type=content_type, size=len(data)
    )
    output = media.open("xb")
    try:
        with output:
            output.write(data)
        # 文件关闭后才一次性公开元数据，不覆盖已有 ID。
        with NamedTemporaryFile(dir=media.parent, delete_on_close=False) as pending:
            pending.write(meta.model_dump_json().encode())
            pending.close()
            media.with_suffix(".json").hardlink_to(pending.name)
    except BaseException:
        media.unlink(missing_ok=True)
        raise
    return file_id


def get_file_path(file_id: str, *, user_id: int | None = None) -> tuple[Path, str] | None:
    if not _FILE_ID_RE.fullmatch(file_id):
        return None
    path = _storage_dir() / f"{file_id}.json"
    meta = _read_metadata(path)
    if meta is None or (user_id is not None and meta.user_id != user_id) or meta.expired(time.time()):
        return None
    media = meta.media(path)
    if media is None or media.is_symlink() or not media.is_file():
        return None
    try:
        if media.stat().st_size != meta.size:
            logger.warning("temporary media size mismatch", extra={"file_id": file_id})
            return None
    except FileNotFoundError:
        return None
    return media, meta.content_type


def _remove(path: Path, meta: _Metadata) -> None:
    if media := meta.media(path):
        media.unlink(missing_ok=True)
    path.unlink(missing_ok=True)


def delete_temp_file(file_id: str) -> None:
    if _FILE_ID_RE.fullmatch(file_id):
        path = _storage_dir() / f"{file_id}.json"
        if meta := _read_metadata(path):
            _remove(path, meta)


def _purge(user_id: int | None) -> None:
    now = time.time()
    for path in _storage_dir().glob("*.json"):
        if not _FILE_ID_RE.fullmatch(path.stem):
            continue
        meta = _read_metadata(path)
        if meta is not None and (meta.expired(now) if user_id is None else meta.user_id == user_id):
            _remove(path, meta)


def cleanup_expired() -> None:
    _purge(None)


def purge_user(user_id: int) -> None:
    purge_media_work(user_id)
    _purge(user_id)
