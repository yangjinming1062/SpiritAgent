import codecs
import io
import logging
import os
import shlex
import subprocess
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from typing import Any

from spirit_agent_runner.contracts.config import load_config
from spirit_agent_runner.contracts.context import current_context, invocation_scope
from spirit_agent_runner.contracts.interrupt import is_interrupted
from spirit_agent_runner.contracts.thread_context import propagate_context_to_thread
from spirit_agent_runner.contracts.tooling import DEFAULT_MAX_RESULT_SIZE_CHARS
from spirit_agent_runner.features.execution.api import BaseEnvironment, get_env_config
from spirit_agent_runner.features.execution.environments._env_local import local_run_env
from spirit_agent_runner.features.execution.streams import OutputTail, pipe_chunks
from spirit_agent_runner.infrastructure.clean import clean_output
from spirit_agent_runner.infrastructure.constants import CREATE_NO_WINDOW, IS_WINDOWS
from spirit_agent_runner.infrastructure.path_helpers import find_bash
from spirit_agent_runner.infrastructure.process_tree import terminate_tree

if IS_WINDOWS:
    from winpty import PtyProcess
else:
    from ptyprocess import PtyProcess

logger = logging.getLogger(__name__)

MAX_OUTPUT_CHARS = 200_000  # 滚动输出缓冲上限
FINISHED_TTL_SECONDS = 1800  # 已结束的进程保留 30 分钟
MAX_PROCESSES = 64  # 同时跟踪的进程上限，超出时淘汰最早结束的

_STDIN_UNAVAILABLE = "Process stdin is not available (remote process, or stdin was closed)"

# bash 无 job control / 非 TTY 时的启动告警。
_SHELL_NOISE_SUBSTRINGS = (
    "bash: cannot set terminal process group",
    "bash: no job control in this shell",
    "no job control in this shell",
    "cannot set terminal process group",
    "tcsetattr: Inappropriate ioctl for device",
)


@dataclass
class ProcessSession:
    """一个被跟踪的后台进程及其滚动输出。"""

    id: str  # "proc_xxxxxxxxxxxx"
    command: str
    cwd: str
    started_at: float
    pid: int | None = None  # 本机为宿主 PID；SSH 为远端包裹子 shell 的 PID
    process: subprocess.Popen | None = None  # 本机管道模式
    env_ref: BaseEnvironment | None = None  # SSH 模式
    finished_at: float = 0.0  # 已结束 session 的 TTL 起点
    exited: bool = False
    exit_code: int | None = None  # 未结束或无法得知时为 None
    _output: OutputTail[str] = field(default_factory=lambda: OutputTail(MAX_OUTPUT_CHARS), repr=False)
    _log_truncated: bool = False
    _probe_failed: bool = False
    _lock: threading.Lock = field(default_factory=threading.Lock)
    _stdin_lock: threading.Lock = field(default_factory=threading.Lock, repr=False)
    _stop_event: threading.Event = field(default_factory=threading.Event, repr=False)
    _exit_event: threading.Event = field(default_factory=threading.Event, repr=False)
    _reader_thread: threading.Thread | None = field(default=None, repr=False)
    _pty: Any = field(default=None, repr=False)  # ptyprocess / pywinpty 句柄（本机 PTY 模式）

    def append_output(self, text: str) -> None:
        with self._lock:
            self._output.append(text)

    def replace_output(self, text: str, *, truncated: bool) -> None:
        with self._lock:
            self._output = OutputTail(MAX_OUTPUT_CHARS)
            self._output.append(text)
            self._log_truncated = truncated

    @property
    def status(self) -> str:
        return "exited" if self.exited else "unknown" if self._probe_failed else "running"

    def output_tail(self, limit: int) -> str:
        # 先脱敏再截断，避免凭据残片漏网。
        with self._lock:
            window = "".join(self._output.suffix(limit + 8192))
        return clean_output(window, config=load_config())[-limit:] if window else ""

    def uptime_seconds(self) -> int:
        return int((self.finished_at or time.time()) - self.started_at)


class PTYBufferFull(OSError):
    """PTY 写入缓冲区已满且在背压超时内未能消费。"""


class ProcessRegistry:
    """运行中 / 已结束后台进程的内存注册表，线程安全。"""

    def __init__(self) -> None:
        self._running: dict[str, ProcessSession] = {}
        self._finished: dict[str, ProcessSession] = {}
        self._starting: set[str] = set()
        self._lock = threading.Lock()

    @contextmanager
    def _reserve_slot(self, session: ProcessSession) -> Iterator[None]:
        with self._lock:
            if len(self._running) + len(self._starting) >= MAX_PROCESSES:
                raise RuntimeError(f"Too many active background processes ({MAX_PROCESSES})")
            self._starting.add(session.id)
        try:
            yield
        finally:
            with self._lock:
                self._starting.discard(session.id)

    @staticmethod
    def _clean_shell_noise(text: str) -> str:
        """剥掉输出开头几行的 shell 启动告警（交互式 shell 标志等）。"""
        lines = text.split("\n")
        while lines and any(noise in lines[0] for noise in _SHELL_NOISE_SUBSTRINGS):
            lines.pop(0)
        return "\n".join(lines)

    def _track(self, session: ProcessSession, reader: Callable[[ProcessSession], None], name: str) -> None:
        """先登记再启动读线程：读线程可能立即结束并把 session 移入 finished。"""
        with self._lock:
            self._prune_if_needed()
            self._starting.discard(session.id)
            self._running[session.id] = session
        context = replace(current_context(), cancel_event=session._stop_event)

        def run_reader() -> None:
            # 后台进程独立于启动请求的取消信号，保留目标配置和服务作用域。
            with invocation_scope(context):
                reader(session)

        thread = threading.Thread(
            target=propagate_context_to_thread(run_reader), daemon=True, name=f"{name}-{session.id}"
        )
        session._reader_thread = thread
        try:
            thread.start()
        except BaseException:
            # 读线程失败须终止进程再上抛，避免遗留进程。
            try:
                self._terminate(session)
            except Exception as e:
                logger.warning("Could not terminate process %s after reader start failure: %s", session.id, e)
            self._mark_exited(session, None)
            raise

    def spawn_local(self, command: str, cwd: str, use_pty: bool) -> ProcessSession:
        """在本机派生后台进程；``use_pty=True`` 在伪终端中运行，供交互式 CLI 使用。"""
        if not os.path.isdir(cwd):
            raise FileNotFoundError(f"Working directory does not exist: {cwd}")
        session = ProcessSession(id=f"proc_{uuid.uuid4().hex[:12]}", command=command, cwd=cwd, started_at=time.time())
        with self._reserve_slot(session):
            self._start_local(session, use_pty)
        return session

    def _start_local(self, session: ProcessSession, use_pty: bool) -> None:
        argv = [find_bash(config=load_config()), "-lic", f"set +m; {session.command}"]
        # 强制无缓冲，否则非 TTY 上 poll 看不到进度。
        run_env = local_run_env() | {"PYTHONUNBUFFERED": "1"}
        if use_pty:
            pty_proc = PtyProcess.spawn(argv, cwd=session.cwd, env=run_env, dimensions=(30, 120))
            session.pid = pty_proc.pid
            session._pty = pty_proc
            self._track(session, self._pty_reader_loop, "proc-pty-reader")
            return
        proc = subprocess.Popen(
            argv,
            text=True,
            cwd=session.cwd,
            env=run_env,
            encoding="utf-8",
            errors="replace",
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            stdin=subprocess.PIPE,
            # 独立进程组，kill 整组终止。
            start_new_session=True,
            creationflags=CREATE_NO_WINDOW,
        )
        session.process = proc
        session.pid = proc.pid
        self._track(session, self._reader_loop, "proc-reader")

    def spawn_via_env(self, env: BaseEnvironment, command: str, cwd: str) -> ProcessSession:
        """SSH 派生后台进程（nohup+临时文件轮询）；不支持实时管道与 stdin。"""
        session = ProcessSession(
            id=f"proc_{uuid.uuid4().hex[:12]}", command=command, cwd=cwd, started_at=time.time(), env_ref=env
        )
        with self._reserve_slot(session):
            self._start_remote(session, env)
        return session

    def _start_remote(self, session: ProcessSession, env: BaseEnvironment) -> None:
        temp_dir = env.get_temp_dir().rstrip("/") or "/"
        log_path = f"{temp_dir}/spiritagent_bg_{session.id}.log"
        exit_path = f"{temp_dir}/spiritagent_bg_{session.id}.exit"
        quoted_log_path = shlex.quote(log_path)
        quoted_exit_path = shlex.quote(exit_path)
        pid_prefix = f"SPIRITAGENT_BG_PID_{session.id}="
        bg_command = (
            f"( trap '' HUP; bash -lc {shlex.quote(session.command)} > {quoted_log_path} 2>&1; "
            f"rc=$?; printf '%s\\n' \"$rc\" > {quoted_exit_path}.tmp && mv {quoted_exit_path}.tmp {quoted_exit_path} "
            f") </dev/null >/dev/null 2>&1 & printf '\\n%s%s\\n' {shlex.quote(pid_prefix)} \"$!\""
        )
        result = env.execute(bg_command, cwd=session.cwd, timeout=10)
        output = result["output"].strip()
        if result["returncode"] != 0:
            raise RuntimeError(f"Remote start outcome unknown (exit {result['returncode']}): {output[-500:]}")
        for line in output.splitlines():
            if line.startswith(pid_prefix):
                pid_text = line.removeprefix(pid_prefix)
                if pid_text.isascii() and pid_text.isdecimal():
                    session.pid = int(pid_text)
                    break
        if session.pid is None:
            # 无 PID 按启动失败处理，不伪装成运行中。
            raise RuntimeError(f"remote start failed (exit code {result.get('returncode')}): {output[-500:]}")
        self._track(session, lambda s: self._env_poller_loop(s, env, log_path, exit_path), "proc-poller")

    def _reader_loop(self, session: ProcessSession) -> None:
        """读线程：直接读管道 fd，有数据即追加（文本流的 read(n) 要攒满 n 个字符或遇到 EOF 才返回）。"""
        proc = session.process
        if proc is None or proc.stdout is None:
            return
        decoder = io.IncrementalNewlineDecoder(codecs.getincrementaldecoder("utf-8")(errors="replace"), translate=True)
        first_chunk = True
        try:
            for chunk in pipe_chunks(proc.stdout, session._stop_event):
                if not (text := decoder.decode(chunk)):
                    continue
                if first_chunk:
                    text = self._clean_shell_noise(text)
                    first_chunk = False
                session.append_output(text)
            if tail := decoder.decode(b"", final=True):
                session.append_output(tail)
        except (OSError, ValueError) as e:
            logger.warning("Process stdout reader for %s ended early: %s", session.id, e)
        finally:
            # EOF 后回收；子进程关 stdout 仍算运行中。
            if not session._stop_event.is_set() or proc.poll() is not None:
                self._mark_exited(session, proc.wait())

    def _env_poller_loop(self, session: ProcessSession, env: BaseEnvironment, log_path: str, exit_path: str) -> None:
        """Fetch status and the bounded log tail together. Keep ownership during outages."""
        quoted_log_path = shlex.quote(log_path)
        quoted_exit_path = shlex.quote(exit_path)
        max_bytes = MAX_OUTPUT_CHARS * 4 + 3
        status_prefix = f"SPIRITAGENT_BG_STATUS_{session.id}="
        poll_command = (
            f"if kill -0 {session.pid} 2>/dev/null; then status=running; else status=gone; fi\n"
            f"if [[ -f {quoted_exit_path} ]]; then IFS= read -r status < {quoted_exit_path} || exit 1; fi\n"
            f"printf '\\n%s%s\\n' {shlex.quote(status_prefix)} \"$status\"\n"
            f"if [[ -f {quoted_log_path} ]]; then wc -c < {quoted_log_path} && tail -c {max_bytes} {quoted_log_path}; "
            "else printf '0\\n'; fi"
        )
        while not session.exited:
            if session._stop_event.wait(2):
                return
            # kill 后环境可能已回收，不再经它发命令。
            if session.exited:
                return
            try:
                result = env.execute_control(poll_command, timeout=10)
                if result["returncode"] != 0:
                    raise RuntimeError(f"status probe exited with {result['returncode']}")
                _, marker, report = result["output"].partition(f"\n{status_prefix}")
                if not marker:
                    raise RuntimeError("Remote process status marker is missing")
                status, size, output = report.split("\n", 2)
                session.replace_output(output, truncated=int(size) > max_bytes)
                if status != "running":
                    self._mark_exited(session, None if status == "gone" else int(status))
                    return
                session._probe_failed = False
            except Exception as e:
                if not session._probe_failed:
                    logger.warning("Remote process %s status is temporarily unknown: %s", session.id, e)
                session._probe_failed = True

    def _pty_reader_loop(self, session: ProcessSession) -> None:
        """读线程：从 PTY 读输出。"""
        pty = session._pty
        try:
            while not session._stop_event.is_set():
                chunk = pty.read(4096)
                if chunk:
                    text = chunk if isinstance(chunk, str) else chunk.decode("utf-8", errors="replace")
                    session.append_output(text)
                elif not pty.isalive():
                    break
        except EOFError:
            pass
        except Exception as e:
            logger.debug("PTY reader for %s ended: %s", session.id, e)
        try:
            pty.wait()
        except Exception as e:
            logger.debug("PTY wait failed for %s: %s", session.id, e)
        self._mark_exited(session, pty.exitstatus)

    def _mark_exited(self, session: ProcessSession, exit_code: int | None) -> None:
        """标记退出并移入 finished；幂等，先记录到的退出码不被 None 覆盖。"""
        with session._lock:
            session.exited = True
            if session.exit_code is None:
                session.exit_code = exit_code
        with self._lock:
            self._running.pop(session.id, None)
            if not session.finished_at:
                session.finished_at = time.time()
            self._finished[session.id] = session
        session._exit_event.set()

    def get(self, session_id: str) -> ProcessSession | None:
        """根据 ID 取 session（运行中 / 已结束均可）。"""
        with self._lock:
            return self._running.get(session_id) or self._finished.get(session_id)

    def _reconcile_local_exit(self, session: ProcessSession) -> None:
        """子进程已退出但读线程未 EOF 时按退出码结束；短暂等读线程收尾。"""
        if session.exited or (proc := session.process) is None or (rc := proc.poll()) is None:
            return
        if session._reader_thread is not None:
            session._stop_event.set()
            session._reader_thread.join(timeout=0.2)
        if session.exited:
            return
        logger.info(
            "Process %s: direct child exited with code %s while its output pipe is still held open; marking exited.",
            session.id,
            rc,
        )
        self._mark_exited(session, rc)

    def poll(self, session_id: str) -> dict:
        """查询后台进程的状态与最近输出。"""
        session = self.get(session_id)
        if session is None:
            return {"status": "not_found", "error": f"No process with ID {session_id}"}
        self._reconcile_local_exit(session)
        result = {
            "session_id": session.id,
            "command": session.command,
            "status": session.status,
            "pid": session.pid,
            "uptime_seconds": session.uptime_seconds(),
            "output_preview": session.output_tail(1000),
        }
        if session.exited:
            result["exit_code"] = session.exit_code
        return result

    def read_log(self, session_id: str, offset: int, limit: int) -> dict:
        """Read the retained process log, with offset=0 returning the latest lines."""
        session = self.get(session_id)
        if session is None:
            return {"status": "not_found", "error": f"No process with ID {session_id}"}
        with session._lock:
            buffer = "".join(session._output.suffix())
            log_truncated = session._log_truncated or session._output.total > MAX_OUTPUT_CHARS
        lines = clean_output(buffer, config=load_config()).splitlines()
        # offset=0 表示"末尾 limit 行"，否则按行窗口分页。
        selected = lines[-limit:] if offset == 0 else lines[offset : offset + limit]
        joined = "\n".join(selected)
        # 结果大小兜底截断。
        max_chars = DEFAULT_MAX_RESULT_SIZE_CHARS
        result = {
            "session_id": session.id,
            "status": session.status,
            "output": joined[:max_chars],
            "total_lines": len(lines),
            "showing": f"{len(selected)} lines",
        }
        if len(joined) > max_chars:
            result["truncated"] = True
            result["hint"] = f"Output exceeded {max_chars} chars; truncated. Use offset to page through earlier lines."
        if log_truncated:
            result["earlier_output_discarded"] = True
        return result

    def wait(self, session_id: str, timeout: int | None = None) -> dict:
        """阻塞到进程退出、超时或调用被取消；等待上限为 terminal.timeout，防止模型传入过大值。"""
        max_timeout = get_env_config()["timeout"]
        timeout_note = None
        if timeout and timeout > max_timeout:
            timeout_note = f"Requested wait of {timeout}s was clamped to configured limit of {max_timeout}s"
            effective_timeout = max_timeout
        else:
            effective_timeout = timeout or max_timeout
        session = self.get(session_id)
        if session is None:
            return {"status": "not_found", "error": f"No process with ID {session_id}"}
        deadline = time.monotonic() + effective_timeout
        while True:
            self._reconcile_local_exit(session)
            if session.exited:
                result = {"status": "exited", "exit_code": session.exit_code, "output": session.output_tail(2000)}
                break
            if is_interrupted():
                result = {
                    "status": "interrupted",
                    "output": session.output_tail(1000),
                    "note": "Caller cancelled the wait",
                }
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                result = {
                    "status": "unknown" if session._probe_failed else "timeout",
                    "output": session.output_tail(1000),
                }
                timeout_note = timeout_note or f"Waited {effective_timeout}s without observing process exit"
                break
            session._exit_event.wait(min(remaining, 0.1))
        if timeout_note:
            result["timeout_note"] = timeout_note
        return result

    def _terminate(self, session: ProcessSession) -> None:
        """终止 session 对应的进程树；失败时抛出。"""
        if session._pty is not None:
            try:
                session._pty.terminate(force=True)
            except Exception as e:
                logger.debug("PTY terminate failed for %s (%s); killing process tree", session.id, e)
                terminate_tree(session._pty.pid, graceful_timeout=0.5, force_timeout=1.0, escalate=True)
            if session._pty.isalive():
                raise RuntimeError("PTY process is still running after termination")
        elif session.process is not None:
            terminate_tree(session.process, graceful_timeout=0.5, force_timeout=1.0, escalate=True)
            if session.process.poll() is None:
                raise RuntimeError("Process is still running after termination")
        elif session.env_ref is not None and session.pid is not None:
            # pid 是包裹 shell，先 TERM 再 KILL 其子树。
            env = session.env_ref
            qpid = shlex.quote(str(session.pid))
            probe = f"kill -0 {qpid} 2>/dev/null || pgrep -P {qpid} >/dev/null 2>&1"
            if self._remote_process_alive(env, probe):
                self._remote_signal(env, f"pkill -TERM -P {qpid} 2>/dev/null; kill {qpid} 2>/dev/null")
            if self._remote_process_alive(env, probe):
                self._remote_signal(env, f"pkill -KILL -P {qpid} 2>/dev/null; kill -9 {qpid} 2>/dev/null")
                if self._remote_process_alive(env, probe):
                    raise RuntimeError("Remote process is still running after termination")

    @staticmethod
    def _remote_process_alive(env: BaseEnvironment, command: str) -> bool:
        result = env.execute_control(command, timeout=5)
        if result["returncode"] not in (0, 1):
            raise RuntimeError(
                f"Could not check remote process: {clean_output(result['output'], config=load_config()).strip()}"
            )
        return result["returncode"] == 0

    @staticmethod
    def _remote_signal(env: BaseEnvironment, command: str) -> None:
        result = env.execute_control(command, timeout=5)
        # 信号和退出可能同时发生；1 须由后续探活确认，传输失败不能当作已停止。
        if result["returncode"] not in (0, 1):
            raise RuntimeError(
                f"Could not terminate remote process: {clean_output(result['output'], config=load_config()).strip()}"
            )

    def kill_process(self, session_id: str) -> dict:
        """终止后台进程（本机 PTY / 本机管道 / SSH）。"""
        session = self.get(session_id)
        if session is None:
            return {"status": "not_found", "error": f"No process with ID {session_id}"}
        if session.exited:
            return {"status": "already_exited", "exit_code": session.exit_code}
        try:
            self._terminate(session)
        except Exception as e:
            return {"status": "error", "error": str(e)}
        # 只记真实退出码，强杀无信号码可映射。
        self._mark_exited(session, session.process.poll() if session.process is not None else None)
        return {"status": "killed", "session_id": session.id}

    @staticmethod
    def _check_stdin_budget(deadline: float) -> None:
        if is_interrupted():
            raise InterruptedError("Process stdin operation was cancelled")
        if time.monotonic() >= deadline:
            raise TimeoutError("Process stdin operation timed out after 5s")

    @contextmanager
    def _stdin_guard(self, session: ProcessSession) -> Iterator[float]:
        deadline = time.monotonic() + 5.0
        while True:
            self._check_stdin_budget(deadline)
            if session._stdin_lock.acquire(timeout=0.05):
                break
        try:
            self._check_stdin_budget(deadline)
            yield deadline
        finally:
            session._stdin_lock.release()

    def write_stdin(self, session_id: str, data: str) -> dict:
        session = self.get(session_id)
        if session is None:
            return {"status": "not_found", "error": f"No process with ID {session_id}"}
        if session.exited:
            return {"status": "already_exited", "error": "Process has already finished"}
        bytes_written = 0
        try:
            with self._stdin_guard(session) as deadline:
                if session.exited:
                    return {"status": "already_exited", "error": "Process has already finished"}
                if session._pty is not None:
                    payload = data if IS_WINDOWS else data.encode("utf-8")
                    for i in range(0, len(payload), 4096):
                        chunk = payload[i : i + 4096]
                        retries = 2 if IS_WINDOWS else 3
                        while chunk:
                            self._check_stdin_budget(deadline)
                            try:
                                written = session._pty.write(chunk)
                            except (OSError, ValueError) as exc:
                                retries -= 1
                                if retries == 0:
                                    raise PTYBufferFull(f"PTY buffer full: {exc}") from exc
                                time.sleep(0.01)
                                continue
                            if IS_WINDOWS:
                                bytes_written += len(chunk.encode("utf-8"))
                                break
                            if not 0 < written <= len(chunk):
                                raise PTYBufferFull("PTY stopped accepting input")
                            bytes_written += written
                            chunk = chunk[written:]
                else:
                    if session.process is None or session.process.stdin is None:
                        return {"status": "error", "error": _STDIN_UNAVAILABLE}
                    stdin = session.process.stdin
                    fd = stdin.fileno()
                    blocking = os.get_blocking(fd)
                    os.set_blocking(fd, False)
                    try:
                        encoded = data.encode("utf-8")
                        while bytes_written < len(encoded):
                            self._check_stdin_budget(deadline)
                            try:
                                written = os.write(fd, encoded[bytes_written : bytes_written + 4096])
                            except BlockingIOError:
                                time.sleep(0.01)
                                continue
                            if written == 0:
                                raise BrokenPipeError("Process stdin stopped accepting data")
                            bytes_written += written
                    finally:
                        os.set_blocking(fd, blocking)
            return {"status": "ok", "bytes_written": bytes_written}
        except Exception as e:
            return {"status": "error", "error": str(e), "bytes_written": bytes_written}

    def submit_stdin(self, session_id: str, data: str) -> dict:
        """向运行中进程的 stdin 发送 data + 换行（等价于按一次 Enter）。"""
        return self.write_stdin(session_id, data + "\n")

    def close_stdin(self, session_id: str) -> dict:
        """关闭运行中进程的 stdin（发 EOF），不杀进程。"""
        session = self.get(session_id)
        if session is None:
            return {"status": "not_found", "error": f"No process with ID {session_id}"}
        if session.exited:
            return {"status": "already_exited", "error": "Process has already finished"}
        try:
            with self._stdin_guard(session):
                if session.exited:
                    return {"status": "already_exited", "error": "Process has already finished"}
                if session._pty is not None:
                    session._pty.sendeof()
                    return {"status": "ok", "message": "EOF sent"}
                if session.process is None or session.process.stdin is None:
                    return {"status": "error", "error": _STDIN_UNAVAILABLE}
                session.process.stdin.close()
                return {"status": "ok", "message": "stdin closed"}
        except Exception as e:
            return {"status": "error", "error": str(e)}

    def list_sessions(self) -> list[dict[str, Any]]:
        """列出运行中和最近结束的后台进程。"""
        with self._lock:
            all_sessions = list(self._running.values()) + list(self._finished.values())
        result = []
        for s in all_sessions:
            entry = {
                "session_id": s.id,
                "command": clean_output(s.command, config=load_config())[:200],
                "cwd": clean_output(s.cwd, config=load_config()),
                "pid": s.pid,
                "started_at": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(s.started_at)),
                "uptime_seconds": s.uptime_seconds(),
                "status": s.status,
                "output_preview": s.output_tail(200),
            }
            if s.exited:
                entry["exit_code"] = s.exit_code
            result.append(entry)
        return result

    def has_active_processes(self) -> bool:
        """是否还有运行中后台进程（环境清理据此续命）。"""
        with self._lock:
            return bool(self._starting) or any(not s.exited for s in self._running.values())

    def kill_all(self) -> int:
        """终止全部运行中进程，返回成功终止的条数。"""
        with self._lock:
            targets = [s for s in self._running.values() if not s.exited]
        return sum(self.kill_process(s.id).get("status") in {"killed", "already_exited"} for s in targets)

    def close(self) -> None:
        """停止后台进程后等待所属读线程收尾，环境须在此之后释放。"""
        with self._lock:
            sessions = list(self._running.values()) + list(self._finished.values())
        self.kill_all()
        for session in sessions:
            session._stop_event.set()
        deadline = time.monotonic() + 15
        for session in sessions:
            if session._reader_thread is not None:
                session._reader_thread.join(timeout=max(0, deadline - time.monotonic()))
            if not session.exited:
                logger.warning("Process %s did not stop during shutdown", session.id)

    def _prune_if_needed(self) -> None:
        """淘汰过期的已结束 session，总数超限时再淘汰最早结束的（调用方需持 ``_lock``）。"""
        now = time.time()
        # TTL 从 finished_at 起算，避免长跑结果立刻过期。
        for sid in [sid for sid, s in self._finished.items() if (now - s.finished_at) > FINISHED_TTL_SECONDS]:
            del self._finished[sid]
        if len(self._running) + len(self._finished) >= MAX_PROCESSES and self._finished:
            del self._finished[min(self._finished, key=lambda sid: self._finished[sid].finished_at)]
