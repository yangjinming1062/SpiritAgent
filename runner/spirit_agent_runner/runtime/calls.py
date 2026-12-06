import asyncio
import threading
from dataclasses import dataclass
from typing import Any

from pydantic import ValidationError

from spirit_agent_runner.contracts.rpc import RpcError, RunnerToolResult, ToolExecuteRequest
from spirit_agent_runner.contracts.tooling import ToolContext, ToolError, ToolOutcomeUnknown

from .config import ConfigStore
from .journal import CallJournal, JournalUnavailable, TerminalStatus
from .tools import ToolExecutor

_MAX_INFLIGHT_CALLS = 64

_OUTCOME_UNVERIFIED = "The call was interrupted; its effects are unverified"


def _rejected(disposition: str, message: str) -> RpcError:
    return RpcError(-32011 if disposition == "unknown" else -32000, message, {"disposition": disposition})


@dataclass(slots=True)
class InflightCall:
    cancel_event: threading.Event
    call_id: str | None
    owner: asyncio.Task[Any] | None = None
    execution: asyncio.Task[Any] | None = None

    def cancel(self) -> None:
        if not self.cancel_event.is_set():
            self.cancel_event.set()
            if self.execution is not None:
                self.execution.cancel()


class CallManager:
    def __init__(self, executor: ToolExecutor, config: ConfigStore, journal: CallJournal) -> None:
        self.executor = executor
        self.config = config
        self.journal = journal
        self._inflight: dict[tuple[str, str | int], InflightCall] = {}
        self._closing = False

    def cancel(self, connection_id: str, req_id: str | int) -> dict[str, bool]:
        call = self._inflight.get((connection_id, req_id))
        if call is not None:
            call.cancel()
        return {"ok": call is not None}

    def cancel_call(self, call_id: str) -> dict[str, bool]:
        found = False
        for call in self._inflight.values():
            if call.call_id == call_id:
                call.cancel()
                found = True
        return {"ok": found}

    async def execute(self, connection_id: str, req_id: str | int, request: ToolExecuteRequest) -> Any:
        if self._closing or len(self._inflight) >= _MAX_INFLIGHT_CALLS:
            raise _rejected("claimed_elsewhere", "Runner is stopping or at its concurrent call limit")
        key = connection_id, req_id
        if key in self._inflight:
            raise _rejected("claimed_elsewhere", "RPC request is already in flight")
        context = self.config.context()
        call = InflightCall(context.cancel_event, request.call_id)
        owner = call.owner = asyncio.create_task(self._execute(call, request, context))
        self._inflight[key] = call
        try:
            return await asyncio.shield(owner)
        except asyncio.CancelledError:
            call.cancel()
            while not owner.done():
                try:
                    await asyncio.shield(owner)
                except asyncio.CancelledError:
                    continue
                except Exception:
                    break
            if not owner.cancelled():
                owner.exception()
            raise
        finally:
            self._inflight.pop(key, None)

    async def _execute(self, call: InflightCall, request: ToolExecuteRequest, context: ToolContext) -> Any:
        call_id, name, args = request.call_id, request.name, request.args
        if call_id:
            try:
                claim = await self.journal.run(self.journal.claim, call_id, name, args)
            except JournalUnavailable as error:
                raise _rejected("journal_unavailable", str(error)) from error
            except ValueError as error:
                raise _rejected("failed", str(error)) from error
            if claim.disposition == "completed":
                return claim.result
            if claim.disposition != "claimed":
                raise _rejected(claim.disposition, claim.error or "The original call failed")

        result = None
        message = None
        status: TerminalStatus = "completed"
        try:
            if call.cancel_event.is_set():
                raise ToolError("The call was cancelled before execution")
            call.execution = asyncio.create_task(self.executor.invoke(context, name, args))
            result = RunnerToolResult.model_validate(await call.execution).root
        except ToolOutcomeUnknown as error:
            status, message = "unknown", str(error)
        except ToolError as error:
            status, message = "failed", str(error)
        except asyncio.CancelledError:
            status, message = "unknown", _OUTCOME_UNVERIFIED
        except ValidationError:
            status, message = "unknown", "Runner could not represent the tool result; its effects are unverified"
        finally:
            call.execution = None

        if call_id:
            try:
                await self.journal.run(self.journal.finish, call_id, status, result, message)
            except JournalUnavailable as error:
                raise _rejected("claimed_elsewhere", "Runner has not persisted the result yet") from error
            except ValueError:
                status, message = "unknown", "Runner could not encode the tool result; its effects are unverified"
                try:
                    await self.journal.run(self.journal.finish, call_id, status, None, message)
                except JournalUnavailable as error:
                    raise _rejected("claimed_elsewhere", "Runner has not persisted the result yet") from error
        if message is not None:
            raise _rejected(status, message)
        return result

    async def close(self) -> None:
        self._closing = True
        calls = list(self._inflight.values())
        for call in calls:
            call.cancel()
        if calls:
            await asyncio.gather(*(call.owner for call in calls if call.owner is not None), return_exceptions=True)
