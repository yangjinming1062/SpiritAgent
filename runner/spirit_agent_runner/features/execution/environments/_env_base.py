import codecs
import contextlib
import logging
import os
import shlex
import subprocess
import threading
import time
import uuid
from abc import ABC, abstractmethod
from dataclasses import dataclass, field

from spirit_agent_runner.contracts.config import cfg_get, cfg_int, load_config
from spirit_agent_runner.features.execution.environments._cmd_rewrite import _transform_sudo_command
from spirit_agent_runner.features.execution.streams import OutputTail, pipe_chunks, wait_for_exit
from spirit_agent_runner.infrastructure.constants import CREATE_NO_WINDOW

logger = logging.getLogger(__name__)

_CWD_METADATA_RESERVE = 32_768


def _pipe_stdin(proc: subprocess.Popen, data: str) -> None:
    def _write() -> None:
        try:
            (target := getattr(proc.stdin, "buffer", proc.stdin)).write(data.encode("utf-8"))
            target.close()
        except (BrokenPipeError, OSError):
            pass

    threading.Thread(target=_write, daemon=True).start()


def _popen_bash(cmd: list[str], stdin_data: str | None, env: dict[str, str]) -> subprocess.Popen:
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        stdin=subprocess.PIPE if stdin_data is not None else subprocess.DEVNULL,
        text=True,
        env=env,
        creationflags=CREATE_NO_WINDOW,
    )
    if stdin_data is not None:
        _pipe_stdin(proc, stdin_data)
    return proc


def _cwd_marker(session_id: str) -> str:
    return f"SPIRITAGENT_CWD_{session_id}__"


@dataclass(frozen=True, slots=True)
class SSHTarget:
    host: str
    user: str
    port: int
    key: str
    password: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class EnvironmentSpec:
    """环境的创建参数：类型与 SSH 目标决定命令在哪里执行，cwd 与 timeout 只是会话初始值。"""

    env_type: str
    cwd: str
    timeout: int
    ssh: SSHTarget | None

    @property
    def target(self) -> tuple[str, SSHTarget | None]:
        return self.env_type, self.ssh


class BaseEnvironment(ABC):
    _snapshot_timeout: int = 30
    env_type: str = ""  # local/ssh，file_ops 据此路由。
    spec: EnvironmentSpec | None = None  # 创建参数；配置变化时据此处置。

    def __init__(self, cwd: str, timeout: int) -> None:
        self.cwd = cwd
        self.timeout = timeout
        self._session_id = uuid.uuid4().hex[:12]
        temp_dir = self.get_temp_dir().rstrip("/") or "/"
        self._snapshot_path = f"{temp_dir}/spiritagent-snap-{self._session_id}.sh"
        self._cwd_marker = _cwd_marker(self._session_id)
        self._snapshot_ready = False
        self._snapshot_created_at: float = 0.0
        self._executing_count = 0  # 执行中命令数，cleanup 据此续命。
        self._executing_lock = threading.Lock()
        self.leases = 0  # use_environment 持有数。

    @abstractmethod
    def get_temp_dir(self) -> str: ...

    @abstractmethod
    def _run_bash(self, cmd_string: str, *, login: bool = False, stdin_data: str | None = None) -> subprocess.Popen: ...

    @abstractmethod
    def cleanup(self, *, final: bool = False) -> None: ...

    def init_session(self) -> None:
        bootstrap = (
            f"{self._save_shell_state()} || exit 1\n"
            f"builtin cd -- {self._quote_cwd_for_cd(self.cwd)} || exit 126\n"
            f"printf '\\n{self._cwd_marker}%s{self._cwd_marker}\\n' \"$(pwd -P)\"\n"
        )
        try:
            proc = self._run_bash(bootstrap, login=True)
            result = self._wait_for_process(proc, timeout=self._snapshot_timeout, read_cwd=True)
            if result["returncode"] != 0:
                raise RuntimeError(f"Session bootstrap exited with {result['returncode']}")
            self._snapshot_ready = True
            self._snapshot_created_at = time.time()
            if cwd := self._validate_reported_cwd(result.get("cwd", "")):
                self.cwd = cwd
            logger.info("Session snapshot created (session=%s, cwd=%s)", self._session_id, self.cwd)
        except Exception as exc:
            logger.warning(
                "init_session failed (session=%s): %s — falling back to bash -l per command", self._session_id, exc
            )
            self._snapshot_ready = False
            self._snapshot_created_at = 0.0

    @staticmethod
    def _quote_cwd_for_cd(cwd: str) -> str:
        return (
            cwd
            if cwd == "~"
            else "$HOME"
            if cwd == "~/"
            else f"$HOME/{shlex.quote(cwd[2:])}"
            if cwd.startswith("~/")
            else shlex.quote(cwd)
        )

    def _wrap_command(self, command: str, cwd: str) -> str:
        escaped = command.replace("'", "'\\''")
        _quoted_snap = shlex.quote(self._snapshot_path)
        parts = []
        if self._snapshot_ready:
            parts.append(f"source {_quoted_snap} >/dev/null 2>&1 || true")
        parts.append(f"builtin cd -- {self._quote_cwd_for_cd(cwd)} || exit 126")
        parts.append(f"eval '{escaped}'")
        parts.append("__spiritagent_ec=$?")
        if self._snapshot_ready:
            parts.append(f"{self._save_shell_state()} || printf '\\n[Session state could not be saved]\\n'")
        parts.append(f"printf '\\n{self._cwd_marker}%s{self._cwd_marker}\\n' \"$(pwd -P)\"")
        parts.append("exit $__spiritagent_ec")
        return "\n".join(parts)

    def _save_shell_state(self) -> str:
        snapshot = shlex.quote(self._snapshot_path)
        pending = shlex.quote(f"{self._snapshot_path}.{uuid.uuid4().hex}")
        return (
            "(umask 077; __spiritagent_state=$(export -p; "
            "for __spiritagent_fn in $(compgen -A function); do "
            '[[ $__spiritagent_fn == _[!_]* ]] || declare -f "$__spiritagent_fn"; done; '
            "alias -p; printf '%s\\n' 'shopt -s expand_aliases' 'set +e' 'set +u'); "
            f'[[ -r {snapshot} && $(<{snapshot}) == "$__spiritagent_state" ]] || '
            f"{{ printf '%s\\n' \"$__spiritagent_state\" > {pending} && mv -f {pending} {snapshot}; }})"
        )

    def _wait_for_process(
        self, proc: subprocess.Popen, timeout: int = 120, max_output_chars: int | None = None, *, read_cwd: bool = False
    ) -> dict:
        head: list[str] = []
        head_limit = int(max_output_chars * 0.4) if max_output_chars is not None else 0
        tail_limit = max_output_chars - head_limit if max_output_chars is not None else 0
        tail: OutputTail[str] = OutputTail(tail_limit + (_CWD_METADATA_RESERVE if read_cwd else 0))
        stop = threading.Event()
        capture_errors: list[str] = []

        def drain() -> None:
            if proc.stdout is None:
                return
            decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
            head_size = 0

            def append(text: str) -> None:
                nonlocal head_size
                if max_output_chars is None:
                    head.append(text)
                    return
                if (remaining := head_limit - head_size) > 0:
                    head.append(text[:remaining])
                    head_size += min(len(text), remaining)
                    text = text[remaining:]
                tail.append(text)

            try:
                for chunk in pipe_chunks(proc.stdout, stop):
                    append(decoder.decode(chunk))
                append(decoder.decode(b"", final=True))
            except (OSError, ValueError) as error:
                capture_errors.append(str(error))
                logger.warning("Command stdout read failed", exc_info=True)

        reader = threading.Thread(target=drain, daemon=True, name="proc-output-drain")
        reader.start()
        try:
            termination = wait_for_exit(proc, timeout)
            if termination:
                self._kill_process(proc)
        except BaseException:
            with contextlib.suppress(Exception):
                self._kill_process(proc)
            raise
        finally:
            stop.set()
            reader.join()

        output = "".join(head)
        original_length = len(output) + tail.total
        if max_output_chars is not None:
            output += "".join(tail.suffix())
        cwd = ""
        if read_cwd:
            retained_length = len(output)
            output, cwd = self._split_cwd_marker(output)
            original_length -= retained_length - len(output)
        if max_output_chars is not None:
            omitted = original_length - max_output_chars
            if omitted > 0:
                notice = (
                    f"\n\n... [OUTPUT TRUNCATED - {omitted:,} chars omitted out of {original_length:,} total] ...\n\n"
                )
                output = output[:head_limit] + notice + (output[-tail_limit:] if tail_limit else "")
        if capture_errors:
            output += "\n[Command output could not be read completely]"
        if termination:
            note = "[Command interrupted]" if termination == "interrupted" else f"[Command timed out after {timeout}s]"
            return {
                "output": f"{output}\n{note}" if output else note,
                "returncode": 130 if termination == "interrupted" else 124,
                "termination": termination,
            }
        return {"output": output, "returncode": proc.returncode, "cwd": cwd}

    def _kill_process(self, proc: subprocess.Popen) -> None:
        with contextlib.suppress(ProcessLookupError, PermissionError, OSError):
            proc.kill()

    def _split_cwd_marker(self, output: str) -> tuple[str, str]:
        marker = self._cwd_marker
        if (
            (last := output.rfind(marker)) != -1
            and (first := output.rfind(marker, max(0, last - _CWD_METADATA_RESERVE), last)) != -1
            and first != last
        ):
            line_start = first if (ls := output.rfind("\n", 0, first)) == -1 else ls
            line_end = len(output) if (le := output.find("\n", last + len(marker))) == -1 else le + 1
            return output[:line_start] + output[line_end:], output[first + len(marker) : last]
        return output, ""

    def _validate_reported_cwd(self, cwd: str) -> str:
        return cwd

    def _before_execute(self) -> None:
        if self._snapshot_ready:
            max_age = cfg_int(cfg_get(load_config(), "terminal") or {}, "env_snapshot_max_age", 86400)
            if not os.path.exists(self._snapshot_path) or (
                max_age > 0 and (time.time() - self._snapshot_created_at > max_age)
            ):
                self.init_session()

    def execute(
        self,
        command: str,
        cwd: str = "",
        *,
        timeout: int | None = None,
        stdin_data: str | None = None,
        max_output_chars: int | None = None,
    ) -> dict:
        self._before_execute()
        exec_command, sudo_stdin = _transform_sudo_command(command)
        if sudo_stdin is not None:
            stdin_data = sudo_stdin + (stdin_data or "")
        wrapped = self._wrap_command(exec_command, cwd or self.cwd)
        result = self._execute_process(
            wrapped,
            timeout or self.timeout,
            stdin_data,
            login=not self._snapshot_ready,
            max_output_chars=max_output_chars,
            read_cwd=True,
        )
        reported_cwd = result.pop("cwd", "")
        if not cwd and (resolved_cwd := self._validate_reported_cwd(reported_cwd)):
            self.cwd = resolved_cwd
        return result

    def execute_control(self, command: str, *, timeout: int, stdin_data: str | None = None) -> dict:
        """Run an internal command without sourcing or mutating the interactive shell session."""
        return self._execute_process(command, timeout, stdin_data)

    def _execute_process(
        self,
        command: str,
        timeout: int,
        stdin_data: str | None,
        *,
        login: bool = False,
        max_output_chars: int | None = None,
        read_cwd: bool = False,
    ) -> dict:
        with self._executing_lock:
            self._executing_count += 1
        try:
            proc = self._run_bash(command, login=login, stdin_data=stdin_data)
            return self._wait_for_process(proc, timeout=timeout, max_output_chars=max_output_chars, read_cwd=read_cwd)
        finally:
            with self._executing_lock:
                self._executing_count -= 1

    @property
    def executing(self) -> bool:
        return self._executing_count > 0

    @property
    def in_use(self) -> bool:
        """有调用持有或命令执行中；后台进程由所属执行管理器另外判断。"""
        return self.leases > 0 or self.executing
