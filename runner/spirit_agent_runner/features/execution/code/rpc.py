"""代码子进程的父端 RPC，鉴权、调用预算和允许工具限制集中于此。"""

import base64
import contextlib
import json
import logging
import secrets
import select
import shlex
import socket
import threading
import time
from collections.abc import Callable
from dataclasses import replace
from typing import Any

from spirit_agent_runner.contracts.context import current_context, invocation_scope
from spirit_agent_runner.contracts.thread_context import propagate_context_to_thread
from spirit_agent_runner.contracts.tooling import ToolError, tool_error
from spirit_agent_runner.features.execution.api import BaseEnvironment, invoke_tool
from spirit_agent_runner.features.execution.code.child_api import SANDBOX_ALLOWED_TOOLS

logger = logging.getLogger(__name__)


class _ScriptCancellation(threading.Event):
    def __init__(self, parent: threading.Event) -> None:
        super().__init__()
        self._parent = parent

    def is_set(self) -> bool:
        return super().is_set() or self._parent.is_set()


class RpcWorker:
    """脚本拥有 RPC 工作线程；脚本结束须中断子调用并等待收尾。"""

    def __init__(self, target: Callable[..., None], args: tuple[object, ...]) -> None:
        self._cancel = _ScriptCancellation(current_context().cancel_event)
        context = replace(current_context(), cancel_event=self._cancel)

        def run() -> None:
            with invocation_scope(context):
                target(*args)

        self._thread = threading.Thread(target=propagate_context_to_thread(run), daemon=True, name="code-rpc")
        self._started = False

    def start(self) -> None:
        self._thread.start()
        self._started = True

    def close(self) -> None:
        self._cancel.set()
        if self._started:
            self._thread.join()


_RPC_POLL_SECONDS = 0.025


_TERMINAL_BLOCKED_PARAMS = {"background", "pty"}


def _token_matches(candidate: object, expected_token: str) -> bool:
    return isinstance(candidate, str) and candidate.isascii() and secrets.compare_digest(candidate, expected_token)


def _dispatch_sandbox_call(request: object, tool_call_counter: list[int], max_tool_calls: int) -> Any:
    """执行器统一检查可用性；RPC 另限制脚本可用工具、参数和调用预算。"""
    if not isinstance(request, dict):
        return tool_error("Invalid RPC request: expected a JSON object.")
    tool_name = request.get("tool")
    if not isinstance(tool_name, str) or tool_name not in SANDBOX_ALLOWED_TOOLS:
        available = ", ".join(sorted(SANDBOX_ALLOWED_TOOLS))
        return tool_error(f"Tool '{tool_name}' is not available in execute_code. Available: {available}")
    tool_args = request.get("args")
    if not isinstance(tool_args, dict):
        return tool_error("Tool 'args' must be an object.")
    if tool_call_counter[0] >= max_tool_calls:
        return tool_error(f"Tool call limit reached ({max_tool_calls}). No more tool calls allowed in this execution.")
    if tool_name == "terminal":
        for param in _TERMINAL_BLOCKED_PARAMS:
            tool_args.pop(param, None)
    tool_call_counter[0] += 1
    try:
        result = invoke_tool(tool_name, tool_args)
    except ToolError as error:
        return tool_error(str(error))
    return result


def _wire_result(request: object, tool_call_counter: list[int], max_tool_calls: int) -> bytes:
    try:
        result = _dispatch_sandbox_call(request, tool_call_counter, max_tool_calls)
        return json.dumps(result, ensure_ascii=False).encode("utf-8")
    except Exception:
        logger.exception("execute_code RPC: tool response failed")
        return json.dumps(tool_error("Tool result is unknown. Verify the original call before retrying.")).encode()


def _read_conn_line(conn: socket.socket, stop_event: threading.Event) -> tuple[bytes | None, bytes]:
    """鉴权首帧共享五秒预算，分段接收仍须响应脚本关闭。"""
    deadline = time.monotonic() + 5.0
    buf = bytearray()
    while len(buf) <= 4096:
        remaining = deadline - time.monotonic()
        if stop_event.is_set() or remaining <= 0:
            break
        conn.settimeout(min(_RPC_POLL_SECONDS, remaining))
        try:
            chunk = conn.recv(65536)
        except TimeoutError:
            continue
        except OSError:
            break
        if not chunk:
            break
        previous_size = len(buf)
        buf.extend(chunk)
        if 0 <= (line_end := buf.find(b"\n", previous_size)) <= 4096:
            return bytes(buf[:line_end]), bytes(buf[line_end + 1 :])
    return None, b""


def _is_auth_frame(line: bytes, expected_token: str) -> bool:
    try:
        frame = json.loads(line)
    except (ValueError, RecursionError):
        return False
    return isinstance(frame, dict) and _token_matches(frame.get("auth"), expected_token)


def run_socket_rpc(
    server_sock: socket.socket,
    tool_call_counter: list[int],
    max_tool_calls: int,
    expected_token: str,
    stop_event: threading.Event,
) -> None:
    """本机子进程的父端 RPC：只接受首帧携带本次 token 的一条连接，串行派发工具调用，直到脚本结束。"""
    conn: socket.socket | None = None
    pending = b""
    try:
        server_sock.settimeout(_RPC_POLL_SECONDS)
        while conn is None:
            if stop_event.is_set():
                return
            try:
                candidate, _ = server_sock.accept()
            except TimeoutError:
                continue
            # Windows 用 loopback TCP；首帧鉴权失败立即断开。
            line, pending = _read_conn_line(candidate, stop_event)
            if line is not None and _is_auth_frame(line, expected_token):
                conn = candidate
            else:
                logger.debug("execute_code RPC: rejected unauthenticated connection")
                candidate.close()
        # 连接保持打开以便大结果；select 轮询停止信号。
        conn.settimeout(1.0)
        buf = bytearray(pending)
        search_start = 0
        while not stop_event.is_set():
            # 先消费可能与鉴权行一同到达的请求行，再等新数据。
            while not stop_event.is_set() and (line_end := buf.find(b"\n", search_start)) >= 0:
                line = buf[:line_end]
                del buf[: line_end + 1]
                search_start = 0
                if not (line := line.strip()):
                    continue
                try:
                    request = json.loads(line)
                except (ValueError, RecursionError) as exc:
                    wire = json.dumps(tool_error(f"Invalid RPC request: {exc}")).encode()
                else:
                    wire = _wire_result(request, tool_call_counter, max_tool_calls)
                conn.sendall(wire + b"\n")
            if not select.select([conn], [], [], _RPC_POLL_SECONDS)[0]:
                continue
            if not (chunk := conn.recv(65536)):
                return
            search_start = len(buf)
            buf.extend(chunk)
    except OSError as e:
        logger.debug("execute_code RPC listener stopped: %s", e, exc_info=True)
    finally:
        if conn is not None:
            with contextlib.suppress(OSError):
                conn.close()


def ship_file_to_remote(env: BaseEnvironment, remote_path: str, content: str) -> None:
    """把文本写到远端 remote_path；经 base64 + stdin 传输，避开转义与命令行长度限制。"""
    encoded = base64.b64encode(content.encode("utf-8")).decode("ascii")
    result = env.execute_control(f"base64 -d > {shlex.quote(remote_path)}", stdin_data=encoded, timeout=30)
    if result.get("returncode") != 0:
        raise RuntimeError(f"Failed to write {remote_path}: {result.get('output', '').strip()}")


def _serve_remote_request(
    env: BaseEnvironment,
    rpc_dir: str,
    req_file: str,
    tool_call_counter: list[int],
    max_tool_calls: int,
    expected_token: str,
    replies: dict[int, str | None],
) -> None:
    quoted_req_file = shlex.quote(req_file)
    seq = int(req_file.removeprefix(f"{rpc_dir}/req_"))
    if seq not in replies:
        raw = _remote_control(env, f"cat {quoted_req_file}", timeout=10)
        try:
            request = json.loads(raw)
        except (ValueError, RecursionError):
            request = None
        if (
            not isinstance(request, dict)
            or not _token_matches(request.get("token"), expected_token)
            or type(request.get("seq")) is not int
            or request["seq"] != seq
        ):
            logger.warning("execute_code RPC: invalid request sequence %s", seq)
            _remote_control(env, f"rm -f {quoted_req_file}", timeout=5)
            return
        # Keep the response before the next remote operation. Retry publication, never dispatch.
        replies[seq] = base64.b64encode(_wire_result(request, tool_call_counter, max_tool_calls)).decode("ascii")
    if (reply := replies[seq]) is not None:
        quoted_res_file = shlex.quote(f"{rpc_dir}/res_{seq:06d}")
        _remote_control(
            env,
            f"base64 -d > {quoted_res_file}.tmp && mv {quoted_res_file}.tmp {quoted_res_file}",
            stdin_data=reply,
            timeout=60,
        )
        replies[seq] = None
    _remote_control(env, f"rm -f {quoted_req_file}", timeout=5)


def _remote_control(env: BaseEnvironment, command: str, *, timeout: int, stdin_data: str | None = None) -> str:
    result = env.execute_control(command, timeout=timeout, stdin_data=stdin_data)
    if result["returncode"] != 0:
        raise OSError(f"SSH RPC operation exited with code {result['returncode']}")
    return result["output"]


def run_file_rpc(
    env: BaseEnvironment,
    rpc_dir: str,
    tool_call_counter: list[int],
    max_tool_calls: int,
    stop_event: threading.Event,
    expected_token: str,
) -> None:
    """轮询远端脚本的 RPC 请求文件，派发工具调用并写回响应文件。"""
    quoted_rpc_dir = shlex.quote(rpc_dir)
    req_prefix = f"{rpc_dir}/req_"
    replies: dict[int, str | None] = {}
    while not stop_event.is_set():
        try:
            listing = _remote_control(
                env,
                f"for file in {quoted_rpc_dir}/req_*; do [[ ! -f $file ]] || printf '%s\\n' \"$file\"; done",
                timeout=10,
            )
            for req_file in listing.splitlines():
                if stop_event.is_set():
                    break
                suffix = req_file.removeprefix(req_prefix)
                if (
                    req_file.startswith(req_prefix)
                    and 6 <= len(suffix) <= 12
                    and suffix.isascii()
                    and suffix.isdecimal()
                    and suffix == f"{int(suffix):06d}"
                ):
                    _serve_remote_request(
                        env, rpc_dir, req_file, tool_call_counter, max_tool_calls, expected_token, replies
                    )
        except Exception as e:
            if not stop_event.is_set():
                logger.debug("RPC poll error: %s", e, exc_info=True)
        stop_event.wait(0.1)
