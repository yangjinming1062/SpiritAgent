import contextlib
import ctypes
import errno
import os
import shutil
import stat
import subprocess
import tempfile
from pathlib import Path

from spirit_agent_runner.infrastructure.constants import IS_MACOS, IS_WINDOWS

if IS_MACOS:
    _libc = ctypes.CDLL(None, use_errno=True)
    _libc.acl_get_fd.argtypes = [ctypes.c_int]
    _libc.acl_get_fd.restype = ctypes.c_void_p
    _libc.acl_set_fd.argtypes = [ctypes.c_int, ctypes.c_void_p]
    _libc.acl_free.argtypes = [ctypes.c_void_p]

    def _copy_macos_acl(target: Path, pending_fd: int) -> None:
        # 直接读取访问控制列表，包含已经从上级目录继承的条目。
        with target.open("rb") as original:
            acl = _libc.acl_get_fd(original.fileno())
        if acl:
            try:
                if _libc.acl_set_fd(pending_fd, acl) == 0:
                    return
                error = ctypes.get_errno()
            finally:
                _libc.acl_free(acl)
        else:
            error = ctypes.get_errno()
            if error == errno.ENOENT:  # 本机文件没有 ACL
                return
        raise OSError(error, os.strerror(error), target)

elif IS_WINDOWS:
    _replace_file = ctypes.WinDLL("kernel32", use_last_error=True).ReplaceFileW
    _replace_file.argtypes = [
        ctypes.c_wchar_p,
        ctypes.c_wchar_p,
        ctypes.c_wchar_p,
        ctypes.c_uint32,
        ctypes.c_void_p,
        ctypes.c_void_p,
    ]
    _replace_file.restype = ctypes.c_int


def _new_file_mode() -> int:
    # umask 全进程生效，导入时读一次。
    mask = os.umask(0)
    os.umask(mask)
    return 0o666 & ~mask


_NEW_FILE_MODE = _new_file_mode()


def replace_credential_contents(source: Path, target: Path) -> None:
    """在目标卷内准备新内容，保留已有凭据的本机访问控制。"""
    # mkdtemp 使用 0700；Windows 上 Python 3.13 为该目录设置私有 DACL。
    with tempfile.TemporaryDirectory(dir=target.parent) as directory:
        if IS_MACOS:
            # macOS 的继承 ACL 能额外授权访问 0700 目录及其新文件。
            subprocess.run(["/bin/chmod", "-N", directory], check=True, timeout=5)
        with tempfile.NamedTemporaryFile(dir=directory, delete=False) as pending:
            if not IS_WINDOWS:
                original_stat = target.stat()
                os.fchown(pending.fileno(), original_stat.st_uid, original_stat.st_gid)
                shutil.copystat(target, pending.name)
                if IS_MACOS:
                    _copy_macos_acl(target, pending.fileno())
            with source.open("rb") as incoming:
                shutil.copyfileobj(incoming, pending)
            pending.flush()
            os.fsync(pending.fileno())
        if IS_WINDOWS:
            # ReplaceFileW 合并原文件的 DACL；合并失败必须报告错误。
            if not _replace_file(str(target), pending.name, None, 0, None, None):
                raise ctypes.WinError(ctypes.get_last_error())
        else:
            os.replace(pending.name, target)


def atomic_replace(file_path: str, content: str | bytes) -> None:
    """原子写入（tempfile+fsync+replace）；POSIX 保留权限位，Windows 不 chmod 临时文件。"""
    if dir_name := os.path.dirname(file_path):
        os.makedirs(dir_name, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=dir_name or None)
    try:
        with (
            os.fdopen(fd, "wb")
            if isinstance(content, bytes)
            else os.fdopen(fd, "w", encoding="utf-8", newline="") as tmp
        ):
            tmp.write(content)
            tmp.flush()
            os.fsync(tmp.fileno())
        if not IS_WINDOWS:
            try:
                mode = stat.S_IMODE(os.stat(file_path).st_mode)
            except FileNotFoundError:
                mode = _NEW_FILE_MODE
            os.chmod(tmp_name, mode)
        os.replace(tmp_name, file_path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise
