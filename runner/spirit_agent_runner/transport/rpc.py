import asyncio
import contextlib
import json
import logging
import uuid
from typing import Any

import websockets
from pydantic import ValidationError

from spirit_agent_runner.contracts.config import load_config
from spirit_agent_runner.contracts.rpc import RUNNER_CONTRACTS, RpcError, RunnerReadyPayload
from spirit_agent_runner.infrastructure.redact import redact_sensitive_text
from spirit_agent_runner.runtime.application import RunnerRuntime

from .desktop import DesktopEndpoint, connect_desktop, read_endpoint

logger = logging.getLogger(__name__)


class RunnerTransport:
    def __init__(self, runtime: RunnerRuntime) -> None:
        self.runtime = runtime
        self._tasks: set[asyncio.Task[None]] = set()

    async def process_request(self, ws: Any, connection_id: str, req: dict[str, Any]) -> None:
        req_id = req.get("id")
        if not isinstance(req_id, (str, int)) or isinstance(req_id, bool):
            return
        response: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id}
        try:
            params = req.get("params", {})
            method = req.get("method", "")
            if not isinstance(method, str):
                raise RpcError(-32600, "Invalid RPC method")
            result = await self.runtime.handle(connection_id, req_id, method, params)
            if method != "tools.execute":  # 工具结果在日志提交前完成校验。
                try:
                    result = RUNNER_CONTRACTS[method].response.model_validate(result).model_dump(mode="json")
                except ValidationError as error:
                    raise RpcError(
                        -32603, "Invalid Runner result; outcome is unknown", {"disposition": "unknown"}
                    ) from error
            response["result"] = result
        except RpcError as error:
            response["error"] = error.payload()
        except asyncio.CancelledError:
            response["error"] = {"code": -32000, "message": "cancelled"}
            with contextlib.suppress(Exception):
                await ws.send(json.dumps(response))
            raise
        except Exception as error:
            response["error"] = {"code": -32000, "message": redact_sensitive_text(str(error), config=load_config())}
        try:
            await ws.send(json.dumps(response))
        except Exception as error:
            logger.debug("RPC reply could not be delivered: %s", type(error).__name__)

    def _finished(self, task: asyncio.Task[None]) -> None:
        self._tasks.discard(task)
        if not task.cancelled() and (error := task.exception()) is not None:
            logger.error("RPC handler failed: %s", redact_sensitive_text(str(error), config=load_config()))

    async def run(self, endpoint: DesktopEndpoint) -> None:
        current: DesktopEndpoint | None = endpoint
        attempt = 0
        try:
            while True:
                tried_connect = current is not None
                if current is not None:
                    try:
                        connection = await connect_desktop(current)
                        async with connection as ws:
                            connection_id = uuid.uuid4().hex
                            ready = {
                                "jsonrpc": "2.0",
                                "method": "runner.ready",
                                "params": RunnerReadyPayload().model_dump(mode="json"),
                            }
                            await ws.send(json.dumps(ready))
                            attempt = 0
                            async for message in ws:
                                try:
                                    data = json.loads(message)
                                except (json.JSONDecodeError, UnicodeDecodeError):
                                    logger.warning("Invalid JSON frame received")
                                    continue
                                if not isinstance(data, dict) or "method" not in data:
                                    continue
                                task = asyncio.create_task(self.process_request(ws, connection_id, data))
                                self._tasks.add(task)
                                task.add_done_callback(self._finished)
                    except websockets.exceptions.InvalidStatus:
                        current = None
                    except Exception as error:
                        logger.warning(
                            "Desktop IPC connection failed: %s", redact_sensitive_text(str(error), config=load_config())
                        )
                if new_endpoint := read_endpoint():
                    current = new_endpoint
                if not tried_connect:
                    await asyncio.sleep(1.0)
                    continue
                attempt += 1
                await asyncio.sleep(min(2.0 * 2 ** min(attempt - 1, 4), 30.0))
        finally:
            await self.runtime.close()
            if self._tasks:
                await asyncio.gather(*self._tasks, return_exceptions=True)
