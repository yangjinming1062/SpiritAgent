import asyncio
import logging
from typing import Any

from pydantic import ValidationError

from spirit_agent_runner.contracts.rpc import (
    RUNNER_CONTRACTS,
    CallCancelRequest,
    CallGetRequest,
    CancelCallTarget,
    ConfigReplaceRequest,
    RpcError,
    ToolExecuteRequest,
)
from spirit_agent_runner.infrastructure.async_bridge import run_in_thread

from .calls import CallManager
from .config import ConfigStore
from .journal import CallJournal, JournalUnavailable
from .tools import ToolExecutor

logger = logging.getLogger(__name__)


class RunnerRuntime:
    def __init__(self, config: ConfigStore, executor: ToolExecutor) -> None:
        self.config = config
        self.executor = executor
        self.journal = CallJournal()
        self.calls = CallManager(executor, config, self.journal)
        self.config_lock = asyncio.Lock()

    async def handle(self, connection_id: str, req_id: str | int, method: str, params: object) -> Any:
        contract = RUNNER_CONTRACTS.get(method)
        if contract is None:
            raise RpcError(-32601, "Method not found")
        try:
            request = contract.request.model_validate(params)
        except ValidationError as error:
            raise RpcError(-32602, "Invalid RPC params", {"disposition": "failed"}) from error
        if isinstance(request, ToolExecuteRequest):
            return await self.calls.execute(connection_id, req_id, request)
        if isinstance(request, CallCancelRequest):
            if isinstance(request.root, CancelCallTarget):
                return self.calls.cancel_call(request.root.call_id)
            return self.calls.cancel(connection_id, request.root.req_id)
        if isinstance(request, ConfigReplaceRequest):
            async with self.config_lock:
                self.config.update(request.config)
                self.executor.catalog.invalidate_probes()
            return {"ok": True}
        if isinstance(request, CallGetRequest):
            try:
                return await self.journal.run(self.journal.lookup, request.call_id)
            except ValueError as error:
                raise RpcError(-32602, str(error)) from error
            except JournalUnavailable as error:
                raise RpcError(-32000, str(error), {"disposition": "journal_unavailable"}) from error
        async with self.config_lock:
            context = self.config.context()
            return {"tools": await run_in_thread(self.executor.schemas, context)}

    async def start(self) -> None:
        try:
            await self.journal.run(self.journal.open)
        except JournalUnavailable:
            logger.warning("Runner will retry call journal initialization on demand")

    async def close(self) -> None:
        await self.calls.close()
        await self.journal.close()
