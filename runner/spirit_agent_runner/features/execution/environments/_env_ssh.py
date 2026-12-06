import contextlib
import hashlib
import logging
import os
import shlex
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path
from typing import BinaryIO

from spirit_agent_runner.features.execution.environments._env_base import BaseEnvironment, _popen_bash
from spirit_agent_runner.features.execution.environments._env_file_sync import (
    CACHE_DIRS,
    SYNC_BACK_MAX_BYTES,
    FileSyncManager,
    SyncArchiveTooLargeError,
    SyncBackLockUnavailable,
    is_cache_file,
)
from spirit_agent_runner.infrastructure.constants import CREATE_NO_WINDOW, IS_WINDOWS

logger = logging.getLogger(__name__)

# 密码经环境传给 askpass，不落盘。
_ASKPASS_SECRET_ENV = "SPIRITAGENT_SSH_ASKPASS_SECRET"


class SSHEnvironment(BaseEnvironment):
    """基于 SSH ControlMaster 的远端终端：每个实例独占一条主连接，文件经 tar 增量同步。"""

    def __init__(
        self, host: str, user: str, cwd: str, timeout: int, port: int = 22, key_path: str = "", password: str = ""
    ) -> None:
        super().__init__(cwd=cwd, timeout=timeout)
        self.host = host
        self.user = user
        self.port = port
        self.key_path = key_path
        self._password = password
        self._closed = False
        self._owns_temp_dir = False
        control_dir = Path(tempfile.gettempdir()) / "spiritagent-ssh"
        control_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        # 控制套接字按实例区分，防误切新连接。
        self.control_socket = control_dir / f"{self._session_id}.sock"
        self._askpass: Path | None = None
        try:
            if not shutil.which("ssh"):
                raise RuntimeError("SSH is not installed or not in PATH. Install OpenSSH client.")
            self._askpass = self._create_askpass(control_dir)
            self._establish_connection()
            created = self._run_ssh(f"umask 077 && mkdir {shlex.quote(self.get_temp_dir())}", timeout=10)
            if created.returncode:
                raise RuntimeError(f"SSH temporary directory creation failed: {created.stderr.strip()}")
            self._owns_temp_dir = True
            self._remote_base = f"{self._detect_remote_home()}/.spiritagent"
            self._ensure_remote_dirs()
            self._sync_manager = FileSyncManager(
                bulk_upload_fn=self._ssh_bulk_upload,
                bulk_download_fn=self._ssh_bulk_download,
                delete_fn=self._ssh_delete,
                cache_snapshot_fn=self._cache_snapshot,
            )
            self._sync_manager.start()
            self.init_session()
        except BaseException:
            self._closed = True
            self._close_connection()
            raise

    def get_temp_dir(self) -> str:
        return f"/tmp/spiritagent-{self._session_id}"

    def _create_askpass(self, control_dir: Path) -> Path | None:
        """密码模式生成 askpass 脚本（不含密码）；密钥认证（优先）或无密码时返回 None。"""
        if self.key_path or not self._password:
            return None
        if IS_WINDOWS:
            path = control_dir / f"askpass-{self._session_id}.bat"
            # 延迟扩展在解析后替换，密码特殊字符原样。
            path.write_text(
                f"@echo off\r\nsetlocal EnableDelayedExpansion\r\necho(!{_ASKPASS_SECRET_ENV}!\r\n", encoding="utf-8"
            )
        else:
            path = control_dir / f"askpass-{self._session_id}.sh"
            path.write_text(f"#!/bin/sh\nprintf '%s\\n' \"${_ASKPASS_SECRET_ENV}\"\n", encoding="utf-8")
            path.chmod(0o700)
        return path

    def _ssh_env(self) -> dict[str, str]:
        """子进程环境：密码模式注入 askpass（SSH_ASKPASS_REQUIRE=force 使无 TTY 也走 askpass，OpenSSH >= 8.4）。"""
        env = dict(os.environ)
        if self._askpass is not None:
            env |= {
                "SSH_ASKPASS": str(self._askpass),
                "SSH_ASKPASS_REQUIRE": "force",
                "DISPLAY": "localhost:0",
                _ASKPASS_SECRET_ENV: self._password,
            }
        return env

    def _build_ssh_command(self, extra_args: list[str] | None = None) -> list[str]:
        cmd = [
            "ssh",
            "-o",
            f"ControlPath={self.control_socket}",
            "-o",
            "ControlMaster=auto",
            "-o",
            "ControlPersist=300",
        ]
        # 密码模式须关 BatchMode 才能走 askpass。
        if self._askpass is None:
            cmd.extend(["-o", "BatchMode=yes"])
        # LogLevel=ERROR：告警不混进命令输出。
        cmd.extend(["-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=10", "-o", "LogLevel=ERROR"])
        if self.port != 22:
            cmd.extend(["-p", str(self.port)])
        if self.key_path:
            cmd.extend(["-i", self.key_path])
        if extra_args:
            cmd.extend(extra_args)
        cmd.append(f"{self.user}@{self.host}")
        return cmd

    def _run_ssh(self, remote_command: str, timeout: int) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [*self._build_ssh_command(), remote_command],
            capture_output=True,
            text=True,
            timeout=timeout,
            stdin=subprocess.DEVNULL,
            env=self._ssh_env(),
            creationflags=CREATE_NO_WINDOW,
        )

    def _establish_connection(self) -> None:
        try:
            res = self._run_ssh("echo 'SSH connection established'", timeout=15)
        except subprocess.TimeoutExpired:
            raise RuntimeError(f"SSH connection to {self.user}@{self.host} timed out") from None
        if res.returncode != 0:
            raise RuntimeError(res.stderr.strip() or res.stdout.strip())

    def _detect_remote_home(self) -> str:
        res = self._run_ssh('printf "%s" "$HOME"', timeout=10)
        if res.returncode != 0 or not (home := res.stdout.strip()):
            raise RuntimeError(f"Could not determine remote $HOME: {res.stderr.strip() or 'empty output'}")
        return home

    def _ensure_remote_dirs(self) -> None:
        dirs = [f"{self._remote_base}/credentials", f"{self._remote_base}/cache"]
        res = self._run_ssh(f"mkdir -p {shlex.join(dirs)}", timeout=10)
        if res.returncode != 0:
            raise RuntimeError(f"Could not create remote synchronization directories: {res.stderr.strip()}")

    def _ssh_bulk_upload(self, files: dict[str, Path]) -> dict[str, str]:
        # 只归档实际文件，远端 tar 会创建父目录。校验值取自发出的归档，宿主文件可在上传期间继续编辑。
        # stdin 交给 SSH 的是底层描述符，归档回卷必须同时移动描述符的位置。
        with tempfile.TemporaryFile(buffering=0) as payload:
            with tarfile.open(fileobj=payload, mode="w", dereference=True) as tar:
                for name, path in files.items():
                    tar.add(path, arcname=name, recursive=False)
            payload.seek(0)
            hashes: dict[str, str] = {}
            with tarfile.open(fileobj=payload, mode="r:") as tar:
                for member in tar:
                    if not member.isfile():
                        raise ValueError(f"Expected a regular file for SSH sync: {member.name!r}")
                    with tar.extractfile(member) as source:
                        hashes[member.name] = hashlib.file_digest(source, "sha256").hexdigest()
            payload.seek(0)
            result = subprocess.run(
                [*self._build_ssh_command(), f"tar -xf - -C {shlex.quote(self._remote_base)}"],
                stdin=payload,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                timeout=120,
                env=self._ssh_env(),
                creationflags=CREATE_NO_WINDOW,
            )
        if result.returncode:
            raise RuntimeError(f"SSH bulk upload failed: {result.stderr.decode(errors='replace').strip()}")
        return hashes

    def _run_sync_script(self, script: str, *, output: BinaryIO | int = subprocess.PIPE) -> bytes:
        # SSH 登录 shell 只负责启动 Bash；脚本和带换行的文件名经标准输入传入。
        script = f"set -e -o pipefail\ncd {shlex.quote(self._remote_base)}\n{script}"
        result = subprocess.run(
            [*self._build_ssh_command(), "bash -s"],
            input=os.fsencode(script),
            stdout=output,
            stderr=subprocess.PIPE,
            timeout=120,
            env=self._ssh_env(),
            creationflags=CREATE_NO_WINDOW,
        )
        if result.returncode:
            raise RuntimeError(f"SSH file sync failed: {result.stderr.decode(errors='replace').strip()}")
        return result.stdout or b""

    def _cache_snapshot(self) -> dict[str, bytes] | None:
        # POSIX cksum 从标准输入计算校验值和字节数，文件名始终以 NUL 分隔。
        script = f"""[[ ! -L cache ]] || exit 0
for dir in {shlex.join(CACHE_DIRS)}; do
    if [[ -d $dir && ! -L $dir ]]; then find "$dir" -type f -print0; fi
done | while IFS= read -r -d '' file; do
    if digest=$(LC_ALL=C cksum < "$file"); then
        printf '%s\\0%s\\0' "$file" "$digest"
    elif [[ -f $file && ! -L $file ]]; then
        exit 1
    fi
done
"""
        try:
            fields = self._run_sync_script(script).split(b"\0")
            if fields.pop() or len(fields) % 2:
                raise ValueError("incomplete remote cache manifest")
            snapshot: dict[str, bytes] = {}
            for raw_name, digest in zip(fields[::2], fields[1::2], strict=True):
                name = os.fsdecode(raw_name)
                numbers = digest.split()
                if (
                    not is_cache_file(name)
                    or name in snapshot
                    or len(numbers) != 2
                    or not all(n.isdigit() for n in numbers)
                ):
                    raise ValueError("invalid remote cache manifest")
                snapshot[name] = digest
            return snapshot
        except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
            logger.warning("SSH cache snapshot unavailable; only uploaded files can be recovered: %s", error)
            return None

    def _ssh_bulk_download(self, dest: Path, names: list[str]) -> None:
        script = f"""for file in {shlex.join(names)}; do
    [[ -f $file && ! -L $file ]] || continue
    parent=$file
    while [[ $parent == */* ]]; do
        parent=${{parent%/*}}
        [[ ! -L $parent ]] || continue 2
    done
    printf '%s\\0' "./$file"
done | COPYFILE_DISABLE=1 tar -cf - --null -T - | head -c {SYNC_BACK_MAX_BYTES + 1}
"""
        try:
            with dest.open("wb") as output:
                self._run_sync_script(script, output=output)
        except RuntimeError as error:
            if dest.stat().st_size > SYNC_BACK_MAX_BYTES:
                raise SyncArchiveTooLargeError(
                    f"Remote sync archive exceeds the {SYNC_BACK_MAX_BYTES}-byte limit"
                ) from error
            raise

    def _ssh_delete(self, names: list[str]) -> None:
        paths = shlex.join(f"./{name}" for name in names)
        self._run_sync_script(f"rm -f {paths}", output=subprocess.DEVNULL)

    def _before_execute(self) -> None:
        self._sync_manager.sync()

    def _run_bash(self, cmd_string: str, *, login: bool = False, stdin_data: str | None = None) -> subprocess.Popen:
        if "\x00" in cmd_string:
            raise ValueError("a shell command cannot contain NUL")
        # 登录 shell 只解析这一行。Bash 读完 NUL 分隔的脚本后，剩余 stdin 完整交给命令。
        bootstrap = 'IFS= read -r -d "" __spiritagent_command || exit 1; eval "$__spiritagent_command"'
        remote = ("bash -l -c " if login else "bash -c ") + shlex.quote(bootstrap)
        return _popen_bash(
            [*self._build_ssh_command(), remote], cmd_string + "\0" + (stdin_data or ""), self._ssh_env()
        )

    def _close_connection(self) -> None:
        """关闭主连接并删除控制套接字与 askpass 脚本。"""
        if self._owns_temp_dir:
            try:
                removed = self._run_ssh(f"rm -rf {shlex.quote(self.get_temp_dir())}", timeout=10)
                if removed.returncode:
                    logger.warning("SSH temporary directory cleanup failed")
            except (OSError, subprocess.TimeoutExpired) as exc:
                logger.warning("SSH temporary directory cleanup failed: %s", exc)
            self._owns_temp_dir = False
        if self.control_socket.exists():
            try:
                subprocess.run(
                    ["ssh", "-o", f"ControlPath={self.control_socket}", "-O", "exit", f"{self.user}@{self.host}"],
                    capture_output=True,
                    timeout=5,
                    stdin=subprocess.DEVNULL,
                    creationflags=CREATE_NO_WINDOW,
                )
            except (OSError, subprocess.TimeoutExpired) as e:
                logger.warning("SSH: closing control master failed: %s", e)
            with contextlib.suppress(OSError):
                self.control_socket.unlink(missing_ok=True)
        if self._askpass is not None:
            with contextlib.suppress(OSError):
                self._askpass.unlink(missing_ok=True)
            self._askpass = None

    def cleanup(self, *, final: bool = False) -> None:
        if self._closed:
            return
        logger.info("SSH: syncing files from remote...")
        keep_for_retry = False
        try:
            self._sync_manager.sync_back()
        except SyncBackLockUnavailable:
            keep_for_retry = not final
            raise
        finally:
            if not keep_for_retry:
                self._closed = True
                self._close_connection()
